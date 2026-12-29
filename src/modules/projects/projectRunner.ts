import { copyFileSync } from 'node:fs';
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { v4 as uuidv4 } from 'uuid';
import { env } from '../../config/env.ts';
import { ApiError } from '../../exceptions/ApiError.ts';
import { projectDimensions } from '../../helpers/dimensions.ts';
import { absolutePathOf, fileUrl, ingestFile, projectRelativePath, removeWorkDir, saveBuffer, workDirForJob } from '../../providers/storage/local.ts';
import { composeMockFinalVideo, generateMockSceneClip, mockEvaluateQa, mockStoryboardScenes, writeKeyframeSvg } from '../../providers/engine/projectMock.ts';
import { RunCancelledError } from '../../providers/engine/types.ts';
import { runLocalLlm } from '../../providers/llm/localLlm.ts';
import { buildQaMessages, buildScenesFromDrafts, buildStoryboardMessages, parseQaResult, parseStoryboardDrafts } from '../../providers/llm/structured.ts';
import {
  generateRealKeyframe,
  generateRealMotion,
  generateRealNarration,
  muxNarrationIntoVideo,
  pickProjectModel,
} from './projectMedia.ts';
import { ensureProjectContextFile } from '../context/contextStore.ts';
import AssetRepository from '../assets/assetRepository.ts';
import JobRepository from '../jobs/jobRepository.ts';
import ProjectRepository from './projectRepository.ts';
import {
  computeClipListHash,
  computeProjectHashes,
  evaluateGates,
  finalMissing,
  gateValidity,
  GATE_LABELS,
  keyframesMissing,
  sortedScenes,
  storyboardMissing,
} from './projectGates.ts';
import { validateWorkflow } from './projectWorkflow.ts';
import type { AssetKind } from '../../enums/asset.ts';
import type { AssetMeta, AssetRecord } from '../../types/asset.ts';
import type { JobRecord } from '../../types/job.ts';
import type { GateKey, ProjectRecord, SceneDoc, WorkflowNode } from '../../types/project.ts';
import { idleGate, idleQa } from '../../types/project.ts';

// ============================================================================
// projectRunner — executa jobs de PROJETO no worker:
//   • type 'workflow': percorre o grafo padrão (input → llm → gate → image →
//     gate → video → redraw → qa → post → compose → gate → output), é
//     idempotente (pula etapas já satisfeitas) e para em gates pendentes com
//     result.waitingApproval (job `done`).
//   • type 'scene': rerun de uma cena (etapa keyframe ou render).
// Tudo em mock (provedor em providers/engine/projectMock.ts) e marcado
// `meta.mock=true` nos assets.
// ============================================================================

const RETRYABLE_CODES = new Set(['PROVIDER_UNAVAILABLE', 'PROVIDER_TIMEOUT', 'WORKER_LOST']);
const FINAL_SCENE_STEP = 'Concluído';

function nowIso(): string {
  return new Date().toISOString();
}

function cancelled(jobId: string): boolean {
  return Boolean(JobRepository.getOneById(jobId)?.cancelRequested);
}

function jobLog(jobId: string, level: 'info' | 'warn' | 'error', message: string): void {
  JobRepository.appendLog(jobId, { at: nowIso(), level, message });
}

/** Persiste o estado mutável do projeto (cenas/gates/final/status). */
function persist(project: ProjectRecord): void {
  const updated = ProjectRepository.update(project.projectId, {
    status: project.status,
    scenes: project.scenes,
    gates: project.gates,
    finalAssetId: project.finalAssetId,
    finalClipHash: project.finalClipHash,
  });
  if (updated) {
    project.updatedAt = updated.updatedAt;
    project.version = updated.version;
  }
}

function clearSceneRender(scene: SceneDoc): void {
  scene.motionAssetId = null;
  scene.redrawAssetId = null;
  scene.clipAssetId = null;
  scene.qa = idleQa();
  scene.error = null;
  scene.status = scene.keyframeAssetId ? 'keyframe_ready' : 'draft';
}

function clearProjectFinal(project: ProjectRecord): void {
  project.finalAssetId = null;
  project.finalClipHash = null;
}

function isCancelError(error: unknown): boolean {
  return error instanceof RunCancelledError || (error instanceof Error && error.message === 'CANCELLED');
}

function markSceneFailed(project: ProjectRecord, scene: SceneDoc, error: unknown): void {
  const apiError = error instanceof ApiError ? error : null;
  scene.status = 'failed';
  scene.error = {
    code: apiError?.code ?? 'ENGINE_UNAVAILABLE',
    message: apiError?.message ?? 'Falha ao processar a cena.',
  };
  persist(project);
}

function createProjectAsset(
  project: ProjectRecord,
  input: {
    assetId: string;
    kind: AssetKind;
    sceneId: string | null;
    relativePath: string;
    mime: string;
    bytes: number;
    meta: Omit<AssetMeta, 'mock'> & { mock?: boolean };
  },
): AssetRecord {
  const now = nowIso();
  const mergedMeta: AssetMeta = {
    ...input.meta,
    mock: input.meta.mock === false ? false : true,
    provider: typeof input.meta['provider'] === 'string' ? input.meta['provider'] : 'mock',
  };
  const record: AssetRecord = {
    assetId: input.assetId,
    userId: project.userId,
    projectId: project.projectId,
    sceneId: input.sceneId,
    generationId: null,
    kind: input.kind,
    filename: input.relativePath,
    originalName: null,
    mime: input.mime,
    bytes: input.bytes,
    url: fileUrl(input.relativePath),
    meta: mergedMeta,
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
    version: 1,
  };
  return AssetRepository.create(record);
}

function finishJobDone(job: JobRecord, result: Record<string, unknown>, step: string): void {
  const finishedAt = nowIso();
  JobRepository.update(job.jobId, {
    status: 'done',
    progress: 100,
    currentStep: step,
    result,
    finishedAt,
    lockKey: null,
    workerId: null,
    heartbeatAt: null,
    error: null,
  });
  JobRepository.appendLog(job.jobId, { at: finishedAt, level: 'info', message: step });
}

