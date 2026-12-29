import { createHash } from 'node:crypto';

// ============================================================================
// Hash canônico (sha256) usado nos gates de aprovação (Roteiro, Keyframes,
// Corte final). `canonicalJson` ordena chaves de objetos recursivamente e
// preserva a ordem de arrays — o mesmo conteúdo sempre gera o mesmo hash.
// ============================================================================

export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortValue(value));
}

function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => sortValue(item));
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      const item = record[key];
      if (item === undefined) continue;
      sorted[key] = sortValue(item);
    }
    return sorted;
  }
  return value;
}

export function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf-8').digest('hex');
}

export function shortHash(hash: string | null | undefined, length = 12): string {
  if (!hash) return '—';
  return hash.slice(0, length);
}
