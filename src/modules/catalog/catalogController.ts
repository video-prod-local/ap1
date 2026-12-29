import type { Request, Response } from 'express';
import CatalogService from './catalogService.ts';
import type { CatalogPlanPayload } from './catalogService.ts';
import { sendSuccess } from '../../helpers/apiResponse.ts';
import { ApiError } from '../../exceptions/ApiError.ts';
import { GENERATION_KINDS } from '../../enums/generation.ts';
import type { GenerationKind } from '../../enums/generation.ts';

function parseKind(value: unknown): GenerationKind | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value === 'string' && (GENERATION_KINDS as readonly string[]).includes(value)) return value as GenerationKind;
  throw ApiError.badRequest(`Tipo inválido: "${String(value)}". Use "video", "image" ou "audio".`);
}

function parsePlanPayload(body: unknown): CatalogPlanPayload {
  const data = (body ?? {}) as Record<string, unknown>;
  const kind = parseKind(data['kind']);
  if (!kind) throw ApiError.badRequest('Informe o tipo (kind): "video", "image" ou "audio".');
  const modelId = typeof data['modelId'] === 'string' ? data['modelId'].trim() : '';
  if (!modelId) throw ApiError.badRequest('Informe o modelo (modelId).');

  const mediaRaw = data['media'];
  const media: Array<{ role: string }> = [];
  if (Array.isArray(mediaRaw)) {
    for (const item of mediaRaw) {
      if (typeof item === 'string' && item.trim()) media.push({ role: item.trim() });
      else if (item && typeof item === 'object' && typeof (item as Record<string, unknown>)['role'] === 'string') {
        media.push({ role: String((item as Record<string, unknown>)['role']) });
      }
    }
  }

  const paramsRaw = data['params'];
  const params = paramsRaw && typeof paramsRaw === 'object' && !Array.isArray(paramsRaw) ? (paramsRaw as Record<string, unknown>) : {};

  return {
    kind,
    modelId,
    mode: typeof data['mode'] === 'string' && data['mode'].trim() ? data['mode'].trim() : undefined,
    params,
    media,
    prompt: typeof data['prompt'] === 'string' ? data['prompt'] : undefined,
  };
}

export default class CatalogController {
  static list(req: Request, res: Response) {
    const kind = parseKind(req.query['kind']);
    return sendSuccess(res, CatalogService.list(kind));
  }

  static getOne(req: Request, res: Response) {
    const modelId = String(req.params['modelId'] ?? '');
    return sendSuccess(res, CatalogService.getOne(modelId));
  }

  static plan(req: Request, res: Response) {
    const payload = parsePlanPayload(req.body);
    return sendSuccess(res, CatalogService.plan(payload));
  }
}
