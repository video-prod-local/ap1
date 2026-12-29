import type { GenerationKind, GenerationStage } from '../../enums/generation.ts';
import type { ModelSpec } from '../../catalog/schema.ts';
import type { ResolvedValues } from '../../catalog/plan.ts';

export interface EngineMediaInput {
  role: string;
  assetId: string;
  /** Caminho relativo ao STORAGE_DIR (como fica salvo no asset). */
  filename: string;
  /** Caminho absoluto no disco para o provider ler. */
  absolutePath: string;
  mime: string;
}

export interface EngineRunInput {
  jobId: string;
  generationId: string;
  kind: GenerationKind;
  mode: string;
  model: ModelSpec;
  prompt: string;
  negativePrompt: string;
  params: Record<string, unknown>;
  resolved: ResolvedValues;
  media: EngineMediaInput[];
  /** Pasta de trabalho temporária (absoluta) para o provider escrever as saídas. */
  workDir: string;
  /** Contexto em arquivo (JSONL em storage/context) — não residente em memória. */
  contextFile?: string | null;
  /** Orçamento de contexto (tokens) considerado no plano de memória do runtime. */
  contextTokens?: number;
}

export interface ProgressUpdate {
  percent: number;
  estimated?: boolean;
  stage?: GenerationStage;
  message?: string;
}

export interface ProviderCtx {
  onProgress(update: ProgressUpdate): void;
  shouldCancel(): Promise<boolean> | boolean;
}

export interface EngineOutputFile {
  path: string;
  mime: string;
  kind: 'image' | 'video' | 'audio';
  ext: string;
  width?: number;
  height?: number;
  durationSec?: number;
  fps?: number;
}

export interface EngineOutput {
  files: EngineOutputFile[];
  meta: Record<string, unknown>;
}

export interface EngineProvider {
  readonly name: 'mock' | 'local';
  run(input: EngineRunInput, ctx: ProviderCtx): Promise<EngineOutput>;
}

/** Lançada pelo provider quando o job foi cancelado (não é erro de negócio). */
export class RunCancelledError extends Error {
  constructor() {
    super('Geração cancelada');
    this.name = 'RunCancelledError';
  }
}
