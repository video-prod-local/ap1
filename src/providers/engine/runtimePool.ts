import { spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { env } from '../../config/env.ts';
import type { ModelSpec } from '../../catalog/schema.ts';
import { isModelInstalled, isPipelineSupported, unavailableMessage } from '../../catalog/plan.ts';
import { ApiError } from '../../exceptions/ApiError.ts';
import { modelsRoot, runtimeLibsAbsolute, runtimeScriptAbsolute } from '../../helpers/paths.ts';
import type { ApiErrorCode } from '../../exceptions/ApiError.ts';
import type { EngineOutput, EngineOutputFile, EngineRunInput, ProviderCtx } from './types.ts';
import { RunCancelledError } from './types.ts';

// ============================================================================
// RuntimePool — modelos CARREGADOS no runtime local (estilo LM Studio).
//
// Cada modelo carregado vive num processo Python filho (`estudio_runtime.py
// --serve`) que mantém o pipeline na memória (GPU/RAM) entre gerações. É
// possível ter vários modelos carregados ao mesmo tempo desde que caibam no
// orçamento de VRAM/RAM: o pool reserva a memória estimada de cada um e a
// envia para o runtime antes de carregar outro.
//
// Operações (load/unload/generate) são serializadas numa fila interna — o
// worker já roda um job por vez (MAX_CONCURRENT_JOBS=1), então não há disputa
// pela GPU. Cancelar/timeout de uma geração mata o processo daquele modelo (o
// modelo é descarregado e recarregado no próximo take). Modelos ociosos são
// descarregados após RUNTIME_IDLE_UNLOAD_MS.
// ============================================================================

const GB = 1024 ** 3;
const QUANTIZATION_VALUES = ['auto', '16', '8', '4', '2', '1'] as const;
export type QuantizationOption = (typeof QUANTIZATION_VALUES)[number];

export interface LoadOptions {
  quantization: QuantizationOption;
  contextTokens: number;
}

export interface LoadedModelView {
  modelId: string;
  name: string;
  kind: 'image' | 'video' | 'audio' | 'text' | 'vision' | 'speech';
  options: LoadOptions;
  pipeline: string;
  precision: string;
  device: string;
  memoryTier: string;
  memoryTierLabel: string;
  quantizationBits: number;
  quantizedLayers: number;
  scheduler: string;
  loadSec: number;
  loadedAt: string;
  lastUsedAt: string;
  busy: boolean;
  planVramBytes: number;
  planRamBytes: number;
  estimatedVramGb: number;
  estimatedRamGb: number;
  weightsFp16Bytes: number | null;
  vramBudgetGb: number | null;
  ramTotalGb: number | null;
  contextTokens: number;
}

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
  id?: string;
  ok?: boolean;
  percent?: number;
  message?: string;
  code?: string;
  files?: RuntimeFile[];
  meta?: Record<string, unknown>;
  cached?: boolean;
  unloaded?: number;
}

interface PendingRequest {
  resolve: (event: RuntimeEvent) => void;
  reject: (error: Error) => void;
  onProgress?: (event: RuntimeEvent) => void;
}

interface LoadedEntry {
  modelId: string;
  model: ModelSpec;
  options: LoadOptions;
  key: string;
  child: ChildProcessWithoutNullStreams;
  meta: Record<string, unknown>;
  loadedAt: string;
  lastUsedAt: string;
  busy: boolean;
  pending: Map<string, PendingRequest>;
  seq: number;
  buffer: string;
  stderrTail: string;
  closed: boolean;
  ready: Promise<void>;
  resolveReady: (() => void) | null;
  rejectReady: ((error: Error) => void) | null;
  idleTimer: NodeJS.Timeout | null;
}

function nowIso(): string {
  return new Date().toISOString();
}

function extFromMime(mime: string): string {
  if (mime === 'image/png') return 'png';
  if (mime === 'image/jpeg') return 'jpg';
  if (mime === 'image/webp') return 'webp';
  if (mime === 'video/mp4') return 'mp4';
  return 'bin';
}

