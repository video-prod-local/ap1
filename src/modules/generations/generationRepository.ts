import { db } from '../../providers/jsonDb.ts';
import type { GenerationKind, GenerationStatus } from '../../enums/generation.ts';
import type { GenerationRecord } from '../../types/generation.ts';

// ============================================================================
// GenerationRepository — único módulo que fala com a coleção `generations`
// do arquivo JSON (Service nunca acessa o DB diretamente).
// ============================================================================

const COLLECTION = 'generations';

export interface GenerationListOptions {
  status?: GenerationStatus | undefined;
  kind?: GenerationKind | undefined;
  limit?: number | undefined;
  cursor?: string | undefined;
}

function nowIso(): string {
  return new Date().toISOString();
}

export default class GenerationRepository {
  static create(record: GenerationRecord): GenerationRecord {
    return db.insert<GenerationRecord>(COLLECTION, record);
  }

  static getOneById(generationId: string): GenerationRecord | null {
    return db.all<GenerationRecord>(COLLECTION).find((doc) => doc.generationId === generationId) ?? null;
  }

  static getOneForUser(userId: string, generationId: string): GenerationRecord | null {
    const doc = GenerationRepository.getOneById(generationId);
    if (!doc || doc.deletedAt || doc.userId !== userId) return null;
    return doc;
  }

  static findByIdempotencyKey(userId: string, key: string): GenerationRecord | null {
    return (
      db
        .all<GenerationRecord>(COLLECTION)
        .filter((doc) => doc.userId === userId && doc.idempotencyKey === key && !doc.deletedAt)
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt))[0] ?? null
    );
  }

  static listForUser(userId: string, options: GenerationListOptions = {}): { items: GenerationRecord[]; nextCursor: string | null } {
    const limit = Math.max(1, Math.min(50, options.limit ?? 20));
    const filtered = db
      .all<GenerationRecord>(COLLECTION)
      .filter((doc) => {
        if (doc.userId !== userId || doc.deletedAt) return false;
        if (options.status && doc.status !== options.status) return false;
        if (options.kind && doc.kind !== options.kind) return false;
        if (options.cursor && doc.createdAt >= options.cursor) return false;
        return true;
      })
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.generationId.localeCompare(a.generationId));
    const items = filtered.slice(0, limit);
    const hasMore = filtered.length > limit;
    const last = items[items.length - 1];
    return { items, nextCursor: hasMore && last ? last.createdAt : null };
  }

  static update(generationId: string, patch: Partial<GenerationRecord>): GenerationRecord | null {
    return db.update<GenerationRecord>(
      COLLECTION,
      (doc) => doc.generationId === generationId,
      (doc) => ({
        ...doc,
        ...patch,
        updatedAt: nowIso(),
        version: doc.version + 1,
      }),
    );
  }

  static softDelete(userId: string, generationId: string): GenerationRecord | null {
    const existing = GenerationRepository.getOneForUser(userId, generationId);
    if (!existing) return null;
    return GenerationRepository.update(generationId, { deletedAt: nowIso() });
  }
}
