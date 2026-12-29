import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { env } from '../../src/config/env.ts';
import { getModelById, reloadCatalog } from '../../src/catalog/loader.ts';
import { isModelInstalled, planGeneration } from '../../src/catalog/plan.ts';
import { runWorkerOnce, drainQueue } from '../../src/modules/jobs/worker.ts';
import { api, postJson, sleep, startTestServer } from '../helpers.ts';
import type { TestServer } from '../helpers.ts';

/* eslint-disable @typescript-eslint/no-explicit-any */

const CONFIG_BYTES = Buffer.from('{"ok":true}', 'utf-8');
const WEIGHTS_BYTES = Buffer.alloc(300_000, 7);
const CONFIG_SHA = createHash('sha256').update(CONFIG_BYTES).digest('hex');
const FAKE_RUNTIME = path.resolve('tests/fixtures/fake_runtime.py');
const HAS_PYTHON = (() => {
  const probe = spawnSync('python', ['--version'], { encoding: 'utf-8', timeout: 8000 });
  return !probe.error && probe.status === 0;
})();

let srv: TestServer;
let hubServer: http.Server;
let hubBaseUrl = '';
let tempRoot = '';
let hubRequests: string[] = [];

const previousEnv: Record<string, string> = {};

function setEnv(key: string, value: string): void {
  if (!(key in previousEnv)) previousEnv[key] = (env as Record<string, unknown>)[key] as string;
  (env as unknown as Record<string, string>)[key] = value;
}

function restoreEnv(): void {
  for (const [key, value] of Object.entries(previousEnv)) {
    (env as unknown as Record<string, string>)[key] = value;
  }
}

function testModelYaml(input: {
  id: string;
  name: string;
  repo: string;
  files: Array<{ path: string; sizeBytes?: number; sha256?: string }>;
  prompt?: { supportsNegative: boolean };
}): string {
  const files = input.files
    .map((file) => `      - { path: ${file.path}${file.sizeBytes ? `, sizeBytes: ${file.sizeBytes}` : ''}${file.sha256 ? `, sha256: "${file.sha256}"` : ''} }`)
    .join('\n');
  return `id: ${input.id}
name: ${input.name}
kind: image
status: active
licenseTier: open_permissive
minVramGb: 0
tags: [real, teste]
description: Modelo de teste do Hub.
prompt:
  maxChars: 500
  supportsNegative: ${input.prompt?.supportsNegative ?? true}
defaultMode: t2i
install:
  source: huggingface
  repo: ${input.repo}
  revision: main
  files:
${files}
runtime:
  pipeline: sd15
  precision: fp16
params:
  - { name: aspectRatio, label: Proporção, type: enum, options: ["1:1"], default: "1:1", ui: aspect }
  - { name: resolution, label: Qualidade, type: enum, options: ["512"], default: "512", ui: segmented }
  - { name: steps, label: Passos, type: int, min: 2, max: 10, default: 4, group: advanced }
  - { name: seed, label: Seed, type: seed, group: advanced }
  - { name: quantization, label: Memória (quantização), type: enum, options: ["auto", "16", "8", "4", "2", "1"], default: auto, group: advanced }
  - { name: contextTokens, label: Contexto (tokens), type: int, min: 256, max: 8192, default: 2048, group: advanced }
modes:
  - { id: t2i, label: Texto para imagem, media: [] }
  - id: i2i
    label: Imagem para imagem
    media:
      - { role: start_image, kinds: [image], label: Imagem inicial, required: true, max: 1 }
routes:
  - provider: local
    modes:
      t2i: { task: txt2img }
      i2i: { task: img2img }
    eta: "4 + steps"
    timeoutSec: 120
`;
}

