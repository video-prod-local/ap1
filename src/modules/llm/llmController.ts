import type { Request, Response } from 'express';
import { sendSuccess } from '../../helpers/apiResponse.ts';
import LlmService from './llmService.ts';

export default class LlmController {
  static async enhance(req: Request, res: Response) {
    return sendSuccess(res, await LlmService.enhance(req.body));
  }
}
