import { z } from 'zod';
import { env } from '../../config/env.ts';
import { ApiError } from '../../exceptions/ApiError.ts';
import { runLocalLlm } from '../../providers/llm/localLlm.ts';
import ApiKeyStore from '../settings/apiKeyStore.ts';

// ============================================================================
// LLMService — "Melhorar prompt" (Maestro-like):
//   1) LLM local (Qwen2.5 0.5B) se LLM_MODE=local e o modelo estiver instalado;
//   2) fallback em nuvem SÓ se o usuário configurou uma chave (OpenRouter/OpenAI);
//   3) senão, template determinístico (não usa rede).
// ============================================================================

export const enhanceSchema = z
  .object({
    kind: z.enum(['image', 'video', 'audio']),
    prompt: z.string().min(1).max(3000),
    modelId: z.string().max(120).optional(),
  })
  .strict();

export interface EnhanceResult {
  enhanced: string;
  mode: 'local' | 'cloud' | 'template';
  model: string | null;
  note: string;
}

function systemPromptFor(kind: 'image' | 'video' | 'audio'): string {
  if (kind === 'audio') {
    return (
      'Você é roteirista de locução para narração em português do Brasil. Reescreva o texto do usuário com pontuação expressiva ' +
      '(vírgulas, exclamações, reticências e parágrafos) para dar ritmo e emoção à fala, mantendo o sentido e o tamanho parecido. ' +
      'Não adicione comentários, títulos, aspas ou markdown: devolva SOMENTE o texto final da narração.'
    );
  }
  const motion = kind === 'video' ? ' Inclua ação e movimento de câmera (ex.: slow dolly-in, gentle pan).' : '';
  return (
    'Você é diretor de arte e prompt engineer para modelos de imagem/vídeo (SD 1.5 / AnimateDiff). ' +
    'Reescreva o pedido do usuário como UM prompt visual em INGLÊS, rico em detalhes concretos (sujeito, ambiente, luz, composição, estilo, qualidade), ' +
    'com até 55 palavras.' +
    motion +
    ' Devolva SOMENTE o prompt final, em uma única linha, sem explicações, sem aspas, sem rótulos e sem markdown.'
  );
}

export function cleanEnhancedText(raw: string): string {
  let text = raw.replace(/```[a-z]*/gi, '').replace(/```/g, '').trim();
  text = text.replace(/^(prompt|enhanced prompt|resposta)\s*:\s*/i, '').trim();
  text = text.replace(/^["'“”]+|["'“”]+$/g, '').trim();
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (lines.length > 1 && !text.includes('.')) text = lines.join(' ');
  return text.slice(0, 1500);
}

export function templateEnhance(kind: 'image' | 'video' | 'audio', prompt: string): string {
  const clean = prompt.replace(/\s+/g, ' ').trim();
  if (kind === 'audio') {
    let text = clean.replace(/\s*\.\.\.\s*/g, '… ').replace(/\s+([,.!?;:])/g, '$1').replace(/\s+/g, ' ').trim();
    if (!/[.!?…]$/.test(text)) text += '.';
    // parágrafos curtos ajudam nas pausas da narração (RUNTIME usa \n como pausa maior)
    const sentences = text.match(/[^.!?…]+[.!?…]+["')\]]*\s*/g) ?? [text];
    if (sentences.length >= 4) {
      const mid = Math.ceil(sentences.length / 2);
      text = `${sentences.slice(0, mid).join('').trim()}\n\n${sentences.slice(mid).join('').trim()}`;
    }
    return text;
  }
  if (kind === 'video') {
    return `${clean}, smooth camera movement, gentle motion, cinematic lighting, consistent scene, highly detailed, 8 fps film still`.slice(0, 1500);
  }
  return `${clean}, highly detailed, sharp focus, cinematic lighting, rich textures, professional composition, high quality`.slice(0, 1500);
}

async function tryCloudEnhance(kind: 'image' | 'video' | 'audio', prompt: string): Promise<{ text: string; model: string } | null> {
  const candidates: Array<{ provider: string; url: string; model: string }> = [
    { provider: 'openrouter', url: 'https://openrouter.ai/api/v1/chat/completions', model: 'openai/gpt-4o-mini' },
    { provider: 'openai', url: 'https://api.openai.com/v1/chat/completions', model: 'gpt-4o-mini' },
  ];
  for (const candidate of candidates) {
    const key = ApiKeyStore.getKey(candidate.provider);
    if (!key) continue;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 25_000);
    try {
      const response = await fetch(candidate.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
        body: JSON.stringify({
          model: candidate.model,
          temperature: 0.6,
          max_tokens: 220,
          messages: [
            { role: 'system', content: systemPromptFor(kind) },
            { role: 'user', content: prompt },
          ],
        }),
        signal: controller.signal,
      });
      if (!response.ok) continue;
      const body = (await response.json()) as { choices?: Array<{ message?: { content?: string } }> };
      const text = cleanEnhancedText(body.choices?.[0]?.message?.content ?? '');
      if (text.length >= 8) return { text, model: `${candidate.provider}:${candidate.model}` };
    } catch {
      /* rede/chave inválida → tenta o próximo/template */
    } finally {
      clearTimeout(timer);
    }
  }
  return null;
}

export default class LlmService {
  static assertLocalAvailable(): void {
    // usado por outros pontos que precisam do LLM local (não obrigatório para enhance)
  }

  static async enhance(payload: unknown): Promise<EnhanceResult> {
    const parsed = enhanceSchema.safeParse(payload ?? {});
    if (!parsed.success) {
      throw ApiError.badRequest('Envie kind (image|video|audio) e prompt (1–3000 caracteres).', 'VALIDATION_ERROR', {
        issues: parsed.error.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message })),
      });
    }
    const kind = parsed.data.kind;
    const prompt = parsed.data.prompt.trim();
    if (!prompt) throw ApiError.badRequest('Prompt vazio.', 'VALIDATION_ERROR');

    if (env.LLM_MODE === 'local') {
      try {
        const result = await runLocalLlm({
          task: 'text',
          system: systemPromptFor(kind),
          prompt,
          maxNewTokens: kind === 'audio' ? 260 : 170,
          temperature: 0.6,
          seed: Math.floor(Math.random() * 1_000_000),
        });
        const text = cleanEnhancedText(result.text);
        if (text.length >= 8) {
          return { enhanced: text, mode: 'local', model: String(result.meta['model'] ?? env.LLM_MODEL), note: 'Prompt melhorado pelo LLM local (sem internet).' };
        }
      } catch (error) {
        // LLM local desligado/sem modelo → tenta nuvem (se houver chave) ou template
        if (!(error instanceof ApiError)) throw error;
      }
    }
    const cloud = await tryCloudEnhance(kind, prompt);
    if (cloud) {
      return { enhanced: cloud.text, mode: 'cloud', model: cloud.model, note: `Prompt melhorado em nuvem (${cloud.model}) usando a chave configurada em Configurações.` };
    }
    return {
      enhanced: templateEnhance(kind, prompt),
      mode: 'template',
      model: null,
      note: 'Sugestão automática (sem LLM local e sem chave em nuvem configurada).',
    };
  }
}
