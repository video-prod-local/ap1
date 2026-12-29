import { v4 as uuidv4 } from 'uuid';
import { z } from 'zod';
import { env } from '../../config/env.ts';
import { planGeneration, isPromptRequired } from '../../catalog/plan.ts';
import { ApiError } from '../../exceptions/ApiError.ts';
import { assetMediaKind } from '../../enums/asset.ts';
import { GENERATION_KINDS } from '../../enums/generation.ts';
import type { GenerationKind, GenerationStatus } from '../../enums/generation.ts';
import { removeRelative } from '../../providers/storage/local.ts';
import AssetRepository from '../assets/assetRepository.ts';
import AssetService from '../assets/assetService.ts';
import type { AssetView } from '../assets/assetService.ts';
import JobRepository from '../jobs/jobRepository.ts';
import type { GenerationMediaRef, GenerationRecord } from '../../types/generation.ts';
import type { JobRecord } from '../../types/job.ts';
import GenerationRepository from './generationRepository.ts';

// ============================================================================
// GenerationService — cria takes (validação completa contra o catálogo, mídia,
// prompt, cota), lista, detalha, cancela e exclui. O work pesado fica no worker.
// ============================================================================

const createSchema = z.object({
  kind: z.enum(GENERATION_KINDS),
  modelId: z.string().trim().min(1),
  mode: z.string().trim().min(1).optional(),
  prompt: z.string().max(50_000).optional(),
  negativePrompt: z.string().max(50_000).optional(),
  params: z.record(z.string(), z.unknown()).optional(),
  media: z
    .array(z.object({ role: z.string().trim().min(1), assetId: z.string().trim().min(1) }))
    .max(8)
    .optional(),
  /** Referências extras analisadas (imagem/vídeo/link): a descrição entra no prompt. */
  references: z
    .array(
      z.object({
        assetId: z.string().trim().min(1).max(120).optional(),
        url: z.string().trim().min(1).max(2000).optional(),
        title: z.string().trim().max(160).optional(),
        description: z.string().trim().min(1).max(1200),
      }),
    )
    .max(8)
    .optional(),
});

export type GenerationCreateInput = z.infer<typeof createSchema>;

export interface GenerationView extends Omit<GenerationRecord, 'userId'> {
  outputs: AssetView[];
  previewUrl: string | null;
}

export interface GenerationListResult {
  items: GenerationView[];
  nextCursor: string | null;
}

function nowIso(): string {
  return new Date().toISOString();
}

function parseCreateInput(payload: unknown): GenerationCreateInput {
  const result = createSchema.safeParse(payload ?? {});
  if (!result.success) {
    throw ApiError.badRequest(
      'Dados inválidos para gerar.',
      'VALIDATION_ERROR',
      result.error.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message })),
    );
  }
  return result.data;
}

function toView(record: GenerationRecord): GenerationView {
  const { userId, ...rest } = record;
  const outputs = AssetService.getUserAssetsByIds(userId, record.outputAssetIds);
  let previewUrl: string | null = null;
  if (record.previewAssetId) {
    const preview = AssetRepository.getOneForUser(userId, record.previewAssetId);
    previewUrl = preview ? preview.url : null;
  }
  return { ...rest, outputs, previewUrl };
}

