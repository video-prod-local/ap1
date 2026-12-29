import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { ApiError } from '../../exceptions/ApiError.ts';
import { projectDimensions } from '../../helpers/dimensions.ts';
import { getFfmpegInfo, runFfmpeg } from '../../helpers/ffmpeg.ts';
import { sha256Hex } from '../../helpers/hash.ts';
import { idleQa } from '../../types/project.ts';
import type { ProjectRecord, QaCheck, SceneDoc, SceneQa } from '../../types/project.ts';

// ============================================================================
// projectMock — provedor MOCK do pipeline de projetos (sem GPU):
//   • roteiro determinístico (títulos/ações/prompts/durações/seed);
//   • keyframe SVG marcada "KEYFRAME SIMULADO";
//   • movimento base MP4 (ffmpeg lavfi color + texto "CENA n/N · SIMULADO");
//   • redesenho = cópia do clipe de movimento (novo asset);
//   • QA objetivo (checklist);
//   • montagem final via ffmpeg concat. Sem ffmpeg → FFMPEG_UNAVAILABLE.
// ============================================================================

const SCENE_COLORS = ['0x1b2240', '0x2a1633', '0x0f2a2a', '0x241b12', '0x111827', '0x3b1d2e', '0x142b3a', '0x2b1d3a'];
const SCENE_TITLES = ['Abertura', 'Desenvolvimento', 'Detalhe', 'Clímax', 'Fechamento', 'Transição', 'Contexto', 'Encerramento'];
const SCENE_CAMERAS = [
  'plano aberto, câmera lenta',
  'plano médio, travelling suave',
  'close nos detalhes',
  'plano geral ao entardecer',
  'plano final com fade',
];
const WINDOWS_FONT_CANDIDATES = ['C:/Windows/Fonts/arial.ttf', 'C:/Windows/Fonts/segoeui.ttf', 'C:/Windows/Fonts/verdana.ttf'];

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function escapeXml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

function truncate(value: string, max: number): string {
  const clean = value.replace(/\s+/g, ' ').trim();
  return clean.length <= max ? clean : `${clean.slice(0, max - 1)}…`;
}

function hexToColor(hex: string): string | null {
  const match = /^#?([0-9a-fA-F]{6})$/.exec(hex.trim());
  return match ? `0x${(match[1] as string).toLowerCase()}` : null;
}

function findFontFile(): string | null {
  if (process.platform !== 'win32') return null;
  for (const candidate of WINDOWS_FONT_CANDIDATES) {
    if (existsSync(candidate)) return candidate.replace(/\\/g, '/');
  }
  return null;
}

function escapeDrawtext(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/:/g, '\\:').replace(/'/g, "\\'").replace(/%/g, '\\%').replace(/[\r\n]+/g, ' ');
}

/** Gera as cenas do roteiro (mock determinístico). */
export function mockStoryboardScenes(project: ProjectRecord, requestedCount: number): SceneDoc[] {
  const total = clamp(Math.round(project.format.targetDurationSec), 5, 180);
  const autoCount = Math.max(1, Math.round(total / 8));
  let count = clamp(Math.trunc(requestedCount) > 0 ? Math.trunc(requestedCount) : autoCount, 1, 8);
  let per = clamp(Math.round(total / count), 1, 30);
  if (per * count > 180) {
    per = Math.max(1, Math.floor(180 / count));
    if (per * count > 180) count = Math.floor(180 / per);
  }
  const duration = Math.max(1, per);
  const briefing = project.context.briefing.trim() || project.context.objective.trim() || project.name.trim() || 'a cena principal';
  const style = project.context.visualStyle.trim();
  const characters = project.context.characters.map((item) => item.name).filter(Boolean);
  const products = project.context.products.map((item) => item.name).filter(Boolean);

  const scenes: SceneDoc[] = [];
  for (let index = 0; index < count; index++) {
    const title = `${SCENE_TITLES[index % SCENE_TITLES.length]}${index >= SCENE_TITLES.length ? ` ${Math.floor(index / SCENE_TITLES.length) + 1}` : ''}`;
    const action = `${truncate(briefing, 120)} — momento ${index + 1} de ${count}.`;
    const promptParts = [
      style,
      action,
      characters.length > 0 ? `personagens: ${characters.join(', ')}` : '',
      products.length > 0 ? `produto: ${products.join(', ')}` : '',
      'iluminação suave, composição limpa',
    ].filter(Boolean);
    const seed = parseInt(sha256Hex(`${project.projectId}:${index}`).slice(0, 8), 16) >>> 0;
    const scene: SceneDoc = {
      sceneId: `${project.projectId.slice(0, 8)}-${String(index + 1).padStart(2, '0')}-${sha256Hex(`${project.projectId}:${index}:id`).slice(0, 8)}`,
      order: index,
      title,
      action,
      durationSec: duration,
      camera: SCENE_CAMERAS[index % SCENE_CAMERAS.length] as string,
      onScreenText: '',
      narration: action,
      prompt: promptParts.join(', '),
      negativePrompt: project.context.negativePrompt,
      seed,
      refAssetIds: [],
      status: 'draft',
      keyframeAssetId: null,
      motionAssetId: null,
      redrawAssetId: null,
      clipAssetId: null,
      qa: idleQa(),
      error: null,
      version: 1,
    };
    scenes.push(scene);
  }
  return scenes;
}

