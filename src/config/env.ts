import dotenv from 'dotenv';
import { z } from 'zod';

dotenv.config(); // Carrega o .env UMA única vez (variáveis já definidas no processo têm prioridade)

function boolEnv(defaultValue: boolean) {
  return z
    .string()
    .optional()
    .transform((value, ctx) => {
      if (value === undefined || value.trim() === '') return defaultValue;
      const normalized = value.trim().toLowerCase();
      if (['true', '1', 'yes', 'on'].includes(normalized)) return true;
      if (['false', '0', 'no', 'off'].includes(normalized)) return false;
      ctx.addIssue({ code: 'custom', message: `Valor booleano inválido: "${value}"` });
      return z.NEVER;
    });
}

const envSchema = z.object({
  PORT: z.coerce.number().int().min(1).max(65535).default(3333),
  ENVIRONMENT: z.string().default('development'),
  FRONTEND_URL: z.string().default('http://localhost:5173'),
  CORS_ORIGINS: z.string().default('http://localhost:5173'),

  // Persistência local em arquivo JSON (":memory:" apenas em testes)
  DATA_FILE: z.string().default('storage/db.json'),
  STORAGE_DIR: z.string().default('storage'),

  // Catálogo de modelos como dados + pesos baixados pelo nosso Hub
  CATALOG_DIR: z.string().default('catalog'),
  MODELS_DIR: z.string().default('models'),

  // Hub de modelos — ÚNICO ponto que acessa a internet, e só quando o usuário manda instalar.
  MODEL_HUB_BASE_URL: z.string().default('https://huggingface.co'),
  MODEL_HUB_MIRROR_URL: z.string().default(''), // opcional: fallback se a base falhar
  MODEL_HUB_CONNECT_TIMEOUT_MS: z.coerce.number().int().positive().default(20000),
  MODEL_HUB_IDLE_TIMEOUT_MS: z.coerce.number().int().positive().default(60000),

  // Motor: mock (sem GPU, assets "Simulado") | local (runtime próprio na GPU/CPU)
  ENGINE_MODE: z.enum(['mock', 'local']).default('mock'),

  // Runtime local (processo Python filho controlado pela API; sem ComfyUI, sem serviços externos)
  RUNTIME_PYTHON: z.string().default('python'),
  RUNTIME_SCRIPT: z.string().default('runtime/estudio_runtime.py'),
  // Runtime de áudio (narração TTS — Piper/Kokoro ONNX em CPU; roda por take).
  RUNTIME_AUDIO_SCRIPT: z.string().default('runtime/estudio_audio.py'),
  // Runtime de LLM local (roteiro e QA dos projetos — transformers/torch em CPU).
  RUNTIME_LLM_SCRIPT: z.string().default('runtime/estudio_llm.py'),
  RUNTIME_LLM_TIMEOUT_MS: z.coerce.number().int().positive().default(300000),
  // Runtime de visão (VLM pequeno para analisar referências: carregado só na análise e descarregado).
  RUNTIME_VLM_SCRIPT: z.string().default('runtime/estudio_vlm.py'),
  RUNTIME_VLM_TIMEOUT_MS: z.coerce.number().int().positive().default(180000),
  VLM_MODEL: z.string().default('smolvlm-256m-instruct'),
  REFERENCE_MAX_FRAMES: z.coerce.number().int().min(1).max(8).default(3),
  // Runtime de fala (STT — Whisper local para transcrever áudio e gerar legendas SRT no Editor).
  RUNTIME_STT_SCRIPT: z.string().default('runtime/estudio_stt.py'),
  RUNTIME_STT_TIMEOUT_MS: z.coerce.number().int().positive().default(600000),
  STT_MODEL: z.string().default('whisper-base'),
  RUNTIME_LIBS_DIR: z.string().default('runtime/pylibs'),
  RUNTIME_DEVICE: z.enum(['auto', 'dml', 'cpu']).default('auto'),
  RUNTIME_TIMEOUT_MS: z.coerce.number().int().positive().default(1800000),
  // Orçamento de VRAM (GB) usado pelo plano de memória do runtime (0 = desconhecido).
  RUNTIME_GPU_VRAM_GB: z.coerce.number().min(0).default(8),
  // Quanto da VRAM total o plano pode ocupar (%, padrão 80): modelos maiores (SDXL etc.)
  // entram quantizados (8/4 bits) para caber nesse alvo, com ~20% de folga.
  RUNTIME_VRAM_TARGET_PERCENT: z.coerce.number().min(30).max(100).default(80),
  // Orçamento de contexto (tokens) considerado no plano de memória; o conteúdo fica em arquivo.
  RUNTIME_CONTEXT_TOKENS: z.coerce.number().int().min(256).max(32768).default(2048),
  // Diagnóstico: força um tier de memória (vazio = automático LM Studio-like).
  RUNTIME_FORCE_TIER: z.enum(['', 'gpu_full', 'gpu_partial', 'gpu_blocks', 'ram']).default(''),
  // Modelos carregados (estilo LM Studio): mantém o pipeline na memória entre takes
  // (processo servidor por modelo; vários modelos ao mesmo tempo se couberem).
  RUNTIME_POOL_ENABLED: boolEnv(true),
  // Descarrega modelo ocioso após este tempo (ms; 0 = nunca descarregar sozinho).
  RUNTIME_IDLE_UNLOAD_MS: z.coerce.number().int().min(0).default(900000),

  // Gerador Guiado / uploads / fila
  MOCK_STEP_MS: z.coerce.number().int().min(0).max(60000).default(600),
  UPLOAD_MAX_IMAGE_MB: z.coerce.number().positive().default(10),
  UPLOAD_MAX_VIDEO_MB: z.coerce.number().positive().default(120),
  QUEUE_MAX_ACTIVE_PER_USER: z.coerce.number().int().positive().default(10),

  // FFmpeg
  FFMPEG_PATH: z.string().default('ffmpeg'),
  FFMPEG_TIMEOUT_MS: z.coerce.number().int().positive().default(1800000),

  // Worker
  WORKER_ENABLED: boolEnv(true),
  WORKER_POLL_MS: z.coerce.number().int().min(20).default(400),
  WORKER_HEARTBEAT_MS: z.coerce.number().int().min(50).default(15000),
  WORKER_ORPHAN_MS: z.coerce.number().int().min(100).default(120000),
  MAX_CONCURRENT_JOBS: z.coerce.number().int().min(1).max(4).default(1),

  // LLM / QA (roteiro e avaliação — também rodam no nosso runtime na Fase 3B)
  LLM_MODE: z.enum(['mock', 'local']).default('mock'),
  LLM_MODEL: z.string().default('qwen2.5-0.5b-instruct'),
  QA_MODE: z.enum(['mock', 'local']).default('mock'),

  // Licença (Fase 4): chave pública Ed25519 (SPKI PEM; aceita \n literal) e
  // modo de exigência (off = só informativo; warn = avisa; strict = bloqueia
  // na futura distribuição). Nenhuma chave privada fica no repositório.
  LICENSE_PUBLIC_KEY: z.string().default(''),
  LICENSE_ENFORCEMENT: z.enum(['off', 'warn', 'strict']).default('off'),

  // Servir o FRONT compilado (FRONT/dist) pela própria API — usado pelo instalador.
  SERVE_FRONT: boolEnv(false),
  FRONT_DIST_DIR: z.string().default('../FRONT/dist'),

  // Upscale neural opcional de imagens (Real-ESRGAN ncnn Vulkan). Vazio = usa só ffmpeg/lanczos.
  REALESRGAN_EXE: z.string().default(''),
  REALESRGAN_MODELS_DIR: z.string().default(''),
  REALESRGAN_MODEL: z.string().default('realesrgan-x4plus'),
});

export type Env = z.infer<typeof envSchema>;

function loadEnv(): Env {
  const parsed = envSchema.safeParse(process.env);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `  - ${issue.path.join('.') || '(raiz)'}: ${issue.message}`)
      .join('\n');
    throw new Error(`[env] Configuração inválida no .env:\n${issues}`);
  }
  return parsed.data;
}

export const env: Env = loadEnv();
