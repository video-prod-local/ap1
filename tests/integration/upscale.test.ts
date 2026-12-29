import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { env } from '../../src/config/env.ts';
import { getFfmpegInfo } from '../../src/helpers/ffmpeg.ts';
import { drainQueue } from '../../src/modules/jobs/worker.ts';
import { api, postJson, startTestServer, TINY_PNG } from '../helpers.ts';
import type { TestServer } from '../helpers.ts';

/* eslint-disable @typescript-eslint/no-explicit-any */

let srv: TestServer;
let tempRoot = '';
const HAS_FFMPEG = getFfmpegInfo().available;

async function uploadBuffer(baseUrl: string, buffer: Buffer, filename: string, mime: string): Promise<any> {
  const form = new FormData();
  form.append('file', new Blob([buffer], { type: mime }), filename);
  const response = await fetch(`${baseUrl}/api/v1/assets`, { method: 'POST', body: form });
  const body = (await response.json()) as any;
  assert.equal(response.status, 201, JSON.stringify(body));
  return body.data;
}

function runFfmpeg(args: string[]): void {
  const result = spawnSync(env.FFMPEG_PATH, args, { encoding: 'utf-8', timeout: 30_000 });
  assert.equal(result.status, 0, `ffmpeg falhou: ${result.stderr}`);
}

before(async () => {
  tempRoot = mkdtempSync(path.join(os.tmpdir(), 'estudio-upscale-test-'));
  srv = await startTestServer();
});

after(async () => {
  await srv.close();
  rmSync(tempRoot, { recursive: true, force: true });
});

test('upscale: validações (áudio não amplia, SVG simulado não amplia, fator inválido, asset inexistente)', async () => {
  const wav = await uploadBuffer(
    srv.baseUrl,
    Buffer.concat([Buffer.from('RIFF', 'ascii'), Buffer.from([0x24, 0, 0, 0]), Buffer.from('WAVE', 'ascii'), Buffer.alloc(36)]),
    'voz.wav',
    'audio/wav',
  );
  const audio = await postJson<any>(srv.baseUrl, `/api/v1/assets/${wav.assetId}/upscale`, { factor: 2 });
  assert.equal(audio.status, 400);
  assert.equal(audio.body.code, 'UNSUPPORTED_MEDIA');

  const invalidFactor = await postJson<any>(srv.baseUrl, `/api/v1/assets/${wav.assetId}/upscale`, { factor: 3 });
  assert.equal(invalidFactor.status, 400);
  assert.equal(invalidFactor.body.code, 'VALIDATION_ERROR');

  const missing = await postJson<any>(srv.baseUrl, '/api/v1/assets/nao-existe/upscale', { factor: 2 });
  assert.equal(missing.status, 404);
  assert.equal(missing.body.code, 'NOT_FOUND');

  // Motor de upscale: validações de engine (sem Real-ESRGAN configurado nos testes)
  const img = await uploadBuffer(srv.baseUrl, TINY_PNG, 'foto-engine.png', 'image/png');
  const invalidEngine = await postJson<any>(srv.baseUrl, `/api/v1/assets/${img.assetId}/upscale`, { factor: 2, engine: 'neural' });
  assert.equal(invalidEngine.status, 400);
  const realeWithoutExe = await postJson<any>(srv.baseUrl, `/api/v1/assets/${img.assetId}/upscale`, { factor: 2, engine: 'realesrgan' });
  assert.equal(realeWithoutExe.status, 400);
  assert.equal(realeWithoutExe.body.code, 'VALIDATION_ERROR');
  assert.ok(String(realeWithoutExe.body.message).includes('REALESRGAN_EXE'));
});

