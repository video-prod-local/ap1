export const GENERATION_KINDS = ['video', 'image', 'audio'] as const;
export type GenerationKind = (typeof GENERATION_KINDS)[number];

export const GENERATION_STATUSES = ['queued', 'running', 'done', 'failed', 'cancelled'] as const;
export type GenerationStatus = (typeof GENERATION_STATUSES)[number];

export const GENERATION_STAGES = ['queued', 'preparing', 'loading', 'sampling', 'decoding', 'saving'] as const;
export type GenerationStage = (typeof GENERATION_STAGES)[number];

export const GENERATION_MODES = ['t2v', 'i2v', 'flf2v', 't2i', 'i2i', 't2a'] as const;
export type GenerationMode = (typeof GENERATION_MODES)[number];
