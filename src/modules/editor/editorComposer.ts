import { existsSync } from 'node:fs';
import path from 'node:path';
import { ApiError } from '../../exceptions/ApiError.ts';
import { getFfmpegInfo, runFfmpeg } from '../../helpers/ffmpeg.ts';
import type { EditorClip, EditorProjectRecord, EditorResolution } from '../../types/editor.ts';

// ============================================================================
// editorComposer — monta o MP4 do Editor com ffmpeg (filter_complex):
//   • base: cor preta no tamanho/fps/duração total da timeline;
//   • trilha de vídeo: overlays posicionados por startSec (vídeos com trim,
//     duração e velocidade; imagens em loop pela duração do clipe);
//   • trilha de texto: drawtext (topo/centro/base, 3 tamanhos) por janela de tempo;
//   • trilha de áudio: trim + velocidade (atempo) + volume + atraso (adelay)
//     e mixagem (amix) limitada à duração total.
// Saída: H.264 + AAC (ou sem áudio), faststart.
// ============================================================================

const WINDOWS_FONT_CANDIDATES = ['C:/Windows/Fonts/arial.ttf', 'C:/Windows/Fonts/segoeui.ttf', 'C:/Windows/Fonts/verdana.ttf'];
const UNIX_FONT_CANDIDATES = ['/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf', '/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf'];

function findFontFile(): string | null {
  const candidates = process.platform === 'win32' ? WINDOWS_FONT_CANDIDATES : UNIX_FONT_CANDIDATES;
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate.replace(/\\/g, '/');
  }
  return null;
}

function escapeDrawtext(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/:/g, '\\:').replace(/'/g, "\\'").replace(/%/g, '\\%').replace(/[\r\n]+/g, ' ');
}

function fmt(value: number): string {
  return (Math.round(value * 1000) / 1000).toString();
}

export interface SrtCue {
  startSec: number;
  endSec: number;
  text: string;
}

function parseSrtTime(raw: string): number | null {
  // Aceita HH:MM:SS,mmm (padrão SRT) e variações com ponto ou sem horas.
  const match = /^(?:(\d{1,3}):)?(\d{1,2}):(\d{1,2})[.,](\d{1,3})/.exec(raw.trim());
  if (!match) return null;
  const hours = Number(match[1] ?? 0);
  const minutes = Number(match[2] ?? 0);
  const seconds = Number(match[3] ?? 0);
  const millis = Number((match[4] ?? '0').padEnd(3, '0').slice(0, 3));
  if (![hours, minutes, seconds, millis].every((value) => Number.isFinite(value))) return null;
  return hours * 3600 + minutes * 60 + seconds + millis / 1000;
}

/** Interpreta legendas em formato SRT (tolerante: BOM, CRLF, tags HTML, blocos inválidos). */
export function parseSrt(input: string): SrtCue[] {
  const clean = String(input ?? '')
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n');
  if (!clean.trim()) return [];
  const cues: SrtCue[] = [];
  for (const block of clean.split(/\n{2,}/)) {
    const lines = block.split('\n').map((line) => line.trim());
    const timeIndex = lines.findIndex((line) => line.includes('-->'));
    if (timeIndex === -1) continue;
    const [left, right] = lines[timeIndex]!.split('-->');
    const startSec = parseSrtTime(left ?? '');
    const endSec = parseSrtTime((right ?? '').trim().split(/\s+/)[0] ?? '');
    if (startSec === null || endSec === null || endSec <= startSec) continue;
    const text = lines
      .slice(timeIndex + 1)
      .join('\n')
      .replace(/<[^>]+>/g, '')
      .replace(/&nbsp;/gi, ' ')
      .replace(/&amp;/gi, '&')
      .replace(/&lt;/gi, '<')
      .replace(/&gt;/gi, '>')
      .trim();
    if (!text) continue;
    cues.push({ startSec: Math.max(0, startSec), endSec, text });
    if (cues.length >= 300) break;
  }
  return cues;
}

