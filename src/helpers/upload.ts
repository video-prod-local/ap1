// Validação de upload por assinatura mágica (não confia no header/extensão).
// Aceita imagens (PNG/JPG/WEBP/GIF), vídeos (MP4/MOV/WEBM/MKV/AVI) e áudios
// (WAV/MP3/OGG/FLAC) — usados nas referências do Gerador (imagem/vídeo/link).

export type MediaKind = 'image' | 'video' | 'audio';

export interface DetectedMedia {
  kind: MediaKind;
  ext: string;
  mime: string;
}

export interface DetectedImage {
  ext: 'png' | 'jpg' | 'webp';
  mime: string;
}

export function detectImageType(buffer: Buffer): DetectedImage | null {
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return { ext: 'png', mime: 'image/png' };
  }
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return { ext: 'jpg', mime: 'image/jpeg' };
  }
  if (
    buffer.length >= 12 &&
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return { ext: 'webp', mime: 'image/webp' };
  }
  return null;
}

/** Detecta imagem, vídeo ou áudio pela assinatura mágica do conteúdo. */
export function detectMediaType(buffer: Buffer): DetectedMedia | null {
  if (buffer.length < 12) return null;

  const image = detectImageType(buffer);
  if (image) return { kind: 'image', ext: image.ext, mime: image.mime };
  const head6 = buffer.subarray(0, 6).toString('ascii');
  if (head6 === 'GIF87a' || head6 === 'GIF89a') return { kind: 'image', ext: 'gif', mime: 'image/gif' };

  // RIFF: WAVE (áudio), AVI (vídeo), WEBP (já tratado acima).
  if (buffer.subarray(0, 4).toString('ascii') === 'RIFF') {
    const brand = buffer.subarray(8, 12).toString('ascii');
    if (brand === 'WAVE') return { kind: 'audio', ext: 'wav', mime: 'audio/wav' };
    if (brand === 'AVI ') return { kind: 'video', ext: 'avi', mime: 'video/x-msvideo' };
  }

  // ISO BMFF (MP4/MOV/M4A): caixa `ftyp` no offset 4.
  if (buffer.subarray(4, 8).toString('ascii') === 'ftyp') {
    const brand = buffer.subarray(8, 12).toString('ascii').toLowerCase();
    if (brand.startsWith('m4a') || brand.startsWith('m4b')) return { kind: 'audio', ext: 'm4a', mime: 'audio/mp4' };
    if (brand.startsWith('qt')) return { kind: 'video', ext: 'mov', mime: 'video/quicktime' };
    return { kind: 'video', ext: 'mp4', mime: 'video/mp4' };
  }

  // EBML: WebM ou Matroska (MKV).
  if (buffer.length >= 4 && buffer[0] === 0x1a && buffer[1] === 0x45 && buffer[2] === 0xdf && buffer[3] === 0xa3) {
    const probe = buffer.subarray(0, Math.min(64, buffer.length)).toString('latin1').toLowerCase();
    if (probe.includes('webm')) return { kind: 'video', ext: 'webm', mime: 'video/webm' };
    return { kind: 'video', ext: 'mkv', mime: 'video/x-matroska' };
  }

  // Áudios comuns: MP3 (ID3 ou frame sync), OGG, FLAC.
  if (buffer.subarray(0, 3).toString('ascii') === 'ID3') return { kind: 'audio', ext: 'mp3', mime: 'audio/mpeg' };
  if (buffer[0] === 0xff && ((buffer[1] ?? 0) & 0xe0) === 0xe0) return { kind: 'audio', ext: 'mp3', mime: 'audio/mpeg' };
  if (buffer.subarray(0, 4).toString('ascii') === 'OggS') return { kind: 'audio', ext: 'ogg', mime: 'audio/ogg' };
  if (buffer.subarray(0, 4).toString('ascii') === 'fLaC') return { kind: 'audio', ext: 'flac', mime: 'audio/flac' };

  return null;
}

export const MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.avi': 'video/x-msvideo',
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.flac': 'audio/flac',
  '.m4a': 'audio/mp4',
  '.json': 'application/json',
  '.txt': 'text/plain; charset=utf-8',
};
