import { randomInt } from 'node:crypto';
import { existsSync } from 'node:fs';
import { env } from '../config/env.ts';
import { ApiError } from '../exceptions/ApiError.ts';
import { modelFilePath } from '../helpers/paths.ts';
import { getModelById } from './loader.ts';
import type { ModeSpec, ModelSpec, ParamSpec, RouteSpec } from './schema.ts';
import type { GenerationKind } from '../enums/generation.ts';

// ============================================================================
// plan.ts — normaliza parâmetros contra o schema do modelo, deriva o modo a
// partir das mídias, escolhe a rota do provider ativo, aplica transforms
// (tamanho/duração/fps) e estima ETA. Fonte da verdade das regras do gerador.
// ============================================================================

export type UnavailableReason = 'DISABLED' | 'PROVIDER_MISMATCH' | 'VRAM_INSUFFICIENT' | 'MISSING_WEIGHTS' | 'PIPELINE_UNSUPPORTED';

/** Pipelines de imagem que o runtime local (Python/diffusers) executa hoje. */
export const IMAGE_LOCAL_PIPELINES = ['sd15', 'sd15-lcm', 'sd-turbo', 'sdxl'] as const;
/** Pipelines de vídeo (AnimateDiff-Lightning sobre SD 1.5 no runtime local). */
export const VIDEO_LOCAL_PIPELINES = ['animatediff'] as const;
/** Pipelines de áudio (narração TTS local: Piper e Kokoro ONNX em CPU). */
export const AUDIO_LOCAL_PIPELINES = ['piper', 'kokoro'] as const;
/** Pipeline de texto (LLM local para roteiro/QA dos projetos — transformers em CPU). */
export const TEXT_LOCAL_PIPELINES = ['llm'] as const;
/** Pipeline de visão (VLM pequeno para analisar referências — carregado só na análise e descarregado). */
export const VISION_LOCAL_PIPELINES = ['vlm'] as const;
/** Pipeline de fala (STT — Whisper local para transcrever áudio e gerar legendas SRT no Editor). */
export const SPEECH_LOCAL_PIPELINES = ['stt'] as const;
/** Todos os pipelines locais habilitados (imagem + vídeo + áudio + texto + visão + fala). */
export const SUPPORTED_LOCAL_PIPELINES = [
  ...IMAGE_LOCAL_PIPELINES,
  ...VIDEO_LOCAL_PIPELINES,
  ...AUDIO_LOCAL_PIPELINES,
  ...TEXT_LOCAL_PIPELINES,
  ...VISION_LOCAL_PIPELINES,
  ...SPEECH_LOCAL_PIPELINES,
] as const;

export function isImagePipelineSupported(pipeline: string | null | undefined): boolean {
  return Boolean(pipeline && (IMAGE_LOCAL_PIPELINES as readonly string[]).includes(pipeline));
}

export function isVideoPipelineSupported(pipeline: string | null | undefined): boolean {
  return Boolean(pipeline && (VIDEO_LOCAL_PIPELINES as readonly string[]).includes(pipeline));
}

export function isAudioPipelineSupported(pipeline: string | null | undefined): boolean {
  return Boolean(pipeline && (AUDIO_LOCAL_PIPELINES as readonly string[]).includes(pipeline));
}

export function isTextPipelineSupported(pipeline: string | null | undefined): boolean {
  return Boolean(pipeline && (TEXT_LOCAL_PIPELINES as readonly string[]).includes(pipeline));
}

export function isVisionPipelineSupported(pipeline: string | null | undefined): boolean {
  return Boolean(pipeline && (VISION_LOCAL_PIPELINES as readonly string[]).includes(pipeline));
}

export function isSpeechPipelineSupported(pipeline: string | null | undefined): boolean {
  return Boolean(pipeline && (SPEECH_LOCAL_PIPELINES as readonly string[]).includes(pipeline));
}

