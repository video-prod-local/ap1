import { existsSync, mkdirSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { v4 as uuidv4 } from 'uuid';
import { z } from 'zod';
import { env } from '../../config/env.ts';
import { ApiError } from '../../exceptions/ApiError.ts';
import { assetMediaKind } from '../../enums/asset.ts';
import { getFfmpegInfo, runFfmpeg } from '../../helpers/ffmpeg.ts';
import { runLocalStt } from '../../providers/speech/localStt.ts';
import { absolutePathOf, fileUrl, ingestFile, storageRoot } from '../../providers/storage/local.ts';
import AssetRepository from '../assets/assetRepository.ts';
import AssetService from '../assets/assetService.ts';
import type { AssetView } from '../assets/assetService.ts';
import type { AssetMeta, AssetRecord } from '../../types/asset.ts';
import JobRepository from '../jobs/jobRepository.ts';
import EditorRepository from './editorRepository.ts';
import { editorTimelineDuration } from './editorComposer.ts';
import { ASPECT_RATIOS } from '../../types/project.ts';
import {
  EDITOR_CLIP_KINDS,
  EDITOR_FONT_SIZES,
  EDITOR_RESOLUTIONS,
  EDITOR_TEXT_POSITIONS,
  EDITOR_TRACKS,
  EDITOR_TRANSITIONS,
} from '../../types/editor.ts';
import type { EditorClip, EditorProjectRecord, EditorProjectView } from '../../types/editor.ts';
import type { JobRecord } from '../../types/job.ts';

// ============================================================================
// EditorService — projetos do Editor (timeline multi-faixa), CRUD dos clipes
// com validação de assets da biblioteca e enfileiramento da exportação
// (job `editor_export`, executado pelo worker via ffmpeg).
// ============================================================================

const createSchema = z
  .object({
    name: z.string().trim().min(1, 'Informe um nome para o projeto do Editor.').max(80),
    aspectRatio: z.enum(ASPECT_RATIOS).optional(),
    resolution: z.enum(EDITOR_RESOLUTIONS).optional(),
    fps: z.union([z.literal(24), z.literal(30)]).optional(),
  })
  .strict();

const clipSchema = z
  .object({
    clipId: z.string().trim().min(1).max(60).optional(),
    track: z.enum(EDITOR_TRACKS),
    kind: z.enum(EDITOR_CLIP_KINDS),
    assetId: z.string().trim().min(1).max(120).nullable().optional(),
    startSec: z.number().min(0).max(600),
    trimStartSec: z.number().min(0).max(7200).optional(),
    durationSec: z.number().min(0.2).max(120),
    volume: z.number().min(0).max(2).optional(),
    speed: z.number().min(0.5).max(2).optional(),
    text: z.string().max(200).optional(),
    fontSize: z.enum(EDITOR_FONT_SIZES).optional(),
    position: z.enum(EDITOR_TEXT_POSITIONS).optional(),
    transition: z.enum(EDITOR_TRANSITIONS).optional(),
    name: z.string().max(80).optional(),
  })
  .strict();

const updateSchema = z
  .object({
    name: z.string().trim().min(1).max(80).optional(),
    aspectRatio: z.enum(ASPECT_RATIOS).optional(),
    resolution: z.enum(EDITOR_RESOLUTIONS).optional(),
    fps: z.union([z.literal(24), z.literal(30)]).optional(),
    clips: z.array(clipSchema).max(40, 'A timeline aceita no máximo 40 clipes.').optional(),
    subtitles: z.string().max(20_000, 'As legendas (SRT) aceitam no máximo 20.000 caracteres.').optional(),
  })
  .strict();

const frameSchema = z
  .object({
    clipId: z.string().trim().min(1).max(60),
    timeSec: z.number().min(0).max(600).optional(),
  })
  .strict();

const transcribeSchema = z
  .object({
    clipId: z.string().trim().min(1).max(60).optional(),
    language: z.string().trim().min(2).max(8).optional(),
    save: z.boolean().optional(),
  })
  .strict();

function nowIso(): string {
  return new Date().toISOString();
}

function parseOrThrow<T>(schema: z.ZodType<T>, payload: unknown, message: string): T {
  const parsed = schema.safeParse(payload ?? {});
  if (!parsed.success) {
    throw ApiError.badRequest(message, 'VALIDATION_ERROR', {
      issues: parsed.error.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message })),
    });
  }
  return parsed.data;
}

