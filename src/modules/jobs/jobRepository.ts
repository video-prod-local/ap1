import { db } from '../../providers/jsonDb.ts';
import type { JobError, JobLogEntry, JobRecord } from '../../types/job.ts';
import type { JobStatus, JobType } from '../../enums/job.ts';

// ============================================================================
// JobRepository — coleção `jobs` do arquivo JSON. Claim atômico em processo
// (métodos síncronos ⇒ sem corrida entre requests/worker no mesmo processo).
// ============================================================================

const COLLECTION = 'jobs';
const MAX_LOGS = 200;

export interface JobListOptions {
  projectId?: string | undefined;
  generationId?: string | undefined;
  type?: JobType | undefined;
  status?: JobStatus | undefined;
  limit?: number | undefined;
  cursor?: string | undefined;
}

function nowIso(): string {
  return new Date().toISOString();
}

export default class JobRepository {
  static create(record: JobRecord): JobRecord {
    return db.insert<JobRecord>(COLLECTION, record);
  }

  static getOneById(jobId: string): JobRecord | null {
    return db.all<JobRecord>(COLLECTION).find((doc) => doc.jobId === jobId) ?? null;
  }

  static getOneForUser(userId: string, jobId: string): JobRecord | null {
    const doc = JobRepository.getOneById(jobId);
    if (!doc || doc.userId !== userId) return null;
    return doc;
  }

  static getActiveByProject(userId: string, projectId: string): JobRecord | null {
    return (
      db
        .all<JobRecord>(COLLECTION)
        .filter(
          (doc) =>
            doc.userId === userId &&
            doc.projectId === projectId &&
            (doc.status === 'queued' || doc.status === 'running'),
        )[0] ?? null
    );
  }

  static getActiveByLockKey(lockKey: string): JobRecord | null {
    return (
      db
        .all<JobRecord>(COLLECTION)
        .filter((doc) => doc.lockKey === lockKey && (doc.status === 'queued' || doc.status === 'running'))[0] ?? null
    );
  }

  static getActiveByGeneration(userId: string, generationId: string): JobRecord | null {
    return (
      db
        .all<JobRecord>(COLLECTION)
        .filter(
          (doc) =>
            doc.userId === userId &&
            doc.generationId === generationId &&
            (doc.status === 'queued' || doc.status === 'running'),
        )[0] ?? null
    );
  }

  static listForUser(userId: string, options: JobListOptions = {}): { items: JobRecord[]; nextCursor: string | null } {
    const limit = Math.max(1, Math.min(100, options.limit ?? 30));
    const filtered = db
      .all<JobRecord>(COLLECTION)
      .filter((doc) => {
        if (doc.userId !== userId) return false;
        if (options.projectId && doc.projectId !== options.projectId) return false;
        if (options.generationId && doc.generationId !== options.generationId) return false;
        if (options.type && doc.type !== options.type) return false;
        if (options.status && doc.status !== options.status) return false;
        if (options.cursor && doc.createdAt >= options.cursor) return false;
        return true;
      })
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    const items = filtered.slice(0, limit);
    const hasMore = filtered.length > limit;
    const last = items[items.length - 1];
    return { items, nextCursor: hasMore && last ? last.createdAt : null };
  }

  static countActiveForUser(userId: string): number {
    return db
      .all<JobRecord>(COLLECTION)
      .filter((doc) => doc.userId === userId && (doc.status === 'queued' || doc.status === 'running')).length;
  }

  static update(jobId: string, patch: Partial<JobRecord>): JobRecord | null {
    return db.update<JobRecord>(
      COLLECTION,
      (doc) => doc.jobId === jobId,
      (doc) => ({
        ...doc,
        ...patch,
        updatedAt: nowIso(),
        version: doc.version + 1,
      }),
    );
  }

  static appendLog(jobId: string, entry: JobLogEntry): JobRecord | null {
    return db.update<JobRecord>(
      COLLECTION,
      (doc) => doc.jobId === jobId,
      (doc) => {
        const logs = [...doc.logs, entry];
        if (logs.length > MAX_LOGS) logs.splice(0, logs.length - MAX_LOGS);
        return { ...doc, logs, updatedAt: nowIso() };
      },
    );
  }

  static setError(jobId: string, error: JobError): JobRecord | null {
    return JobRepository.update(jobId, { error });
  }

  /**
   * Claim atômico do próximo job `queued` (FIFO por queuedAt). Retorna null se
   * não houver job OU se um lock igual já estiver em execução (defesa extra ao
   * índice único do MongoDB citado na arquitetura).
   */
  static claimNext(workerId: string): JobRecord | null {
    const all = db.all<JobRecord>(COLLECTION);
    const runningLocks = new Set(
      all.filter((doc) => doc.status === 'running' && doc.lockKey).map((doc) => doc.lockKey as string),
    );
    const next = all
      .filter((doc) => doc.status === 'queued' && !(doc.lockKey && runningLocks.has(doc.lockKey)))
      .sort((a, b) => a.queuedAt.localeCompare(b.queuedAt) || a.createdAt.localeCompare(b.createdAt))[0];
    if (!next) return null;
    const now = nowIso();
    return JobRepository.update(next.jobId, {
      status: 'running',
      attempts: next.attempts + 1,
      startedAt: next.startedAt ?? now,
      heartbeatAt: now,
      workerId,
      finishedAt: null,
      error: null,
    });
  }

  static heartbeat(jobId: string): void {
    JobRepository.update(jobId, { heartbeatAt: nowIso() });
  }

  /**
   * Recupera jobs `running` de um worker que caiu/fechou. Com `includeAll` (usado
   * no boot, quando só existe um processo), qualquer job `running` é órfão —
   * o processo anterior morreu e não há outro worker para terminá-lo.
   */
  static recoverOrphans(orphanMs: number, includeAll = false): JobRecord[] {
    const threshold = Date.now() - orphanMs;
    const orphans = db
      .all<JobRecord>(COLLECTION)
      .filter((doc) => {
        if (doc.status !== 'running') return false;
        if (includeAll) return true;
        const hb = doc.heartbeatAt ? Date.parse(doc.heartbeatAt) : 0;
        return Number.isFinite(hb) ? hb < threshold : true;
      });
    const changed: JobRecord[] = [];
    for (const job of orphans) {
      const canRetry = job.attempts < job.maxAttempts;
      const updated = JobRepository.update(job.jobId, canRetry
        ? { status: 'queued', workerId: null, heartbeatAt: null, lockKey: job.lockKey }
        : {
            status: 'failed',
            error: { code: 'WORKER_LOST', message: 'O worker foi encerrado durante a execução e o job não pôde ser retomado.' },
            finishedAt: nowIso(),
            lockKey: null,
            workerId: null,
            heartbeatAt: null,
          });
      if (updated) changed.push(updated);
    }
    return changed;
  }
}
