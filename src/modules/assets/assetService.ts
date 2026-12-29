import { v4 as uuidv4 } from 'uuid';
import { z } from 'zod';
import { LOCAL_USER_ID } from '../../constants/localUser.ts';
import { env } from '../../config/env.ts';
import { ApiError } from '../../exceptions/ApiError.ts';
import { detectMediaType } from '../../helpers/upload.ts';
import { fileUrl, removeRelative, saveBuffer, uploadRelativePath } from '../../providers/storage/local.ts';
import JobRepository from '../jobs/jobRepository.ts';
import type { AssetRecord } from '../../types/asset.ts';
import type { JobRecord } from '../../types/job.ts';
import AssetRepository from './assetRepository.ts';
import type { AssetListOptions } from './assetRepository.ts';
import { getRealesrganInfo } from './realesrgan.ts';

const upscaleSchema = z
  .object({
    factor: z.union([z.literal(2), z.literal(4)]).default(2),
    /** Motor do upscale: auto (Real-ESRGAN para imagem se configurado, senão ffmpeg/lanczos) · lanczos · realesrgan. */
    engine: z.enum(['auto', 'lanczos', 'realesrgan']).default('auto'),
  })
  .strict();

// ============================================================================
// AssetService — upload de referências (PNG/JPG/WEBP validados por assinatura),
// biblioteca de assets do usuário local e exclusão (soft delete + arquivo).
// ============================================================================

export interface UploadInput {
  buffer: Buffer;
  originalName: string | null;
}

export interface AssetView extends Omit<AssetRecord, 'userId'> {
  mediaKind: 'image' | 'video' | 'audio';
}

function toView(record: AssetRecord): AssetView {
  const { userId: _userId, ...rest } = record;
  const isVideo = record.mime.startsWith('video/') || record.kind === 'take_video';
  const isAudio = record.mime.startsWith('audio/') || record.kind === 'take_audio' || record.kind === 'audio';
  const mediaKind: 'image' | 'video' | 'audio' = isVideo ? 'video' : isAudio ? 'audio' : 'image';
  return { ...rest, mediaKind };
}

function nowIso(): string {
  return new Date().toISOString();
}

