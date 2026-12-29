import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { v4 as uuidv4 } from 'uuid';
import { z } from 'zod';
import { ApiError } from '../../exceptions/ApiError.ts';
import { assetMediaKind } from '../../enums/asset.ts';
import { absolutePathOf, projectRelativePath, saveBuffer } from '../../providers/storage/local.ts';
import AssetRepository from '../assets/assetRepository.ts';
import AssetService from '../assets/assetService.ts';
import type { AssetView } from '../assets/assetService.ts';
import GenerationRepository from '../generations/generationRepository.ts';
import JobRepository from '../jobs/jobRepository.ts';
import ProjectRepository from './projectRepository.ts';
import {
  computeProjectHashes,
  evaluateGates,
  finalMissing,
  gateValidity,
  GATE_LABELS,
  keyframesMissing,
  publicHashes,
  sortedScenes,
  storyboardMissing,
} from './projectGates.ts';
import type { PublicHashes } from './projectGates.ts';
import { defaultWorkflow, validateWorkflow } from './projectWorkflow.ts';
import type { AssetKind } from '../../enums/asset.ts';
import type { AssetMeta, AssetRecord } from '../../types/asset.ts';
import type { JobRecord } from '../../types/job.ts';
import {
  ASPECT_RATIOS,
  emptyContext,
  GATE_KEYS,
  idleGate,
  idleQa,
} from '../../types/project.ts';
import type {
  ContextCharacter,
  ContextProduct,
  GateKey,
  ProjectContext,
  ProjectFormat,
  ProjectRecord,
  ProjectStatus,
  SceneDoc,
} from '../../types/project.ts';

// ============================================================================
// ProjectService — Cofre de Contexto, cenas, gates por hash (Roteiro →
// Keyframes → Corte final), workflow (validação/salvar/restaurar), execução
// (enfileira jobs workflow/scene) e “Salvar no projeto” a partir de um take.
// ============================================================================

const HEX_COLOR = /^#?[0-9a-fA-F]{6}$/;

const characterSchema = z.object({
  characterId: z.string().min(1).optional(),
  name: z.string().trim().min(1).max(80),
  description: z.string().max(600).optional(),
  refAssetIds: z.array(z.string().min(1)).max(10).optional(),
});

const productSchema = z.object({
  productId: z.string().min(1).optional(),
  name: z.string().trim().min(1).max(80),
  description: z.string().max(600).optional(),
  refAssetIds: z.array(z.string().min(1)).max(10).optional(),
});

const contextSchema = z.object({
  briefing: z.string().max(4000).optional(),
  objective: z.string().max(1000).optional(),
  audience: z.string().max(1000).optional(),
  tone: z.string().max(80).optional(),
  visualStyle: z.string().max(2000).optional(),
  palette: z.array(z.string().regex(HEX_COLOR, 'Cor inválida (use #RRGGBB)')).max(6).optional(),
  negativePrompt: z.string().max(2000).optional(),
  restrictions: z.array(z.string().trim().min(1).max(300)).max(30).optional(),
  characters: z.array(characterSchema).max(20).optional(),
  products: z.array(productSchema).max(20).optional(),
});

const formatSchema = z.object({
  aspectRatio: z.enum(ASPECT_RATIOS).optional(),
  targetDurationSec: z.number().int().min(5).max(180).optional(),
  fps: z.union([z.literal(24), z.literal(30)]).optional(),
});

const createProjectSchema = z.object({
  name: z.string().trim().min(1, 'Informe o nome do projeto.').max(120),
  description: z.string().max(2000).optional(),
  context: contextSchema.optional(),
  format: formatSchema.optional(),
});

const updateProjectSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  description: z.string().max(2000).optional(),
  context: contextSchema.optional(),
  format: formatSchema.optional(),
});

const sceneFieldsSchema = z.object({
  title: z.string().trim().min(1, 'Título é obrigatório.').max(120),
  action: z.string().max(2000),
  durationSec: z.number().int().min(1, 'Duração mínima: 1 s.').max(30, 'Duração máxima: 30 s.'),
  camera: z.string().max(120),
  onScreenText: z.string().max(300),
  narration: z.string().max(2000),
  prompt: z.string().max(2000),
  negativePrompt: z.string().max(2000),
  seed: z.number().int().min(0).max(4_294_967_295).nullable(),
  refAssetIds: z.array(z.string().min(1)).max(5),
});

