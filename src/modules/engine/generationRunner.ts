import { v4 as uuidv4 } from 'uuid';
import { env } from '../../config/env.ts';
import { planGeneration } from '../../catalog/plan.ts';
import { ApiError } from '../../exceptions/ApiError.ts';
import { absolutePathOf, fileUrl, ingestFile, removeWorkDir, takeRelativePath, workDirForJob } from '../../providers/storage/local.ts';
import { getEngineProvider } from '../../providers/engine/index.ts';
import { RunCancelledError } from '../../providers/engine/types.ts';
import type { EngineMediaInput, EngineRunInput, ProviderCtx } from '../../providers/engine/types.ts';
import AssetRepository from '../assets/assetRepository.ts';
import { prepareTakeContext } from '../context/contextStore.ts';
import GenerationRepository from '../generations/generationRepository.ts';
import JobRepository from '../jobs/jobRepository.ts';
import ProjectRepository from '../projects/projectRepository.ts';
import type { AssetMeta, AssetRecord } from '../../types/asset.ts';
import type { GenerationError, GenerationRecord } from '../../types/generation.ts';
import type { JobRecord } from '../../types/job.ts';

// ============================================================================
// GenerationRunner — executa um job `generation` (take):
//   provider.run → progresso real/simulado → ingere arquivos no storage →
//   cria assets → finaliza geração + job (done | failed | cancelled | retry).
// ============================================================================

const RETRYABLE_CODES = new Set(['PROVIDER_UNAVAILABLE', 'PROVIDER_TIMEOUT', 'WORKER_LOST']);

function nowIso(): string {
  return new Date().toISOString();
}

function clampPercent(value: number): number {
  return Math.max(0, Math.min(99, Math.round(value)));
}

