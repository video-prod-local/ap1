import path from 'node:path';
import { env } from '../config/env.ts';

const API_ROOT = process.cwd();

export function storageRoot(): string {
  return path.resolve(API_ROOT, env.STORAGE_DIR);
}

export function catalogRoot(): string {
  return path.resolve(API_ROOT, env.CATALOG_DIR);
}

export function dataFilePath(): string {
  if (env.DATA_FILE === ':memory:') return ':memory:';
  return path.resolve(API_ROOT, env.DATA_FILE);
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
