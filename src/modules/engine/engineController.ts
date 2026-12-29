import type { Request, Response } from 'express';
import { sendSuccess } from '../../helpers/apiResponse.ts';
import EngineService from './engineService.ts';

export default class EngineController {
  static status(_req: Request, res: Response) {
    return sendSuccess(res, EngineService.status());
  }
}
