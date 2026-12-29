import { v4 as uuidv4 } from 'uuid';
import { z } from 'zod';
import { db } from '../../providers/jsonDb.ts';
import { ApiError } from '../../exceptions/ApiError.ts';
import { GENERATION_KINDS } from '../../enums/generation.ts';

// ============================================================================
// Receitas (presets) — salva um conjunto de configurações do Gerador Guiado
// (modelo, formato, prompt, avançado, voz/emoção) para reaplicar com 1 clique
// (inspirado nas "Recipes" do Maestro). Persistido na coleção `presets`.
// ============================================================================

const COLLECTION = 'presets';

const recipeSchema = z
  .object({
    name: z.string().trim().min(1, 'Informe um nome para a receita.').max(80),
    kind: z.enum(GENERATION_KINDS),
    modelId: z.string().trim().min(1).max(120),
    prompt: z.string().max(50_000).optional(),
    negativePrompt: z.string().max(50_000).optional(),
    advanced: z
      .object({
        seed: z.string().max(20).optional(),
        steps: z.string().max(10).optional(),
        quantization: z.string().max(10).optional(),
      })
      .optional(),
    audioParams: z.record(z.string(), z.string().max(400)).optional(),
    format: z
      .object({
        aspectRatio: z.string().max(20).optional(),
        resolution: z.string().max(20).optional(),
        durationSec: z.number().min(1).max(180).optional(),
      })
      .optional(),
  })
  .strict();

export interface PresetRecord {
  presetId: string;
  userId: string;
  name: string;
  kind: 'video' | 'image' | 'audio';
  modelId: string;
  prompt: string;
  negativePrompt: string;
  advanced: { seed: string; steps: string; quantization: string };
  audioParams: Record<string, string>;
  format: { aspectRatio?: string; resolution?: string; durationSec?: number };
  createdAt: string;
  updatedAt: string;
}

export default class PresetService {
  static list(userId: string): PresetRecord[] {
    return db
      .all<PresetRecord>(COLLECTION)
      .filter((doc) => doc.userId === userId)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  static create(userId: string, payload: unknown): PresetRecord {
    const parsed = recipeSchema.safeParse(payload ?? {});
    if (!parsed.success) {
      throw ApiError.badRequest('Receita inválida.', 'VALIDATION_ERROR', {
        issues: parsed.error.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message })),
      });
    }
    const data = parsed.data;
    const now = new Date().toISOString();
    const record: PresetRecord = {
      presetId: uuidv4(),
      userId,
      name: data.name,
      kind: data.kind,
      modelId: data.modelId,
      prompt: data.prompt ?? '',
      negativePrompt: data.negativePrompt ?? '',
      advanced: {
        seed: data.advanced?.seed ?? '',
        steps: data.advanced?.steps ?? '',
        quantization: data.advanced?.quantization ?? '',
      },
      audioParams: data.audioParams ?? {},
      format: data.format ?? {},
      createdAt: now,
      updatedAt: now,
    };
    return db.insert<PresetRecord>(COLLECTION, record);
  }

  static remove(userId: string, presetId: string): { presetId: string; deleted: true } {
    const removed = db.remove<PresetRecord>(COLLECTION, (doc) => doc.presetId === presetId && doc.userId === userId);
    if (removed === 0) throw ApiError.notFound('Receita não encontrada.', 'NOT_FOUND');
    return { presetId, deleted: true };
  }
}
