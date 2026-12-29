import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { env } from '../../src/config/env.ts';
import { reloadCatalog } from '../../src/catalog/loader.ts';
import { getFfmpegInfo } from '../../src/helpers/ffmpeg.ts';
import { drainQueue } from '../../src/modules/jobs/worker.ts';
import { api, postJson, startTestServer } from '../helpers.ts';
import type { TestServer } from '../helpers.ts';

/* eslint-disable @typescript-eslint/no-explicit-any */

const FAKE_PROJECT_RUNTIME = path.resolve('tests/fixtures/fake_project_runtime.py');
const FAKE_AUDIO_RUNTIME = path.resolve('tests/fixtures/fake_audio_runtime.py');
const HAS_PYTHON = (() => {
  const probe = spawnSync('python', ['--version'], { encoding: 'utf-8', timeout: 8000 });
  return !probe.error && probe.status === 0;
})();
const HAS_FFMPEG = getFfmpegInfo().available;

let srv: TestServer;
let tempRoot = '';
const previousEnv: Record<string, unknown> = {};

function setEnv(key: string, value: unknown): void {
  if (!(key in previousEnv)) previousEnv[key] = (env as unknown as Record<string, unknown>)[key];
  (env as unknown as Record<string, unknown>)[key] = value;
}

function restoreEnv(): void {
  for (const [key, value] of Object.entries(previousEnv)) {
    (env as unknown as Record<string, unknown>)[key] = value;
  }
}

const IMAGE_MODEL = `id: dreamshaper-8
name: DreamShaper 8 (teste)
kind: image
status: active
licenseTier: open_permissive
minVramGb: 0
tags: [real, image, teste]
recommended: true
specialties: ["Imagem"]
recommendation: "Modelo de imagem de teste."
speed: medium
description: Modelo de imagem para testes de projetos reais.
prompt:
  maxChars: 2000
  supportsNegative: true
defaultMode: t2i
install:
  source: huggingface
  repo: demo/image
  revision: main
  files:
    - { path: config.json, sizeBytes: 2 }
runtime:
  pipeline: sd15
  precision: fp16
params:
  - { name: aspectRatio, label: Proporção, type: enum, options: ["16:9", "9:16", "1:1", "4:3", "3:4"], default: "16:9" }
  - { name: resolution, label: Resolução, type: enum, options: ["512"], default: "512" }
  - { name: steps, label: Passos, type: int, min: 4, max: 30, default: 8 }
  - { name: guidance, label: CFG, type: float, min: 1, max: 12, default: 6.5 }
  - { name: seed, label: Seed, type: seed }
  - { name: quantization, label: Quantização, type: enum, options: ["auto", "16", "8", "4", "2", "1"], default: "auto" }
modes:
  - { id: t2i, label: Texto para imagem, media: [] }
routes:
  - provider: local
    modes:
      t2i: { task: txt2img }
    eta: "5 + 0.01 * textChars"
    timeoutSec: 120
`;

const VIDEO_MODEL = `id: animatediff-lightning
name: AnimateDiff Lightning (teste)
kind: video
status: active
licenseTier: open_restricted
minVramGb: 0
tags: [real, video, teste]
recommended: true
specialties: ["Vídeo"]
recommendation: "Modelo de vídeo de teste."
speed: slow
description: Modelo de vídeo para testes de projetos reais.
prompt:
  maxChars: 2000
  supportsNegative: true
defaultMode: t2v
install:
  source: huggingface
  repo: demo/video
  revision: main
  files:
    - { path: config.json, sizeBytes: 2 }
runtime:
  pipeline: animatediff
  precision: fp16
  nativeMaxSide: 512
params:
  - { name: aspectRatio, label: Proporção, type: enum, options: ["16:9", "9:16", "1:1", "4:3", "3:4"], default: "16:9" }
  - { name: resolution, label: Resolução, type: enum, options: ["480p"], default: "480p" }
  - { name: durationSec, label: Duração, type: int, min: 2, max: 10, step: 1, default: 4 }
  - { name: fps, label: FPS, type: int, min: 8, max: 8, default: 8 }
  - { name: steps, label: Passos, type: int, min: 2, max: 8, default: 4 }
  - { name: guidance, label: CFG, type: float, min: 1, max: 2, default: 1 }
  - { name: seed, label: Seed, type: seed }
  - { name: quantization, label: Quantização, type: enum, options: ["auto", "16", "8", "4", "2", "1"], default: "auto" }
modes:
  - { id: t2v, label: Texto para vídeo, media: [] }
routes:
  - provider: local
    modes:
      t2v: { task: txt2video }
    eta: "10 + Math.ceil(frames / 16) * (steps * 8 + 15)"
    timeoutSec: 120
`;