before(async () => {
  tempRoot = mkdtempSync(path.join(os.tmpdir(), 'estudio-hub-test-'));
  const catalogDir = path.join(tempRoot, 'catalog');
  const modelsDir = path.join(tempRoot, 'models');
  mkdirSync(path.join(catalogDir, 'models'), { recursive: true });
  mkdirSync(modelsDir, { recursive: true });
  // Mantém o catálogo real (mock + dreamshaper-8) junto dos modelos de teste.
  for (const name of ['dreamshaper-8.yaml', 'mock-image.yaml', 'mock-video.yaml']) {
    writeFileSync(path.join(catalogDir, 'models', name), readFileSync(path.resolve('catalog/models', name)));
  }
  writeFileSync(
    path.join(catalogDir, 'models', 'hub-test-image.yaml'),
    testModelYaml({
      id: 'hub-test-image',
      name: 'Hub Test Image',
      repo: 'demo/model-x',
      files: [
        { path: 'config.json', sizeBytes: CONFIG_BYTES.length, sha256: CONFIG_SHA },
        { path: 'weights.bin', sizeBytes: WEIGHTS_BYTES.length },
      ],
    }),
    'utf-8',
  );
  writeFileSync(
    path.join(catalogDir, 'models', 'hub-test-bad.yaml'),
    testModelYaml({
      id: 'hub-test-bad',
      name: 'Hub Test Bad Hash',
      repo: 'demo/model-x',
      files: [{ path: 'config.json', sizeBytes: CONFIG_BYTES.length, sha256: '0'.repeat(64) }],
    }),
    'utf-8',
  );

  // Hub falso (HTTP local): responde HEAD/GET de /<repo>/resolve/<rev>/<path>
  hubServer = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    hubRequests.push(`${req.method} ${url.pathname}`);
    const files: Record<string, Buffer> = { 'config.json': CONFIG_BYTES, 'weights.bin': WEIGHTS_BYTES };
    const match = /^\/demo\/model-x\/resolve\/main\/(.+)$/.exec(url.pathname);
    if (!match) {
      res.writeHead(404).end('not found');
      return;
    }
    const file = files[match[1] as string];
    if (!file) {
      res.writeHead(404).end('not found');
      return;
    }
    res.writeHead(200, { 'Content-Length': String(file.length), 'Content-Type': 'application/octet-stream' });
    if (req.method === 'HEAD') res.end();
    else res.end(file);
  });
  await new Promise<void>((resolve) => hubServer.listen(0, '127.0.0.1', () => resolve()));
  hubBaseUrl = `http://127.0.0.1:${(hubServer.address() as AddressInfo).port}`;

  setEnv('CATALOG_DIR', catalogDir);
  setEnv('MODELS_DIR', modelsDir);
  setEnv('MODEL_HUB_BASE_URL', hubBaseUrl);
  setEnv('MODEL_HUB_MIRROR_URL', '');
  reloadCatalog();

  srv = await startTestServer();
});

after(async () => {
  await srv.close();
  await new Promise<void>((resolve) => hubServer.close(() => resolve()));
  restoreEnv();
  reloadCatalog();
  rmSync(tempRoot, { recursive: true, force: true });
});

