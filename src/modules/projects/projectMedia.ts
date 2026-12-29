import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { env } from '../../config/env.ts';
import { getModelById } from '../../catalog/loader.ts';
import { getModelAvailability, planGeneration } from '../../catalog/plan.ts';
import type { ModelSpec } from '../../catalog/schema.ts';
import { getFfmpegInfo, runFfmpeg } from '../../helpers/ffmpeg.ts';
import { getEngineProvider } from '../../providers/engine/index.ts';
import { runtimePool } from '../../providers/engine/runtimePool.ts';
import { RunCancelledError } from '../../providers/engine/types.ts';
import type { EngineOutput, EngineRunInput, ProgressUpdate, ProviderCtx } from '../../providers/engine/types.ts';
import { ApiError } from '../../exceptions/ApiError.ts';
import type { ProjectRecord, SceneDoc } from '../../types/project.ts';

// ============================================================================
// projectMedia — mídia REAL nos Projetos (quando ENGINE_MODE=local e há
// modelos reais instalados):
//   • keyframes: modelo de imagem (DreamShaper 8, LCM, SD-Turbo…) via LocalProvider
//     (RuntimePool quando ligado), no formato do projeto (lado maior 512);
//   • movimento: AnimateDiff-Lightning (texto→vídeo, 2–10 s, 8 fps) por cena;
//   • narração: TTS local (Piper/Kokoro) por cena com fallback silencioso;
//   • mixagem: concatena as narrações e faz o mux AAC no vídeo final (apad +
//     shortest para preservar a duração do vídeo).
// Sem ENGINE_MODE=local ou sem modelos reais disponíveis, o runner continua
// no caminho simulado (SVG/MP4 colorido/WAV de bipes).
// ============================================================================

export interface RealMediaResult {
  absolutePath: string;
  mime: string;
  ext: string;
  width?: number;
  height?: number;
  durationSec?: number;
  fps?: number;
  modelId: string;
  meta: Record<string, unknown>;
  resolved: Record<string, unknown>;
  params: Record<string, unknown>;
}

/** Escolhe um modelo real utilizável para o tipo (preferido do nó → padrões curados). */
export function pickProjectModel(kind: 'image' | 'video' | 'audio', preferred?: string | null): ModelSpec | null {
  if (env.ENGINE_MODE !== 'local') return null;
  const usable = (id: string | null | undefined, expected: 'image' | 'video' | 'audio'): ModelSpec | null => {
    if (!id) return null;
    const model = getModelById(id);
    if (!model || model.kind !== expected) return null;
    if (!model.routes.some((route) => route.provider === 'local')) return null;
    return getModelAvailability(model, 'local').available ? model : null;
  };
  const preferredModel = usable(preferred, kind);
  if (preferredModel) return preferredModel;
  const fallbacks: Record<'image' | 'video' | 'audio', string[]> = {
    image: ['dreamshaper-8', 'dreamshaper-8-lcm', 'sd-turbo', 'realistic-vision-51', 'sd15-base'],
    video: ['animatediff-lightning'],
    audio: ['piper-pt-br', 'kokoro-pt-br'],
  };
  for (const id of fallbacks[kind]) {
    const model = usable(id, kind);
    if (model) return model;
  }
  return null;
}

function aspectForCatalog(aspectRatio: string): string {
  return aspectRatio === '21:9' ? '16:9' : aspectRatio;
}

/**
 * Executa no runtime local e, se o pool recusar por memória (o projeto alterna
 * modelo de imagem → modelo de vídeo), ejeta os modelos carregados e tenta de
 * novo uma vez — o fluxo do projeto precisa de um modelo por etapa, não de
 * vários simultâneos.
 */
async function runWithPoolEvict(input: EngineRunInput, ctx: ProviderCtx): Promise<EngineOutput> {
  const provider = getEngineProvider('local');
  try {
    return await provider.run(input, ctx);
  } catch (error) {
    if (env.RUNTIME_POOL_ENABLED && error instanceof ApiError && error.code === 'RUNTIME_MEMORY_FULL') {
      await runtimePool.unloadAll().catch(() => undefined);
      return provider.run(input, ctx);
    }
    throw error;
  }
}