function normalizeClips(userId: string, rawClips: z.infer<typeof clipSchema>[]): EditorClip[] {
  const clips: EditorClip[] = [];
  for (const raw of rawClips) {
    const clipId = raw.clipId ?? uuidv4();
    const base = {
      clipId,
      startSec: Math.round(raw.startSec * 1000) / 1000,
      trimStartSec: Math.round((raw.trimStartSec ?? 0) * 1000) / 1000,
      durationSec: Math.round(raw.durationSec * 1000) / 1000,
      volume: raw.volume ?? 1,
      speed: raw.speed ?? 1,
      fontSize: raw.fontSize ?? 'medium',
      position: raw.position ?? 'bottom',
      transition: raw.transition ?? 'none',
    } as const;
    if (raw.track === 'text' || raw.kind === 'text') {
      if (raw.kind !== 'text' || raw.track !== 'text') {
        throw ApiError.badRequest('Clipe de texto precisa usar track "text" e kind "text".', 'VALIDATION_ERROR', { clipId });
      }
      if (raw.text === undefined || raw.text.trim() === '') {
        throw ApiError.badRequest('Clipes de título precisam de um texto.', 'VALIDATION_ERROR', { clipId });
      }
      if (raw.durationSec > 30) {
        throw ApiError.badRequest('Um título pode durar no máximo 30 s.', 'VALIDATION_ERROR', { clipId });
      }
      clips.push({
        ...base,
        track: 'text',
        kind: 'text',
        assetId: null,
        text: raw.text.trim(),
        transition: 'none',
        name: raw.name?.trim() || raw.text.trim().slice(0, 40),
      });
      continue;
    }
    const assetId = raw.assetId ?? null;
    if (!assetId) throw ApiError.badRequest('Cada clipe de vídeo/imagem/áudio precisa de um assetId da biblioteca.', 'VALIDATION_ERROR', { clipId });
    if (raw.track === 'video' && raw.kind !== 'video' && raw.kind !== 'image') {
      throw ApiError.badRequest('A trilha de vídeo aceita clipes de vídeo ou imagem.', 'VALIDATION_ERROR', { clipId });
    }
    if (raw.track === 'audio' && raw.kind !== 'audio') {
      throw ApiError.badRequest('A trilha de áudio aceita apenas clipes de áudio.', 'VALIDATION_ERROR', { clipId });
    }
    const asset = AssetRepository.getOneForUser(userId, assetId);
    if (!asset) throw ApiError.notFound(`Asset "${assetId}" não encontrado para o clipe ${clipId}.`, 'NOT_FOUND');
    const mediaKind = assetMediaKind(asset.kind, asset.mime);
    if (mediaKind !== raw.kind) {
      throw ApiError.badRequest(
        `O clipe "${raw.name || clipId}" espera um asset de ${raw.kind}, mas o asset escolhido é ${mediaKind ?? 'desconhecido'}.`,
        'UNSUPPORTED_MEDIA',
        { clipId, expected: raw.kind, received: mediaKind },
      );
    }
    clips.push({
      ...base,
      track: raw.track,
      kind: raw.kind,
      assetId,
      text: '',
      transition: raw.track === 'video' ? (raw.transition ?? 'none') : 'none',
      name: raw.name?.trim() || asset.originalName || asset.meta.modelId || (raw.kind === 'image' ? 'Imagem' : raw.kind === 'video' ? 'Vídeo' : 'Áudio'),
    });
  }
  return clips;
}