test('Hub: lista, instala (download real via HTTP), valida hash, impede duplicado, remove e controla disponibilidade no catálogo', async () => {
  const list = await api<any[]>(srv.baseUrl, '/api/v1/hub/models');
  assert.equal(list.status, 200);
  const entry = (list.body.data ?? []).find((item) => item.modelId === 'hub-test-image');
  assert.ok(entry);
  assert.equal(entry.installed, false);
  assert.equal(entry.repo, 'demo/model-x');
  assert.equal(entry.filesTotal, 2);
  assert.equal(entry.activeJob, null);
  assert.ok((list.body.data ?? []).some((item) => item.modelId === 'dreamshaper-8'));

  // No modo mock o modelo local aparece indisponível no catálogo (PROVIDER_MISMATCH).
  const modelsMock = await api<any[]>(srv.baseUrl, '/api/v1/catalog/models?kind=image');
  const localMock = (modelsMock.body.data ?? []).find((item) => item.id === 'hub-test-image');
  assert.equal(localMock?.available, false);
  assert.equal(localMock?.unavailableReason, 'PROVIDER_MISMATCH');

  // Instalar → job model_install
  hubRequests = [];
  const install = await postJson<any>(srv.baseUrl, '/api/v1/hub/models/hub-test-image/install', {});
  assert.equal(install.status, 202, JSON.stringify(install.body));
  const job = install.body.data.job;
  assert.equal(job.type, 'model_install');
  assert.equal(job.status, 'queued');
  assert.equal(job.lockKey, 'model:hub-test-image');

  // Duplicado enquanto ativo → 409
  const dup = await postJson(srv.baseUrl, '/api/v1/hub/models/hub-test-image/install', {});
  assert.equal(dup.status, 409);
  assert.equal(dup.body.code, 'CONFLICT');

  await drainQueue();
  const jobAfter = await api<any>(srv.baseUrl, `/api/v1/jobs/${job.jobId}`);
  assert.equal(jobAfter.body.data?.status, 'done', JSON.stringify(jobAfter.body.data?.error));
  assert.equal(jobAfter.body.data?.result.files, 2);
  assert.equal(jobAfter.body.data?.result.bytes, CONFIG_BYTES.length + WEIGHTS_BYTES.length);

  // Arquivos no destino com o conteúdo certo
  const modelsDir = env.MODELS_DIR;
  const installedConfig = path.join(modelsDir, 'hub-test-image', 'config.json');
  const installedWeights = path.join(modelsDir, 'hub-test-image', 'weights.bin');
  assert.ok(existsSync(installedConfig));
  assert.deepEqual(readFileSync(installedConfig), CONFIG_BYTES);
  assert.equal(readFileSync(installedWeights).length, WEIGHTS_BYTES.length);
  assert.ok(hubRequests.some((r) => r.includes('/demo/model-x/resolve/main/weights.bin')));
  assert.equal(hubRequests.some((r) => r.includes('/api/models')), false, 'Hub não deve depender da API de metadados do HF');

  // Hub mostra instalado
  const after = await api<any[]>(srv.baseUrl, '/api/v1/hub/models');
  const installedEntry = (after.body.data ?? []).find((item) => item.modelId === 'hub-test-image');
  assert.equal(installedEntry?.installed, true);
  assert.deepEqual(installedEntry?.missingFiles, []);
  assert.equal(installedEntry?.lastJob.status, 'done');

  // Instalar de novo → 409
  const again = await postJson(srv.baseUrl, '/api/v1/hub/models/hub-test-image/install', {});
  assert.equal(again.status, 409);

  // Modelo com sha256 errado → falha MODEL_FILE_HASH_MISMATCH e não deixa arquivo final
  const bad = await postJson<any>(srv.baseUrl, '/api/v1/hub/models/hub-test-bad/install', {});
  assert.equal(bad.status, 202, JSON.stringify(bad.body));
  await drainQueue();
  const badJob = await api<any>(srv.baseUrl, `/api/v1/jobs/${bad.body.data.job.jobId}`);
  assert.equal(badJob.body.data?.status, 'failed');
  assert.equal(badJob.body.data?.error.code, 'MODEL_FILE_HASH_MISMATCH');
  assert.equal(existsSync(path.join(modelsDir, 'hub-test-bad', 'config.json')), false);

  // Instalar modelo inexistente / sem install → erros
  const missing = await postJson(srv.baseUrl, '/api/v1/hub/models/nao-existe/install', {});
  assert.equal(missing.status, 404);
  const mockModel = await postJson(srv.baseUrl, '/api/v1/hub/models/mock-image/install', {});
  assert.equal(mockModel.status, 400);

  // Agora em ENGINE_MODE=local o modelo instalado fica disponível e o mock não.
  setEnv('ENGINE_MODE', 'local');
  const modelsLocal = await api<any[]>(srv.baseUrl, '/api/v1/catalog/models?kind=image');
  const localEntry = (modelsLocal.body.data ?? []).find((item) => item.id === 'hub-test-image');
  assert.equal(localEntry?.available, true);
  assert.equal(localEntry?.isMock, false);
  // Em modo local os modelos só-mock continuam como rascunho "Simulado" (fallback), com isMock=true.
  const mockEntry = (modelsLocal.body.data ?? []).find((item) => item.id === 'mock-image');
  assert.equal(mockEntry?.available, true);
  assert.equal(mockEntry?.isMock, true);
  const fallbackPlan = await postJson<any>(srv.baseUrl, '/api/v1/catalog/plan', {
    kind: 'image',
    modelId: 'mock-image',
    params: {},
    media: [],
  });
  assert.equal(fallbackPlan.status, 200, JSON.stringify(fallbackPlan.body));
  assert.equal(fallbackPlan.body.data.provider, 'mock');

  const plan = await postJson<any>(srv.baseUrl, '/api/v1/catalog/plan', {
    kind: 'image',
    modelId: 'hub-test-image',
    params: { aspectRatio: '1:1', resolution: '512', steps: 2 },
    media: [],
  });
  assert.equal(plan.status, 200, JSON.stringify(plan.body));
  assert.equal(plan.body.data.provider, 'local');
  assert.equal(plan.body.data.resolved.width, 512);
  assert.equal(plan.body.data.resolved.height, 512);
  assert.equal(plan.body.data.etaSec, 6);

  // Remover → libera bytes; modelo some do disco e fica indisponível (MISSING_WEIGHTS)
  const removed = await api<any>(srv.baseUrl, '/api/v1/hub/models/hub-test-image', { method: 'DELETE' });
  assert.equal(removed.status, 200);
  assert.equal(removed.body.data.removed, true);
  assert.ok(removed.body.data.freedBytes >= WEIGHTS_BYTES.length);
  assert.equal(existsSync(installedConfig), false);

  const model = getModelById('hub-test-image');
  assert.ok(model);
  assert.equal(isModelInstalled(model), false);
  const unavailable = await postJson(srv.baseUrl, '/api/v1/catalog/plan', {
    kind: 'image',
    modelId: 'hub-test-image',
    params: {},
    media: [],
  });
  assert.equal(unavailable.status, 409);
  assert.equal(unavailable.body.code, 'MODEL_UNAVAILABLE');
  assert.equal((unavailable.body.errors as any)?.reason, 'MISSING_WEIGHTS');
  assert.throws(() => planGeneration({ kind: 'image', modelId: 'hub-test-image', params: {}, media: [] }));
});

