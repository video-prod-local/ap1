import { env } from '../../config/env.ts';
import { getCatalogIssues, getModelById, getModels } from '../../catalog/loader.ts';
import { activeProvider, getModelAvailability, isPromptRequired, planGeneration, unavailableMessage } from '../../catalog/plan.ts';
import type { ModelAvailability } from '../../catalog/plan.ts';
import { ApiError } from '../../exceptions/ApiError.ts';
import type { GenerationKind } from '../../enums/generation.ts';
import type { ModelSpec } from '../../catalog/schema.ts';

// ============================================================================
// CatalogService — lista modelos com disponibilidade real, detalhe e "plan"
// (usado pelo Gerador Guiado ao trocar modelo/parâmetro/mídia).
// ============================================================================

export interface CatalogModelView extends ModelSpec {
  available: boolean;
  unavailableReason: ModelAvailability['unavailableReason'];
  unavailableMessage: string | null;
  isMock: boolean;
  recommended: boolean;
  etaHint: number | null;
}

export interface CatalogPlanPayload {
  kind: GenerationKind;
  modelId: string;
  mode?: string | undefined;
  params?: Record<string, unknown> | undefined;
  media: Array<{ role: string }>;
  prompt?: string | undefined;
}

function etaHintFor(model: ModelSpec): number | null {
  if (model.kind === 'text' || model.kind === 'vision' || model.kind === 'speech') return null; // LLM/visão/fala não são takes do Gerador
  try {
    const availability = getModelAvailability(model);
    if (!availability.available) return null;
    return planGeneration({ kind: model.kind, modelId: model.id, params: {}, media: [] }).etaSec;
  } catch {
    return null;
  }
}

function toView(model: ModelSpec): CatalogModelView {
  const availability = getModelAvailability(model);
  // "Simulado" = modelo sem pipeline real (só rota mock) — aparece assim tanto no modo mock quanto como fallback no modo local.
  const isMock = !model.routes.some((route) => route.provider === 'local') && model.routes.some((route) => route.provider === 'mock');
  return {
    ...model,
    available: availability.available,
    unavailableReason: availability.unavailableReason,
    unavailableMessage: availability.available ? null : unavailableMessage(model, availability.unavailableReason),
    isMock,
    recommended: model.recommended,
    etaHint: etaHintFor(model),
  };
}

export default class CatalogService {
  static list(kind?: GenerationKind): CatalogModelView[] {
    const models = getModels()
      .filter((model) => !kind || model.kind === kind)
      .map(toView)
      .sort((a, b) => {
        if (a.available !== b.available) return a.available ? -1 : 1;
        // No modo local, modelos reais (não simulados) vêm antes dos "Simulado".
        if (a.isMock !== b.isMock) return a.isMock ? 1 : -1;
        if (a.recommended !== b.recommended) return a.recommended ? -1 : 1;
        return a.name.localeCompare(b.name, 'pt-BR');
      });
    return models;
  }

  static getOne(modelId: string): CatalogModelView {
    const model = getModelById(modelId);
    if (!model) throw ApiError.notFound(`Modelo "${modelId}" não encontrado no catálogo.`, 'MODEL_NOT_FOUND');
    return toView(model);
  }

  static plan(payload: CatalogPlanPayload) {
    const plan = planGeneration({
      kind: payload.kind,
      modelId: payload.modelId,
      mode: payload.mode,
      params: payload.params ?? {},
      media: payload.media,
      prompt: payload.prompt,
    });
    return {
      modelId: plan.model.id,
      modelName: plan.model.name,
      kind: plan.model.kind,
      provider: plan.provider,
      mode: plan.mode.id,
      modeLabel: plan.mode.label,
      params: plan.params,
      resolved: plan.resolved,
      etaSec: plan.etaSec,
      timeoutSec: plan.timeoutSec,
      warnings: plan.warnings,
      missingMedia: plan.missingMedia,
      ready: plan.ready,
      promptRequired: isPromptRequired(plan.mode),
      promptMaxChars: plan.model.prompt.maxChars,
      supportsNegative: plan.model.prompt.supportsNegative,
    };
  }

  static status() {
    const models = getModels();
    const views = models.map(toView);
    return {
      provider: activeProvider(),
      engineMode: env.ENGINE_MODE,
      total: views.length,
      available: views.filter((model) => model.available).length,
      issues: getCatalogIssues(),
    };
  }
}
