import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { env } from '../../src/config/env.ts';
import { getModels } from '../../src/catalog/loader.ts';
import { drainQueue } from '../../src/modules/jobs/worker.ts';
import { api, postJson, startTestServer, TINY_PNG } from '../helpers.ts';
import type { TestServer } from '../helpers.ts';

let srv: TestServer;

before(async () => {
  srv = await startTestServer();
});

after(async () => {
  await srv.close();
});

interface AssetData {
  assetId: string;
  kind: string;
  url: string;
  mime: string;
  bytes: number;
  mediaKind: string;
  originalName: string | null;
}

test('upload de referência: PNG válido, MIME forjado rejeitado, download e exclusão', async () => {
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(TINY_PNG)], { type: 'image/png' }), 'minha-referencia.png');
  const upload = await fetch(`${srv.baseUrl}/api/v1/assets`, { method: 'POST', body: form });
  const body = (await upload.json()) as { success: boolean; data: AssetData };
  assert.equal(upload.status, 201, JSON.stringify(body));
  const asset = body.data;
  assert.equal(asset.kind, 'upload');
  assert.equal(asset.mime, 'image/png');
  assert.equal(asset.mediaKind, 'image');
  assert.equal(asset.originalName, 'minha-referencia.png');
  assert.ok(asset.url.startsWith('/files/assets/local/uploads/'));
  assert.equal(asset.bytes, TINY_PNG.length);

  const download = await fetch(`${srv.baseUrl}${asset.url}`);
  assert.equal(download.status, 200);
  assert.equal(download.headers.get('content-type'), 'image/png');
  const bytes = new Uint8Array(await download.arrayBuffer());
  assert.equal(bytes.length, TINY_PNG.length);

  // Texto com extensão .png → assinatura inválida
  const fake = new FormData();
  fake.append('file', new Blob(['isto não é uma imagem'], { type: 'image/png' }), 'falso.png');
  const fakeUpload = await fetch(`${srv.baseUrl}/api/v1/assets`, { method: 'POST', body: fake });
  const fakeBody = (await fakeUpload.json()) as { success: boolean; code: string };
  assert.equal(fakeUpload.status, 400);
  assert.equal(fakeBody.code, 'UPLOAD_INVALID');

  // Sem arquivo
  const empty = new FormData();
  empty.append('campo', 'valor');
  const emptyUpload = await fetch(`${srv.baseUrl}/api/v1/assets`, { method: 'POST', body: empty });
  const emptyBody = (await emptyUpload.json()) as { code: string };
  assert.equal(emptyUpload.status, 400);
  assert.equal(emptyBody.code, 'UPLOAD_INVALID');

  // Lista por tipo
  const list = await api<{ items: AssetData[] }>(srv.baseUrl, '/api/v1/assets?type=image');
  assert.equal(list.status, 200);
  assert.ok(list.body.data?.items.some((item) => item.assetId === asset.assetId));

  // Exclusão → some do detalhe e do disco
  const removed = await api(srv.baseUrl, `/api/v1/assets/${asset.assetId}`, { method: 'DELETE' });
  assert.equal(removed.status, 200);
  const afterDelete = await api(srv.baseUrl, `/api/v1/assets/${asset.assetId}`);
  assert.equal(afterDelete.status, 404);
  const fileAfter = await fetch(`${srv.baseUrl}${asset.url}`);
  assert.equal(fileAfter.status, 404);
});

test('take com mídia de outro papel ou tipo errado é rejeitado; mídia inexistente → 404', async () => {
  // asset de imagem enviado para papel inexistente no modo t2i
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(TINY_PNG)], { type: 'image/png' }), 'ref.png');
  const upload = await fetch(`${srv.baseUrl}/api/v1/assets`, { method: 'POST', body: form });
  const asset = ((await upload.json()) as { data: AssetData }).data;

  const wrongRole = await postJson(srv.baseUrl, '/api/v1/generations', {
    kind: 'video',
    modelId: 'mock-video',
    mode: 'i2v',
    prompt: 'teste',
    media: [{ role: 'end_image', assetId: asset.assetId }],
  });
  assert.equal(wrongRole.status, 400);
  assert.equal(wrongRole.body.code, 'UNSUPPORTED_MEDIA');

  const missingAsset = await postJson(srv.baseUrl, '/api/v1/generations', {
    kind: 'video',
    modelId: 'mock-video',
    mode: 'i2v',
    prompt: 'teste',
    media: [{ role: 'start_image', assetId: '00000000-0000-0000-0000-000000000000' }],
  });
  assert.equal(missingAsset.status, 404);
  assert.equal(missingAsset.body.code, 'NOT_FOUND');
});