/** Pipeline suportado pelo runtime local para o tipo de modelo (imagem/vídeo/áudio/texto/visão/fala). */
export function isPipelineSupported(
  pipeline: string | null | undefined,
  kind?: 'image' | 'video' | 'audio' | 'text' | 'vision' | 'speech',
): boolean {
  if (kind === 'image') return isImagePipelineSupported(pipeline);
  if (kind === 'video') return isVideoPipelineSupported(pipeline);
  if (kind === 'audio') return isAudioPipelineSupported(pipeline);
  if (kind === 'text') return isTextPipelineSupported(pipeline);
  if (kind === 'vision') return isVisionPipelineSupported(pipeline);
  if (kind === 'speech') return isSpeechPipelineSupported(pipeline);
  return Boolean(pipeline && (SUPPORTED_LOCAL_PIPELINES as readonly string[]).includes(pipeline));
}

export interface ModelAvailability {
  available: boolean;
  unavailableReason: UnavailableReason | null;
}

export interface PlanInput {
  kind: GenerationKind;
  modelId: string;
  mode?: string | undefined;
  params?: Record<string, unknown> | undefined;
  media: Array<{ role: string }>;
  prompt?: string | undefined;
  negativePrompt?: string | undefined;
}

export interface ResolvedValues {
  width?: number;
  height?: number;
  fps?: number;
  frames?: number;
  durationSec?: number;
}

export interface PlanResult {
  model: ModelSpec;
  provider: 'mock' | 'local';
  route: RouteSpec;
  mode: ModeSpec;
  params: Record<string, unknown>;
  resolved: ResolvedValues;
  etaSec: number | null;
  timeoutSec: number;
  warnings: string[];
  missingMedia: string[];
  ready: boolean;
}

const SEED_MAX = 4_294_967_295;
const ASPECT_RATIOS: Record<string, [number, number]> = {
  '16:9': [16, 9],
  '9:16': [9, 16],
  '1:1': [1, 1],
  '4:3': [4, 3],
  '3:4': [3, 4],
  '21:9': [21, 9],
};
const VIDEO_LONG_SIDE: Record<string, number> = {
  '480p': 854,
  '720p': 1280,
  '1080p': 1920,
};
const VIDEO_SHORT_SIDE: Record<string, number> = {
  '480p': 480,
  '720p': 720,
  '1080p': 1080,
};

export function activeProvider(): 'mock' | 'local' {
  return env.ENGINE_MODE;
}

export function isPromptRequired(mode: ModeSpec): boolean {
  return mode.id.startsWith('t2') || mode.id === 'i2i';
}

/** Todos os arquivos de `install.files` existem em MODELS_DIR/<modelId>/ ? */
export function isModelInstalled(model: ModelSpec): boolean {
  if (!model.install || model.install.files.length === 0) return false;
  try {
    return model.install.files.every((file) => existsSync(modelFilePath(model.id, file.dest ?? file.path)));
  } catch {
    return false;
  }
}

/**
 * Disponibilidade do modelo no provider ativo:
 *  - mock: precisa de rota mock;
 *  - local: rota local exige pesos instalados; modelo só-mock continua
 *    disponível como "Simulado" (fallback de rascunho enquanto o catálogo real cresce).
 */
export function getModelAvailability(model: ModelSpec, provider: 'mock' | 'local' = activeProvider()): ModelAvailability {
  if (model.status === 'disabled') return { available: false, unavailableReason: 'DISABLED' };
  const routes = model.routes.filter((route) => route.provider === provider);
  if (routes.length === 0) {
    const hasMockFallback = provider === 'local' && model.routes.some((route) => route.provider === 'mock');
    if (!hasMockFallback) return { available: false, unavailableReason: 'PROVIDER_MISMATCH' };
    return { available: true, unavailableReason: null };
  }
  if (provider === 'local') {
    if (!model.runtime || !isPipelineSupported(model.runtime.pipeline, model.kind)) {
      return { available: false, unavailableReason: 'PIPELINE_UNSUPPORTED' };
    }
    if (!isModelInstalled(model)) {
      return { available: false, unavailableReason: 'MISSING_WEIGHTS' };
    }
  }
  return { available: true, unavailableReason: null };
}

