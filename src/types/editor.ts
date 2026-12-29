import type { AspectRatio } from './project.ts';
import type { AssetView } from '../modules/assets/assetService.ts';
import type { JobRecord } from './job.ts';

// ============================================================================
// Editor com timeline multi-faixa (inspirado no Editor do Maestro):
//   • trilhas: video (vídeos/imagens), text (títulos via drawtext) e audio
//     (narrações/músicas/efeitos);
//   • cada clipe é posicionado por startSec na timeline (trim, duração,
//     velocidade e volume configuráveis);
//   • exportação via ffmpeg (job editor_export) gera um MP4 na biblioteca.
// ============================================================================

export const EDITOR_TRACKS = ['video', 'text', 'audio'] as const;
export type EditorTrack = (typeof EDITOR_TRACKS)[number];

export const EDITOR_CLIP_KINDS = ['video', 'image', 'audio', 'text'] as const;
export type EditorClipKind = (typeof EDITOR_CLIP_KINDS)[number];

export const EDITOR_RESOLUTIONS = ['480p', '720p'] as const;
export type EditorResolution = (typeof EDITOR_RESOLUTIONS)[number];

export const EDITOR_FONT_SIZES = ['small', 'medium', 'large'] as const;
export type EditorFontSize = (typeof EDITOR_FONT_SIZES)[number];

export const EDITOR_TEXT_POSITIONS = ['top', 'center', 'bottom'] as const;
export type EditorTextPosition = (typeof EDITOR_TEXT_POSITIONS)[number];

/** Transição de entrada/saída do clipe de vídeo/imagem: corte seco ou fade (0,3 s com alpha). */
export const EDITOR_TRANSITIONS = ['none', 'fade'] as const;
export type EditorTransition = (typeof EDITOR_TRANSITIONS)[number];

export interface EditorClip {
  clipId: string;
  track: EditorTrack;
  kind: EditorClipKind;
  /** Asset da biblioteca (obrigatório exceto para clipes de texto). */
  assetId: string | null;
  /** Posição no tempo (segundos) em que o clipe começa na timeline. */
  startSec: number;
  /** Corte inicial dentro do arquivo de origem (segundos). */
  trimStartSec: number;
  /** Duração do clipe na timeline (segundos). */
  durationSec: number;
  /** Volume (0–2). Usado em clipes de áudio. */
  volume: number;
  /** Velocidade (0,5–2×). Usada em vídeo/áudio. */
  speed: number;
  /** Texto exibido (apenas clipes de texto/título). */
  text: string;
  fontSize: EditorFontSize;
  position: EditorTextPosition;
  /** Transição do clipe de vídeo/imagem (clipes de texto/áudio usam sempre 'none'). */
  transition: EditorTransition;
  name: string;
}

export interface EditorProjectRecord {
  editorProjectId: string;
  userId: string;
  name: string;
  aspectRatio: AspectRatio;
  resolution: EditorResolution;
  fps: number;
  clips: EditorClip[];
  /** Legendas em SRT (opcional) — gravadas com drawtext do ffmpeg na exportação. */
  subtitles: string;
  exportAssetId: string | null;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
  version: number;
}

export interface EditorProjectView extends Omit<EditorProjectRecord, 'userId' | 'deletedAt'> {
  assets: Record<string, AssetView>;
  durationSec: number;
  activeJob: JobRecord | null;
}