test('upscale: getRealesrganInfo valida exe e modelos (.param/.bin) e engine realesrgan em vídeo é recusado', async () => {
  const { mkdirSync, writeFileSync } = await import('node:fs');
  const { getRealesrganInfo } = await import('../../src/modules/assets/realesrgan.ts');
  const prevExe = env.REALESRGAN_EXE;
  const prevModels = env.REALESRGAN_MODELS_DIR;
  const prevModel = env.REALESRGAN_MODEL;
  const dir = await import('node:fs').then((fs) => fs.mkdtempSync(path.join(os.tmpdir(), 'estudio-reale-')));
  try {
    (env as any).REALESRGAN_EXE = '';
    assert.equal(getRealesrganInfo().available, false);
    const exePath = path.join(dir, 'realesrgan-ncnn-vulkan.exe');
    writeFileSync(exePath, 'fake', 'utf-8');
    (env as any).REALESRGAN_EXE = exePath;
    (env as any).REALESRGAN_MODELS_DIR = '';
    (env as any).REALESRGAN_MODEL = 'realesrgan-x4plus';
    const missingModel = getRealesrganInfo();
    assert.equal(missingModel.available, false);
    assert.ok(String(missingModel.reason).includes('realesrgan-x4plus'));
    mkdirSync(path.join(dir, 'models'), { recursive: true });
    writeFileSync(path.join(dir, 'models', 'realesrgan-x4plus.param'), 'param', 'utf-8');
    writeFileSync(path.join(dir, 'models', 'realesrgan-x4plus.bin'), 'bin', 'utf-8');
    const ok = getRealesrganInfo();
    assert.equal(ok.available, true);
    assert.equal(ok.model, 'realesrgan-x4plus');
    assert.equal(ok.modelsDir, path.join(dir, 'models'));
  } finally {
    (env as any).REALESRGAN_EXE = prevExe;
    (env as any).REALESRGAN_MODELS_DIR = prevModels;
    (env as any).REALESRGAN_MODEL = prevModel;
    rmSync(dir, { recursive: true, force: true });
  }

  // engine realesrgan para vídeo → 400
  const video = await uploadBuffer(
    srv.baseUrl,
    Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypmp42', 'ascii'), Buffer.alloc(24)]),
    'clipe-engine.mp4',
    'video/mp4',
  );
  const videoEngine = await postJson<any>(srv.baseUrl, `/api/v1/assets/${video.assetId}/upscale`, { factor: 2, engine: 'realesrgan' });
  assert.equal(videoEngine.status, 400);
  assert.equal(videoEngine.body.code, 'VALIDATION_ERROR');
  assert.ok(String(videoEngine.body.message).includes('imagens'));
});

const ffmpegSkip = HAS_FFMPEG ? false : 'ffmpeg indisponível para ampliar';

