import { z } from 'zod';
import { env } from '../../config/env.ts';
import { getModelById } from '../../catalog/loader.ts';
import { isModelInstalled, isPipelineSupported, unavailableMessage } from '../../catalog/plan.ts';
import { ApiError } from '../../exceptions/ApiError.ts';
import { normalizeLoadOptions, runtimePool, supportedPipelineLabel } from '../../providers/engine/runtimePool.ts';
import type { LoadedModelView } from '../../providers/engine/runtimePool.ts';

// ============================================================================
// RuntimeService — gerenciador de modelos CARREGADOS (estilo LM Studio):
//   GET  /runtime/models                 → carregados + configuração do pool
//   POST /runtime/models/:modelId/load   → carrega com quantização (16/8/4/2/1/auto)
//                                          e contexto (tokens) escolhidos
//   POST /runtime/models/:modelId/unload → ejeta (libera VRAM/RAM)
//   POST /runtime/models/unload-all      → ejeta todos
// Vários modelos podem ficar carregados ao mesmo tempo se couberem no
// orçamento de VRAM/RAM (o runtime reserva a memória estimada de cada um).
// ============================================================================

const loadBodySchema = z
  .object({
    quantization: z.union([z.string(), z.number()]).optional(),
    contextTokens: z.union([z.number(), z.string()]).optional(),
  })
  .strict();

export default class RuntimeService {
  static status() {
    return {
      models: runtimePool.list(),
      pool: {
        enabled: env.RUNTIME_POOL_ENABLED,
        engineMode: env.ENGINE_MODE,
        device: env.RUNTIME_DEVICE,
        vramBudgetGb: env.RUNTIME_GPU_VRAM_GB,
        vramTargetPercent: env.RUNTIME_VRAM_TARGET_PERCENT,
        contextTokens: env.RUNTIME_CONTEXT_TOKENS,
        idleUnloadSec: Math.round(env.RUNTIME_IDLE_UNLOAD_MS / 1000),
        forceTier: env.RUNTIME_FORCE_TIER || null,
        supportedPipelines: ['sd15', 'sd15-lcm', 'sd-turbo', 'sdxl', 'animatediff'],
      },
    };
  }

  static assertPoolAvailable(): void {
    if (env.ENGINE_MODE !== 'local') {
      throw new ApiError(
        409,
        'PROVIDER_MISMATCH',
        'O runtime local está desligado (ENGINE_MODE=mock). Ajuste ENGINE_MODE=local no .env e reinicie a API para carregar modelos.',
      );
    }
    if (!env.RUNTIME_POOL_ENABLED) {
      throw new ApiError(
        409,
        'RUNTIME_POOL_DISABLED',
        'O gerenciador de modelos carregados está desligado (RUNTIME_POOL_ENABLED=false no .env).',
      );
    }
  }

  static async load(modelId: string, payload: unknown): Promise<LoadedModelView> {
    RuntimeService.assertPoolAvailable();
    const parsed = loadBodySchema.safeParse(payload ?? {});
    if (!parsed.success) {
      throw ApiError.badRequest(
        'Opções de carregamento inválidas: use quantization (auto, 16, 8, 4, 2, 1) e contextTokens (256–32768).',
        'VALIDATION_ERROR',
        { issues: parsed.error.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message })) },
      );
    }
    const model = getModelById(modelId);
    if (!model) {
      throw ApiError.notFound(`Modelo "${modelId}" não encontrado no catálogo.`, 'MODEL_NOT_FOUND');
    }
    if (!model.install || !model.runtime) {
      throw ApiError.badRequest(`O modelo "${model.name}" é simulado e não pode ser carregado no runtime local.`, 'VALIDATION_ERROR');
    }
    if (model.kind === 'audio') {
      throw ApiError.badRequest(
        `"${model.name}" é de áudio: a narração carrega a voz sob demanda a cada take (~1,5 s), sem precisar deixar carregado.`,
        'VALIDATION_ERROR',
      );
    }
    if (model.kind === 'text') {
      throw ApiError.badRequest(
        `"${model.name}" é um LLM local: roda em CPU sob demanda nos Projetos (roteiro/QA) e não entra no pool de modelos carregados.`,
        'VALIDATION_ERROR',
      );
    }
    if (model.kind === 'vision') {
      throw ApiError.badRequest(
        `"${model.name}" é um modelo de visão: é carregado em CPU só durante a análise de uma referência e descarregado em seguida — não entra no pool de modelos carregados.`,
        'VALIDATION_ERROR',
      );
    }
    if (model.kind === 'speech') {
      throw ApiError.badRequest(
        `"${model.name}" é um modelo de transcrição (fala → texto): é carregado em CPU sob demanda ao gerar legendas no Editor e descarregado em seguida — não entra no pool de modelos carregados.`,
        'VALIDATION_ERROR',
      );
    }
    if (!model.routes.some((route) => route.provider === 'local')) {
      throw ApiError.badRequest(`O modelo "${model.name}" não tem rota de execução local no catálogo.`, 'VALIDATION_ERROR');
    }
    if (!isPipelineSupported(model.runtime.pipeline, model.kind)) {
      throw new ApiError(
        409,
        'PIPELINE_UNSUPPORTED',
        `O runtime local ainda não executa o pipeline "${model.runtime.pipeline}" para ${model.kind === 'video' ? 'vídeo' : 'imagem'} (suportados: ${supportedPipelineLabel()}).`,
        { modelId: model.id, pipeline: model.runtime.pipeline },
      );
    }
    const options = normalizeLoadOptions(model, {
      ...(parsed.data.quantization !== undefined ? { quantization: parsed.data.quantization } : {}),
      ...(parsed.data.contextTokens !== undefined ? { contextTokens: parsed.data.contextTokens } : {}),
    });
    // Se o modelo nem está instalado, devolve o erro amigável do Hub antes de abrir o processo.
    if (!isModelInstalled(model)) {
      throw new ApiError(409, 'MODEL_UNAVAILABLE', unavailableMessage(model, 'MISSING_WEIGHTS'), {
        modelId: model.id,
        reason: 'MISSING_WEIGHTS',
      });
    }
    return runtimePool.loadModel(model, options);
  }

  static async unload(modelId: string): Promise<{ modelId: string; unloaded: boolean }> {
    if (!env.RUNTIME_POOL_ENABLED) return { modelId, unloaded: false };
    return runtimePool.unloadModel(modelId);
  }

  static async unloadAll(): Promise<{ unloaded: number }> {
    if (!env.RUNTIME_POOL_ENABLED) return { unloaded: 0 };
    return runtimePool.unloadAll();
  }
}