/** Rotas candidatas: as do provider ativo; em modo local, cai para mock se o modelo não tiver rota local. */
export function candidateRoutes(model: ModelSpec, provider: 'mock' | 'local' = activeProvider()): RouteSpec[] {
  const primary = model.routes.filter((route) => route.provider === provider);
  if (primary.length > 0) return primary;
  if (provider === 'local') return model.routes.filter((route) => route.provider === 'mock');
  return [];
}

/** Tamanho total aproximado (bytes) dos arquivos declarados no `install` do modelo. */
export function installSizeBytes(model: ModelSpec): number | null {
  if (!model.install) return null;
  const declared = model.install.files.map((file) => file.sizeBytes ?? 0);
  if (declared.some((size) => size === 0)) return null;
  return declared.reduce((sum, size) => sum + size, 0);
}

function clampNumber(value: number, min: number | undefined, max: number | undefined): { value: number; clamped: boolean } {
  let next = value;
  let clamped = false;
  if (min !== undefined && next < min) {
    next = min;
    clamped = true;
  }
  if (max !== undefined && next > max) {
    next = max;
    clamped = true;
  }
  return { value: next, clamped };
}

function describeParam(param: ParamSpec): string {
  return param.label || param.name;
}

export function normalizeParams(
  model: ModelSpec,
  input: Record<string, unknown>,
  warnings: string[],
): Record<string, unknown> {
  const out: Record<string, unknown> = {};

  for (const param of model.params) {
    const raw = input[param.name];
    const isBlank = raw === undefined || raw === null || (typeof raw === 'string' && raw.trim() === '');
    const hasValue = param.type === 'text' ? raw !== undefined && raw !== null : !isBlank;
    const label = describeParam(param);

    switch (param.type) {
      case 'seed': {
        if (!hasValue) {
          out[param.name] = randomInt(0, SEED_MAX);
          break;
        }
        const parsed = Number(raw);
        const numeric = Number.isFinite(parsed) ? Math.trunc(parsed) : randomInt(0, SEED_MAX);
        if (Number.isFinite(parsed)) {
          const clamped = clampNumber(numeric, 0, SEED_MAX);
          if (clamped.clamped) warnings.push(`${label} ajustada para ${clamped.value} (faixa 0–${SEED_MAX}).`);
          out[param.name] = clamped.value;
        } else {
          warnings.push(`${label} inválida — foi gerada uma seed aleatória.`);
          out[param.name] = numeric;
        }
        break;
      }
      case 'enum': {
        const options = (param.options ?? []).map(String);
        const fallback = param.default !== undefined ? String(param.default) : options[0] ?? '';
        if (!hasValue) {
          out[param.name] = fallback;
          break;
        }
        const value = String(raw);
        if (options.includes(value)) {
          out[param.name] = value;
        } else {
          out[param.name] = fallback;
          warnings.push(`${label} ajustada para "${fallback}" — opções: ${options.join(', ')}.`);
        }
        break;
      }
      case 'int': {
        const fallback = param.default !== undefined ? Number(param.default) : (param.min ?? 0);
        const parsed = hasValue ? Number(raw) : fallback;
        let value = Number.isFinite(parsed) ? Math.round(parsed) : fallback;
        if (!hasValue && param.default === undefined && param.min === undefined) value = 0;
        if (hasValue && !Number.isFinite(parsed)) {
          warnings.push(`${label} inválida — ajustada para ${fallback}.`);
          value = fallback;
        }
        const clamped = clampNumber(value, param.min, param.max);
        if (clamped.clamped) {
          warnings.push(`${label} ajustada para ${clamped.value}${param.unit ? ` ${param.unit}` : ''}.`);
        }
        out[param.name] = clamped.value;
        break;
      }
      case 'float': {
        const fallback = param.default !== undefined ? Number(param.default) : (param.min ?? 0);
        const parsed = hasValue ? Number(raw) : fallback;
        let value = Number.isFinite(parsed) ? parsed : fallback;
        const clamped = clampNumber(value, param.min, param.max);
        value = clamped.value;
        if (clamped.clamped) {
          warnings.push(`${label} ajustado para ${Number(value.toFixed(4))}.`);
        }
        out[param.name] = value;
        break;
      }
      case 'bool': {
        if (!hasValue) {
          out[param.name] = Boolean(param.default ?? false);
          break;
        }
        if (typeof raw === 'boolean') out[param.name] = raw;
        else {
          const normalized = String(raw).trim().toLowerCase();
          out[param.name] = ['true', '1', 'yes', 'on'].includes(normalized);
        }
        break;
      }
      case 'text': {
        if (!hasValue) {
          out[param.name] = param.default !== undefined ? String(param.default) : '';
        } else {
          out[param.name] = String(raw);
        }
        break;
      }
    }
  }

  return out;
}

