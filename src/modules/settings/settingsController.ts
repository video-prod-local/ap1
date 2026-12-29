import type { Request, Response } from 'express';
import { z } from 'zod';
import { sendSuccess } from '../../helpers/apiResponse.ts';
import { ApiError } from '../../exceptions/ApiError.ts';
import ApiKeyStore from './apiKeyStore.ts';

const setKeySchema = z.object({ apiKey: z.string().min(1).max(500) }).strict();

export default class SettingsController {
  static listKeys(_req: Request, res: Response) {
    return sendSuccess(res, { providers: ApiKeyStore.listViews(), note: 'As chaves ficam só na sua máquina (API/storage/secrets.json) e nunca são devolvidas em texto claro. Nada em nuvem é usado sem você configurar uma chave e pedir.' });
  }

  static setKey(req: Request, res: Response) {
    const parsed = setKeySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      throw ApiError.badRequest('Informe a chave em apiKey.', 'VALIDATION_ERROR', {
        issues: parsed.error.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message })),
      });
    }
    return sendSuccess(res, ApiKeyStore.setKey(String(req.params['providerId'] ?? ''), parsed.data.apiKey));
  }

  static removeKey(req: Request, res: Response) {
    return sendSuccess(res, ApiKeyStore.removeKey(String(req.params['providerId'] ?? '')));
  }
}