export function normalizeLoadOptions(model: ModelSpec, input: { quantization?: unknown; contextTokens?: unknown }): LoadOptions {
  const rawQuant = input.quantization === undefined || input.quantization === null || input.quantization === '' ? 'auto' : String(input.quantization).trim().toLowerCase();
  if (!(QUANTIZATION_VALUES as readonly string[]).includes(rawQuant)) {
    throw ApiError.badRequest(
      `Quantização inválida: "${rawQuant}". Use auto, 16, 8, 4, 2 ou 1.`,
      'VALIDATION_ERROR',
      { quantization: rawQuant, options: [...QUANTIZATION_VALUES] },
    );
  }
  let contextTokens: number;
  if (input.contextTokens === undefined || input.contextTokens === null) {
    contextTokens = env.RUNTIME_CONTEXT_TOKENS;
  } else {
    contextTokens = Math.round(Number(input.contextTokens));
    if (!Number.isFinite(contextTokens) || contextTokens < 256 || contextTokens > 32768) {
      throw ApiError.badRequest('O contexto (tokens) deve ser um número inteiro entre 256 e 32768.', 'VALIDATION_ERROR', {
        contextTokens: input.contextTokens,
      });
    }
  }
  void model;
  return { quantization: rawQuant as QuantizationOption, contextTokens };
}

export function supportedPipelineLabel(): string {
  return 'imagem sd15, sd15-lcm e sd-turbo; vídeo animatediff';
}

export class RuntimePool {
  private entries = new Map<string, LoadedEntry>();
  private chain: Promise<void> = Promise.resolve();

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const result = this.chain.then(task, task);
    this.chain = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  list(): LoadedModelView[] {
    return [...this.entries.values()].map((entry) => this.toView(entry)).sort((a, b) => a.loadedAt.localeCompare(b.loadedAt));
  }

  find(modelId: string): LoadedModelView | null {
    const entry = this.entries.get(modelId);
    return entry ? this.toView(entry) : null;
  }

  /** Carrega (ou reaproveita) um modelo no runtime local com as opções de memória/contexto. */
  loadModel(
    model: ModelSpec,
    optionsInput: { quantization?: unknown; contextTokens?: unknown } = {},
    onProgress?: (event: { percent?: number; message?: string }) => void,
  ): Promise<LoadedModelView> {
    const options = normalizeLoadOptions(model, optionsInput);
    return this.enqueue(async () => {
      const entry = await this.ensureLoadedInternal(model, options, onProgress);
      return this.toView(entry);
    });
  }

  unloadModel(modelId: string): Promise<{ modelId: string; unloaded: boolean }> {
    return this.enqueue(async () => ({ modelId, unloaded: await this.unloadInternal(modelId) }));
  }

  unloadAll(): Promise<{ unloaded: number }> {
    return this.enqueue(async () => {
      const ids = [...this.entries.keys()];
      let unloaded = 0;
      for (const id of ids) {
        if (await this.unloadInternal(id)) unloaded += 1;
      }
      return { unloaded };
    });
  }

  /** Executa um take reutilizando o modelo carregado (carrega sob demanda se preciso). */
  generate(input: EngineRunInput, ctx: ProviderCtx): Promise<EngineOutput> {
    return this.enqueue(() => this.generateInternal(input, ctx));
  }

  /** Encerra todos os processos filhos imediatamente (shutdown da API / testes). */
  shutdownSync(): void {
    for (const entry of this.entries.values()) {
      this.clearIdle(entry);
      this.entries.delete(entry.modelId);
      entry.closed = true;
      this.rejectAll(entry, new ApiError(503, 'ENGINE_UNAVAILABLE', 'Runtime local encerrado.'));
      try {
        entry.child.kill('SIGKILL');
      } catch {
        /* já encerrado */
      }
    }
  }

  // --- internos (sempre chamados dentro da fila) -----------------------------