function handleJobError(job: JobRecord, project: ProjectRecord, error: unknown): void {
  const finishedAt = nowIso();
  if (isCancelError(error) || cancelled(job.jobId)) {
    JobRepository.update(job.jobId, {
      status: 'cancelled',
      currentStep: 'Cancelado',
      finishedAt,
      lockKey: null,
      workerId: null,
      heartbeatAt: null,
    });
    JobRepository.appendLog(job.jobId, { at: finishedAt, level: 'warn', message: 'Fluxo cancelado.' });
    if (project.status !== 'awaiting_approval' && project.status !== 'completed') project.status = 'in_progress';
    persist(project);
    return;
  }

  const apiError = error instanceof ApiError ? error : null;
  const jobError = {
    code: apiError?.code ?? 'ENGINE_UNAVAILABLE',
    message: apiError?.message ?? 'Falha inesperada ao executar o fluxo do projeto.',
  };
  if (!apiError) console.error('[projectRunner] erro inesperado:', error);

  const freshJob = JobRepository.getOneById(job.jobId);
  if (RETRYABLE_CODES.has(jobError.code) && freshJob && freshJob.attempts < freshJob.maxAttempts) {
    JobRepository.update(job.jobId, {
      status: 'queued',
      progress: 0,
      currentStep: 'Tentando novamente…',
      workerId: null,
      heartbeatAt: null,
      error: null,
    });
    JobRepository.appendLog(job.jobId, {
      at: finishedAt,
      level: 'warn',
      message: `Erro transitório (${jobError.code}) — nova tentativa será feita.`,
    });
    return;
  }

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
  if (project.status === 'completed') project.status = 'in_progress';
  else if (project.status !== 'awaiting_approval') project.status = 'in_progress';
  persist(project);
}

// --- LLM local (roteiro e QA) — contexto lido do arquivo do projeto ---------

type ProgressFn = (update: { percent: number; message?: string }) => void;

function isInvalidLlmOutput(error: unknown): boolean {
  return error instanceof ApiError && error.code === 'LLM_INVALID_OUTPUT';
}

const STRICT_RETRY_SUFFIX = '\n\nIMPORTANTE: sua resposta anterior não foi aceita. Responda SOMENTE com JSON válido, sem markdown e sem nenhum texto fora do JSON.';

async function generateStoryboardWithLocalLlm(
  project: ProjectRecord,
  sceneCount: number,
  job: JobRecord,
  onProgress: ProgressFn,
): Promise<SceneDoc[]> {
  const { system, prompt } = buildStoryboardMessages(project, sceneCount);
  const contextFile = ensureProjectContextFile(project);
  let lastError: unknown = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const result = await runLocalLlm({
      task: 'storyboard',
      system,
      prompt: attempt === 0 ? prompt : `${prompt}${STRICT_RETRY_SUFFIX}`,
      maxNewTokens: 760,
      temperature: attempt === 0 ? 0.25 : 0.1,
      seed: 42 + attempt,
      contextFile,
      onProgress,
      shouldCancel: () => cancelled(job.jobId),
    });
    jobLog(
      job.jobId,
      'info',
      `LLM local (${String(result.meta['model'] ?? env.LLM_MODEL)}): roteiro com ${String(result.meta['generatedTokens'] ?? '?')} tokens em ${String(result.meta['elapsedSec'] ?? '?')} s${attempt > 0 ? ' (2ª tentativa)' : ''} — contexto em arquivo (${String(result.meta['contextFileEntries'] ?? 0)} entrada(s)).`,
    );
    try {
      const drafts = parseStoryboardDrafts(result.text, project, sceneCount);
      return buildScenesFromDrafts(project, drafts);
    } catch (error) {
      lastError = error;
      if (!isInvalidLlmOutput(error) || attempt === 1) throw error;
      jobLog(job.jobId, 'warn', 'Roteiro do LLM local veio inválido — tentando de novo com instrução mais estrita.');
    }
  }
  throw lastError instanceof Error ? lastError : new Error('Falha ao gerar roteiro com o LLM local.');
}

async function evaluateQaWithLocalLlm(
  project: ProjectRecord,
  scene: SceneDoc,
  minScore: number,
  job: JobRecord,
  onProgress: ProgressFn,
): Promise<SceneDoc['qa']> {
  // Critérios objetivos (estruturais) + parecer do LLM (coerência/contexto).
  const objective = mockEvaluateQa(project, scene, minScore);
  const { system, prompt } = buildQaMessages(project as unknown as Record<string, unknown>, scene, minScore);
  const contextFile = ensureProjectContextFile(project);
  let lastError: unknown = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const result = await runLocalLlm({
      task: 'qa',
      system,
      prompt: attempt === 0 ? prompt : `${prompt}${STRICT_RETRY_SUFFIX}`,
      maxNewTokens: 260,
      temperature: attempt === 0 ? 0.1 : 0.05,
      seed: 42 + attempt,
      contextFile,
      onProgress,
      shouldCancel: () => cancelled(job.jobId),
    });
    jobLog(
      job.jobId,
      'info',
      `QA pelo LLM local (${scene.title}): ${String(result.meta['generatedTokens'] ?? '?')} tokens em ${String(result.meta['elapsedSec'] ?? '?')} s${attempt > 0 ? ' (2ª tentativa)' : ''} — contexto em arquivo (${String(result.meta['contextFileEntries'] ?? 0)} entrada(s)).`,
    );
    try {
      return parseQaResult(result.text, minScore, objective);
    } catch (error) {
      lastError = error;
      if (!isInvalidLlmOutput(error) || attempt === 1) throw error;
      jobLog(job.jobId, 'warn', 'QA do LLM local veio inválido — tentando de novo com instrução mais estrita.');
    }
  }
  throw lastError instanceof Error ? lastError : new Error('Falha ao avaliar QA com o LLM local.');
}

// ============================================================================
// Entry point chamado pelo worker para jobs type 'workflow' | 'scene'
// ============================================================================

export async function runProjectJob(job: JobRecord): Promise<void> {
  const project = job.projectId ? ProjectRepository.getOneById(job.projectId) : null;
  if (!project || project.deletedAt) {
    const finishedAt = nowIso();
    JobRepository.update(job.jobId, {
      status: 'failed',
      error: { code: 'NOT_FOUND', message: 'Projeto vinculado ao job não encontrado.' },
      finishedAt,
      lockKey: null,
      workerId: null,
      heartbeatAt: null,
    });
    return;
  }

  const heartbeat = setInterval(() => {
    try {
      JobRepository.heartbeat(job.jobId);
    } catch {
      /* não interrompe o fluxo por falha de heartbeat */
    }
  }, env.WORKER_HEARTBEAT_MS);

  try {
    if (job.type === 'scene') await runSceneRerun(job, project);
    else await runWorkflow(job, project);
  } catch (error) {
    handleJobError(job, project, error);
  } finally {
    clearInterval(heartbeat);
    await removeWorkDir(job.jobId);
  }
}