function roundEven(value: number): number {
  return Math.max(2, Math.round(value / 2) * 2);
}

/** Dimensões personalizadas de imagem (px): múltiplos de 8, entre 64 e 2048. */
export const IMAGE_CUSTOM_MIN_SIDE = 64;
export const IMAGE_CUSTOM_MAX_SIDE = 2048;
export const IMAGE_CUSTOM_STEP = 8;

function roundToStep(value: number, step: number): number {
  return Math.max(step, Math.round(value / step) * step);
}

/** Deriva width/height/fps/frames/durationSec a partir dos parâmetros normalizados. */
export function resolveSize(model: ModelSpec, params: Record<string, unknown>): ResolvedValues {
  const resolved: ResolvedValues = {};
  const customWidth = params['width'];
  const customHeight = params['height'];
  const aspectRaw = params['aspectRatio'];
  if (
    model.kind === 'image' &&
    typeof customWidth === 'number' &&
    typeof customHeight === 'number' &&
    Number.isFinite(customWidth) &&
    Number.isFinite(customHeight) &&
    customWidth > 0 &&
    customHeight > 0
  ) {
    // Dimensões personalizadas de imagem têm precedência sobre proporção + qualidade.
    resolved.width = roundEven(customWidth);
    resolved.height = roundEven(customHeight);
  } else if (typeof aspectRaw === 'string' && ASPECT_RATIOS[aspectRaw]) {
    const ratio = ASPECT_RATIOS[aspectRaw] as [number, number];
    const [rw, rh] = ratio;
    if (model.kind === 'image') {
      const digits = String(params['resolution'] ?? '').match(/\d+/);
      const longSide = digits ? Number(digits[0]) : 1024;
      if (rw >= rh) {
        resolved.width = roundEven(longSide);
        resolved.height = roundEven((longSide * rh) / rw);
      } else {
        resolved.height = roundEven(longSide);
        resolved.width = roundEven((longSide * rw) / rh);
      }
    } else {
      const resKey = String(params['resolution'] ?? '480p');
      if (rw === rh) {
        const side = VIDEO_SHORT_SIDE[resKey] ?? 480;
        resolved.width = roundEven(side);
        resolved.height = roundEven(side);
      } else if (rw > rh) {
        const longSide = VIDEO_LONG_SIDE[resKey] ?? 854;
        resolved.width = roundEven(longSide);
        resolved.height = roundEven((longSide * rh) / rw);
      } else {
        const longSide = VIDEO_LONG_SIDE[resKey] ?? 854;
        resolved.height = roundEven(longSide);
        resolved.width = roundEven((longSide * rw) / rh);
      }
    }
  }

  if (model.kind === 'video') {
    const fpsRaw = params['fps'];
    const fps = typeof fpsRaw === 'number' && fpsRaw > 0 ? fpsRaw : 24;
    resolved.fps = fps;
    if (typeof params['durationSec'] === 'number') {
      resolved.durationSec = params['durationSec'];
      resolved.frames = Math.max(1, Math.round(params['durationSec'] * fps));
    }
  }
  return resolved;
}

