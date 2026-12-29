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
let media: { image: Buffer; video: Buffer; audio: Buffer; videoReal: boolean; audioReal: boolean };

function makeMedia(ffmpegAvailable: boolean): typeof media {
  if (!ffmpegAvailable) {
    return {
      image: TINY_PNG,
      video: Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypmp42', 'ascii'), Buffer.alloc(24)]),
      audio: Buffer.concat([Buffer.from('RIFF', 'ascii'), Buffer.from([0x24, 0, 0, 0]), Buffer.from('WAVE', 'ascii'), Buffer.alloc(36)]),
      videoReal: false,
      audioReal: false,
    };
  }
  const videoPath = path.join(tempRoot, 'clip.mp4');
  const audioPath = path.join(tempRoot, 'voz.wav');
  const v = spawnSync(
    env.FFMPEG_PATH,
    ['-y', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=red:s=160x90:r=24:d=2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-an', videoPath],
    { encoding: 'utf-8', timeout: 30_000 },
  );
  const a = spawnSync(
    env.FFMPEG_PATH,
    ['-y', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', '-c:a', 'pcm_s16le', audioPath],
    { encoding: 'utf-8', timeout: 30_000 },
  );
  return {
    image: TINY_PNG,
    video: v.status === 0 ? readFileSync(videoPath) : Buffer.alloc(0),
    audio: a.status === 0 ? readFileSync(audioPath) : Buffer.alloc(0),
    videoReal: v.status === 0,
    audioReal: a.status === 0,
  };
}

async function uploadBuffer(baseUrl: string, buffer: Buffer, filename: string, mime: string): Promise<any> {
  const form = new FormData();
  form.append('file', new Blob([buffer], { type: mime }), filename);
  const response = await fetch(`${baseUrl}/api/v1/assets`, { method: 'POST', body: form });
  const body = (await response.json()) as any;
  assert.equal(response.status, 201, JSON.stringify(body));
  return body.data;
}

async function createEditor(name: string): Promise<any> {
  const created = await postJson<any>(srv.baseUrl, '/api/v1/editor', { name, aspectRatio: '16:9', resolution: '480p', fps: 24 });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  return created.body.data;
}

before(async () => {
  tempRoot = mkdtempSync(path.join(os.tmpdir(), 'estudio-editor-test-'));
  const ffmpeg = getFfmpegInfo();
  media = makeMedia(ffmpeg.available);
  srv = await startTestServer();
});

after(async () => {
  await srv.close();
  rmSync(tempRoot, { recursive: true, force: true });
});

test('editor: CRUD do projeto, validação dos clipes e timeline', async () => {
  const invalid = await postJson<any>(srv.baseUrl, '/api/v1/editor', { name: '   ' });
  assert.equal(invalid.status, 400);
  const project = await createEditor('Clipe de teste');
  assert.equal(project.name, 'Clipe de teste');
  assert.equal(project.aspectRatio, '16:9');
  assert.equal(project.resolution, '480p');
  assert.equal(project.fps, 24);
  assert.deepEqual(project.clips, []);
  assert.equal(project.durationSec, 0);

  const list = await api<any>(srv.baseUrl, '/api/v1/editor');
  assert.equal(list.status, 200);
  assert.ok((list.body.data.items as any[]).some((item) => item.editorProjectId === project.editorProjectId));

  const image = await uploadBuffer(srv.baseUrl, media.image, 'foto.png', 'image/png');
  const videoBuffer = media.videoReal ? media.video : Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypmp42', 'ascii'), Buffer.alloc(24)]);
  const video = await uploadBuffer(srv.baseUrl, videoBuffer, 'clipe.mp4', 'video/mp4');
  const audio = await uploadBuffer(srv.baseUrl, media.audio.length > 44 ? media.audio : Buffer.concat([Buffer.from('RIFF', 'ascii'), Buffer.from([0x24, 0, 0, 0]), Buffer.from('WAVE', 'ascii'), Buffer.alloc(36)]), 'voz.wav', 'audio/wav');

  // Validações
  const emptyText = await api<any>(srv.baseUrl, `/api/v1/editor/${project.editorProjectId}`, {
    method: 'PATCH',
    body: JSON.stringify({ clips: [{ track: 'text', kind: 'text', startSec: 0, durationSec: 2, text: '   ' }] }),
  });
  assert.equal(emptyText.status, 400);
  const wrongKind = await api<any>(srv.baseUrl, `/api/v1/editor/${project.editorProjectId}`, {
    method: 'PATCH',
    body: JSON.stringify({ clips: [{ track: 'audio', kind: 'audio', assetId: image.assetId, startSec: 0, durationSec: 1 }] }),
  });
  assert.equal(wrongKind.status, 400);
  assert.equal(wrongKind.body.code, 'UNSUPPORTED_MEDIA');
  const missingAsset = await api<any>(srv.baseUrl, `/api/v1/editor/${project.editorProjectId}`, {
    method: 'PATCH',
    body: JSON.stringify({ clips: [{ track: 'video', kind: 'video', assetId: 'nao-existe', startSec: 0, durationSec: 1 }] }),
  });
  assert.equal(missingAsset.status, 404);
  const tooLong = await api<any>(srv.baseUrl, `/api/v1/editor/${project.editorProjectId}`, {
    method: 'PATCH',
    body: JSON.stringify({ clips: Array.from({ length: 41 }, () => ({ track: 'text', kind: 'text', startSec: 0, durationSec: 1, text: 'x' })) }),
  });
  assert.equal(tooLong.status, 400);

  // Clipes válidos nas 3 trilhas
  const updated = await api<any>(srv.baseUrl, `/api/v1/editor/${project.editorProjectId}`, {
    method: 'PATCH',
    body: JSON.stringify({
      name: 'Clipe final',
      clips: [
        { track: 'video', kind: 'video', assetId: video.assetId, startSec: 0, trimStartSec: 0, durationSec: 1, speed: 1, name: 'Clipe vermelho' },
        { track: 'video', kind: 'image', assetId: image.assetId, startSec: 1, trimStartSec: 0, durationSec: 1, speed: 1, transition: 'fade' },
        { track: 'text', kind: 'text', startSec: 0.25, durationSec: 1.5, text: 'Olá Editor', fontSize: 'large', position: 'bottom' },
        { track: 'audio', kind: 'audio', assetId: audio.assetId, startSec: 0, durationSec: 2, volume: 0.8 },
      ],
    }),
  });
  assert.equal(updated.status, 200, JSON.stringify(updated.body));
  const data = updated.body.data;
  assert.equal(data.name, 'Clipe final');
  assert.equal(data.clips.length, 4);
  assert.ok(data.clips.every((clip: any) => typeof clip.clipId === 'string' && clip.clipId.length > 0));
  const videoClip = data.clips.find((clip: any) => clip.kind === 'video');
  const imageClip = data.clips.find((clip: any) => clip.kind === 'image');
  assert.equal(videoClip.transition, 'none');
  assert.equal(imageClip.transition, 'fade');
  const textClip = data.clips.find((clip: any) => clip.kind === 'text');
  assert.equal(textClip.text, 'Olá Editor');
  assert.equal(textClip.assetId, null);
  assert.equal(textClip.track, 'text');
  assert.equal(textClip.fontSize, 'large');
  assert.equal(textClip.transition, 'none');
  assert.equal(data.clips.find((clip: any) => clip.kind === 'audio').transition, 'none');
  assert.equal(data.durationSec, 2);
  assert.ok(data.assets[video.assetId]);
  assert.ok(data.assets[image.assetId]);
  assert.ok(data.assets[audio.assetId]);

  // GET detalhe
  const got = await api<any>(srv.baseUrl, `/api/v1/editor/${project.editorProjectId}`);
  assert.equal(got.status, 200);
  assert.equal(got.body.data.clips.length, 4);
  assert.equal(got.body.data.exportAssetId, null);

  // Frame de clipe de texto → 400; de imagem → devolve o próprio asset (sem copiar)
  const textFrame = await postJson<any>(srv.baseUrl, `/api/v1/editor/${project.editorProjectId}/frame`, { clipId: textClip.clipId });
  assert.equal(textFrame.status, 400);
  const imageFrame = await postJson<any>(srv.baseUrl, `/api/v1/editor/${project.editorProjectId}/frame`, { clipId: imageClip.clipId });
  assert.equal(imageFrame.status, 201, JSON.stringify(imageFrame.body));
  assert.equal(imageFrame.body.data.assetId, image.assetId);
  const missingClipFrame = await postJson<any>(srv.baseUrl, `/api/v1/editor/${project.editorProjectId}/frame`, { clipId: 'nao-existe' });
  assert.equal(missingClipFrame.status, 404);

  // Exportar timeline vazia → 400
  const empty = await createEditor('Sem clipes');
  const emptyExport = await postJson<any>(srv.baseUrl, `/api/v1/editor/${empty.editorProjectId}/export`, {});
  assert.equal(emptyExport.status, 400);
  assert.equal(emptyExport.body.code, 'NO_SCENES');
  const removedEmpty = await api<any>(srv.baseUrl, `/api/v1/editor/${empty.editorProjectId}`, { method: 'DELETE' });
  assert.equal(removedEmpty.status, 200);
  const gone = await api<any>(srv.baseUrl, `/api/v1/editor/${empty.editorProjectId}`);
  assert.equal(gone.status, 404);
});

const HAS_FFMPEG = getFfmpegInfo().available;
const ffmpegSkip = HAS_FFMPEG ? false : 'ffmpeg indisponível para compor a timeline';

test('editor: exportação via ffmpeg (job editor_export) gera MP4 na biblioteca', { skip: ffmpegSkip }, async () => {
  const project = await createEditor('Exportação');
  const image = await uploadBuffer(srv.baseUrl, media.image, 'foto.png', 'image/png');
  const video = await uploadBuffer(srv.baseUrl, media.video, 'clipe.mp4', 'video/mp4');
  const audio = await uploadBuffer(srv.baseUrl, media.audio, 'voz.wav', 'audio/wav');
  const patch = await api<any>(srv.baseUrl, `/api/v1/editor/${project.editorProjectId}`, {
    method: 'PATCH',
    body: JSON.stringify({
      clips: [
        { track: 'video', kind: 'video', assetId: video.assetId, startSec: 0, trimStartSec: 0, durationSec: 1, speed: 1 },
        { track: 'video', kind: 'image', assetId: image.assetId, startSec: 1, trimStartSec: 0, durationSec: 1, speed: 1, transition: 'fade' },
        { track: 'text', kind: 'text', startSec: 0.2, durationSec: 1.2, text: 'Título de teste', fontSize: 'medium', position: 'bottom' },
        { track: 'audio', kind: 'audio', assetId: audio.assetId, startSec: 0, durationSec: 2, volume: 0.7 },
      ],
    }),
  });
  assert.equal(patch.status, 200, JSON.stringify(patch.body));

  // Legendas SRT: validação de tamanho e gravação junto com o projeto
  const tooLongSubtitles = await api<any>(srv.baseUrl, `/api/v1/editor/${project.editorProjectId}`, {
    method: 'PATCH',
    body: JSON.stringify({ subtitles: 'x'.repeat(20_001) }),
  });
  assert.equal(tooLongSubtitles.status, 400);
  const subtitlesSrt = '1\n00:00:00,200 --> 00:00:01,200\nOlá legendas do Estúdio Local\n\n2\n00:00:01,300 --> 00:00:01,950\nSegunda legenda\n';
  const patchSubs = await api<any>(srv.baseUrl, `/api/v1/editor/${project.editorProjectId}`, {
    method: 'PATCH',
    body: JSON.stringify({ subtitles: subtitlesSrt }),
  });
  assert.equal(patchSubs.status, 200, JSON.stringify(patchSubs.body));
  assert.equal(patchSubs.body.data.subtitles, subtitlesSrt);

  // Frame de um clipe de vídeo (ffmpeg): vira asset `reference` PNG na biblioteca
  const videoClip = (patch.body.data.clips as any[]).find((clip) => clip.kind === 'video');
  const frameRes = await postJson<any>(srv.baseUrl, `/api/v1/editor/${project.editorProjectId}/frame`, { clipId: videoClip.clipId, timeSec: 0.3 });
  assert.equal(frameRes.status, 201, JSON.stringify(frameRes.body));
  const frameAsset = frameRes.body.data;
  assert.equal(frameAsset.kind, 'reference');
  assert.equal(frameAsset.mediaKind, 'image');
  assert.equal(frameAsset.mime, 'image/png');
  assert.equal(frameAsset.originalName, 'Exportação - frame.png');
  assert.equal(frameAsset.meta.provider, 'ffmpeg');
  assert.equal(frameAsset.meta.mode, 'editor_frame');
  assert.equal(frameAsset.meta.params.editorProjectId, project.editorProjectId);
  assert.equal(frameAsset.meta.params.clipId, videoClip.clipId);
  const frameFile = await fetch(`${srv.baseUrl}${frameAsset.url}`);
  assert.equal(frameFile.status, 200);
  const frameBytes = new Uint8Array(await frameFile.arrayBuffer());
  assert.equal(frameBytes[0], 0x89);
  assert.equal(String.fromCharCode(...frameBytes.slice(1, 4)), 'PNG');

  const exportRes = await postJson<any>(srv.baseUrl, `/api/v1/editor/${project.editorProjectId}/export`, {});
  assert.equal(exportRes.status, 202, JSON.stringify(exportRes.body));
  const job = exportRes.body.data.job;
  assert.equal(job.type, 'editor_export');
  assert.equal(job.status, 'queued');
  const second = await postJson<any>(srv.baseUrl, `/api/v1/editor/${project.editorProjectId}/export`, {});
  assert.equal(second.status, 409);
  assert.equal(second.body.code, 'PROJECT_LOCKED');

  await drainQueue();
  const jobCheck = await api<any>(srv.baseUrl, `/api/v1/jobs/${job.jobId}`);
  assert.equal(jobCheck.body.data?.status, 'done', `job de exportação falhou: ${JSON.stringify(jobCheck.body.data?.error)}`);
  const after = await api<any>(srv.baseUrl, `/api/v1/editor/${project.editorProjectId}`);
  assert.equal(after.status, 200);
  const exportedId = after.body.data.exportAssetId as string | null;
  assert.ok(exportedId, 'exportAssetId deve ser preenchido após a exportação');
  assert.equal(after.body.data.activeJob, null);
  const asset = after.body.data.assets[exportedId];
  assert.ok(asset);
  assert.equal(asset.kind, 'export');
  assert.equal(asset.mediaKind, 'video');
  assert.equal(asset.mime, 'video/mp4');
  assert.equal(asset.meta.provider, 'ffmpeg');
  assert.equal(asset.meta.mock, false);
  assert.equal(asset.meta.width, 854);
  assert.equal(asset.meta.height, 480);
  assert.equal(asset.meta.fps, 24);
  assert.ok(Math.abs(Number(asset.meta.durationSec) - 2) < 0.05, `duração exportada: ${asset.meta.durationSec}`);
  assert.equal(asset.meta.params.texts, 1);
  assert.equal(asset.meta.params.subtitles, 2);
  assert.equal(asset.meta.params.hasAudio, true);
  assert.equal(asset.originalName, 'Exportação.mp4');

  const file = await fetch(`${srv.baseUrl}${asset.url}`);
  assert.equal(file.status, 200);
  const bytes = new Uint8Array(await file.arrayBuffer());
  assert.ok(bytes.length > 1000);
  assert.equal(String.fromCharCode(...bytes.slice(4, 8)), 'ftyp');

  const jobRes = await api<any>(srv.baseUrl, `/api/v1/jobs/${job.jobId}`);
  assert.equal(jobRes.status, 200);
  assert.equal(jobRes.body.data.status, 'done');
  assert.equal(jobRes.body.data.result.exportAssetId, exportedId);
});
