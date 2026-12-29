import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { env } from '../../src/config/env.ts';
import { reloadCatalog } from '../../src/catalog/loader.ts';
import { api, postJson, startTestServer } from '../helpers.ts';
import type { TestServer } from '../helpers.ts';

/* eslint-disable @typescript-eslint/no-explicit-any */

const FAKE_STT_RUNTIME = path.resolve('tests/fixtures/fake_stt_runtime.py');
const HAS_PYTHON = (() => {
  const probe = spawnSync('python', ['--version'], { encoding: 'utf-8', timeout: 8000 });
  return !probe.error && probe.status === 0;
})();

const STT_YAML = `id: local-stt-test
name: Whisper de teste (STT)
kind: speech
status: active
licenseTier: open_permissive
minVramGb: 0
tags: [real, stt, fala, teste]
recommended: true
specialties: ["Transcrição", "Legendas SRT"]
recommendation: "Modelo de transcrição de teste."
speed: fast
description: Modelo de transcrição para testes (runtime fake).
prompt:
  maxChars: 1000
  supportsNegative: false
defaultMode: transcribe
install:
  source: huggingface
  repo: demo/stt
  revision: main
  files:
    - { path: config.json, sizeBytes: 2 }
runtime:
  pipeline: stt
  precision: fp32
params: []
modes:
  - { id: transcribe, label: Transcrição (legendas SRT), media: [] }
routes:
  - provider: local
    modes:
      transcribe: { task: stt }
    eta: "8"
    timeoutSec: 60
`;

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

async function uploadBuffer(baseUrl: string, buffer: Buffer, filename: string, mime: string): Promise<any> {
  const form = new FormData();
  form.append('file', new Blob([buffer], { type: mime }), filename);
  const response = await fetch(`${baseUrl}/api/v1/assets`, { method: 'POST', body: form });
  const body = (await response.json()) as any;
  assert.equal(response.status, 201, JSON.stringify(body));
  return body.data;
}

async function createEditor(baseUrl: string, name: string): Promise<any> {
  const created = await postJson<any>(baseUrl, '/api/v1/editor', { name, aspectRatio: '16:9', resolution: '480p', fps: 24 });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  return created.body.data;
}

before(async () => {
  tempRoot = mkdtempSync(path.join(os.tmpdir(), 'estudio-stt-test-'));
  const catalogDir = path.join(tempRoot, 'catalog');
  const modelsDir = path.join(tempRoot, 'models');
  mkdirSync(path.join(catalogDir, 'models'), { recursive: true });
  writeFileSync(path.join(catalogDir, 'models', 'local-stt-test.yaml'), STT_YAML, 'utf-8');
  mkdirSync(path.join(modelsDir, 'local-stt-test'), { recursive: true });
  writeFileSync(path.join(modelsDir, 'local-stt-test', 'config.json'), '{}', 'utf-8');
  setEnv('CATALOG_DIR', catalogDir);
  setEnv('MODELS_DIR', modelsDir);
  setEnv('RUNTIME_STT_SCRIPT', FAKE_STT_RUNTIME);
  setEnv('RUNTIME_PYTHON', 'python');
  setEnv('RUNTIME_LIBS_DIR', path.join(tempRoot, 'no-libs'));
  setEnv('STT_MODEL', 'local-stt-test');
  reloadCatalog();
  srv = await startTestServer();
});

after(async () => {
  await srv.close();
  restoreEnv();
  reloadCatalog();
  rmSync(tempRoot, { recursive: true, force: true });
});

const opts = { skip: HAS_PYTHON ? false : 'python indisponível' };

