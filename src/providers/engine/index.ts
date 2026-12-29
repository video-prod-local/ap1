import { env } from '../../config/env.ts';
import { mockProvider } from './mock.ts';
import { localProvider } from './local.ts';
import type { EngineProvider } from './types.ts';

// Roteamento por ambiente: ENGINE_MODE=mock (assets simulados) | local (runtime próprio).
export function getEngineProvider(): EngineProvider {
  return env.ENGINE_MODE === 'local' ? localProvider : mockProvider;
}

export type { EngineProvider } from './types.ts';