const AUDIO_MODEL = `id: piper-pt-br
name: Narrador PT-BR (teste)
kind: audio
status: active
licenseTier: open_permissive
minVramGb: 0
tags: [real, tts, audio, teste]
recommended: true
specialties: ["Narração"]
recommendation: "Modelo de áudio de teste."
speed: fast
description: Modelo de áudio para testes de projetos reais.
prompt:
  maxChars: 5000
  supportsNegative: false
defaultMode: t2a
install:
  source: huggingface
  repo: demo/audio
  revision: main
  files:
    - { path: voices/faber.onnx, sizeBytes: 4 }
runtime:
  pipeline: piper
  precision: fp16
params: []
modes:
  - { id: t2a, label: Texto para narração, media: [] }
routes:
  - provider: local
    modes:
      t2a: { task: tts }
    eta: "2 + 0.1 * textChars"
    timeoutSec: 60
`;

before(async () => {
  tempRoot = mkdtempSync(path.join(os.tmpdir(), 'estudio-projreal-test-'));
  const catalogDir = path.join(tempRoot, 'catalog');
  const modelsDir = path.join(tempRoot, 'models');
  mkdirSync(path.join(catalogDir, 'models'), { recursive: true });
  writeFileSync(path.join(catalogDir, 'models', 'dreamshaper-8.yaml'), IMAGE_MODEL, 'utf-8');
  writeFileSync(path.join(catalogDir, 'models', 'animatediff-lightning.yaml'), VIDEO_MODEL, 'utf-8');
  writeFileSync(path.join(catalogDir, 'models', 'piper-pt-br.yaml'), AUDIO_MODEL, 'utf-8');
  for (const id of ['dreamshaper-8', 'animatediff-lightning']) {
    mkdirSync(path.join(modelsDir, id), { recursive: true });
    writeFileSync(path.join(modelsDir, id, 'config.json'), '{}', 'utf-8');
  }
  mkdirSync(path.join(modelsDir, 'piper-pt-br', 'voices'), { recursive: true });
  writeFileSync(path.join(modelsDir, 'piper-pt-br', 'voices', 'faber.onnx'), 'fake', 'utf-8');

  setEnv('CATALOG_DIR', catalogDir);
  setEnv('MODELS_DIR', modelsDir);
  setEnv('RUNTIME_PYTHON', 'python');
  setEnv('RUNTIME_SCRIPT', FAKE_PROJECT_RUNTIME);
  setEnv('RUNTIME_AUDIO_SCRIPT', FAKE_AUDIO_RUNTIME);
  setEnv('RUNTIME_LIBS_DIR', path.join(tempRoot, 'no-libs'));
  setEnv('RUNTIME_POOL_ENABLED', false);
  setEnv('ENGINE_MODE', 'local');
  setEnv('LLM_MODE', 'mock');
  setEnv('QA_MODE', 'mock');
  reloadCatalog();
  srv = await startTestServer();
});

after(async () => {
  await srv.close();
  restoreEnv();
  reloadCatalog();
  rmSync(tempRoot, { recursive: true, force: true });
});

const opts = { skip: HAS_PYTHON && HAS_FFMPEG ? false : 'python/ffmpeg indisponível' };

