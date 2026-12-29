import { db } from '../../providers/jsonDb.ts';
import type { AssetRecord } from '../../types/asset.ts';

// ============================================================================
// AssetRepository — coleção `assets` do arquivo JSON.
// ============================================================================

const COLLECTION = 'assets';

export type AssetTypeFilter = 'image' | 'video' | 'audio';

export interface AssetListOptions {
  kind?: string | undefined;
  type?: AssetTypeFilter | undefined;
  limit?: number | undefined;
  cursor?: string | undefined;
}

function nowIso(): string {
  return new Date().toISOString();
}

function matchesType(asset: AssetRecord, type: AssetTypeFilter): boolean {
  const isVideo = asset.mime.startsWith('video/') || asset.kind === 'take_video';
  const isAudio = asset.mime.startsWith('audio/') || asset.kind === 'take_audio' || asset.kind === 'audio';
  if (type === 'video') return isVideo;
  if (type === 'audio') return isAudio;
  return !isVideo && !isAudio;
}

export default class AssetRepository {
  static create(record: AssetRecord): AssetRecord {
    return db.insert<AssetRecord>(COLLECTION, record);
  }

  static getOneById(assetId: string): AssetRecord | null {
    return db.all<AssetRecord>(COLLECTION).find((doc) => doc.assetId === assetId) ?? null;
  }

  static getOneForUser(userId: string, assetId: string): AssetRecord | null {
    const doc = AssetRepository.getOneById(assetId);
    if (!doc || doc.deletedAt || doc.userId !== userId) return null;
    return doc;
  }

  static listForUser(userId: string, options: AssetListOptions = {}): { items: AssetRecord[]; nextCursor: string | null } {
    const limit = Math.max(1, Math.min(100, options.limit ?? 30));
    const filtered = db
      .all<AssetRecord>(COLLECTION)
      .filter((doc) => {
        if (doc.userId !== userId || doc.deletedAt) return false;
        if (options.kind && doc.kind !== options.kind) return false;
        if (options.type && !matchesType(doc, options.type)) return false;
        if (options.cursor && doc.createdAt >= options.cursor) return false;
        return true;
      })
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.assetId.localeCompare(a.assetId));
    const items = filtered.slice(0, limit);
    const hasMore = filtered.length > limit;
    const last = items[items.length - 1];
    return { items, nextCursor: hasMore && last ? last.createdAt : null };
  }

  static update(assetId: string, patch: Partial<AssetRecord>): AssetRecord | null {
    return db.update<AssetRecord>(
      COLLECTION,
      (doc) => doc.assetId === assetId,
      (doc) => ({
        ...doc,
        ...patch,
        updatedAt: nowIso(),
        version: doc.version + 1,
      }),
    );
  }

  static softDelete(userId: string, assetId: string): AssetRecord | null {
    const existing = AssetRepository.getOneForUser(userId, assetId);
    if (!existing) return null;
    return AssetRepository.update(assetId, { deletedAt: nowIso() });
  }
}