// --- Keyframe SVG ------------------------------------------------------------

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

export function renderMockKeyframeSvg(project: ProjectRecord, scene: SceneDoc, index: number, total: number): string {
  const { width, height } = projectDimensions(project.format.aspectRatio);
  const palette = project.context.palette.map(hexToColor).filter((color): color is string => Boolean(color));
  const bgA = palette[0] ?? (SCENE_COLORS[index % SCENE_COLORS.length] as string);
  const bgB = palette[1] ?? '0x0e0f13';
  const accent = palette[2] ?? '0x22d3ee';
  const ink = '#f2f4f8';
  const seed = scene.seed ?? 0;
  const lines = wrapText(scene.prompt || scene.action || scene.title, Math.max(26, Math.floor(width / 26)), 4);
  const bodySize = Math.max(14, Math.round(Math.min(width, height) * 0.034));
  const small = Math.max(11, Math.round(Math.min(width, height) * 0.024));

  const textBlock = lines
    .map(
      (line, lineIndex) =>
        `<text x="${Math.round(width * 0.06)}" y="${Math.round(height * 0.42) + lineIndex * Math.round(bodySize * 1.45)}" font-family="Arial, Helvetica, sans-serif" font-size="${bodySize}" fill="${ink}" opacity="0.95">${escapeXml(line)}</text>`,
    )
    .join('\n  ');

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="Keyframe simulada">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#${bgA.slice(2)}"/>
      <stop offset="100%" stop-color="#${bgB.slice(2)}"/>
    </linearGradient>
    <radialGradient id="glow" cx="80%" cy="16%" r="62%">
      <stop offset="0%" stop-color="#${accent.slice(2)}" stop-opacity="0.45"/>
      <stop offset="100%" stop-color="#${accent.slice(2)}" stop-opacity="0"/>
    </radialGradient>
  </defs>
  <rect width="${width}" height="${height}" fill="url(#bg)"/>
  <rect width="${width}" height="${height}" fill="url(#glow)"/>
  <circle cx="${Math.round(width * 0.18)}" cy="${Math.round(height * 0.84)}" r="${Math.round(Math.min(width, height) * 0.26)}" fill="#${accent.slice(2)}" opacity="0.12"/>
  <rect x="${Math.round(width * 0.06)}" y="${Math.round(height * 0.07)}" width="${Math.round(small * 20)}" height="${Math.round(small * 2.2)}" rx="${Math.round(small)}" fill="#e6a23c" opacity="0.92"/>
  <text x="${Math.round(width * 0.06) + Math.round(small * 0.8)}" y="${Math.round(height * 0.07) + Math.round(small * 1.5)}" font-family="Arial, Helvetica, sans-serif" font-weight="700" font-size="${small}" fill="#1b1408">KEYFRAME SIMULADO</text>
  <text x="${Math.round(width * 0.06)}" y="${Math.round(height * 0.7)}" font-family="Arial, Helvetica, sans-serif" font-weight="700" font-size="${Math.round(bodySize * 1.5)}" fill="${ink}">Cena ${String(index + 1).padStart(2, '0')} · ${escapeXml(truncate(scene.title, 40))}</text>
  ${textBlock}
  <text x="${Math.round(width * 0.06)}" y="${height - Math.round(small * 2.3)}" font-family="monospace" font-size="${small}" fill="${ink}" opacity="0.72">${escapeXml(`${project.name} · ${width}×${height} · cena ${index + 1}/${total} · seed ${seed} · mock`)}</text>
  <text x="${Math.round(width * 0.06)}" y="${height - Math.round(small * 0.9)}" font-family="Arial, Helvetica, sans-serif" font-size="${small}" fill="#22d3ee" opacity="0.9">${escapeXml(`${scene.camera || 'plano médio'} · arquivo de teste — não use como entrega final`)}</text>
</svg>`;
}

export async function writeKeyframeSvg(project: ProjectRecord, scene: SceneDoc, index: number, total: number, outputPath: string): Promise<{ width: number; height: number }> {
  const svg = renderMockKeyframeSvg(project, scene, index, total);
  await writeFile(outputPath, svg, 'utf-8');
  return projectDimensions(project.format.aspectRatio);
}

// --- Vídeo (cenas e montagem) ------------------------------------------------

function requireFfmpeg(): ReturnType<typeof getFfmpegInfo> {
  const ffmpeg = getFfmpegInfo();
  if (!ffmpeg.available) {
    throw new ApiError(
      503,
      'FFMPEG_UNAVAILABLE',
      'O ffmpeg não foi encontrado. Instale o ffmpeg (ou ajuste FFMPEG_PATH no .env) para gerar vídeos — mesmo no modo simulado.',
    );
  }
  return ffmpeg;
}

export interface SceneClipResult {
  width: number;
  height: number;
  fps: number;
  durationSec: number;
}

/** Gera o clipe de movimento base da cena via ffmpeg (cor + textos "CENA n/N · SIMULADO"). */
export async function generateMockSceneClip(options: {
  outputPath: string;
  project: ProjectRecord;
  scene: SceneDoc;
  index: number;
  total: number;
  shouldCancel?: () => Promise<boolean> | boolean;
  titlePrefix?: string;
}): Promise<SceneClipResult> {
  const ffmpeg = requireFfmpeg();
  const { width, height } = projectDimensions(options.project.format.aspectRatio);
  const fps = options.project.format.fps === 30 ? 30 : 24;
  const durationSec = clamp(Math.round(options.scene.durationSec), 1, 30);
  const color = SCENE_COLORS[options.index % SCENE_COLORS.length] as string;
  const fontFile = ffmpeg.drawtext ? findFontFile() : null;

  const buildArgs = (withText: boolean): string[] => {
    const args: string[] = ['-y', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', `color=c=${color}:s=${width}x${height}:r=${fps}:d=${durationSec}`];
    if (withText) {
      const font = fontFile ? `fontfile='${fontFile.replace(/:/g, '\\:')}':` : '';
      const titleSize = Math.max(26, Math.round(Math.min(width, height) * 0.07));
      const bodySize = Math.max(16, Math.round(Math.min(width, height) * 0.038));
      const smallSize = Math.max(12, Math.round(Math.min(width, height) * 0.026));
      const title = escapeDrawtext(`${options.titlePrefix ?? 'CENA'} ${options.index + 1}/${options.total} · SIMULADO`);
      const sceneTitle = escapeDrawtext(truncate(options.scene.title || 'Cena', 46));
      const meta = escapeDrawtext(`${options.project.name} · ${width}x${height} · ${durationSec}s · seed ${options.scene.seed ?? 0}`);
      const filters = [
        `drawtext=${font}text='${title}':fontcolor=white@0.95:fontsize=${titleSize}:box=1:boxcolor=0xe6a23c@0.9:boxborderw=${Math.round(titleSize * 0.35)}:x=${Math.round(width * 0.06)}:y=${Math.round(height * 0.1)}`,
        `drawtext=${font}text='${sceneTitle}':fontcolor=white@0.92:fontsize=${bodySize}:x=${Math.round(width * 0.06)}:y=${Math.round(height * 0.27)}`,
        `drawtext=${font}text='${meta}':fontcolor=cyan@0.8:fontsize=${smallSize}:x=${Math.round(width * 0.06)}:y=h-${Math.round(smallSize * 3)}`,
      ];
      args.push('-vf', filters.join(','));
    }
    args.push('-c:v', 'libx264', '-preset', 'veryfast', '-crf', '28', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', '-an', '-t', String(durationSec), options.outputPath);
    return args;
  };

  let result = await runFfmpeg(buildArgs(ffmpeg.drawtext), { shouldCancel: options.shouldCancel });
  if (result.cancelled) throw new Error('CANCELLED');
  if (result.code !== 0 && ffmpeg.drawtext) {
    result = await runFfmpeg(buildArgs(false), { shouldCancel: options.shouldCancel });
    if (result.cancelled) throw new Error('CANCELLED');
  }
  if (result.code !== 0) {
    const tail = result.stderr.trim().split(/\r?\n/).slice(-3).join(' | ');
    throw new ApiError(500, 'ENGINE_UNAVAILABLE', `O ffmpeg não conseguiu gerar o clipe da cena.${tail ? ` Detalhe: ${tail}` : ''}`);
  }
  return { width, height, fps, durationSec };
}

/** Monta o vídeo final concatenando os clipes das cenas na ordem. */
export async function composeMockFinalVideo(options: {
  outputPath: string;
  clipPaths: string[];
  tmpDir: string;
  fps: number;
  width: number;
  height: number;
  shouldCancel?: () => Promise<boolean> | boolean;
}): Promise<void> {
  requireFfmpeg();
  if (options.clipPaths.length === 0) {
    throw new ApiError(400, 'NO_SCENES', 'Não há clipes para montar o vídeo final.');
  }
  await mkdir(options.tmpDir, { recursive: true });
  const listPath = path.join(options.tmpDir, 'concat.txt');
  const listContent = options.clipPaths
    .map((clip) => `file '${clip.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`)
    .join('\n');
  await writeFile(listPath, `${listContent}\n`, 'utf-8');

  const args = (copy: boolean): string[] => [
    '-y',
    '-hide_banner',
    '-loglevel',
    'error',
    '-f',
    'concat',
    '-safe',
    '0',
    '-i',
    listPath,
    ...(copy
      ? ['-c', 'copy']
      : ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '28', '-pix_fmt', 'yuv420p', '-an', '-r', String(options.fps)]),
    '-movflags',
    '+faststart',
    options.outputPath,
  ];

  let result = await runFfmpeg(args(true), { shouldCancel: options.shouldCancel });
  if (result.cancelled) throw new Error('CANCELLED');
  if (result.code !== 0) {
    result = await runFfmpeg(args(false), { shouldCancel: options.shouldCancel });
    if (result.cancelled) throw new Error('CANCELLED');
  }
  if (result.code !== 0) {
    const tail = result.stderr.trim().split(/\r?\n/).slice(-3).join(' | ');
    throw new ApiError(500, 'ENGINE_UNAVAILABLE', `O ffmpeg não conseguiu montar o vídeo final.${tail ? ` Detalhe: ${tail}` : ''}`);
  }
}