test('Editor: gerar legendas SRT a partir de um clipe de áudio (Whisper local fake), salvar e validar', opts, async () => {
  const project = await createEditor(srv.baseUrl, 'Legendas por voz');
  const wavBytes = Buffer.concat([Buffer.from('RIFF', 'ascii'), Buffer.from([0x24, 0, 0, 0]), Buffer.from('WAVE', 'ascii'), Buffer.alloc(36)]);

  // Sem clipe de áudio → 400 com orientação
  const noAudio = await postJson<any>(srv.baseUrl, `/api/v1/editor/${project.editorProjectId}/subtitles/transcribe`, {});
  assert.equal(noAudio.status, 400);
  assert.equal(noAudio.body.code, 'VALIDATION_ERROR');
  assert.ok(String(noAudio.body.message).includes('clipe de áudio'));

  const audio = await uploadBuffer(srv.baseUrl, wavBytes, 'narracao.wav', 'audio/wav');
  const image = await uploadBuffer(srv.baseUrl, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64'), 'foto.png', 'image/png');
  const patch = await api<any>(srv.baseUrl, `/api/v1/editor/${project.editorProjectId}`, {
    method: 'PATCH',
    body: JSON.stringify({
      clips: [
        { track: 'audio', kind: 'audio', assetId: audio.assetId, startSec: 0, durationSec: 2, volume: 1 },
        { track: 'video', kind: 'image', assetId: image.assetId, startSec: 0, durationSec: 2 },
      ],
    }),
  });
  assert.equal(patch.status, 200, JSON.stringify(patch.body));
  const audioClip = (patch.body.data.clips as any[]).find((clip) => clip.kind === 'audio');
  const imageClip = (patch.body.data.clips as any[]).find((clip) => clip.kind === 'image');

  // Transcreve o primeiro clipe de áudio e salva em subtitles
  const res = await postJson<any>(srv.baseUrl, `/api/v1/editor/${project.editorProjectId}/subtitles/transcribe`, {});
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const data = res.body.data;
  assert.equal(data.saved, true);
  assert.equal(data.cues, 2);
  assert.equal(data.model, 'local-stt-test');
  assert.equal(data.language, 'pt');
  assert.equal(data.clipId, audioClip.clipId);
  assert.equal(data.text, 'Olá mundo. Segunda frase de teste.');
  assert.ok(data.srt.includes('1\n00:00:00,000 --> 00:00:01,500\nOlá mundo.'));
  assert.ok(data.srt.includes('2\n00:00:01,500 --> 00:00:03,000\nSegunda frase de teste.'));
  assert.equal(data.elapsedSec, 0.1);
  const saved = await api<any>(srv.baseUrl, `/api/v1/editor/${project.editorProjectId}`);
  assert.equal(saved.body.data.subtitles, data.srt);

  // save:false não sobrescreve as legendas salvas
  const noSave = await postJson<any>(srv.baseUrl, `/api/v1/editor/${project.editorProjectId}/subtitles/transcribe`, { save: false, clipId: audioClip.clipId, language: 'en' });
  assert.equal(noSave.status, 200, JSON.stringify(noSave.body));
  assert.equal(noSave.body.data.saved, false);
  assert.equal(noSave.body.data.language, 'en');
  const stillSaved = await api<any>(srv.baseUrl, `/api/v1/editor/${project.editorProjectId}`);
  assert.equal(stillSaved.body.data.subtitles, data.srt);

  // Clipe que não é áudio → 400; clipe inexistente → 404
  const wrongClip = await postJson<any>(srv.baseUrl, `/api/v1/editor/${project.editorProjectId}/subtitles/transcribe`, { clipId: imageClip.clipId });
  assert.equal(wrongClip.status, 400);
  const missingClip = await postJson<any>(srv.baseUrl, `/api/v1/editor/${project.editorProjectId}/subtitles/transcribe`, { clipId: 'nao-existe' });
  assert.equal(missingClip.status, 404);

  // Modelo de transcrição ausente → 409 STT_UNAVAILABLE com orientação
  setEnv('STT_MODEL', 'modelo-que-nao-existe');
  const missingModel = await postJson<any>(srv.baseUrl, `/api/v1/editor/${project.editorProjectId}/subtitles/transcribe`, {});
  assert.equal(missingModel.status, 409, JSON.stringify(missingModel.body));
  assert.equal(missingModel.body.code, 'STT_UNAVAILABLE');
  assert.ok(String(missingModel.body.message).includes('Explorador'));
  setEnv('STT_MODEL', 'local-stt-test');

  // Modelo de fala não entra no pool de carregados
  const prevPool = env.RUNTIME_POOL_ENABLED;
  const prevMode = env.ENGINE_MODE;
  setEnv('RUNTIME_POOL_ENABLED', true);
  setEnv('ENGINE_MODE', 'local');
  try {
    const load = await postJson<any>(srv.baseUrl, '/api/v1/runtime/models/local-stt-test/load', {});
    assert.equal(load.status, 400, JSON.stringify(load.body));
    assert.equal(load.body.code, 'VALIDATION_ERROR');
    assert.ok(String(load.body.message).includes('transcrição'));
  } finally {
    setEnv('RUNTIME_POOL_ENABLED', prevPool);
    setEnv('ENGINE_MODE', prevMode);
  }
});
