import type { Request, Response } from 'express';
import { LOCAL_USER_ID } from '../../constants/localUser.ts';
import { ApiError } from '../../exceptions/ApiError.ts';
import { sendSuccess } from '../../helpers/apiResponse.ts';
import { PROJECT_STATUSES } from '../../types/project.ts';
import type { ProjectStatus } from '../../types/project.ts';
import ProjectService from './projectService.ts';

function parseStatus(value: unknown): ProjectStatus | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value === 'string' && (PROJECT_STATUSES as readonly string[]).includes(value)) return value as ProjectStatus;
  throw ApiError.badRequest(`Status de projeto inválido: "${String(value)}".`);
}

function parseLimit(value: unknown): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 1) throw ApiError.badRequest('Parâmetro limit inválido.');
  return Math.min(100, Math.trunc(n));
}

export default class ProjectController {
  static list(req: Request, res: Response) {
    const result = ProjectService.list(LOCAL_USER_ID, {
      status: parseStatus(req.query['status']),
      limit: parseLimit(req.query['limit']),
      cursor: typeof req.query['cursor'] === 'string' && req.query['cursor'] ? req.query['cursor'] : undefined,
    });
    return sendSuccess(res, result);
  }

  static create(req: Request, res: Response) {
    return sendSuccess(res, ProjectService.create(LOCAL_USER_ID, req.body), 201);
  }

  static getOne(req: Request, res: Response) {
    return sendSuccess(res, ProjectService.getOne(LOCAL_USER_ID, String(req.params['projectId'] ?? '')));
  }

  static update(req: Request, res: Response) {
    return sendSuccess(res, ProjectService.update(LOCAL_USER_ID, String(req.params['projectId'] ?? ''), req.body));
  }

  static remove(req: Request, res: Response) {
    return sendSuccess(res, ProjectService.remove(LOCAL_USER_ID, String(req.params['projectId'] ?? '')));
  }

  static addScene(req: Request, res: Response) {
    return sendSuccess(res, ProjectService.addScene(LOCAL_USER_ID, String(req.params['projectId'] ?? ''), req.body), 201);
  }

  static updateScene(req: Request, res: Response) {
    return sendSuccess(
      res,
      ProjectService.updateScene(LOCAL_USER_ID, String(req.params['projectId'] ?? ''), String(req.params['sceneId'] ?? ''), req.body),
    );
  }

  static deleteScene(req: Request, res: Response) {
    return sendSuccess(res, ProjectService.deleteScene(LOCAL_USER_ID, String(req.params['projectId'] ?? ''), String(req.params['sceneId'] ?? '')));
  }

  static reorderScenes(req: Request, res: Response) {
    return sendSuccess(res, ProjectService.reorderScenes(LOCAL_USER_ID, String(req.params['projectId'] ?? ''), req.body));
  }

  static rerunScene(req: Request, res: Response) {
    return sendSuccess(
      res,
      ProjectService.rerunScene(LOCAL_USER_ID, String(req.params['projectId'] ?? ''), String(req.params['sceneId'] ?? ''), req.body),
      202,
    );
  }

  static run(req: Request, res: Response) {
    return sendSuccess(res, ProjectService.run(LOCAL_USER_ID, String(req.params['projectId'] ?? ''), req.body), 202);
  }

  static approveGate(req: Request, res: Response) {
    return sendSuccess(res, ProjectService.approveGate(LOCAL_USER_ID, String(req.params['projectId'] ?? ''), String(req.params['gate'] ?? ''), req.body));
  }

  static rejectGate(req: Request, res: Response) {
    return sendSuccess(res, ProjectService.rejectGate(LOCAL_USER_ID, String(req.params['projectId'] ?? ''), String(req.params['gate'] ?? ''), req.body));
  }

  static putWorkflow(req: Request, res: Response) {
    return sendSuccess(res, ProjectService.putWorkflow(LOCAL_USER_ID, String(req.params['projectId'] ?? ''), req.body));
  }

  static resetWorkflow(req: Request, res: Response) {
    return sendSuccess(res, ProjectService.resetWorkflow(LOCAL_USER_ID, String(req.params['projectId'] ?? '')));
  }

  static defaultWorkflow(_req: Request, res: Response) {
    return sendSuccess(res, ProjectService.getDefaultWorkflow());
  }
}