test('cota de takes ativos → 429 QUEUE_LIMIT_REACHED e libera ao cancelar', async () => {
  const previous = env.QUEUE_MAX_ACTIVE_PER_USER;
  env.QUEUE_MAX_ACTIVE_PER_USER = 2;
  const createdIds: string[] = [];
  try {
    for (let i = 0; i < 2; i++) {
      const created = await postJson<{ generationId: string }>(srv.baseUrl, '/api/v1/generations', {
        kind: 'image',
        modelId: 'mock-image',
        prompt: `Cota ${i}`,
      });
      assert.equal(created.status, 201);
      createdIds.push(created.body.data?.generationId as string);
    }
    const third = await postJson(srv.baseUrl, '/api/v1/generations', {
      kind: 'image',
      modelId: 'mock-image',
      prompt: 'Cota excedida',
    });
    assert.equal(third.status, 429);
    assert.equal(third.body.code, 'QUEUE_LIMIT_REACHED');

    for (const id of createdIds) {
      const cancel = await postJson(srv.baseUrl, `/api/v1/generations/${id}/cancel`, {});
      assert.equal(cancel.status, 200);
    }
    const afterCancel = await postJson<{ generationId: string }>(srv.baseUrl, '/api/v1/generations', {
      kind: 'image',
      modelId: 'mock-image',
      prompt: 'Cota liberada',
    });
    assert.equal(afterCancel.status, 201);
    await postJson(srv.baseUrl, `/api/v1/generations/${afterCancel.body.data?.generationId}/cancel`, {});
  } finally {
    env.QUEUE_MAX_ACTIVE_PER_USER = previous;
  }
});

test('engine/status e jobs: fila, detalhe e cancelamento sincronizado com o take', async () => {
  const status = await api<{
    engine: { mode: string; isMock: boolean };
    catalog: { total: number; available: number; issues: unknown[] };
    ffmpeg: { available: boolean };
    queue: { maxConcurrent: number };
  }>(srv.baseUrl, '/api/v1/engine/status');
  assert.equal(status.status, 200);
  assert.equal(status.body.data?.engine.mode, 'mock');
  assert.equal(status.body.data?.engine.isMock, true);
  assert.equal(status.body.data?.catalog.total, getModels().length);
  assert.equal(status.body.data?.catalog.available, 3); // mock-image, mock-video e mock-audio
  assert.deepEqual(status.body.data?.catalog.issues, []);
  assert.equal(status.body.data?.queue.maxConcurrent, 1);

  const created = await postJson<{ generationId: string }>(srv.baseUrl, '/api/v1/generations', {
    kind: 'image',
    modelId: 'mock-image',
    prompt: 'Job para cancelar',
  });
  const generationId = created.body.data?.generationId as string;

  const jobs = await api<{ items: Array<{ jobId: string; type: string; status: string; generationId: string }> }>(
    srv.baseUrl,
    `/api/v1/jobs?type=generation&generationId=${generationId}`,
  );
  assert.equal(jobs.status, 200);
  const job = jobs.body.data?.items[0];
  assert.ok(job);
  assert.equal(job.type, 'generation');
  assert.equal(job.status, 'queued');

  const detail = await api<{ jobId: string }>(srv.baseUrl, `/api/v1/jobs/${job.jobId}`);
  assert.equal(detail.status, 200);

  const cancelJob = await postJson<{ status: string }>(srv.baseUrl, `/api/v1/jobs/${job.jobId}/cancel`, {});
  assert.equal(cancelJob.status, 200);
  assert.equal(cancelJob.body.data?.status, 'cancelled');

  const take = await api<{ status: string }>(srv.baseUrl, `/api/v1/generations/${generationId}`);
  assert.equal(take.body.data?.status, 'cancelled');

  const missingJob = await api(srv.baseUrl, '/api/v1/jobs/nao-existe');
  assert.equal(missingJob.status, 404);

  await drainQueue();
});

test('rota desconhecida e arquivo fora do storage retornam 404 em JSON', async () => {
  const unknown = await api(srv.baseUrl, '/api/v1/rota-que-nao-existe');
  assert.equal(unknown.status, 404);
  assert.equal(unknown.body.code, 'NOT_FOUND');

  const traversal = await fetch(`${srv.baseUrl}/files/assets/local/..%2F..%2Fpackage.json`);
  assert.equal(traversal.status, 404);

  const outside = await fetch(`${srv.baseUrl}/files/api/v1/health`);
  assert.equal(outside.status, 404);
});
