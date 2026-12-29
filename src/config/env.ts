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

  // Catálogo de modelos como dados
  CATALOG_DIR: z.string().default('catalog'),

  // Motor
  ENGINE_MODE: z.enum(['mock', 'comfy']).default('mock'),
  COMFY_URL: z.string().default('http://127.0.0.1:8188'),
  COMFY_API_PREFIX: z.string().default('/api'),
  COMFY_WS_ENABLED: boolEnv(true),
  COMFY_HEALTH_TTL_MS: z.coerce.number().int().positive().default(60000),
  COMFY_TIMEOUT_MS: z.coerce.number().int().positive().default(1800000),

  // Gerador Guiado / uploads / fila
  MOCK_STEP_MS: z.coerce.number().int().min(0).max(60000).default(600),
  UPLOAD_MAX_IMAGE_MB: z.coerce.number().positive().default(10),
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

  // LLM / QA (Fase 3)
  LLM_MODE: z.enum(['mock', 'openai_compat']).default('mock'),
  LLM_BASE_URL: z.string().default('http://127.0.0.1:1234/v1'),
  LLM_API_KEY: z.string().default(''),
  LLM_MODEL: z.string().default('local-model'),
  LLM_TIMEOUT_MS: z.coerce.number().int().positive().default(120000),
  QA_MODE: z.enum(['mock', 'llm']).default('mock'),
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
