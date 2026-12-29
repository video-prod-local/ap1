import os from 'node:os';
import { env } from '../../config/env.ts';
import { APP_VERSION, LOCAL_USER_ID } from '../../constants/localUser.ts';
import { getFfmpegInfo } from '../../helpers/ffmpeg.ts';
import { contextRoot, dataFilePath, hubBaseUrls, modelsRoot, storageRoot } from '../../helpers/paths.ts';
import { getModels } from '../../catalog/loader.ts';
import { isModelInstalled } from '../../catalog/plan.ts';
import { runtimePool } from '../../providers/engine/runtimePool.ts';
import { getRealesrganInfo } from '../assets/realesrgan.ts';
import CatalogService from '../catalog/catalogService.ts';
import JobRepository from '../jobs/jobRepository.ts';

// ============================================================================
// EngineService — status do motor, catálogo, runtime local, Hub de modelos,
// FFmpeg, fila e storage para a página Motor. Nunca expõe segredos.
// ============================================================================

const GB_BYTES = 1024 ** 3;

export default class EngineService {
  /** Auto-Tune (inspirado no Maestro): sugestões iniciais conforme GPU/RAM/CPU. */
  static autotune() {
    const vram = env.RUNTIME_GPU_VRAM_GB;
    const ramTotalGb = Math.round((os.totalmem() / GB_BYTES) * 10) / 10;
    const ramAvailGb = Math.round((os.freemem() / GB_BYTES) * 10) / 10;
    const cpuCores = os.cpus()?.length ?? 1;

    let quantization: 'auto' | '8' | '4' = 'auto';
    let videoDurationSec = 4;
    let note = '';
    if (vram <= 0) {
      quantization = '8';
      videoDurationSec = 2;
      note = 'VRAM desconhecida (RUNTIME_GPU_VRAM_GB=0): comece com 8 bits e vídeos de 2 s para testar.';
    } else if (vram >= 7) {
      quantization = 'auto';
      videoDurationSec = 4;
      note = `GPU com ${vram} GB: o plano usa até ${env.RUNTIME_VRAM_TARGET_PERCENT}% da VRAM (~${Math.round(vram * env.RUNTIME_VRAM_TARGET_PERCENT) / 100} GB) — modelos maiores (ex.: SDXL ~6,9 GB) entram automaticamente em 8 bits; SD 1.5 fica em 16 bits; vídeo AnimateDiff de 4 s (~2 trechos de 2 s).`;
    } else if (vram >= 5) {
      quantization = '8';
      videoDurationSec = 4;
      note = `GPU com ${vram} GB: use 8 bits (visualmente ≈ 16 bits) e RAM como apoio; vídeo de 4 s.`;
    } else if (vram >= 3.5) {
      quantization = '8';
      videoDurationSec = 2;
      note = `GPU com ${vram} GB: 8 bits + offload parcial; mantenha vídeos em 2 s.`;
    } else {
      quantization = '4';
      videoDurationSec = 2;
      note = `GPU com ${vram} GB: 4 bits (experimental) ou RAM; prefira vídeos de 2 s / resoluções menores.`;
    }
    if (ramTotalGb > 0 && ramTotalGb < 10) {
      videoDurationSec = Math.min(videoDurationSec, 2);
      note += ' RAM total < 10 GB: evite trechos longos de vídeo ou carregar vários modelos ao mesmo tempo.';
    }
    return {
      hardware: {
        vramBudgetGb: vram,
        vramTargetPercent: env.RUNTIME_VRAM_TARGET_PERCENT,
        ramTotalGb,
        ramAvailGb,
        cpuCores,
        platform: process.platform,
        device: env.RUNTIME_DEVICE,
        engineMode: env.ENGINE_MODE,
      },
      suggestions: {
        quantization,
        videoDurationSec,
        videoResolution: '480p',
        audioModel: 'piper-pt-br',
        audioModelQuality: 'kokoro-pt-br',
        visionModel: env.VLM_MODEL,
        speechModel: env.STT_MODEL,
        contextTokens: env.RUNTIME_CONTEXT_TOKENS,
      },
      note,
    };
  }

