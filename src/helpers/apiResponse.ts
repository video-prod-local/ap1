import type { Response } from 'express';

// ============================================================================
// Helpers de resposta padrão (mesmo contrato do AUTOMATIZE).
// Sucesso: { success: true, data, message? }
// Erro:    { success: false, code, message, errors? }
// ============================================================================

export function sendSuccess<T>(res: Response, data: T, statusCode = 200, message?: string): Response {
  return res.status(statusCode).json({
    success: true,
    data,
    ...(message !== undefined ? { message } : {}),
  });
}

export function sendError(
  res: Response,
  message: string,
  statusCode = 400,
  code = 'VALIDATION_ERROR',
  errors?: unknown,
): Response {
  return res.status(statusCode).json({
    success: false,
    code,
    message,
    ...(errors !== undefined ? { errors } : {}),
  });
}