export default class EditorService {
  static toView(project: EditorProjectRecord): EditorProjectView {
    const assetIds = new Set<string>();
    for (const clip of project.clips) if (clip.assetId) assetIds.add(clip.assetId);
    if (project.exportAssetId) assetIds.add(project.exportAssetId);
    const assets: EditorProjectView['assets'] = {};
    for (const asset of AssetService.getUserAssetsByIds(project.userId, [...assetIds])) assets[asset.assetId] = asset;
    const activeJob =
      JobRepository.listForUser(project.userId, { type: 'editor_export', limit: 50 }).items.find(
        (job) => job.params['editorProjectId'] === project.editorProjectId && (job.status === 'queued' || job.status === 'running'),
      ) ?? null;
    const { userId: _userId, deletedAt: _deletedAt, ...rest } = project;
    return {
      ...rest,
      subtitles: typeof rest.subtitles === 'string' ? rest.subtitles : '',
      assets,
      durationSec: editorTimelineDuration(project.clips),
      activeJob,
    };
  }

  private static mustGet(userId: string, editorProjectId: string): EditorProjectRecord {
    const project = EditorRepository.getOneForUser(userId, editorProjectId);
    if (!project) throw ApiError.notFound('Projeto do Editor não encontrado.');
    return project;
  }

  static list(userId: string): { items: EditorProjectView[] } {
    return { items: EditorRepository.listForUser(userId).map((project) => EditorService.toView(project)) };
  }

  static create(userId: string, payload: unknown): EditorProjectView {
    const input = parseOrThrow(createSchema, payload, 'Dados inválidos para criar o projeto do Editor.');
    const now = nowIso();
    const record: EditorProjectRecord = {
      editorProjectId: uuidv4(),
      userId,
      name: input.name,
      aspectRatio: input.aspectRatio ?? '16:9',
      resolution: input.resolution ?? '480p',
      fps: input.fps ?? 24,
      clips: [],
      subtitles: '',
      exportAssetId: null,
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
      version: 1,
    };
    return EditorService.toView(EditorRepository.create(record));
  }

  static getOne(userId: string, editorProjectId: string): EditorProjectView {
    return EditorService.toView(EditorService.mustGet(userId, editorProjectId));
  }

  static update(userId: string, editorProjectId: string, payload: unknown): EditorProjectView {
    const project = EditorService.mustGet(userId, editorProjectId);
    const input = parseOrThrow(updateSchema, payload, 'Dados inválidos para atualizar o projeto do Editor.');
    const patch: Partial<EditorProjectRecord> = {};
    if (input.name !== undefined) patch.name = input.name;
    if (input.aspectRatio !== undefined) patch.aspectRatio = input.aspectRatio;
    if (input.resolution !== undefined) patch.resolution = input.resolution;
    if (input.fps !== undefined) patch.fps = input.fps;
    if (input.clips !== undefined) patch.clips = normalizeClips(userId, input.clips);
    if (input.subtitles !== undefined) patch.subtitles = input.subtitles;
    const updated = EditorRepository.update(editorProjectId, patch);
    return EditorService.toView(updated ?? project);
  }

  static remove(userId: string, editorProjectId: string): { editorProjectId: string; deleted: true } {
    EditorService.mustGet(userId, editorProjectId);
    if (JobRepository.getActiveByLockKey(`editor:${editorProjectId}`)) {
      throw ApiError.conflict('Existe uma exportação em andamento neste projeto do Editor — aguarde ou cancele antes de excluir.', 'PROJECT_LOCKED');
    }
    const removed = EditorRepository.softDelete(userId, editorProjectId);
    if (!removed) throw ApiError.notFound('Projeto do Editor não encontrado.');
    return { editorProjectId, deleted: true };
  }

