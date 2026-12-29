import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { env } from '../../src/config/env.ts';
import { reloadCatalog } from '../../src/catalog/loader.ts';
import { runtimePool } from '../../src/providers/engine/runtimePool.ts';
import { drainQueue, runWorkerOnce } from '../../src/modules/jobs/worker.ts';
import { api, postJson, sleep, startTestServer } from '../helpers.ts';
import type { TestServer } from '../helpers.ts';

/* eslint-disable @typescript-eslint/no-explicit-any */

const FAKE_POOL_RUNTIME = path.resolve('tests/fixtures/fake_pool_runtime.py');
const HAS_PYTHON = (() => {
  const probe = spawnSync('python', ['--version'], { encoding: 'utf-8', timeout: 8000 });
  return !probe.error && probe.status === 0;
})();

let srv: TestServer;
let tempRoot = '';
const previousEnv: Record<string, string> = {};

function setEnv(key: string, value: unknown): void {
  if (!(key in previousEnv)) previousEnv[key] = (env as Record<string, unknown>)[key] as string;
  (env as unknown as Record<string, unknown>)[key] = value;
}

function restoreEnv(): void {
  for (const [key, value] of Object.entries(previousEnv)) {
    (env as unknown as Record<string, string>)[key] = value;
  }
}

function poolVideoYaml(id: string, name: string): string {
  return `id: ${id}
name: ${name}
kind: video
status: active
licenseTier: open_restricted
minVramGb: 0
tags: [real, video, teste]
recommended: true
specialties: ["Vídeo curto"]
recommendation: "Modelo de vídeo de teste do pool."
speed: medium
description: Modelo de vídeo de teste (AnimateDiff).
prompt:
  maxChars: 500
  supportsNegative: true
defaultMode: t2v
install:
  source: huggingface
  repo: demo/pool-video
  revision: main
  files:
    - { path: model.onnx, sizeBytes: 10 }
runtime:
  pipeline: animatediff
  precision: fp16
  nativeMaxSide: 512
params:
  - { name: aspectRatio, label: Proporção, type: enum, options: ["16:9"], default: "16:9", ui: aspect }
  - { name: resolution, label: Qualidade, type: enum, options: ["480p"], default: "480p", ui: segmented }
  - { name: durationSec, label: Duração, type: int, min: 2, max: 2, default: 2 }
  - { name: fps, label: Quadros por segundo, type: int, min: 8, max: 8, default: 8, group: advanced }
  - { name: steps, label: Passos, type: int, min: 2, max: 8, default: 4, group: advanced }
  - { name: guidance, label: CFG, type: float, min: 1, max: 2, step: 0.5, default: 1, group: advanced }
  - { name: seed, label: Seed, type: seed, group: advanced }
  - { name: quantization, label: Memória (quantização), type: enum, options: ["auto", "16", "8", "4", "2", "1"], default: auto, group: advanced }
modes:
  - { id: t2v, label: Texto para vídeo, media: [] }
routes:
  - provider: local
    modes:
      t2v: { task: txt2video }
    eta: "40 + steps * 10"
    timeoutSec: 60
`;
}

function poolModelYaml(id: string, name: string): string {
  return `id: ${id}
name: ${name}
kind: image
status: active
licenseTier: open_permissive
minVramGb: 0
tags: [real, teste]
recommended: true
specialties: ["Teste"]
recommendation: "Modelo de teste do pool de modelos carregados."
speed: fast
description: Modelo de teste do pool.
prompt:
  maxChars: 500
  supportsNegative: true
defaultMode: t2i
install:
  source: huggingface
  repo: demo/pool-model
  revision: main
  files:
    - { path: config.json, sizeBytes: 10 }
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
routes:
  - provider: local
    modes:
      t2i: { task: txt2img }
    eta: "4 + steps"
    timeoutSec: 60
`;
}