const createSceneSchema = sceneFieldsSchema.partial().extend({
  title: z.string().trim().min(1, 'Título é obrigatório.').max(120),
});
const updateSceneSchema = sceneFieldsSchema.partial();

const runSchema = z.object({
  force: z.boolean().optional(),
  fromNodeId: z.string().min(1).optional(),
  /** Modo Diretor automático: aprova os gates sozinho ao chegar neles (se o conteúdo estiver completo). */
  autoApprove: z.boolean().optional(),
});

const gateApproveSchema = z.object({ note: z.string().max(500).optional() });
const gateRejectSchema = z.object({ note: z.string().trim().min(1, 'Informe o motivo da rejeição.').max(500) });
const reorderSchema = z.object({ sceneIds: z.array(z.string().min(1)).min(1) });
const rerunSchema = z.object({ stage: z.enum(['keyframe', 'render']) });
const saveToProjectSchema = z.object({
  projectId: z.string().min(1),
  sceneId: z.string().min(1).optional(),
  target: z.enum(['keyframe', 'clip', 'reference']),
  role: z.string().max(40).optional(),
  replace: z.boolean().optional(),
});

export interface ProjectView extends Omit<ProjectRecord, 'userId'> {
  hashes: PublicHashes;
  gateValidity: Record<GateKey, boolean>;
  assets: Record<string, AssetView>;
  activeJob: JobRecord | null;
  stats: {
    scenesTotal: number;
    keyframesReady: number;
    clipsReady: number;
    qaPassed: number;
    qaFailed: number;
    durationSec: number;
    progressPercent: number;
  };
}

function nowIso(): string {
  return new Date().toISOString();
}

function parseOrThrow<T>(schema: z.ZodType<T>, payload: unknown, message: string): T {
  const result = schema.safeParse(payload ?? {});
  if (!result.success) {
    throw ApiError.badRequest(
      message,
      'VALIDATION_ERROR',
      result.error.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message })),
    );
  }
  return result.data;
}

function normalizeCharacters(items: Array<z.infer<typeof characterSchema>>): ContextCharacter[] {
  return items.map((item) => ({
    characterId: item.characterId ?? uuidv4(),
    name: item.name,
    description: item.description ?? '',
    refAssetIds: item.refAssetIds ?? [],
  }));
}

function normalizeProducts(items: Array<z.infer<typeof productSchema>>): ContextProduct[] {
  return items.map((item) => ({
    productId: item.productId ?? uuidv4(),
    name: item.name,
    description: item.description ?? '',
    refAssetIds: item.refAssetIds ?? [],
  }));
}

function mergeContext(current: ProjectContext, patch: z.infer<typeof contextSchema>): ProjectContext {
  return {
    briefing: patch.briefing ?? current.briefing,
    objective: patch.objective ?? current.objective,
    audience: patch.audience ?? current.audience,
    tone: patch.tone ?? current.tone,
    visualStyle: patch.visualStyle ?? current.visualStyle,
    palette: patch.palette ?? current.palette,
    negativePrompt: patch.negativePrompt ?? current.negativePrompt,
    restrictions: patch.restrictions ?? current.restrictions,
    characters: patch.characters ? normalizeCharacters(patch.characters) : current.characters,
    products: patch.products ? normalizeProducts(patch.products) : current.products,
  };
}

function newScene(fields: Partial<SceneDoc> & { title: string }, order: number): SceneDoc {
  return {
    sceneId: uuidv4(),
    order,
    title: fields.title,
    action: fields.action ?? '',
    durationSec: fields.durationSec ?? 5,
    camera: fields.camera ?? '',
    onScreenText: fields.onScreenText ?? '',
    narration: fields.narration ?? '',
    prompt: fields.prompt ?? '',
    negativePrompt: fields.negativePrompt ?? '',
    seed: fields.seed ?? null,
    refAssetIds: fields.refAssetIds ?? [],
    status: 'draft',
    keyframeAssetId: null,
    motionAssetId: null,
    redrawAssetId: null,
    clipAssetId: null,
    qa: idleQa(),
    error: null,
    version: 1,
  };
}

