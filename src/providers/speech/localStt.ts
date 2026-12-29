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
import { modelsRoot, runtimeLibsAbsolute, runtimeSttScriptAbsolute, storageRoot } from '../../helpers/paths.ts';
import { RunCancelledError } from '../engine/types.ts';

// ============================================================================
// STT local (fala → texto) — transcreve um áudio e gera legendas SRT com um
// Whisper pequeno (kind: 'speech', pipeline 'stt', ex.: openai/whisper-base)
// em CPU pelo nosso runtime Python filho (`runtime/estudio_stt.py`,
// transformers + torch, local_files_only=True). Cada chamada abre UM processo:
// o modelo é carregado só para a transcrição e descarregado ao terminar.
// ============================================================================

export interface LocalSttOptions {
  audioPath: string;
  language?: string;
  onProgress?: (update: { percent: number; message?: string }) => void;
  shouldCancel?: () => Promise<boolean> | boolean;
}

export interface LocalSttResult {
  text: string;
  srt: string;
  cues: number;
  meta: Record<string, unknown>;
}

interface SttEvent {
  type: string;
  percent?: number;
  message?: string;
  code?: string;
  meta?: Record<string, unknown>;
}

/** Resolve e valida o modelo de transcrição configurado em STT_MODEL (catálogo + arquivos instalados). */
export function resolveLocalSttModel(): ModelSpec {
  const model = getModelById(env.STT_MODEL);
  if (!model) {
    throw new ApiError(
      409,
      'STT_UNAVAILABLE',
      `O modelo de transcrição "${env.STT_MODEL}" não está no catálogo (catalog/models). Ajuste STT_MODEL no API/.env ou instale um modelo de transcrição pelo Motor → Explorador de modelos.`,
    );
  }
  if (model.kind !== 'speech' || !model.runtime || !isPipelineSupported(model.runtime.pipeline, 'speech')) {
    throw new ApiError(409, 'STT_UNAVAILABLE', `O modelo "${model.name}" não é um modelo de transcrição compatível (pipeline stt).`);
  }
  if (!isModelInstalled(model)) {
    throw new ApiError(
      409,
      'STT_UNAVAILABLE',
      `O modelo de transcrição "${model.name}" ainda não foi instalado. Abra Motor → Explorador de modelos e instale (${model.install?.files.length ?? 0} arquivo(s), ~290 MB) para "Gerar do áudio" funcionar.`,
    );
  }
  return model;
}

/** Transcreve um arquivo de áudio com o Whisper local (processo filho, JSON por linha) e devolve SRT. */
export async function runLocalStt(options: LocalSttOptions): Promise<LocalSttResult> {
  const model = resolveLocalSttModel();
  const script = runtimeSttScriptAbsolute();
  if (!existsSync(script)) {
    throw new ApiError(503, 'ENGINE_UNAVAILABLE', `Script de transcrição não encontrado em ${script}. Verifique RUNTIME_STT_SCRIPT no .env.`);
  }
  if (!options.audioPath || !existsSync(options.audioPath)) {
    throw new ApiError(404, 'NOT_FOUND', 'O arquivo de áudio para transcrição não foi encontrado no storage.');
  }
  const libsDir = runtimeLibsAbsolute();
  const pythonPath = [existsSync(libsDir) ? libsDir : '', process.env['PYTHONPATH'] ?? ''].filter(Boolean).join(path.delimiter);
  const tmpDir = path.join(storageRoot(), 'tmp', 'stt');
  await mkdir(tmpDir, { recursive: true });
  const jobFile = path.join(tmpDir, `${uuidv4()}.json`);
  const jobPayload = {
    modelDir: path.join(modelsRoot(), model.id),
    audioPath: options.audioPath,
    language: options.language ?? 'pt',
  };
  await writeFile(jobFile, JSON.stringify(jobPayload, null, 2), 'utf-8');

  try {
    return await new Promise<LocalSttResult>((resolve, reject) => {
      const child = spawn(env.RUNTIME_PYTHON, ['-u', script, jobFile], {
        cwd: process.cwd(),
        windowsHide: true,
        env: {
          ...process.env,
          PYTHONPATH: pythonPath,
          PYTHONIOENCODING: 'utf-8',
          PYTHONUNBUFFERED: '1',
          ESTUDIO_RUNTIME_LIBS: libsDir,
          ESTUDIO_FFMPEG: env.FFMPEG_PATH,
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
        runtimeError = { code: 'PROVIDER_TIMEOUT', message: 'A transcrição excedeu o tempo limite.' };
        child.kill('SIGKILL');
      }, env.RUNTIME_STT_TIMEOUT_MS);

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

      const handleEvent = (event: SttEvent) => {
        if (event.type === 'progress' && typeof event.percent === 'number') {
          options.onProgress?.({ percent: Math.max(2, Math.min(98, Math.round(event.percent))), message: event.message });
        } else if (event.type === 'result') {
          resultMeta = event.meta && typeof event.meta === 'object' ? event.meta : {};
        } else if (event.type === 'error') {
          runtimeError = { code: event.code ?? 'ENGINE_UNAVAILABLE', message: event.message ?? 'Falha na transcrição.' };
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
            handleEvent(JSON.parse(line) as SttEvent);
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
            'STT_UNAVAILABLE',
            `Não foi possível iniciar o modelo de transcrição (${env.RUNTIME_PYTHON}): ${error.message}. Configure RUNTIME_PYTHON no .env.`,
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
            fail(new ApiError(409, 'STT_UNAVAILABLE', failure.message));
          } else if (failure.code === 'VALIDATION_ERROR') {
            fail(new ApiError(400, 'VALIDATION_ERROR', failure.message));
          } else if (failure.code === 'STT_INVALID_OUTPUT') {
            fail(new ApiError(422, 'STT_INVALID_OUTPUT', failure.message));
          } else {
            fail(new ApiError(500, 'STT_UNAVAILABLE', failure.message));
          }
          return;
        }
        if (code !== 0) {
          const tail = stderrTail.trim().split(/\r?\n/).slice(-2).join(' | ');
          fail(new ApiError(500, 'STT_UNAVAILABLE', `A transcrição falhou (código ${String(code)}).${tail ? ` Detalhe: ${tail}` : ''}`));
          return;
        }
        const meta = resultMeta ?? {};
        const srt = typeof meta['srt'] === 'string' ? (meta['srt'] as string).trim() : '';
        const text = typeof meta['text'] === 'string' ? (meta['text'] as string).trim() : '';
        if (!srt) {
          fail(new ApiError(422, 'STT_INVALID_OUTPUT', 'O modelo de transcrição não devolveu legendas. Tente novamente.'));
          return;
        }
        const rawCues = typeof meta['cues'] === 'number' ? (meta['cues'] as number) : (srt.match(/-->/g) ?? []).length;
        settled = true;
        cleanup();
        resolve({ text, srt, cues: rawCues, meta });
      });
    });
  } finally {
    await rm(jobFile, { force: true }).catch(() => undefined);
  }
}
