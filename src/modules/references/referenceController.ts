import type { Request, Response } from 'express';
import { LOCAL_USER_ID } from '../../constants/localUser.ts';
import { sendSuccess } from '../../helpers/apiResponse.ts';
import ReferenceService from './referenceService.ts';

export default class ReferenceController {
  static async analyze(req: Request, res: Response) {
    return sendSuccess(res, await ReferenceService.analyze(LOCAL_USER_ID, req.body));
  }

  static list(_req: Request, res: Response) {
    return sendSuccess(res, ReferenceService.list(LOCAL_USER_ID));
  }

  static removeLink(req: Request, res: Response) {
    return sendSuccess(res, ReferenceService.removeLink(LOCAL_USER_ID, String(req.params['referenceId'] ?? '')));
  }
}