export async function runGenerationJob(job: JobRecord): Promise<void> {
  const generation = job.generationId ? GenerationRepository.getOneById(job.generationId) : null;
  if (!generation) {
    const finishedAt = nowIso();
    JobRepository.update(job.jobId, {
      status: 'failed',
      error: { code: 'NOT_FOUND', message: 'Geração vinculada ao job não encontrada.' },
      finishedAt,
      lockKey: null,
      workerId: null,
      heartbeatAt: null,
    });
    return;
  }

  const gen: GenerationRecord = generation;
  const startedMs = Date.now();
  const startedAt = gen.startedAt ?? nowIso();
  const state = {
    stage: gen.stage ?? ('preparing' as GenerationRecord['stage']),
    message: gen.message,
  };

  GenerationRepository.update(gen.generationId, {
    status: 'running',
    startedAt,
    stage: 'preparing',
    progress: Math.max(gen.progress, 2),
    progressEstimated: true,
    message: 'Preparando…',
    error: null,
  });
  JobRepository.update(job.jobId, { progress: Math.max(job.progress, 2), currentStep: 'Preparando…' });
  JobRepository.appendLog(job.jobId, { at: nowIso(), level: 'info', message: `Job iniciado (tentativa ${job.attempts}).` });

  const heartbeat = setInterval(() => {
    try {
      JobRepository.heartbeat(job.jobId);
    } catch {
      /* não interrompe a geração por falha de heartbeat */
    }
  }, env.WORKER_HEARTBEAT_MS);

  const isCancelRequested = (): boolean => {
    const freshJob = JobRepository.getOneById(job.jobId);
    if (freshJob?.cancelRequested) return true;
    const freshGen = GenerationRepository.getOneById(gen.generationId);
    return freshGen?.status === 'cancelled';
  };

  try {
    // O provider efetivo vem da rota escolhida no plano do take (mock | local).
    const provider = getEngineProvider(gen.provider);
    const plan = planGeneration({
      kind: gen.kind,
      modelId: gen.modelId,
      mode: gen.mode,
      params: gen.params,
      media: gen.media.map((item) => ({ role: item.role })),
    });

    const media: EngineMediaInput[] = [];
    for (const item of gen.media) {
      const asset = AssetRepository.getOneById(item.assetId);
      if (!asset || asset.deletedAt) {
        throw new ApiError(400, 'MEDIA_REQUIRED', 'Uma mídia de referência deste take não está mais disponível.');
      }
      media.push({
        role: item.role,
        assetId: item.assetId,
        filename: asset.filename,
        absolutePath: absolutePathOf(asset.filename),
        mime: asset.mime,
      });
    }

    // Contexto em ARQUIVO (storage/context): snapshot do Cofre de Contexto (se o
    // take pertence a um projeto) + os dados do take; o runtime lê o arquivo em
    // vez de manter o contexto em memória.
    const project = gen.projectId ? ProjectRepository.getOneById(gen.projectId) : null;
    const context = prepareTakeContext(gen, project, plan);
    JobRepository.appendLog(job.jobId, {
      at: nowIso(),
      level: 'info',
      message: `Contexto em arquivo: ${context.contextFile.split(/[\\/]/).slice(-2).join('/')} (${context.entries} entrada(s), ${context.chars} caracteres, orçamento ${context.contextTokens} tokens).`,
    });

    const workDir = await workDirForJob(job.jobId);
    const input: EngineRunInput = {
      jobId: job.jobId,
      generationId: gen.generationId,
      kind: gen.kind,
      mode: gen.mode,
      model: plan.model,
      prompt: gen.prompt,
      negativePrompt: gen.negativePrompt,
      params: gen.params,
      resolved: plan.resolved,
      media,
      workDir,
      contextFile: context.contextFile,
      contextTokens: context.contextTokens,
    };

    const ctx: ProviderCtx = {
      onProgress(update) {
        const percent = clampPercent(update.percent);
        state.stage = update.stage ?? state.stage;
        state.message = update.message ?? state.message;
        GenerationRepository.update(gen.generationId, {
          progress: percent,
          progressEstimated: update.estimated !== false,
          stage: state.stage,
          message: state.message,
        });
        JobRepository.update(job.jobId, { progress: percent, currentStep: state.message });
      },
      shouldCancel: isCancelRequested,
    };

    const output = await provider.run(input, ctx);
    if (isCancelRequested()) throw new RunCancelledError();

    // --- ingere as saídas no storage e cria os assets -------------------------
    const elapsedSec = Math.round((Date.now() - startedMs) / 100) / 10;
    const outputAssetIds: string[] = [];
    for (const file of output.files) {
      const assetId = uuidv4();
      const relativePath = takeRelativePath(gen.generationId, assetId, file.ext);
      const { bytes } = await ingestFile(file.path, relativePath);
      const now = nowIso();
      const seed = typeof gen.params['seed'] === 'number' ? gen.params['seed'] : undefined;
      const steps = typeof gen.params['steps'] === 'number' ? gen.params['steps'] : undefined;
      const meta: AssetMeta = {
        ...output.meta,
        mock: provider.name === 'mock' || output.meta['mock'] === true,
        provider: provider.name,
        modelId: gen.modelId,
        mode: gen.mode,
        prompt: gen.prompt,
        negativePrompt: gen.negativePrompt,
        ...(file.width !== undefined ? { width: file.width } : {}),
        ...(file.height !== undefined ? { height: file.height } : {}),
        ...(file.durationSec !== undefined ? { durationSec: file.durationSec } : {}),
        ...(file.fps !== undefined ? { fps: file.fps } : {}),
        ...(seed !== undefined ? { seed } : {}),
        ...(steps !== undefined ? { steps } : {}),
        ...(gen.etaSec !== null ? { etaSec: gen.etaSec } : {}),
        elapsedSec,
        params: gen.params,
      };
      const record: AssetRecord = {
        assetId,
        userId: gen.userId,
        projectId: gen.projectId,
        sceneId: null,
        generationId: gen.generationId,
        kind: file.kind === 'image' ? 'take_image' : file.kind === 'video' ? 'take_video' : 'take_audio',
        filename: relativePath,
        originalName: null,
        mime: file.mime,
        bytes,
        url: fileUrl(relativePath),
        meta,
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
        version: 1,
      };
      AssetRepository.create(record);
      outputAssetIds.push(assetId);
    }

    const finishedAt = nowIso();
    GenerationRepository.update(gen.generationId, {
      status: 'done',
      progress: 100,
      progressEstimated: false,
      stage: null,
      message: 'Concluído',
      outputAssetIds,
      previewAssetId: null,
      generationTimeMs: Date.now() - startedMs,
      finishedAt,
      lockKey: null,
      error: null,
    });
    JobRepository.update(job.jobId, {
      status: 'done',
      progress: 100,
      currentStep: 'Concluído',
      result: { outputAssetIds },
      finishedAt,
      lockKey: null,
      workerId: null,
      heartbeatAt: null,
      error: null,
    });
    JobRepository.appendLog(job.jobId, {
      at: finishedAt,
      level: 'info',
      message: `Concluído em ${elapsedSec}s — ${outputAssetIds.length} arquivo(s).`,
    });
  } catch (error) {
    const finishedAt = nowIso();
    const cancelled = error instanceof RunCancelledError || isCancelRequested();

    if (cancelled) {
      GenerationRepository.update(gen.generationId, {
        status: 'cancelled',
        message: 'Cancelado',
        stage: null,
        progressEstimated: false,
        lockKey: null,
        finishedAt,
      });
      JobRepository.update(job.jobId, {
        status: 'cancelled',
        currentStep: 'Cancelado',
        finishedAt,
        lockKey: null,
        workerId: null,
        heartbeatAt: null,
      });
      JobRepository.appendLog(job.jobId, { at: finishedAt, level: 'warn', message: 'Geração cancelada.' });
      return;
    }

    const apiError = error instanceof ApiError ? error : null;
    const jobError: GenerationError = {
      code: apiError?.code ?? 'ENGINE_UNAVAILABLE',
      message: apiError?.message ?? 'Falha inesperada ao gerar o take. Veja o diagnóstico no Motor.',
    };
    if (!apiError) console.error('[runner] erro inesperado na geração:', error);

    const freshJob = JobRepository.getOneById(job.jobId);
    if (RETRYABLE_CODES.has(jobError.code) && freshJob && freshJob.attempts < freshJob.maxAttempts) {
      GenerationRepository.update(gen.generationId, {
        status: 'queued',
        progress: 0,
        progressEstimated: true,
        stage: 'queued',
        message: 'Tentando novamente…',
        error: null,
        lockKey: gen.lockKey,
        finishedAt: null,
      });
      JobRepository.update(job.jobId, {
        status: 'queued',
        progress: 0,
        currentStep: 'Tentando novamente…',
        workerId: null,
        heartbeatAt: null,
        lockKey: gen.lockKey,
        error: null,
      });
      JobRepository.appendLog(job.jobId, {
        at: finishedAt,
        level: 'warn',
        message: `Erro transitório (${jobError.code}) — nova tentativa será feita.`,
      });
      return;
    }

    GenerationRepository.update(gen.generationId, {
      status: 'failed',
      error: jobError,
      message: jobError.message,
      stage: null,
      progressEstimated: false,
      lockKey: null,
      finishedAt,
    });
    JobRepository.update(job.jobId, {
      status: 'failed',
      error: jobError,
      currentStep: 'Falhou',
      finishedAt,
      lockKey: null,
      workerId: null,
      heartbeatAt: null,
    });
    JobRepository.appendLog(job.jobId, { at: finishedAt, level: 'error', message: `${jobError.code}: ${jobError.message}` });
  } finally {
    clearInterval(heartbeat);
    await removeWorkDir(job.jobId);
  }
}