// ============================================================================
// Workflow (projeto)
// ============================================================================

async function runWorkflow(job: JobRecord, project: ProjectRecord): Promise<void> {
  const params = job.params as { force?: boolean; fromNodeId?: string };
  const force = params.force === true;
  const validated = validateWorkflow(project.workflow);
  let order: WorkflowNode[] = validated.order;
  if (typeof params.fromNodeId === 'string') {
    const index = order.findIndex((node) => node.id === params.fromNodeId);
    if (index > 0) order = order.slice(index);
  }

  const total = order.length;
  const workDir = await workDirForJob(job.jobId);
  let nodeIndex = 0;
  let currentLabel = 'Iniciando…';

  const progress = (fraction: number, step: string) => {
    currentLabel = step;
    const percent = Math.max(1, Math.min(99, Math.round(((nodeIndex + Math.max(0, Math.min(1, fraction))) / total) * 99)));
    JobRepository.update(job.jobId, { progress: percent, currentStep: step });
  };

  project.status = 'in_progress';
  persist(project);
  jobLog(job.jobId, 'info', `Fluxo iniciado (${total} nó(s) — ${currentLabel}).`);

  for (nodeIndex = 0; nodeIndex < order.length; nodeIndex++) {
    const node = order[nodeIndex] as WorkflowNode;
    if (cancelled(job.jobId)) throw new RunCancelledError();
    const nodeParams = node.params ?? {};

    switch (node.type) {
      case 'input': {
        progress(0.5, 'Carregando contexto…');
        const hash = computeProjectHashes(project).context;
        jobLog(job.jobId, 'info', `Contexto carregado — H_context ${hash.slice(0, 12)}.`);
        break;
      }

      case 'note':
        break;

      case 'llm': {
        progress(0.1, 'Gerando roteiro com IA…');
        const hasScenes = project.scenes.length > 0;
        if (!hasScenes || force) {
          const sceneCount = typeof nodeParams['sceneCount'] === 'number' ? nodeParams['sceneCount'] : 0;
          const scenes =
            env.LLM_MODE === 'local'
              ? await generateStoryboardWithLocalLlm(project, sceneCount, job, (update) =>
                  progress(0.1 + (update.percent / 100) * 0.8, update.message ?? 'Gerando roteiro com o LLM local…'),
                )
              : mockStoryboardScenes(project, sceneCount);
          project.scenes = scenes;
          clearProjectFinal(project);
          project.gates.storyboard = { ...idleGate(), status: 'pending' };
          project.gates.keyframes = idleGate();
          project.gates.final = idleGate();
          persist(project);
          jobLog(job.jobId, 'info', `Roteiro gerado: ${scenes.length} cena(s).`);
          progress(0.9, 'Roteiro gerado');
        } else {
          if (project.gates.storyboard.status === 'idle') {
            project.gates.storyboard.status = 'pending';
            persist(project);
          }
          jobLog(job.jobId, 'info', 'Roteiro existente mantido (use force=true para regerar).');
        }
        break;
      }

      case 'gate': {
        const key = node.gate as GateKey;
        const hashes = computeProjectHashes(project);
        const validity = gateValidity(project, hashes);
        if (validity[key]) {
          jobLog(job.jobId, 'info', `Gate ${GATE_LABELS[key]} aprovado (${hashes[key].slice(0, 12)}).`);
          break;
        }
        const gate = project.gates[key];
        if (gate.status === 'idle' || (gate.status === 'approved' && !validity[key])) {
          gate.status = 'pending';
          gate.hash = null;
          gate.approvedAt = null;
          gate.approvedBy = null;
        }
        // Modo Diretor automático: aprova o gate sozinho quando o snapshot está pronto
        // (briefing → roteiro → keyframes → render/QA → montagem → corte final → completed).
        if (job.params['autoApprove'] === true) {
          const missing =
            key === 'storyboard'
              ? storyboardMissing(project)
              : key === 'keyframes'
                ? keyframesMissing(project, hashes)
                : finalMissing(project, {
                    assetExists: (assetId: string) => {
                      const asset = AssetRepository.getOneById(assetId);
                      return Boolean(asset && !asset.deletedAt);
                    },
                  });
          if (missing.length === 0) {
            project.gates[key] = {
              status: 'approved',
              hash: hashes[key],
              approvedAt: nowIso(),
              approvedBy: 'director',
              note: 'Aprovado automaticamente (Modo Diretor).',
            };
            if (key === 'final' && project.finalAssetId) project.status = 'completed';
            persist(project);
            jobLog(job.jobId, 'info', `Gate ${GATE_LABELS[key]} aprovado automaticamente (Modo Diretor).`);
            break;
          }
          jobLog(job.jobId, 'warn', `Modo Diretor: gate ${GATE_LABELS[key]} incompleto (${missing[0]}) — pausado para revisão manual.`);
        }
        project.status = 'awaiting_approval';
        persist(project);
        finishJobDone(
          job,
          { waitingApproval: key, processedScenes: project.scenes.length },
          `Aguardando aprovação: ${GATE_LABELS[key]}`,
        );
        jobLog(job.jobId, 'info', `Fluxo pausado no gate ${GATE_LABELS[key]} — aguardando aprovação.`);
        return;
      }

      case 'image': {
        progress(0.05, 'Gerando keyframes…');
        const regenerate = force || nodeParams['regenerate'] === true;
        const scenes = sortedScenes(project.scenes);
        if (scenes.length === 0) {
          throw new ApiError(400, 'NO_SCENES', 'Não há cenas para gerar keyframes — adicione cenas ou gere o roteiro.');
        }
        const realImageModel = pickProjectModel('image', typeof nodeParams['model'] === 'string' ? nodeParams['model'] : null);
        if (realImageModel) jobLog(job.jobId, 'info', `Keyframes reais com ${realImageModel.name} (ENGINE_MODE=local).`);
        for (let i = 0; i < scenes.length; i++) {
          if (cancelled(job.jobId)) throw new RunCancelledError();
          const scene = scenes[i] as SceneDoc;
          if (scene.keyframeAssetId && !regenerate) continue;
          progress(0.05 + (i / scenes.length) * 0.85, `Gerando keyframe ${i + 1}/${scenes.length}: ${scene.title}`);
          try {
            if (realImageModel) {
              const base = 0.05 + (i / scenes.length) * 0.85;
              const span = 0.85 / Math.max(1, scenes.length);
              const real = await generateRealKeyframe({
                jobId: job.jobId,
                workDir,
                project,
                scene,
                model: realImageModel,
                nodeParams,
                onProgress: (update) => progress(base + (update.percent / 100) * span, update.message ?? `Gerando keyframe ${i + 1}/${scenes.length}: ${scene.title}`),
                shouldCancel: () => cancelled(job.jobId),
              });
              const assetId = uuidv4();
              const relative = projectRelativePath(project.projectId, assetId, real.ext);
              const { bytes } = await ingestFile(real.absolutePath, relative);
              const realSeed = typeof real.meta['seed'] === 'number' ? (real.meta['seed'] as number) : scene.seed;
              createProjectAsset(project, {
                assetId,
                kind: 'keyframe',
                sceneId: scene.sceneId,
                relativePath: relative,
                mime: real.mime,
                bytes,
                meta: {
                  mock: false,
                  provider: 'local',
                  modelId: real.modelId,
                  mode: 'keyframe',
                  prompt: scene.prompt,
                  negativePrompt: scene.negativePrompt,
                  ...(real.width !== undefined ? { width: real.width } : {}),
                  ...(real.height !== undefined ? { height: real.height } : {}),
                  ...(realSeed !== null && realSeed !== undefined ? { seed: realSeed } : {}),
                  params: { steps: real.params['steps'] ?? null, real: true },
                },
              });
              scene.keyframeAssetId = assetId;
              clearSceneRender(scene);
              scene.status = 'keyframe_ready';
              clearProjectFinal(project);
              persist(project);
              continue;
            }
            const svgPath = path.join(workDir, `keyframe-${scene.sceneId}.svg`);
            const size = await writeKeyframeSvg(project, scene, scene.order, scenes.length, svgPath);
            const assetId = uuidv4();
            const relative = projectRelativePath(project.projectId, assetId, 'svg');
            const { bytes } = await ingestFile(svgPath, relative);
            createProjectAsset(project, {
              assetId,
              kind: 'keyframe',
              sceneId: scene.sceneId,
              relativePath: relative,
              mime: 'image/svg+xml',
              bytes,
              meta: {
                modelId: typeof nodeParams['model'] === 'string' ? nodeParams['model'] : undefined,
                mode: 'keyframe',
                prompt: scene.prompt,
                negativePrompt: scene.negativePrompt,
                width: size.width,
                height: size.height,
                ...(scene.seed !== null ? { seed: scene.seed } : {}),
                params: { steps: nodeParams['steps'] ?? null },
              },
            });
            scene.keyframeAssetId = assetId;
            clearSceneRender(scene);
            scene.status = 'keyframe_ready';
            clearProjectFinal(project);
            persist(project);
          } catch (error) {
            if (isCancelError(error)) throw new RunCancelledError();
            markSceneFailed(project, scene, error);
            throw error;
          }
        }
        evaluateGates(project);
        // Só vira "pending" se o gate ainda não foi aprovado para o snapshot atual
        // (evaluateGates já invalidou caso algum keyframe tenha mudado).
        if (project.gates.keyframes.status === 'idle') {
          project.gates.keyframes.status = 'pending';
        }
        persist(project);
        progress(1, 'Keyframes geradas');
        break;
      }

      case 'video': {
        progress(0.05, 'Gerando movimento base…');
        const regenerate = force || nodeParams['regenerate'] === true;
        const scenes = sortedScenes(project.scenes);
        if (scenes.length === 0) throw new ApiError(400, 'NO_SCENES', 'Não há cenas para gerar movimento.');
        const realVideoModel = pickProjectModel('video', typeof nodeParams['model'] === 'string' ? nodeParams['model'] : null);
        if (realVideoModel) jobLog(job.jobId, 'info', `Movimento real com ${realVideoModel.name} (ENGINE_MODE=local).`);
        for (let i = 0; i < scenes.length; i++) {
          if (cancelled(job.jobId)) throw new RunCancelledError();
          const scene = scenes[i] as SceneDoc;
          if (scene.motionAssetId && !regenerate) continue;
          if (!scene.keyframeAssetId) {
            throw new ApiError(409, 'GATE_NOT_READY', `Cena ${scene.order + 1}: gere o keyframe antes do movimento.`);
          }
          progress(0.05 + (i / scenes.length) * 0.85, `Gerando movimento ${i + 1}/${scenes.length}: ${scene.title}`);
          try {
            if (realVideoModel) {
              const base = 0.05 + (i / scenes.length) * 0.85;
              const span = 0.85 / Math.max(1, scenes.length);
              const real = await generateRealMotion({
                jobId: job.jobId,
                workDir,
                project,
                scene,
                model: realVideoModel,
                nodeParams,
                onProgress: (update) => progress(base + (update.percent / 100) * span, update.message ?? `Gerando movimento ${i + 1}/${scenes.length}: ${scene.title}`),
                shouldCancel: () => cancelled(job.jobId),
              });
              const assetId = uuidv4();
              const relative = projectRelativePath(project.projectId, assetId, real.ext);
              const { bytes } = await ingestFile(real.absolutePath, relative);
              const realSeed = typeof real.meta['seed'] === 'number' ? (real.meta['seed'] as number) : scene.seed;
              createProjectAsset(project, {
                assetId,
                kind: 'motion',
                sceneId: scene.sceneId,
                relativePath: relative,
                mime: real.mime,
                bytes,
                meta: {
                  mock: false,
                  provider: 'local',
                  modelId: real.modelId,
                  mode: 'motion',
                  prompt: scene.prompt,
                  ...(real.width !== undefined ? { width: real.width } : {}),
                  ...(real.height !== undefined ? { height: real.height } : {}),
                  ...(real.durationSec !== undefined ? { durationSec: real.durationSec } : {}),
                  ...(real.fps !== undefined ? { fps: real.fps } : {}),
                  ...(realSeed !== null && realSeed !== undefined ? { seed: realSeed } : {}),
                  params: { sceneId: scene.sceneId, steps: real.params['steps'] ?? null, real: true },
                },
              });
              scene.motionAssetId = assetId;
              scene.redrawAssetId = null;
              scene.clipAssetId = null;
              scene.qa = idleQa();
              scene.error = null;
              scene.status = 'motion_ready';
              clearProjectFinal(project);
              persist(project);
              continue;
            }
            const outPath = path.join(workDir, `motion-${scene.sceneId}.mp4`);
            const result = await generateMockSceneClip({
              outputPath: outPath,
              project,
              scene,
              index: scene.order,
              total: scenes.length,
              shouldCancel: () => cancelled(job.jobId),
            });
            const assetId = uuidv4();
            const relative = projectRelativePath(project.projectId, assetId, 'mp4');
            const { bytes } = await ingestFile(outPath, relative);
            createProjectAsset(project, {
              assetId,
              kind: 'motion',
              sceneId: scene.sceneId,
              relativePath: relative,
              mime: 'video/mp4',
              bytes,
              meta: {
                modelId: typeof nodeParams['model'] === 'string' ? nodeParams['model'] : undefined,
                mode: 'motion',
                prompt: scene.prompt,
                width: result.width,
                height: result.height,
                durationSec: result.durationSec,
                fps: result.fps,
                ...(scene.seed !== null ? { seed: scene.seed } : {}),
                params: { sceneId: scene.sceneId },
              },
            });
            scene.motionAssetId = assetId;
            scene.redrawAssetId = null;
            scene.clipAssetId = null;
            scene.qa = idleQa();
            scene.error = null;
            scene.status = 'motion_ready';
            clearProjectFinal(project);
            persist(project);
          } catch (error) {
            if (isCancelError(error)) throw new RunCancelledError();
            markSceneFailed(project, scene, error);
            throw error;
          }
        }
        evaluateGates(project);
        persist(project);
        progress(1, 'Movimento base gerado');
        break;
      }

      case 'redraw': {
        progress(0.05, 'Redesenhando cenas…');
        const regenerate = force || nodeParams['regenerate'] === true;
        const scenes = sortedScenes(project.scenes);
        for (let i = 0; i < scenes.length; i++) {
          if (cancelled(job.jobId)) throw new RunCancelledError();
          const scene = scenes[i] as SceneDoc;
          if (scene.redrawAssetId && !regenerate) continue;
          if (!scene.motionAssetId) {
            throw new ApiError(409, 'GATE_NOT_READY', `Cena ${scene.order + 1}: movimento base ausente — rode a etapa de movimento.`);
          }
          try {
            const source = AssetRepository.getOneById(scene.motionAssetId);
            if (!source || source.deletedAt) throw new ApiError(404, 'NOT_FOUND', `Clipe de movimento da cena ${scene.order + 1} não encontrado.`);
            const data = await readFile(absolutePathOf(source.filename));
            const assetId = uuidv4();
            const relative = projectRelativePath(project.projectId, assetId, 'mp4');
            const { bytes } = await saveBuffer(relative, data);
            createProjectAsset(project, {
              assetId,
              kind: 'redraw',
              sceneId: scene.sceneId,
              relativePath: relative,
              mime: 'video/mp4',
              bytes,
              meta: {
                ...source.meta,
                mock: source.meta.mock === true,
                provider: typeof source.meta.provider === 'string' ? source.meta.provider : 'mock',
                mode: 'redraw',
                modelId: typeof nodeParams['model'] === 'string' && source.meta.mock !== false ? nodeParams['model'] : source.meta.modelId,
                params: { ...(source.meta.params ?? {}), denoise: nodeParams['denoise'] ?? null, fromAssetId: scene.motionAssetId },
              },
            });
            scene.redrawAssetId = assetId;
            scene.clipAssetId = null;
            scene.qa = idleQa();
            scene.error = null;
            scene.status = 'redraw_ready';
            clearProjectFinal(project);
            persist(project);
          } catch (error) {
            markSceneFailed(project, scene, error);
            throw error;
          }
        }
        evaluateGates(project);
        persist(project);
        progress(1, 'Cenas redesenhadas');
        break;
      }

      case 'qa': {
        progress(0.05, 'Avaliando aderência (QA)…');
        const minScore = typeof nodeParams['minScore'] === 'number' ? nodeParams['minScore'] : 0.75;
        const scenes = sortedScenes(project.scenes);
        const failed: string[] = [];
        for (let sceneIndex = 0; sceneIndex < scenes.length; sceneIndex += 1) {
          const scene = scenes[sceneIndex] as SceneDoc;
          if (cancelled(job.jobId)) throw new RunCancelledError();
          if (scene.qa.status === 'passed') continue;
          if (env.QA_MODE === 'local') {
            scene.qa = await evaluateQaWithLocalLlm(project, scene, minScore, job, (update) =>
              progress(
                0.05 + ((sceneIndex + update.percent / 100) / Math.max(1, scenes.length)) * 0.9,
                update.message ?? `Avaliando QA (LLM local): ${scene.title}…`,
              ),
            );
          } else {
            scene.qa = mockEvaluateQa(project, scene, minScore);
          }
          scene.status = scene.qa.status === 'passed' ? 'qa_passed' : 'qa_failed';
          if (scene.qa.status === 'failed') failed.push(scene.sceneId);
        }
        evaluateGates(project);
        persist(project);
        if (failed.length > 0) {
          project.status = 'in_progress';
          persist(project);
          finishJobDone(job, { needsReview: failed, processedScenes: scenes.length }, `QA reprovada em ${failed.length} cena(s) — revise`);
          jobLog(job.jobId, 'warn', `QA reprovada em ${failed.length} cena(s): revise as cenas e use "Renderizar cena".`);
          return;
        }
        progress(1, 'QA aprovada');
        break;
      }

      case 'post': {
        progress(0.05, 'Pós-produzindo cenas…');
        const scenes = sortedScenes(project.scenes);
        for (let i = 0; i < scenes.length; i++) {
          if (cancelled(job.jobId)) throw new RunCancelledError();
          const scene = scenes[i] as SceneDoc;
          if (scene.clipAssetId && !force) continue;
          if (!scene.redrawAssetId) {
            throw new ApiError(409, 'GATE_NOT_READY', `Cena ${scene.order + 1}: clipe redesenhado ausente — rode as etapas anteriores.`);
          }
          try {
            const source = AssetRepository.getOneById(scene.redrawAssetId);
            if (!source || source.deletedAt) throw new ApiError(404, 'NOT_FOUND', `Clipe da cena ${scene.order + 1} não encontrado.`);
            const data = await readFile(absolutePathOf(source.filename));
            const assetId = uuidv4();
            const relative = projectRelativePath(project.projectId, assetId, 'mp4');
            const { bytes } = await saveBuffer(relative, data);
            createProjectAsset(project, {
              assetId,
              kind: 'clip',
              sceneId: scene.sceneId,
              relativePath: relative,
              mime: 'video/mp4',
              bytes,
              meta: {
                ...source.meta,
                mock: source.meta.mock === true,
                provider: typeof source.meta.provider === 'string' ? source.meta.provider : 'mock',
                mode: 'post',
                prompt: scene.prompt,
                onScreenText: scene.onScreenText,
                params: { ...(source.meta.params ?? {}), fromAssetId: scene.redrawAssetId, upscale: nodeParams['upscale'] === true },
              },
            });
            scene.clipAssetId = assetId;
            scene.error = null;
            scene.status = 'clip_ready';
            clearProjectFinal(project);
            persist(project);
          } catch (error) {
            markSceneFailed(project, scene, error);
            throw error;
          }
        }
        evaluateGates(project);
        persist(project);
        progress(1, 'Pós-produção concluída');
        break;
      }

      case 'compose': {
        progress(0.05, 'Montando o vídeo final…');
        const scenes = sortedScenes(project.scenes);
        if (scenes.length === 0) throw new ApiError(400, 'NO_SCENES', 'Não há cenas para montar o vídeo final.');
        const missingClip = scenes.find((scene) => !scene.clipAssetId);
        if (missingClip) {
          throw new ApiError(409, 'GATE_NOT_READY', `Cena ${missingClip.order + 1}: clipe ausente — todas as cenas precisam de clipe para a montagem.`);
        }
        const clipHash = computeClipListHash(project);
        if (project.finalAssetId && project.finalClipHash === clipHash && !force) {
          jobLog(job.jobId, 'info', 'Vídeo final já está atualizado — montagem reaproveitada.');
          break;
        }
        const clipPaths = scenes.map((scene) => {
          const asset = AssetRepository.getOneById(scene.clipAssetId as string);
          if (!asset || asset.deletedAt) throw new ApiError(404, 'NOT_FOUND', `Clipe da cena ${scene.order + 1} não encontrado no storage.`);
          return absolutePathOf(asset.filename);
        });
        const dims = projectDimensions(project.format.aspectRatio);
        const fps = project.format.fps === 30 ? 30 : 24;
        const outPath = path.join(workDir, 'final.mp4');
        try {
          await composeMockFinalVideo({
            outputPath: outPath,
            clipPaths,
            tmpDir: workDir,
            fps,
            width: dims.width,
            height: dims.height,
            shouldCancel: () => cancelled(job.jobId),
          });
        } catch (error) {
          if (isCancelError(error)) throw new RunCancelledError();
          throw error;
        }

        // Narração TTS local (Piper/Kokoro) por cena + mux AAC no vídeo final.
        let narrated = false;
        let narrationModelId: string | null = null;
        const ttsModel =
          nodeParams['tts'] === false ? null : pickProjectModel('audio', typeof nodeParams['ttsModel'] === 'string' ? nodeParams['ttsModel'] : null);
        if (ttsModel) {
          narrationModelId = ttsModel.id;
          const narrationScenes = scenes.filter((item) => item.narration.trim() !== '');
          const narrationPaths: string[] = [];
          for (let i = 0; i < narrationScenes.length; i++) {
            if (cancelled(job.jobId)) throw new RunCancelledError();
            const scene = narrationScenes[i] as SceneDoc;
            progress(0.3 + (i / Math.max(1, narrationScenes.length)) * 0.5, `Gerando narração ${i + 1}/${narrationScenes.length}: ${scene.title}…`);
            try {
              const narration = await generateRealNarration({
                jobId: job.jobId,
                workDir,
                project,
                scene,
                model: ttsModel,
                text: scene.narration,
                onProgress: (update) =>
                  progress(
                    0.3 + ((i + update.percent / 100) / Math.max(1, narrationScenes.length)) * 0.5,
                    update.message ?? `Gerando narração ${i + 1}/${narrationScenes.length}: ${scene.title}…`,
                  ),
                shouldCancel: () => cancelled(job.jobId),
              });
              narrationPaths.push(narration.absolutePath);
            } catch (error) {
              if (isCancelError(error)) throw new RunCancelledError();
              jobLog(
                job.jobId,
                'warn',
                `Narração da cena ${scene.order + 1} não foi gerada (${error instanceof Error ? error.message : 'erro'}) — o vídeo final segue sem ela.`,
              );
            }
          }
          if (narrationPaths.length > 0) {
            progress(0.85, 'Mixando a narração no vídeo final…');
            try {
              const narratedPath = path.join(workDir, 'final-narrated.mp4');
              narrated = await muxNarrationIntoVideo({
                videoPath: outPath,
                narrationPaths,
                tmpDir: workDir,
                outputPath: narratedPath,
                shouldCancel: () => cancelled(job.jobId),
              });
              if (narrated) {
                copyFileSync(narratedPath, outPath);
                jobLog(job.jobId, 'info', `Narração TTS adicionada ao vídeo final (${narrationPaths.length} cena(s), modelo ${ttsModel.id}).`);
              } else {
                jobLog(job.jobId, 'warn', 'Não foi possível mixar a narração no vídeo final — o vídeo segue sem áudio.');
              }
            } catch (error) {
              if (isCancelError(error)) throw new RunCancelledError();
              narrated = false;
              jobLog(job.jobId, 'warn', `Falha ao mixar a narração (${error instanceof Error ? error.message : 'erro'}) — vídeo final sem áudio.`);
            }
          }
        }
        const anyRealClip = scenes.some((item) => {
          const clipAsset = item.clipAssetId ? AssetRepository.getOneById(item.clipAssetId) : null;
          return clipAsset?.meta.mock === false;
        });

        const assetId = uuidv4();
        const relative = projectRelativePath(project.projectId, assetId, 'mp4');
        const { bytes } = await ingestFile(outPath, relative);
        const totalDuration = scenes.reduce((sum, scene) => sum + scene.durationSec, 0);
        createProjectAsset(project, {
          assetId,
          kind: 'final',
          sceneId: null,
          relativePath: relative,
          mime: 'video/mp4',
          bytes,
          meta: {
            mock: !anyRealClip,
            provider: anyRealClip ? 'ffmpeg' : 'mock',
            mode: 'compose',
            prompt: project.name,
            width: dims.width,
            height: dims.height,
            durationSec: totalDuration,
            fps,
            params: {
              scenes: scenes.length,
              clipHash: clipHash.slice(0, 12),
              narration: narrated,
              narrationModel: narrated ? narrationModelId : null,
              real: anyRealClip,
            },
          },
        });
        project.finalAssetId = assetId;
        project.finalClipHash = clipHash;
        evaluateGates(project);
        const finalGate = project.gates.final;
        if (finalGate.status === 'idle' || finalGate.status === 'approved') {
          finalGate.status = 'pending';
          finalGate.hash = null;
          finalGate.approvedAt = null;
          finalGate.approvedBy = null;
        }
        project.status = 'in_progress';
        persist(project);
        progress(1, 'Vídeo final montado');
        break;
      }

      case 'output': {
        const hashes = computeProjectHashes(project);
        const validity = gateValidity(project, hashes);
        if (validity.final && project.finalAssetId) {
          project.status = 'completed';
          persist(project);
          jobLog(job.jobId, 'info', 'Projeto concluído — corte final aprovado.');
        } else {
          jobLog(job.jobId, 'info', 'Fluxo terminou sem gate final aprovado.');
        }
        break;
      }

      default:
        throw new ApiError(400, 'WORKFLOW_INVALID', `Tipo de nó desconhecido: ${String((node as { type?: unknown }).type)}`);
    }
  }

  const outputAssetIds = project.finalAssetId ? [project.finalAssetId] : [];
  finishJobDone(
    job,
    { completed: project.status === 'completed', outputAssetIds, processedScenes: project.scenes.length },
    project.status === 'completed' ? FINAL_SCENE_STEP : 'Fluxo concluído',
  );
}