function evaluateEta(eta: number | string, vars: Record<string, unknown>): number | null {
  if (typeof eta === 'number') return Math.max(0, Math.round(eta));
  const expr = eta.trim();
  // Avaliador mínimo e restrito (sem acesso a escopo): só aritmética e vars do modelo.
  if (!/^[0-9a-zA-Z_+\-*/().,\s?:<>=!%&|]+$/.test(expr)) return null;
  if (/\b(?:constructor|prototype|this|window|global|process|require|import|eval|Function)\b/.test(expr)) return null;
  try {
    const keys = Object.keys(vars);
    const values = keys.map((key) => vars[key]);
    const fn = new Function(...keys, '"use strict"; return (' + expr + ');') as (...args: unknown[]) => unknown;
    const result = fn(...values);
    if (typeof result === 'number' && Number.isFinite(result)) return Math.max(0, Math.round(result));
    return null;
  } catch {
    return null;
  }
}

function resolveMode(
  model: ModelSpec,
  requestedMode: string | undefined,
  roles: string[],
): { mode: ModeSpec; missingMedia: string[] } {
  const uniqueRoles = [...new Set(roles)];
  const roleSet = new Set(uniqueRoles);

  const describeMissing = (mode: ModeSpec): string[] =>
    mode.media.filter((slot) => slot.required && !roleSet.has(slot.role)).map((slot) => slot.role);

  if (requestedMode) {
    const mode = model.modes.find((item) => item.id === requestedMode);
    if (!mode) {
      throw ApiError.badRequest(
        `O modelo "${model.name}" não oferece o modo "${requestedMode}".`,
        'MODALITY_NOT_SUPPORTED',
        { availableModes: model.modes.map((item) => item.id) },
      );
    }
    const allowed = new Set(mode.media.map((slot) => slot.role));
    const extra = uniqueRoles.filter((role) => !allowed.has(role));
    if (extra.length > 0) {
      throw ApiError.badRequest(`Mídia não aceita neste modo: ${extra.join(', ')}.`, 'UNSUPPORTED_MEDIA', {
        extraRoles: extra,
        allowedRoles: [...allowed],
      });
    }
    return { mode, missingMedia: describeMissing(mode) };
  }

  const exact = model.modes.filter((mode) => {
    const allowed = new Set(mode.media.map((slot) => slot.role));
    const required = mode.media.filter((slot) => slot.required).map((slot) => slot.role);
    return uniqueRoles.every((role) => allowed.has(role)) && required.every((role) => roleSet.has(role));
  });

  if (exact.length > 0) {
    const defaultMode = model.defaultMode;
    const sorted = [...exact].sort((a, b) => {
      if (defaultMode && a.id === defaultMode && b.id !== defaultMode) return -1;
      if (defaultMode && b.id === defaultMode && a.id !== defaultMode) return 1;
      return uniqueRoles.length === 0 ? a.media.length - b.media.length : b.media.length - a.media.length;
    });
    const chosen = sorted[0] as ModeSpec;
    return { mode: chosen, missingMedia: [] };
  }

  if (uniqueRoles.length === 0) {
    const fallback = model.modes.find((mode) => mode.id === model.defaultMode) ?? (model.modes[0] as ModeSpec);
    return { mode: fallback, missingMedia: describeMissing(fallback) };
  }

  // Mídias vieram, mas incompletas/erradas: procura o modo que aceita todas as mídias dadas.
  const partial = model.modes
    .filter((mode) => {
      const allowed = new Set(mode.media.map((slot) => slot.role));
      return uniqueRoles.every((role) => allowed.has(role));
    })
    .sort((a, b) => b.media.length - a.media.length);

  const closest = partial[0];
  if (closest) {
    const missing = describeMissing(closest);
    if (missing.length > 0) return { mode: closest, missingMedia: missing };
  }

  throw ApiError.badRequest('As imagens enviadas não são aceitas por este modelo.', 'UNSUPPORTED_MEDIA', {
    roles: uniqueRoles,
    modes: model.modes.map((mode) => ({ id: mode.id, media: mode.media.map((slot) => slot.role) })),
  });
}

