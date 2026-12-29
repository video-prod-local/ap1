import path from 'node:path';
import { v4 as uuidv4 } from 'uuid';
import { ApiError } from '../../exceptions/ApiError.ts';
import { absolutePathOf, fileUrl, ingestFile, removeWorkDir, workDirForJob } from '../../providers/storage/local.ts';
import { RunCancelledError } from '../../providers/engine/types.ts';
import AssetRepository from '../assets/assetRepository.ts';
import JobRepository from '../jobs/jobRepository.ts';
import EditorRepository from './editorRepository.ts';
import EditorService from './editorService.ts';
import { composeEditorVideo } from './editorComposer.ts';
import type { AssetMeta, AssetRecord } from '../../types/asset.ts';
import type { JobRecord } from '../../types/job.ts';

// ============================================================================
// editorRunner — executa o job `editor_export` no worker: compõe a timeline
// com ffmpeg (editorComposer), guarda o MP4 na biblioteca como asset `export`
// e atualiza `exportAssetId` do projeto do Editor.
// ============================================================================

function nowIso(): string {
  return new Date().toISOString();
}

function cancelled(jobId: string): boolean {
  return Boolean(JobRepository.getOneById(jobId)?.cancelRequested);
}

export async function runEditorExportJob(job: JobRecord): Promise<void> {
  const editorProjectId = String(job.params['editorProjectId'] ?? '');
  const project = editorProjectId ? EditorRepository.getOneById(editorProjectId) : null;
  if (!project || project.deletedAt) {
    const finishedAt = nowIso();
    JobRepository.update(job.jobId, {
      status: 'failed',
      error: { code: 'NOT_FOUND', message: 'Projeto do Editor não encontrado.' },
      currentStep: 'Falhou',
      finishedAt,
      lockKey: null,
      workerId: null,
      heartbeatAt: null,
    });
    return;
  }

  const startedMs = Date.now();
  JobRepository.update(job.jobId, {
    status: 'running',
    startedAt: nowIso(),
    progress: 5,
    currentStep: 'Preparando exportação…',
  });
  JobRepository.appendLog(job.jobId, { at: nowIso(), level: 'info', message: `Exportação iniciada (projeto "${project.name}").` });

  const heartbeat = setInterval(() => {
    try {
      JobRepository.heartbeat(job.jobId);
    } catch {
      /* não interrompe a exportação por falha de heartbeat */
    }
  }, 15_000);

  const workDir = await workDirForJob(job.jobId);
  try {
    const assetPaths: Record<string, string> = {};
    for (const clip of project.clips) {
      if (!clip.assetId) continue;
      const asset = AssetRepository.getOneById(clip.assetId);
      if (asset && !asset.deletedAt) assetPaths[clip.assetId] = absolutePathOf(asset.filename);
    }
    JobRepository.update(job.jobId, { progress: 25, currentStep: 'Montando a timeline com ffmpeg…' });
    const outputPath = path.join(workDir, 'editor-export.mp4');
    const result = await composeEditorVideo({
      project,
      assetPaths,
      outputPath,
      shouldCancel: async () => cancelled(job.jobId),
    });
    if (cancelled(job.jobId)) throw new RunCancelledError();

    JobRepository.update(job.jobId, { progress: 85, currentStep: 'Salvando o vídeo exportado…' });
    const assetId = uuidv4();
    const relative = `assets/local/editors/${project.editorProjectId}/${assetId}.mp4`;
    const { bytes } = await ingestFile(outputPath, relative);
    const now = nowIso();
    const elapsedSec = Math.round((Date.now() - startedMs) / 100) / 10;
    const meta: AssetMeta = {
      mock: false,
      provider: 'ffmpeg',
      modelId: 'editor',
      mode: 'editor_export',
      prompt: project.name,
      width: result.width,
      height: result.height,
      durationSec: result.durationSec,
      fps: result.fps,
      elapsedSec,
      params: {
        editorProjectId: project.editorProjectId,
        clips: result.clipsUsed,
        texts: result.texts,
        subtitles: result.subtitles,
        hasAudio: result.hasAudio,
      },
    };
    const record: AssetRecord = {
      assetId,
      userId: project.userId,
      projectId: null,
      sceneId: null,
      generationId: null,
      kind: 'export',
      filename: relative,
      originalName: `${project.name}.mp4`,
      mime: 'video/mp4',
      bytes,
      url: fileUrl(relative),
      meta,
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
      version: 1,
    };
    AssetRepository.create(record);
    EditorService.setExportAsset(project.editorProjectId, assetId);
    JobRepository.update(job.jobId, {
      status: 'done',
      progress: 100,
      currentStep: 'Exportação concluída',
      result: { exportAssetId: assetId, durationSec: result.durationSec, width: result.width, height: result.height },
      finishedAt: now,
      lockKey: null,
      workerId: null,
      heartbeatAt: null,
    });
    JobRepository.appendLog(job.jobId, {
      at: now,
      level: 'info',
      message: `Exportado em ${elapsedSec}s — ${result.width}x${result.height}, ${result.fps} fps, ${result.durationSec}s${result.subtitles > 0 ? `, ${result.subtitles} legenda(s)` : ''}.`,
    });
  } catch (error) {
    const finishedAt = nowIso();
    if (error instanceof RunCancelledError || cancelled(job.jobId) || (error instanceof Error && error.message === 'CANCELLED')) {
      JobRepository.update(job.jobId, {
        status: 'cancelled',
        currentStep: 'Cancelado',
        finishedAt,
        lockKey: null,
        workerId: null,
        heartbeatAt: null,
      });
      JobRepository.appendLog(job.jobId, { at: finishedAt, level: 'warn', message: 'Exportação cancelada.' });
      return;
    }
    const apiError = error instanceof ApiError ? error : null;
    const jobError = {
      code: apiError?.code ?? 'ENGINE_UNAVAILABLE',
      message: apiError?.message ?? 'Falha inesperada ao exportar o vídeo do Editor.',
    };
    if (!apiError) console.error('[editor] erro inesperado na exportação:', error);
    JobRepository.update(job.jobId, {
      status: 'failed',
      error: jobError,
      currentStep: 'Falhou',
      finishedAt,
      lockKey: null,
      workerId: null,
      heartbeatAt: null,
    });
    JobRepository.appendLog(job.jobId, { at: finishedAt, level: 'error', message: `${jobError.code}: ${jobError.message}` });
  } finally {
    clearInterval(heartbeat);
    await removeWorkDir(job.jobId);
  }
}