// ============================================================================
// Rerun por cena: stage 'keyframe' | 'render'
// ============================================================================

async function runSceneRerun(job: JobRecord, project: ProjectRecord): Promise<void> {
  const stage = String(job.params['stage'] ?? '');
  const scene = project.scenes.find((item) => item.sceneId === job.sceneId);
  if (!scene) throw new ApiError(404, 'SCENE_NOT_FOUND', 'Cena não encontrada.');

  const hashes = computeProjectHashes(project);
  const validity = gateValidity(project, hashes);
  if (stage === 'keyframe' && !validity.storyboard) {
    throw new ApiError(409, 'GATE_NOT_READY', 'Aprove o roteiro antes de gerar keyframes.');
  }
  if (stage === 'render' && !validity.keyframes) {
    throw new ApiError(409, 'GATE_NOT_READY', 'Aprove os keyframes antes de renderizar a cena.');
  }
  if (stage !== 'keyframe' && stage !== 'render') {
    throw new ApiError(400, 'VALIDATION_ERROR', 'Etapa inválida: use "keyframe" ou "render".');
  }

  const workDir = await workDirForJob(job.jobId);
  const scenes = sortedScenes(project.scenes);
  const totalScenes = scenes.length;
  const step = (percent: number, message: string) => JobRepository.update(job.jobId, { progress: percent, currentStep: message });

  project.status = 'in_progress';
  persist(project);
  jobLog(job.jobId, 'info', `Rerun da cena ${scene.order + 1} (${scene.title}) — etapa ${stage}.`);

  try {
    if (stage === 'keyframe') {
      if (cancelled(job.jobId)) throw new RunCancelledError();
      step(15, `Gerando keyframe: ${scene.title}…`);
      const realImageModel = pickProjectModel('image');
      const assetId = uuidv4();
      if (realImageModel) {
        jobLog(job.jobId, 'info', `Keyframe real com ${realImageModel.name} (rerun).`);
        const real = await generateRealKeyframe({
          jobId: job.jobId,
          workDir,
          project,
          scene,
          model: realImageModel,
          nodeParams: {},
          onProgress: (update) => step(15 + (update.percent / 100) * 70, update.message ?? `Gerando keyframe: ${scene.title}…`),
          shouldCancel: () => cancelled(job.jobId),
        });
        const relative = projectRelativePath(project.projectId, assetId, real.ext);
        const { bytes } = await ingestFile(real.absolutePath, relative);
        const realSeed = typeof real.meta['seed'] === 'number' ? (real.meta['seed'] as number) : scene.seed;
        createProjectAsset(project, {
          assetId,
          kind: 'keyframe',
          sceneId: scene.sceneId,
          relativePath: relative,
          mime: real.mime,
          bytes,
          meta: {
            mock: false,
            provider: 'local',
            modelId: real.modelId,
            mode: 'keyframe',
            prompt: scene.prompt,
            negativePrompt: scene.negativePrompt,
            ...(real.width !== undefined ? { width: real.width } : {}),
            ...(real.height !== undefined ? { height: real.height } : {}),
            ...(realSeed !== null && realSeed !== undefined ? { seed: realSeed } : {}),
            params: { steps: real.params['steps'] ?? null, real: true },
          },
        });
      } else {
        const svgPath = path.join(workDir, `keyframe-${scene.sceneId}.svg`);
        const size = await writeKeyframeSvg(project, scene, scene.order, totalScenes, svgPath);
        const relative = projectRelativePath(project.projectId, assetId, 'svg');
        const { bytes } = await ingestFile(svgPath, relative);
        createProjectAsset(project, {
          assetId,
          kind: 'keyframe',
          sceneId: scene.sceneId,
          relativePath: relative,
          mime: 'image/svg+xml',
          bytes,
          meta: {
            mode: 'keyframe',
            modelId: 'mock-image',
            prompt: scene.prompt,
            negativePrompt: scene.negativePrompt,
            width: size.width,
            height: size.height,
            ...(scene.seed !== null ? { seed: scene.seed } : {}),
          },
        });
      }
      scene.keyframeAssetId = assetId;
      clearSceneRender(scene);
      scene.status = 'keyframe_ready';
      clearProjectFinal(project);
      evaluateGates(project);
      persist(project);
      finishJobDone(job, { sceneId: scene.sceneId, stage, keyframeAssetId: assetId }, realImageModel ? 'Keyframe real gerada' : 'Keyframe regenerada');
      return;
    }

    // stage === 'render': motion → redraw → qa → post
    step(10, `Gerando movimento: ${scene.title}…`);
    clearSceneRender(scene);
    clearProjectFinal(project);
    persist(project);
    if (cancelled(job.jobId)) throw new RunCancelledError();
    const realVideoModel = pickProjectModel('video');
    const motionId = uuidv4();
    const motionRel = projectRelativePath(project.projectId, motionId, 'mp4');
    let motionWidth = 0;
    let motionHeight = 0;
    let motionDurationSec = 0;
    let motionFps = 24;
    let motionReal = false;
    let motionProvider = 'mock';
    let motionModelId = 'mock-video';
    if (realVideoModel) {
      jobLog(job.jobId, 'info', `Movimento real com ${realVideoModel.name} (rerun).`);
      const real = await generateRealMotion({
        jobId: job.jobId,
        workDir,
        project,
        scene,
        model: realVideoModel,
        nodeParams: {},
        onProgress: (update) => step(10 + (update.percent / 100) * 30, update.message ?? `Gerando movimento: ${scene.title}…`),
        shouldCancel: () => cancelled(job.jobId),
      });
      const { bytes } = await ingestFile(real.absolutePath, motionRel);
      motionReal = true;
      motionProvider = 'local';
      motionModelId = real.modelId;
      motionWidth = real.width ?? 0;
      motionHeight = real.height ?? 0;
      motionDurationSec = real.durationSec ?? 0;
      motionFps = real.fps ?? 8;
      const realSeed = typeof real.meta['seed'] === 'number' ? (real.meta['seed'] as number) : scene.seed;
      createProjectAsset(project, {
        assetId: motionId,
        kind: 'motion',
        sceneId: scene.sceneId,
        relativePath: motionRel,
        mime: real.mime,
        bytes,
        meta: {
          mock: false,
          provider: 'local',
          modelId: real.modelId,
          mode: 'motion',
          prompt: scene.prompt,
          ...(real.width !== undefined ? { width: real.width } : {}),
          ...(real.height !== undefined ? { height: real.height } : {}),
          ...(real.durationSec !== undefined ? { durationSec: real.durationSec } : {}),
          ...(real.fps !== undefined ? { fps: real.fps } : {}),
          ...(realSeed !== null && realSeed !== undefined ? { seed: realSeed } : {}),
          params: { sceneId: scene.sceneId, steps: real.params['steps'] ?? null, real: true },
        },
      });
    } else {
      const motionPath = path.join(workDir, `motion-${scene.sceneId}.mp4`);
      const motion = await generateMockSceneClip({
        outputPath: motionPath,
        project,
        scene,
        index: scene.order,
        total: totalScenes,
        shouldCancel: () => cancelled(job.jobId),
      });
      const motionBytes = (await ingestFile(motionPath, motionRel)).bytes;
      motionWidth = motion.width;
      motionHeight = motion.height;
      motionDurationSec = motion.durationSec;
      motionFps = motion.fps;
      createProjectAsset(project, {
        assetId: motionId,
        kind: 'motion',
        sceneId: scene.sceneId,
        relativePath: motionRel,
        mime: 'video/mp4',
        bytes: motionBytes,
        meta: {
          mode: 'motion',
          modelId: 'mock-video',
          prompt: scene.prompt,
          width: motion.width,
          height: motion.height,
          durationSec: motion.durationSec,
          fps: motion.fps,
          ...(scene.seed !== null ? { seed: scene.seed } : {}),
        },
      });
    }
    scene.motionAssetId = motionId;
    scene.status = 'motion_ready';
    persist(project);

    step(45, `Redesenhando: ${scene.title}…`);
    if (cancelled(job.jobId)) throw new RunCancelledError();
    const motionData = await readFile(absolutePathOf(motionRel));
    const redrawId = uuidv4();
    const redrawRel = projectRelativePath(project.projectId, redrawId, 'mp4');
    const redrawBytes = (await saveBuffer(redrawRel, motionData)).bytes;
    createProjectAsset(project, {
      assetId: redrawId,
      kind: 'redraw',
      sceneId: scene.sceneId,
      relativePath: redrawRel,
      mime: 'video/mp4',
      bytes: redrawBytes,
      meta: {
        mock: !motionReal,
        provider: motionProvider,
        mode: 'redraw',
        modelId: motionReal ? motionModelId : 'sd15-lcm',
        prompt: scene.prompt,
        width: motionWidth,
        height: motionHeight,
        durationSec: motionDurationSec,
        fps: motionFps,
        ...(scene.seed !== null ? { seed: scene.seed } : {}),
      },
    });
    scene.redrawAssetId = redrawId;
    scene.status = 'redraw_ready';
    persist(project);

    step(70, `Avaliando QA: ${scene.title}…`);
    scene.qa =
      env.QA_MODE === 'local'
        ? await evaluateQaWithLocalLlm(project, scene, 0.75, job, (update) =>
            step(70 + (update.percent / 100) * 10, update.message ?? `Avaliando QA (LLM local): ${scene.title}…`),
          )
        : mockEvaluateQa(project, scene, 0.75);
    if (scene.qa.status === 'failed') {
      scene.status = 'qa_failed';
      evaluateGates(project);
      persist(project);
      finishJobDone(job, { sceneId: scene.sceneId, stage, needsReview: [scene.sceneId] }, 'QA reprovada — revise a cena');
      jobLog(job.jobId, 'warn', `QA reprovada na cena ${scene.order + 1}: ${scene.qa.notes.join(' ')}`);
      return;
    }
    scene.status = 'qa_passed';
    persist(project);

    step(85, `Pós-produzindo: ${scene.title}…`);
    if (cancelled(job.jobId)) throw new RunCancelledError();
    const redrawData = await readFile(absolutePathOf(redrawRel));
    const clipId = uuidv4();
    const clipRel = projectRelativePath(project.projectId, clipId, 'mp4');
    const clipBytes = (await saveBuffer(clipRel, redrawData)).bytes;
    createProjectAsset(project, {
      assetId: clipId,
      kind: 'clip',
      sceneId: scene.sceneId,
      relativePath: clipRel,
      mime: 'video/mp4',
      bytes: clipBytes,
      meta: {
        mock: !motionReal,
        provider: motionProvider,
        mode: 'post',
        modelId: motionReal ? motionModelId : undefined,
        prompt: scene.prompt,
        onScreenText: scene.onScreenText,
        width: motionWidth,
        height: motionHeight,
        durationSec: motionDurationSec,
        fps: motionFps,
        ...(scene.seed !== null ? { seed: scene.seed } : {}),
      },
    });
    scene.clipAssetId = clipId;
    scene.status = 'clip_ready';
    scene.error = null;
    evaluateGates(project);
    persist(project);
    jobLog(job.jobId, 'info', 'Cena renderizada — rode "Executar fluxo" para recompor o vídeo final.');
    finishJobDone(job, { sceneId: scene.sceneId, stage, clipAssetId: clipId }, 'Cena renderizada');
  } catch (error) {

    if (!isCancelError(error)) markSceneFailed(project, scene, error);
    throw error;
  }
}