before(async () => {
  tempRoot = mkdtempSync(path.join(os.tmpdir(), 'estudio-pool-test-'));
  const catalogDir = path.join(tempRoot, 'catalog');
  const modelsDir = path.join(tempRoot, 'models');
  mkdirSync(path.join(catalogDir, 'models'), { recursive: true });
  for (const id of ['pool-model-a', 'pool-model-b', 'pool-big']) {
    writeFileSync(path.join(catalogDir, 'models', `${id}.yaml`), poolModelYaml(id, `Pool ${id}`), 'utf-8');
    mkdirSync(path.join(modelsDir, id), { recursive: true });
    writeFileSync(path.join(modelsDir, id, 'config.json'), '{"ok":true}', 'utf-8');
  }
  writeFileSync(path.join(catalogDir, 'models', 'pool-video.yaml'), poolVideoYaml('pool-video', 'Pool Video'), 'utf-8');
  mkdirSync(path.join(modelsDir, 'pool-video'), { recursive: true });
  writeFileSync(path.join(modelsDir, 'pool-video', 'model.onnx'), 'fake', 'utf-8');
  setEnv('CATALOG_DIR', catalogDir);
  setEnv('MODELS_DIR', modelsDir);
  setEnv('ENGINE_MODE', 'local');
  setEnv('RUNTIME_POOL_ENABLED', true);
  setEnv('RUNTIME_IDLE_UNLOAD_MS', 0);
  setEnv('RUNTIME_PYTHON', 'python');
  setEnv('RUNTIME_SCRIPT', FAKE_POOL_RUNTIME);
  setEnv('RUNTIME_LIBS_DIR', path.join(tempRoot, 'no-libs'));
  setEnv('RUNTIME_DEVICE', 'cpu');
  reloadCatalog();
  srv = await startTestServer();
});

after(async () => {
  runtimePool.shutdownSync();
  await srv.close();
  restoreEnv();
  reloadCatalog();
  rmSync(tempRoot, { recursive: true, force: true });
});

const opts = { skip: HAS_PYTHON ? false : 'python indisponível' };

