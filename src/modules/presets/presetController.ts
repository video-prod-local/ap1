import type { Request, Response } from 'express';
import { LOCAL_USER_ID } from '../../constants/localUser.ts';
import { sendSuccess } from '../../helpers/apiResponse.ts';
import PresetService from './presetService.ts';

export default class PresetController {
  static list(_req: Request, res: Response) {
    return sendSuccess(res, PresetService.list(LOCAL_USER_ID));
  }

  static create(req: Request, res: Response) {
    return sendSuccess(res, PresetService.create(LOCAL_USER_ID, req.body), 201);
  }

  static remove(req: Request, res: Response) {
    return sendSuccess(res, PresetService.remove(LOCAL_USER_ID, String(req.params['presetId'] ?? '')));
  }
}
