import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { env } from '../../src/config/env.ts';
import { drainQueue, runWorkerOnce } from '../../src/modules/jobs/worker.ts';
import { getFfmpegInfo } from '../../src/helpers/ffmpeg.ts';
import { api, postJson, sleep, startTestServer, TINY_PNG } from '../helpers.ts';
import type { TestServer } from '../helpers.ts';

let srv: TestServer;

before(async () => {
  srv = await startTestServer();
});

after(async () => {
  await srv.close();
});

interface GenerationData {
  generationId: string;
  status: string;
  progress: number;
  progressEstimated: boolean;
  stage: string | null;
  message: string;
  mode: string;
  isMock: boolean;
  etaSec: number | null;
  params: Record<string, unknown>;
  outputAssetIds: string[];
  outputs: Array<{ assetId: string; url: string; mime: string; kind: string; meta: Record<string, unknown> }>;
  error: { code: string; message: string } | null;
  warnings: string[];
  media: Array<{ role: string; assetId: string }>;
}

async function uploadPng(): Promise<{ assetId: string; url: string }> {
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(TINY_PNG)], { type: 'image/png' }), 'ref.png');
  const response = await fetch(`${srv.baseUrl}/api/v1/assets`, { method: 'POST', body: form });
  const body = (await response.json()) as { success: boolean; data: { assetId: string; url: string } };
  assert.equal(response.status, 201, JSON.stringify(body));
  return body.data;
}

test('health, catálogo e plan respondem no contrato { success, data }', async () => {
  const health = await api(srv.baseUrl, '/api/v1/health');
  assert.equal(health.status, 200);
  assert.equal(health.body.success, true);

  const models = await api<Array<{ id: string; available: boolean; isMock: boolean; etaHint: number | null }>>(
    srv.baseUrl,
    '/api/v1/catalog/models?kind=video',
  );
  assert.equal(models.status, 200);
  const list = models.body.data ?? [];
  assert.equal(list.length, 2);
  assert.equal(list[0]?.id, 'mock-video');
  assert.equal(list[0]?.available, true);
  assert.equal(list[0]?.isMock, true);
  assert.equal(list[0]?.etaHint, 6);
  // Modelo real de vídeo (AnimateDiff) aparece indisponível no modo simulado (sem provider mock).
  const anim = list.find((model) => model.id === 'animatediff-lightning') as { available: boolean; isMock: boolean } | undefined;
  assert.ok(anim);
  assert.equal(anim.available, false);
  assert.equal(anim.isMock, false);

  const imageModels = await api<Array<{ id: string }>>(srv.baseUrl, '/api/v1/catalog/models?kind=image');
  assert.equal(imageModels.body.data?.[0]?.id, 'mock-image');

  const plan = await postJson<{
    mode: string;
    ready: boolean;
    resolved: { width: number; height: number };
    params: Record<string, unknown>;
    promptRequired: boolean;
  }>(srv.baseUrl, '/api/v1/catalog/plan', {
    kind: 'image',
    modelId: 'mock-image',
    params: { aspectRatio: '9:16', resolution: '768' },
    media: [],
  });
  assert.equal(plan.status, 200);
  assert.equal(plan.body.data?.mode, 't2i');
  assert.equal(plan.body.data?.ready, true);
  assert.equal(plan.body.data?.promptRequired, true);
  assert.equal(plan.body.data?.resolved.width, 432);
  assert.equal(plan.body.data?.resolved.height, 768);
  assert.equal(typeof plan.body.data?.params['seed'], 'number');

  const planI2v = await postJson<{ mode: string; ready: boolean; missingMedia: string[] }>(srv.baseUrl, '/api/v1/catalog/plan', {
    kind: 'video',
    modelId: 'mock-video',
    mode: 'i2v',
    params: {},
    media: [],
  });
  assert.equal(planI2v.status, 200);
  assert.equal(planI2v.body.data?.ready, false);
  assert.deepEqual(planI2v.body.data?.missingMedia, ['start_image']);
});