function clearSceneRender(scene: SceneDoc): void {
  scene.motionAssetId = null;
  scene.redrawAssetId = null;
  scene.clipAssetId = null;
  scene.qa = idleQa();
  scene.error = null;
  scene.status = scene.keyframeAssetId ? 'keyframe_ready' : 'draft';
}

function assetExists(assetId: string): boolean {
  const asset = AssetRepository.getOneById(assetId);
  return Boolean(asset && !asset.deletedAt);
}

export default class ProjectService {
  // --- Views ---------------------------------------------------------------

  static toView(project: ProjectRecord): ProjectView {
    const { userId, ...rest } = project;
    const hashes = computeProjectHashes(project);
    const validity = gateValidity(project, hashes);
    const assetIds = new Set<string>();
    for (const scene of project.scenes) {
      for (const id of [scene.keyframeAssetId, scene.motionAssetId, scene.redrawAssetId, scene.clipAssetId]) {
        if (id) assetIds.add(id);
      }
    }
    if (project.finalAssetId) assetIds.add(project.finalAssetId);
    for (const id of project.referenceAssetIds ?? []) assetIds.add(id);
    const assetViews = AssetService.getUserAssetsByIds(userId, [...assetIds]);
    const assets: Record<string, AssetView> = {};
    for (const asset of assetViews) assets[asset.assetId] = asset;

    const scenes = sortedScenes(project.scenes);
    const keyframesReady = scenes.filter((scene) => Boolean(scene.keyframeAssetId)).length;
    const clipsReady = scenes.filter((scene) => Boolean(scene.clipAssetId)).length;
    const qaPassed = scenes.filter((scene) => scene.qa.status === 'passed').length;
    const qaFailed = scenes.filter((scene) => scene.qa.status === 'failed').length;
    const durationSec = scenes.reduce((sum, scene) => sum + scene.durationSec, 0);
    const baseProgress =
      scenes.length === 0
        ? 0
        : Math.round(((keyframesReady + clipsReady + (project.finalAssetId ? 1 : 0)) / (scenes.length * 2 + 1)) * 100);
    const progressPercent = project.status === 'completed' ? 100 : Math.min(99, baseProgress);

    return {
      ...rest,
      scenes: [...project.scenes].sort((a, b) => a.order - b.order),
      hashes: publicHashes(project),
      gateValidity: validity,
      assets,
      activeJob: JobRepository.getActiveByProject(userId, project.projectId),
      stats: { scenesTotal: scenes.length, keyframesReady, clipsReady, qaPassed, qaFailed, durationSec, progressPercent },
    };
  }

  private static mustGet(userId: string, projectId: string): ProjectRecord {
    const project = ProjectRepository.getOneForUser(userId, projectId);
    if (!project) throw ApiError.notFound('Projeto não encontrado.');
    return project;
  }

  private static persist(project: ProjectRecord): ProjectRecord {
    const updated = ProjectRepository.update(project.projectId, {
      name: project.name,
      description: project.description,
      status: project.status,
      context: project.context,
      format: project.format,
      scenes: project.scenes,
      gates: project.gates,
      workflow: project.workflow,
      finalAssetId: project.finalAssetId,
      finalClipHash: project.finalClipHash,
      referenceAssetIds: project.referenceAssetIds,
    });
    return updated ?? project;
  }

  // --- CRUD do projeto -------------------------------------------------------

  static create(userId: string, payload: unknown): ProjectView {
    const input = parseOrThrow(createProjectSchema, payload, 'Dados inválidos para criar o projeto.');
    const now = nowIso();
    const format: ProjectFormat = {
      aspectRatio: input.format?.aspectRatio ?? '16:9',
      targetDurationSec: input.format?.targetDurationSec ?? 30,
      fps: input.format?.fps ?? 24,
    };
    const context = input.context ? mergeContext(emptyContext(), input.context) : emptyContext();
    const record: ProjectRecord = {
      projectId: uuidv4(),
      userId,
      name: input.name,
      description: input.description?.trim() ?? '',
      status: 'draft',
      context,
      format,
      scenes: [],
      gates: { storyboard: idleGate(), keyframes: idleGate(), final: idleGate() },
      workflow: defaultWorkflow(),
      finalAssetId: null,
      finalClipHash: null,
      referenceAssetIds: [],
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
      version: 1,
    };
    return ProjectService.toView(ProjectRepository.create(record));
  }

