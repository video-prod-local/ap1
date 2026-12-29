import { ApiError } from '../../exceptions/ApiError.ts';
import type { JobStatus, JobType } from '../../enums/job.ts';
import { LOCAL_USER_ID } from '../../constants/localUser.ts';
import GenerationService from '../generations/generationService.ts';
import GenerationRepository from '../generations/generationRepository.ts';
import JobRepository from './jobRepository.ts';
import type { JobRecord } from '../../types/job.ts';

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

export default class JobService {
  static list(userId: string, options: JobListOptions = {}): { items: JobRecord[]; nextCursor: string | null } {
    return JobRepository.listForUser(userId, options);
  }

  static getOne(userId: string, jobId: string): JobRecord {
    const job = JobRepository.getOneForUser(userId, jobId);
    if (!job) throw ApiError.notFound('Job não encontrado.');
    return job;
  }

  static cancel(userId: string, jobId: string): JobRecord {
    const job = JobRepository.getOneForUser(userId, jobId);
    if (!job) throw ApiError.notFound('Job não encontrado.');
    if (job.status === 'done' || job.status === 'failed' || job.status === 'cancelled') {
      throw ApiError.conflict('Este job já terminou e não pode ser cancelado.', 'JOB_NOT_CANCELLABLE');
    }

    // Job de take: delega para o cancelamento do take (mantém os dois em sincronia).
    if (job.type === 'generation' && job.generationId) {
      GenerationService.cancel(userId, job.generationId);
      return JobService.getOne(userId, jobId);
    }

    const now = nowIso();
    if (job.status === 'queued') {
      const updated = JobRepository.update(jobId, {
        status: 'cancelled',
        cancelRequested: true,
        lockKey: null,
        finishedAt: now,
        currentStep: 'Cancelado',
      });
      JobRepository.appendLog(jobId, { at: now, level: 'warn', message: 'Cancelado antes de iniciar.' });
      return updated as JobRecord;
    }
    const updated = JobRepository.update(jobId, { cancelRequested: true });
    JobRepository.appendLog(jobId, { at: now, level: 'warn', message: 'Cancelamento solicitado.' });
    return updated as JobRecord;
  }
}

export function syncOrphanGeneration(job: JobRecord): void {
  if (!job.generationId) return;
  const generation = GenerationRepository.getOneById(job.generationId);
  if (!generation) return;
  const now = nowIso();
  if (job.status === 'queued') {
    GenerationRepository.update(generation.generationId, {
      status: 'queued',
      progress: 0,
      progressEstimated: true,
      stage: 'queued',
      message: 'Na fila…',
      lockKey: job.lockKey,
      finishedAt: null,
      error: null,
    });
  } else if (job.status === 'failed') {
    GenerationRepository.update(generation.generationId, {
      status: 'failed',
      error: job.error ?? { code: 'WORKER_LOST', message: 'O worker foi encerrado durante a execução.' },
      message: job.error?.message ?? 'O worker foi encerrado durante a execução.',
      lockKey: null,
      finishedAt: now,
    });
  }
}

export { LOCAL_USER_ID };
