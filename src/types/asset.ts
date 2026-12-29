import type { AssetKind } from '../enums/asset.ts';

export interface AssetMeta {
  mock: boolean;
  provider?: string;
  modelId?: string;
  mode?: string;
  prompt?: string;
  negativePrompt?: string;
  width?: number;
  height?: number;
  durationSec?: number;
  fps?: number;
  seed?: number;
  steps?: number;
  etaSec?: number;
  elapsedSec?: number;
  params?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface AssetRecord {
  assetId: string;
  userId: string;
  projectId: string | null;
  sceneId: string | null;
  generationId: string | null;
  kind: AssetKind;
  filename: string;
  originalName: string | null;
  mime: string;
  bytes: number;
  url: string;
  meta: AssetMeta;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
  version: number;
}
