import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { v4 as uuidv4 } from 'uuid';
import { getModelById, getModels } from '../../catalog/loader.ts';
import { installSizeBytes, isModelInstalled, isPipelineSupported } from '../../catalog/plan.ts';
import type { ModelSpec, RuntimeSpec } from '../../catalog/schema.ts';
import { env } from '../../config/env.ts';
import { ApiError } from '../../exceptions/ApiError.ts';
import { hubBaseUrls, modelFilePath } from '../../helpers/paths.ts';
import { runtimePool } from '../../providers/engine/runtimePool.ts';
import type { LoadedModelView } from '../../providers/engine/runtimePool.ts';
import JobRepository from '../jobs/jobRepository.ts';
import type { JobRecord } from '../../types/job.ts';
import { removeModelFiles } from './installRunner.ts';

// ============================================================================
// HubService — catálogo de modelos instaláveis + instalar (job de download) +
// remover. O download vai direto do repositório público (ex.: Hugging Face)
// para MODELS_DIR/<modelId>/; depois de instalado, gerar não usa internet.
// ============================================================================

export interface HubModelView {
  modelId: string;
  name: string;
  kind: 'video' | 'image' | 'audio' | 'text' | 'vision' | 'speech';
  description: string;
  licenseTier: ModelSpec['licenseTier'];
  minVramGb: number;
  status: ModelSpec['status'];
  tags: string[];
  recommended: boolean;
  /** Modelo da comunidade sem filtro de conteúdo (badge 18+ no Explorador). */
  unfiltered: boolean;
  specialties: string[];
  recommendation: string;
  speed: ModelSpec['speed'] | null;
  modes: Array<{ id: string; label: string }>;
  pipeline: string | null;
  pipelineSupported: boolean;
  loaded: LoadedModelView | null;
  runtime: RuntimeSpec | null;
  repo: string | null;
  revision: string | null;
  sourceUrl: string | null;
  notes: string | null;
  filesTotal: number;
  sizeBytes: number | null;
  installed: boolean;
  missingFiles: string[];
  localPath: string | null;
  activeJob: JobRecord | null;
  lastJob: JobRecord | null;
}

function nowIso(): string {
  return new Date().toISOString();
}

function installJobsFor(userId: string): JobRecord[] {
  return JobRepository.listForUser(userId, { type: 'model_install', limit: 100 }).items;
}

function buildView(model: ModelSpec, jobs: JobRecord[]): HubModelView {
  const install = model.install ?? null;
  const installed = isModelInstalled(model);
  const missingFiles = install
    ? install.files.filter((file) => !existsSync(modelFilePath(model.id, file.dest ?? file.path))).map((file) => file.dest ?? file.path)
    : [];
  const modelJobs = jobs
    .filter((job) => job.params['modelId'] === model.id)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const activeJob = modelJobs.find((job) => job.status === 'queued' || job.status === 'running') ?? null;

  let sizeBytes = installSizeBytes(model);
  if (sizeBytes === null && installed && install) {
    // Soma o tamanho real dos arquivos já instalados.
    let total = 0;
    for (const file of install.files) {
      try {
        total += statSync(modelFilePath(model.id, file.dest ?? file.path)).size;
      } catch {
        /* arquivo ausente */
      }
    }
    sizeBytes = total;
  }

  const base = hubBaseUrls()[0] ?? '';
  return {
    modelId: model.id,
    name: model.name,
    kind: model.kind,
    description: model.description,
    licenseTier: model.licenseTier,
    minVramGb: model.minVramGb,
    status: model.status,
    tags: model.tags,
    recommended: model.recommended,
    unfiltered: model.unfiltered,
    specialties: model.specialties,
    recommendation: model.recommendation,
    speed: model.speed ?? null,
    modes: model.modes.map((mode) => ({ id: mode.id, label: mode.label })),
    pipeline: model.runtime?.pipeline ?? null,
    pipelineSupported: model.runtime ? isPipelineSupported(model.runtime.pipeline, model.kind) : false,
    loaded: runtimePool.find(model.id),
    runtime: model.runtime ?? null,
    repo: install?.repo ?? null,
    revision: install?.revision ?? null,
    sourceUrl: base && install ? `${base.replace(/\/+$/, '')}/${install.repo}` : null,
    notes: install?.notes ?? null,
    filesTotal: install?.files.length ?? 0,
    sizeBytes,
    installed,
    missingFiles,
    localPath: install ? path.join(env.MODELS_DIR, model.id) : null,
    activeJob,
    lastJob: modelJobs[0] ?? null,
  };
}

export default class HubService {
  static listModels(userId: string): HubModelView[] {
    const jobs = installJobsFor(userId);
    return getModels()
      .filter((model) => Boolean(model.install))
      .map((model) => buildView(model, jobs))
      .sort((a, b) => {
        if (a.installed !== b.installed) return a.installed ? -1 : 1;
        if (a.kind !== b.kind) return a.kind === 'image' ? -1 : 1;
        return a.name.localeCompare(b.name, 'pt-BR');
      });
  }

  static getModel(userId: string, modelId: string): HubModelView {
    const model = getModelById(modelId);
    if (!model) throw ApiError.notFound(`Modelo "${modelId}" não encontrado no catálogo.`, 'MODEL_NOT_FOUND');
    return buildView(model, installJobsFor(userId));
  }

  static install(userId: string, modelId: string): { job: JobRecord; model: HubModelView } {
    const model = getModelById(modelId);
    if (!model) throw ApiError.notFound(`Modelo "${modelId}" não encontrado no catálogo.`, 'MODEL_NOT_FOUND');
    if (!model.install) {
      throw ApiError.badRequest(`O modelo "${model.name}" não declara arquivos para download no catálogo.`, 'VALIDATION_ERROR');
    }
    if (isModelInstalled(model)) {
      throw ApiError.conflict(`O modelo "${model.name}" já está instalado.`, 'CONFLICT');
    }
    const lockKey = `model:${model.id}`;
    if (JobRepository.getActiveByLockKey(lockKey)) {
      throw ApiError.conflict(`Já existe um download em andamento para "${model.name}".`, 'CONFLICT');
    }

    const now = nowIso();
    const job: JobRecord = {
      jobId: uuidv4(),
      userId,
      projectId: null,
      sceneId: null,
      generationId: null,
      type: 'model_install',
      params: { modelId: model.id, repo: model.install.repo },
      status: 'queued',
      progress: 0,
      currentNodeId: null,
      currentStep: 'Na fila',
      logs: [{ at: now, level: 'info', message: `Download de "${model.name}" (${model.install.repo}) enfileirado.` }],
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
    JobRepository.create(job);
    return { job, model: HubService.getModel(userId, model.id) };
  }

  static async remove(_userId: string, modelId: string): Promise<{ modelId: string; removed: boolean; freedBytes: number }> {
    const model = getModelById(modelId);
    if (!model) throw ApiError.notFound(`Modelo "${modelId}" não encontrado no catálogo.`, 'MODEL_NOT_FOUND');
    if (JobRepository.getActiveByLockKey(`model:${modelId}`)) {
      throw ApiError.conflict('Há um download em andamento para este modelo — cancele antes de remover.', 'CONFLICT');
    }
    const removed = await removeModelFiles(modelId);
    return { modelId, removed: removed.removed, freedBytes: removed.freedBytes };
  }
}
