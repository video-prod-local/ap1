// ============================================================================
// Tipos do projeto (Cofre de Contexto, cenas, gates por hash e workflow).
// ============================================================================

export const PROJECT_STATUSES = ['draft', 'in_progress', 'awaiting_approval', 'completed', 'archived'] as const;
export type ProjectStatus = (typeof PROJECT_STATUSES)[number];

export const ASPECT_RATIOS = ['16:9', '9:16', '1:1', '4:3', '3:4', '21:9'] as const;
export type AspectRatio = (typeof ASPECT_RATIOS)[number];

export const SCENE_STATUSES = [
  'draft',
  'keyframe_ready',
  'motion_ready',
  'redraw_ready',
  'qa_passed',
  'qa_failed',
  'clip_ready',
  'failed',
] as const;
export type SceneStatus = (typeof SCENE_STATUSES)[number];

export const GATE_KEYS = ['storyboard', 'keyframes', 'final'] as const;
export type GateKey = (typeof GATE_KEYS)[number];

export const GATE_STATUSES = ['idle', 'pending', 'approved', 'rejected'] as const;
export type GateStatus = (typeof GATE_STATUSES)[number];

export const WORKFLOW_NODE_TYPES = [
  'input',
  'llm',
  'gate',
  'image',
  'video',
  'redraw',
  'qa',
  'post',
  'compose',
  'output',
  'note',
] as const;
export type WorkflowNodeType = (typeof WORKFLOW_NODE_TYPES)[number];

export interface ContextCharacter {
  characterId: string;
  name: string;
  description: string;
  refAssetIds: string[];
}

export interface ContextProduct {
  productId: string;
  name: string;
  description: string;
  refAssetIds: string[];
}

export interface ProjectContext {
  briefing: string;
  objective: string;
  audience: string;
  tone: string;
  visualStyle: string;
  palette: string[];
  negativePrompt: string;
  restrictions: string[];
  characters: ContextCharacter[];
  products: ContextProduct[];
}

export interface ProjectFormat {
  aspectRatio: AspectRatio;
  targetDurationSec: number;
  fps: number;
}

export interface QaCheck {
  name: string;
  ok: boolean;
  note: string;
}

export interface SceneQa {
  status: 'idle' | 'passed' | 'failed';
  score: number | null;
  checks: QaCheck[];
  notes: string[];
  checkedAt: string | null;
}

export interface SceneError {
  code: string;
  message: string;
}

export interface SceneDoc {
  sceneId: string;
  order: number;
  title: string;
  action: string;
  durationSec: number;
  camera: string;
  onScreenText: string;
  narration: string;
  prompt: string;
  negativePrompt: string;
  seed: number | null;
  refAssetIds: string[];
  status: SceneStatus;
  keyframeAssetId: string | null;
  motionAssetId: string | null;
  redrawAssetId: string | null;
  clipAssetId: string | null;
  qa: SceneQa;
  error: SceneError | null;
  version: number;
}

export interface GateDoc {
  status: GateStatus;
  hash: string | null;
  approvedAt: string | null;
  approvedBy: string | null;
  note: string;
}

export interface WorkflowNode {
  id: string;
  type: WorkflowNodeType;
  label: string;
  position: { x: number; y: number };
  params: Record<string, unknown>;
  gate?: GateKey;
  notes?: string;
}

export interface WorkflowEdge {
  id: string;
  source: string;
  target: string;
}

export interface ProjectWorkflow {
  nodes: WorkflowNode[];
  edges: WorkflowEdge[];
  updatedAt: string | null;
}

export interface ProjectRecord {
  projectId: string;
  userId: string;
  name: string;
  description: string;
  status: ProjectStatus;
  context: ProjectContext;
  format: ProjectFormat;
  scenes: SceneDoc[];
  gates: Record<GateKey, GateDoc>;
  workflow: ProjectWorkflow;
  finalAssetId: string | null;
  /** Hash da lista de clipes usada na última montagem (para saber se o final está desatualizado). */
  finalClipHash: string | null;
  /** Referências do projeto salvas a partir de takes (entram no hash de contexto). */
  referenceAssetIds: string[];
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
  version: number;
}

export function emptyContext(): ProjectContext {
  return {
    briefing: '',
    objective: '',
    audience: '',
    tone: '',
    visualStyle: '',
    palette: [],
    negativePrompt: '',
    restrictions: [],
    characters: [],
    products: [],
  };
}

export function idleGate(): GateDoc {
  return { status: 'idle', hash: null, approvedAt: null, approvedBy: null, note: '' };
}

export function idleQa(): SceneQa {
  return { status: 'idle', score: null, checks: [], notes: [], checkedAt: null };
}