test('Projetos com mídia real (ENGINE_MODE=local): keyframes e vídeo reais, QA objetivo, narração TTS mixada e final não-simulado', opts, async () => {
  const created = await postJson<any>(srv.baseUrl, '/api/v1/projects', {
    name: 'Projeto real',
    description: 'Fluxo real com modelos locais (fakes de runtime)',
    context: { briefing: 'Vídeo curto sobre café artesanal', visualStyle: 'luz dourada, cinematográfico', tone: 'inspirador' },
    format: { aspectRatio: '16:9', targetDurationSec: 12 },
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const projectId = created.body.data.projectId as string;

  const run = await postJson<any>(srv.baseUrl, `/api/v1/projects/${projectId}/run`, { autoApprove: true });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  const jobId = run.body.data.job.jobId as string;

  await drainQueue(50);
  const job = await api<any>(srv.baseUrl, `/api/v1/jobs/${jobId}`);
  assert.equal(job.body.data.status, 'done', JSON.stringify(job.body.data.error));
  const logs = (job.body.data.logs as any[]).map((entry) => String(entry.message));
  assert.ok(logs.some((message) => message.includes('Keyframes reais com')), logs.join('\n'));
  assert.ok(logs.some((message) => message.includes('Movimento real com')), logs.join('\n'));
  assert.ok(logs.some((message) => message.includes('Narração TTS adicionada ao vídeo final')), logs.join('\n'));

  const projectRes = await api<any>(srv.baseUrl, `/api/v1/projects/${projectId}`);
  assert.equal(projectRes.status, 200);
  const project = projectRes.body.data;
  assert.equal(project.status, 'completed', JSON.stringify({ gates: project.gates, scenes: project.scenes.map((s: any) => s.error) }));
  assert.ok(project.scenes.length >= 1);
  assert.equal(project.gates.storyboard.approvedBy, 'director');
  assert.equal(project.gates.keyframes.approvedBy, 'director');
  assert.equal(project.gates.final.approvedBy, 'director');

  for (const scene of project.scenes as any[]) {
    const keyframe = project.assets[scene.keyframeAssetId];
    assert.ok(keyframe, 'keyframe asset presente');
    assert.equal(keyframe.meta.mock, false);
    assert.equal(keyframe.meta.provider, 'local');
    assert.equal(keyframe.meta.modelId, 'dreamshaper-8');
    assert.equal(keyframe.mime, 'image/png');
    assert.equal(keyframe.meta.params.real, true);

    const motion = project.assets[scene.motionAssetId];
    assert.ok(motion, 'motion asset presente');
    assert.equal(motion.meta.mock, false);
    assert.equal(motion.meta.provider, 'local');
    assert.equal(motion.meta.modelId, 'animatediff-lightning');
    assert.equal(motion.mime, 'video/mp4');
    assert.equal(motion.meta.fps, 8);

    const clip = project.assets[scene.clipAssetId];
    assert.ok(clip, 'clip asset presente');
    assert.equal(clip.meta.mock, false);
    assert.equal(clip.meta.provider, 'local');
  }

  const finalAsset = project.assets[project.finalAssetId];
  assert.ok(finalAsset, 'vídeo final presente');
  assert.equal(finalAsset.kind, 'final');
  assert.equal(finalAsset.mime, 'video/mp4');
  assert.equal(finalAsset.meta.mock, false);
  assert.equal(finalAsset.meta.provider, 'ffmpeg');
  assert.equal(finalAsset.meta.params.real, true);
  assert.equal(finalAsset.meta.params.narration, true);
  assert.equal(finalAsset.meta.params.narrationModel, 'piper-pt-br');
  const finalFile = await fetch(`${srv.baseUrl}${finalAsset.url}`);
  assert.equal(finalFile.status, 200);
  const bytes = new Uint8Array(await finalFile.arrayBuffer());
  assert.ok(bytes.length > 1000);
  assert.equal(String.fromCharCode(...bytes.slice(4, 8)), 'ftyp');

  // --- rerun por cena com mídia real -------------------------------------------
  const scene = (project.scenes as any[])[0];
  const renderRes = await postJson<any>(srv.baseUrl, `/api/v1/projects/${projectId}/scenes/${scene.sceneId}/rerun`, { stage: 'render' });
  assert.equal(renderRes.status, 202, JSON.stringify(renderRes.body));
  await drainQueue(10);
  const renderJob = await api<any>(srv.baseUrl, `/api/v1/jobs/${renderRes.body.data.job.jobId}`);
  assert.equal(renderJob.body.data.status, 'done', JSON.stringify(renderJob.body.data.error));
  assert.ok((renderJob.body.data.logs as any[]).some((entry) => String(entry.message).includes('Movimento real com')), 'log de movimento real no rerun');
  const afterRender = (await api<any>(srv.baseUrl, `/api/v1/projects/${projectId}`)).body.data;
  const sceneAfterRender = (afterRender.scenes as any[]).find((item) => item.sceneId === scene.sceneId);
  assert.equal(sceneAfterRender.status, 'clip_ready');
  assert.notEqual(sceneAfterRender.clipAssetId, scene.clipAssetId);
  assert.notEqual(sceneAfterRender.motionAssetId, scene.motionAssetId);
  for (const assetId of [sceneAfterRender.motionAssetId, sceneAfterRender.redrawAssetId, sceneAfterRender.clipAssetId]) {
    const asset = afterRender.assets[assetId];
    assert.ok(asset, `asset ${assetId} presente`);
    assert.equal(asset.meta.mock, false);
    assert.equal(asset.meta.provider, 'local');
    assert.equal(asset.meta.modelId, 'animatediff-lightning');
  }

  const keyframeRes = await postJson<any>(srv.baseUrl, `/api/v1/projects/${projectId}/scenes/${scene.sceneId}/rerun`, { stage: 'keyframe' });
  assert.equal(keyframeRes.status, 202, JSON.stringify(keyframeRes.body));
  await drainQueue(10);
  const keyframeJob = await api<any>(srv.baseUrl, `/api/v1/jobs/${keyframeRes.body.data.job.jobId}`);
  assert.equal(keyframeJob.body.data.status, 'done', JSON.stringify(keyframeJob.body.data.error));
  assert.ok((keyframeJob.body.data.logs as any[]).some((entry) => String(entry.message).includes('Keyframe real com')), 'log de keyframe real no rerun');
  const afterKeyframe = (await api<any>(srv.baseUrl, `/api/v1/projects/${projectId}`)).body.data;
  const sceneAfterKeyframe = (afterKeyframe.scenes as any[]).find((item) => item.sceneId === scene.sceneId);
  assert.notEqual(sceneAfterKeyframe.keyframeAssetId, scene.keyframeAssetId);
  const newKeyframe = afterKeyframe.assets[sceneAfterKeyframe.keyframeAssetId];
  assert.equal(newKeyframe.meta.mock, false);
  assert.equal(newKeyframe.meta.provider, 'local');
  assert.equal(newKeyframe.meta.modelId, 'dreamshaper-8');
  assert.equal(newKeyframe.mime, 'image/png');
  assert.equal(newKeyframe.meta.params.real, true);
});
