export const ASSET_KINDS = [
  'upload',
  'reference',
  'keyframe',
  'motion',
  'redraw',
  'clip',
  'final',
  'audio',
  'take_image',
  'take_video',
  'take_audio',
  'export',
  'upscaled',
] as const;
export type AssetKind = (typeof ASSET_KINDS)[number];

export const ASSET_MEDIA_KINDS = ['image', 'video', 'audio'] as const;
export type AssetMediaKind = (typeof ASSET_MEDIA_KINDS)[number];

/** Converte o kind do asset no tipo de mídia usado pelos slots do catálogo. */
export function assetMediaKind(kind: AssetKind, mime: string): AssetMediaKind | null {
  if (kind === 'take_audio' || kind === 'audio') return 'audio';
  if (mime.startsWith('audio/')) return 'audio';
  if (kind === 'take_video' || kind === 'clip' || kind === 'motion' || kind === 'redraw' || kind === 'final' || kind === 'export') {
    return 'video';
  }
  if (kind === 'upscaled') return mime.startsWith('video/') ? 'video' : 'image';
  if (kind === 'take_image' || kind === 'keyframe' || kind === 'reference' || kind === 'upload') {
    if (mime.startsWith('audio/')) return 'audio';
    return mime.startsWith('video/') ? 'video' : 'image';
  }
  return null;
}
