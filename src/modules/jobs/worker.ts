import { randomBytes } from 'node:crypto';
import { env } from '../../config/env.ts';
import { runGenerationJob } from '../engine/generationRunner.ts';
import { runProjectJob } from '../projects/projectRunner.ts';
import ProjectRepository from '../projects/projectRepository.ts';
import { runModelInstallJob } from '../hub/installRunner.ts';
import { runEditorExportJob } from '../editor/editorRunner.ts';
import { runAssetUpscaleJob } from '../assets/upscaleRunner.ts';
import JobRepository from './jobRepository.ts';
import { syncOrphanGeneration } from './jobService.ts';
import type { JobRecord } from '../../types/job.ts';

// ============================================================================
// Worker embutido — fila em arquivo JSON, 1 job por vez (MAX_CONCURRENT_JOBS),
// claim FIFO atômico, heartbeat, recuperação de órfãos e retry limitado.
// ============================================================================

const WORKER_ID = `worker-${process.pid}-${randomBytes(3).toString('hex')}`;
let timer: NodeJS.Timeout | null = null;
let running = false;
let active = 0;

function nowIso(): string {
  return new Date().toISOString();
}

/** Recupera jobs que ficaram `running` de um processo anterior (worker caiu/fechou). */
export function recoverOrphanedJobs(): number {
  // App de processo único: no boot, todo job `running` é órfão do processo anterior.
  const changed = JobRepository.recoverOrphans(env.WORKER_ORPHAN_MS, true);
  for (const job of changed) {
    syncOrphanGeneration(job);
    if (job.projectId && job.status === 'failed') {
      const project = ProjectRepository.getOneById(job.projectId);
      if (project && project.status !== 'completed') ProjectRepository.update(project.projectId, { status: 'in_progress' });
    }
    JobRepository.appendLog(job.jobId, {
      at: nowIso(),
      level: 'warn',
      message: job.status === 'queued' ? 'Job órfão recuperado — voltará para a fila.' : 'Job órfão encerrado como falho (WORKER_LOST).',
    });
  }
  return changed.length;
}

async function processJob(job: JobRecord): Promise<void> {
  if (job.type === 'generation') {
    await runGenerationJob(job);
    return;
  }
  if (job.type === 'workflow' || job.type === 'scene') {
    await runProjectJob(job);
    return;
  }
  if (job.type === 'model_install') {
    await runModelInstallJob(job);
    return;
  }
  if (job.type === 'editor_export') {
    await runEditorExportJob(job);
    return;
  }
  if (job.type === 'asset_upscale') {
    await runAssetUpscaleJob(job);
    return;
  }
  const finishedAt = nowIso();
  JobRepository.update(job.jobId, {
    status: 'failed',
    error: { code: 'ENGINE_UNAVAILABLE', message: `Tipo de job "${String(job.type)}" não suportado.` },
    finishedAt,
    lockKey: null,
    workerId: null,
    heartbeatAt: null,
  });
}

/** Tenta reivindicar e executar UM job. Retorna true se havia job para rodar. */
export async function runWorkerOnce(): Promise<boolean> {
  if (active >= env.MAX_CONCURRENT_JOBS) return false;
  const job = JobRepository.claimNext(WORKER_ID);
  if (!job) return false;
  active++;
  try {
    await processJob(job);
  } catch (error) {
    console.error('[worker] erro inesperado ao processar job:', error);
  } finally {
    active--;
  }
  return true;
}

/** Processa toda a fila atual de forma sequencial (usado nos testes). */
export async function drainQueue(maxJobs = 50): Promise<number> {
  let processed = 0;
  while (processed < maxJobs) {
    const didRun = await runWorkerOnce();
    if (!didRun) break;
    processed++;
  }
  return processed;
}

export function startWorker(): void {
  if (timer) return;
  const recovered = recoverOrphanedJobs();
  if (recovered > 0) console.log(`[worker] ${recovered} job(s) órfão(s) recuperado(s).`);
  running = true;

  const tick = async (): Promise<void> => {
    if (!running) return;
    try {
      while (running && active < env.MAX_CONCURRENT_JOBS) {
        const didRun = await runWorkerOnce();
        if (!didRun) break;
      }
    } catch (error) {
      console.error('[worker] erro no loop da fila:', error);
    }
    if (running) {
      timer = setTimeout(() => void tick(), env.WORKER_POLL_MS);
      timer.unref?.();
    }
  };
  void tick();
}

export function stopWorker(): void {
  running = false;
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
}

export function isWorkerRunning(): boolean {
  return running;
}