  private async ensureLoadedInternal(
    model: ModelSpec,
    options: LoadOptions,
    onProgress?: (event: { percent?: number; message?: string }) => void,
  ): Promise<LoadedEntry> {
    const runtime = model.runtime;
    if (!runtime || !model.install) {
      throw new ApiError(400, 'VALIDATION_ERROR', `O modelo "${model.name}" é simulado e não pode ser carregado no runtime local.`);
    }
    if (model.kind === 'audio') {
      throw new ApiError(
        400,
        'VALIDATION_ERROR',
        `"${model.name}" é um modelo de áudio: a narração carrega a voz sob demanda a cada take (~1,5 s) e não precisa ficar carregado no Motor.`,
      );
    }
    if (model.kind === 'text') {
      throw new ApiError(
        400,
        'VALIDATION_ERROR',
        `"${model.name}" é um LLM local: ele roda em CPU sob demanda nos Projetos (roteiro/QA) e não entra no pool de modelos carregados.`,
      );
    }
    if (!model.routes.some((route) => route.provider === 'local')) {
      throw ApiError.badRequest(`O modelo "${model.name}" não tem rota de execução local no catálogo.`, 'VALIDATION_ERROR');
    }
    if (!isPipelineSupported(runtime.pipeline, model.kind)) {
      throw new ApiError(
        409,
        'PIPELINE_UNSUPPORTED',
        `O runtime local ainda não executa o pipeline "${runtime.pipeline}" para ${model.kind === 'video' ? 'vídeo' : 'imagem'} (suportados: ${supportedPipelineLabel()}).`,
        { modelId: model.id, pipeline: runtime.pipeline },
      );
    }
    if (!isModelInstalled(model)) {
      throw new ApiError(409, 'MODEL_UNAVAILABLE', unavailableMessage(model, 'MISSING_WEIGHTS'), {
        modelId: model.id,
        reason: 'MISSING_WEIGHTS',
      });
    }

    const key = `${options.quantization}|${options.contextTokens}|${runtime.pipeline}|${runtime.precision}`;
    const existing = this.entries.get(model.id);
    if (existing && !existing.closed && existing.key === key) {
      existing.model = model;
      existing.lastUsedAt = nowIso();
      this.touchIdle(existing);
      onProgress?.({ percent: 100, message: 'Modelo já estava carregado.' });
      return existing;
    }
    if (existing) await this.unloadInternal(model.id);

    const entry = this.spawnEntry(model, options, key);
    try {
      await this.waitReady(entry);
      const reply = await this.request(
        entry,
        {
          cmd: 'load',
          model: {
            modelId: model.id,
            modelDir: path.join(modelsRoot(), model.id),
            pipeline: runtime.pipeline,
            precision: runtime.precision,
          },
          options: { quantization: options.quantization, contextTokens: options.contextTokens },
          budget: this.reservationsExcluding(model.id),
        },
        (event) => onProgress?.({ percent: event.percent, message: event.message }),
      );
      if (!reply.ok) {
        throw this.mapLoadError(reply.code, reply.message, model);
      }
      entry.meta = reply.meta && typeof reply.meta === 'object' ? reply.meta : {};
      this.entries.set(model.id, entry);
      entry.lastUsedAt = nowIso();
      this.touchIdle(entry);
      return entry;
    } catch (error) {
      this.disposeEntry(entry);
      throw error;
    }
  }