export default class GenerationService {
  static async create(userId: string, payload: unknown, idempotencyKey?: string): Promise<{ generation: GenerationView; created: boolean }> {
    const input = parseCreateInput(payload);
    const key = idempotencyKey?.trim() || null;

    if (key) {
      const existing = GenerationRepository.findByIdempotencyKey(userId, key);
      if (existing) return { generation: toView(existing), created: false };
    }

    const mediaInput = input.media ?? [];
    const plan = planGeneration({
      kind: input.kind,
      modelId: input.modelId,
      mode: input.mode,
      params: input.params ?? {},
      media: mediaInput.map((item) => ({ role: item.role })),
      prompt: input.prompt ?? '',
      negativePrompt: input.negativePrompt ?? '',
    });

    const warnings = [...plan.warnings];

    // --- mídias obrigatórias -------------------------------------------------
    if (!plan.ready) {
      const slotLabels = plan.mode.media
        .filter((slot) => plan.missingMedia.includes(slot.role))
        .map((slot) => slot.label);
      throw ApiError.badRequest(
        `Adicione a mídia obrigatória: ${slotLabels.join(', ') || plan.missingMedia.join(', ')}.`,
        'MEDIA_REQUIRED',
        { missingMedia: plan.missingMedia, mode: plan.mode.id },
      );
    }

    // --- prompt ---------------------------------------------------------------
    const prompt = (input.prompt ?? '').trim();
    const maxChars = plan.model.prompt.maxChars;
    if (isPromptRequired(plan.mode) && !prompt) {
      const message = plan.model.kind === 'audio' ? 'Digite o texto da narração para gerar o áudio.' : 'Descreva a cena no prompt para gerar.';
      throw ApiError.badRequest(message, 'VALIDATION_ERROR', { field: 'prompt' });
    }
    if (prompt.length > maxChars) {
      throw ApiError.badRequest(`O prompt tem ${prompt.length} caracteres — o máximo deste modelo é ${maxChars}.`, 'VALIDATION_ERROR', {
        field: 'prompt',
        maxChars,
      });
    }

    // --- referências analisadas (imagem/vídeo/link) → texto no prompt ----------
    // As descrições geradas pelo VLM local (ou metadados do link) entram no
    // prompt do take como um bloco extra, respeitando o limite de caracteres.
    let effectivePrompt = prompt;
    const referenceNotes: string[] = [];
    if (input.references && input.references.length > 0) {
      if (input.kind === 'audio') {
        warnings.push('Referências extras foram ignoradas na narração: o texto digitado é a única entrada do TTS.');
      } else {
        const seen = new Set<string>();
        for (const ref of input.references) {
          const description = ref.description.replace(/\s+/g, ' ').trim();
          if (!description || seen.has(description)) continue;
          seen.add(description);
          referenceNotes.push(ref.title ? `${ref.title}: ${description}` : description);
        }
        if (referenceNotes.length > 0) {
          const prefix = effectivePrompt ? '\n\nReference details: ' : 'Reference details: ';
          const room = maxChars - effectivePrompt.length;
          if (room <= prefix.length + 24) {
            warnings.push('As referências analisadas foram ignoradas: o prompt já ocupa o limite de caracteres do modelo.');
          } else {
            let block = prefix + referenceNotes.join(' | ');
            if (block.length > room) {
              block = `${block.slice(0, room - 1).trimEnd()}…`;
              warnings.push('As descrições das referências foram resumidas para caber no limite de caracteres do modelo.');
            }
            effectivePrompt = `${effectivePrompt}${block}`;
          }
        }
      }
    }

    let negativePrompt = (input.negativePrompt ?? '').trim();
    if (negativePrompt && !plan.model.prompt.supportsNegative) {
      warnings.push('Prompt negativo ignorado: este modelo não suporta prompt negativo.');
      negativePrompt = '';
    }
    if (negativePrompt.length > maxChars) {
      throw ApiError.badRequest(`O prompt negativo tem ${negativePrompt.length} caracteres — o máximo é ${maxChars}.`, 'VALIDATION_ERROR', {
        field: 'negativePrompt',
        maxChars,
      });
    }

    // --- mídias (papel, tipo, dono) ---------------------------------------------
    const roleCounts = new Map<string, number>();
    const media: GenerationMediaRef[] = [];
    for (const item of mediaInput) {
      const slot = plan.mode.media.find((candidate) => candidate.role === item.role);
      if (!slot) {
        throw ApiError.badRequest(`Este modelo/modo não aceita a mídia "${item.role}".`, 'UNSUPPORTED_MEDIA', {
          role: item.role,
          allowedRoles: plan.mode.media.map((candidate) => candidate.role),
        });
      }
      const count = (roleCounts.get(item.role) ?? 0) + 1;
      roleCounts.set(item.role, count);
      if (count > (slot.max ?? 1)) {
        throw ApiError.badRequest(`A mídia "${slot.label}" aceita no máximo ${slot.max ?? 1} arquivo(s).`, 'VALIDATION_ERROR', {
          role: item.role,
        });
      }
      const asset = AssetRepository.getOneForUser(userId, item.assetId);
      if (!asset) {
        throw ApiError.notFound('Mídia de referência não encontrada.', 'NOT_FOUND');
      }
      const mediaKind = assetMediaKind(asset.kind, asset.mime);
      if (!mediaKind || mediaKind === 'audio' || !slot.kinds.includes(mediaKind)) {
        throw ApiError.badRequest(
          `A mídia "${slot.label}" precisa ser do tipo ${slot.kinds.join(' ou ')}.`,
          'UNSUPPORTED_MEDIA',
          { role: item.role, expected: slot.kinds, received: mediaKind },
        );
      }
      media.push({ role: item.role, assetId: item.assetId });
    }

    // --- cota ------------------------------------------------------------------
    const activeJobs = JobRepository.countActiveForUser(userId);
    if (activeJobs >= env.QUEUE_MAX_ACTIVE_PER_USER) {
      throw ApiError.tooManyRequests(
        `Você já tem ${activeJobs} gerações ativas. Aguarde uma terminar ou cancele para gerar de novo.`,
        'QUEUE_LIMIT_REACHED',
      );
    }

    // --- params efetivos (normalizados + resolvidos) ----------------------------
    const storedParams: Record<string, unknown> = { ...plan.params };
    if (plan.resolved.width !== undefined) storedParams['width'] = plan.resolved.width;
    if (plan.resolved.height !== undefined) storedParams['height'] = plan.resolved.height;
    if (plan.resolved.fps !== undefined) storedParams['fps'] = plan.resolved.fps;
    if (plan.resolved.frames !== undefined) storedParams['frames'] = plan.resolved.frames;
    if (plan.resolved.durationSec !== undefined) storedParams['durationSec'] = plan.resolved.durationSec;
    if (referenceNotes.length > 0 && input.kind !== 'audio') storedParams['referenceNotes'] = referenceNotes;

    const generationId = uuidv4();
    const jobId = uuidv4();
    const now = nowIso();
    const lockKey = `generation:${generationId}`;

    const record: GenerationRecord = {
      generationId,
      userId,
      kind: input.kind,
      mode: plan.mode.id,
      modelId: plan.model.id,
      modelName: plan.model.name,
      provider: plan.provider,
      prompt: effectivePrompt,
      negativePrompt,
      params: storedParams,
      media,
      status: 'queued',
      progress: 0,
      progressEstimated: true,
      stage: 'queued',
      message: 'Na fila…',
      etaSec: plan.etaSec,
      previewAssetId: null,
      outputAssetIds: [],
      generationTimeMs: null,
      error: null,
      isMock: plan.provider === 'mock',
      projectId: null,
      lockKey,
      idempotencyKey: key,
      warnings,
      createdAt: now,
      updatedAt: now,
      startedAt: null,
      finishedAt: null,
      deletedAt: null,
      version: 1,
    };

    const job: JobRecord = {
      jobId,
      userId,
      projectId: null,
      sceneId: null,
      generationId,
      type: 'generation',
      params: { modelId: plan.model.id, mode: plan.mode.id, generationId },
      status: 'queued',
      progress: 0,
      currentNodeId: null,
      currentStep: 'Na fila',
      logs: [{ at: now, level: 'info', message: 'Take enfileirado.' }],
      result: null,
      error: null,
      attempts: 0,
      maxAttempts: 2,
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

    GenerationRepository.create(record);
    try {
      JobRepository.create(job);
    } catch (error) {
      GenerationRepository.update(generationId, {
        status: 'failed',
        error: { code: 'ENGINE_UNAVAILABLE', message: 'Não foi possível enfileirar a geração.' },
        lockKey: null,
        finishedAt: nowIso(),
      });
      throw error;
    }

    return { generation: toView(record), created: true };
  }

  static list(
    userId: string,
    options: { status?: GenerationStatus | undefined; kind?: GenerationKind | undefined; limit?: number | undefined; cursor?: string | undefined } = {},
  ): GenerationListResult {
    const result = GenerationRepository.listForUser(userId, options);
    return { items: result.items.map(toView), nextCursor: result.nextCursor };
  }

  static getOne(userId: string, generationId: string): GenerationView {
    const record = GenerationRepository.getOneForUser(userId, generationId);
    if (!record) throw ApiError.notFound('Geração não encontrada.');
    return toView(record);
  }

  static cancel(userId: string, generationId: string): GenerationView {
    const record = GenerationRepository.getOneForUser(userId, generationId);
    if (!record) throw ApiError.notFound('Geração não encontrada.');
    if (record.status === 'done' || record.status === 'failed' || record.status === 'cancelled') {
      throw ApiError.conflict('Esta geração já terminou e não pode ser cancelada.', 'JOB_NOT_CANCELLABLE');
    }

    const now = nowIso();
    const job = JobRepository.getActiveByGeneration(userId, generationId);

    if (!job || job.status === 'queued') {
      if (job) {
        JobRepository.update(job.jobId, {
          status: 'cancelled',
          cancelRequested: true,
          lockKey: null,
          finishedAt: now,
          currentStep: 'Cancelado',
        });
        JobRepository.appendLog(job.jobId, { at: now, level: 'warn', message: 'Cancelado antes de iniciar.' });
      }
      const updated = GenerationRepository.update(generationId, {
        status: 'cancelled',
        message: 'Cancelado',
        lockKey: null,
        finishedAt: now,
      });
      return toView(updated as GenerationRecord);
    }

    // running: marca cancelRequested; o worker respeita entre etapas/ticks.
    JobRepository.update(job.jobId, { cancelRequested: true });
    JobRepository.appendLog(job.jobId, { at: now, level: 'warn', message: 'Cancelamento solicitado.' });
    const updated = GenerationRepository.update(generationId, {
      message: 'Cancelando…',
      lockKey: record.lockKey,
    });
    return toView(updated as GenerationRecord);
  }

  static async remove(userId: string, generationId: string): Promise<{ generationId: string; deleted: true }> {
    const record = GenerationRepository.getOneForUser(userId, generationId);
    if (!record) throw ApiError.notFound('Geração não encontrada.');
    if (record.status === 'queued' || record.status === 'running') {
      throw ApiError.conflict('Cancele a geração antes de excluí-la.', 'CONFLICT');
    }
    GenerationRepository.softDelete(userId, generationId);

    // Remove também os assets de saída que não foram salvos em nenhum projeto.
    for (const assetId of record.outputAssetIds) {
      const asset = AssetRepository.getOneForUser(userId, assetId);
      if (!asset) continue;
      if (asset.projectId) continue; // vinculado a projeto: mantém
      AssetRepository.softDelete(userId, assetId);
      const stillUsed = AssetRepository.listForUser(userId, { limit: 100 }).items.some(
        (item) => item.assetId !== assetId && item.filename === asset.filename,
      );
      if (!stillUsed) await removeRelative(asset.filename);
    }
    return { generationId, deleted: true };
  }
}
