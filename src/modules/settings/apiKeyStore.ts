import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { storageRoot } from '../../helpers/paths.ts';
import { ApiError } from '../../exceptions/ApiError.ts';

// ============================================================================
// Cofre de chaves de API (opcional) — gravado SÓ na máquina do usuário em
// `storage/secrets.json` (gitignored). A API nunca devolve a chave em texto
// claro: só `configured` + versão mascarada. Nenhuma chave é usada por padrão:
// o app é 100% local; as chaves habilitam recursos opcionais (download de
// modelos gated no Hugging Face, melhorar prompt em nuvem quando o LLM local
// não está disponível, integrações futuras com hubs de IA).
// ============================================================================

export type ApiKeyCategory = 'text' | 'video' | 'image' | 'audio' | 'hub' | 'cloud';

export interface ApiKeyProvider {
  id: string;
  name: string;
  category: ApiKeyCategory;
  description: string;
  docsUrl: string;
  placeholder: string;
}

export const API_KEY_PROVIDERS: ApiKeyProvider[] = [
  {
    id: 'huggingface',
    name: 'Hugging Face (token)',
    category: 'hub',
    description: 'Token opcional (read) para baixar pelo Hub modelos com acesso restrito (gated) — enviado só para huggingface.co durante o download.',
    docsUrl: 'https://huggingface.co/settings/tokens',
    placeholder: 'hf_...',
  },
  {
    id: 'openai',
    name: 'OpenAI',
    category: 'text',
    description: 'LLM em nuvem (opcional) — usado para “Melhorar prompt” quando o LLM local não está rodando, e para recursos de texto futuros.',
    docsUrl: 'https://platform.openai.com/api-keys',
    placeholder: 'sk-...',
  },
  {
    id: 'openrouter',
    name: 'OpenRouter (hub de modelos)',
    category: 'cloud',
    description: 'Hub com acesso a vários LLMs em nuvem via API compatível com OpenAI (fallback opcional do “Melhorar prompt”).',
    docsUrl: 'https://openrouter.ai/keys',
    placeholder: 'sk-or-...',
  },
  {
    id: 'anthropic',
    name: 'Anthropic (Claude)',
    category: 'text',
    description: 'LLM em nuvem (opcional) para recursos de texto futuros.',
    docsUrl: 'https://console.anthropic.com/settings/keys',
    placeholder: 'sk-ant-...',
  },
  {
    id: 'google',
    name: 'Google Gemini',
    category: 'cloud',
    description: 'Modelos Gemini em nuvem (texto/imagem/vídeo) — chave guardada para integrações opcionais futuras.',
    docsUrl: 'https://aistudio.google.com/apikey',
    placeholder: 'AIza...',
  },
  {
    id: 'minimax',
    name: 'MiniMax (Hailuo / H3)',
    category: 'video',
    description: 'Vídeo em nuvem opcional (MiniMax H3/Hailuo) para quando a GPU local não der conta — o MiniMax H3 local exige NVIDIA/CUDA e muita RAM.',
    docsUrl: 'https://platform.minimax.io/user-center/basic-information/interface-key',
    placeholder: '...',
  },
  {
    id: 'stability',
    name: 'Stability AI',
    category: 'image',
    description: 'Imagem em nuvem (opcional) — chave guardada para integrações futuras.',
    docsUrl: 'https://platform.stability.ai/account/keys',
    placeholder: 'sk-...',
  },
  {
    id: 'elevenlabs',
    name: 'ElevenLabs',
    category: 'audio',
    description: 'Vozes em nuvem (opcional) — chave guardada para integrações futuras.',
    docsUrl: 'https://elevenlabs.io/app/settings/api-keys',
    placeholder: 'sk_...',
  },
  {
    id: 'replicate',
    name: 'Replicate (hub de modelos)',
    category: 'cloud',
    description: 'Hub de modelos em nuvem (vídeo/imagem/áudio) — chave guardada para integrações opcionais futuras.',
    docsUrl: 'https://replicate.com/account/api-tokens',
    placeholder: 'r8_...',
  },
];

export interface ApiKeyView extends Omit<ApiKeyProvider, 'placeholder'> {
  configured: boolean;
  masked: string | null;
  updatedAt: string | null;
}

interface SecretEntry {
  apiKey: string;
  updatedAt: string;
}

interface SecretsFile {
  version: 1;
  providers: Record<string, SecretEntry>;
}

function secretsFile(): string {
  return path.join(storageRoot(), 'secrets.json');
}

function loadFile(): SecretsFile {
  try {
    const file = secretsFile();
    if (!existsSync(file)) return { version: 1, providers: {} };
    const parsed = JSON.parse(readFileSync(file, 'utf-8')) as Partial<SecretsFile>;
    return { version: 1, providers: parsed.providers && typeof parsed.providers === 'object' ? (parsed.providers as Record<string, SecretEntry>) : {} };
  } catch {
    return { version: 1, providers: {} };
  }
}

function saveFile(data: SecretsFile): void {
  const file = secretsFile();
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: 'utf-8', mode: 0o600 });
  renameSync(tmp, file);
}

export function maskApiKey(key: string): string {
  const trimmed = key.trim();
  if (trimmed.length <= 8) return '••••';
  return `${trimmed.slice(0, 3)}…${trimmed.slice(-4)}`;
}

export function getApiKeyProvider(id: string): ApiKeyProvider {
  const provider = API_KEY_PROVIDERS.find((item) => item.id === id);
  if (!provider) throw ApiError.notFound(`Provedor de chave de API desconhecido: "${id}".`, 'NOT_FOUND');
  return provider;
}

export default class ApiKeyStore {
  static getKey(providerId: string): string | null {
    const entry = loadFile().providers[providerId];
    const key = typeof entry?.apiKey === 'string' ? entry.apiKey.trim() : '';
    return key.length > 0 ? key : null;
  }

  static listViews(): ApiKeyView[] {
    const data = loadFile();
    return API_KEY_PROVIDERS.map((provider) => {
      const entry = data.providers[provider.id];
      const key = typeof entry?.apiKey === 'string' ? entry.apiKey.trim() : '';
      const configured = key.length > 0;
      return {
        id: provider.id,
        name: provider.name,
        category: provider.category,
        description: provider.description,
        docsUrl: provider.docsUrl,
        configured,
        masked: configured ? maskApiKey(key) : null,
        updatedAt: configured && typeof entry?.updatedAt === 'string' ? entry.updatedAt : null,
      };
    });
  }

  static setKey(providerId: string, apiKey: string): ApiKeyView {
    getApiKeyProvider(providerId);
    const key = apiKey.trim();
    if (key.length < 8 || key.length > 500 || /\s/.test(key)) {
      throw ApiError.badRequest('Chave de API inválida: envie uma chave sem espaços (8 a 500 caracteres).', 'VALIDATION_ERROR', { provider: providerId });
    }
    const data = loadFile();
    data.providers[providerId] = { apiKey: key, updatedAt: new Date().toISOString() };
    saveFile(data);
    return ApiKeyStore.listViews().find((view) => view.id === providerId) as ApiKeyView;
  }

  static removeKey(providerId: string): { provider: string; removed: boolean } {
    getApiKeyProvider(providerId);
    const data = loadFile();
    const existed = Boolean(data.providers[providerId]);
    if (existed) {
      delete data.providers[providerId];
      saveFile(data);
    }
    return { provider: providerId, removed: existed };
  }
}
