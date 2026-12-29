import { v4 as uuidv4 } from 'uuid';
import { LOCAL_USER_ID } from '../../constants/localUser.ts';
import { ApiError } from '../../exceptions/ApiError.ts';
import { detectImageType } from '../../helpers/upload.ts';
import { fileUrl, removeRelative, saveBuffer, uploadRelativePath } from '../../providers/storage/local.ts';
import type { AssetRecord } from '../../types/asset.ts';
import AssetRepository from './assetRepository.ts';
import type { AssetListOptions } from './assetRepository.ts';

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
    const detected = detectImageType(input.buffer);
    if (!detected) {
      throw ApiError.badRequest('Formato não suportado. Use PNG, JPG ou WEBP.', 'UPLOAD_INVALID', {
        allowed: ['image/png', 'image/jpeg', 'image/webp'],
      });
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
      meta: { mock: false },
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
