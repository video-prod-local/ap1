import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { v4 as uuidv4 } from 'uuid';
import { env } from '../../config/env.ts';
import { getModelById } from '../../catalog/loader.ts';
import { isModelInstalled, isPipelineSupported } from '../../catalog/plan.ts';
import type { ModelSpec } from '../../catalog/schema.ts';
import { ApiError } from '../../exceptions/ApiError.ts';
import { modelsRoot, runtimeLibsAbsolute, runtimeLlmScriptAbsolute, storageRoot } from '../../helpers/paths.ts';
import { RunCancelledError } from '../engine/types.ts';

// ============================================================================
// LLM local (roteiro e QA dos projetos) — roda o modelo pequeno de instrução
// (kind: 'text', pipeline 'llm', ex.: Qwen2.5-0.5B-Instruct) em CPU pelo nosso
// runtime Python filho (`runtime/estudio_llm.py`, transformers + torch), com
// `local_files_only=True` (sem internet). O contexto do projeto é lido do
// arquivo JSONL (`contextFile`), não residente em memória.
// ============================================================================

export interface LocalLlmOptions {
  task: 'storyboard' | 'qa' | 'text';
  system: string;
  prompt: string;
  maxNewTokens?: number;
  temperature?: number;
  topP?: number;
  seed?: number;
  contextFile?: string | null;
  onProgress?: (update: { percent: number; message?: string }) => void;
  shouldCancel?: () => Promise<boolean> | boolean;
}

export interface LocalLlmResult {
  text: string;
  meta: Record<string, unknown>;
}

interface LlmEvent {
  type: string;
  percent?: number;
  message?: string;
  code?: string;
  meta?: Record<string, unknown>;
}

/** Resolve e valida o LLM local configurado em LLM_MODEL (catálogo + arquivos instalados). */
export function resolveLocalLlmModel(): ModelSpec {
  const model = getModelById(env.LLM_MODEL);
  if (!model) {
    throw new ApiError(
      409,
      'LLM_UNAVAILABLE',
      `O LLM local "${env.LLM_MODEL}" não está no catálogo (catalog/models). Ajuste LLM_MODEL no API/.env ou instale um LLM pelo Motor → Explorador de modelos.`,
    );
  }
  if (model.kind !== 'text' || !model.runtime || !isPipelineSupported(model.runtime.pipeline, 'text')) {
    throw new ApiError(409, 'LLM_UNAVAILABLE', `O modelo "${model.name}" não é um LLM local compatível (pipeline llm).`);
  }
  if (!isModelInstalled(model)) {
    throw new ApiError(
      409,
      'LLM_UNAVAILABLE',
      `O LLM local "${model.name}" ainda não foi instalado. Abra Motor → Explorador de modelos e instale (${model.install?.files.length ?? 0} arquivo(s), ~1 GB).`,
    );
  }
  return model;
}

