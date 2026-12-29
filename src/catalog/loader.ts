import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import { catalogRoot } from '../helpers/paths.ts';
import { modelSpecSchema } from './schema.ts';
import type { ModelSpec } from './schema.ts';

// ============================================================================
// Loader do catálogo — lê catalog/models/*.yaml, valida e mantém cache com
// hot-reload por mtime (verificação no máximo 1x por segundo). Arquivo
// inválido vira AVISO em `issues`; nunca derruba o servidor.
// ============================================================================

export interface CatalogIssue {
  file: string;
  message: string;
}

interface LoadedCatalog {
  models: Map<string, ModelSpec>;
  issues: CatalogIssue[];
  files: Map<string, number>;
}

const RELOAD_CHECK_MS = 1000;

let loaded: LoadedCatalog | null = null;
let lastCheck = 0;

function modelsDir(): string {
  return path.join(catalogRoot(), 'models');
}

function listYamlFiles(): string[] {
  const dir = modelsDir();
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((entry) => /\.ya?ml$/i.test(entry))
    .sort()
    .map((entry) => path.join(dir, entry));
}

function loadFromDisk(): LoadedCatalog {
  const models = new Map<string, ModelSpec>();
  const issues: CatalogIssue[] = [];
  const files = new Map<string, number>();
  const dir = modelsDir();

  if (!existsSync(dir)) {
    issues.push({ file: dir, message: `Pasta de modelos não encontrada: ${dir}` });
    return { models, issues, files };
  }

  for (const file of listYamlFiles()) {
    const name = path.basename(file);
    try {
      files.set(file, statSync(file).mtimeMs);
      const raw = readFileSync(file, 'utf-8');
      const parsed: unknown = YAML.parse(raw);
      const result = modelSpecSchema.safeParse(parsed);
      if (!result.success) {
        const detail = result.error.issues
          .map((issue) => `${issue.path.join('.') || '(raiz)'}: ${issue.message}`)
          .join('; ');
        issues.push({ file: name, message: detail });
        continue;
      }
      const spec = result.data;
      if (models.has(spec.id)) {
        issues.push({ file: name, message: `id duplicado: "${spec.id}" (ignorado)` });
        continue;
      }
      models.set(spec.id, spec);
    } catch (error) {
      issues.push({ file: name, message: `YAML inválido: ${(error as Error).message}` });
    }
  }

  return { models, issues, files };
}

function filesChanged(current: LoadedCatalog): boolean {
  const files = listYamlFiles();
  if (files.length !== current.files.size) return true;
  for (const file of files) {
    const known = current.files.get(file);
    if (known === undefined) return true;
    try {
      if (statSync(file).mtimeMs !== known) return true;
    } catch {
      return true;
    }
  }
  return false;
}

/** Recarrega o catálogo do disco. */
export function reloadCatalog(): void {
  loaded = loadFromDisk();
  lastCheck = Date.now();
}

/** Garante catálogo carregado e aplica hot-reload se algum YAML mudou. */
export function refreshCatalog(force = false): void {
  if (force || !loaded) {
    reloadCatalog();
    return;
  }
  const now = Date.now();
  if (now - lastCheck < RELOAD_CHECK_MS) return;
  lastCheck = now;
  if (filesChanged(loaded)) reloadCatalog();
}

export function getModels(): ModelSpec[] {
  refreshCatalog();
  return [...(loaded as LoadedCatalog).models.values()];
}

export function getModelById(id: string): ModelSpec | null {
  refreshCatalog();
  return (loaded as LoadedCatalog).models.get(id) ?? null;
}

export function getCatalogIssues(): CatalogIssue[] {
  refreshCatalog();
  return (loaded as LoadedCatalog).issues;
}

/** Usado em testes para forçar recarga imediata. */
export function forceReloadCatalog(): void {
  reloadCatalog();
}