test('LocalProvider (runtime próprio): gera imagem via processo Python filho, reporta progresso e persiste asset real (meta.mock=false)', { skip: HAS_PYTHON ? false : 'python indisponível' }, async () => {
  // Instala de novo o modelo de teste
  const install = await postJson<any>(srv.baseUrl, '/api/v1/hub/models/hub-test-image/install', {});
  assert.equal(install.status, 202, JSON.stringify(install.body));
  await drainQueue();

  // Fake runtime: usa o Python do sistema (stdlib) para validar o protocolo do LocalProvider
  setEnv('ENGINE_MODE', 'local');
  setEnv('RUNTIME_PYTHON', 'python');
  setEnv('RUNTIME_SCRIPT', FAKE_RUNTIME);
  setEnv('RUNTIME_LIBS_DIR', path.join(tempRoot, 'no-libs'));
  setEnv('RUNTIME_DEVICE', 'cpu');

  const created = await postJson<any>(srv.baseUrl, '/api/v1/generations', {
    kind: 'image',
    modelId: 'hub-test-image',
    prompt: 'um objeto de teste',
    params: { aspectRatio: '1:1', resolution: '512', steps: 2, seed: 99, quantization: '4', contextTokens: 1024 },
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const generationId = created.body.data.generationId as string;
  assert.equal(created.body.data.isMock, false);
  assert.equal(created.body.data.provider, 'local');

  await drainQueue();
  const done = await api<any>(srv.baseUrl, `/api/v1/generations/${generationId}`);
  assert.equal(done.body.data?.status, 'done', JSON.stringify(done.body.data?.error));
  assert.equal(done.body.data?.isMock, false);
  assert.equal(done.body.data?.progress, 100);
  const output = done.body.data?.outputs[0];
  assert.ok(output);
  assert.equal(output.mime, 'image/png');
  assert.equal(output.meta.mock, false);
  assert.equal(output.meta.provider, 'local');
  assert.equal(output.meta.device, 'FakeRuntime');
  assert.equal(output.meta.seed, 99);
  assert.equal(output.meta.steps, 2);
  // Quantização escolhida chega ao runtime; o contexto em arquivo é criado e lido pelo runtime.
  assert.equal(output.meta.quantizationBits, '4');
  assert.equal(output.meta.contextTokens, 1024);
  assert.equal(output.meta.contextFileEntries, 1);
  const takeContextFile = path.resolve(env.STORAGE_DIR, 'context', 'takes', `${generationId}.jsonl`);
  assert.ok(existsSync(takeContextFile), 'contexto do take deve existir em storage/context/takes');
  const contextEntry = JSON.parse(readFileSync(takeContextFile, 'utf-8').trim().split(/\r?\n/)[0] ?? '{}');
  assert.equal(contextEntry.kind, 'take');
  assert.equal(contextEntry.generationId, generationId);
  assert.equal(contextEntry.params.quantization, '4');
  assert.deepEqual(contextEntry.resolved, { width: 512, height: 512 });
  const file = await fetch(`${srv.baseUrl}${output.url}`);
  assert.equal(file.status, 200);
  const bytes = new Uint8Array(await file.arrayBuffer());
  assert.deepEqual([...bytes.slice(0, 4)], [0x89, 0x50, 0x4e, 0x47]);

  // Falha do runtime → generation failed com código/mensagem do runtime
  const failing = await postJson<any>(srv.baseUrl, '/api/v1/generations', {
    kind: 'image',
    modelId: 'hub-test-image',
    prompt: 'FAIL de propósito',
    params: { aspectRatio: '1:1', resolution: '512', steps: 2 },
  });
  assert.equal(failing.status, 201);
  await drainQueue();
  const failedGen = await api<any>(srv.baseUrl, `/api/v1/generations/${failing.body.data.generationId}`);
  assert.equal(failedGen.body.data?.status, 'failed');
  assert.equal(failedGen.body.data?.error.code, 'ENGINE_UNAVAILABLE');
  assert.ok(String(failedGen.body.data?.error.message).includes('falha simulada do runtime'));

  // Memória insuficiente em todos os planos → VRAM_INSUFFICIENT (sem retry) e mensagem acionável
  const noMemory = await postJson<any>(srv.baseUrl, '/api/v1/generations', {
    kind: 'image',
    modelId: 'hub-test-image',
    prompt: 'NOMEM de propósito',
    params: { aspectRatio: '1:1', resolution: '512', steps: 2 },
  });
  assert.equal(noMemory.status, 201);
  await drainQueue();
  const noMemGen = await api<any>(srv.baseUrl, `/api/v1/generations/${noMemory.body.data.generationId}`);
  assert.equal(noMemGen.body.data?.status, 'failed');
  assert.equal(noMemGen.body.data?.error.code, 'VRAM_INSUFFICIENT');
  assert.ok(String(noMemGen.body.data?.error.message).includes('memória disponível'));

  // Cancelamento durante o runtime (processo filho é morto; nada é publicado)
  const slow = await postJson<any>(srv.baseUrl, '/api/v1/generations', {
    kind: 'image',
    modelId: 'hub-test-image',
    prompt: 'SLOW para cancelar',
    params: { aspectRatio: '1:1', resolution: '512', steps: 2 },
  });
  assert.equal(slow.status, 201);
  const slowId = slow.body.data.generationId as string;
  const workerPromise = runWorkerOnce();
  await sleep(350);
  const cancel = await postJson<any>(srv.baseUrl, `/api/v1/generations/${slowId}/cancel`, {});
  assert.equal(cancel.status, 200);
  await workerPromise;
  const cancelledGen = await api<any>(srv.baseUrl, `/api/v1/generations/${slowId}`);
  assert.equal(cancelledGen.body.data?.status, 'cancelled');
  assert.equal(cancelledGen.body.data?.outputs.length, 0);

  // Limpa os arquivos de contexto de take criados neste teste
  for (const id of [generationId, failing.body.data.generationId, noMemory.body.data.generationId, slowId]) {
    rmSync(path.resolve(env.STORAGE_DIR, 'context', 'takes', `${id}.jsonl`), { force: true });
  }

  // Restaura ENGINE_MODE para mock e remove o modelo de teste
  setEnv('ENGINE_MODE', 'mock');
  const removed = await api(srv.baseUrl, '/api/v1/hub/models/hub-test-image', { method: 'DELETE' });
  assert.equal(removed.status, 200);
});
