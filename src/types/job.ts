import type { JobLogLevel, JobStatus, JobType } from '../enums/job.ts';

export interface JobLogEntry {
  at: string;
  level: JobLogLevel;
  message: string;
}

export interface JobError {
  code: string;
  message: string;
}

export interface JobRecord {
  jobId: string;
  userId: string;
  projectId: string | null;
  sceneId: string | null;
  generationId: string | null;
  type: JobType;
  params: Record<string, unknown>;
  status: JobStatus;
  progress: number;
  currentNodeId: string | null;
  currentStep: string | null;
  logs: JobLogEntry[];
  result: Record<string, unknown> | null;
  error: JobError | null;
  attempts: number;
  maxAttempts: number;
  cancelRequested: boolean;
  lockKey: string | null;
  workerId: string | null;
  heartbeatAt: string | null;
  queuedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  createdAt: string;
  updatedAt: string;
  version: number;
}
