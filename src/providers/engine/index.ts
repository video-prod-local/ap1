import { env } from '../../config/env.ts';
import { ApiError } from '../../exceptions/ApiError.ts';
import { mockProvider } from './mock.ts';
import type { EngineProvider } from './types.ts';

// Roteamento por ambiente: ENGINE_MODE=mock|comfy (ComfyUI entra na Fase 3).
export function getEngineProvider(): EngineProvider {
  if (env.ENGINE_MODE === 'comfy') {
    throw new ApiError(
      503,
      'ENGINE_UNAVAILABLE',
      'O motor ComfyUI ainda não foi conectado nesta versão (Fase 3). Use ENGINE_MODE=mock no .env por enquanto.',
    );
  }
  return mockProvider;
}

export type { EngineProvider } from './types.ts';