  static list(userId: string, options: { status?: ProjectStatus | undefined; limit?: number | undefined; cursor?: string | undefined } = {}): {
    items: ProjectView[];
    nextCursor: string | null;
  } {
    const result = ProjectRepository.listForUser(userId, options);
    return { items: result.items.map((project) => ProjectService.toView(project)), nextCursor: result.nextCursor };
  }

  static getOne(userId: string, projectId: string): ProjectView {
    return ProjectService.toView(ProjectService.mustGet(userId, projectId));
  }

  static update(userId: string, projectId: string, payload: unknown): ProjectView {
    const project = ProjectService.mustGet(userId, projectId);
    const patch = parseOrThrow(updateProjectSchema, payload, 'Dados inválidos para atualizar o projeto.');
    let contentChanged = false;

    if (patch.name !== undefined && patch.name !== project.name) {
      project.name = patch.name;
    }
    if (patch.description !== undefined) project.description = patch.description.trim();
    if (patch.context !== undefined) {
      project.context = mergeContext(project.context, patch.context);
      contentChanged = true;
    }
    if (patch.format !== undefined) {
      project.format = {
        aspectRatio: patch.format.aspectRatio ?? project.format.aspectRatio,
        targetDurationSec: patch.format.targetDurationSec ?? project.format.targetDurationSec,
        fps: patch.format.fps ?? project.format.fps,
      };
      contentChanged = true;
    }

    const gatesChanged = evaluateGates(project);
    if (contentChanged) {
      if (project.status === 'draft') project.status = 'in_progress';
      if (project.status === 'completed' || project.status === 'awaiting_approval') project.status = 'in_progress';
    } else if (gatesChanged && project.status === 'awaiting_approval') {
      project.status = 'in_progress';
    }
    return ProjectService.toView(ProjectService.persist(project));
  }

  static remove(userId: string, projectId: string): { projectId: string; deleted: true } {
    const project = ProjectService.mustGet(userId, projectId);
    if (JobRepository.getActiveByProject(userId, project.projectId)) {
      throw ApiError.conflict('Já existe um fluxo rodando neste projeto — cancele o job antes de excluir.', 'PROJECT_LOCKED');
    }
    ProjectRepository.softDelete(userId, projectId);
    return { projectId, deleted: true };
  }

  // --- Cenas -----------------------------------------------------------------

  static addScene(userId: string, projectId: string, payload: unknown): ProjectView {
    const project = ProjectService.mustGet(userId, projectId);
    const input = parseOrThrow(createSceneSchema, payload, 'Dados inválidos para a cena.');
    const scene = newScene(input, project.scenes.length);
    project.scenes = [...project.scenes, scene];
    if (project.status === 'draft') project.status = 'in_progress';
    if (project.status === 'completed') project.status = 'in_progress';
    evaluateGates(project);
    return ProjectService.toView(ProjectService.persist(project));
  }