test('take de imagem: cria → worker processa → done com SVG servido em /files', async () => {
  const created = await postJson<GenerationData>(srv.baseUrl, '/api/v1/generations', {
    kind: 'image',
    modelId: 'mock-image',
    prompt: 'Um gato astronauta flutuando sobre a lua',
    params: { aspectRatio: '16:9', resolution: '768' },
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const gen = created.body.data as GenerationData;
  assert.equal(gen.status, 'queued');
  assert.equal(gen.isMock, true);
  assert.equal(gen.mode, 't2i');
  assert.equal(gen.etaSec, 2);
  assert.equal(gen.params['width'], 768);
  assert.equal(gen.params['height'], 432);
  assert.equal(typeof gen.params['seed'], 'number');

  const processed = await drainQueue();
  assert.ok(processed >= 1);

  const done = await api<GenerationData>(srv.baseUrl, `/api/v1/generations/${gen.generationId}`);
  assert.equal(done.status, 200);
  const take = done.body.data as GenerationData;
  assert.equal(take.status, 'done', JSON.stringify({ status: take.status, error: take.error, message: take.message }));
  assert.equal(take.progress, 100);
  assert.equal(take.progressEstimated, false);
  assert.equal(take.outputAssetIds.length, 1);
  assert.equal(take.outputs.length, 1);
  const output = take.outputs[0];
  assert.ok(output);
  assert.equal(output.kind, 'take_image');
  assert.equal(output.mime, 'image/svg+xml');
  assert.equal(output.meta['mock'], true);
  assert.ok(output.url.startsWith('/files/assets/local/takes/'));
  assert.ok(output.url.endsWith('.svg'));

  const fileResponse = await fetch(`${srv.baseUrl}${output.url}`);
  assert.equal(fileResponse.status, 200);
  assert.equal(fileResponse.headers.get('content-type'), 'image/svg+xml');
  const svg = await fileResponse.text();
  assert.ok(svg.includes('IMAGEM SIMULADA'));
  assert.ok(svg.includes('Um gato astronauta'));

  // Idempotência: mesma Idempotency-Key devolve o mesmo take (200, não cria outro).
  const first = await postJson<GenerationData>(
    srv.baseUrl,
    '/api/v1/generations',
    { kind: 'image', modelId: 'mock-image', prompt: 'Chave de idempotência' },
    { 'Idempotency-Key': 'idem-001' },
  );
  const second = await postJson<GenerationData>(
    srv.baseUrl,
    '/api/v1/generations',
    { kind: 'image', modelId: 'mock-image', prompt: 'Outro texto' },
    { 'Idempotency-Key': 'idem-001' },
  );
  assert.equal(first.status, 201);
  assert.equal(second.status, 200);
  assert.equal(second.body.data?.generationId, first.body.data?.generationId);
  await drainQueue();

  // Lista por tipo com paginação por cursor
  const list = await api<{ items: GenerationData[]; nextCursor: string | null }>(srv.baseUrl, '/api/v1/generations?kind=image&limit=1');
  assert.equal(list.status, 200);
  assert.equal(list.body.data?.items.length, 1);
  assert.ok(list.body.data?.nextCursor);
  const nextPage = await api<{ items: GenerationData[]; nextCursor: string | null }>(
    srv.baseUrl,
    `/api/v1/generations?kind=image&limit=1&cursor=${encodeURIComponent(list.body.data?.nextCursor ?? '')}`,
  );
  assert.equal(nextPage.body.data?.items.length, 1);
  assert.notEqual(nextPage.body.data?.items[0]?.generationId, list.body.data?.items[0]?.generationId);
});

test('validações: mídia obrigatória, prompt vazio/longo, modelo inexistente e tipo errado', async () => {
  const missing = await postJson(srv.baseUrl, '/api/v1/generations', {
    kind: 'video',
    modelId: 'mock-video',
    mode: 'i2v',
    prompt: 'Imagem para vídeo sem imagem',
  });
  assert.equal(missing.status, 400);
  assert.equal(missing.body.code, 'MEDIA_REQUIRED');

  const emptyPrompt = await postJson(srv.baseUrl, '/api/v1/generations', {
    kind: 'image',
    modelId: 'mock-image',
    prompt: '   ',
  });
  assert.equal(emptyPrompt.status, 400);
  assert.equal(emptyPrompt.body.code, 'VALIDATION_ERROR');

  const longPrompt = await postJson(srv.baseUrl, '/api/v1/generations', {
    kind: 'image',
    modelId: 'mock-image',
    prompt: 'x'.repeat(2001),
  });
  assert.equal(longPrompt.status, 400);
  assert.equal(longPrompt.body.code, 'VALIDATION_ERROR');

  const unknownModel = await postJson(srv.baseUrl, '/api/v1/generations', {
    kind: 'image',
    modelId: 'nao-existe',
    prompt: 'oi',
  });
  assert.equal(unknownModel.status, 404);
  assert.equal(unknownModel.body.code, 'MODEL_NOT_FOUND');

  const wrongKind = await postJson(srv.baseUrl, '/api/v1/generations', {
    kind: 'video',
    modelId: 'mock-image',
    prompt: 'oi',
  });
  assert.equal(wrongKind.status, 400);
  assert.equal(wrongKind.body.code, 'MODALITY_NOT_SUPPORTED');

  const badMediaRole = await postJson(srv.baseUrl, '/api/v1/generations', {
    kind: 'video',
    modelId: 'mock-video',
    mode: 't2v',
    prompt: 'oi',
    media: [{ role: 'start_image', assetId: 'inexistente' }],
  });
  assert.equal(badMediaRole.status, 400);
  // O modo t2v não aceita mídia → ou UNSUPPORTED_MEDIA direto, ou o plan resolve outro modo;
  // aqui o modo é explícito, então o plan rejeita antes.
  assert.equal(badMediaRole.body.code, 'UNSUPPORTED_MEDIA');

  const badJson = await api(srv.baseUrl, '/api/v1/generations', { method: 'POST', body: '{ nao é json' });
  assert.equal(badJson.status, 400);
});

test('cancelar take na fila → cancelled sem asset e libera a fila', async () => {
  const created = await postJson<GenerationData>(srv.baseUrl, '/api/v1/generations', {
    kind: 'image',
    modelId: 'mock-image',
    prompt: 'Vai ser cancelado na fila',
  });
  assert.equal(created.status, 201);
  const id = created.body.data?.generationId as string;

  const cancelled = await postJson<GenerationData>(srv.baseUrl, `/api/v1/generations/${id}/cancel`, {});
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.body.data?.status, 'cancelled');

  const again = await postJson(srv.baseUrl, `/api/v1/generations/${id}/cancel`, {});
  assert.equal(again.status, 409);
  assert.equal(again.body.code, 'JOB_NOT_CANCELLABLE');

  await drainQueue();
  const after = await api<GenerationData>(srv.baseUrl, `/api/v1/generations/${id}`);
  assert.equal(after.body.data?.status, 'cancelled');
  assert.equal(after.body.data?.outputs.length, 0);

  const jobs = await api<{ items: Array<{ status: string; generationId: string }> }>(
    srv.baseUrl,
    `/api/v1/jobs?generationId=${id}`,
  );
  assert.equal(jobs.body.data?.items[0]?.status, 'cancelled');
});

test('cancelar take em execução → cancelled, sem publicar asset', async () => {
  const previousStep = env.MOCK_STEP_MS;
  env.MOCK_STEP_MS = 60;
  try {
    const created = await postJson<GenerationData>(srv.baseUrl, '/api/v1/generations', {
      kind: 'image',
      modelId: 'mock-image',
      prompt: 'Vai ser cancelado durante a execução',
    });
    assert.equal(created.status, 201);
    const id = created.body.data?.generationId as string;

    const workerPromise = runWorkerOnce();
    await sleep(90);
    const running = await api<GenerationData>(srv.baseUrl, `/api/v1/generations/${id}`);
    assert.equal(running.body.data?.status, 'running');

    const cancel = await postJson<GenerationData>(srv.baseUrl, `/api/v1/generations/${id}/cancel`, {});
    assert.equal(cancel.status, 200);
    await workerPromise;

    const final = await api<GenerationData>(srv.baseUrl, `/api/v1/generations/${id}`);
    assert.equal(final.body.data?.status, 'cancelled');
    assert.equal(final.body.data?.outputs.length, 0);
  } finally {
    env.MOCK_STEP_MS = previousStep;
  }
});

test('take de vídeo com imagem inicial (i2v): MP4 real servido com Range', async (t) => {
  if (!getFfmpegInfo(true).available) {
    t.skip('ffmpeg indisponível nesta máquina');
    return;
  }
  const ref = await uploadPng();

  const created = await postJson<GenerationData>(srv.baseUrl, '/api/v1/generations', {
    kind: 'video',
    modelId: 'mock-video',
    prompt: 'A câmera se aproxima devagar',
    params: { aspectRatio: '16:9', resolution: '480p', durationSec: 2 },
    media: [{ role: 'start_image', assetId: ref.assetId }],
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const gen = created.body.data as GenerationData;
  assert.equal(gen.mode, 'i2v');
  assert.equal(gen.params['durationSec'], 2);
  assert.equal(gen.params['width'], 854);
  assert.deepEqual(gen.media, [{ role: 'start_image', assetId: ref.assetId }]);

  await drainQueue();
  const done = await api<GenerationData>(srv.baseUrl, `/api/v1/generations/${gen.generationId}`);
  const take = done.body.data as GenerationData;
  assert.equal(take.status, 'done', JSON.stringify(take.error));
  assert.equal(take.outputs.length, 1);
  const output = take.outputs[0];
  assert.ok(output);
  assert.equal(output.kind, 'take_video');
  assert.equal(output.mime, 'video/mp4');
  assert.equal(output.meta['mock'], true);
  assert.equal(output.meta['durationSec'], 2);
  assert.ok(output.url.endsWith('.mp4'));

  const range = await fetch(`${srv.baseUrl}${output.url}`, { headers: { Range: 'bytes=0-99' } });
  assert.equal(range.status, 206);
  assert.equal(range.headers.get('accept-ranges'), 'bytes');
  assert.equal(range.headers.get('content-range')?.startsWith('bytes 0-99/'), true);
  const chunk = new Uint8Array(await range.arrayBuffer());
  assert.equal(chunk.length, 100);
  assert.equal(range.headers.get('content-type'), 'video/mp4');
});

test('excluir take: bloqueado enquanto ativo; done pode ser excluído e some da lista/detalhe', async () => {
  const created = await postJson<GenerationData>(srv.baseUrl, '/api/v1/generations', {
    kind: 'image',
    modelId: 'mock-image',
    prompt: 'Para excluir depois',
  });
  const id = created.body.data?.generationId as string;

  const removeActive = await api(srv.baseUrl, `/api/v1/generations/${id}`, { method: 'DELETE' });
  assert.equal(removeActive.status, 409);
  assert.equal(removeActive.body.code, 'CONFLICT');

  await drainQueue();
  const removed = await api(srv.baseUrl, `/api/v1/generations/${id}`, { method: 'DELETE' });
  assert.equal(removed.status, 200);

  const missing = await api(srv.baseUrl, `/api/v1/generations/${id}`);
  assert.equal(missing.status, 404);

  const notFound = await api(srv.baseUrl, '/api/v1/generations/nao-existe');
  assert.equal(notFound.status, 404);
});
