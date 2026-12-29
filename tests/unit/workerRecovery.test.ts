import assert from 'node:assert/strict';
import { test } from 'node:test';
import { db } from '../../src/providers/jsonDb.ts';
import GenerationRepository from '../../src/modules/generations/generationRepository.ts';
import JobRepository from '../../src/modules/jobs/jobRepository.ts';
import { recoverOrphanedJobs } from '../../src/modules/jobs/worker.ts';
import type { GenerationRecord } from '../../src/types/generation.ts';
import type { JobRecord } from '../../src/types/job.ts';

function nowIso(): string {
  return new Date().toISOString();
}

function seedRunning(options: { jobId: string; generationId: string; attempts: number; maxAttempts: number; heartbeatAt: string }): void {
  const now = nowIso();
  const generation: GenerationRecord = {
    generationId: options.generationId,
    userId: 'local',
    kind: 'image',
    mode: 't2i',
    modelId: 'mock-image',
    modelName: 'Imagem simulada',
    provider: 'mock',
    prompt: 'teste',
    negativePrompt: '',
    params: {},
    media: [],
    status: 'running',
    progress: 40,
    progressEstimated: true,
    stage: 'sampling',
    message: 'Gerando…',
    etaSec: 2,
    previewAssetId: null,
    outputAssetIds: [],
    generationTimeMs: null,
    error: null,
    isMock: true,
    projectId: null,
    lockKey: `generation:${options.generationId}`,
    idempotencyKey: null,
    warnings: [],
    createdAt: now,
    updatedAt: now,
    startedAt: now,
    finishedAt: null,
    deletedAt: null,
    version: 1,
  };
  GenerationRepository.create(generation);
  const job: JobRecord = {
    jobId: options.jobId,
    userId: 'local',
    projectId: null,
    sceneId: null,
    generationId: options.generationId,
    type: 'generation',
    params: { modelId: 'mock-image', mode: 't2i', generationId: options.generationId },
    status: 'running',
    progress: 40,
    currentNodeId: null,
    currentStep: 'Gerando…',
    logs: [],
    result: null,
    error: null,
    attempts: options.attempts,
    maxAttempts: options.maxAttempts,
    cancelRequested: false,
    lockKey: `generation:${options.generationId}`,
    workerId: 'worker-morto',
    heartbeatAt: options.heartbeatAt,
    queuedAt: now,
    startedAt: now,
    finishedAt: null,
    createdAt: now,
    updatedAt: now,
    version: 1,
  };
  JobRepository.create(job);
}

test('boot: job running com heartbeat recente ainda é órfão (processo único) e volta para a fila', () => {
  db.reset();
  seedRunning({ jobId: 'j1', generationId: 'g1', attempts: 1, maxAttempts: 2, heartbeatAt: nowIso() });
  const recovered = recoverOrphanedJobs();
  assert.equal(recovered, 1);
  const job = JobRepository.getOneById('j1');
  assert.equal(job?.status, 'queued');
  assert.equal(job?.workerId, null);
  assert.equal(job?.lockKey, 'generation:g1');
  const generation = GenerationRepository.getOneById('g1');
  assert.equal(generation?.status, 'queued');
  assert.equal(generation?.progress, 0);
  assert.equal(generation?.error, null);
});

test('boot: job running sem tentativas restantes vira failed WORKER_LOST e a geração também', () => {
  db.reset();
  seedRunning({ jobId: 'j2', generationId: 'g2', attempts: 2, maxAttempts: 2, heartbeatAt: nowIso() });
  assert.equal(recoverOrphanedJobs(), 1);
  const job = JobRepository.getOneById('j2');
  assert.equal(job?.status, 'failed');
  assert.equal(job?.error?.code, 'WORKER_LOST');
  assert.equal(job?.lockKey, null);
  const generation = GenerationRepository.getOneById('g2');
  assert.equal(generation?.status, 'failed');
  assert.equal(generation?.error?.code, 'WORKER_LOST');
  assert.equal(generation?.lockKey, null);
});
