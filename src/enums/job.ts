export const JOB_STATUSES = ['queued', 'running', 'done', 'failed', 'cancelled'] as const;
export type JobStatus = (typeof JOB_STATUSES)[number];

export const JOB_TYPES = ['workflow', 'scene', 'generation', 'model_install', 'reference_analyze', 'editor_export', 'asset_upscale'] as const;
export type JobType = (typeof JOB_TYPES)[number];

export const JOB_LOG_LEVELS = ['info', 'warn', 'error'] as const;
export type JobLogLevel = (typeof JOB_LOG_LEVELS)[number];
