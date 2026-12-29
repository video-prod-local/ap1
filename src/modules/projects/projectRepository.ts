import { db } from '../../providers/jsonDb.ts';
import type { ProjectRecord, ProjectStatus } from '../../types/project.ts';

// ============================================================================
// ProjectRepository — coleção `projects` do arquivo JSON (cenas, gates e
// workflow ficam embutidos no documento do projeto).
// ============================================================================

const COLLECTION = 'projects';

export interface ProjectListOptions {
  status?: ProjectStatus | undefined;
  limit?: number | undefined;
  cursor?: string | undefined;
}

function nowIso(): string {
  return new Date().toISOString();
}

export default class ProjectRepository {
  static create(record: ProjectRecord): ProjectRecord {
    return db.insert<ProjectRecord>(COLLECTION, record);
  }

  static getOneById(projectId: string): ProjectRecord | null {
    return db.all<ProjectRecord>(COLLECTION).find((doc) => doc.projectId === projectId) ?? null;
  }

  static getOneForUser(userId: string, projectId: string): ProjectRecord | null {
    const doc = ProjectRepository.getOneById(projectId);
    if (!doc || doc.deletedAt || doc.userId !== userId) return null;
    return doc;
  }

  static listForUser(userId: string, options: ProjectListOptions = {}): { items: ProjectRecord[]; nextCursor: string | null } {
    const limit = Math.max(1, Math.min(100, options.limit ?? 30));
    const filtered = db
      .all<ProjectRecord>(COLLECTION)
      .filter((doc) => {
        if (doc.userId !== userId || doc.deletedAt) return false;
        if (options.status && doc.status !== options.status) return false;
        if (options.cursor && doc.updatedAt >= options.cursor) return false;
        return true;
      })
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.projectId.localeCompare(a.projectId));
    const items = filtered.slice(0, limit);
    const hasMore = filtered.length > limit;
    const last = items[items.length - 1];
    return { items, nextCursor: hasMore && last ? last.updatedAt : null };
  }

  static update(projectId: string, patch: Partial<ProjectRecord>): ProjectRecord | null {
    return db.update<ProjectRecord>(
      COLLECTION,
      (doc) => doc.projectId === projectId,
      (doc) => ({
        ...doc,
        ...patch,
        updatedAt: nowIso(),
        version: doc.version + 1,
      }),
    );
  }

  static softDelete(userId: string, projectId: string): ProjectRecord | null {
    const existing = ProjectRepository.getOneForUser(userId, projectId);
    if (!existing) return null;
    return ProjectRepository.update(projectId, { deletedAt: nowIso() });
  }
}