test('upscale: imagem 2× e vídeo 2× via job asset_upscale geram assets upscaled na biblioteca', { skip: ffmpegSkip }, async () => {
  const imagePath = path.join(tempRoot, 'foto.png');
  const videoPath = path.join(tempRoot, 'clipe.mp4');
  runFfmpeg(['-y', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=orange:s=160x90:r=24:d=1', '-frames:v', '1', imagePath]);
  runFfmpeg([
    '-y',
    '-hide_banner',
    '-loglevel',
    'error',
    '-f',
    'lavfi',
    '-i',
    'color=c=red:s=160x90:r=24:d=2',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440:duration=2',
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    '-pix_fmt',
    'yuv420p',
    '-c:a',
    'aac',
    '-shortest',
    videoPath,
  ]);
  const image = await uploadBuffer(srv.baseUrl, readFileSync(imagePath), 'foto.png', 'image/png');
  const video = await uploadBuffer(srv.baseUrl, readFileSync(videoPath), 'clipe.mp4', 'video/mp4');
  assert.ok(TINY_PNG.length > 0);

  // --- imagem 2× ---------------------------------------------------------------
  const imageRes = await postJson<any>(srv.baseUrl, `/api/v1/assets/${image.assetId}/upscale`, { factor: 2 });
  assert.equal(imageRes.status, 202, JSON.stringify(imageRes.body));
  const imageJob = imageRes.body.data.job;
  assert.equal(imageJob.type, 'asset_upscale');
  assert.equal(imageJob.params.factor, 2);
  const duplicate = await postJson<any>(srv.baseUrl, `/api/v1/assets/${image.assetId}/upscale`, { factor: 4 });
  assert.equal(duplicate.status, 409);
  assert.equal(duplicate.body.code, 'CONFLICT');
  await drainQueue();
  const imageJobDone = await api<any>(srv.baseUrl, `/api/v1/jobs/${imageJob.jobId}`);
  assert.equal(imageJobDone.body.data.status, 'done', JSON.stringify(imageJobDone.body.data.error));
  const upscaledImageId = imageJobDone.body.data.result.assetId as string;
  assert.equal(imageJobDone.body.data.result.width, 320);
  assert.equal(imageJobDone.body.data.result.height, 180);
  const upscaledImage = await api<any>(srv.baseUrl, `/api/v1/assets/${upscaledImageId}`);
  assert.equal(upscaledImage.status, 200);
  assert.equal(upscaledImage.body.data.kind, 'upscaled');
  assert.equal(upscaledImage.body.data.mediaKind, 'image');
  assert.equal(upscaledImage.body.data.mime, 'image/png');
  assert.equal(upscaledImage.body.data.meta.width, 320);
  assert.equal(upscaledImage.body.data.meta.height, 180);
  assert.equal(upscaledImage.body.data.meta.provider, 'ffmpeg');
  assert.equal(upscaledImage.body.data.meta.mock, false);
  assert.equal(upscaledImage.body.data.meta.params.upscaleFactor, 2);
  assert.equal(upscaledImage.body.data.meta.params.sourceAssetId, image.assetId);
  assert.equal(upscaledImage.body.data.originalName, 'foto-2x.png');
  const imageFile = await fetch(`${srv.baseUrl}${upscaledImage.body.data.url}`);
  assert.equal(imageFile.status, 200);
  const imageBytes = new Uint8Array(await imageFile.arrayBuffer());
  assert.equal(imageBytes[0], 0x89);
  assert.equal(String.fromCharCode(...imageBytes.slice(1, 4)), 'PNG');
  // O asset original continua intacto
  const original = await api<any>(srv.baseUrl, `/api/v1/assets/${image.assetId}`);
  assert.equal(original.body.data.kind, 'upload');

  // --- vídeo 2× ----------------------------------------------------------------
  const videoRes = await postJson<any>(srv.baseUrl, `/api/v1/assets/${video.assetId}/upscale`, { factor: 4 });
  assert.equal(videoRes.status, 202, JSON.stringify(videoRes.body));
  await drainQueue();
  const videoJob = videoRes.body.data.job;
  const videoJobDone = await api<any>(srv.baseUrl, `/api/v1/jobs/${videoJob.jobId}`);
  assert.equal(videoJobDone.body.data.status, 'done', JSON.stringify(videoJobDone.body.data.error));
  const upscaledVideoId = videoJobDone.body.data.result.assetId as string;
  assert.equal(videoJobDone.body.data.result.width, 640);
  assert.equal(videoJobDone.body.data.result.height, 360);
  const upscaledVideo = await api<any>(srv.baseUrl, `/api/v1/assets/${upscaledVideoId}`);
  assert.equal(upscaledVideo.body.data.kind, 'upscaled');
  assert.equal(upscaledVideo.body.data.mediaKind, 'video');
  assert.equal(upscaledVideo.body.data.mime, 'video/mp4');
  assert.equal(upscaledVideo.body.data.meta.width, 640);
  assert.equal(upscaledVideo.body.data.meta.height, 360);
  assert.equal(upscaledVideo.body.data.meta.params.upscaleFactor, 4);
  const videoFile = await fetch(`${srv.baseUrl}${upscaledVideo.body.data.url}`);
  assert.equal(videoFile.status, 200);
  const videoBytes = new Uint8Array(await videoFile.arrayBuffer());
  assert.equal(String.fromCharCode(...videoBytes.slice(4, 8)), 'ftyp');
});