function combinedPrompt(project: ProjectRecord, scene: SceneDoc): string {
  return [scene.prompt, project.context.visualStyle]
    .map((part) => String(part ?? '').trim())
    .filter(Boolean)
    .join(', ');
}

/** Gera um keyframe real (imagem) para a cena com o modelo real escolhido. */
export async function generateRealKeyframe(options: {
  jobId: string;
  workDir: string;
  project: ProjectRecord;
  scene: SceneDoc;
  model: ModelSpec;
  nodeParams: Record<string, unknown>;
  onProgress: (update: ProgressUpdate) => void;
  shouldCancel: () => Promise<boolean> | boolean;
}): Promise<RealMediaResult> {
  const sceneDir = path.join(options.workDir, `kf-${options.scene.sceneId}`);
  await mkdir(sceneDir, { recursive: true });
  const prompt = combinedPrompt(options.project, options.scene);
  const negative = (options.scene.negativePrompt || options.project.context.negativePrompt || '').trim();
  // Steps limitados a 8 (o nó do workflow traz 28 do modo simulado): mantém o
  // keyframe real em ~40 s na RX 580 em vez de ~110 s.
  const rawSteps = typeof options.nodeParams['steps'] === 'number' ? options.nodeParams['steps'] : 8;
  const steps = Math.min(8, Math.max(4, rawSteps));
  const guidance = typeof options.nodeParams['guidance'] === 'number' ? options.nodeParams['guidance'] : undefined;
  const plan = planGeneration({
    kind: 'image',
    modelId: options.model.id,
    mode: 't2i',
    params: {
      aspectRatio: aspectForCatalog(options.project.format.aspectRatio),
      resolution: '512',
      steps,
      // 8 bits ≈ 16 bits visualmente e libera VRAM para o modelo de vídeo ficar
      // carregado no pool junto com o de imagem durante o fluxo do projeto.
      quantization: '8',
      ...(guidance !== undefined ? { guidance } : {}),
      ...(options.scene.seed !== null ? { seed: options.scene.seed } : {}),
    },
    media: [],
    prompt,
    negativePrompt: negative,
  });
  if (!plan.ready) {
    throw new ApiError(409, 'GATE_NOT_READY', `O modelo de imagem "${options.model.name}" não pôde ser planejado para o keyframe.`);
  }
  const input: EngineRunInput = {
    jobId: options.jobId,
    generationId: `project-${options.project.projectId}-${options.scene.sceneId}-kf`,
    kind: 'image',
    mode: plan.mode.id,
    model: options.model,
    prompt,
    negativePrompt: plan.model.prompt.supportsNegative ? negative : '',
    params: plan.params,
    resolved: plan.resolved,
    media: [],
    workDir: sceneDir,
    contextFile: null,
    contextTokens: env.RUNTIME_CONTEXT_TOKENS,
  };
  const output = await runWithPoolEvict(input, {
    onProgress: options.onProgress,
    shouldCancel: options.shouldCancel,
  });
  const file = output.files[0];
  if (!file || !existsSync(file.path)) {
    throw new ApiError(500, 'ENGINE_UNAVAILABLE', `O runtime não devolveu a imagem do keyframe da cena "${options.scene.title}".`);
  }
  return {
    absolutePath: file.path,
    mime: file.mime,
    ext: file.ext,
    ...(file.width !== undefined ? { width: file.width } : plan.resolved.width !== undefined ? { width: plan.resolved.width } : {}),
    ...(file.height !== undefined ? { height: file.height } : plan.resolved.height !== undefined ? { height: plan.resolved.height } : {}),
    modelId: options.model.id,
    meta: { ...output.meta, steps: plan.params['steps'] ?? null, seed: plan.params['seed'] ?? null },
    resolved: { ...plan.resolved },
    params: { ...plan.params },
  };
}