  private async generateInternal(input: EngineRunInput, ctx: ProviderCtx): Promise<EngineOutput> {
    const model = input.model;
    const runtime = model.runtime;
    if (!runtime) {
      throw new ApiError(503, 'ENGINE_UNAVAILABLE', `O modelo "${model.name}" não declara o pipeline de runtime no catálogo.`);
    }
    const quantizationRaw = input.params['quantization'] ?? 'auto';
    const contextTokensRaw = input.params['contextTokens'] ?? input.contextTokens ?? env.RUNTIME_CONTEXT_TOKENS;
    const options = normalizeLoadOptions(model, { quantization: quantizationRaw, contextTokens: contextTokensRaw });

    const entry = await this.ensureLoadedInternal(model, options, (event) => {
      if (typeof event.percent === 'number') {
        const percent = Math.max(3, Math.min(94, Math.round(3 + (event.percent / 100) * 91)));
        ctx.onProgress({ percent, estimated: true, stage: 'loading', message: event.message ?? 'Carregando o modelo…' });
      }
    });

    entry.busy = true;
    entry.lastUsedAt = nowIso();
    this.clearIdle(entry);

    let cancelReason: 'cancelled' | 'timeout' | null = null;
    const timeoutTimer = setTimeout(() => {
      if (entry.closed || cancelReason !== null) return;
      cancelReason = 'timeout';
      this.killEntry(entry);
    }, env.RUNTIME_TIMEOUT_MS);
    const cancelTimer = setInterval(() => {
      if (entry.closed || cancelReason !== null) return;
      void Promise.resolve(ctx.shouldCancel())
        .then((should) => {
          if (should && !entry.closed && cancelReason === null) {
            cancelReason = 'cancelled';
            this.killEntry(entry);
          }
        })
        .catch(() => undefined);
    }, 250);

    try {
      const task = input.mode === 'i2i' ? 'img2img' : input.kind === 'video' ? 'txt2video' : 'txt2img';
      const startMedia = input.media.find((item) => item.role === 'start_image');
      const params = input.params;
      const job = {
        task,
        pipeline: runtime.pipeline,
        precision: runtime.precision,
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
        quantization: options.quantization,
        contextTokens: options.contextTokens,
        contextFile: input.contextFile ?? null,
        frames: input.resolved.frames ?? null,
        fps: input.resolved.fps ?? null,
        nativeMaxSide: runtime.nativeMaxSide ?? null,
      };

      let terminal: RuntimeEvent | null = null;
      let requestError: unknown = null;
      try {
        terminal = await this.request(entry, { cmd: 'generate', modelId: model.id, job }, (event) => {
          if (typeof event.percent === 'number') {
            const percent = Math.max(3, Math.min(94, Math.round(3 + (event.percent / 100) * 91)));
            const loading = event.percent < 10;
            ctx.onProgress({
              percent,
              estimated: true,
              stage: loading ? 'loading' : 'sampling',
              message: event.message ?? (loading ? 'Carregando o modelo…' : 'Gerando…'),
            });
          }
        });
      } catch (error) {
        requestError = error;
      }

      if (cancelReason === 'cancelled') throw new RunCancelledError();
      if (cancelReason === 'timeout') throw new ApiError(504, 'PROVIDER_TIMEOUT', 'O runtime local excedeu o tempo limite.');
      if (requestError) throw requestError;
      if (!terminal) throw new ApiError(500, 'ENGINE_UNAVAILABLE', 'O runtime local não respondeu.');

      if (terminal.type === 'error') {
        const code = terminal.code ?? 'ENGINE_UNAVAILABLE';
        const message = terminal.message ?? 'Falha no runtime local.';
        const isMemory = code === 'INSUFFICIENT_MEMORY' || code === 'RUNTIME_MEMORY_FULL' || /out of memory|memória|insufficient|vram/i.test(message);
        if (isMemory) {
          // O runtime já descarregou o modelo; garante que o processo também seja encerrado.
          this.disposeEntry(entry);
          throw new ApiError(409, code === 'RUNTIME_MEMORY_FULL' ? 'RUNTIME_MEMORY_FULL' : 'VRAM_INSUFFICIENT', message);
        }
        const errorCode: ApiErrorCode = 'ENGINE_UNAVAILABLE';
        throw new ApiError(500, errorCode, message);
      }

      const resultFiles = Array.isArray(terminal.files) ? terminal.files : [];
      if (resultFiles.length === 0) {
        throw new ApiError(500, 'ENGINE_UNAVAILABLE', 'O runtime local terminou sem gerar arquivo.');
      }
      ctx.onProgress({ percent: 96, estimated: false, stage: 'decoding', message: 'Salvando o resultado…' });

      const workDirPrefix = path.resolve(input.workDir) + path.sep;
      const files: EngineOutputFile[] = [];
      for (const file of resultFiles) {
        const absolute = path.resolve(file.path);
        if (!absolute.startsWith(workDirPrefix)) {
          throw new ApiError(500, 'ENGINE_UNAVAILABLE', 'O runtime local retornou um caminho de arquivo inválido.');
        }
        if (!existsSync(absolute)) {
          throw new ApiError(500, 'ENGINE_UNAVAILABLE', `Arquivo de saída não encontrado: ${path.basename(absolute)}.`);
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
      const resultMeta = terminal.meta && typeof terminal.meta === 'object' ? terminal.meta : {};
      entry.lastUsedAt = nowIso();
      return {
        files,
        meta: {
          mock: false,
          provider: 'local',
          runtime: runtime.pipeline,
          precision: runtime.precision,
          ...resultMeta,
          reusedLoadedModel: true,
          modelLoadedAt: entry.loadedAt,
        },
      };
    } finally {
      clearTimeout(timeoutTimer);
      clearInterval(cancelTimer);
      entry.busy = false;
      if (!entry.closed && this.entries.get(model.id) === entry) {
        entry.lastUsedAt = nowIso();
        this.touchIdle(entry);
      }
    }
  }

  private spawnEntry(model: ModelSpec, options: LoadOptions, key: string): LoadedEntry {
    const script = runtimeScriptAbsolute();
    if (!existsSync(script)) {
      throw new ApiError(503, 'ENGINE_UNAVAILABLE', `Script do runtime local não encontrado em ${script}. Verifique RUNTIME_SCRIPT no .env.`);
    }
    const libsDir = runtimeLibsAbsolute();
    const pythonPath = [existsSync(libsDir) ? libsDir : '', process.env['PYTHONPATH'] ?? ''].filter(Boolean).join(path.delimiter);
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(env.RUNTIME_PYTHON, ['-u', script, '--serve'], {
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
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (error) {
      throw new ApiError(
        503,
        'ENGINE_UNAVAILABLE',
        `Não foi possível iniciar o runtime local (${env.RUNTIME_PYTHON}): ${error instanceof Error ? error.message : String(error)}. Configure RUNTIME_PYTHON no .env (Motor → Runtime local).`,
      );
    }

    let resolveReady: (() => void) | null = null;
    let rejectReady: ((error: Error) => void) | null = null;
    const ready = new Promise<void>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    // Evita "unhandled rejection" se o processo falhar antes de alguém aguardar o ready.
    ready.catch(() => undefined);

    const entry: LoadedEntry = {
      modelId: model.id,
      model,
      options,
      key,
      child,
      meta: {},
      loadedAt: nowIso(),
      lastUsedAt: nowIso(),
      busy: false,
      pending: new Map(),
      seq: 0,
      buffer: '',
      stderrTail: '',
      closed: false,
      ready,
      resolveReady,
      rejectReady,
      idleTimer: null,
    };

    child.stdout.on('data', (chunk: Buffer) => {
      entry.buffer += chunk.toString('utf-8');
      let newlineIndex = entry.buffer.indexOf('\n');
      while (newlineIndex !== -1) {
        const line = entry.buffer.slice(0, newlineIndex).trim();
        entry.buffer = entry.buffer.slice(newlineIndex + 1);
        newlineIndex = entry.buffer.indexOf('\n');
        if (!line || !line.startsWith('{')) continue;
        let event: RuntimeEvent;
        try {
          event = JSON.parse(line) as RuntimeEvent;
        } catch {
          continue;
        }
        this.handleEvent(entry, event);
      }
    });
    child.stderr.on('data', (chunk: Buffer) => {
      entry.stderrTail = (entry.stderrTail + chunk.toString('utf-8')).slice(-4000);
    });
    child.on('error', (error) => {
      entry.closed = true;
      const apiError = new ApiError(
        503,
        'ENGINE_UNAVAILABLE',
        `Não foi possível iniciar o runtime local (${env.RUNTIME_PYTHON}): ${error.message}. Configure RUNTIME_PYTHON no .env (Motor → Runtime local).`,
      );
      this.failReady(entry, apiError);
      this.rejectAll(entry, apiError);
      this.forget(entry);
    });
    child.on('close', (code) => {
      entry.closed = true;
      this.clearIdle(entry);
      const tail = entry.stderrTail.trim().split(/\r?\n/).slice(-2).join(' | ');
      const apiError = new ApiError(
        500,
        'ENGINE_UNAVAILABLE',
        `O runtime local foi encerrado (código ${String(code)}).${tail ? ` Detalhe: ${tail}` : ''}`,
      );
      this.failReady(entry, apiError);
      this.rejectAll(entry, apiError);
      this.forget(entry);
    });
    return entry;
  }

  private handleEvent(entry: LoadedEntry, event: RuntimeEvent): void {
    if (event.type === 'ready') {
      entry.resolveReady?.();
      entry.resolveReady = null;
      entry.rejectReady = null;
      return;
    }
    if (!event.id) return;
    const pending = entry.pending.get(event.id);
    if (!pending) return;
    if (event.type === 'progress') {
      pending.onProgress?.(event);
      return;
    }
    if (event.type === 'log') return;
    entry.pending.delete(event.id);
    pending.resolve(event);
  }

  private request(
    entry: LoadedEntry,
    payload: Record<string, unknown>,
    onProgress?: (event: RuntimeEvent) => void,
  ): Promise<RuntimeEvent> {
    return new Promise<RuntimeEvent>((resolve, reject) => {
      if (entry.closed) {
        reject(new ApiError(503, 'ENGINE_UNAVAILABLE', 'O runtime local foi encerrado.'));
        return;
      }
      const id = String((entry.seq += 1));
      entry.pending.set(id, { resolve, reject, ...(onProgress ? { onProgress } : {}) });
      try {
        entry.child.stdin.write(`${JSON.stringify({ ...payload, id })}\n`);
      } catch (error) {
        entry.pending.delete(id);
        reject(new ApiError(503, 'ENGINE_UNAVAILABLE', `Falha ao enviar comando ao runtime local: ${error instanceof Error ? error.message : String(error)}`));
      }
    });
  }

  private waitReady(entry: LoadedEntry): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      if (entry.closed) {
        reject(new ApiError(503, 'ENGINE_UNAVAILABLE', 'O runtime local foi encerrado antes de iniciar.'));
        return;
      }
      const timer = setTimeout(() => {
        reject(new ApiError(503, 'ENGINE_UNAVAILABLE', 'O runtime local não respondeu ao iniciar (timeout).'));
      }, 30_000);
      timer.unref?.();
      entry.ready.then(
        () => {
          clearTimeout(timer);
          resolve();
        },
        (error: Error) => {
          clearTimeout(timer);
          reject(error);
        },
      );
    });
  }

  private async unloadInternal(modelId: string): Promise<boolean> {
    const entry = this.entries.get(modelId);
    if (!entry) return false;
    this.clearIdle(entry);
    this.entries.delete(modelId);
    try {
      if (!entry.closed) {
        await Promise.race([
          this.request(entry, { cmd: 'shutdown' }).catch(() => undefined),
          new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, 1500);
            timer.unref?.();
          }),
        ]);
      }
    } catch {
      /* encerra à força abaixo */
    }
    this.disposeEntry(entry);
    return true;
  }

  private killEntry(entry: LoadedEntry): void {
    try {
      entry.child.kill('SIGKILL');
    } catch {
      /* já encerrado */
    }
  }

  /** Encerra o processo e esquece a entrada (usado em erro/descarregamento). */
  private disposeEntry(entry: LoadedEntry): void {
    this.clearIdle(entry);
    if (this.entries.get(entry.modelId) === entry) this.entries.delete(entry.modelId);
    const alreadyClosed = entry.closed;
    entry.closed = true;
    this.rejectAll(entry, new ApiError(503, 'ENGINE_UNAVAILABLE', 'Runtime local encerrado.'));
    if (!alreadyClosed) this.killEntry(entry);
  }

  private forget(entry: LoadedEntry): void {
    if (this.entries.get(entry.modelId) === entry) this.entries.delete(entry.modelId);
  }

  private failReady(entry: LoadedEntry, error: Error): void {
    const reject = entry.rejectReady;
    entry.resolveReady = null;
    entry.rejectReady = null;
    reject?.(error);
  }

  private rejectAll(entry: LoadedEntry, error: Error): void {
    const pending = [...entry.pending.values()];
    entry.pending.clear();
    for (const item of pending) item.reject(error);
  }

  private reservationsExcluding(modelId: string): { reservedVramBytes: number; reservedRamBytes: number } {
    let reservedVramBytes = 0;
    let reservedRamBytes = 0;
    for (const entry of this.entries.values()) {
      if (entry.modelId === modelId || entry.closed) continue;
      const vram = entry.meta['planVramBytes'];
      const ram = entry.meta['planRamBytes'];
      if (typeof vram === 'number') reservedVramBytes += vram;
      if (typeof ram === 'number') reservedRamBytes += ram;
    }
    return { reservedVramBytes, reservedRamBytes };
  }

  private touchIdle(entry: LoadedEntry): void {
    this.clearIdle(entry);
    const ms = env.RUNTIME_IDLE_UNLOAD_MS;
    if (ms <= 0) return;
    entry.idleTimer = setTimeout(() => {
      entry.idleTimer = null;
      void this.enqueue(async () => {
        const current = this.entries.get(entry.modelId);
        if (current === entry && !entry.busy) {
          await this.unloadInternal(entry.modelId);
        }
      }).catch(() => undefined);
    }, ms);
    entry.idleTimer.unref?.();
  }

  private clearIdle(entry: LoadedEntry): void {
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
  }

  private mapLoadError(code: string | undefined, message: string | undefined, model: ModelSpec): ApiError {
    if (code === 'PIPELINE_UNSUPPORTED') {
      return new ApiError(409, 'PIPELINE_UNSUPPORTED', message ?? `O runtime local ainda não executa o pipeline de "${model.name}".`);
    }
    if (code === 'RUNTIME_MEMORY_FULL') {
      return new ApiError(409, 'RUNTIME_MEMORY_FULL', message ?? 'A memória disponível já está reservada por outros modelos carregados.', {
        modelId: model.id,
      });
    }
    if (code === 'INSUFFICIENT_MEMORY') {
      return new ApiError(409, 'VRAM_INSUFFICIENT', message ?? `Não foi possível carregar "${model.name}" com a memória disponível.`, {
        modelId: model.id,
      });
    }
    if (code === 'MODEL_NOT_FOUND') {
      return new ApiError(409, 'MODEL_UNAVAILABLE', message ?? `Os arquivos de "${model.name}" não foram encontrados.`, {
        modelId: model.id,
        reason: 'MISSING_WEIGHTS',
      });
    }
    return new ApiError(500, 'ENGINE_UNAVAILABLE', message ?? 'Não foi possível carregar o modelo no runtime local.');
  }

  private toView(entry: LoadedEntry): LoadedModelView {
    const meta = entry.meta;
    const num = (key: string): number => (typeof meta[key] === 'number' ? (meta[key] as number) : 0);
    const str = (key: string, fallback = ''): string => (typeof meta[key] === 'string' ? (meta[key] as string) : fallback);
    const planVramBytes = num('planVramBytes');
    const planRamBytes = num('planRamBytes');
    return {
      modelId: entry.modelId,
      name: entry.model.name,
      kind: entry.model.kind,
      options: entry.options,
      pipeline: str('pipeline', entry.model.runtime?.pipeline ?? 'sd15'),
      precision: str('precision', entry.model.runtime?.precision ?? 'fp16'),
      device: str('device', '—'),
      memoryTier: str('memoryTier', 'gpu_full'),
      memoryTierLabel: str('memoryTierLabel', ''),
      quantizationBits: num('quantizationBits'),
      quantizedLayers: num('quantizedLayers'),
      scheduler: str('scheduler', ''),
      loadSec: num('loadSec'),
      loadedAt: entry.loadedAt,
      lastUsedAt: entry.lastUsedAt,
      busy: entry.busy,
      planVramBytes,
      planRamBytes,
      estimatedVramGb: Math.round((planVramBytes / GB) * 100) / 100,
      estimatedRamGb: Math.round((planRamBytes / GB) * 100) / 100,
      weightsFp16Bytes: typeof meta['weightsFp16Bytes'] === 'number' ? (meta['weightsFp16Bytes'] as number) : null,
      vramBudgetGb: typeof meta['vramBudgetGb'] === 'number' ? (meta['vramBudgetGb'] as number) : null,
      ramTotalGb: typeof meta['ramTotalGb'] === 'number' ? (meta['ramTotalGb'] as number) : null,
      contextTokens: entry.options.contextTokens,
    };
  }
}

export const runtimePool = new RuntimePool();
