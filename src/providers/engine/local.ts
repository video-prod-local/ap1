import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { env } from '../../config/env.ts';
import { ApiError } from '../../exceptions/ApiError.ts';
import type { ApiErrorCode } from '../../exceptions/ApiError.ts';
import { modelsRoot, runtimeAudioScriptAbsolute, runtimeLibsAbsolute, runtimeScriptAbsolute } from '../../helpers/paths.ts';
import { runtimePool } from './runtimePool.ts';
import type { EngineOutput, EngineOutputFile, EngineProvider, EngineRunInput, ProviderCtx } from './types.ts';
import { RunCancelledError } from './types.ts';

// ============================================================================
// LocalProvider — executa a inferência no NOSSO runtime local (processos
// Python filhos), sem ComfyUI e sem serviços externos:
//   • imagem: runtime/estudio_runtime.py (torch/diffusers + DirectML/CPU).
//     Com RUNTIME_POOL_ENABLED=true usa o RuntimePool (modelos carregados,
//     estilo LM Studio — pipeline residente na memória, vários modelos).
//   • áudio (narração TTS): runtime/estudio_audio.py (Piper ONNX em CPU).
//     Cada narração carrega só a voz (~60 MB, ~1,5 s), então roda direto.
//
// Protocolo com o filho: JSON por linha no stdout
//   {"type":"progress","percent":0..100,"message":"..."}
//   {"type":"log","message":"..."}
//   {"type":"result","files":[{path,mime,kind,width?,height?,durationSec?,sampleRate?}],"meta":{...}}
//   {"type":"error","code":"...","message":"..."}
// ============================================================================

interface RuntimeFile {
  path: string;
  mime: string;
  kind: 'image' | 'video' | 'audio';
  width?: number;
  height?: number;
  durationSec?: number;
  fps?: number;
  sampleRate?: number;
}

export interface RuntimeEvent {
  type: string;
  percent?: number;
  message?: string;
  code?: string;
  files?: RuntimeFile[];
  meta?: Record<string, unknown>;
}

function extFromMime(mime: string): string {
  if (mime === 'image/png') return 'png';
  if (mime === 'image/jpeg') return 'jpg';
  if (mime === 'image/webp') return 'webp';
  if (mime === 'video/mp4') return 'mp4';
  if (mime === 'audio/wav' || mime === 'audio/x-wav' || mime === 'audio/wave') return 'wav';
  if (mime === 'audio/mpeg') return 'mp3';
  if (mime === 'audio/ogg') return 'ogg';
  return 'bin';
}

const RUNTIME_ERROR_CODES: Record<string, { status: number; code: ApiErrorCode }> = {
  MODEL_UNAVAILABLE: { status: 409, code: 'MODEL_UNAVAILABLE' },
  VALIDATION_ERROR: { status: 400, code: 'VALIDATION_ERROR' },
  PIPELINE_UNSUPPORTED: { status: 409, code: 'PIPELINE_UNSUPPORTED' },
};

export class LocalProvider implements EngineProvider {
  readonly name = 'local' as const;