/** Gera o clipe de movimento real (AnimateDiff-Lightning) para a cena. */
export async function generateRealMotion(options: {
  jobId: string;
  workDir: string;
  project: ProjectRecord;
  scene: SceneDoc;
  model: ModelSpec;
  nodeParams: Record<string, unknown>;
  onProgress: (update: ProgressUpdate) => void;
  shouldCancel: () => Promise<boolean> | boolean;
}): Promise<RealMediaResult> {
  const sceneDir = path.join(options.workDir, `mv-${options.scene.sceneId}`);
  await mkdir(sceneDir, { recursive: true });
  const prompt = combinedPrompt(options.project, options.scene);
  const negative = (options.scene.negativePrompt || options.project.context.negativePrompt || '').trim();
  const targetDuration = Math.min(10, Math.max(2, Math.round(options.scene.durationSec || 4)));
  const steps = typeof options.nodeParams['steps'] === 'number' ? options.nodeParams['steps'] : undefined;
  const guidance = typeof options.nodeParams['guidance'] === 'number' ? options.nodeParams['guidance'] : undefined;
  const plan = planGeneration({
    kind: 'video',
    modelId: options.model.id,
    mode: 't2v',
    params: {
      aspectRatio: aspectForCatalog(options.project.format.aspectRatio),
      resolution: '480p',
      durationSec: targetDuration,
      quantization: '8',
      ...(steps !== undefined ? { steps } : {}),
      ...(guidance !== undefined ? { guidance } : {}),
      ...(options.scene.seed !== null ? { seed: options.scene.seed } : {}),
    },
    media: [],
    prompt,
    negativePrompt: negative,
  });
  if (!plan.ready) {
    throw new ApiError(409, 'GATE_NOT_READY', `O modelo de vídeo "${options.model.name}" não pôde ser planejado para a cena.`);
  }
  const input: EngineRunInput = {
    jobId: options.jobId,
    generationId: `project-${options.project.projectId}-${options.scene.sceneId}-mv`,
    kind: 'video',
    mode: plan.mode.id,
    model: options.model,
    prompt,
    negativePrompt: plan.model.prompt.supportsNegative ? negative : '',
    params: plan.params,
    resolved: plan.resolved,
    media: [],
    workDir: sceneDir,
    contextFile: null,
    contextTokens: env.RUNTIME_CONTEXT_TOKENS,
  };
  const output = await runWithPoolEvict(input, {
    onProgress: options.onProgress,
    shouldCancel: options.shouldCancel,
  });
  const file = output.files[0];
  if (!file || !existsSync(file.path)) {
    throw new ApiError(500, 'ENGINE_UNAVAILABLE', `O runtime não devolveu o vídeo da cena "${options.scene.title}".`);
  }
  return {
    absolutePath: file.path,
    mime: file.mime,
    ext: file.ext,
    ...(file.width !== undefined ? { width: file.width } : plan.resolved.width !== undefined ? { width: plan.resolved.width } : {}),
    ...(file.height !== undefined ? { height: file.height } : plan.resolved.height !== undefined ? { height: plan.resolved.height } : {}),
    ...(file.durationSec !== undefined ? { durationSec: file.durationSec } : plan.resolved.durationSec !== undefined ? { durationSec: plan.resolved.durationSec } : {}),
    ...(file.fps !== undefined ? { fps: file.fps } : plan.resolved.fps !== undefined ? { fps: plan.resolved.fps } : {}),
    modelId: options.model.id,
    meta: { ...output.meta, steps: plan.params['steps'] ?? null, seed: plan.params['seed'] ?? null },
    resolved: { ...plan.resolved },
    params: { ...plan.params },
  };
}

