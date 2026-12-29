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
import { modelsRoot, runtimeLibsAbsolute, runtimeVlmScriptAbsolute, storageRoot } from '../../helpers/paths.ts';
import { RunCancelledError } from '../engine/types.ts';

// ============================================================================
// VLM local (visão) — analisa referências (imagens, quadros de vídeo, imagem
// de link) com um modelo de visão pequeno (kind: 'vision', pipeline 'vlm',
// ex.: SmolVLM-256M-Instruct) em CPU pelo nosso runtime Python filho
// (`runtime/estudio_vlm.py`, transformers + torch, local_files_only=True).
// Cada chamada abre UM processo: o modelo é carregado só para a análise e
// descarregado quando o processo termina (não fica residente no pool).
// ============================================================================

export interface LocalVlmOptions {
  /** Caminhos absolutos das imagens (quadros já extraídos no caso de vídeo). */
  images: string[];
  prompt?: string;
  maxNewTokens?: number;
  seed?: number;
  onProgress?: (update: { percent: number; message?: string }) => void;
  shouldCancel?: () => Promise<boolean> | boolean;
}

export interface LocalVlmResult {
  text: string;
  descriptions: string[];
  meta: Record<string, unknown>;
}

interface VlmEvent {
  type: string;
  percent?: number;
  message?: string;
  code?: string;
  meta?: Record<string, unknown>;
}

/** Resolve e valida o modelo de visão configurado em VLM_MODEL (catálogo + arquivos instalados). */
export function resolveLocalVlmModel(): ModelSpec {
  const model = getModelById(env.VLM_MODEL);
  if (!model) {
    throw new ApiError(
      409,
      'VLM_UNAVAILABLE',
      `O modelo de visão "${env.VLM_MODEL}" não está no catálogo (catalog/models). Ajuste VLM_MODEL no API/.env ou instale um modelo de visão pelo Motor → Explorador de modelos.`,
    );
  }
  if (model.kind !== 'vision' || !model.runtime || !isPipelineSupported(model.runtime.pipeline, 'vision')) {
    throw new ApiError(409, 'VLM_UNAVAILABLE', `O modelo "${model.name}" não é um modelo de visão compatível (pipeline vlm).`);
  }
  if (!isModelInstalled(model)) {
    throw new ApiError(
      409,
      'VLM_UNAVAILABLE',
      `O modelo de visão "${model.name}" ainda não foi instalado. Abra Motor → Explorador de modelos e instale (${model.install?.files.length ?? 0} arquivo(s), ~513 MB) para o botão "Analisar" funcionar.`,
    );
  }
  return model;
}

/** Analisa uma ou mais imagens com o VLM local (processo filho, JSON por linha). */
export async function runLocalVlm(options: LocalVlmOptions): Promise<LocalVlmResult> {
  const model = resolveLocalVlmModel();
  const script = runtimeVlmScriptAbsolute();
  if (!existsSync(script)) {
    throw new ApiError(503, 'ENGINE_UNAVAILABLE', `Script do modelo de visão não encontrado em ${script}. Verifique RUNTIME_VLM_SCRIPT no .env.`);
  }
  const images = options.images.filter((file) => Boolean(file) && existsSync(file));
  if (images.length === 0) {
    throw ApiError.badRequest('Nenhuma imagem válida para analisar.', 'VALIDATION_ERROR');
  }
  const libsDir = runtimeLibsAbsolute();
  const pythonPath = [existsSync(libsDir) ? libsDir : '', process.env['PYTHONPATH'] ?? ''].filter(Boolean).join(path.delimiter);
  const tmpDir = path.join(storageRoot(), 'tmp', 'vlm');
  await mkdir(tmpDir, { recursive: true });
  const jobFile = path.join(tmpDir, `${uuidv4()}.json`);
  const jobPayload = {
    modelDir: path.join(modelsRoot(), model.id),
    images,
    prompt: options.prompt ?? null,
    maxNewTokens: options.maxNewTokens ?? 90,
    seed: options.seed ?? 42,
  };
  await writeFile(jobFile, JSON.stringify(jobPayload, null, 2), 'utf-8');

  try {
    return await new Promise<LocalVlmResult>((resolve, reject) => {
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
        runtimeError = { code: 'PROVIDER_TIMEOUT', message: 'A análise de visão excedeu o tempo limite.' };
        child.kill('SIGKILL');
      }, env.RUNTIME_VLM_TIMEOUT_MS);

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

      const handleEvent = (event: VlmEvent) => {
        if (event.type === 'progress' && typeof event.percent === 'number') {
          options.onProgress?.({ percent: Math.max(2, Math.min(98, Math.round(event.percent))), message: event.message });
        } else if (event.type === 'result') {
          resultMeta = event.meta && typeof event.meta === 'object' ? event.meta : {};
        } else if (event.type === 'error') {
          runtimeError = { code: event.code ?? 'ENGINE_UNAVAILABLE', message: event.message ?? 'Falha na análise de visão.' };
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
            handleEvent(JSON.parse(line) as VlmEvent);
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
            'VLM_UNAVAILABLE',
            `Não foi possível iniciar o modelo de visão (${env.RUNTIME_PYTHON}): ${error.message}. Configure RUNTIME_PYTHON no .env.`,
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
          const failure = runtimeError as { code: string; message: string };
          if (failure.code === 'PROVIDER_TIMEOUT') {
            fail(new ApiError(504, 'PROVIDER_TIMEOUT', failure.message));
          } else if (failure.code === 'MODEL_UNAVAILABLE') {
            fail(new ApiError(409, 'VLM_UNAVAILABLE', failure.message));
          } else if (failure.code === 'VALIDATION_ERROR') {
            fail(new ApiError(400, 'VALIDATION_ERROR', failure.message));
          } else {
            fail(new ApiError(500, 'VLM_UNAVAILABLE', failure.message));
          }
          return;
        }
        if (code !== 0) {
          const tail = stderrTail.trim().split(/\r?\n/).slice(-2).join(' | ');
          fail(new ApiError(500, 'VLM_UNAVAILABLE', `A análise de visão falhou (código ${String(code)}).${tail ? ` Detalhe: ${tail}` : ''}`));
          return;
        }
        const meta = resultMeta ?? {};
        const rawDescriptions = Array.isArray(meta['descriptions']) ? (meta['descriptions'] as unknown[]) : [];
        const descriptions = rawDescriptions.map((item) => String(item ?? '').trim()).filter(Boolean);
        const text = typeof meta['text'] === 'string' ? (meta['text'] as string).trim() : descriptions.join(' ').trim();
        if (!text && descriptions.length === 0) {
          fail(new ApiError(500, 'VLM_INVALID_OUTPUT', 'O modelo de visão não devolveu descrição. Tente novamente.'));
          return;
        }
        settled = true;
        cleanup();
        resolve({ text, descriptions: descriptions.length > 0 ? descriptions : [text], meta });
      });
    });
  } finally {
    await rm(jobFile, { force: true }).catch(() => undefined);
  }
}
