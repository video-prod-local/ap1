import { z } from 'zod';

// ============================================================================
// Catálogo como dados — nosso próprio formato (sem ComfyUI):
//   • models/<id>.yaml: identidade, licença, params, modos, rotas por provider,
//     `install` (arquivos a baixar de um repositório público pelo nosso Hub)
//     e `runtime` (pipeline que o nosso runtime local executa).
//   • provider 'mock' = assets simulados; provider 'local' = runtime próprio
//     (Python filho: torch/diffusers com DirectML ou CPU).
// ============================================================================

export const paramTypeSchema = z.enum(['enum', 'int', 'float', 'bool', 'seed', 'text']);
export const paramUiSchema = z.enum(['aspect', 'segmented', 'slider', 'switch', 'seed', 'default']);
export const paramGroupSchema = z.enum(['basic', 'advanced']);
export const modelKindSchema = z.enum(['video', 'image', 'audio', 'text', 'vision', 'speech']);
export const modelStatusSchema = z.enum(['active', 'preview', 'disabled']);
export const licenseTierSchema = z.enum(['open_permissive', 'open_restricted', 'non_commercial']);
export const providerNameSchema = z.enum(['mock', 'local']);

export const paramSpecSchema = z.strictObject({
  name: z.string().min(1),
  label: z.string().min(1),
  type: paramTypeSchema,
  default: z.unknown().optional(),
  min: z.number().optional(),
  max: z.number().optional(),
  step: z.number().positive().optional(),
  options: z.array(z.union([z.string(), z.number()])).optional(),
  labels: z.record(z.string(), z.string()).optional(),
  unit: z.string().optional(),
  ui: paramUiSchema.optional(),
  group: paramGroupSchema.optional(),
  visibleIf: z.string().optional(),
  /** Nome do campo equivalente no runtime local (quando difere do nome no formulário). */
  runtimeKey: z.string().optional(),
  description: z.string().optional(),
});

export const mediaSlotSchema = z.strictObject({
  role: z.string().min(1),
  kinds: z.array(z.enum(['image', 'video'])).min(1),
  label: z.string().min(1),
  required: z.boolean().optional(),
  max: z.number().int().positive().optional(),
});

export const modeSpecSchema = z.strictObject({
  id: z.string().min(1),
  label: z.string().min(1),
  media: z.array(mediaSlotSchema).default([]),
});

export const routeSpecSchema = z.strictObject({
  provider: providerNameSchema,
  /** Por modo: `task` é a tarefa executada pelo runtime (ex.: txt2img, img2img). */
  modes: z.record(z.string(), z.strictObject({ task: z.string().optional() })),
  eta: z.union([z.number().nonnegative(), z.string().min(1)]),
  timeoutSec: z.number().int().positive().optional(),
});

/** Pipeline que o NOSSO runtime local executa (Python filho). */
export const runtimeSpecSchema = z.strictObject({
  pipeline: z.enum(['sd15', 'sd15-lcm', 'sdxl', 'sd-turbo', 'animatediff', 'piper', 'kokoro', 'llm', 'vlm', 'stt']).default('sd15'),
  precision: z.enum(['fp16', 'fp32']).default('fp16'),
  /** Lado maior nativo de geração (modelos de vídeo geram em 512 px e ampliam via ffmpeg). */
  nativeMaxSide: z.number().int().positive().optional(),
});

/** Arquivos que o Hub de Modelos baixa de um repositório público (ex.: Hugging Face). */
export const installFileSchema = z.strictObject({
  /** Caminho dentro do repositório (também vira o destino padrão dentro de models/<modelId>/). */
  path: z.string().min(1),
  /** Destino relativo dentro de models/<modelId>/ (opcional; padrão = path). */
  dest: z.string().min(1).optional(),
  sizeBytes: z.number().int().positive().optional(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/i, 'sha256 inválido').optional(),
  /** Repositório de origem alternativo (ex.: motion adapter/LoRA de outro repo público). */
  repo: z.string().min(1).optional(),
  revision: z.string().min(1).optional(),
});

export const installSpecSchema = z.strictObject({
  source: z.literal('huggingface').default('huggingface'),
  repo: z.string().min(1),
  revision: z.string().min(1).default('main'),
  files: z.array(installFileSchema).min(1),
  notes: z.string().optional(),
});

export const modelSpecSchema = z.strictObject({
  id: z.string().min(1),
  name: z.string().min(1),
  kind: modelKindSchema,
  status: modelStatusSchema.default('active'),
  licenseTier: licenseTierSchema,
  minVramGb: z.number().nonnegative().default(0),
  tags: z.array(z.string()).default([]),
  description: z.string().default(''),
  /** Recomendado para começar (explorador de modelos / Hub). */
  recommended: z.boolean().default(false),
  /** Modelo da comunidade sem filtro de conteúdo (badge 18+ no Explorador; uso responsável). */
  unfiltered: z.boolean().default(false),
  /** Especialidades legíveis (ex.: "Fotorrealismo", "Retratos", "Rascunhos"). */
  specialties: z.array(z.string()).default([]),
  /** Recomendação curta: para que serve e quando escolher este modelo. */
  recommendation: z.string().default(''),
  /** Velocidade relativa percebida (para o explorador). */
  speed: z.enum(['fast', 'medium', 'slow']).optional(),
  prompt: z
    .strictObject({
      maxChars: z.number().int().positive().default(2000),
      supportsNegative: z.boolean().default(false),
    })
    .default({ maxChars: 2000, supportsNegative: false }),
  defaultMode: z.string().optional(),
  params: z.array(paramSpecSchema).default([]),
  modes: z.array(modeSpecSchema).min(1),
  routes: z.array(routeSpecSchema).min(1),
  install: installSpecSchema.optional(),
  runtime: runtimeSpecSchema.optional(),
});

export type ParamSpec = z.infer<typeof paramSpecSchema>;
export type MediaSlotSpec = z.infer<typeof mediaSlotSchema>;
export type ModeSpec = z.infer<typeof modeSpecSchema>;
export type RouteSpec = z.infer<typeof routeSpecSchema>;
export type RuntimeSpec = z.infer<typeof runtimeSpecSchema>;
export type InstallSpec = z.infer<typeof installSpecSchema>;
export type InstallFileSpec = z.infer<typeof installFileSchema>;
export type ModelSpec = z.infer<typeof modelSpecSchema>;
