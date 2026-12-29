import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { env } from '../../config/env.ts';
import { contextFilePath, contextRoot } from '../../helpers/paths.ts';
import type { GenerationRecord } from '../../types/generation.ts';
import type { ProjectRecord } from '../../types/project.ts';
import type { PlanResult } from '../../catalog/plan.ts';

// ============================================================================
// Contexto em arquivo (não em memória), como pedido para o runtime local:
//   storage/context/projects/<projectId>.jsonl  — snapshot do Cofre de Contexto
//                                                 (só quando muda) + takes do projeto
//   storage/context/takes/<generationId>.jsonl  — contexto autocontido do take
//                                                 (snapshot do projeto + o take)
// O runtime recebe `contextFile` + `contextTokens` e lê o arquivo em vez de
// manter o histórico em RAM; o orçamento de tokens entra no plano de memória.
// ============================================================================

export type ContextScope = 'projects' | 'takes';

export interface ContextEntry {
  at: string;
  kind: string;
  [key: string]: unknown;
}

export interface TakeContextInfo {
  contextFile: string;
  contextTokens: number;
  entries: number;
  chars: number;
}

export default class ContextStore {
  static filePath(scope: ContextScope, id: string): string {
    return contextFilePath(scope, id);
  }

  /** Acrescenta uma linha JSONL ao arquivo de contexto (cria pastas se preciso). */
  static append(scope: ContextScope, id: string, entry: ContextEntry): string {
    const file = contextFilePath(scope, id);
    mkdirSync(path.dirname(file), { recursive: true });
    appendFileSync(file, `${JSON.stringify(entry)}\n`, 'utf-8');
    return file;
  }

  /** Lê as entradas do arquivo (JSONL); linhas inválidas são ignoradas. */
  static read(scope: ContextScope, id: string): ContextEntry[] {
    const file = contextFilePath(scope, id);
    if (!existsSync(file)) return [];
    const entries: ContextEntry[] = [];
    for (const line of readFileSync(file, 'utf-8').split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed) as ContextEntry;
        if (parsed && typeof parsed === 'object') entries.push(parsed);
      } catch {
        /* linha corrompida — ignora */
      }
    }
    return entries;
  }

  /** Últimas `limit` entradas (para inspeção/histórico sem carregar tudo). */
  static tail(scope: ContextScope, id: string, limit = 20): ContextEntry[] {
    const entries = ContextStore.read(scope, id);
    return limit > 0 ? entries.slice(-limit) : entries;
  }

  static last(scope: ContextScope, id: string): ContextEntry | null {
    return ContextStore.tail(scope, id, 1)[0] ?? null;
  }

  /** Última entrada de um certo `kind` (ex.: último snapshot do projeto). */
  static lastOfKind(scope: ContextScope, id: string, kind: string): ContextEntry | null {
    const entries = ContextStore.read(scope, id);
    for (let index = entries.length - 1; index >= 0; index -= 1) {
      if (entries[index]?.kind === kind) return entries[index] ?? null;
    }
    return null;
  }

  static exists(scope: ContextScope, id: string): boolean {
    return existsSync(contextFilePath(scope, id));
  }

  static stats(scope: ContextScope, id: string): { exists: boolean; bytes: number; entries: number; file: string } {
    const file = contextFilePath(scope, id);
    if (!existsSync(file)) return { exists: false, bytes: 0, entries: 0, file };
    return { exists: true, bytes: statSync(file).size, entries: ContextStore.read(scope, id).length, file };
  }

  static root(): string {
    return contextRoot();
  }
}

function projectSnapshot(project: ProjectRecord, at: string): ContextEntry {
  return {
    at,
    kind: 'project_context',
    projectId: project.projectId,
    name: project.name,
    description: project.description,
    context: project.context,
    format: project.format,
    scenes: project.scenes.map((scene) => ({
      sceneId: scene.sceneId,
      order: scene.order,
      title: scene.title,
      action: scene.action,
      prompt: scene.prompt,
      narration: scene.narration,
    })),
    referenceAssetIds: project.referenceAssetIds,
  };
}