/** Resolve o plano completo de um take (usado no POST /catalog/plan e no create). */
export function planGeneration(input: PlanInput): PlanResult {
  const model = getModelById(input.modelId);
  if (!model) {
    throw ApiError.notFound(`Modelo "${input.modelId}" não encontrado no catálogo.`, 'MODEL_NOT_FOUND');
  }
  if (model.kind !== input.kind) {
    throw ApiError.badRequest(
      `O modelo "${model.name}" gera ${model.kind === 'video' ? 'vídeo' : 'imagem'}, não ${input.kind === 'video' ? 'vídeo' : 'imagem'}.`,
      'MODALITY_NOT_SUPPORTED',
      { modelKind: model.kind, requestedKind: input.kind },
    );
  }

  const provider = activeProvider();
  const availability = getModelAvailability(model, provider);
  if (!availability.available) {
    throw new ApiError(409, 'MODEL_UNAVAILABLE', unavailableMessage(model, availability.unavailableReason), {
      modelId: model.id,
      reason: availability.unavailableReason,
    });
  }

  const providerRoutes = candidateRoutes(model, provider);
  const roles = input.media.map((item) => item.role);
  const { mode, missingMedia } = resolveMode(model, input.mode, roles);

  const route = providerRoutes.find((item) => Object.prototype.hasOwnProperty.call(item.modes, mode.id));
  if (!route) {
    throw new ApiError(400, 'MODALITY_NOT_SUPPORTED', `O modelo "${model.name}" não oferece o modo "${mode.id}" no motor atual.`, {
      mode: mode.id,
      provider,
    });
  }

  const warnings: string[] = [];
  // `contextTokens` sem valor explícito usa o orçamento global RUNTIME_CONTEXT_TOKENS
  // (o YAML declara o parâmetro sem default para não anular o .env).
  const rawParams: Record<string, unknown> = { ...(input.params ?? {}) };
  const rawContextTokens = rawParams['contextTokens'];
  if (
    (rawContextTokens === undefined || rawContextTokens === null || rawContextTokens === '') &&
    model.params.some((param) => param.name === 'contextTokens')
  ) {
    rawParams['contextTokens'] = env.RUNTIME_CONTEXT_TOKENS;
  }
  // Dimensões personalizadas de imagem (params.width/height em px): valem só para
  // modelos de imagem, exigem os dois valores e têm precedência sobre proporção + qualidade.
  const customWidthRaw = rawParams['width'];
  const customHeightRaw = rawParams['height'];
  const hasCustomWidth = customWidthRaw !== undefined && customWidthRaw !== null && String(customWidthRaw).trim() !== '';
  const hasCustomHeight = customHeightRaw !== undefined && customHeightRaw !== null && String(customHeightRaw).trim() !== '';
  delete rawParams['width'];
  delete rawParams['height'];
  let customWidth: number | null = null;
  let customHeight: number | null = null;
  if (hasCustomWidth || hasCustomHeight) {
    if (model.kind !== 'image') {
      warnings.push('Largura/altura personalizadas só valem para imagem — o vídeo usa proporção + qualidade.');
    } else if (!hasCustomWidth || !hasCustomHeight) {
      warnings.push('Informe largura e altura juntas para usar dimensões personalizadas — usando proporção + qualidade.');
    } else {
      const widthNumber = Number(customWidthRaw);
      const heightNumber = Number(customHeightRaw);
      if (!Number.isFinite(widthNumber) || !Number.isFinite(heightNumber)) {
        warnings.push('Dimensões personalizadas inválidas — usando proporção + qualidade.');
      } else {
        const clampedWidth = Math.min(IMAGE_CUSTOM_MAX_SIDE, Math.max(IMAGE_CUSTOM_MIN_SIDE, Math.round(widthNumber)));
        const clampedHeight = Math.min(IMAGE_CUSTOM_MAX_SIDE, Math.max(IMAGE_CUSTOM_MIN_SIDE, Math.round(heightNumber)));
        customWidth = roundToStep(clampedWidth, IMAGE_CUSTOM_STEP);
        customHeight = roundToStep(clampedHeight, IMAGE_CUSTOM_STEP);
        if (customWidth !== widthNumber || customHeight !== heightNumber) {
          warnings.push(
            `Dimensões ajustadas para ${customWidth}×${customHeight} px (múltiplos de ${IMAGE_CUSTOM_STEP}, entre ${IMAGE_CUSTOM_MIN_SIDE} e ${IMAGE_CUSTOM_MAX_SIDE}).`,
          );
        }
      }
    }
  }
  const params = normalizeParams(model, rawParams, warnings);
  if (customWidth !== null && customHeight !== null) {
    params['width'] = customWidth;
    params['height'] = customHeight;
  }
  const resolved = resolveSize(model, params);
  const etaVars: Record<string, unknown> = { ...params, ...resolved, textChars: (input.prompt ?? '').length };
  const etaSec = evaluateEta(route.eta, etaVars);
  if (etaSec === null && typeof route.eta === 'string') {
    warnings.push(`Não foi possível calcular o tempo estimado do modelo "${model.name}".`);
  }

  return {
    model,
    provider: route.provider, // provider efetivo da rota (em modo local pode ser o fallback mock)
    route,
    mode,
    params,
    resolved,
    etaSec,
    timeoutSec: route.timeoutSec ?? 3600,
    warnings,
    missingMedia,
    ready: missingMedia.length === 0,
  };
}

