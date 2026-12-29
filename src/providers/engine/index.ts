import { env } from '../../config/env.ts';
import { mockProvider } from './mock.ts';
import { localProvider } from './local.ts';
import type { EngineProvider } from './types.ts';

// Roteamento por provider escolhido no plano do take (mock | local).
// A rota do catálogo decide o provider; se nenhum for informado, usa ENGINE_MODE.
export function getEngineProvider(provider?: 'mock' | 'local'): EngineProvider {
  const chosen = provider ?? env.ENGINE_MODE;
  return chosen === 'local' ? localProvider : mockProvider;
}

export type { EngineProvider } from './types.ts';