/** JSON canônico (chaves ordenadas recursivamente) — independe da ordem das chaves. */
function canonicalJson(value: unknown): string {
  const normalize = (input: unknown): unknown => {
    if (Array.isArray(input)) return input.map(normalize);
    if (input && typeof input === 'object') {
      const record = input as Record<string, unknown>;
      const sorted: Record<string, unknown> = {};
      for (const key of Object.keys(record).sort()) sorted[key] = normalize(record[key]);
      return sorted;
    }
    return input;
  };
  return JSON.stringify(normalize(value));
}

function sameSnapshot(a: ContextEntry | null, snapshot: ContextEntry): boolean {
  if (!a || a.kind !== 'project_context') return false;
  return canonicalJson({ ...a, at: '' }) === canonicalJson({ ...snapshot, at: '' });
}

/**
 * Prepara o contexto em arquivo de um take e devolve o que o runtime precisa:
 * `contextFile` (JSONL) e `contextTokens` (orçamento para o plano de memória).
 */
export function prepareTakeContext(generation: GenerationRecord, project: ProjectRecord | null, plan: PlanResult): TakeContextInfo {
  const at = new Date().toISOString();
  const snapshot = project ? projectSnapshot(project, at) : null;

  const takeEntry: ContextEntry = {
    at,
    kind: 'take',
    generationId: generation.generationId,
    projectId: generation.projectId,
    generationKind: generation.kind,
    modelId: generation.modelId,
    mode: generation.mode,
    prompt: generation.prompt,
    negativePrompt: generation.negativePrompt,
    params: generation.params,
    resolved: plan.resolved,
    etaSec: plan.etaSec,
  };

  // Arquivo do take (autocontido): snapshot do projeto (se houver) + o take.
  const lines = [snapshot, takeEntry].filter((entry): entry is ContextEntry => entry !== null).map((entry) => JSON.stringify(entry));
  const chars = lines.reduce((sum, line) => sum + line.length, 0);

  const takeFile = contextFilePath('takes', generation.generationId);
  mkdirSync(path.dirname(takeFile), { recursive: true });
  // Reescreve o arquivo do take (idempotente em retry) para não duplicar entradas.
  writeFileSync(takeFile, `${lines.join('\n')}\n`, 'utf-8');

  if (project && snapshot) {
    const projectEntries = ContextStore.read('projects', project.projectId);
    const lastSnapshot = [...projectEntries].reverse().find((entry) => entry.kind === 'project_context') ?? null;
    if (!sameSnapshot(lastSnapshot, snapshot)) {
      ContextStore.append('projects', project.projectId, snapshot);
    }
    // Registra o take no histórico do projeto (contexto em arquivo), sem duplicar
    // quando o job é repetido (retry com o mesmo generationId).
    const alreadyLogged = projectEntries.some(
      (entry) => entry.kind === 'take' && entry['generationId'] === generation.generationId,
    );
    if (!alreadyLogged) {
      ContextStore.append('projects', project.projectId, takeEntry);
    }
  }

  const rawTokens = generation.params['contextTokens'];
  const contextTokens =
    typeof rawTokens === 'number' && Number.isFinite(rawTokens) && rawTokens >= 256 ? Math.round(rawTokens) : env.RUNTIME_CONTEXT_TOKENS;

  return {
    contextFile: takeFile,
    contextTokens,
    entries: lines.length,
    chars,
  };
}

/**
 * Garante que o arquivo de contexto do projeto (`storage/context/projects/<id>.jsonl`)
 * existe com o snapshot atual do Cofre de Contexto (anexa só quando mudou) e devolve
 * o caminho — usado pelo LLM/QA locais, que leem o contexto do arquivo, não da RAM.
 */
export function ensureProjectContextFile(project: ProjectRecord): string {
  const at = new Date().toISOString();
  const snapshot = projectSnapshot(project, at);
  const lastSnapshot = ContextStore.lastOfKind('projects', project.projectId, 'project_context');
  if (!sameSnapshot(lastSnapshot, snapshot)) {
    ContextStore.append('projects', project.projectId, snapshot);
  }
  return ContextStore.filePath('projects', project.projectId);
}
