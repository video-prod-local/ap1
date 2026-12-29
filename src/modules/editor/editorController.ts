import type { Request, Response } from 'express';
import { LOCAL_USER_ID } from '../../constants/localUser.ts';
import { sendSuccess } from '../../helpers/apiResponse.ts';
import EditorService from './editorService.ts';

export default class EditorController {
  static list(_req: Request, res: Response) {
    return sendSuccess(res, EditorService.list(LOCAL_USER_ID));
  }

  static create(req: Request, res: Response) {
    return sendSuccess(res, EditorService.create(LOCAL_USER_ID, req.body), 201);
  }

  static getOne(req: Request, res: Response) {
    return sendSuccess(res, EditorService.getOne(LOCAL_USER_ID, String(req.params['editorProjectId'] ?? '')));
  }

  static update(req: Request, res: Response) {
    return sendSuccess(res, EditorService.update(LOCAL_USER_ID, String(req.params['editorProjectId'] ?? ''), req.body));
  }

  static remove(req: Request, res: Response) {
    return sendSuccess(res, EditorService.remove(LOCAL_USER_ID, String(req.params['editorProjectId'] ?? '')));
  }

  static exportVideo(req: Request, res: Response) {
    return sendSuccess(res, EditorService.export(LOCAL_USER_ID, String(req.params['editorProjectId'] ?? '')), 202);
  }

  static async frame(req: Request, res: Response) {
    return sendSuccess(res, await EditorService.frame(LOCAL_USER_ID, String(req.params['editorProjectId'] ?? ''), req.body), 201);
  }

  static async transcribeSubtitles(req: Request, res: Response) {
    return sendSuccess(res, await EditorService.transcribeSubtitles(LOCAL_USER_ID, String(req.params['editorProjectId'] ?? ''), req.body));
  }
}
