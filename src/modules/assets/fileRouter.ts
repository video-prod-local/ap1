import { createReadStream, existsSync, statSync } from 'node:fs';
import path from 'node:path';
import express from 'express';
import type { Request, Response } from 'express';
import { MIME_BY_EXT } from '../../helpers/upload.ts';
import { storageRoot, storagePath } from '../../helpers/paths.ts';

// ============================================================================
// FileRouter — serve arquivos de STORAGE_DIR/assets/local/... em `/files/...`.
// Sem login: a checagem é que o caminho esteja confinado ao storage (sem `..`)
// e dentro de `assets/local/`. Suporta Range (vídeo com seek no player).
// ============================================================================

const router = express.Router();
const ALLOWED_SEGMENT = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;

function sendNotFound(res: Response): void {
  res.status(404).json({ success: false, code: 'NOT_FOUND', message: 'Arquivo não encontrado.' });
}

function handler(req: Request, res: Response): void {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.status(405).json({ success: false, code: 'VALIDATION_ERROR', message: 'Método não permitido.' });
    return;
  }

  let relative: string;
  try {
    relative = decodeURIComponent(req.path).replace(/^\/+/, '');
  } catch {
    sendNotFound(res);
    return;
  }
  if (!relative || relative.includes('\0') || relative.includes('\\')) {
    sendNotFound(res);
    return;
  }
  const segments = relative.split('/');
  if (segments.length < 4 || segments[0] !== 'assets' || segments[1] !== 'local') {
    sendNotFound(res);
    return;
  }
  if (!segments.every((segment) => ALLOWED_SEGMENT.test(segment) && segment !== '.' && segment !== '..')) {
    sendNotFound(res);
    return;
  }

  let absolute: string;
  try {
    absolute = storagePath(relative);
  } catch {
    sendNotFound(res);
    return;
  }
  if (!existsSync(absolute)) {
    sendNotFound(res);
    return;
  }
  const stats = statSync(absolute);
  if (!stats.isFile()) {
    sendNotFound(res);
    return;
  }

  const ext = path.extname(absolute).toLowerCase();
  const mime = MIME_BY_EXT[ext] ?? 'application/octet-stream';
  const filename = path.basename(absolute);
  res.setHeader('Content-Type', mime);
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Cache-Control', 'private, max-age=3600');
  res.setHeader('Content-Disposition', `inline; filename="${filename}"`);
  res.setHeader('X-Content-Type-Options', 'nosniff');

  const rangeHeader = req.headers['range'];
  if (typeof rangeHeader === 'string' && rangeHeader.startsWith('bytes=')) {
    const [startRaw, endRaw] = rangeHeader.replace('bytes=', '').split('-');
    const start = startRaw ? Number(startRaw) : 0;
    const end = endRaw ? Math.min(Number(endRaw), stats.size - 1) : stats.size - 1;
    if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start < 0 || start >= stats.size) {
      res.status(416).setHeader('Content-Range', `bytes */${stats.size}`);
      res.end();
      return;
    }
    res.status(206);
    res.setHeader('Content-Range', `bytes ${start}-${end}/${stats.size}`);
    res.setHeader('Content-Length', String(end - start + 1));
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    createReadStream(absolute, { start, end }).on('error', () => res.destroy()).pipe(res);
    return;
  }

  res.setHeader('Content-Length', String(stats.size));
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  createReadStream(absolute).on('error', () => res.destroy()).pipe(res);
}

router.use(handler);

export function filesRoot(): string {
  return storageRoot();
}

export default router;
