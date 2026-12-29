import type { Request, Response } from 'express';
import { sendSuccess } from '../../helpers/apiResponse.ts';
import RuntimeService from './runtimeService.ts';

export default class RuntimeController {
  static status(_req: Request, res: Response) {
    return sendSuccess(res, RuntimeService.status());
  }

  static async load(req: Request, res: Response) {
    const model = await RuntimeService.load(String(req.params['modelId'] ?? ''), req.body);
    return sendSuccess(res, { loaded: true, model });
  }

  static async unload(req: Request, res: Response) {
    return sendSuccess(res, await RuntimeService.unload(String(req.params['modelId'] ?? '')));
  }

  static async unloadAll(_req: Request, res: Response) {
    return sendSuccess(res, await RuntimeService.unloadAll());
  }
}