  async run(input: EngineRunInput, ctx: ProviderCtx): Promise<EngineOutput> {
    if (input.kind === 'audio') {
      return this.runAudio(input, ctx);
    }
    const runtime = input.model.runtime;
    if (!runtime) {
      throw new ApiError(503, 'ENGINE_UNAVAILABLE', `O modelo "${input.model.name}" não declara o pipeline de runtime no catálogo.`);
    }
    const modelDir = path.join(modelsRoot(), input.model.id);
    if (!existsSync(modelDir)) {
      throw new ApiError(409, 'MODEL_UNAVAILABLE', `Os arquivos do modelo "${input.model.name}" não foram encontrados em ${modelDir}. Instale pelo Hub de modelos.`);
    }

    // Modelos carregados (estilo LM Studio): reutiliza o pipeline já na memória
    // (ou carrega sob demanda); vários modelos podem ficar carregados ao mesmo tempo.
    if (env.RUNTIME_POOL_ENABLED) {
      return runtimePool.generate(input, ctx);
    }

    // Caminho legado (job único por take) — usado em testes e como fallback.
    const task = input.mode === 'i2i' ? 'img2img' : input.kind === 'video' ? 'txt2video' : 'txt2img';
    const startMedia = input.media.find((item) => item.role === 'start_image');
    const params = input.params;
    const quantizationRaw = typeof params['quantization'] === 'string' ? params['quantization'] : 'auto';
    const contextTokensRaw = typeof params['contextTokens'] === 'number' ? params['contextTokens'] : input.contextTokens;
    const jobPayload = {
      task,
      pipeline: runtime.pipeline,
      precision: runtime.precision,
      modelDir,
      outputDir: input.workDir,
      prompt: input.prompt,
      negativePrompt: input.negativePrompt,
      width: input.resolved.width ?? 512,
      height: input.resolved.height ?? 512,
      steps: typeof params['steps'] === 'number' ? params['steps'] : 16,
      guidance: typeof params['guidance'] === 'number' ? params['guidance'] : 6.5,
      seed: typeof params['seed'] === 'number' ? params['seed'] : 0,
      strength: typeof params['strength'] === 'number' ? params['strength'] : 0.65,
      initImagePath: startMedia?.absolutePath ?? null,
      // Lógica de memória estilo LM Studio: auto | 16 | 8 | 4 | 2 | 1 bits.
      quantization: quantizationRaw,
      // Contexto em arquivo (JSONL) + orçamento de tokens para o plano de memória.
      contextFile: input.contextFile ?? null,
      contextTokens: typeof contextTokensRaw === 'number' && Number.isFinite(contextTokensRaw) ? contextTokensRaw : env.RUNTIME_CONTEXT_TOKENS,
      // Vídeo (AnimateDiff): quadros/fps resolvidos e lado maior nativo (ampliado no ffmpeg).
      frames: input.resolved.frames ?? null,
      fps: input.resolved.fps ?? null,
      nativeMaxSide: runtime.nativeMaxSide ?? null,
    };
    return this.runPythonJob({
      scriptPath: runtimeScriptAbsolute(),
      scriptLabel: 'RUNTIME_SCRIPT',
      jobFileName: 'runtime-job.json',
      jobPayload,
      input,
      ctx,
      metaBase: { runtime: runtime.pipeline, precision: runtime.precision },
    });
  }

  private async runAudio(input: EngineRunInput, ctx: ProviderCtx): Promise<EngineOutput> {
    const runtime = input.model.runtime;
    if (!runtime || (runtime.pipeline !== 'piper' && runtime.pipeline !== 'kokoro')) {
      throw new ApiError(503, 'ENGINE_UNAVAILABLE', `O modelo de áudio "${input.model.name}" não declara um pipeline de áudio suportado (piper/kokoro) no catálogo.`);
    }
    const modelDir = path.join(modelsRoot(), input.model.id);
    if (!existsSync(modelDir)) {
      throw new ApiError(409, 'MODEL_UNAVAILABLE', `Os arquivos do modelo "${input.model.name}" não foram encontrados em ${modelDir}. Instale pelo Hub de modelos.`);
    }
    const params = input.params;
    const jobPayload = {
      pipeline: runtime.pipeline,
      modelDir,
      outputDir: input.workDir,
      text: input.prompt,
      voice: typeof params['voice'] === 'string' ? params['voice'] : runtime.pipeline === 'kokoro' ? 'pf_dora' : 'faber',
      emotion: typeof params['emotion'] === 'string' ? params['emotion'] : 'neutro',
      emotionIntensity: typeof params['emotionIntensity'] === 'number' ? params['emotionIntensity'] : 0.7,
      speed: typeof params['speed'] === 'number' ? params['speed'] : 1.0,
      pitch: typeof params['pitch'] === 'number' ? params['pitch'] : 0,
      volume: typeof params['volume'] === 'number' ? params['volume'] : 0,
      sentencePauseMs: typeof params['sentencePauseMs'] === 'number' ? params['sentencePauseMs'] : 350,
    };
    return this.runPythonJob({
      scriptPath: runtimeAudioScriptAbsolute(),
      scriptLabel: 'RUNTIME_AUDIO_SCRIPT',
      jobFileName: 'audio-job.json',
      jobPayload,
      input,
      ctx,
      metaBase: { runtime: runtime.pipeline, precision: 'fp16' },
    });
  }

