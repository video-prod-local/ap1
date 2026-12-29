import { spawn, spawnSync } from 'node:child_process';
import { env } from '../config/env.ts';

// ============================================================================
// FFmpeg — detecção e execução via spawn (array de args, nunca shell).
// ============================================================================

export interface FfmpegInfo {
  available: boolean;
  path: string;
  version: string | null;
  drawtext: boolean;
}

let cached: { at: number; info: FfmpegInfo } | null = null;
const CACHE_TTL_MS = 30_000;

function probe(path: string): FfmpegInfo {
  try {
    const versionRun = spawnSync(path, ['-hide_banner', '-version'], { encoding: 'utf-8', timeout: 8000, windowsHide: true });
    if (versionRun.error || versionRun.status !== 0) {
      return { available: false, path, version: null, drawtext: false };
    }
    const firstLine = (versionRun.stdout || '').split(/\r?\n/)[0] ?? '';
    const match = firstLine.match(/ffmpeg version (\S+)/i);
    const version = match?.[1] ?? firstLine.trim() ?? null;
    let drawtext = false;
    try {
      const filtersRun = spawnSync(path, ['-hide_banner', '-filters'], { encoding: 'utf-8', timeout: 8000, windowsHide: true });
      drawtext = filtersRun.status === 0 && /\bdrawtext\b/.test(filtersRun.stdout || '');
    } catch {
      drawtext = false;
    }
    return { available: true, path, version, drawtext };
  } catch {
    return { available: false, path, version: null, drawtext: false };
  }
}

export function getFfmpegInfo(force = false): FfmpegInfo {
  const now = Date.now();
  if (!force && cached && now - cached.at < CACHE_TTL_MS) return cached.info;
  const info = probe(env.FFMPEG_PATH);
  cached = { at: now, info };
  return info;
}

export interface RunFfmpegResult {
  code: number | null;
  stderr: string;
  cancelled: boolean;
}

/** Executa ffmpeg com timeout e cancelamento cooperativo (mata o processo). */
export function runFfmpeg(
  args: string[],
  options: { timeoutMs?: number; shouldCancel?: () => Promise<boolean> | boolean } = {},
): Promise<RunFfmpegResult> {
  const timeoutMs = options.timeoutMs ?? env.FFMPEG_TIMEOUT_MS;
  return new Promise((resolve, reject) => {
    const child = spawn(env.FFMPEG_PATH, args, { windowsHide: true });
    let stderr = '';
    let settled = false;
    let cancelled = false;

    const finish = (result: RunFfmpegResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearInterval(cancelPoll);
      resolve(result);
    };

    const timer = setTimeout(() => {
      if (settled) return;
      child.kill('SIGKILL');
      stderr += '\n[ffmpeg] timeout';
    }, timeoutMs);

    const cancelPoll = setInterval(() => {
      if (settled || cancelled || !options.shouldCancel) return;
      void Promise.resolve(options.shouldCancel())
        .then((should) => {
          if (should && !settled && !cancelled) {
            cancelled = true;
            child.kill('SIGKILL');
          }
        })
        .catch(() => undefined);
    }, 200);

    child.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length < 16_000) stderr += chunk.toString('utf-8');
    });
    child.on('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearInterval(cancelPoll);
      reject(error);
    });
    child.on('close', (code) => finish({ code, stderr, cancelled }));
  });
}