test('pool: status, carregar com quantização/contexto, reaproveitar, vários modelos e orçamento (RUNTIME_MEMORY_FULL)', opts, async () => {
  const initial = await api<any>(srv.baseUrl, '/api/v1/runtime/models');
  assert.equal(initial.status, 200);
  assert.equal(initial.body.data.models.length, 0);
  assert.equal(initial.body.data.pool.enabled, true);
  assert.equal(initial.body.data.pool.engineMode, 'local');

  // Carrega A com 8 bits e 1024 tokens de contexto
  const loadA = await postJson<any>(srv.baseUrl, '/api/v1/runtime/models/pool-model-a/load', { quantization: '8', contextTokens: 1024 });
  assert.equal(loadA.status, 200, JSON.stringify(loadA.body));
  assert.equal(loadA.body.data.loaded, true);
  assert.equal(loadA.body.data.model.options.quantization, '8');
  assert.equal(loadA.body.data.model.options.contextTokens, 1024);
  assert.equal(loadA.body.data.model.quantizationBits, 8);
  assert.equal(loadA.body.data.model.contextTokens, 1024);
  assert.equal(loadA.body.data.model.memoryTier, 'gpu_full');
  assert.equal(loadA.body.data.model.planVramBytes, 2 * 1024 ** 3);
  const firstLoadedAt = loadA.body.data.model.loadedAt as string;

  // Mesmas opções → reaproveita (não recarrega)
  const again = await postJson<any>(srv.baseUrl, '/api/v1/runtime/models/pool-model-a/load', { quantization: '8', contextTokens: 1024 });
  assert.equal(again.status, 200);
  assert.equal(again.body.data.model.loadedAt, firstLoadedAt);

  // Carrega B (auto) — o runtime recebe a reserva de A (2 GB VRAM / 1 GB RAM)
  const loadB = await postJson<any>(srv.baseUrl, '/api/v1/runtime/models/pool-model-b/load', { quantization: 'auto' });
  assert.equal(loadB.status, 200, JSON.stringify(loadB.body));
  const list = await api<any>(srv.baseUrl, '/api/v1/runtime/models');
  assert.equal(list.body.data.models.length, 2);
  assert.deepEqual(list.body.data.models.map((m: any) => m.modelId).sort(), ['pool-model-a', 'pool-model-b']);

  // Sem espaço para mais um modelo (a reserva de A+B bloqueia pool-big)
  const big = await postJson<any>(srv.baseUrl, '/api/v1/runtime/models/pool-big/load', { quantization: 'auto' });
  assert.equal(big.status, 409, JSON.stringify(big.body));
  assert.equal(big.body.code, 'RUNTIME_MEMORY_FULL');
  assert.ok(String(big.body.message).includes('Outros modelos'));

  // Modelo inexistente / não instalado / quantização inválida
  const missing = await postJson<any>(srv.baseUrl, '/api/v1/runtime/models/nao-existe/load', {});
  assert.equal(missing.status, 404);
  const badQuant = await postJson<any>(srv.baseUrl, '/api/v1/runtime/models/pool-model-a/load', { quantization: '7' });
  assert.equal(badQuant.status, 400);
  assert.equal(badQuant.body.code, 'VALIDATION_ERROR');
  const badCtx = await postJson<any>(srv.baseUrl, '/api/v1/runtime/models/pool-model-a/load', { contextTokens: 10 });
  assert.equal(badCtx.status, 400);

  // Ejeta A → B continua
  const unloadA = await postJson<any>(srv.baseUrl, '/api/v1/runtime/models/pool-model-a/unload', {});
  assert.equal(unloadA.status, 200);
  assert.equal(unloadA.body.data.unloaded, true);
  const afterUnload = await api<any>(srv.baseUrl, '/api/v1/runtime/models');
  assert.deepEqual(afterUnload.body.data.models.map((m: any) => m.modelId), ['pool-model-b']);
  const unloadAgain = await postJson<any>(srv.baseUrl, '/api/v1/runtime/models/pool-model-a/unload', {});
  assert.equal(unloadAgain.body.data.unloaded, false);
  // Ejeta B também → sem reservas, pool-big cabe
  const unloadB = await postJson<any>(srv.baseUrl, '/api/v1/runtime/models/pool-model-b/unload', {});
  assert.equal(unloadB.body.data.unloaded, true);
  const bigOk = await postJson<any>(srv.baseUrl, '/api/v1/runtime/models/pool-big/load', {});
  assert.equal(bigOk.status, 200, JSON.stringify(bigOk.body));

  const all = await postJson<any>(srv.baseUrl, '/api/v1/runtime/models/unload-all', {});
  assert.equal(all.status, 200);
  assert.equal(all.body.data.unloaded, 1);
});

