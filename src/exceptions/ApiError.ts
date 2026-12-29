// ============================================================================
// ApiError — erro de negócio com HTTP status + código estruturado.
// Services lançam ApiError; o errorMiddleware converte em resposta padrão:
//   { success: false, code, message, errors? }
// ============================================================================

export type ApiErrorCode =
  | 'VALIDATION_ERROR'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'RATE_LIMITED'
  | 'QUEUE_LIMIT_REACHED'
  | 'MODEL_NOT_FOUND'
  | 'MODALITY_NOT_SUPPORTED'
  | 'MODEL_UNAVAILABLE'
  | 'PROVIDER_MISMATCH'
  | 'PIPELINE_UNSUPPORTED'
  | 'RUNTIME_POOL_DISABLED'
  | 'RUNTIME_MEMORY_FULL'
  | 'MEDIA_REQUIRED'
  | 'UNSUPPORTED_MEDIA'
  | 'FILE_TOO_LARGE'
  | 'UPLOAD_INVALID'
  | 'GATE_NOT_READY'
  | 'GATE_INVALIDATED'
  | 'SCENE_NOT_FOUND'
  | 'PROJECT_LOCKED'
  | 'WORKFLOW_INVALID'
  | 'WORKFLOW_CYCLE'
  | 'NO_SCENES'
  | 'LLM_INVALID_OUTPUT'
  | 'LLM_UNAVAILABLE'
  | 'VLM_UNAVAILABLE'
  | 'VLM_INVALID_OUTPUT'
  | 'STT_UNAVAILABLE'
  | 'STT_INVALID_OUTPUT'
  | 'LICENSE_INVALID'
  | 'LINK_INVALID'
  | 'LINK_BLOCKED'
  | 'ENGINE_UNAVAILABLE'
  | 'FFMPEG_UNAVAILABLE'
  | 'HUB_UNREACHABLE'
  | 'MODEL_DOWNLOAD_FAILED'
  | 'MODEL_FILE_HASH_MISMATCH'
  | 'VRAM_INSUFFICIENT'
  | 'PROVIDER_UNAVAILABLE'
  | 'PROVIDER_TIMEOUT'
  | 'WORKER_LOST'
  | 'JOB_NOT_CANCELLABLE'
  | 'PAYLOAD_TOO_LARGE'
  | 'INTERNAL_ERROR';

export class ApiError extends Error {
  readonly statusCode: number;
  readonly code: ApiErrorCode;
  readonly details?: unknown;
  /** Headers extras (ex.: `Retry-After` em 503). */
  readonly headers: Record<string, string> | undefined;

  constructor(
    statusCode: number,
    code: ApiErrorCode,
    message: string,
    details?: unknown,
    headers?: Record<string, string>,
  ) {
    super(message);
    this.name = 'ApiError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
    this.headers = headers;
  }

  static badRequest(message: string, code: ApiErrorCode = 'VALIDATION_ERROR', details?: unknown): ApiError {
    return new ApiError(400, code, message, details);
  }

  static notFound(message = 'Recurso não encontrado', code: ApiErrorCode = 'NOT_FOUND'): ApiError {
    return new ApiError(404, code, message);
  }

  static conflict(message: string, code: ApiErrorCode = 'CONFLICT'): ApiError {
    return new ApiError(409, code, message);
  }

  static tooManyRequests(message = 'Muitas requisições. Aguarde alguns segundos.', code: ApiErrorCode = 'RATE_LIMITED'): ApiError {
    return new ApiError(429, code, message);
  }

  static internal(message = 'Erro interno do servidor'): ApiError {
    return new ApiError(500, 'INTERNAL_ERROR', message);
  }
}