/** Gera a narração TTS local (Piper/Kokoro) de uma cena. */
export async function generateRealNarration(options: {
  jobId: string;
  workDir: string;
  project: ProjectRecord;
  scene: SceneDoc;
  model: ModelSpec;
  text: string;
  onProgress?: (update: ProgressUpdate) => void;
  shouldCancel: () => Promise<boolean> | boolean;
}): Promise<RealMediaResult> {
  const sceneDir = path.join(options.workDir, `tts-${options.scene.sceneId}`);
  await mkdir(sceneDir, { recursive: true });
  const text = options.text.trim();
  const plan = planGeneration({ kind: 'audio', modelId: options.model.id, mode: 't2a', params: {}, media: [], prompt: text });
  const input: EngineRunInput = {
    jobId: options.jobId,
    generationId: `project-${options.project.projectId}-${options.scene.sceneId}-tts`,
    kind: 'audio',
    mode: plan.mode.id,
    model: options.model,
    prompt: text,
    negativePrompt: '',
    params: plan.params,
    resolved: {},
    media: [],
    workDir: sceneDir,
    contextFile: null,
    contextTokens: env.RUNTIME_CONTEXT_TOKENS,
  };
  const output = await getEngineProvider('local').run(input, {
    onProgress: options.onProgress ?? (() => undefined),
    shouldCancel: options.shouldCancel,
  });
  const file = output.files[0];
  if (!file || !existsSync(file.path)) {
    throw new ApiError(500, 'ENGINE_UNAVAILABLE', `O runtime de áudio não devolveu a narração da cena "${options.scene.title}".`);
  }
  return {
    absolutePath: file.path,
    mime: file.mime,
    ext: file.ext,
    ...(file.durationSec !== undefined ? { durationSec: file.durationSec } : {}),
    modelId: options.model.id,
    meta: { ...output.meta },
    resolved: {},
    params: { ...plan.params },
  };
}

/**
 * Concatena as narrações (WAV) e faz o mux AAC no vídeo final, preservando a
 * duração do vídeo (apad + shortest). Devolve true se o arquivo final foi gerado.
 */
export async function muxNarrationIntoVideo(options: {
  videoPath: string;
  narrationPaths: string[];
  tmpDir: string;
  outputPath: string;
  shouldCancel?: () => Promise<boolean> | boolean;
}): Promise<boolean> {
  if (options.narrationPaths.length === 0) return false;
  const ffmpeg = getFfmpegInfo();
  if (!ffmpeg.available) return false;
  await mkdir(options.tmpDir, { recursive: true });
  const listPath = path.join(options.tmpDir, 'narration-list.txt');
  const listContent = options.narrationPaths
    .map((file) => `file '${file.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`)
    .join('\n');
  await writeFile(listPath, `${listContent}\n`, 'utf-8');
  const narrationPath = path.join(options.tmpDir, 'narration.wav');
  try {
    const concat = await runFfmpeg(
      ['-y', '-hide_banner', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', listPath, '-c:a', 'pcm_s16le', narrationPath],
      { timeoutMs: 120_000, ...(options.shouldCancel ? { shouldCancel: options.shouldCancel } : {}) },
    );
    if (concat.cancelled) throw new Error('CANCELLED');
    if (concat.code !== 0 || !existsSync(narrationPath)) return false;
    const mux = await runFfmpeg(
      [
        '-y',
        '-hide_banner',
        '-loglevel',
        'error',
        '-i',
        options.videoPath,
        '-i',
        narrationPath,
        '-filter_complex',
        '[1:a]apad[a]',
        '-map',
        '0:v:0',
        '-map',
        '[a]',
        '-c:v',
        'copy',
        '-c:a',
        'aac',
        '-b:a',
        '160k',
        '-ar',
        '44100',
        '-ac',
        '2',
        '-shortest',
        '-movflags',
        '+faststart',
        options.outputPath,
      ],
      { timeoutMs: 300_000, ...(options.shouldCancel ? { shouldCancel: options.shouldCancel } : {}) },
    );
    if (mux.cancelled) throw new Error('CANCELLED');
    return mux.code === 0 && existsSync(options.outputPath);
  } catch (error) {
    if (error instanceof Error && error.message === 'CANCELLED') throw new RunCancelledError();
    return false;
  }
}