/** Executa uma geração de texto no LLM local (processo Python filho, JSON por linha). */
export async function runLocalLlm(options: LocalLlmOptions): Promise<LocalLlmResult> {
  const model = resolveLocalLlmModel();
  const script = runtimeLlmScriptAbsolute();
  if (!existsSync(script)) {
    throw new ApiError(503, 'ENGINE_UNAVAILABLE', `Script do LLM local não encontrado em ${script}. Verifique RUNTIME_LLM_SCRIPT no .env.`);
  }
  const libsDir = runtimeLibsAbsolute();
  const pythonPath = [existsSync(libsDir) ? libsDir : '', process.env['PYTHONPATH'] ?? ''].filter(Boolean).join(path.delimiter);
  const tmpDir = path.join(storageRoot(), 'tmp', 'llm');
  await mkdir(tmpDir, { recursive: true });
  const jobFile = path.join(tmpDir, `${uuidv4()}.json`);
  const jobPayload = {
    task: options.task,
    modelDir: path.join(modelsRoot(), model.id),
    system: options.system,
    prompt: options.prompt,
    maxNewTokens: options.maxNewTokens ?? 600,
    temperature: options.temperature ?? 0.4,
    topP: options.topP ?? 0.9,
    seed: options.seed ?? 42,
    contextFile: options.contextFile ?? null,
  };
  await writeFile(jobFile, JSON.stringify(jobPayload, null, 2), 'utf-8');

  try {
    return await new Promise<LocalLlmResult>((resolve, reject) => {
      const child = spawn(env.RUNTIME_PYTHON, ['-u', script, jobFile], {
        cwd: process.cwd(),
        windowsHide: true,
        env: {
          ...process.env,
          PYTHONPATH: pythonPath,
          PYTHONIOENCODING: 'utf-8',
          PYTHONUNBUFFERED: '1',
          ESTUDIO_RUNTIME_LIBS: libsDir,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      let settled = false;
      let cancelled = false;
      let stdoutBuffer = '';
      let stderrTail = '';
      let runtimeError: { code: string; message: string } | null = null;
      let resultMeta: Record<string, unknown> | null = null;

      const cleanup = () => {
        clearTimeout(timeoutTimer);
        clearInterval(cancelTimer);
      };
      const fail = (error: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      };

      const timeoutTimer = setTimeout(() => {
        if (settled) return;
        runtimeError = { code: 'PROVIDER_TIMEOUT', message: 'O LLM local excedeu o tempo limite.' };
        child.kill('SIGKILL');
      }, env.RUNTIME_LLM_TIMEOUT_MS);

      const cancelTimer = setInterval(() => {
        if (settled || cancelled || !options.shouldCancel) return;
        void Promise.resolve(options.shouldCancel())
          .then((should) => {
            if (should && !settled && !cancelled) {
              cancelled = true;
              child.kill('SIGKILL');
            }
          })
          .catch(() => undefined);
      }, 250);

      const handleEvent = (event: LlmEvent) => {
        if (event.type === 'progress' && typeof event.percent === 'number') {
          options.onProgress?.({ percent: Math.max(2, Math.min(98, Math.round(event.percent))), message: event.message });
        } else if (event.type === 'result') {
          resultMeta = event.meta && typeof event.meta === 'object' ? event.meta : {};
        } else if (event.type === 'error') {
          runtimeError = { code: event.code ?? 'ENGINE_UNAVAILABLE', message: event.message ?? 'Falha no LLM local.' };
        }
      };

      child.stdout.on('data', (chunk: Buffer) => {
        stdoutBuffer += chunk.toString('utf-8');
        let newlineIndex = stdoutBuffer.indexOf('\n');
        while (newlineIndex !== -1) {
          const line = stdoutBuffer.slice(0, newlineIndex).trim();
          stdoutBuffer = stdoutBuffer.slice(newlineIndex + 1);
          newlineIndex = stdoutBuffer.indexOf('\n');
          if (!line || !line.startsWith('{')) continue;
          try {
            handleEvent(JSON.parse(line) as LlmEvent);
          } catch {
            /* linha não-JSON — ignora */
          }
        }
      });
      child.stderr.on('data', (chunk: Buffer) => {
        stderrTail = (stderrTail + chunk.toString('utf-8')).slice(-3000);
      });
      child.on('error', (error) => {
        fail(
          new ApiError(
            503,
            'LLM_UNAVAILABLE',
            `Não foi possível iniciar o LLM local (${env.RUNTIME_PYTHON}): ${error.message}. Configure RUNTIME_PYTHON no .env.`,
          ),
        );
      });
      child.on('close', (code) => {
        if (settled) return;
        if (cancelled) {
          fail(new RunCancelledError());
          return;
        }
        if (runtimeError) {
          if (runtimeError.code === 'PROVIDER_TIMEOUT') {
            fail(new ApiError(504, 'PROVIDER_TIMEOUT', runtimeError.message));
          } else if (runtimeError.code === 'MODEL_UNAVAILABLE') {
            fail(new ApiError(409, 'LLM_UNAVAILABLE', runtimeError.message));
          } else if (runtimeError.code === 'VALIDATION_ERROR') {
            fail(new ApiError(400, 'VALIDATION_ERROR', runtimeError.message));
          } else {
            fail(new ApiError(500, 'LLM_UNAVAILABLE', runtimeError.message));
          }
          return;
        }
        if (code !== 0) {
          const tail = stderrTail.trim().split(/\r?\n/).slice(-2).join(' | ');
          fail(new ApiError(500, 'LLM_UNAVAILABLE', `O LLM local falhou (código ${String(code)}).${tail ? ` Detalhe: ${tail}` : ''}`));
          return;
        }
        const text = resultMeta && typeof resultMeta['text'] === 'string' ? (resultMeta['text'] as string) : '';
        if (!text.trim()) {
          fail(new ApiError(500, 'LLM_INVALID_OUTPUT', 'O LLM local não devolveu texto. Tente novamente.'));
          return;
        }
        settled = true;
        cleanup();
        resolve({ text, meta: resultMeta ?? {} });
      });
    });
  } finally {
    await rm(jobFile, { force: true }).catch(() => undefined);
  }
}