export default class AssetService {
  static async upload(userId: string, input: UploadInput): Promise<AssetView> {
    if (!input.buffer || input.buffer.length === 0) {
      throw ApiError.badRequest('Arquivo vazio ou não enviado.', 'UPLOAD_INVALID');
    }
    const detected = detectMediaType(input.buffer);
    if (!detected) {
      throw ApiError.badRequest('Formato não suportado. Use imagem (PNG, JPG, WEBP, GIF), vídeo (MP4, WEBM, MOV, MKV, AVI) ou áudio (WAV, MP3, OGG, FLAC).', 'UPLOAD_INVALID', {
        allowed: ['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'video/mp4', 'video/webm', 'video/quicktime', 'audio/wav', 'audio/mpeg', 'audio/ogg'],
      });
    }
    const maxMb = detected.kind === 'image' ? env.UPLOAD_MAX_IMAGE_MB : env.UPLOAD_MAX_VIDEO_MB;
    if (input.buffer.length > maxMb * 1024 * 1024) {
      const label = detected.kind === 'image' ? 'Imagens' : detected.kind === 'video' ? 'Vídeos' : 'Áudios';
      throw ApiError.badRequest(
        `Arquivo muito grande (${(input.buffer.length / (1024 * 1024)).toFixed(1)} MB). ${label} aceitam até ${maxMb} MB.`,
        'UPLOAD_INVALID',
        { maxMb, mediaKind: detected.kind },
      );
    }

    const assetId = uuidv4();
    const relativePath = uploadRelativePath(assetId, detected.ext);
    const { bytes } = await saveBuffer(relativePath, input.buffer);
    const now = nowIso();

    const record: AssetRecord = {
      assetId,
      userId,
      projectId: null,
      sceneId: null,
      generationId: null,
      kind: 'upload',
      filename: relativePath,
      originalName: input.originalName,
      mime: detected.mime,
      bytes,
      url: fileUrl(relativePath),
      meta: { mock: false, uploadMediaKind: detected.kind },
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
      version: 1,
    };
    return toView(AssetRepository.create(record));
  }

  static list(userId: string, options: AssetListOptions = {}): { items: AssetView[]; nextCursor: string | null } {
    const result = AssetRepository.listForUser(userId, options);
    return { items: result.items.map(toView), nextCursor: result.nextCursor };
  }

  static getOne(userId: string, assetId: string): AssetView {
    const record = AssetRepository.getOneForUser(userId, assetId);
    if (!record) throw ApiError.notFound('Asset não encontrado.');
    return toView(record);
  }

  static async remove(userId: string, assetId: string): Promise<{ assetId: string; deleted: true }> {
    const existing = AssetRepository.getOneForUser(userId, assetId);
    if (!existing) throw ApiError.notFound('Asset não encontrado.');
    const removed = AssetRepository.softDelete(userId, assetId);
    if (!removed) throw ApiError.notFound('Asset não encontrado.');

    // Só remove o arquivo se nenhum outro asset ativo (nem projeto) apontar para ele.
    const stillUsed = AssetRepository.listForUser(userId, { limit: 100 }).items.some(
      (item) => item.assetId !== assetId && item.filename === existing.filename,
    );
    if (!stillUsed && !existing.projectId) {
      await removeRelative(existing.filename);
    }
    return { assetId, deleted: true };
  }

  /** Ampliação (upscale 2×/4×) de imagem/vídeo via job `asset_upscale` (ffmpeg/lanczos). */
  static upscale(userId: string, assetId: string, payload: unknown): { job: JobRecord; asset: AssetView } {
    const parsed = upscaleSchema.safeParse(payload ?? {});
    if (!parsed.success) {
      throw ApiError.badRequest('Use factor 2 ou 4 para ampliar (upscale).', 'VALIDATION_ERROR', {
        issues: parsed.error.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message })),
      });
    }
    const asset = AssetRepository.getOneForUser(userId, assetId);
    if (!asset) throw ApiError.notFound('Asset não encontrado.');
    const view = toView(asset);
    if (view.mediaKind === 'audio') {
      throw ApiError.badRequest('Ampliação (upscale) só funciona para imagem ou vídeo.', 'UNSUPPORTED_MEDIA');
    }
    if (asset.mime === 'image/svg+xml') {
      throw ApiError.badRequest('Imagens SVG (simuladas) não podem ser ampliadas — gere uma imagem real em PNG/JPG ou use o vídeo.', 'UNSUPPORTED_MEDIA');
    }
    const engine = parsed.data.engine;
    if (engine === 'realesrgan') {
      if (view.mediaKind === 'video') {
        throw ApiError.badRequest('O Real-ESRGAN amplia apenas imagens — para vídeo use engine "lanczos" (ou "auto").', 'VALIDATION_ERROR', { engine });
      }
      const info = getRealesrganInfo();
      if (!info.available) {
        throw ApiError.badRequest(`Real-ESRGAN não está disponível: ${info.reason}`, 'VALIDATION_ERROR', { engine });
      }
    }
    const lockKey = `upscale:${assetId}`;
    if (JobRepository.getActiveByLockKey(lockKey)) {
      throw ApiError.conflict('Já existe uma ampliação em andamento para este asset.', 'CONFLICT');
    }
    const factor = parsed.data.factor;
    const now = nowIso();
    const job: JobRecord = {
      jobId: uuidv4(),
      userId,
      projectId: null,
      sceneId: null,
      generationId: asset.generationId ?? null,
      type: 'asset_upscale',
      params: { assetId, factor, engine },
      status: 'queued',
      progress: 0,
      currentNodeId: null,
      currentStep: 'Na fila',
      logs: [{ at: now, level: 'info', message: `Ampliação ${factor}× enfileirada${engine === 'auto' ? '' : ` (motor ${engine})`}.` }],
      result: null,
      error: null,
      attempts: 0,
      maxAttempts: 1,
      cancelRequested: false,
      lockKey,
      workerId: null,
      heartbeatAt: null,
      queuedAt: now,
      startedAt: null,
      finishedAt: null,
      createdAt: now,
      updatedAt: now,
      version: 1,
    };
    JobRepository.create(job);
    return { job, asset: view };
  }

  static getUserAssetsByIds(userId: string, assetIds: string[]): AssetView[] {
    const result: AssetView[] = [];
    for (const id of assetIds) {
      const asset = AssetRepository.getOneForUser(userId, id);
      if (asset) result.push(toView(asset));
    }
    return result;
  }
}

export function localUserId(): string {
  return LOCAL_USER_ID;
}