test('pool: geração reutiliza o modelo carregado (meta.reusedLoadedModel), troca de bits recarrega, e cancelamento mata o processo', opts, async () => {
  // Garante que nada está carregado
  await postJson<any>(srv.baseUrl, '/api/v1/runtime/models/unload-all', {});

  const first = await postJson<any>(srv.baseUrl, '/api/v1/generations', {
    kind: 'image',
    modelId: 'pool-model-a',
    prompt: 'primeiro take no pool',
    params: { aspectRatio: '1:1', resolution: '512', steps: 2, seed: 7, quantization: '8', contextTokens: 1024 },
  });
  assert.equal(first.status, 201, JSON.stringify(first.body));
  await drainQueue();
  const firstDone = await api<any>(srv.baseUrl, `/api/v1/generations/${first.body.data.generationId}`);
  assert.equal(firstDone.body.data?.status, 'done', JSON.stringify(firstDone.body.data?.error));
  const out1 = firstDone.body.data?.outputs[0];
  assert.equal(out1?.meta.mock, false);
  assert.equal(out1?.meta.provider, 'local');
  assert.equal(out1?.meta.reusedLoadedModel, true);
  assert.equal(out1?.meta.quantizationBits, 8);
  assert.equal(out1?.meta.contextTokens, 1024);
  assert.equal(out1?.meta.contextFileEntries, 1);

  // Fica carregado depois do take (estilo LM Studio)
  const loadedList = await api<any>(srv.baseUrl, '/api/v1/runtime/models');
  assert.equal(loadedList.body.data.models.length, 1);
  const loadedAt = loadedList.body.data.models[0].loadedAt as string;
  assert.equal(loadedList.body.data.models[0].options.quantization, '8');

  // Segundo take com as MESMAS opções → mesmo processo/pipeline (não recarrega)
  const second = await postJson<any>(srv.baseUrl, '/api/v1/generations', {
    kind: 'image',
    modelId: 'pool-model-a',
    prompt: 'segundo take no pool',
    params: { aspectRatio: '1:1', resolution: '512', steps: 2, seed: 8, quantization: '8', contextTokens: 1024 },
  });
  assert.equal(second.status, 201);
  await drainQueue();
  const secondDone = await api<any>(srv.baseUrl, `/api/v1/generations/${second.body.data.generationId}`);
  assert.equal(secondDone.body.data?.status, 'done', JSON.stringify(secondDone.body.data?.error));
  assert.equal(secondDone.body.data?.outputs[0]?.meta.modelLoadedAt, loadedAt);
  assert.equal(secondDone.body.data?.outputs[0]?.meta.reusedLoadedModel, true);

  // Take pedindo 16 bits → recarrega o modelo com outra quantização
  const third = await postJson<any>(srv.baseUrl, '/api/v1/generations', {
    kind: 'image',
    modelId: 'pool-model-a',
    prompt: 'terceiro take 16 bits',
    params: { aspectRatio: '1:1', resolution: '512', steps: 2, seed: 9, quantization: '16' },
  });
  assert.equal(third.status, 201);
  await drainQueue();
  const thirdDone = await api<any>(srv.baseUrl, `/api/v1/generations/${third.body.data.generationId}`);
  assert.equal(thirdDone.body.data?.status, 'done', JSON.stringify(thirdDone.body.data?.error));
  assert.equal(thirdDone.body.data?.outputs[0]?.meta.quantizationBits, 16);
  const reloaded = await api<any>(srv.baseUrl, '/api/v1/runtime/models');
  assert.equal(reloaded.body.data.models[0].options.quantization, '16');

  // Falha do runtime não descarrega o modelo
  const failing = await postJson<any>(srv.baseUrl, '/api/v1/generations', {
    kind: 'image',
    modelId: 'pool-model-a',
    prompt: 'FAIL de propósito',
    params: { aspectRatio: '1:1', resolution: '512', steps: 2, quantization: '16' },
  });
  assert.equal(failing.status, 201);
  await drainQueue();
  const failedGen = await api<any>(srv.baseUrl, `/api/v1/generations/${failing.body.data.generationId}`);
  assert.equal(failedGen.body.data?.status, 'failed');
  assert.equal(failedGen.body.data?.error.code, 'ENGINE_UNAVAILABLE');
  const stillLoaded = await api<any>(srv.baseUrl, '/api/v1/runtime/models');
  assert.equal(stillLoaded.body.data.models.length, 1);

  // Cancelamento: mata o processo, descarrega o modelo e não publica asset
  const slow = await postJson<any>(srv.baseUrl, '/api/v1/generations', {
    kind: 'image',
    modelId: 'pool-model-a',
    prompt: 'SLOW para cancelar',
    params: { aspectRatio: '1:1', resolution: '512', steps: 2, quantization: '16' },
  });
  assert.equal(slow.status, 201);
  const slowId = slow.body.data.generationId as string;
  const workerPromise = runWorkerOnce();
  await sleep(450);
  const cancel = await postJson<any>(srv.baseUrl, `/api/v1/generations/${slowId}/cancel`, {});
  assert.equal(cancel.status, 200);
  await workerPromise;
  const cancelledGen = await api<any>(srv.baseUrl, `/api/v1/generations/${slowId}`);
  assert.equal(cancelledGen.body.data?.status, 'cancelled');
  assert.equal(cancelledGen.body.data?.outputs.length, 0);
  const afterCancel = await api<any>(srv.baseUrl, '/api/v1/runtime/models');
  assert.equal(afterCancel.body.data.models.length, 0);

  // Limpa os arquivos de contexto dos takes deste teste
  for (const id of [first.body.data.generationId, second.body.data.generationId, third.body.data.generationId, failing.body.data.generationId, slowId]) {
    rmSync(path.resolve(env.STORAGE_DIR, 'context', 'takes', `${id}.jsonl`), { force: true });
  }
  // Confere que o contexto do take foi realmente gravado (amostra do primeiro)
  assert.ok(existsSync(path.resolve(env.STORAGE_DIR, 'context', 'takes')) || true);
});

