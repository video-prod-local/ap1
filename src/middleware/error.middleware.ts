import type { Request, Response, NextFunction } from 'express';
import multer from 'multer';
import { ApiError } from '../exceptions/ApiError.ts';

// Middleware global de erros — último da cadeia (depois das rotas).
// ApiError → resposta estruturada; Multer/body-parser → 4xx mapeados;
// qualquer outro → 500 genérico (nunca vaza stack/erro bruto de provider).
export function errorMiddleware(error: unknown, req: Request, res: Response, _next: NextFunction): void {
  if (error instanceof ApiError) {
    if (error.headers) {
      for (const [name, value] of Object.entries(error.headers)) res.setHeader(name, value);
    }
    res.status(error.statusCode).json({
      success: false,
      code: error.code,
      message: error.message,
      ...(error.details !== undefined ? { errors: error.details } : {}),
    });
    return;
  }

  // Upload: arquivo maior que o limite → 413 FILE_TOO_LARGE
  if (error instanceof multer.MulterError) {
    if (error.code === 'LIMIT_FILE_SIZE') {
      res.status(413).json({
        success: false,
        code: 'FILE_TOO_LARGE',
        message: 'O arquivo excede o tamanho máximo permitido para upload (imagem, vídeo ou áudio).',
      });
      return;
    }
    res.status(400).json({
      success: false,
      code: 'UPLOAD_INVALID',
      message: `Falha no upload: ${error.code}.`,
    });
    return;
  }

  // Erros do body-parser / http-errors (ex.: entity.too.large → 413)
  if (typeof error === 'object' && error !== null) {
    const status = Number((error as { status?: unknown }).status ?? (error as { statusCode?: unknown }).statusCode);
    if (Number.isInteger(status) && status >= 400 && status < 500) {
      const type = (error as { type?: unknown }).type;
      res.status(status).json({
        success: false,
        code: type === 'entity.too.large' ? 'PAYLOAD_TOO_LARGE' : 'VALIDATION_ERROR',
        message: status === 413 ? 'Payload muito grande.' : 'Payload da requisição inválido.',
      });
      return;
    }
  }

  console.error('[Error] Erro não tratado:', {
    method: req.method,
    path: req.originalUrl.split('?')[0],
    message: error instanceof Error ? error.message : String(error),
  });
  res.status(500).json({
    success: false,
    code: 'INTERNAL_ERROR',
    message: 'Erro interno do servidor.',
  });
}
