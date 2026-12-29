import { z } from 'zod';
import { ApiError } from '../../exceptions/ApiError.ts';
import { GATE_KEYS, WORKFLOW_NODE_TYPES } from '../../types/project.ts';
import type { GateKey, ProjectWorkflow, WorkflowEdge, WorkflowNode, WorkflowNodeType } from '../../types/project.ts';

// ============================================================================
// Workflow do projeto — grafo INTERNO (a UI padrão não mostra nós; o canvas
// só existe no modo avançado da Fase 4). Aqui ficam o template padrão, a
// validação e a ordenação do caminho executado pelo EngineService.
// ============================================================================

const gateKeySchema = z.enum(GATE_KEYS);
const nodeTypeSchema = z.enum(WORKFLOW_NODE_TYPES);

export const workflowNodeSchema = z.object({
  id: z.string().min(1),
  type: nodeTypeSchema,
  label: z.string().min(1).max(120),
  position: z.object({ x: z.number(), y: z.number() }),
  params: z.record(z.string(), z.unknown()).default({}),
  gate: gateKeySchema.optional(),
  notes: z.string().optional(),
});

export const workflowEdgeSchema = z.object({
  id: z.string().min(1),
  source: z.string().min(1),
  target: z.string().min(1),
});

export const projectWorkflowSchema = z.object({
  nodes: z.array(workflowNodeSchema).min(1).max(60),
  edges: z.array(workflowEdgeSchema).max(120),
});

type NodeSeed = [id: string, type: WorkflowNodeType, label: string, params?: Record<string, unknown>, gate?: GateKey];

/** Grafo padrão: Briefing → Roteiro → Gate Roteiro → Keyframes → Gate Keyframes → Movimento → Redesenho → QA → Pós → Montagem → Gate Final → Entrega. */
export function defaultWorkflow(): ProjectWorkflow {
  const seeds: NodeSeed[] = [
    ['input', 'input', 'Briefing / Contexto', {}],
    ['llm', 'llm', 'Roteiro (storyboard)', { sceneCount: 3, model: '', temperature: 0.4 }],
    ['gate-storyboard', 'gate', 'Aprovação: Roteiro', {}, 'storyboard'],
    ['image', 'image', 'Keyframes', { model: 'mock-image', steps: 28, regenerate: false }],
    ['gate-keyframes', 'gate', 'Aprovação: Keyframes', {}, 'keyframes'],
    ['video', 'video', 'Movimento base', { model: 'mock-video', fps: 24, regenerate: false }],
    ['redraw', 'redraw', 'Redesenho', { model: 'sd15-lcm', controlnet: 'depth', ipAdapter: true, denoise: 0.55, strength: 0.8, regenerate: false }],
    ['qa', 'qa', 'QA de aderência', { minScore: 0.75, checks: ['keyframe', 'clipe', 'duração', 'proporção', 'prompt', 'texto na tela'] }],
    ['post', 'post', 'Pós-produção', { upscale: true, tts: false, subtitles: false, fps: 24, format: 'mp4' }],
    ['compose', 'compose', 'Montagem final', { resolution: 'project', fps: 24, format: 'mp4', burnSubtitles: false }],
    ['gate-final', 'gate', 'Aprovação: Corte final', {}, 'final'],
    ['output', 'output', 'Entrega (MP4)', {}],
  ];

  const nodes: WorkflowNode[] = seeds.map(([id, type, label, params, gate], index) => ({
    id,
    type,
    label,
    position: { x: index * 240, y: index % 2 === 0 ? 120 : 200 },
    params: params ?? {},
    ...(gate ? { gate } : {}),
  }));

  const edges: WorkflowEdge[] = nodes.slice(1).map((node, index) => ({
    id: `e-${(nodes[index] as WorkflowNode).id}-${node.id}`,
    source: (nodes[index] as WorkflowNode).id,
    target: node.id,
  }));

  return { nodes, edges, updatedAt: null };
}

export interface ValidatedWorkflow {
  nodes: WorkflowNode[];
  edges: WorkflowEdge[];
  order: WorkflowNode[];
}