/** Quebra uma linha longa de legenda em até maxChars caracteres por linha (por palavras). */
function wrapSubtitleLine(line: string, maxChars = 42): string[] {
  const words = line.split(/\s+/).filter(Boolean);
  const result: string[] = [];
  let current = '';
  for (const word of words) {
    if (!current) {
      current = word;
    } else if (`${current} ${word}`.length <= maxChars) {
      current = `${current} ${word}`;
    } else {
      result.push(current);
      current = word;
    }
  }
  if (current) result.push(current);
  return result.length > 0 ? result : [line];
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

const RESOLUTION_BASE: Record<EditorResolution, number> = { '480p': 480, '720p': 720 };

/** Dimensões de saída (pares) por proporção e resolução (lado menor = 480 ou 720). */
export function editorDimensions(aspectRatio: string, resolution: EditorResolution): { width: number; height: number } {
  const short = RESOLUTION_BASE[resolution] ?? 480;
  const even = (value: number) => Math.max(2, Math.round(value / 2) * 2);
  switch (aspectRatio) {
    case '9:16':
      return { width: short, height: even((short * 16) / 9) };
    case '1:1':
      return { width: short, height: short };
    case '4:3':
      return { width: even((short * 4) / 3), height: short };
    case '3:4':
      return { width: short, height: even((short * 4) / 3) };
    case '21:9':
      return { width: even((short * 21) / 9), height: short };
    case '16:9':
    default:
      return { width: even((short * 16) / 9), height: short };
  }
}

export function editorClipEnd(clip: EditorClip): number {
  return round3(Math.max(0, clip.startSec) + Math.max(0, clip.durationSec));
}

export function editorTimelineDuration(clips: EditorClip[]): number {
  return round3(clips.reduce((max, clip) => Math.max(max, editorClipEnd(clip)), 0));
}

export interface ComposeEditorOptions {
  project: EditorProjectRecord;
  /** assetId → caminho absoluto do arquivo no storage. */
  assetPaths: Record<string, string>;
  outputPath: string;
  shouldCancel?: () => Promise<boolean> | boolean;
}

export interface ComposeEditorResult {
  width: number;
  height: number;
  fps: number;
  durationSec: number;
  clipsUsed: number;
  hasAudio: boolean;
  texts: number;
  subtitles: number;
}

export async function composeEditorVideo(options: ComposeEditorOptions): Promise<ComposeEditorResult> {
  const { project, assetPaths } = options;
  const ffmpeg = getFfmpegInfo();
  if (!ffmpeg.available) {
    throw new ApiError(
      503,
      'FFMPEG_UNAVAILABLE',
      'O ffmpeg não foi encontrado — ele é necessário para exportar o vídeo do Editor. Instale o ffmpeg ou ajuste FFMPEG_PATH no .env.',
    );
  }
  const { width, height } = editorDimensions(project.aspectRatio, project.resolution);
  const fps = project.fps === 30 ? 30 : 24;
  const total = editorTimelineDuration(project.clips);
  if (total <= 0) {
    throw new ApiError(400, 'NO_SCENES', 'A timeline está vazia — adicione pelo menos um clipe (vídeo, imagem, título ou áudio) antes de exportar.');
  }
  if (total > 300) {
    throw new ApiError(400, 'VALIDATION_ERROR', `A timeline tem ${total.toFixed(1)} s — o máximo para exportar é 300 s (5 min).`);
  }

  const videoClips = project.clips
    .filter((clip) => clip.track === 'video' && (clip.kind === 'video' || clip.kind === 'image') && clip.assetId)
    .sort((a, b) => a.startSec - b.startSec);
  const textClips = project.clips.filter((clip) => clip.kind === 'text' && clip.text.trim() !== '').sort((a, b) => a.startSec - b.startSec);
  const audioClips = project.clips.filter((clip) => clip.kind === 'audio' && clip.assetId).sort((a, b) => a.startSec - b.startSec);

  if (videoClips.length === 0 && textClips.length === 0 && audioClips.length === 0) {
    throw new ApiError(400, 'NO_SCENES', 'Nenhum clipe válido na timeline (os clipes precisam de arquivo de origem ou texto).');
  }

  const args: string[] = ['-y', '-hide_banner', '-loglevel', 'error'];
  // Entrada 0: fundo preto com a duração total.
  args.push('-f', 'lavfi', '-i', `color=c=black:s=${width}x${height}:r=${fps}:d=${fmt(total)}`);
  const filters: string[] = [];
  let inputIndex = 1;

  // --- trilha de vídeo/imagem (overlays posicionados) --------------------------
  let current = '0:v';
  const videoLabels: string[] = [];
  for (const clip of videoClips) {
    const absolute = clip.assetId ? assetPaths[clip.assetId] : '';
    if (!absolute || !existsSync(absolute)) {
      throw new ApiError(400, 'MEDIA_REQUIRED', `O arquivo do clipe "${clip.name || clip.clipId}" não está mais disponível na biblioteca.`);
    }
    const speed = clip.kind === 'video' && Number.isFinite(clip.speed) ? Math.min(2, Math.max(0.5, clip.speed)) : 1;
    const duration = Math.max(0.05, clip.durationSec);
    const sourceDuration = clip.kind === 'image' ? duration : Math.max(0.05, duration * speed);
    const start = Math.max(0, clip.startSec);
    const end = round3(start + duration);
    if (clip.kind === 'image') {
      args.push('-loop', '1', '-t', fmt(duration), '-i', absolute);
    } else {
      args.push('-ss', fmt(Math.max(0, clip.trimStartSec)), '-t', fmt(sourceDuration), '-i', absolute);
    }
    const label = `v${videoLabels.length}`;
    // Transição 'fade': fade-in/out de 0,3 s no canal alpha (sobre clipes
    // sobrepostos na mesma trilha, o clipe que entra some gradualmente sobre o
    // anterior — funciona como cross-dissolve).
    const fadeDuration = Math.min(0.3, duration / 2);
    const chain = [
      `[${inputIndex}:v]scale=${width}:${height}:force_original_aspect_ratio=decrease`,
      `pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:color=black`,
      'setsar=1',
      `fps=${fps}`,
      clip.kind === 'video' && speed !== 1 ? `setpts=(PTS-STARTPTS)/${speed}` : 'setpts=PTS-STARTPTS',
      ...(clip.transition === 'fade'
        ? ['format=rgba', `fade=t=in:st=0:d=${fmt(fadeDuration)}:alpha=1`, `fade=t=out:st=${fmt(Math.max(0, duration - fadeDuration))}:d=${fmt(fadeDuration)}:alpha=1`]
        : []),
      `setpts=PTS+${fmt(start)}/TB[${label}]`,
    ];
    filters.push(chain.join(','));
    const output = videoLabels.length === 0 ? 'ov0' : `ov${videoLabels.length}`;
    filters.push(`[${current}][${label}]overlay=0:0:eof_action=pass:enable='between(t,${fmt(start)},${fmt(end)})'[${output}]`);
    current = output;
    videoLabels.push(label);
    inputIndex += 1;
  }

  // --- trilha de texto (drawtext por janela de tempo) ---------------------------
  let texts = 0;
  const fontFile = ffmpeg.drawtext ? findFontFile() : null;
  if (ffmpeg.drawtext && textClips.length > 0) {
    const font = fontFile ? `fontfile='${fontFile.replace(/:/g, '\\:')}':` : '';
    const base = Math.min(width, height);
    const drawFilters: string[] = [];
    for (const clip of textClips) {
      const start = Math.max(0, clip.startSec);
      const end = round3(start + Math.max(0.2, clip.durationSec));
      const size =
        clip.fontSize === 'large' ? Math.round(base * 0.115) : clip.fontSize === 'small' ? Math.round(base * 0.055) : Math.round(base * 0.08);
      const y = clip.position === 'top' ? Math.round(height * 0.08) : clip.position === 'center' ? '(h-text_h)/2' : `h-text_h-${Math.round(height * 0.08)}`;
      const border = Math.max(2, Math.round(size * 0.07));
      drawFilters.push(
        `drawtext=${font}text='${escapeDrawtext(clip.text.trim().slice(0, 120))}':fontcolor=white:fontsize=${size}:borderw=${border}:bordercolor=black@0.85:x=(w-text_w)/2:y=${y}:enable='between(t,${fmt(start)},${fmt(end)})'`,
      );
    }
    if (drawFilters.length > 0) {
      const out = 'vtext';
      filters.push(`[${current}]${drawFilters.join(',')}[${out}]`);
      current = out;
      texts = drawFilters.length;
    }
  }

  // --- legendas SRT (drawtext multi-linha na base central) ----------------------
  let subtitles = 0;
  const subtitleCues = ffmpeg.drawtext ? parseSrt(project.subtitles ?? '') : [];
  if (ffmpeg.drawtext && subtitleCues.length > 0) {
    const font = fontFile ? `fontfile='${fontFile.replace(/:/g, '\\:')}':` : '';
    const base = Math.min(width, height);
    const fontSize = Math.max(16, Math.round(base * 0.058));
    const lineHeight = Math.round(fontSize * 1.28);
    const margin = Math.round(height * 0.055);
    const border = Math.max(2, Math.round(fontSize * 0.22));
    const cueFilters: string[] = [];
    for (const cue of subtitleCues) {
      const start = Math.max(0, cue.startSec);
      const end = Math.min(total, cue.endSec);
      if (end <= start) continue;
      const lines = cue.text
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean)
        .flatMap((line) => wrapSubtitleLine(line, 42))
        .slice(0, 4);
      if (lines.length === 0) continue;
      lines.forEach((line, index) => {
        const fromBottom = (lines.length - 1 - index) * lineHeight;
        const y = `h-${margin + fromBottom + fontSize}`;
        cueFilters.push(
          `drawtext=${font}text='${escapeDrawtext(line)}':fontcolor=white:fontsize=${fontSize}:box=1:boxcolor=black@0.55:boxborderw=${border}:x=(w-text_w)/2:y=${y}:enable='between(t,${fmt(start)},${fmt(end)})'`,
        );
      });
      subtitles += 1;
    }
    if (cueFilters.length > 0) {
      const out = 'vsubs';
      filters.push(`[${current}]${cueFilters.join(',')}[${out}]`);
      current = out;
    }
  }

  // --- trilha de áudio (trim, atempo, volume, adelay e mixagem) ------------------
  const audioLabels: string[] = [];
  for (const clip of audioClips) {
    const absolute = clip.assetId ? assetPaths[clip.assetId] : '';
    if (!absolute || !existsSync(absolute)) {
      throw new ApiError(400, 'MEDIA_REQUIRED', `O arquivo de áudio do clipe "${clip.name || clip.clipId}" não está mais disponível na biblioteca.`);
    }
    const speed = Number.isFinite(clip.speed) ? Math.min(2, Math.max(0.5, clip.speed)) : 1;
    const duration = Math.max(0.1, clip.durationSec);
    const sourceDuration = Math.max(0.1, duration * speed);
    const volume = Math.min(2, Math.max(0, Number.isFinite(clip.volume) ? clip.volume : 1));
    const delayMs = Math.max(0, Math.round(clip.startSec * 1000));
    args.push('-ss', fmt(Math.max(0, clip.trimStartSec)), '-t', fmt(sourceDuration), '-i', absolute);
    const label = `a${audioLabels.length}`;
    const chain = [
      `[${inputIndex}:a]atrim=0:${fmt(sourceDuration)}`,
      'asetpts=PTS-STARTPTS',
      ...(speed !== 1 ? [`atempo=${fmt(speed)}`] : []),
      `volume=${fmt(volume)}`,
      ...(delayMs > 0 ? [`adelay=${delayMs}|${delayMs}`] : []),
    ];
    filters.push(`${chain.join(',')}[${label}]`);
    audioLabels.push(label);
    inputIndex += 1;
  }
  if (audioLabels.length === 1) {
    filters.push(`[${audioLabels[0]}]apad=whole_dur=${fmt(total)},atrim=0:${fmt(total)}[aout]`);
  } else if (audioLabels.length > 1) {
    filters.push(
      `${audioLabels.map((label) => `[${label}]`).join('')}amix=inputs=${audioLabels.length}:duration=longest:dropout_transition=0:normalize=0,alimiter=limit=0.95:level=0,apad=whole_dur=${fmt(total)},atrim=0:${fmt(total)}[aout]`,
    );
  }

  const hasVideoFilters = filters.length > 0;
  if (hasVideoFilters) {
    args.push('-filter_complex', filters.join(';'));
    if (current === '0:v') {
      // Só áudio (sem overlays de vídeo nem texto): usa o fundo preto direto na saída.
    } else {
      args.push('-map', `[${current}]`);
    }
    if (current === '0:v') args.push('-map', '0:v');
  } else {
    args.push('-map', '0:v');
  }
  if (audioLabels.length > 0) args.push('-map', '[aout]');

  args.push(
    '-c:v',
    'libx264',
    '-preset',
    'veryfast',
    '-crf',
    '22',
    '-pix_fmt',
    'yuv420p',
    '-r',
    String(fps),
    '-t',
    fmt(total),
    ...(audioLabels.length > 0 ? ['-c:a', 'aac', '-b:a', '160k', '-ar', '44100', '-ac', '2'] : ['-an']),
    '-movflags',
    '+faststart',
    options.outputPath,
  );

  let result;
  try {
    result = await runFfmpeg(args, { timeoutMs: 600_000, shouldCancel: options.shouldCancel });
  } catch (error) {
    throw new ApiError(503, 'FFMPEG_UNAVAILABLE', `Não foi possível executar o ffmpeg: ${error instanceof Error ? error.message : 'erro'}.`);
  }
  if (result.cancelled) throw new Error('CANCELLED');
  if (result.code !== 0) {
    const tail = result.stderr.trim().split(/\r?\n/).slice(-3).join(' | ');
    throw new ApiError(500, 'ENGINE_UNAVAILABLE', `O ffmpeg não conseguiu exportar o vídeo do Editor.${tail ? ` Detalhe: ${tail}` : ''}`);
  }
  return {
    width,
    height,
    fps,
    durationSec: total,
    clipsUsed: videoClips.length + audioClips.length,
    hasAudio: audioLabels.length > 0,
    texts,
    subtitles,
  };
}

export function editorExportFileName(name: string): string {
  const slug = name
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  return slug || path.basename('editor');
}
