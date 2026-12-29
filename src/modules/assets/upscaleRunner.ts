import { existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { v4 as uuidv4 } from 'uuid';
import { ApiError } from '../../exceptions/ApiError.ts';
import { assetMediaKind } from '../../enums/asset.ts';
import { getFfmpegInfo, runFfmpeg } from '../../helpers/ffmpeg.ts';
import { absolutePathOf, fileUrl, ingestFile, removeWorkDir, workDirForJob } from '../../providers/storage/local.ts';
import { RunCancelledError } from '../../providers/engine/types.ts';
import AssetRepository from './assetRepository.ts';
import JobRepository from '../jobs/jobRepository.ts';
import { getRealesrganInfo, runRealesrgan } from './realesrgan.ts';
import type { AssetMeta, AssetRecord } from '../../types/asset.ts';
import type { JobRecord } from '../../types/job.ts';

// ============================================================================
// upscaleRunner — executa o job `asset_upscale` (upscale de imagem/vídeo 2×/4×
// com ffmpeg + filtro lanczos, re-encode H.264 quando vídeo) e cria um novo
// asset `upscaled` na biblioteca, sem alterar o original.
// ============================================================================

function nowIso(): string {
  return new Date().toISOString();
}

function cancelled(jobId: string): boolean {
  return Boolean(JobRepository.getOneById(jobId)?.cancelRequested);
}

async function probeDimensions(absolutePath: string): Promise<{ width: number; height: number } | null> {
  try {
    const result = await runFfmpeg(['-hide_banner', '-i', absolutePath], { timeoutMs: 15_000 });
    const streamLine = result.stderr.split(/\r?\n/).find((line) => /Stream #.*Video:/.test(line)) ?? result.stderr;
    const match = /,\s*(\d{2,5})x(\d{2,5})(?:[\s,\[])/.exec(streamLine) ?? /(\d{2,5})x(\d{2,5})/.exec(result.stderr);
    if (!match) return null;
    const width = Number(match[1]);
    const height = Number(match[2]);
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return null;
    return { width, height };
  } catch {
    return null;
  }
}

function baseName(originalName: string | null, fallback: string): string {
  const raw = (originalName ?? fallback).replace(/\.[a-z0-9]{1,5}$/i, '').trim();
  return raw || fallback;
}

export async function runAssetUpscaleJob(job: JobRecord): Promise<void> {
  const assetId = String(job.params['assetId'] ?? '');
  const factorRaw = Number(job.params['factor'] ?? 2);
  const factor = factorRaw === 4 ? 4 : 2;
  const asset = assetId ? AssetRepository.getOneById(assetId) : null;
  if (!asset || asset.deletedAt) {
    const finishedAt = nowIso();
    JobRepository.update(job.jobId, {
      status: 'failed',
      error: { code: 'NOT_FOUND', message: 'Asset não encontrado para ampliar.' },
      currentStep: 'Falhou',
      finishedAt,
      lockKey: null,
      workerId: null,
      heartbeatAt: null,
    });
    return;
  }

  const startedMs = Date.now();
  JobRepository.update(job.jobId, { status: 'running', startedAt: nowIso(), progress: 10, currentStep: 'Preparando ampliação…' });
  JobRepository.appendLog(job.jobId, { at: nowIso(), level: 'info', message: `Ampliação ${factor}× iniciada (${asset.kind}).` });

  const heartbeat = setInterval(() => {
    try {
      JobRepository.heartbeat(job.jobId);
    } catch {
      /* não interrompe por falha de heartbeat */
    }
  }, 15_000);

  const workDir = await workDirForJob(job.jobId);
  try {
    const mediaKind = assetMediaKind(asset.kind, asset.mime);
    if (mediaKind === 'audio' || (mediaKind !== 'image' && mediaKind !== 'video')) {
      throw new ApiError(400, 'UNSUPPORTED_MEDIA', 'Ampliação (upscale) só funciona para imagem ou vídeo.');
    }
    if (asset.mime === 'image/svg+xml') {
      throw new ApiError(400, 'UNSUPPORTED_MEDIA', 'Imagens SVG (simuladas) não podem ser ampliadas — gere uma imagem real em PNG/JPG.');
    }
    const ffmpeg = getFfmpegInfo();
    if (!ffmpeg.available) {
      throw new ApiError(503, 'FFMPEG_UNAVAILABLE', 'O ffmpeg não foi encontrado — ele é necessário para ampliar imagens/vídeos. Instale o ffmpeg ou ajuste FFMPEG_PATH no .env.');
    }
    const absolute = absolutePathOf(asset.filename);
    const sourceDims = await probeDimensions(absolute);
    const isVideo = mediaKind === 'video';
    const outputPath = path.join(workDir, isVideo ? 'upscaled.mp4' : 'upscaled.png');
    const engineRaw = String(job.params['engine'] ?? 'auto');
    const engine = engineRaw === 'realesrgan' || engineRaw === 'lanczos' ? engineRaw : 'auto';
    const reale = getRealesrganInfo();

    // --- upscale neural de imagens (Real-ESRGAN ncnn, opcional) ------------------
    let usedRealesrgan = false;
    let usedRealeModel: string | null = null;
    const wantsRealesrgan = !isVideo && engine !== 'lanczos';
    if (wantsRealesrgan) {
      if (!reale.available) {
        if (engine === 'realesrgan') {
          throw new ApiError(503, 'ENGINE_UNAVAILABLE', `Real-ESRGAN não está disponível: ${reale.reason}`);
        }
        JobRepository.appendLog(job.jobId, { at: nowIso(), level: 'warn', message: `Real-ESRGAN indisponível (${reale.reason}) — usando ffmpeg/lanczos.` });
      } else {
        JobRepository.update(job.jobId, { progress: 30, currentStep: `Ampliando ${factor}× com Real-ESRGAN (${reale.model})…` });
        let realeResult: Awaited<ReturnType<typeof runRealesrgan>> | null = null;
        let spawnError: string | null = null;
        try {
          realeResult = await runRealesrgan({ inputPath: absolute, outputPath, scale: factor, timeoutMs: 600_000, shouldCancel: async () => cancelled(job.jobId) });
        } catch (error) {
          spawnError = error instanceof Error ? error.message : 'erro ao iniciar o executável';
        }
        if (realeResult?.cancelled) throw new RunCancelledError();
        if (!spawnError && realeResult?.ok && existsSync(outputPath)) {
          usedRealesrgan = true;
          usedRealeModel = reale.model;
        } else {
          const tail = spawnError ?? (realeResult?.stderr.trim().split(/\r?\n/).slice(-2).join(' | ') || 'sem detalhe');
          if (engine === 'realesrgan') {
            throw new ApiError(500, 'ENGINE_UNAVAILABLE', `O Real-ESRGAN não conseguiu ampliar a imagem. Detalhe: ${tail}`);
          }
          await rm(outputPath, { force: true }).catch(() => undefined);
          JobRepository.appendLog(job.jobId, { at: nowIso(), level: 'warn', message: `Real-ESRGAN falhou (${tail}) — usando ffmpeg/lanczos como fallback.` });
        }
      }
    }

    // --- upscale clássico ffmpeg/lanczos (imagens e vídeos) ----------------------
    if (!usedRealesrgan) {
      const scale = `scale=iw*${factor}:ih*${factor}:flags=lanczos`;
      const baseArgs = ['-y', '-hide_banner', '-loglevel', 'error', '-i', absolute, '-vf', scale];
      const videoArgs = (audioMode: 'copy' | 'aac') => [
        ...baseArgs,
        '-c:v',
        'libx264',
        '-preset',
        'veryfast',
        '-crf',
        '20',
        '-pix_fmt',
        'yuv420p',
        ...(audioMode === 'copy' ? ['-c:a', 'copy'] : ['-c:a', 'aac', '-b:a', '160k']),
        '-movflags',
        '+faststart',
        outputPath,
      ];
      JobRepository.update(job.jobId, { progress: 30, currentStep: `Ampliando ${factor}× com ffmpeg (lanczos)…` });
      let result;
      if (isVideo) {
        result = await runFfmpeg(videoArgs('copy'), { timeoutMs: 900_000, shouldCancel: async () => cancelled(job.jobId) });
        if (!result.cancelled && result.code !== 0) {
          // Container/codec de áudio incompatível com MP4 (ex.: PCM em MOV) → reencoda áudio em AAC.
          result = await runFfmpeg(videoArgs('aac'), { timeoutMs: 900_000, shouldCancel: async () => cancelled(job.jobId) });
        }
      } else {
        result = await runFfmpeg([...baseArgs, '-frames:v', '1', outputPath], { timeoutMs: 120_000, shouldCancel: async () => cancelled(job.jobId) });
      }
      if (result.cancelled) throw new RunCancelledError();
      if (result.code !== 0) {
        const tail = result.stderr.trim().split(/\r?\n/).slice(-2).join(' | ');
        throw new ApiError(500, 'ENGINE_UNAVAILABLE', `O ffmpeg não conseguiu ampliar o arquivo.${tail ? ` Detalhe: ${tail}` : ''}`);
      }
    }

    JobRepository.update(job.jobId, { progress: 85, currentStep: 'Salvando o arquivo ampliado…' });
    const newAssetId = uuidv4();
    const ext = isVideo ? 'mp4' : 'png';
    const relative = `assets/local/upscaled/${newAssetId}.${ext}`;
    const { bytes } = await ingestFile(outputPath, relative);
    const now = nowIso();
    const elapsedSec = Math.round((Date.now() - startedMs) / 100) / 10;
    const width = sourceDims ? sourceDims.width * factor : undefined;
    const height = sourceDims ? sourceDims.height * factor : undefined;
    const label = baseName(asset.originalName ?? (typeof asset.meta.prompt === 'string' ? asset.meta.prompt : null), asset.kind);
    const meta: AssetMeta = {
      mock: false,
      provider: usedRealesrgan ? 'realesrgan' : 'ffmpeg',
      modelId: usedRealesrgan ? 'realesrgan' : 'upscaler',
      mode: 'upscale',
      prompt: `${label} (${factor}×)`,
      ...(width !== undefined ? { width } : asset.meta.width !== undefined ? { width: Number(asset.meta.width) * factor } : {}),
      ...(height !== undefined ? { height } : asset.meta.height !== undefined ? { height: Number(asset.meta.height) * factor } : {}),
      ...(typeof asset.meta.durationSec === 'number' ? { durationSec: asset.meta.durationSec } : {}),
      ...(typeof asset.meta.fps === 'number' ? { fps: asset.meta.fps } : {}),
      elapsedSec,
      params: {
        upscaleFactor: factor,
        sourceAssetId: asset.assetId,
        mediaKind,
        engine: usedRealesrgan ? 'realesrgan' : 'lanczos',
        model: usedRealeModel,
      },
    };
    const record: AssetRecord = {
      assetId: newAssetId,
      userId: asset.userId,
      projectId: null,
      sceneId: null,
      generationId: null,
      kind: 'upscaled',
      filename: relative,
      originalName: `${label}-${factor}x.${ext}`,
      mime: isVideo ? 'video/mp4' : 'image/png',
      bytes,
      url: fileUrl(relative),
      meta,
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
      version: 1,
    };
    AssetRepository.create(record);
    JobRepository.update(job.jobId, {
      status: 'done',
      progress: 100,
      currentStep: 'Ampliação concluída',
      result: {
        assetId: newAssetId,
        factor,
        engine: usedRealesrgan ? 'realesrgan' : 'lanczos',
        ...(usedRealesrgan ? { model: usedRealeModel } : {}),
        ...(width !== undefined ? { width } : {}),
        ...(height !== undefined ? { height } : {}),
      },
      finishedAt: now,
      lockKey: null,
      workerId: null,
      heartbeatAt: null,
    });
    JobRepository.appendLog(job.jobId, {
      at: now,
      level: 'info',
      message: `Ampliado ${factor}× em ${elapsedSec}s — ${width ?? '?'}x${height ?? '?'} (${usedRealesrgan ? `Real-ESRGAN ${usedRealeModel}` : isVideo ? 'MP4 H.264' : 'PNG'}).`,
    });
  } catch (error) {
    const finishedAt = nowIso();
    if (error instanceof RunCancelledError || cancelled(job.jobId) || (error instanceof Error && error.message === 'CANCELLED')) {
      JobRepository.update(job.jobId, { status: 'cancelled', currentStep: 'Cancelado', finishedAt, lockKey: null, workerId: null, heartbeatAt: null });
      JobRepository.appendLog(job.jobId, { at: finishedAt, level: 'warn', message: 'Ampliação cancelada.' });
      return;
    }
    const apiError = error instanceof ApiError ? error : null;
    const jobError = { code: apiError?.code ?? 'ENGINE_UNAVAILABLE', message: apiError?.message ?? 'Falha inesperada ao ampliar o arquivo.' };
    if (!apiError) console.error('[upscale] erro inesperado:', error);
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
