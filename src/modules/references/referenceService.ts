import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { env } from '../../config/env.ts';
import { ApiError } from '../../exceptions/ApiError.ts';
import { getFfmpegInfo, runFfmpeg } from '../../helpers/ffmpeg.ts';
import { absolutePathOf, storageRoot } from '../../providers/storage/local.ts';
import { runLocalVlm } from '../../providers/vision/localVlm.ts';
import { db } from '../../providers/jsonDb.ts';
import AssetRepository from '../assets/assetRepository.ts';
import { downloadLinkImage, fetchLinkMetadata, validateLinkUrl } from './linkMeta.ts';
import type { AssetRecord } from '../../types/asset.ts';

// ============================================================================
// ReferenceService — Referências do Gerador (imagem, vídeo e link).
//   • Upload de imagem/vídeo fica no AssetService (qualquer formato suportado).
//   • A análise usa um VLM pequeno local (pipeline 'vlm', ex.: SmolVLM 256M)
//     em UM processo por análise: carrega o modelo, descreve a imagem/quadros
//     do vídeo/imagem do link e descarrega ao terminar (não fica no pool).
//   • Links: metadados da página (título/descrição/capa; YouTube via oEmbed)
//     + descrição visual da imagem de capa pelo VLM.
//   • A descrição vira texto no prompt de geração (anexada pelo
//     GenerationService respeitando o limite de caracteres do modelo).
// ============================================================================

const LINK_COLLECTION = 'link_references';

export interface ReferenceAnalysis {
  text: string;
  engine: 'transformers' | 'metadata';
  model: string | null;
  kind: 'image' | 'video' | 'link';
  frames: number;
  imageAnalysis?: string | null;
  elapsedSec: number;
  analyzedAt: string;
}

export interface ReferenceView {
  id: string;
  source: 'asset' | 'link';
  kind: 'image' | 'video' | 'audio' | 'link';
  title: string;
  url: string | null;
  thumbnailUrl: string | null;
  mime: string | null;
  bytes: number | null;
  mediaKind: 'image' | 'video' | 'audio' | null;
  siteName: string | null;
  analyzed: boolean;
  analysis: ReferenceAnalysis | null;
  createdAt: string;
  updatedAt: string;
}

export interface LinkReferenceRecord {
  referenceId: string;
  userId: string;
  url: string;
  title: string;
  description: string;
  siteName: string;
  imageUrl: string | null;
  text: string;
  analysis: ReferenceAnalysis | null;
  createdAt: string;
  updatedAt: string;
  version: number;
}

export interface AnalyzeReferenceResult {
  reference: ReferenceView;
  warning: string | null;
}

const IMAGE_PROMPT =
  'Describe this image in one concise sentence in English: the main subject, setting, colors, lighting and visual style. Do not mention that this is a description.';
const VIDEO_FRAME_PROMPT =
  'This is a frame from a short video. Describe in one concise sentence in English what is shown: the main subject, action, setting, colors and lighting. Do not mention that this is a description.';

const analyzeSchema = z
  .object({
    assetId: z.string().trim().min(1).max(120).optional(),
    url: z.string().trim().min(1).max(2000).optional(),
    force: z.boolean().optional(),
  })
  .strict();

function nowIso(): string {
  return new Date().toISOString();
}

function shortText(value: string, maxChars: number): string {
  const clean = value.replace(/\s+/g, ' ').trim();
  return clean.length > maxChars ? `${clean.slice(0, maxChars - 1).trimEnd()}…` : clean;
}

function assetKindOf(asset: AssetRecord): 'image' | 'video' | 'audio' {
  if (asset.mime.startsWith('video/') || asset.kind === 'take_video') return 'video';
  if (asset.mime.startsWith('audio/') || asset.kind === 'take_audio' || asset.kind === 'audio') return 'audio';
  return 'image';
}

function readAnalysis(value: unknown): ReferenceAnalysis | null {
  if (!value || typeof value !== 'object') return null;
  const candidate = value as Partial<ReferenceAnalysis>;
  if (typeof candidate.text !== 'string' || !candidate.text.trim()) return null;
  return {
    text: candidate.text,
    engine: candidate.engine === 'metadata' ? 'metadata' : 'transformers',
    model: typeof candidate.model === 'string' ? candidate.model : null,
    kind: candidate.kind === 'video' || candidate.kind === 'link' ? candidate.kind : 'image',
    frames: typeof candidate.frames === 'number' ? candidate.frames : 0,
    imageAnalysis: typeof candidate.imageAnalysis === 'string' ? candidate.imageAnalysis : null,
    elapsedSec: typeof candidate.elapsedSec === 'number' ? candidate.elapsedSec : 0,
    analyzedAt: typeof candidate.analyzedAt === 'string' ? candidate.analyzedAt : nowIso(),
  };
}

