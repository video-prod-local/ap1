import type { Request, Response } from 'express';
import { LOCAL_USER_ID } from '../../constants/localUser.ts';
import { sendSuccess } from '../../helpers/apiResponse.ts';
import CharacterService from './characterService.ts';

export default class CharacterController {
  static list(_req: Request, res: Response) {
    return sendSuccess(res, CharacterService.list(LOCAL_USER_ID));
  }

  static create(req: Request, res: Response) {
    return sendSuccess(res, CharacterService.create(LOCAL_USER_ID, req.body), 201);
  }

  static update(req: Request, res: Response) {
    return sendSuccess(res, CharacterService.update(LOCAL_USER_ID, String(req.params['characterId'] ?? ''), req.body));
  }

  static remove(req: Request, res: Response) {
    return sendSuccess(res, CharacterService.remove(LOCAL_USER_ID, String(req.params['characterId'] ?? '')));
  }
}