export function unavailableMessage(model: ModelSpec, reason: UnavailableReason | null): string {
  switch (reason) {
    case 'DISABLED':
      return `O modelo "${model.name}" está desativado no catálogo.`;
    case 'PROVIDER_MISMATCH':
      return `O modelo "${model.name}" não funciona no motor atual (${env.ENGINE_MODE === 'mock' ? 'simulado' : 'local'}).`;
    case 'VRAM_INSUFFICIENT':
      return `O modelo "${model.name}" precisa de ${model.minVramGb} GB de VRAM — sua GPU não tem memória suficiente.`;
    case 'PIPELINE_UNSUPPORTED': {
      const pipeline = model.runtime?.pipeline ?? 'desconhecido';
      const supported =
        model.kind === 'audio'
          ? AUDIO_LOCAL_PIPELINES
          : model.kind === 'video'
            ? VIDEO_LOCAL_PIPELINES
            : model.kind === 'text'
              ? TEXT_LOCAL_PIPELINES
              : model.kind === 'vision'
                ? VISION_LOCAL_PIPELINES
                : model.kind === 'speech'
                  ? SPEECH_LOCAL_PIPELINES
                  : IMAGE_LOCAL_PIPELINES;
      return `O runtime local ainda não executa o pipeline "${pipeline}" usado por "${model.name}" (suportados: ${supported.join(', ') || 'nenhum para este tipo'}).`;
    }
    case 'MISSING_WEIGHTS': {
      const size = installSizeBytes(model);
      const sizeLabel = size ? ` (~${(size / (1024 * 1024 * 1024)).toFixed(1)} GB)` : '';
      return `O modelo "${model.name}" ainda não foi instalado. Abra Motor → Hub de modelos e baixe os arquivos${sizeLabel}.`;
    }
    default:
      return `O modelo "${model.name}" não está disponível agora.`;
  }
}
