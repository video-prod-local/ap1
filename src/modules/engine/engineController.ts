import type { Request, Response } from 'express';
import { sendSuccess } from '../../helpers/apiResponse.ts';
import EngineService from './engineService.ts';
import ProjectService from '../projects/projectService.ts';

export default class EngineController {
  static status(_req: Request, res: Response) {
    return sendSuccess(res, EngineService.status());
  }

  static defaultWorkflow(_req: Request, res: Response) {
    return sendSuccess(res, ProjectService.getDefaultWorkflow());
  }

  static autotune(_req: Request, res: Response) {
    return sendSuccess(res, EngineService.autotune());
  }
}
