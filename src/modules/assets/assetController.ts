import path from 'node:path';
import type { NextFunction, Request, Response } from 'express';
import multer from 'multer';
import { env } from '../../config/env.ts';
import { LOCAL_USER_ID } from '../../constants/localUser.ts';
import { ApiError } from '../../exceptions/ApiError.ts';
import { sendSuccess } from '../../helpers/apiResponse.ts';
import AssetService from './assetService.ts';

// Upload em memória (limite de tamanho configurável) — o arquivo só vai para o
// disco depois de validado pela assinatura mágica no AssetService.
const upload = multer({
  storage: multer.memoryStorage(),
  // Limite generoso no multer (o AssetService valida o limite por tipo: imagem vs vídeo/áudio).
  limits: { fileSize: Math.round(Math.max(env.UPLOAD_MAX_IMAGE_MB, env.UPLOAD_MAX_VIDEO_MB) * 1024 * 1024), files: 1 },
});

function parseKind(value: unknown): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  return String(value);
}

function parseType(value: unknown): 'image' | 'video' | 'audio' | undefined {
  if (value === 'image' || value === 'video' || value === 'audio') return value;
  return undefined;
}

function parseLimit(value: unknown): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 1) throw ApiError.badRequest('Parâmetro limit inválido.');
  return Math.min(100, Math.trunc(n));
}

export default class AssetController {
  static uploadHandler(req: Request, res: Response, next: NextFunction): void {
    upload.single('file')(req, res, (error: unknown) => {
      if (error) {
        next(error);
        return;
      }
      const file = req.file;
      if (!file) {
        next(ApiError.badRequest('Envie um arquivo (imagem, vídeo ou áudio) no campo "file".', 'UPLOAD_INVALID'));
        return;
      }
      AssetService.upload(LOCAL_USER_ID, {
        buffer: file.buffer,
        originalName: file.originalname ? path.basename(file.originalname).slice(0, 180) : null,
      })
        .then((asset) => sendSuccess(res, asset, 201))
        .catch(next);
    });
  }

  static list(req: Request, res: Response) {
    const result = AssetService.list(LOCAL_USER_ID, {
      kind: parseKind(req.query['kind']),
      type: parseType(req.query['type']),
      limit: parseLimit(req.query['limit']),
      cursor: typeof req.query['cursor'] === 'string' && req.query['cursor'] ? req.query['cursor'] : undefined,
    });
    return sendSuccess(res, result);
  }

  static getOne(req: Request, res: Response) {
    const asset = AssetService.getOne(LOCAL_USER_ID, String(req.params['assetId'] ?? ''));
    return sendSuccess(res, asset);
  }

  static async remove(req: Request, res: Response) {
    const result = await AssetService.remove(LOCAL_USER_ID, String(req.params['assetId'] ?? ''));
    return sendSuccess(res, result);
  }

  static upscale(req: Request, res: Response) {
    return sendSuccess(res, AssetService.upscale(LOCAL_USER_ID, String(req.params['assetId'] ?? ''), req.body), 202);
  }
}