  static updateScene(userId: string, projectId: string, sceneId: string, payload: unknown): ProjectView {
    const project = ProjectService.mustGet(userId, projectId);
    const scene = project.scenes.find((item) => item.sceneId === sceneId);
    if (!scene) throw ApiError.notFound('Cena não encontrada.', 'SCENE_NOT_FOUND');
    const patch = parseOrThrow(updateSceneSchema, payload, 'Dados inválidos para atualizar a cena.');

    const visualKeys = ['title', 'action', 'durationSec', 'camera', 'prompt', 'negativePrompt', 'seed', 'refAssetIds'] as const;
    let changed = false;
    let visualChanged = false;
    for (const key of visualKeys) {
      const next = (patch as Record<string, unknown>)[key];
      if (next === undefined) continue;
      const current = (scene as unknown as Record<string, unknown>)[key];
      if (JSON.stringify(next) !== JSON.stringify(current)) {
        visualChanged = true;
        changed = true;
      }
    }
    for (const key of ['onScreenText', 'narration'] as const) {
      const next = patch[key];
      if (next !== undefined && next !== scene[key]) changed = true;
    }

    if (patch.title !== undefined) scene.title = patch.title;
    if (patch.action !== undefined) scene.action = patch.action;
    if (patch.durationSec !== undefined) scene.durationSec = patch.durationSec;
    if (patch.camera !== undefined) scene.camera = patch.camera;
    if (patch.onScreenText !== undefined) scene.onScreenText = patch.onScreenText;
    if (patch.narration !== undefined) scene.narration = patch.narration;
    if (patch.prompt !== undefined) scene.prompt = patch.prompt;
    if (patch.negativePrompt !== undefined) scene.negativePrompt = patch.negativePrompt;
    if (patch.seed !== undefined) scene.seed = patch.seed;
    if (patch.refAssetIds !== undefined) scene.refAssetIds = patch.refAssetIds;

    if (visualChanged) {
      // Mudanças visuais tornam keyframe/clipes antigos obsoletos.
      scene.keyframeAssetId = null;
      clearSceneRender(scene);
      project.finalAssetId = null;
      project.finalClipHash = null;
    }
    if (changed) {
      scene.version += 1;
      evaluateGates(project);
      if (project.status === 'draft' || project.status === 'completed' || project.status === 'awaiting_approval') {
        project.status = 'in_progress';
      }
    }
    return ProjectService.toView(ProjectService.persist(project));
  }

  static deleteScene(userId: string, projectId: string, sceneId: string): ProjectView {
    const project = ProjectService.mustGet(userId, projectId);
    const exists = project.scenes.some((item) => item.sceneId === sceneId);
    if (!exists) throw ApiError.notFound('Cena não encontrada.', 'SCENE_NOT_FOUND');
    project.scenes = project.scenes
      .filter((item) => item.sceneId !== sceneId)
      .sort((a, b) => a.order - b.order)
      .map((scene, index) => ({ ...scene, order: index }));
    project.finalAssetId = null;
    project.finalClipHash = null;
    evaluateGates(project);
    if (project.status === 'completed' || project.status === 'awaiting_approval' || project.status === 'draft') {
      project.status = project.scenes.length > 0 ? 'in_progress' : 'draft';
    }
    return ProjectService.toView(ProjectService.persist(project));
  }

  static reorderScenes(userId: string, projectId: string, payload: unknown): ProjectView {
    const project = ProjectService.mustGet(userId, projectId);
    const { sceneIds } = parseOrThrow(reorderSchema, payload, 'Lista de cenas inválida.');
    const currentIds = project.scenes.map((scene) => scene.sceneId);
    if (sceneIds.length !== currentIds.length || new Set(sceneIds).size !== sceneIds.length || !sceneIds.every((id) => currentIds.includes(id))) {
      throw ApiError.badRequest('A nova ordem precisa conter exatamente as cenas existentes.', 'VALIDATION_ERROR');
    }
    const byId = new Map(project.scenes.map((scene) => [scene.sceneId, scene] as const));
    project.scenes = sceneIds.map((id, index) => ({ ...(byId.get(id) as SceneDoc), order: index }));
    evaluateGates(project);
    if (project.status === 'completed' || project.status === 'awaiting_approval') project.status = 'in_progress';
    return ProjectService.toView(ProjectService.persist(project));
  }

