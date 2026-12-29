import type { Request, Response } from 'express';
import { LOCAL_USER_ID } from '../../constants/localUser.ts';
import { ApiError } from '../../exceptions/ApiError.ts';
import { sendSuccess } from '../../helpers/apiResponse.ts';
import { JOB_STATUSES, JOB_TYPES } from '../../enums/job.ts';
import type { JobStatus, JobType } from '../../enums/job.ts';
import JobService from './jobService.ts';

function parseEnum<T extends string>(value: unknown, allowed: readonly T[], name: string): T | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value === 'string' && (allowed as readonly string[]).includes(value)) return value as T;
  throw ApiError.badRequest(`Parâmetro ${name} inválido: "${String(value)}".`);
}

function parseLimit(value: unknown): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 1) throw ApiError.badRequest('Parâmetro limit inválido.');
  return Math.min(100, Math.trunc(n));
}

export default class JobController {
  static list(req: Request, res: Response) {
    const result = JobService.list(LOCAL_USER_ID, {
      projectId: typeof req.query['projectId'] === 'string' && req.query['projectId'] ? req.query['projectId'] : undefined,
      generationId: typeof req.query['generationId'] === 'string' && req.query['generationId'] ? req.query['generationId'] : undefined,
      type: parseEnum<JobType>(req.query['type'], JOB_TYPES, 'type'),
      status: parseEnum<JobStatus>(req.query['status'], JOB_STATUSES, 'status'),
      limit: parseLimit(req.query['limit']),
      cursor: typeof req.query['cursor'] === 'string' && req.query['cursor'] ? req.query['cursor'] : undefined,
    });
    return sendSuccess(res, result);
  }

  static getOne(req: Request, res: Response) {
    return sendSuccess(res, JobService.getOne(LOCAL_USER_ID, String(req.params['jobId'] ?? '')));
  }

  static cancel(req: Request, res: Response) {
    return sendSuccess(res, JobService.cancel(LOCAL_USER_ID, String(req.params['jobId'] ?? '')));
  }
}