function toAssetView(asset: AssetRecord): ReferenceView {
  const kind = assetKindOf(asset);
  const analysis = readAnalysis(asset.meta?.['analysis']);
  return {
    id: asset.assetId,
    source: 'asset',
    kind,
    title: asset.originalName ?? (kind === 'video' ? 'Vídeo de referência' : kind === 'audio' ? 'Áudio de referência' : 'Imagem de referência'),
    url: asset.url,
    thumbnailUrl: kind === 'image' ? asset.url : null,
    mime: asset.mime,
    bytes: asset.bytes,
    mediaKind: kind,
    siteName: null,
    analyzed: analysis !== null,
    analysis,
    createdAt: asset.createdAt,
    updatedAt: asset.updatedAt,
  };
}

function toLinkView(record: LinkReferenceRecord): ReferenceView {
  const analysis = readAnalysis(record.analysis);
  return {
    id: record.referenceId,
    source: 'link',
    kind: 'link',
    title: record.title,
    url: record.url,
    thumbnailUrl: record.imageUrl,
    mime: null,
    bytes: null,
    mediaKind: null,
    siteName: record.siteName,
    analyzed: analysis !== null,
    analysis,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

async function probeVideoDurationSec(absolutePath: string): Promise<number> {
  try {
    const result = await runFfmpeg(['-hide_banner', '-i', absolutePath], { timeoutMs: 15_000 });
    const match = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(result.stderr);
    if (!match) return 0;
    return Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
  } catch {
    return 0;
  }
}

/** Extrai até REFERENCE_MAX_FRAMES quadros do vídeo (ffmpeg) para o VLM analisar. */
async function extractVideoFrames(asset: AssetRecord, workDir: string): Promise<string[]> {
  const info = getFfmpegInfo();
  if (!info.available) {
    throw new ApiError(
      503,
      'FFMPEG_UNAVAILABLE',
      'O ffmpeg não foi encontrado — ele é necessário para extrair quadros do vídeo de referência. Instale o ffmpeg ou ajuste FFMPEG_PATH no .env.',
    );
  }
  const absolute = absolutePathOf(asset.filename);
  if (!existsSync(absolute)) {
    throw ApiError.notFound('O arquivo do vídeo de referência não foi encontrado no storage.');
  }
  const duration = await probeVideoDurationSec(absolute);
  const count = Math.max(1, Math.min(8, env.REFERENCE_MAX_FRAMES));
  const times: number[] = [];
  if (duration > 0.2) {
    for (let index = 0; index < count; index += 1) times.push((duration * (index + 0.5)) / count);
  } else {
    times.push(0);
  }
  mkdirSync(workDir, { recursive: true });
  const frames: string[] = [];
  for (let index = 0; index < times.length; index += 1) {
    const out = path.join(workDir, `frame_${index}.png`);
    try {
      const result = await runFfmpeg(
        ['-hide_banner', '-loglevel', 'error', '-ss', times[index]!.toFixed(2), '-i', absolute, '-frames:v', '1', '-vf', 'scale=512:-2', '-y', out],
        { timeoutMs: 30_000 },
      );
      if (result.code === 0 && existsSync(out)) frames.push(out);
    } catch {
      /* tenta o próximo instante */
    }
  }
  if (frames.length === 0) {
    throw ApiError.badRequest('Não foi possível extrair quadros deste vídeo — verifique se o arquivo é um vídeo válido (MP4/WEBM/MOV).', 'UNSUPPORTED_MEDIA');
  }
  return frames;
}

function normalizeUrlKey(raw: string): string {
  try {
    const url = new URL(raw.trim());
    url.hash = '';
    return url.toString().replace(/\/$/, '');
  } catch {
    return raw.trim();
  }
}

function findLinkRecord(userId: string, urlKey: string): LinkReferenceRecord | null {
  const records = db.all<LinkReferenceRecord>(LINK_COLLECTION).filter((doc) => doc.userId === userId);
  return records.find((doc) => normalizeUrlKey(doc.url) === urlKey) ?? null;
}

export default class ReferenceService {
  static parseInput(payload: unknown): { assetId?: string; url?: string; force: boolean } {
    const parsed = analyzeSchema.safeParse(payload ?? {});
    if (!parsed.success) {
      throw ApiError.badRequest('Envie assetId (referência enviada) ou url (link) para analisar.', 'VALIDATION_ERROR', {
        issues: parsed.error.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message })),
      });
    }
    const hasAsset = Boolean(parsed.data.assetId);
    const hasUrl = Boolean(parsed.data.url);
    if (hasAsset === hasUrl) {
      throw ApiError.badRequest('Envie exatamente um: assetId (imagem/vídeo enviado) ou url (link).', 'VALIDATION_ERROR');
    }
    return {
      ...(parsed.data.assetId ? { assetId: parsed.data.assetId } : {}),
      ...(parsed.data.url ? { url: parsed.data.url } : {}),
      force: Boolean(parsed.data.force),
    };
  }

  static async analyze(userId: string, payload: unknown): Promise<AnalyzeReferenceResult> {
    const input = ReferenceService.parseInput(payload);
    if (input.assetId) return ReferenceService.analyzeAsset(userId, input.assetId, input.force);
    return ReferenceService.analyzeLink(userId, input.url as string, input.force);
  }

  private static async analyzeAsset(userId: string, assetId: string, force: boolean): Promise<AnalyzeReferenceResult> {
    const asset = AssetRepository.getOneForUser(userId, assetId);
    if (!asset) throw ApiError.notFound('Referência não encontrada.');
    const cached = readAnalysis(asset.meta?.['analysis']);
    if (cached && !force) return { reference: toAssetView(asset), warning: null };

    const kind = assetKindOf(asset);
    if (kind === 'audio') {
      throw ApiError.badRequest(
        'A análise automática de áudio ainda não está disponível — use imagens, vídeos ou links como referência analisada.',
        'UNSUPPORTED_MEDIA',
      );
    }

    const workDir = path.join(storageRoot(), 'tmp', 'vlm-frames', randomUUID());
    let images: string[];
    try {
      if (kind === 'video') {
        images = await extractVideoFrames(asset, workDir);
      } else {
        const absolute = absolutePathOf(asset.filename);
        if (!existsSync(absolute)) throw ApiError.notFound('O arquivo da referência não foi encontrado no storage.');
        images = [absolute];
      }
      const result = await runLocalVlm({
        images,
        prompt: kind === 'video' ? VIDEO_FRAME_PROMPT : IMAGE_PROMPT,
        maxNewTokens: kind === 'video' ? 60 : 70,
      });
      const descriptions = result.descriptions.filter(Boolean);
      const joined = descriptions.join(' ').trim() || result.text.trim();
      const text =
        kind === 'video' ? `Video (${images.length} frame${images.length === 1 ? '' : 's'}): ${shortText(joined, 700)}` : shortText(joined, 700);
      const analysis: ReferenceAnalysis = {
        text,
        engine: 'transformers',
        model: typeof result.meta['model'] === 'string' ? (result.meta['model'] as string) : env.VLM_MODEL,
        kind,
        frames: images.length,
        elapsedSec: typeof result.meta['totalSec'] === 'number' ? (result.meta['totalSec'] as number) : 0,
        analyzedAt: nowIso(),
      };
      const updated = AssetRepository.update(assetId, { meta: { ...asset.meta, analysis } });
      return { reference: toAssetView(updated ?? { ...asset, meta: { ...asset.meta, analysis } }), warning: null };
    } finally {
      if (kind === 'video') await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  private static async analyzeLink(userId: string, rawUrl: string, force: boolean): Promise<AnalyzeReferenceResult> {
    const parsedUrl = await validateLinkUrl(rawUrl);
    parsedUrl.hash = '';
    const urlKey = normalizeUrlKey(parsedUrl.toString());
    const existing = findLinkRecord(userId, urlKey);
    if (existing?.analysis && !force) {
      return { reference: toLinkView(existing), warning: null };
    }

    const meta = await fetchLinkMetadata(parsedUrl);
    const finalKey = normalizeUrlKey(meta.finalUrl);
    const sameRecord = existing ?? findLinkRecord(userId, finalKey);

    let imageAnalysis: string | null = null;
    let model: string | null = null;
    let elapsedSec = 0;
    let warning: string | null = null;

    if (meta.imageUrl) {
      const tmpDir = path.join(storageRoot(), 'tmp', 'vlm-links', randomUUID());
      const tmpImage = path.join(tmpDir, 'cover.img');
      try {
        const downloaded = await downloadLinkImage(meta.imageUrl, tmpImage);
        if (downloaded) {
          try {
            const result = await runLocalVlm({ images: [downloaded.path], prompt: IMAGE_PROMPT, maxNewTokens: 80 });
            imageAnalysis = shortText(result.descriptions[0] ?? result.text, 400) || null;
            model = typeof result.meta['model'] === 'string' ? (result.meta['model'] as string) : env.VLM_MODEL;
            elapsedSec = typeof result.meta['totalSec'] === 'number' ? (result.meta['totalSec'] as number) : 0;
          } catch (error) {
            if (error instanceof ApiError && error.code === 'VLM_UNAVAILABLE') {
              warning =
                'O modelo de visão ainda não está instalado: o link foi analisado só pelo título/descrição da página. Instale o SmolVLM pelo Motor → Explorador para analisar também a imagem de capa.';
            } else {
              warning = `A imagem de capa do link não pôde ser analisada (${error instanceof Error ? error.message : 'erro'}). O link foi usado só com os metadados da página.`;
            }
          }
        }
      } finally {
        await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
      }
    }

    const baseParts: string[] = [];
    const pushUnique = (value: string | null | undefined) => {
      const clean = String(value ?? '').trim().replace(/[.…]+$/, '');
      if (!clean) return;
      const lower = clean.toLowerCase();
      if (baseParts.some((part) => part.toLowerCase() === lower || part.toLowerCase().includes(lower))) return;
      baseParts.push(clean);
    };
    pushUnique(meta.title);
    pushUnique(meta.description);
    if (imageAnalysis) pushUnique(`Visual: ${imageAnalysis}`);
    const text = shortText(`${baseParts.join('. ').replace(/\.{2,}/g, '.')}.`, 900);
    const analysis: ReferenceAnalysis = {
      text,
      engine: imageAnalysis ? 'transformers' : 'metadata',
      model,
      kind: 'link',
      frames: imageAnalysis ? 1 : 0,
      imageAnalysis,
      elapsedSec,
      analyzedAt: nowIso(),
    };

    const now = nowIso();
    const fields = {
      url: meta.finalUrl || parsedUrl.toString(),
      title: meta.title,
      description: meta.description,
      siteName: meta.siteName,
      imageUrl: meta.imageUrl,
      text: meta.text,
      analysis,
    };
    let record: LinkReferenceRecord;
    if (sameRecord) {
      const updated = db.update<LinkReferenceRecord>(
        LINK_COLLECTION,
        (doc) => doc.referenceId === sameRecord.referenceId,
        (doc) => ({ ...doc, ...fields, updatedAt: now, version: doc.version + 1 }),
      );
      record = updated ?? { ...sameRecord, ...fields, updatedAt: now };
    } else {
      record = {
        referenceId: randomUUID(),
        userId,
        ...fields,
        createdAt: now,
        updatedAt: now,
        version: 1,
      };
      db.insert<LinkReferenceRecord>(LINK_COLLECTION, record);
    }
    return { reference: toLinkView(record), warning };
  }

  static list(userId: string): { items: ReferenceView[] } {
    const links = db
      .all<LinkReferenceRecord>(LINK_COLLECTION)
      .filter((doc) => doc.userId === userId)
      .map(toLinkView)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    const assets = db
      .all<AssetRecord>('assets')
      .filter((doc) => doc.userId === userId && !doc.deletedAt && (doc.kind === 'upload' || doc.kind === 'reference'))
      .map(toAssetView)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    const items = [...assets, ...links].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 100);
    return { items };
  }

  static removeLink(userId: string, referenceId: string): { referenceId: string; deleted: true } {
    const removed = db.remove<LinkReferenceRecord>(
      LINK_COLLECTION,
      (doc) => doc.referenceId === referenceId && doc.userId === userId,
    );
    if (removed === 0) throw ApiError.notFound('Referência (link) não encontrada.');
    return { referenceId, deleted: true };
  }

  /** Limpeza usada nos testes: apaga o cache de um asset para forçar nova análise. */
  static clearAssetAnalysis(assetId: string): void {
    const asset = AssetRepository.getOneById(assetId);
    if (!asset) return;
    const meta = { ...asset.meta };
    delete meta['analysis'];
    AssetRepository.update(assetId, { meta });
  }
}

export function cleanupVlmTemp(): void {
  try {
    rmSync(path.join(storageRoot(), 'tmp', 'vlm-frames'), { recursive: true, force: true });
  } catch {
    /* nada a limpar */
  }
}
