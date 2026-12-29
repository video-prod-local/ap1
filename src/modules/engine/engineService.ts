import { env } from '../../config/env.ts';
import { APP_VERSION } from '../../constants/localUser.ts';
import { LOCAL_USER_ID } from '../../constants/localUser.ts';
import { getFfmpegInfo } from '../../helpers/ffmpeg.ts';
import { dataFilePath, storageRoot } from '../../helpers/paths.ts';
import CatalogService from '../catalog/catalogService.ts';
import JobRepository from '../jobs/jobRepository.ts';

// ============================================================================
// EngineService — status do motor, catálogo, FFmpeg, fila e storage para a
// página Motor. Nunca expõe segredos (ex.: LLM_API_KEY).
// ============================================================================

export default class EngineService {
  static status() {
    const ffmpeg = getFfmpegInfo();
    const catalog = CatalogService.status();
    const isMock = env.ENGINE_MODE === 'mock';
    const active = JobRepository.listForUser(LOCAL_USER_ID, { limit: 100 }).items.filter(
      (job) => job.status === 'queued' || job.status === 'running',
    ).length;

    return {
      version: APP_VERSION,
      environment: env.ENVIRONMENT,
      engine: {
        mode: env.ENGINE_MODE,
        ok: isMock,
        isMock,
        note: isMock
          ? 'Modo simulado: os arquivos gerados são de teste e não devem ser entregues.'
          : 'Motor ComfyUI será conectado na Fase 3. Enquanto isso, use ENGINE_MODE=mock.',
      },
      comfy: {
        url: env.COMFY_URL,
        apiPrefix: env.COMFY_API_PREFIX,
        ok: false,
        phase: 'Fase 3',
        note: 'A conexão com o ComfyUI (HTTP + WebSocket) ainda não foi implementada nesta versão.',
      },
      catalog,
      ffmpeg: {
        available: ffmpeg.available,
        version: ffmpeg.version,
        drawtext: ffmpeg.drawtext,
        path: ffmpeg.path,
      },
      llm: {
        mode: env.LLM_MODE,
        baseUrl: env.LLM_BASE_URL,
        model: env.LLM_MODEL,
      },
      qa: { mode: env.QA_MODE },
      storage: {
        dir: storageRoot(),
        dataFile: dataFilePath() === ':memory:' ? ':memory:' : env.DATA_FILE,
      },
      queue: {
        active,
        maxConcurrent: env.MAX_CONCURRENT_JOBS,
        workerEnabled: env.WORKER_ENABLED,
        pollMs: env.WORKER_POLL_MS,
      },
      limits: {
        uploadMaxImageMb: env.UPLOAD_MAX_IMAGE_MB,
        queueMaxActivePerUser: env.QUEUE_MAX_ACTIVE_PER_USER,
      },
    };
  }
}
