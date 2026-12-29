import { sha256Hex } from '../../helpers/hash.ts';
import { ApiError } from '../../exceptions/ApiError.ts';
import { idleQa } from '../../types/project.ts';
import type { ProjectRecord, QaCheck, SceneDoc, SceneQa } from '../../types/project.ts';

// ============================================================================
// Roteiro e QA com LLM local — prompts e parsing tolerante do JSON devolvido
// (o modelo pequeno às vezes envolve em ```json ou corta o final).
// ============================================================================

export interface SceneDraft {
  title: string;
  action: string;
  durationSec: number;
  camera: string;
  onScreenText: string;
  narration: string;
  prompt: string;
  negativePrompt: string;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function asText(value: unknown, maxLen: number): string {
  if (typeof value === 'string') return value.trim().slice(0, maxLen);
  if (typeof value === 'number' || typeof value === 'boolean') return String(value).slice(0, maxLen);
  return '';
}

/** Extrai e faz parse do primeiro objeto/array JSON presente no texto (remove cercas markdown). */
export function parseJsonLoose(text: string): unknown {
  const cleaned = text.replace(/```(?:json)?/gi, '').trim();
  const candidates: string[] = [];
  const objStart = cleaned.indexOf('{');
  const objEnd = cleaned.lastIndexOf('}');
  const arrStart = cleaned.indexOf('[');
  const arrEnd = cleaned.lastIndexOf(']');
  const pushObj = () => {
    if (objStart !== -1 && objEnd > objStart) candidates.push(cleaned.slice(objStart, objEnd + 1));
  };
  const pushArr = () => {
    if (arrStart !== -1 && arrEnd > arrStart) candidates.push(cleaned.slice(arrStart, arrEnd + 1));
  };
  // Tenta primeiro o tipo de estrutura que aparece antes no texto (array vs objeto).
  if (arrStart !== -1 && (objStart === -1 || arrStart < objStart)) {
    pushArr();
    pushObj();
  } else {
    pushObj();
    pushArr();
  }
  for (const candidate of candidates) {
    try {
      return JSON.parse(candidate) as unknown;
    } catch {
      /* tenta o próximo recorte */
    }
  }
  throw new ApiError(500, 'LLM_INVALID_OUTPUT', 'O LLM local não devolveu um JSON válido. Tente novamente.');
}

export function buildStoryboardMessages(project: ProjectRecord, requestedCount: number): { system: string; prompt: string } {
  const total = clamp(Math.round(project.format.targetDurationSec), 5, 180);
  const autoCount = Math.max(1, Math.round(total / 8));
  const count = clamp(Math.trunc(requestedCount) > 0 ? Math.trunc(requestedCount) : autoCount, 1, 8);
  const perScene = Math.max(1, Math.min(30, Math.round(total / count)));
  const ctx = project.context;
  const characters = ctx.characters.map((item) => `${item.name}${item.description ? ` (${item.description})` : ''}`).join('; ') || 'nenhum';
  const products = ctx.products.map((item) => `${item.name}${item.description ? ` (${item.description})` : ''}`).join('; ') || 'nenhum';
  const system =
    'Você é um roteirista de vídeos curtos. Responda SEMPRE em português do Brasil e SOMENTE com JSON válido (sem markdown, sem comentários e sem texto fora do JSON). ' +
    'O campo "prompt" de cada cena deve estar em INGLÊS, descritivo e visual, adequado a um gerador de imagens (SD 1.5).';
  const prompt = [
    `Projeto: ${project.name}`,
    project.description ? `Descrição: ${project.description}` : '',
    `Briefing/contexto: ${ctx.briefing || ctx.objective || '—'}`,
    ctx.objective ? `Objetivo: ${ctx.objective}` : '',
    ctx.audience ? `Público: ${ctx.audience}` : '',
    ctx.tone ? `Tom: ${ctx.tone}` : '',
    ctx.visualStyle ? `Estilo visual: ${ctx.visualStyle}` : '',
    ctx.restrictions.length > 0 ? `Restrições: ${ctx.restrictions.join('; ')}` : '',
    ctx.negativePrompt ? `Evitar (prompt negativo): ${ctx.negativePrompt}` : '',
    `Personagens: ${characters}`,
    `Produtos: ${products}`,
    `Formato: ${project.format.aspectRatio}, ${total} s no total, ${project.format.fps} fps.`,
    `Crie exatamente ${count} cena(s), com cerca de ${perScene} s cada (mínimo 1 s, máximo 30 s).`,
    'Use os dados reais DESTE projeto em cada campo (não copie palavras genéricas de exemplo).',
    'Responda SOMENTE com JSON no formato:',
    '{"scenes":[{"title":"...","action":"...","durationSec":5,"camera":"...","onScreenText":"...","narration":"...","prompt":"...","negativePrompt":"..."}]}',
    'Onde "prompt" é uma descrição visual concreta EM INGLÊS da cena (sujeito, ambiente, luz, estilo) e "negativePrompt" é o que evitar.',
  ]
    .filter(Boolean)
    .join('\n');
  return { system, prompt };
}

const PLACEHOLDER_PROMPT = /^(english visual prompt|visual description of the scene|prompt|descrição visual|título curto|o que acontece na cena|plano\/ângulo|texto na tela ou vazio|narração em pt-br|o que evitar)\b/i;

function isPlaceholderPrompt(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed.length < 12) return true;
  return PLACEHOLDER_PROMPT.test(trimmed);
}

export function parseStoryboardDrafts(text: string, project: ProjectRecord, requestedCount: number): SceneDraft[] {
  const parsed = parseJsonLoose(text);
  const rawScenes = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object' && Array.isArray((parsed as Record<string, unknown>)['scenes'])
      ? ((parsed as Record<string, unknown>)['scenes'] as unknown[])
      : null;
  if (!rawScenes || rawScenes.length === 0) {
    throw new ApiError(500, 'LLM_INVALID_OUTPUT', 'O LLM local não devolveu cenas no roteiro. Tente novamente.');
  }
  const maxCount = clamp(Math.trunc(requestedCount) > 0 ? Math.trunc(requestedCount) : rawScenes.length, 1, 8);
  const drafts: SceneDraft[] = [];
  for (const raw of rawScenes.slice(0, maxCount)) {
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as Record<string, unknown>;
    const action = asText(item['action'], 2000);
    const rawPrompt = asText(item['prompt'], 2000);
    if (!action && !rawPrompt) continue;
    const durationRaw = Number(item['durationSec']);
    const durationSec = Number.isFinite(durationRaw) ? clamp(Math.round(durationRaw), 1, 30) : clamp(Math.round(project.format.targetDurationSec / Math.max(1, rawScenes.length)), 1, 30);
    const style = project.context.visualStyle.trim();
    // Modelos pequenos às vezes copiam o exemplo do formato; nesses casos monta um prompt utilizável.
    const prompt = isPlaceholderPrompt(rawPrompt)
      ? [action || rawPrompt, style, 'cinematic lighting, detailed, high quality'].filter(Boolean).join(', ')
      : rawPrompt;
    const rawTitle = asText(item['title'], 120);
    const title = !rawTitle || /^(título curto|título|title)$/i.test(rawTitle) ? `Cena ${drafts.length + 1}` : rawTitle;
    const rawNegative = asText(item['negativePrompt'], 2000);
    const negativePrompt = /^(o que evitar|negative prompt|evitar)$/i.test(rawNegative) ? project.context.negativePrompt : rawNegative || project.context.negativePrompt;
    drafts.push({
      title,
      action: action || prompt,
      durationSec,
      camera: asText(item['camera'], 120) || 'Plano médio',
      onScreenText: asText(item['onScreenText'], 300),
      narration: asText(item['narration'], 2000) || action,
      prompt,
      negativePrompt,
    });
  }
  if (drafts.length === 0) {
    throw new ApiError(500, 'LLM_INVALID_OUTPUT', 'O LLM local devolveu cenas vazias. Tente novamente.');
  }
  return drafts;
}

export function buildScenesFromDrafts(project: ProjectRecord, drafts: SceneDraft[]): SceneDoc[] {
  return drafts.map((draft, index) => {
    const seed = parseInt(sha256Hex(`${project.projectId}:${index}`).slice(0, 8), 16) >>> 0;
    return {
      sceneId: `${project.projectId.slice(0, 8)}-${String(index + 1).padStart(2, '0')}-${sha256Hex(`${project.projectId}:${index}:id`).slice(0, 8)}`,
      order: index,
      title: draft.title,
      action: draft.action,
      durationSec: draft.durationSec,
      camera: draft.camera,
      onScreenText: draft.onScreenText,
      narration: draft.narration,
      prompt: draft.prompt,
      negativePrompt: draft.negativePrompt,
      seed,
      refAssetIds: [],
      status: 'draft',
      keyframeAssetId: null,
      motionAssetId: null,
      redrawAssetId: null,
      clipAssetId: null,
      qa: idleQa(),
      error: null,
      version: 1,
    };
  });
}

export function buildQaMessages(project: Record<string, unknown>, scene: SceneDoc, minScore: number): { system: string; prompt: string } {
  const system =
    'Você é um avaliador de qualidade (QA) de vídeos. Avalie a cena com critério objetivo e responda SEMPRE em português do Brasil, SOMENTE com JSON válido (sem markdown e sem texto fora do JSON).';
  const prompt = [
    `Avalie a cena "${scene.title}" do projeto "${String(project['name'] ?? '')}".`,
    `Ação: ${scene.action}`,
    `Narração: ${scene.narration || '—'}`,
    `Texto na tela: ${scene.onScreenText || '—'}`,
    `Prompt de imagem: ${scene.prompt}`,
    `Prompt negativo: ${scene.negativePrompt || '—'}`,
    `Câmera: ${scene.camera}; duração: ${scene.durationSec} s (limite 1–30); keyframe: ${scene.keyframeAssetId ? 'gerada' : 'ausente'}; clipe intermediário: ${scene.redrawAssetId ? 'presente' : 'ausente'}.`,
    `Avalie: clareza/coerência do prompt com a ação e o contexto do projeto, aderência ao estilo visual, adequação da duração, coerência da narração e prontidão técnica.`,
    `Dê uma nota de 0 a 1 (nota mínima para aprovar: ${minScore}) e um comentário curto em português.`,
    'Responda SOMENTE com JSON no formato: {"score": 0.85, "notes": "comentário curto"}',
    'Os valores 0.85 e o comentário são só exemplo de formato — escreva a nota e o comentário reais desta cena.',
  ].join('\n');
  return { system, prompt };
}

export function parseQaResult(text: string, minScore: number, objective?: SceneQa): SceneQa {
  const parsed = parseJsonLoose(text);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ApiError(500, 'LLM_INVALID_OUTPUT', 'O LLM local não devolveu um parecer de QA válido. Tente novamente.');
  }
  const obj = parsed as Record<string, unknown>;
  const rawScore = Number(obj['score']);
  const llmScore = Number.isFinite(rawScore) ? Number(clamp(rawScore, 0, 1).toFixed(2)) : NaN;
  const rawChecks = Array.isArray(obj['checks']) ? (obj['checks'] as unknown[]) : [];
  const llmChecks: QaCheck[] = [];
  for (const raw of rawChecks) {
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as Record<string, unknown>;
    const name = asText(item['name'], 120);
    if (!name) continue;
    llmChecks.push({ name, ok: Boolean(item['ok']), note: asText(item['note'], 400) });
  }
  if (!Number.isFinite(llmScore)) {
    throw new ApiError(500, 'LLM_INVALID_OUTPUT', 'O LLM local devolveu um QA sem nota (score). Tente novamente.');
  }
  const rawNotes = Array.isArray(obj['notes']) ? (obj['notes'] as unknown[]) : typeof obj['notes'] === 'string' ? [obj['notes']] : [];
  const llmNotes = rawNotes.map((note) => asText(note, 400)).filter(Boolean);

  // Com checklist objetivo (mock/estrutural) + parecer do LLM: soma os critérios objetivos
  // com a avaliação do modelo (coerência/contexto) — robusto para LLMs pequenos.
  if (objective) {
    const llmOk = llmScore >= minScore;
    const checks: QaCheck[] = [
      ...objective.checks,
      {
        name: 'avaliação do LLM local (coerência/contexto)',
        ok: llmOk,
        note: llmNotes[0] ?? `Nota do LLM local: ${llmScore}`,
      },
    ];
    const score = Number((((objective.score ?? 0) + llmScore) / 2).toFixed(2));
    const allOk = checks.every((check) => check.ok);
    const status: SceneQa['status'] = score >= minScore && allOk ? 'passed' : 'failed';
    const failedNotes = checks.filter((check) => !check.ok).map((check) => `${check.name}: ${check.note}`);
    const notes = [...llmNotes, ...failedNotes];
    return {
      status,
      score,
      checks,
      notes: notes.length > 0 ? notes : [status === 'passed' ? 'Checklist objetivo e LLM local aprovados.' : 'Reprovado no QA.'],
      checkedAt: new Date().toISOString(),
    };
  }

  if (llmChecks.length === 0) {
    throw new ApiError(500, 'LLM_INVALID_OUTPUT', 'O LLM local devolveu um QA sem checklist. Tente novamente.');
  }
  const allOk = llmChecks.every((check) => check.ok);
  const status: SceneQa['status'] = llmScore >= minScore && allOk ? 'passed' : 'failed';
  return {
    status,
    score: llmScore,
    checks: llmChecks,
    notes:
      llmNotes.length > 0
        ? llmNotes
        : status === 'passed'
          ? ['Checklist avaliado pelo LLM local.']
          : llmChecks.filter((check) => !check.ok).map((check) => `${check.name}: ${check.note}`),
    checkedAt: new Date().toISOString(),
  };
}
