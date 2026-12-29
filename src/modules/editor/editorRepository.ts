import { db } from '../../providers/jsonDb.ts';
import type { EditorProjectRecord } from '../../types/editor.ts';

// ============================================================================
// EditorRepository — coleção `editor_projects` do arquivo JSON.
// ============================================================================

const COLLECTION = 'editor_projects';

function nowIso(): string {
  return new Date().toISOString();
}

export default class EditorRepository {
  static create(record: EditorProjectRecord): EditorProjectRecord {
    return db.insert<EditorProjectRecord>(COLLECTION, record);
  }

  static getOneById(editorProjectId: string): EditorProjectRecord | null {
    return db.all<EditorProjectRecord>(COLLECTION).find((doc) => doc.editorProjectId === editorProjectId) ?? null;
  }

  static getOneForUser(userId: string, editorProjectId: string): EditorProjectRecord | null {
    const doc = EditorRepository.getOneById(editorProjectId);
    if (!doc || doc.deletedAt || doc.userId !== userId) return null;
    return doc;
  }

  static listForUser(userId: string, limit = 50): EditorProjectRecord[] {
    return db
      .all<EditorProjectRecord>(COLLECTION)
      .filter((doc) => doc.userId === userId && !doc.deletedAt)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, limit);
  }

  static update(editorProjectId: string, patch: Partial<EditorProjectRecord>): EditorProjectRecord | null {
    return db.update<EditorProjectRecord>(
      COLLECTION,
      (doc) => doc.editorProjectId === editorProjectId,
      (doc) => ({
        ...doc,
        ...patch,
        updatedAt: nowIso(),
        version: doc.version + 1,
      }),
    );
  }

  static softDelete(userId: string, editorProjectId: string): EditorProjectRecord | null {
    const existing = EditorRepository.getOneForUser(userId, editorProjectId);
    if (!existing) return null;
    return EditorRepository.update(editorProjectId, { deletedAt: nowIso() });
  }
}
