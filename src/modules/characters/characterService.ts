import { v4 as uuidv4 } from 'uuid';
import { z } from 'zod';
import { ApiError } from '../../exceptions/ApiError.ts';
import AssetRepository from '../assets/assetRepository.ts';
import CharacterRepository from './characterRepository.ts';
import type { CharacterRecord } from './characterRepository.ts';

// ============================================================================
// CharacterService — biblioteca global de personagens (nome, descrição e
// referências visuais) reutilizável entre projetos — inspirado nos
// personagens/referências reutilizáveis do Maestro.
// ============================================================================

export interface CharacterView {
  characterId: string;
  name: string;
  description: string;
  refAssetIds: string[];
  createdAt: string;
  updatedAt: string;
  version: number;
}

const createSchema = z
  .object({
    name: z.string().trim().min(1, 'Informe o nome do personagem.').max(80),
    description: z.string().max(600).optional(),
    refAssetIds: z.array(z.string().trim().min(1).max(120)).max(10).optional(),
  })
  .strict();

const updateSchema = z
  .object({
    name: z.string().trim().min(1).max(80).optional(),
    description: z.string().max(600).optional(),
    refAssetIds: z.array(z.string().trim().min(1).max(120)).max(10).optional(),
  })
  .strict();

function parseOrThrow<T>(schema: z.ZodType<T>, payload: unknown, message: string): T {
  const parsed = schema.safeParse(payload ?? {});
  if (!parsed.success) {
    throw ApiError.badRequest(message, 'VALIDATION_ERROR', {
      issues: parsed.error.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message })),
    });
  }
  return parsed.data;
}

function assertAssets(userId: string, refAssetIds: string[]): string[] {
  const unique = [...new Set(refAssetIds)];
  for (const assetId of unique) {
    const asset = AssetRepository.getOneForUser(userId, assetId);
    if (!asset) throw ApiError.notFound(`Referência "${assetId}" não encontrada na biblioteca.`, 'NOT_FOUND');
  }
  return unique;
}

function toView(record: CharacterRecord): CharacterView {
  return {
    characterId: record.characterId,
    name: record.name,
    description: record.description,
    refAssetIds: record.refAssetIds,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    version: record.version,
  };
}

export default class CharacterService {
  static list(userId: string): { items: CharacterView[] } {
    return { items: CharacterRepository.listForUser(userId).map(toView) };
  }

  static create(userId: string, payload: unknown): CharacterView {
    const input = parseOrThrow(createSchema, payload, 'Dados inválidos para o personagem.');
    const refAssetIds = assertAssets(userId, input.refAssetIds ?? []);
    const now = new Date().toISOString();
    const record: CharacterRecord = {
      characterId: uuidv4(),
      userId,
      name: input.name,
      description: (input.description ?? '').trim(),
      refAssetIds,
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
      version: 1,
    };
    return toView(CharacterRepository.create(record));
  }

  static update(userId: string, characterId: string, payload: unknown): CharacterView {
    const existing = CharacterRepository.getOneForUser(userId, characterId);
    if (!existing) throw ApiError.notFound('Personagem não encontrado.');
    const input = parseOrThrow(updateSchema, payload, 'Dados inválidos para atualizar o personagem.');
    const patch: Partial<CharacterRecord> = {};
    if (input.name !== undefined) patch.name = input.name;
    if (input.description !== undefined) patch.description = input.description.trim();
    if (input.refAssetIds !== undefined) patch.refAssetIds = assertAssets(userId, input.refAssetIds);
    const updated = CharacterRepository.update(userId, characterId, patch);
    return toView(updated ?? existing);
  }

  static remove(userId: string, characterId: string): { characterId: string; deleted: true } {
    const removed = CharacterRepository.softDelete(userId, characterId);
    if (!removed) throw ApiError.notFound('Personagem não encontrado.');
    return { characterId, deleted: true };
  }
}
