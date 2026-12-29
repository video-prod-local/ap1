import type { Request, Response } from 'express';
import { LOCAL_USER_ID } from '../../constants/localUser.ts';
import { sendSuccess } from '../../helpers/apiResponse.ts';
import HubService from './hubService.ts';

export default class HubController {
  static list(_req: Request, res: Response) {
    return sendSuccess(res, HubService.listModels(LOCAL_USER_ID));
  }

  static getOne(req: Request, res: Response) {
    return sendSuccess(res, HubService.getModel(LOCAL_USER_ID, String(req.params['modelId'] ?? '')));
  }

  static install(req: Request, res: Response) {
    return sendSuccess(res, HubService.install(LOCAL_USER_ID, String(req.params['modelId'] ?? '')), 202);
  }

  static async remove(req: Request, res: Response) {
    return sendSuccess(res, await HubService.remove(LOCAL_USER_ID, String(req.params['modelId'] ?? '')));
  }
}
