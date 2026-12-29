import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { env } from '../../config/env.ts';
import { ApiError } from '../../exceptions/ApiError.ts';
import { modelsRoot, runtimeLibsAbsolute, runtimeScriptAbsolute } from '../../helpers/paths.ts';
import type { EngineOutput, EngineOutputFile, EngineProvider, EngineRunInput, ProviderCtx } from './types.ts';
import { RunCancelledError } from './types.ts';

// ============================================================================
// LocalProvider — executa a inferência no NOSSO runtime local: um processo
// Python filho (API/runtime/estudio_runtime.py) com torch/diffusers, usando
// DirectML (GPU AMD/Intel/NVIDIA no Windows) ou CPU. Sem ComfyUI e sem
// serviços externos: os pesos vêm do Hub (MODELS_DIR/<modelId>) uma única vez.
//
// Protocolo com o filho: JSON por linha no stdout
//   {"type":"progress","percent":0..100,"message":"..."}
//   {"type":"log","message":"..."}
//   {"type":"result","files":[{path,mime,kind,width,height}],"meta":{...}}
//   {"type":"error","code":"...","message":"..."}
// ============================================================================

interface RuntimeFile {
  path: string;
  mime: string;
  kind: 'image' | 'video';
  width?: number;
  height?: number;
  durationSec?: number;
  fps?: number;
}

interface RuntimeEvent {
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
  return 'bin';
}

export class LocalProvider implements EngineProvider {
  readonly name = 'local' as const;

  async run(input: EngineRunInput, ctx: ProviderCtx): Promise<EngineOutput> {
    if (input.kind !== 'image') {
      throw new ApiError(
        503,
        'ENGINE_UNAVAILABLE',
        'O runtime local de vídeo ainda não está habilitado nesta versão. Use o modo simulado para vídeo ou aguarde o pipeline de vídeo do runtime.',
      );
    }
    const runtime = input.model.runtime;
    if (!runtime) {
      throw new ApiError(503, 'ENGINE_UNAVAILABLE', `O modelo "${input.model.name}" não declara o pipeline de runtime no catálogo.`);
    }
    const modelDir = path.join(modelsRoot(), input.model.id);
    if (!existsSync(modelDir)) {
      throw new ApiError(409, 'MODEL_UNAVAILABLE', `Os arquivos do modelo "${input.model.name}" não foram encontrados em ${modelDir}. Instale pelo Hub de modelos.`);
    }

    const task = input.mode === 'i2i' ? 'img2img' : 'txt2img';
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
    };
    const jobFile = path.join(input.workDir, 'runtime-job.json');
    await writeFile(jobFile, JSON.stringify(jobPayload, null, 2), 'utf-8');

    const script = runtimeScriptAbsolute();
    if (!existsSync(script)) {
      throw new ApiError(503, 'ENGINE_UNAVAILABLE', `Script do runtime local não encontrado em ${script}. Verifique RUNTIME_SCRIPT no .env.`);
    }
    const libsDir = runtimeLibsAbsolute();
    const pythonPath = [existsSync(libsDir) ? libsDir : '', process.env['PYTHONPATH'] ?? ''].filter(Boolean).join(path.delimiter);

    ctx.onProgress({ percent: 2, estimated: true, stage: 'loading', message: 'Iniciando o runtime local…' });

    const workDirPrefix = path.resolve(input.workDir) + path.sep;

    return await new Promise<EngineOutput>((resolve, reject) => {
      const child = spawn(env.RUNTIME_PYTHON, ['-u', script, jobFile], {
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
          ESTUDIO_RUNTIME_FORCE_TIER: env.RUNTIME_FORCE_TIER,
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
          fail(
            new ApiError(
              isTimeout ? 504 : 500,
              isTimeout ? 'PROVIDER_TIMEOUT' : isMemory ? 'VRAM_INSUFFICIENT' : 'ENGINE_UNAVAILABLE',
              runtimeError.message,
            ),
          );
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
            kind: file.kind === 'video' ? 'video' : 'image',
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
            runtime: runtime.pipeline,
            precision: runtime.precision,
            ...resultMeta,
          },
        });
      });
    });
  }
}

export const localProvider = new LocalProvider();
