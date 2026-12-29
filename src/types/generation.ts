import type { GenerationKind, GenerationStage, GenerationStatus } from '../enums/generation.ts';

export interface GenerationMediaRef {
  role: string;
  assetId: string;
}

export interface GenerationError {
  code: string;
  message: string;
}

export interface GenerationRecord {
  generationId: string;
  userId: string;
  kind: GenerationKind;
  mode: string;
  modelId: string;
  modelName: string;
  provider: 'mock' | 'comfy';
  prompt: string;
  negativePrompt: string;
  params: Record<string, unknown>;
  media: GenerationMediaRef[];
  status: GenerationStatus;
  progress: number;
  progressEstimated: boolean;
  stage: GenerationStage | null;
  message: string;
  etaSec: number | null;
  previewAssetId: string | null;
  outputAssetIds: string[];
  generationTimeMs: number | null;
  error: GenerationError | null;
  isMock: boolean;
  projectId: string | null;
  lockKey: string | null;
  idempotencyKey: string | null;
  warnings: string[];
  createdAt: string;
  updatedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  deletedAt: string | null;
  version: number;
}