  /** Executa um script do runtime local com job em arquivo e lê eventos JSON por linha. */
  private async runPythonJob(args: {
    scriptPath: string;
    scriptLabel: string;
    jobFileName: string;
    jobPayload: Record<string, unknown>;
    input: EngineRunInput;
    ctx: ProviderCtx;
    metaBase: Record<string, unknown>;
  }): Promise<EngineOutput> {
    const { scriptPath, scriptLabel, jobFileName, jobPayload, input, ctx, metaBase } = args;
    const jobFile = path.join(input.workDir, jobFileName);
    await writeFile(jobFile, JSON.stringify(jobPayload, null, 2), 'utf-8');

    if (!existsSync(scriptPath)) {
      throw new ApiError(503, 'ENGINE_UNAVAILABLE', `Script do runtime local não encontrado em ${scriptPath}. Verifique ${scriptLabel} no .env.`);
    }
    const libsDir = runtimeLibsAbsolute();
    const pythonPath = [existsSync(libsDir) ? libsDir : '', process.env['PYTHONPATH'] ?? ''].filter(Boolean).join(path.delimiter);

    ctx.onProgress({ percent: 2, estimated: true, stage: 'loading', message: 'Iniciando o runtime local…' });

    const workDirPrefix = path.resolve(input.workDir) + path.sep;

    return await new Promise<EngineOutput>((resolve, reject) => {
      const child = spawn(env.RUNTIME_PYTHON, ['-u', scriptPath, jobFile], {
        cwd: process.cwd(),
        windowsHide: true,
        env: {
          ...process.env,
          PYTHONPATH: pythonPath,
          PYTHONIOENCODING: 'utf-8',
          PYTHONUNBUFFERED: '1',
          ESTUDIO_RUNTIME_DEVICE: env.RUNTIME_DEVICE,
          ESTUDIO_RUNTIME_LIBS: libsDir,
          ESTUDIO_GPU_VRAM_GB: String(env.RUNTIME_GPU_VRAM_GB),
          ESTUDIO_VRAM_TARGET_PERCENT: String(env.RUNTIME_VRAM_TARGET_PERCENT),
          ESTUDIO_RUNTIME_FORCE_TIER: env.RUNTIME_FORCE_TIER,
          ESTUDIO_FFMPEG: env.FFMPEG_PATH,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      let settled = false;
      let cancelled = false;
      let stdoutBuffer = '';
      let stderrTail = '';
      let runtimeError: { code: string; message: string } | null = null;
      let resultFiles: RuntimeFile[] | null = null;
      let resultMeta: Record<string, unknown> = {};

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
      const succeed = (output: EngineOutput) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(output);
      };

      const timeoutTimer = setTimeout(() => {
        if (settled) return;
        runtimeError = { code: 'PROVIDER_TIMEOUT', message: 'O runtime local excedeu o tempo limite.' };
        child.kill('SIGKILL');
      }, env.RUNTIME_TIMEOUT_MS);

      const cancelTimer = setInterval(() => {
        if (settled || cancelled) return;
        void Promise.resolve(ctx.shouldCancel())
          .then((should) => {
            if (should && !settled && !cancelled) {
              cancelled = true;
              child.kill('SIGKILL');
            }
          })
          .catch(() => undefined);
      }, 250);

      const handleEvent = (event: RuntimeEvent) => {
        if (event.type === 'progress' && typeof event.percent === 'number') {
          const percent = Math.max(3, Math.min(94, Math.round(3 + (event.percent / 100) * 91)));
          const loading = event.percent < 10;
          ctx.onProgress({
            percent,
            estimated: true,
            stage: loading ? 'loading' : 'sampling',
            message: event.message ?? (loading ? 'Carregando o modelo…' : 'Gerando…'),
          });
        } else if (event.type === 'result') {
          resultFiles = Array.isArray(event.files) ? event.files : [];
          resultMeta = event.meta && typeof event.meta === 'object' ? event.meta : {};
          ctx.onProgress({ percent: 96, estimated: false, stage: 'decoding', message: 'Salvando o resultado…' });
        } else if (event.type === 'error') {
          runtimeError = { code: event.code ?? 'ENGINE_UNAVAILABLE', message: event.message ?? 'Falha no runtime local.' };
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
            handleEvent(JSON.parse(line) as RuntimeEvent);
          } catch {
            /* linha não-JSON (aviso de lib) — ignora */
          }
        }
      });

      child.stderr.on('data', (chunk: Buffer) => {
        stderrTail = (stderrTail + chunk.toString('utf-8')).slice(-4000);
      });

      child.on('error', (error) => {
        fail(
          new ApiError(
            503,
            'ENGINE_UNAVAILABLE',
            `Não foi possível iniciar o runtime local (${env.RUNTIME_PYTHON}): ${error.message}. Configure RUNTIME_PYTHON no .env (Motor → Runtime local).`,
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
          const isTimeout = runtimeError.code === 'PROVIDER_TIMEOUT';
          const isMemory =
            runtimeError.code === 'INSUFFICIENT_MEMORY' || /out of memory|memória|insufficient|alloc|vram/i.test(runtimeError.message);
          const known = RUNTIME_ERROR_CODES[runtimeError.code];
          if (isTimeout) {
            fail(new ApiError(504, 'PROVIDER_TIMEOUT', runtimeError.message));
          } else if (isMemory) {
            fail(new ApiError(500, 'VRAM_INSUFFICIENT', runtimeError.message));
          } else if (known) {
            fail(new ApiError(known.status, known.code, runtimeError.message));
          } else {
            fail(new ApiError(500, 'ENGINE_UNAVAILABLE', runtimeError.message));
          }
          return;
        }
        if (code !== 0) {
          const tail = stderrTail.trim().split(/\r?\n/).slice(-2).join(' | ');
          fail(new ApiError(500, 'ENGINE_UNAVAILABLE', `O runtime local falhou (código ${String(code)}).${tail ? ` Detalhe: ${tail}` : ''}`));
          return;
        }
        if (!resultFiles || resultFiles.length === 0) {
          fail(new ApiError(500, 'ENGINE_UNAVAILABLE', 'O runtime local terminou sem gerar arquivo.'));
          return;
        }
        const files: EngineOutputFile[] = [];
        for (const file of resultFiles) {
          const absolute = path.resolve(file.path);
          if (!absolute.startsWith(workDirPrefix)) {
            fail(new ApiError(500, 'ENGINE_UNAVAILABLE', 'O runtime local retornou um caminho de arquivo inválido.'));
            return;
          }
          if (!existsSync(absolute)) {
            fail(new ApiError(500, 'ENGINE_UNAVAILABLE', `Arquivo de saída não encontrado: ${path.basename(absolute)}.`));
            return;
          }
          files.push({
            path: absolute,
            mime: file.mime,
            kind: file.kind === 'video' ? 'video' : file.kind === 'audio' ? 'audio' : 'image',
            ext: extFromMime(file.mime),
            ...(file.width !== undefined ? { width: file.width } : {}),
            ...(file.height !== undefined ? { height: file.height } : {}),
            ...(file.durationSec !== undefined ? { durationSec: file.durationSec } : {}),
            ...(file.fps !== undefined ? { fps: file.fps } : {}),
          });
        }
        succeed({
          files,
          meta: {
            mock: false,
            provider: 'local',
            ...metaBase,
            ...resultMeta,
          },
        });
      });
    });
  }
}

export const localProvider = new LocalProvider();