// --- QA mock (checklist objetivo) -------------------------------------------

/** QA objetivo da cena (mock): avalia os insumos disponíveis antes do pós. */
export function mockEvaluateQa(project: ProjectRecord, scene: SceneDoc, minScore = 0.75): SceneQa {
  const dims = projectDimensions(project.format.aspectRatio);
  const durationOk = Number.isInteger(scene.durationSec) && scene.durationSec >= 1 && scene.durationSec <= 30;
  const checks: QaCheck[] = [
    { name: 'keyframe', ok: Boolean(scene.keyframeAssetId), note: scene.keyframeAssetId ? 'Keyframe gerada.' : 'Sem keyframe.' },
    { name: 'vídeo intermediário', ok: Boolean(scene.redrawAssetId), note: scene.redrawAssetId ? 'Clipe redesenhado presente.' : 'Sem clipe redesenhado.' },
    { name: 'duração', ok: durationOk, note: `Duração da cena: ${scene.durationSec}s (1–30).` },
    { name: 'proporção', ok: true, note: `Proporção ${project.format.aspectRatio} (${dims.width}×${dims.height}) aplicada.` },
    { name: 'prompt', ok: scene.prompt.trim().length > 0, note: scene.prompt.trim() ? 'Prompt definido.' : 'Prompt vazio.' },
    { name: 'texto na tela', ok: typeof scene.onScreenText === 'string', note: scene.onScreenText ? 'Texto será composto em pós-produção.' : 'Sem texto na tela.' },
  ];
  const passed = checks.filter((check) => check.ok).length;
  const score = Number((passed / checks.length).toFixed(2));
  const failed = checks.filter((check) => !check.ok);
  const status: SceneQa['status'] = score >= minScore && failed.length === 0 ? 'passed' : 'failed';
  return {
    status,
    score,
    checks,
    notes: failed.length > 0 ? failed.map((check) => `${check.name}: ${check.note}`) : ['Checklist objetivo atendido.'],
    checkedAt: new Date().toISOString(),
  };
}
