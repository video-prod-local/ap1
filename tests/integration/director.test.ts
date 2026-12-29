import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { getFfmpegInfo } from '../../src/helpers/ffmpeg.ts';
import { drainQueue } from '../../src/modules/jobs/worker.ts';
import { api, postJson, startTestServer } from '../helpers.ts';
import type { TestServer } from '../helpers.ts';

/* eslint-disable @typescript-eslint/no-explicit-any */

let srv: TestServer;

before(async () => {
  srv = await startTestServer();
});

after(async () => {
  await srv.close();
});

const ffmpegSkip = getFfmpegInfo().available ? false : 'ffmpeg indisponível nesta máquina';

test('Modo Diretor: run com autoApprove percorre roteiro → keyframes → render/QA → montagem → completed sem parar nos gates', { skip: ffmpegSkip }, async () => {
  const created = await postJson<any>(srv.baseUrl, '/api/v1/projects', {
    name: 'Diretor automático',
    description: 'Fluxo completo sem aprovações manuais',
    context: { briefing: 'Vídeo curto sobre café artesanal', tone: 'inspirador' },
    format: { aspectRatio: '16:9', targetDurationSec: 12 },
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const projectId = created.body.data.projectId as string;

  const run = await postJson<any>(srv.baseUrl, `/api/v1/projects/${projectId}/run`, { autoApprove: true });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  assert.equal(run.body.data.job.params.autoApprove, true);
  assert.equal(run.body.data.job.type, 'workflow');

  await drainQueue();
  const project = await api<any>(srv.baseUrl, `/api/v1/projects/${projectId}`);
  assert.equal(project.status, 200);
  const data = project.body.data;
  assert.equal(data.status, 'completed', JSON.stringify({ gates: data.gates, error: data.error }));
  assert.ok(data.finalAssetId, 'vídeo final deve existir');
  assert.ok(data.scenes.length >= 1);
  for (const key of ['storyboard', 'keyframes', 'final']) {
    assert.equal(data.gates[key].status, 'approved', `gate ${key}: ${JSON.stringify(data.gates[key])}`);
    assert.equal(data.gates[key].approvedBy, 'director');
    assert.equal(data.gates[key].note, 'Aprovado automaticamente (Modo Diretor).');
    assert.ok(data.gates[key].hash);
  }
  assert.equal(data.gateValidity.storyboard, true);
  assert.equal(data.gateValidity.keyframes, true);
  assert.equal(data.gateValidity.final, true);

  const jobs = await api<any>(srv.baseUrl, `/api/v1/jobs?projectId=${projectId}`);
  assert.equal(jobs.status, 200);
  const workflowJob = (jobs.body.data.items as any[]).find((job) => job.type === 'workflow');
  assert.ok(workflowJob);
  assert.equal(workflowJob.status, 'done');
  assert.equal(workflowJob.result.completed, true);
  assert.ok((workflowJob.logs as any[]).some((log) => String(log.message).includes('aprovado automaticamente (Modo Diretor)')));
});

test('Modo Diretor: sem autoApprove o fluxo continua pausando no gate do roteiro (controle manual preservado)', { skip: ffmpegSkip }, async () => {
  const created = await postJson<any>(srv.baseUrl, '/api/v1/projects', {
    name: 'Manual',
    context: { briefing: 'Teste de pausa no gate' },
    format: { aspectRatio: '16:9', targetDurationSec: 10 },
  });
  const projectId = created.body.data.projectId as string;
  const run = await postJson<any>(srv.baseUrl, `/api/v1/projects/${projectId}/run`, {});
  assert.equal(run.status, 202);
  assert.equal(run.body.data.job.params.autoApprove, undefined);
  await drainQueue();
  const project = await api<any>(srv.baseUrl, `/api/v1/projects/${projectId}`);
  assert.equal(project.body.data.status, 'awaiting_approval');
  assert.equal(project.body.data.gates.storyboard.status, 'pending');
  assert.equal(project.body.data.gates.storyboard.approvedBy, null);
});