/** Valida estrutura + regras de negócio do grafo e devolve o caminho de execução (input → … → output). */
export function validateWorkflow(input: unknown): ValidatedWorkflow {
  const parsed = projectWorkflowSchema.safeParse(input);
  if (!parsed.success) {
    throw ApiError.badRequest(
      'Workflow inválido.',
      'WORKFLOW_INVALID',
      parsed.error.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message })),
    );
  }
  const { nodes, edges } = parsed.data;
  const byId = new Map<string, WorkflowNode>();

  for (const node of nodes) {
    if (byId.has(node.id)) {
      throw ApiError.badRequest(`Workflow inválido: id de nó duplicado "${node.id}".`, 'WORKFLOW_INVALID', { nodeId: node.id });
    }
    if (node.type === 'gate' && !node.gate) {
      throw ApiError.badRequest(`O nó de gate "${node.label}" precisa definir gate (storyboard | keyframes | final).`, 'WORKFLOW_INVALID', { nodeId: node.id });
    }
    if (node.type === 'gate' && node.gate !== undefined && !(GATE_KEYS as readonly string[]).includes(node.gate)) {
      throw ApiError.badRequest(`Gate inválido: "${String(node.gate)}".`, 'WORKFLOW_INVALID', { nodeId: node.id });
    }
    if (node.type !== 'gate' && node.gate) {
      throw ApiError.badRequest(`Somente nós do tipo gate podem ter "gate" (nó "${node.id}").`, 'WORKFLOW_INVALID', { nodeId: node.id });
    }
    byId.set(node.id, node);
  }

  const inputs = nodes.filter((node) => node.type === 'input');
  const outputs = nodes.filter((node) => node.type === 'output');
  if (inputs.length !== 1) {
    throw ApiError.badRequest(`Workflow precisa de exatamente 1 nó de entrada (encontrado(s): ${inputs.length}).`, 'WORKFLOW_INVALID');
  }
  if (outputs.length !== 1) {
    throw ApiError.badRequest(`Workflow precisa de exatamente 1 nó de saída (encontrado(s): ${outputs.length}).`, 'WORKFLOW_INVALID');
  }
  const inputNode = inputs[0] as WorkflowNode;
  const outputNode = outputs[0] as WorkflowNode;

  const outgoing = new Map<string, WorkflowEdge[]>();
  const incoming = new Map<string, WorkflowEdge[]>();
  const edgeIds = new Set<string>();
  for (const edge of edges) {
    if (!byId.has(edge.source) || !byId.has(edge.target)) {
      throw ApiError.badRequest(`Aresta referencia nó inexistente (${edge.source} → ${edge.target}).`, 'WORKFLOW_INVALID');
    }
    if (edge.source === edge.target) {
      throw ApiError.badRequest(`Aresta inválida: nó "${edge.source}" conectado a si mesmo.`, 'WORKFLOW_INVALID');
    }
    if (edgeIds.has(edge.id)) {
      throw ApiError.badRequest(`id de aresta duplicado "${edge.id}".`, 'WORKFLOW_INVALID');
    }
    edgeIds.add(edge.id);
    outgoing.set(edge.source, [...(outgoing.get(edge.source) ?? []), edge]);
    incoming.set(edge.target, [...(incoming.get(edge.target) ?? []), edge]);
  }

  if ((incoming.get(inputNode.id)?.length ?? 0) > 0) {
    throw ApiError.badRequest('O nó de entrada não pode receber conexões.', 'WORKFLOW_INVALID');
  }
  if ((outgoing.get(outputNode.id)?.length ?? 0) > 0) {
    throw ApiError.badRequest('O nó de saída não pode ter conexões de saída.', 'WORKFLOW_INVALID');
  }

  // Ordem de execução: primeiro caminho de saída a partir do input (v1 sem ramificação).
  const order: WorkflowNode[] = [];
  const visited = new Set<string>();
  let current: WorkflowNode | undefined = inputNode;
  while (current) {
    if (visited.has(current.id)) {
      throw ApiError.badRequest(`Workflow tem ciclo envolvendo o nó "${current.id}".`, 'WORKFLOW_CYCLE', { nodeId: current.id });
    }
    visited.add(current.id);
    order.push(current);
    if (current.type === 'output') break;
    const next = outgoing.get(current.id)?.[0];
    if (!next) {
      throw ApiError.badRequest(`O caminho termina em "${current.id}" sem chegar ao nó de saída.`, 'WORKFLOW_INVALID', { nodeId: current.id });
    }
    const nextNode: WorkflowNode | undefined = byId.get(next.target);
    if (!nextNode) {
      throw ApiError.badRequest(`Aresta referencia nó inexistente "${next.target}".`, 'WORKFLOW_INVALID');
    }
    current = nextNode;
  }

  if (order[order.length - 1]?.id !== outputNode.id) {
    throw ApiError.badRequest('O caminho do nó de entrada não chega ao nó de saída.', 'WORKFLOW_INVALID');
  }

  return { nodes, edges, order };
}
