import path from 'node:path';
import { env } from '../config/env.ts';

const API_ROOT = process.cwd();

export function storageRoot(): string {
  return path.resolve(API_ROOT, env.STORAGE_DIR);
}

export function catalogRoot(): string {
  return path.resolve(API_ROOT, env.CATALOG_DIR);
}

/** Pasta raiz dos pesos baixados pelo Hub de Modelos (models/<modelId>/...). */
export function modelsRoot(): string {
  return path.resolve(API_ROOT, env.MODELS_DIR);
}

/** Caminho confinado de um arquivo de modelo (bloqueia traversal). */
export function modelFilePath(modelId: string, relativeFile: string): string {
  const root = path.join(modelsRoot(), modelId);
  const full = path.resolve(root, relativeFile);
  const normalizedRoot = root.endsWith(path.sep) ? root : root + path.sep;
  if (full !== root && !full.startsWith(normalizedRoot)) {
    throw new Error('Caminho de arquivo de modelo inválido');
  }
  return full;
}

export function runtimeScriptAbsolute(): string {
  return path.resolve(API_ROOT, env.RUNTIME_SCRIPT);
}

export function runtimeAudioScriptAbsolute(): string {
  return path.resolve(API_ROOT, env.RUNTIME_AUDIO_SCRIPT);
}

export function runtimeLlmScriptAbsolute(): string {
  return path.resolve(API_ROOT, env.RUNTIME_LLM_SCRIPT);
}

export function runtimeVlmScriptAbsolute(): string {
  return path.resolve(API_ROOT, env.RUNTIME_VLM_SCRIPT);
}

export function runtimeSttScriptAbsolute(): string {
  return path.resolve(API_ROOT, env.RUNTIME_STT_SCRIPT);
}

export function runtimeLibsAbsolute(): string {
  return path.resolve(API_ROOT, env.RUNTIME_LIBS_DIR);
}

export function hubBaseUrls(): string[] {
  const urls = [env.MODEL_HUB_BASE_URL.trim(), env.MODEL_HUB_MIRROR_URL.trim()].filter(Boolean);
  return [...new Set(urls)];
}

export function dataFilePath(): string {
  if (env.DATA_FILE === ':memory:') return ':memory:';
  return path.resolve(API_ROOT, env.DATA_FILE);
}

/** Pasta do contexto em arquivo (JSONL) — o contexto não fica residente em memória. */
export function contextRoot(): string {
  return path.join(storageRoot(), 'context');
}

/** Caminho confinado de um arquivo de contexto JSONL (scope: projects | takes). */
export function contextFilePath(scope: 'projects' | 'takes', id: string): string {
  if (scope !== 'projects' && scope !== 'takes') {
    throw new Error('Escopo de contexto inválido');
  }
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(id)) {
    throw new Error('Identificador de contexto inválido');
  }
  return storagePath(`context/${scope}/${id}.jsonl`);
}

/** Caminho de um arquivo de asset relativo ao STORAGE_DIR (ex.: assets/local/takes/...). */
export function storagePath(relativePath: string): string {
  const root = storageRoot();
  const full = path.resolve(root, relativePath);
  const normalizedRoot = root.endsWith(path.sep) ? root : root + path.sep;
  if (full !== root && !full.startsWith(normalizedRoot)) {
    throw new Error('Caminho de storage inválido');
  }
  return full;
}