  static rerunScene(userId: string, projectId: string, sceneId: string, payload: unknown): { job: JobRecord; project: ProjectView } {
    const project = ProjectService.mustGet(userId, projectId);
    const { stage } = parseOrThrow(rerunSchema, payload, 'Etapa inválida: use "keyframe" ou "render".');
    const scene = project.scenes.find((item) => item.sceneId === sceneId);
    if (!scene) throw ApiError.notFound('Cena não encontrada.', 'SCENE_NOT_FOUND');
    if (JobRepository.getActiveByProject(userId, projectId)) {
      throw ApiError.conflict('Já existe um fluxo rodando neste projeto — aguarde ou cancele antes de refazer a cena.', 'PROJECT_LOCKED');
    }
    const validity = gateValidity(project);
    if (stage === 'keyframe' && !validity.storyboard) {
      throw new ApiError(409, 'GATE_NOT_READY', 'Aprove o roteiro antes de gerar keyframes.', {
        missing: ['Aprovação do roteiro válida.'],
      });
    }
    if (stage === 'render' && !validity.keyframes) {
      throw new ApiError(409, 'GATE_NOT_READY', 'Aprove os keyframes antes de renderizar a cena.', {
        missing: ['Aprovação dos keyframes válida.'],
      });
    }

    if (stage === 'keyframe') {
      scene.keyframeAssetId = null;
      clearSceneRender(scene);
    } else {
      clearSceneRender(scene);
    }
    scene.error = null;
    project.finalAssetId = null;
    project.finalClipHash = null;
    evaluateGates(project);
    const updated = ProjectService.persist(project);

    const now = nowIso();
    const job: JobRecord = {
      jobId: uuidv4(),
      userId,
      projectId,
      sceneId,
      generationId: null,
      type: 'scene',
      params: { stage },
      status: 'queued',
      progress: 0,
      currentNodeId: null,
      currentStep: 'Na fila',
      logs: [{ at: now, level: 'info', message: `Cena ${scene.order + 1} (${scene.title}) — etapa ${stage} enfileirada.` }],
      result: null,
      error: null,
      attempts: 0,
      maxAttempts: 2,
      cancelRequested: false,
      lockKey: `project:${projectId}`,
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
    return { job, project: ProjectService.toView(updated) };
  }

  // --- Execução --------------------------------------------------------------

  static run(userId: string, projectId: string, payload: unknown): { job: JobRecord; project: ProjectView } {
    const project = ProjectService.mustGet(userId, projectId);
    const input = parseOrThrow(runSchema, payload, 'Parâmetros de execução inválidos.');
    if (JobRepository.getActiveByProject(userId, projectId)) {
      throw ApiError.conflict('Já existe um fluxo rodando neste projeto.', 'PROJECT_LOCKED');
    }
    const validated = validateWorkflow(project.workflow);
    const hasLlm = validated.order.some((node) => node.type === 'llm');
    if (project.scenes.length === 0 && !hasLlm) {
      throw ApiError.badRequest('Nenhuma cena no projeto. Adicione cenas manualmente ou use um fluxo com geração de roteiro.', 'NO_SCENES');
    }

    const now = nowIso();
    const job: JobRecord = {
      jobId: uuidv4(),
      userId,
      projectId,
      sceneId: null,
      generationId: null,
      type: 'workflow',
      params: {
        ...(input.force !== undefined ? { force: input.force } : {}),
        ...(input.fromNodeId !== undefined ? { fromNodeId: input.fromNodeId } : {}),
        ...(input.autoApprove !== undefined ? { autoApprove: input.autoApprove } : {}),
      },
      status: 'queued',
      progress: 0,
      currentNodeId: null,
      currentStep: 'Na fila',
      logs: [{ at: now, level: 'info', message: 'Fluxo enfileirado.' }],
      result: null,
      error: null,
      attempts: 0,
      maxAttempts: 2,
      cancelRequested: false,
      lockKey: `project:${projectId}`,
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

    if (project.status !== 'completed') project.status = 'in_progress';
    const updated = ProjectService.persist(project);
    return { job, project: ProjectService.toView(updated) };
  }

  // --- Gates -----------------------------------------------------------------

  static approveGate(userId: string, projectId: string, gateKey: string, payload: unknown): ProjectView {
    if (!(GATE_KEYS as readonly string[]).includes(gateKey)) {
      throw ApiError.badRequest(`Gate inválido: "${gateKey}". Use storyboard, keyframes ou final.`, 'VALIDATION_ERROR');
    }
    const key = gateKey as GateKey;
    const { note } = parseOrThrow(gateApproveSchema, payload, 'Dados inválidos.');
    const project = ProjectService.mustGet(userId, projectId);
    if (JobRepository.getActiveByProject(userId, projectId)) {
      throw ApiError.conflict('Existe um fluxo rodando neste projeto — aguarde terminar (ou cancele) antes de aprovar.', 'PROJECT_LOCKED');
    }

    const hashes = computeProjectHashes(project);
    const validity = gateValidity(project, hashes);
    if (validity[key]) {
      return ProjectService.toView(project); // idempotente: já aprovado para este snapshot
    }

    let missing: string[] = [];
    if (key === 'storyboard') missing = storyboardMissing(project);
    else if (key === 'keyframes') missing = keyframesMissing(project, hashes);
    else missing = finalMissing(project, { assetExists });

    if (missing.length > 0) {
      throw new ApiError(409, 'GATE_NOT_READY', `Ainda não é possível aprovar ${GATE_LABELS[key]}: ${missing[0]}`, {
        gate: key,
        missing,
      });
    }

    project.gates[key] = {
      status: 'approved',
      hash: hashes[key],
      approvedAt: nowIso(),
      approvedBy: userId,
      note: note?.trim() ?? '',
    };
    if (key === 'final' && project.finalAssetId) project.status = 'completed';
    else project.status = 'in_progress';
    return ProjectService.toView(ProjectService.persist(project));
  }

  static rejectGate(userId: string, projectId: string, gateKey: string, payload: unknown): ProjectView {
    if (!(GATE_KEYS as readonly string[]).includes(gateKey)) {
      throw ApiError.badRequest(`Gate inválido: "${gateKey}". Use storyboard, keyframes ou final.`, 'VALIDATION_ERROR');
    }
    const key = gateKey as GateKey;
    const { note } = parseOrThrow(gateRejectSchema, payload, 'Informe o motivo da rejeição.');
    const project = ProjectService.mustGet(userId, projectId);
    const gate = project.gates[key];
    if (gate.status === 'idle') {
      throw new ApiError(409, 'GATE_NOT_READY', `O fluxo ainda não chegou ao gate ${GATE_LABELS[key]}.`, { gate: key });
    }
    if (gate.status === 'approved' && gateValidity(project)[key]) {
      throw ApiError.conflict('Este gate já está aprovado para o snapshot atual — edite o conteúdo para invalidar antes de rejeitar.', 'CONFLICT');
    }
    gate.status = 'rejected';
    gate.hash = null;
    gate.approvedAt = null;
    gate.approvedBy = null;
    gate.note = note;
    if (project.status === 'awaiting_approval' || project.status === 'completed') project.status = 'in_progress';
    return ProjectService.toView(ProjectService.persist(project));
  }

  // --- Workflow (grafo interno) ------------------------------------------------

  static getDefaultWorkflow() {
    return defaultWorkflow();
  }

  static putWorkflow(userId: string, projectId: string, payload: unknown): ProjectView {
    const project = ProjectService.mustGet(userId, projectId);
    if (JobRepository.getActiveByProject(userId, projectId)) {
      throw ApiError.conflict('Existe um fluxo rodando neste projeto — aguarde ou cancele antes de alterar o fluxo.', 'PROJECT_LOCKED');
    }
    const validated = validateWorkflow(payload);
    project.workflow = { nodes: validated.nodes, edges: validated.edges, updatedAt: nowIso() };
    return ProjectService.toView(ProjectService.persist(project));
  }

  static resetWorkflow(userId: string, projectId: string): ProjectView {
    const project = ProjectService.mustGet(userId, projectId);
    if (JobRepository.getActiveByProject(userId, projectId)) {
      throw ApiError.conflict('Existe um fluxo rodando neste projeto — aguarde ou cancele antes de restaurar o fluxo.', 'PROJECT_LOCKED');
    }
    project.workflow = defaultWorkflow();
    return ProjectService.toView(ProjectService.persist(project));
  }

  // --- “Salvar no projeto” a partir de um take --------------------------------

  static async saveTakeToProject(userId: string, generationId: string, payload: unknown): Promise<{ project: ProjectView; asset: AssetView }> {
    const input = parseOrThrow(saveToProjectSchema, payload, 'Dados inválidos para salvar no projeto.');
    const generation = GenerationRepository.getOneForUser(userId, generationId);
    if (!generation) throw ApiError.notFound('Geração não encontrada.');
    if (generation.status !== 'done' || generation.outputAssetIds.length === 0) {
      throw ApiError.conflict('Só é possível salvar no projeto um take concluído.', 'CONFLICT');
    }
    const project = ProjectService.mustGet(userId, input.projectId);
    const sourceAsset = AssetRepository.getOneForUser(userId, generation.outputAssetIds[0] as string);
    if (!sourceAsset) throw ApiError.notFound('Asset de saída do take não encontrado.');

    const mediaKind = assetMediaKind(sourceAsset.kind, sourceAsset.mime);
    let scene: SceneDoc | null = null;
    if (input.sceneId) {
      const found = project.scenes.find((item) => item.sceneId === input.sceneId);
      if (!found) throw ApiError.notFound('Cena não encontrada.', 'SCENE_NOT_FOUND');
      scene = found;
    }

    if (input.target === 'keyframe' || input.target === 'clip') {
      if (!scene) throw ApiError.badRequest('Informe a cena (sceneId) para salvar como keyframe ou clipe.', 'VALIDATION_ERROR');
    }
    if (input.target === 'keyframe') {
      if (mediaKind !== 'image') throw ApiError.badRequest('Keyframe precisa ser um take de imagem.', 'UNSUPPORTED_MEDIA');
      if (scene && scene.keyframeAssetId && !input.replace) {
        throw ApiError.conflict('A cena já tem um keyframe. Marque "substituir" para trocar pelo do take.', 'CONFLICT');
      }
    }
    if (input.target === 'clip') {
      if (mediaKind !== 'video') throw ApiError.badRequest('Clipe precisa ser um take de vídeo.', 'UNSUPPORTED_MEDIA');
      if (scene && scene.clipAssetId && !input.replace) {
        throw ApiError.conflict('A cena já tem um clipe. Marque "substituir" para trocar pelo do take.', 'CONFLICT');
      }
    }

    // Copia o arquivo do take para a pasta de assets do projeto (preserva o take).
    const sourceData = await readFile(absolutePathOf(sourceAsset.filename));
    const assetId = uuidv4();
    const ext = path.extname(sourceAsset.filename).replace('.', '') || (mediaKind === 'video' ? 'mp4' : 'svg');
    const relative = projectRelativePath(project.projectId, assetId, ext);
    const { bytes } = await saveBuffer(relative, sourceData);
    const now = nowIso();
    const meta: AssetMeta = {
      ...sourceAsset.meta,
      mock: sourceAsset.meta.mock === true,
      provider: typeof sourceAsset.meta.provider === 'string' ? sourceAsset.meta.provider : generation.provider,
      prompt: generation.prompt,
      savedFromTake: generation.generationId,
      sourceGenerationId: generation.generationId,
      sourceAssetId: sourceAsset.assetId,
    };
    const kind: AssetKind = input.target;
    const record: AssetRecord = {
      assetId,
      userId,
      projectId: project.projectId,
      sceneId: null,
      generationId: generation.generationId,
      kind,
      filename: relative,
      originalName: null,
      mime: sourceAsset.mime,
      bytes,
      url: `/files/${relative.split(path.sep).join('/')}`,
      meta,
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
      version: 1,
    };
    AssetRepository.create(record);

    if (input.target === 'keyframe' && scene) {
      scene.keyframeAssetId = assetId;
      clearSceneRender(scene);
      scene.status = 'keyframe_ready';
      project.finalAssetId = null;
      project.finalClipHash = null;
    } else if (input.target === 'clip' && scene) {
      scene.clipAssetId = assetId;
      scene.status = 'clip_ready';
      scene.error = null;
      project.finalAssetId = null;
      project.finalClipHash = null;
    } else if (input.target === 'reference') {
      project.referenceAssetIds = [...(project.referenceAssetIds ?? []), assetId];
      if (scene) scene.refAssetIds = [...scene.refAssetIds, assetId];
    }

    evaluateGates(project);
    if (project.status === 'draft' || project.status === 'completed' || project.status === 'awaiting_approval') {
      project.status = 'in_progress';
    }
    const updated = ProjectService.persist(project);
    GenerationRepository.update(generation.generationId, { projectId: project.projectId });
    return { project: ProjectService.toView(updated), asset: AssetService.getOne(userId, assetId) };
  }
}