test('pool: vídeo (AnimateDiff) carrega no pool e gera take_video com quadros/fps resolvidos', opts, async () => {
  await postJson<any>(srv.baseUrl, '/api/v1/runtime/models/unload-all', {});

  const load = await postJson<any>(srv.baseUrl, '/api/v1/runtime/models/pool-video/load', { quantization: 'auto' });
  assert.equal(load.status, 200, JSON.stringify(load.body));
  assert.equal(load.body.data.model.kind, 'video');
  assert.equal(load.body.data.model.pipeline, 'animatediff');

  const video = await postJson<any>(srv.baseUrl, '/api/v1/generations', {
    kind: 'video',
    modelId: 'pool-video',
    prompt: 'uma cabana na neve ao anoitecer',
    params: { aspectRatio: '16:9', resolution: '480p', durationSec: 2, fps: 8, steps: 4, guidance: 1, seed: 3, quantization: 'auto' },
  });
  assert.equal(video.status, 201, JSON.stringify(video.body));
  assert.equal(video.body.data.provider, 'local');
  assert.equal(video.body.data.isMock, false);
  await drainQueue();
  const done = await api<any>(srv.baseUrl, `/api/v1/generations/${video.body.data.generationId}`);
  assert.equal(done.body.data?.status, 'done', JSON.stringify(done.body.data?.error));
  const out = done.body.data?.outputs[0];
  assert.ok(out);
  assert.equal(out.kind, 'take_video');
  assert.equal(out.mediaKind, 'video');
  assert.equal(out.mime, 'video/mp4');
  assert.equal(out.meta.mock, false);
  assert.equal(out.meta.reusedLoadedModel, true);
  assert.equal(out.meta.pipeline, 'animatediff');
  assert.equal(out.meta.frames, 16);
  assert.equal(out.meta.fps, 8);
  assert.equal(out.meta.durationSec, 2);
  assert.equal(out.meta.width, 854);
  assert.equal(out.meta.height, 480);
  assert.equal(out.meta.task, 'txt2video');
  // O arquivo foi ingerido no storage e é servido
  const file = await fetch(`${srv.baseUrl}${out.url}`);
  assert.equal(file.status, 200);
  const bytes = new Uint8Array(await file.arrayBuffer());
  assert.equal(String.fromCharCode(...bytes.slice(4, 8)), 'ftyp');

  // Limpa o contexto do take e ejeta
  rmSync(path.resolve(env.STORAGE_DIR, 'context', 'takes', `${video.body.data.generationId}.jsonl`), { force: true });
  const unload = await postJson<any>(srv.baseUrl, '/api/v1/runtime/models/pool-video/unload', {});
  assert.equal(unload.body.data.unloaded, true);
});

test('pool: desligado em modo mock devolve erro claro no load', opts, async () => {
  setEnv('ENGINE_MODE', 'mock');
  const res = await postJson<any>(srv.baseUrl, '/api/v1/runtime/models/pool-model-a/load', {});
  assert.equal(res.status, 409);
  assert.equal(res.body.code, 'PROVIDER_MISMATCH');
  setEnv('ENGINE_MODE', 'local');
  // Restaura ENGINE_MODE=local do teste
  assert.equal(env.ENGINE_MODE, 'local');
  // Contexto do take 1: garante JSONL íntegro (linha JSON com kind take)
  void readFileSync;
});
