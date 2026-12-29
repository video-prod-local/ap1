import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { env } from '../../config/env.ts';
import { ApiError } from '../../exceptions/ApiError.ts';
import { getFfmpegInfo, runFfmpeg } from '../../helpers/ffmpeg.ts';
import type { EngineOutput, EngineOutputFile, EngineProvider, EngineRunInput, ProviderCtx } from './types.ts';
import { RunCancelledError } from './types.ts';

// ============================================================================
// MockProvider — gera assets de teste SEM GPU:
//   • imagem: SVG com paleta derivada do prompt + selo "IMAGEM SIMULADA";
//   • vídeo:  MP4 real via ffmpeg (lavfi color ou imagem inicial + drawtext)
//             com selo "VÍDEO SIMULADO"; sem ffmpeg → FFMPEG_UNAVAILABLE.
// Progresso é simulado em ticks (MOCK_STEP_MS), sempre rotulado "Simulado".
// ============================================================================

function hashString(value: string): number {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function pickPalette(seedText: string): { bgA: string; bgB: string; accent: string; ink: string } {
  const palettes = [
    { bgA: '#1b1f3a', bgB: '#3b2a6b', accent: '#22d3ee', ink: '#f2f4f8' },
    { bgA: '#2a1633', bgB: '#7c2d5a', accent: '#fbbf24', ink: '#fff7ed' },
    { bgA: '#0f2a2a', bgB: '#155e63', accent: '#f472b6', ink: '#ecfeff' },
    { bgA: '#241b12', bgB: '#7c4a1e', accent: '#a7f3d0', ink: '#fffbeb' },
    { bgA: '#111827', bgB: '#1d4ed8', accent: '#f9a8d4', ink: '#eff6ff' },
  ] as const;
  const index = hashString(seedText) % palettes.length;
  return palettes[index] as { bgA: string; bgB: string; accent: string; ink: string };
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function wrapText(text: string, maxChars: number, maxLines: number): string[] {
  const words = text.replace(/\s+/g, ' ').trim().split(' ').filter(Boolean);
  const lines: string[] = [];
  let current = '';
  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word;
    if (candidate.length > maxChars && current) {
      lines.push(current);
      current = word;
      if (lines.length >= maxLines) break;
    } else {
      current = candidate;
    }
  }
  if (lines.length < maxLines && current) lines.push(current);
  if (lines.length === 0) lines.push('(sem prompt)');
  return lines;
}

function escapeDrawtext(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/:/g, '\\:')
    .replace(/'/g, "\\'")
    .replace(/%/g, '\\%')
    .replace(/[\r\n]+/g, ' ');
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function pause(ms: number, ctx: ProviderCtx): Promise<void> {
  const step = 40;
  let remaining = Math.max(0, ms);
  while (remaining > 0) {
    if (await ctx.shouldCancel()) throw new RunCancelledError();
    const chunk = Math.min(step, remaining);
    await sleep(chunk);
    remaining -= chunk;
  }
  if (await ctx.shouldCancel()) throw new RunCancelledError();
}

function clampPercent(value: number): number {
  return Math.max(0, Math.min(99, Math.round(value)));
}

async function buildSvg(input: EngineRunInput): Promise<{ svg: string; width: number; height: number }> {
  const width = input.resolved.width ?? 1024;
  const height = input.resolved.height ?? 576;
  const seed = typeof input.params['seed'] === 'number' ? input.params['seed'] : 0;
  const palette = pickPalette(`${input.prompt}:${seed}`);
  const lines = wrapText(input.prompt, Math.max(24, Math.floor(width / 26)), 4);
  const bodySize = Math.max(14, Math.round(Math.min(width, height) * 0.035));
  const badgeSize = Math.max(12, Math.round(Math.min(width, height) * 0.024));

  // Se houver imagem inicial, ela aparece como um "cartão" atrás do texto.
  let refLayer = '';
  const startMedia = input.media.find((item) => item.role === 'start_image');
  if (startMedia) {
    try {
      const bytes = await readFile(startMedia.absolutePath);
      if (bytes.length <= 12 * 1024 * 1024) {
        const b64 = bytes.toString('base64');
        const refW = Math.round(width * 0.62);
        const refH = Math.round(height * 0.58);
        const refX = width - refW - Math.round(width * 0.06);
        const refY = Math.round(height * 0.2);
        refLayer = `<g>
  <rect x="${refX - 8}" y="${refY - 8}" width="${refW + 16}" height="${refH + 16}" rx="18" fill="#000" opacity="0.35"/>
  <image href="data:${escapeXml(startMedia.mime)};base64,${b64}" x="${refX}" y="${refY}" width="${refW}" height="${refH}" preserveAspectRatio="xMidYMid meet" opacity="0.95"/>
  <text x="${refX}" y="${refY - 18}" font-family="Arial, sans-serif" font-size="${badgeSize}" fill="${palette.accent}">imagem inicial (referência)</text>
</g>`;
      }
    } catch {
      /* imagem de referência ilegível: segue sem ela */
    }
  }

  const textBlock = lines
    .map(
      (line, index) =>
        `<text x="${Math.round(width * 0.06)}" y="${Math.round(height * 0.34) + index * Math.round(bodySize * 1.45)}" font-family="Arial, Helvetica, sans-serif" font-size="${bodySize}" fill="${palette.ink}" opacity="0.95">${escapeXml(line)}</text>`,
    )
    .join('\n  ');

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="Imagem simulada">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="${palette.bgA}"/>
      <stop offset="100%" stop-color="${palette.bgB}"/>
    </linearGradient>
    <radialGradient id="glow" cx="78%" cy="18%" r="60%">
      <stop offset="0%" stop-color="${palette.accent}" stop-opacity="0.45"/>
      <stop offset="100%" stop-color="${palette.accent}" stop-opacity="0"/>
    </radialGradient>
  </defs>
  <rect width="${width}" height="${height}" fill="url(#bg)"/>
  <rect width="${width}" height="${height}" fill="url(#glow)"/>
  <circle cx="${Math.round(width * 0.16)}" cy="${Math.round(height * 0.82)}" r="${Math.round(Math.min(width, height) * 0.28)}" fill="${palette.accent}" opacity="0.12"/>
  ${refLayer}
  <rect x="${Math.round(width * 0.06)}" y="${Math.round(height * 0.08)}" width="${Math.round(width * 0.3)}" height="${Math.round(badgeSize * 2.1)}" rx="${Math.round(badgeSize)}" fill="#e6a23c" opacity="0.92"/>
  <text x="${Math.round(width * 0.075)}" y="${Math.round(height * 0.08) + Math.round(badgeSize * 1.45)}" font-family="Arial, Helvetica, sans-serif" font-weight="700" font-size="${badgeSize}" fill="#1b1408">IMAGEM SIMULADA</text>
  ${textBlock}
  <text x="${Math.round(width * 0.06)}" y="${height - Math.round(badgeSize * 2.4)}" font-family="monospace" font-size="${badgeSize}" fill="${palette.ink}" opacity="0.72">${escapeXml(`${input.model.id} · ${width}×${height} · seed ${seed} · mock`)}</text>
  <text x="${Math.round(width * 0.06)}" y="${height - Math.round(badgeSize * 0.9)}" font-family="Arial, Helvetica, sans-serif" font-size="${badgeSize}" fill="${palette.accent}" opacity="0.9">Arquivo de teste — não use como entrega final.</text>
</svg>`;

  return { svg, width, height };
}

const WINDOWS_FONT_CANDIDATES = ['C:/Windows/Fonts/arial.ttf', 'C:/Windows/Fonts/segoeui.ttf', 'C:/Windows/Fonts/verdana.ttf'];

function findFontFile(): string | null {
  if (process.platform !== 'win32') return null;
  for (const candidate of WINDOWS_FONT_CANDIDATES) {
    if (existsSync(candidate)) return candidate.replace(/\\/g, '/');
  }
  return null;
}

function buildVideoArgs(params: {
  width: number;
  height: number;
  fps: number;
  durationSec: number;
  startImagePath: string | null;
  fontFile: string | null;
  withText: boolean;
  outputPath: string;
  prompt: string;
  seed: number;
  modelId: string;
}): string[] {
  const { width, height, fps, durationSec, startImagePath, fontFile, withText, outputPath } = params;
  const filters: string[] = [];
  if (startImagePath) {
    filters.push(`scale=${width}:${height}:force_original_aspect_ratio=decrease`, `pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:color=0x101018`, `fps=${fps}`);
  }
  if (withText) {
    const font = fontFile ? `fontfile='${fontFile.replace(/:/g, '\\:')}':` : '';
    const titleSize = Math.max(20, Math.round(Math.min(width, height) * 0.075));
    const bodySize = Math.max(14, Math.round(Math.min(width, height) * 0.038));
    const smallSize = Math.max(11, Math.round(Math.min(width, height) * 0.026));
    const promptLine = escapeDrawtext(wrapText(params.prompt, 46, 1)[0] ?? '');
    const metaLine = escapeDrawtext(`${params.modelId} · ${width}x${height} · ${durationSec}s · seed ${params.seed}`);
    filters.push(
      `drawtext=${font}text='VÍDEO SIMULADO':fontcolor=white@0.95:fontsize=${titleSize}:box=1:boxcolor=0xe6a23c@0.9:boxborderw=${Math.round(titleSize * 0.35)}:x=${Math.round(width * 0.06)}:y=${Math.round(height * 0.1)}`,
      `drawtext=${font}text='${promptLine}':fontcolor=white@0.9:fontsize=${bodySize}:x=${Math.round(width * 0.06)}:y=${Math.round(height * 0.26)}`,
      `drawtext=${font}text='${metaLine}':fontcolor=cyan@0.8:fontsize=${smallSize}:x=${Math.round(width * 0.06)}:y=h-${Math.round(smallSize * 3)}`,
    );
  }

  const args: string[] = ['-y', '-hide_banner', '-loglevel', 'error'];
  if (startImagePath) {
    args.push('-loop', '1', '-t', String(durationSec), '-i', startImagePath);
  } else {
    args.push('-f', 'lavfi', '-i', `color=c=0x1b2240:s=${width}x${height}:r=${fps}:d=${durationSec}`);
  }
  const vf = startImagePath ? filters.join(',') : withText ? filters.join(',') : null;
  if (vf) args.push('-vf', vf);
  args.push(
    '-c:v',
    'libx264',
    '-preset',
    'veryfast',
    '-crf',
    '28',
    '-pix_fmt',
    'yuv420p',
    '-movflags',
    '+faststart',
    '-an',
    '-t',
    String(durationSec),
    outputPath,
  );
  return args;
}

export class MockProvider implements EngineProvider {
  readonly name = 'mock' as const;

  async run(input: EngineRunInput, ctx: ProviderCtx): Promise<EngineOutput> {
    if (input.kind === 'image') return this.runImage(input, ctx);
    if (input.kind === 'audio') return this.runAudio(input, ctx);
    return this.runVideo(input, ctx);
  }

  /** Áudio simulado: WAV PCM 16-bit mono com bipes de "fala" (não precisa de ffmpeg). */
  private async runAudio(input: EngineRunInput, ctx: ProviderCtx): Promise<EngineOutput> {
    const delay = env.MOCK_STEP_MS;
    const text = input.prompt.trim();
    const sampleRate = 22050;
    const durationSec = Math.max(1.5, Math.min(12, Math.round((1.2 + text.length * 0.035) * 10) / 10));
    const totalSamples = Math.floor(durationSec * sampleRate);
    const voice = typeof input.params['voice'] === 'string' ? input.params['voice'] : 'faber';
    const emotion = typeof input.params['emotion'] === 'string' ? input.params['emotion'] : 'neutro';
    const speed = typeof input.params['speed'] === 'number' ? input.params['speed'] : 1;

    ctx.onProgress({ percent: 4, estimated: true, stage: 'preparing', message: 'Preparando a narração simulada…' });
    await pause(delay, ctx);
    ctx.onProgress({ percent: 10, estimated: true, stage: 'loading', message: 'Carregando a voz simulada…' });
    await pause(delay, ctx);

    const ticks = 6;
    for (let i = 1; i <= ticks; i++) {
      const percent = clampPercent(12 + (i / ticks) * 72);
      ctx.onProgress({
        percent,
        estimated: true,
        stage: 'sampling',
        message: `Sintetizando narração simulada (${i}/${ticks})…`,
      });
      await pause(delay, ctx);
    }

    // Onda "falada" simulada: tons alternados por sílaba com envelope suave (marcada como Simulado no meta).
    const voicePitch = { faber: 180, cadu: 210, jeff: 150, edresson: 195, tugao: 170, simulada: 190 }[voice] ?? 190;
    const emotionPitch = { neutro: 1, alegre: 1.08, empolgado: 1.15, serio: 0.94, triste: 0.88, calmo: 0.92, suspense: 0.9, sussurro: 0.95 }[emotion] ?? 1;
    const baseFreq = voicePitch * emotionPitch;
    const bytesPerSample = 2;
    const dataSize = totalSamples * bytesPerSample;
    const buffer = Buffer.alloc(44 + dataSize);
    buffer.write('RIFF', 0);
    buffer.writeUInt32LE(36 + dataSize, 4);
    buffer.write('WAVE', 8);
    buffer.write('fmt ', 12);
    buffer.writeUInt32LE(16, 16);
    buffer.writeUInt16LE(1, 20);
    buffer.writeUInt16LE(1, 22);
    buffer.writeUInt32LE(sampleRate, 24);
    buffer.writeUInt32LE(sampleRate * bytesPerSample, 28);
    buffer.writeUInt16LE(bytesPerSample, 32);
    buffer.writeUInt16LE(16, 34);
    buffer.write('data', 36);
    buffer.writeUInt32LE(dataSize, 40);
    const syllableSamples = Math.max(1, Math.floor((sampleRate * 0.19) / Math.max(0.5, speed)));
    const gapSamples = Math.floor(syllableSamples * 0.22);
    for (let i = 0; i < totalSamples; i++) {
      const period = syllableSamples + gapSamples;
      const inSyllable = i % period;
      let sample = 0;
      if (inSyllable < syllableSamples) {
        const t = i / sampleRate;
        const syllableIndex = Math.floor(i / period);
        const freq = baseFreq * (1 + ((syllableIndex * 37) % 5 - 2) * 0.05);
        const env = Math.sin((Math.PI * inSyllable) / syllableSamples);
        sample = Math.sin(2 * Math.PI * freq * t) * env * 0.28;
      }
      buffer.writeInt16LE(Math.round(sample * 32767), 44 + i * 2);
    }

    const outputPath = path.join(input.workDir, 'output.wav');
    await writeFile(outputPath, buffer);
    ctx.onProgress({ percent: 94, estimated: true, stage: 'saving', message: 'Salvando o áudio simulado…' });
    const files: EngineOutputFile[] = [{ path: outputPath, mime: 'audio/wav', kind: 'audio', ext: 'wav', durationSec }];
    return {
      files,
      meta: {
        mock: true,
        durationSec,
        sampleRate,
        voice,
        emotion,
        speed,
        simulatedVoice: true,
      },
    };
  }

  private async runImage(input: EngineRunInput, ctx: ProviderCtx): Promise<EngineOutput> {
    const delay = env.MOCK_STEP_MS;
    ctx.onProgress({ percent: 4, estimated: true, stage: 'preparing', message: 'Preparando o modelo simulado…' });
    await pause(delay, ctx);
    ctx.onProgress({ percent: 10, estimated: true, stage: 'loading', message: 'Carregando o modelo simulado…' });
    await pause(delay, ctx);

    const requestedSteps = typeof input.params['steps'] === 'number' ? input.params['steps'] : 6;
    const ticks = Math.max(3, Math.min(10, Math.round(requestedSteps)));
    for (let i = 1; i <= ticks; i++) {
      const percent = clampPercent(12 + (i / ticks) * 72);
      ctx.onProgress({
        percent,
        estimated: true,
        stage: 'sampling',
        message: `Gerando imagem (${i}/${ticks})…`,
      });
      await pause(delay, ctx);
    }

    const { svg, width, height } = await buildSvg(input);
    ctx.onProgress({ percent: 90, estimated: true, stage: 'decoding', message: 'Decodificando a imagem…' });
    await pause(Math.max(0, Math.round(delay / 2)), ctx);

    const outputPath = path.join(input.workDir, 'output.svg');
    await writeFile(outputPath, svg, 'utf-8');

    ctx.onProgress({ percent: 97, estimated: true, stage: 'saving', message: 'Salvando o resultado…' });
    const files: EngineOutputFile[] = [{ path: outputPath, mime: 'image/svg+xml', kind: 'image', ext: 'svg', width, height }];
    return { files, meta: { width, height, mock: true } };
  }

  private async runVideo(input: EngineRunInput, ctx: ProviderCtx): Promise<EngineOutput> {
    const ffmpeg = getFfmpegInfo();
    if (!ffmpeg.available) {
      throw new ApiError(
        503,
        'FFMPEG_UNAVAILABLE',
        'O ffmpeg não foi encontrado. Instale o ffmpeg (ou ajuste FFMPEG_PATH no .env) para gerar vídeos — mesmo no modo simulado.',
      );
    }

    const delay = env.MOCK_STEP_MS;
    const width = input.resolved.width ?? 854;
    const height = input.resolved.height ?? 480;
    const fps = input.resolved.fps ?? 24;
    const durationSec = input.resolved.durationSec ?? (typeof input.params['durationSec'] === 'number' ? input.params['durationSec'] : 5);
    const frames = input.resolved.frames ?? Math.max(1, Math.round(durationSec * fps));
    const seed = typeof input.params['seed'] === 'number' ? input.params['seed'] : 0;

    ctx.onProgress({ percent: 4, estimated: true, stage: 'preparing', message: 'Preparando o modelo simulado…' });
    await pause(delay, ctx);
    ctx.onProgress({ percent: 10, estimated: true, stage: 'loading', message: 'Carregando o modelo simulado…' });
    await pause(delay, ctx);

    const ticks = Math.max(4, Math.min(12, Math.round(typeof input.params['steps'] === 'number' ? input.params['steps'] : 6)));
    for (let i = 1; i <= ticks; i++) {
      const frame = Math.max(1, Math.round((i / ticks) * frames));
      const percent = clampPercent(12 + (i / ticks) * 66);
      ctx.onProgress({
        percent,
        estimated: true,
        stage: 'sampling',
        message: `Gerando frame ${frame}/${frames}…`,
      });
      await pause(delay, ctx);
    }

    const outputPath = path.join(input.workDir, 'output.mp4');
    const startMedia = input.media.find((item) => item.role === 'start_image');
    const endMedia = input.media.find((item) => item.role === 'end_image');
    const fontFile = ffmpeg.drawtext ? findFontFile() : null;

    ctx.onProgress({
      percent: 82,
      estimated: true,
      stage: 'decoding',
      message: startMedia ? 'Animando a imagem inicial e codificando o vídeo…' : 'Codificando o vídeo simulado…',
    });

    let result = await runFfmpeg(
      buildVideoArgs({
        width,
        height,
        fps,
        durationSec,
        startImagePath: startMedia?.absolutePath ?? null,
        fontFile,
        withText: ffmpeg.drawtext,
        outputPath,
        prompt: input.prompt,
        seed,
        modelId: input.model.id,
      }),
      { shouldCancel: () => ctx.shouldCancel() },
    );

    if (result.cancelled) throw new RunCancelledError();

    // Se o drawtext falhou (fonte/escape), tenta de novo sem texto — o asset continua marcado no meta.
    if (result.code !== 0 && ffmpeg.drawtext) {
      result = await runFfmpeg(
        buildVideoArgs({
          width,
          height,
          fps,
          durationSec,
          startImagePath: startMedia?.absolutePath ?? null,
          fontFile: null,
          withText: false,
          outputPath,
          prompt: input.prompt,
          seed,
          modelId: input.model.id,
        }),
        { shouldCancel: () => ctx.shouldCancel() },
      );
      if (result.cancelled) throw new RunCancelledError();
    }

    if (result.code !== 0) {
      const tail = result.stderr.trim().split(/\r?\n/).slice(-3).join(' | ');
      throw new ApiError(500, 'ENGINE_UNAVAILABLE', `O ffmpeg não conseguiu gerar o vídeo simulado.${tail ? ` Detalhe: ${tail}` : ''}`);
    }

    ctx.onProgress({ percent: 96, estimated: true, stage: 'saving', message: 'Salvando o resultado…' });
    const files: EngineOutputFile[] = [
      { path: outputPath, mime: 'video/mp4', kind: 'video', ext: 'mp4', width, height, durationSec, fps },
    ];
    return {
      files,
      meta: {
        width,
        height,
        durationSec,
        fps,
        mock: true,
        hadStartImage: Boolean(startMedia),
        hadEndImage: Boolean(endMedia),
        ffmpegVersion: ffmpeg.version,
      },
    };
  }
}

export const mockProvider = new MockProvider();
