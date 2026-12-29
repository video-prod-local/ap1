import { z } from 'zod';

// ============================================================================
// Catálogo como dados (inspirado na Opsis, Apache-2.0 — reimplementado em TS).
// Um YAML por modelo + workflow JSON + .map.yaml (Fase 3). Validação estrita.
// ============================================================================

export const paramTypeSchema = z.enum(['enum', 'int', 'float', 'bool', 'seed', 'text']);
export const paramUiSchema = z.enum(['aspect', 'segmented', 'slider', 'switch', 'seed', 'default']);
export const paramGroupSchema = z.enum(['basic', 'advanced']);
export const modelKindSchema = z.enum(['video', 'image']);
export const modelStatusSchema = z.enum(['active', 'preview', 'disabled']);
export const licenseTierSchema = z.enum(['open_permissive', 'open_restricted', 'non_commercial']);
export const providerNameSchema = z.enum(['mock', 'comfy']);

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
  comfyChoices: z.string().optional(),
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
  modes: z.record(z.string(), z.strictObject({ workflow: z.string().optional() })),
  eta: z.union([z.number().nonnegative(), z.string().min(1)]),
  timeoutSec: z.number().int().positive().optional(),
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
});

export type ParamSpec = z.infer<typeof paramSpecSchema>;
export type MediaSlotSpec = z.infer<typeof mediaSlotSchema>;
export type ModeSpec = z.infer<typeof modeSpecSchema>;
export type RouteSpec = z.infer<typeof routeSpecSchema>;
export type ModelSpec = z.infer<typeof modelSpecSchema>;

// --- Workflow map (usado pelo provider ComfyUI na Fase 3) -------------------

export const workflowMapSchema = z.strictObject({
  description: z.string().optional(),
  pack: z.string().optional(),
  inputs: z.record(
    z.string(),
    z.array(
      z.strictObject({
        node: z.string().min(1),
        input: z.string().min(1),
        mode: z.enum(['set', 'append']).optional(),
      }),
    ),
  ),
  optional: z
    .record(
      z.string(),
      z.strictObject({
        node: z.string().min(1),
        unlink: z.array(z.strictObject({ node: z.string().min(1), input: z.string().min(1) })).optional(),
        bypass: z.array(z.string().min(1)).optional(),
      }),
    )
    .optional(),
  outputs: z.array(z.strictObject({ node: z.string().min(1), kind: z.enum(['image', 'video']) })).min(1),
});

export type WorkflowMap = z.infer<typeof workflowMapSchema>;
