import type { Request, Response } from 'express';
import { LOCAL_USER_ID } from '../../constants/localUser.ts';
import { ApiError } from '../../exceptions/ApiError.ts';
import { sendSuccess } from '../../helpers/apiResponse.ts';
import { GENERATION_KINDS, GENERATION_STATUSES } from '../../enums/generation.ts';
import type { GenerationKind, GenerationStatus } from '../../enums/generation.ts';
import GenerationService from './generationService.ts';
import ProjectService from '../projects/projectService.ts';

function parseKind(value: unknown): GenerationKind | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value === 'string' && (GENERATION_KINDS as readonly string[]).includes(value)) return value as GenerationKind;
  throw ApiError.badRequest(`Tipo inválido: "${String(value)}".`);
}

function parseStatus(value: unknown): GenerationStatus | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value === 'string' && (GENERATION_STATUSES as readonly string[]).includes(value)) return value as GenerationStatus;
  throw ApiError.badRequest(`Status inválido: "${String(value)}".`);
}

function parseLimit(value: unknown): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 1) throw ApiError.badRequest('Parâmetro limit inválido.');
  return Math.min(50, Math.trunc(n));
}

export default class GenerationController {
  static async create(req: Request, res: Response) {
    const header = req.headers['idempotency-key'];
    const idempotencyKey = Array.isArray(header) ? header[0] : header;
    const result = await GenerationService.create(LOCAL_USER_ID, req.body, idempotencyKey);
    return sendSuccess(res, result.generation, result.created ? 201 : 200);
  }

  static list(req: Request, res: Response) {
    const result = GenerationService.list(LOCAL_USER_ID, {
      status: parseStatus(req.query['status']),
      kind: parseKind(req.query['kind']),
      limit: parseLimit(req.query['limit']),
      cursor: typeof req.query['cursor'] === 'string' && req.query['cursor'] ? req.query['cursor'] : undefined,
    });
    return sendSuccess(res, result);
  }

  static getOne(req: Request, res: Response) {
    const generation = GenerationService.getOne(LOCAL_USER_ID, String(req.params['generationId'] ?? ''));
    return sendSuccess(res, generation);
  }

  static cancel(req: Request, res: Response) {
    const generation = GenerationService.cancel(LOCAL_USER_ID, String(req.params['generationId'] ?? ''));
    return sendSuccess(res, generation);
  }

  static async remove(req: Request, res: Response) {
    const result = await GenerationService.remove(LOCAL_USER_ID, String(req.params['generationId'] ?? ''));
    return sendSuccess(res, result);
  }

  static async saveToProject(req: Request, res: Response) {
    const result = await ProjectService.saveTakeToProject(LOCAL_USER_ID, String(req.params['generationId'] ?? ''), req.body);
    return sendSuccess(res, result);
  }
}