  static export(userId: string, editorProjectId: string): { job: JobRecord; editorProject: EditorProjectView } {
    const project = EditorService.mustGet(userId, editorProjectId);
    if (project.clips.length === 0) {
      throw ApiError.badRequest('A timeline está vazia — adicione clipes antes de exportar.', 'NO_SCENES');
    }
    const lockKey = `editor:${editorProjectId}`;
    if (JobRepository.getActiveByLockKey(lockKey)) {
      throw ApiError.conflict('Já existe uma exportação em andamento para este projeto do Editor.', 'PROJECT_LOCKED');
    }
    const now = nowIso();
    const job: JobRecord = {
      jobId: uuidv4(),
      userId,
      projectId: null,
      sceneId: null,
      generationId: null,
      type: 'editor_export',
      params: { editorProjectId },
      status: 'queued',
      progress: 0,
      currentNodeId: null,
      currentStep: 'Na fila',
      logs: [{ at: now, level: 'info', message: 'Exportação do Editor enfileirada.' }],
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
    return { job, editorProject: EditorService.toView(project) };
  }

  /** Atualiza o asset exportado do projeto (usado pelo runner do job). */
  static setExportAsset(editorProjectId: string, assetId: string): EditorProjectRecord | null {
    return EditorRepository.update(editorProjectId, { exportAssetId: assetId });
  }

  /**
   * Transcreve um clipe de áudio da timeline com o Whisper local (STT) e gera
   * legendas SRT; por padrão (save !== false) salva em `project.subtitles`.
   */
  static async transcribeSubtitles(
    userId: string,
    editorProjectId: string,
    payload: unknown,
  ): Promise<{ srt: string; text: string; cues: number; language: string; model: string; elapsedSec: number; saved: boolean; clipId: string }> {
    const project = EditorService.mustGet(userId, editorProjectId);
    const input = parseOrThrow(transcribeSchema, payload, 'Dados inválidos para transcrever o áudio.');
    let clip: EditorClip | undefined;
    if (input.clipId) {
      clip = project.clips.find((item) => item.clipId === input.clipId);
      if (!clip) throw ApiError.notFound('Clipe não encontrado neste projeto do Editor.', 'NOT_FOUND');
    } else {
      clip = [...project.clips].filter((item) => item.kind === 'audio' && item.assetId).sort((a, b) => a.startSec - b.startSec)[0];
    }
    if (!clip || clip.kind !== 'audio' || !clip.assetId) {
      throw ApiError.badRequest(
        'Adicione um clipe de áudio na trilha de áudio (ou selecione um clipe de áudio) para transcrever e gerar as legendas.',
        'VALIDATION_ERROR',
      );
    }
    const asset = AssetRepository.getOneForUser(userId, clip.assetId);
    if (!asset) throw ApiError.notFound('O arquivo de áudio deste clipe não está mais disponível na biblioteca.', 'NOT_FOUND');
    const absolute = absolutePathOf(asset.filename);
    if (!existsSync(absolute)) throw ApiError.notFound('O arquivo de áudio não foi encontrado no storage.', 'NOT_FOUND');
    const language = (input.language ?? 'pt').toLowerCase();
    const result = await runLocalStt({ audioPath: absolute, language });
    const srt = result.srt.slice(0, 20_000);
    const save = input.save !== false;
    if (save) EditorRepository.update(project.editorProjectId, { subtitles: srt });
    return {
      srt,
      text: result.text,
      cues: result.cues,
      language,
      model: typeof result.meta['model'] === 'string' ? (result.meta['model'] as string) : env.STT_MODEL,
      elapsedSec: typeof result.meta['totalSec'] === 'number' ? (result.meta['totalSec'] as number) : 0,
      saved: save,
      clipId: clip.clipId,
    };
  }

  /**
   * Extrai um frame (PNG) de um clipe de vídeo da timeline e o salva como asset
   * `reference` na biblioteca — pronto para "Usar como referência" no Gerador
   * (o clipe de imagem devolve o próprio asset, sem copiar).
   */
  static async frame(userId: string, editorProjectId: string, payload: unknown): Promise<AssetView> {
    const project = EditorService.mustGet(userId, editorProjectId);
    const input = parseOrThrow(frameSchema, payload, 'Informe clipId (e timeSec opcional) para extrair o frame.');
    const clip = project.clips.find((item) => item.clipId === input.clipId);
    if (!clip) throw ApiError.notFound('Clipe não encontrado neste projeto do Editor.', 'NOT_FOUND');
    if (clip.kind === 'text' || clip.kind === 'audio' || !clip.assetId) {
      throw ApiError.badRequest('Só clipes de vídeo ou imagem podem gerar um frame para o Gerador.', 'VALIDATION_ERROR', { clipId: clip.clipId });
    }
    const asset = AssetRepository.getOneForUser(userId, clip.assetId);
    if (!asset) throw ApiError.notFound('O asset deste clipe não está mais disponível na biblioteca.', 'NOT_FOUND');
    if (clip.kind === 'image') {
      return AssetService.getOne(userId, asset.assetId);
    }

    const ffmpeg = getFfmpegInfo();
    if (!ffmpeg.available) {
      throw new ApiError(
        503,
        'FFMPEG_UNAVAILABLE',
        'O ffmpeg não foi encontrado — ele é necessário para extrair o frame do vídeo. Instale o ffmpeg ou ajuste FFMPEG_PATH no .env.',
      );
    }
    const absolute = absolutePathOf(asset.filename);
    if (!existsSync(absolute)) throw ApiError.notFound('O arquivo do vídeo não foi encontrado no storage.');

    const speed = Number.isFinite(clip.speed) ? Math.min(2, Math.max(0.5, clip.speed)) : 1;
    const clipSourceDuration = Math.max(0.05, clip.durationSec * speed);
    const offsetInClip = input.timeSec ?? Math.min(0.5, clipSourceDuration / 2);
    const time = Math.max(0, Math.min(clip.trimStartSec + clipSourceDuration - 0.05, clip.trimStartSec + offsetInClip));

    const tmpDir = path.join(storageRoot(), 'tmp', 'frames', uuidv4());
    mkdirSync(tmpDir, { recursive: true });
    const framePath = path.join(tmpDir, 'frame.png');
    try {
      let result;
      try {
        result = await runFfmpeg(['-y', '-hide_banner', '-loglevel', 'error', '-ss', time.toFixed(3), '-i', absolute, '-frames:v', '1', framePath], { timeoutMs: 30_000 });
      } catch (error) {
        throw new ApiError(503, 'FFMPEG_UNAVAILABLE', `Não foi possível executar o ffmpeg: ${error instanceof Error ? error.message : 'erro'}.`);
      }
      if (result.code !== 0 || !existsSync(framePath)) {
        const tail = result.stderr.trim().split(/\r?\n/).slice(-2).join(' | ');
        throw new ApiError(500, 'ENGINE_UNAVAILABLE', `O ffmpeg não conseguiu extrair o frame do vídeo.${tail ? ` Detalhe: ${tail}` : ''}`);
      }
      const frameAssetId = uuidv4();
      const relative = `assets/local/editors/${project.editorProjectId}/${frameAssetId}.png`;
      const { bytes } = await ingestFile(framePath, relative);
      const now = nowIso();
      const meta: AssetMeta = {
        mock: false,
        provider: 'ffmpeg',
        modelId: 'editor',
        mode: 'editor_frame',
        prompt: `Frame de ${project.name}`,
        params: { editorProjectId: project.editorProjectId, clipId: clip.clipId, timeSec: Math.round(time * 1000) / 1000 },
      };
      const record: AssetRecord = {
        assetId: frameAssetId,
        userId,
        projectId: null,
        sceneId: null,
        generationId: null,
        kind: 'reference',
        filename: relative,
        originalName: `${project.name} - frame.png`,
        mime: 'image/png',
        bytes,
        url: fileUrl(relative),
        meta,
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
        version: 1,
      };
      AssetRepository.create(record);
      return AssetService.getOne(userId, frameAssetId);
    } finally {
      await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}