  static status() {
    const ffmpeg = getFfmpegInfo();
    const catalog = CatalogService.status();
    const isMock = env.ENGINE_MODE === 'mock';
    const active = JobRepository.listForUser(LOCAL_USER_ID, { limit: 100 }).items.filter(
      (job) => job.status === 'queued' || job.status === 'running',
    ).length;

    // Resumo do Hub sem acessar a internet (só checa arquivos no disco).
    const installable = getModels().filter((model) => Boolean(model.install));
    const installedModels = installable.filter((model) => isModelInstalled(model)).map((model) => model.id);

    return {
      version: APP_VERSION,
      environment: env.ENVIRONMENT,
      engine: {
        mode: env.ENGINE_MODE,
        ok: isMock || installedModels.length > 0,
        isMock,
        note: isMock
          ? 'Modo simulado: os arquivos gerados são de teste e não devem ser entregues.'
          : installedModels.length === 0
            ? 'Modo local: instale um modelo no Hub (aba abaixo) para gerar de verdade. Modelos marcados “Simulado” continuam disponíveis como rascunho.'
            : 'Modo local: a geração real roda no seu computador pelo runtime próprio (os modelos “Simulado” seguem como rascunho/teste).',
      },
      runtime: {
        engineMode: env.ENGINE_MODE,
        python: env.RUNTIME_PYTHON,
        script: env.RUNTIME_SCRIPT,
        audioScript: env.RUNTIME_AUDIO_SCRIPT,
        libsDir: env.RUNTIME_LIBS_DIR,
        device: env.RUNTIME_DEVICE,
        timeoutSec: Math.round(env.RUNTIME_TIMEOUT_MS / 1000),
        modelsDir: env.MODELS_DIR,
        installedModels,
        // Lógica de memória estilo LM Studio: GPU → GPU parcial → GPU em blocos → RAM,
        // com quantização 16/8/4/2/1 bits e contexto em arquivo (não em memória).
        vramBudgetGb: env.RUNTIME_GPU_VRAM_GB,
        vramTargetPercent: env.RUNTIME_VRAM_TARGET_PERCENT,
        contextTokens: env.RUNTIME_CONTEXT_TOKENS,
        contextDir: contextRoot(),
        forceTier: env.RUNTIME_FORCE_TIER || null,
        // Modelos carregados (estilo LM Studio): pipeline residente na memória,
        // vários modelos ao mesmo tempo se couberem, descarregamento por ociosidade.
        poolEnabled: env.RUNTIME_POOL_ENABLED,
        idleUnloadSec: Math.round(env.RUNTIME_IDLE_UNLOAD_MS / 1000),
        loadedModels: runtimePool.list().map((loaded) => loaded.modelId),
        memoryNote:
          `Carregamento estilo LM Studio: o plano usa até ${env.RUNTIME_VRAM_TARGET_PERCENT}% da VRAM (${env.RUNTIME_GPU_VRAM_GB > 0 ? Math.round(env.RUNTIME_GPU_VRAM_GB * env.RUNTIME_VRAM_TARGET_PERCENT) / 100 + ' GB' : 'alvo'} com RUNTIME_GPU_VRAM_GB=${env.RUNTIME_GPU_VRAM_GB}) e tenta GPU inteira, depois GPU parcial (VAE na CPU), GPU em blocos do UNet (streaming CPU↔GPU) e por fim RAM/CPU, reduzindo os bits (16 → 8 → 4 → 2 → 1) para caber — modelos maiores (ex.: SDXL ~6,9 GB) entram automaticamente em 8 bits. O contexto fica em arquivo (storage/context), não em memória; só avisa “não foi possível carregar” quando nenhum plano couber.`,
      },
      hub: {
        baseUrl: hubBaseUrls()[0] ?? env.MODEL_HUB_BASE_URL,
        mirrorUrl: env.MODEL_HUB_MIRROR_URL || null,
        modelsDir: env.MODELS_DIR,
        modelsRoot: modelsRoot(),
        total: installable.length,
        installed: installedModels.length,
        note: 'O download acontece só quando você clica em Instalar, direto do repositório público. Depois de instalado, gerar não usa internet.',
      },
      catalog,
      ffmpeg: {
        available: ffmpeg.available,
        version: ffmpeg.version,
        drawtext: ffmpeg.drawtext,
        path: ffmpeg.path,
      },
      llm: { mode: env.LLM_MODE, model: env.LLM_MODEL, script: env.RUNTIME_LLM_SCRIPT },
      qa: { mode: env.QA_MODE, model: env.LLM_MODEL },
      vlm: { model: env.VLM_MODEL, script: env.RUNTIME_VLM_SCRIPT, maxFrames: env.REFERENCE_MAX_FRAMES },
      stt: { model: env.STT_MODEL, script: env.RUNTIME_STT_SCRIPT },
      upscaler: { realesrgan: getRealesrganInfo(), fallback: 'ffmpeg lanczos' },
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
        uploadMaxVideoMb: env.UPLOAD_MAX_VIDEO_MB,
        queueMaxActivePerUser: env.QUEUE_MAX_ACTIVE_PER_USER,
      },
    };
  }
}
