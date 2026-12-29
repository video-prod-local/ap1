import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { env } from '../../src/config/env.ts';
import { reloadCatalog } from '../../src/catalog/loader.ts';
import { detectMediaType } from '../../src/helpers/upload.ts';
import { parseLinkMetadata } from '../../src/modules/references/linkMeta.ts';
import { db } from '../../src/providers/jsonDb.ts';
import { drainQueue } from '../../src/modules/jobs/worker.ts';
import { api, postJson, startTestServer, TINY_PNG } from '../helpers.ts';
import type { TestServer } from '../helpers.ts';

/* eslint-disable @typescript-eslint/no-explicit-any */

const FAKE_VLM_RUNTIME = path.resolve('tests/fixtures/fake_vlm_runtime.py');
const HAS_PYTHON = (() => {
  const probe = spawnSync('python', ['--version'], { encoding: 'utf-8', timeout: 8000 });
  return !probe.error && probe.status === 0;
})();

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

const LOCAL_VLM_YAML = `id: local-vlm-test
name: Modelo de visão de teste
kind: vision
status: active
licenseTier: open_permissive
minVramGb: 0
tags: [real, visao, vlm, teste]
recommended: true
specialties: ["Analisar referências"]
recommendation: "VLM de teste."
speed: fast
description: Modelo de visão de teste.
prompt:
  maxChars: 500
  supportsNegative: false
defaultMode: analyze
install:
  source: huggingface
  repo: demo/vlm-model
  revision: main
  files:
    - { path: config.json, sizeBytes: 2 }
runtime:
  pipeline: vlm
  precision: fp32
params: []
modes:
  - { id: analyze, label: Analisar referências, media: [] }
routes:
  - provider: local
    modes:
      analyze: { task: vlm }
    eta: "9 + 0.02 * textChars"
    timeoutSec: 60
`;

const MISSING_VLM_YAML = LOCAL_VLM_YAML.replace('id: local-vlm-test', 'id: missing-vlm-test').replace('Modelo de visão de teste', 'VLM sem pesos');

const FAKE_MP4 = Buffer.concat([Buffer.from([0x00, 0x00, 0x00, 0x18]), Buffer.from('ftypmp42', 'ascii'), Buffer.alloc(24)]);
const FAKE_WAV = Buffer.concat([Buffer.from('RIFF', 'ascii'), Buffer.from([0x24, 0, 0, 0]), Buffer.from('WAVE', 'ascii'), Buffer.alloc(36)]);

async function uploadBuffer(baseUrl: string, buffer: Buffer, filename: string, mime: string): Promise<{ status: number; body: any }> {
  const form = new FormData();
  form.append('file', new Blob([buffer], { type: mime }), filename);
  const response = await fetch(`${baseUrl}/api/v1/assets`, { method: 'POST', body: form });
  return { status: response.status, body: (await response.json()) as any };
}

before(async () => {
  tempRoot = mkdtempSync(path.join(os.tmpdir(), 'estudio-ref-test-'));
  const catalogDir = path.join(tempRoot, 'catalog');
  const modelsDir = path.join(tempRoot, 'models');
  mkdirSync(path.join(catalogDir, 'models'), { recursive: true });
  copyFileSync(path.resolve('catalog/models/mock-image.yaml'), path.join(catalogDir, 'models', 'mock-image.yaml'));
  copyFileSync(path.resolve('catalog/models/mock-audio.yaml'), path.join(catalogDir, 'models', 'mock-audio.yaml'));
  writeFileSync(path.join(catalogDir, 'models', 'local-vlm-test.yaml'), LOCAL_VLM_YAML, 'utf-8');
  writeFileSync(path.join(catalogDir, 'models', 'missing-vlm-test.yaml'), MISSING_VLM_YAML, 'utf-8');
  mkdirSync(path.join(modelsDir, 'local-vlm-test'), { recursive: true });
  writeFileSync(path.join(modelsDir, 'local-vlm-test', 'config.json'), '{}', 'utf-8');

  setEnv('CATALOG_DIR', catalogDir);
  setEnv('MODELS_DIR', modelsDir);
  setEnv('RUNTIME_VLM_SCRIPT', FAKE_VLM_RUNTIME);
  setEnv('RUNTIME_PYTHON', 'python');
  setEnv('RUNTIME_LIBS_DIR', path.join(tempRoot, 'no-libs'));
  setEnv('VLM_MODEL', 'local-vlm-test');
  setEnv('LLM_MODE', 'mock');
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

test('detecção de mídia por assinatura mágica (imagem/vídeo/áudio) e link metadata', () => {
  assert.equal(detectMediaType(TINY_PNG)?.kind, 'image');
  assert.equal(detectMediaType(TINY_PNG)?.mime, 'image/png');
  assert.equal(detectMediaType(Buffer.from('GIF89a' + 'x'.repeat(20)))?.mime, 'image/gif');
  assert.equal(detectMediaType(FAKE_MP4)?.kind, 'video');
  assert.equal(detectMediaType(FAKE_MP4)?.mime, 'video/mp4');
  assert.equal(detectMediaType(Buffer.concat([Buffer.from([0, 0, 0, 0]), Buffer.from('ftypqt  ', 'ascii'), Buffer.alloc(8)]))?.mime, 'video/quicktime');
  assert.equal(detectMediaType(Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.from('....webm....', 'ascii')]))?.mime, 'video/webm');
  assert.equal(detectMediaType(FAKE_WAV)?.mime, 'audio/wav');
  assert.equal(detectMediaType(Buffer.from('ID3' + 'x'.repeat(20)))?.mime, 'audio/mpeg');
  assert.equal(detectMediaType(Buffer.from('texto qualquer sem assinatura')), null);

  const meta = parseLinkMetadata(
    `<!doctype html><html><head><title>Fallback</title>
      <meta property="og:title" content="Café Aurora &amp; Cia">
      <meta name="description" content="Descrição comum">
      <meta property="og:description" content="O melhor café da serra.">
      <meta property="og:image" content="/img/capa.jpg">
      <meta property="og:site_name" content="Café Aurora">
      <link rel="canonical" href="https://aurora.example/cafe">
    </head><body><p>Parágrafo inicial com conteúdo suficiente para ser considerado uma descrição real da página.</p></body></html>`,
    'https://aurora.example/post',
  );
  assert.equal(meta.title, 'Café Aurora & Cia');
  assert.equal(meta.description, 'O melhor café da serra.');
  assert.equal(meta.imageUrl, 'https://aurora.example/img/capa.jpg');
  assert.equal(meta.siteName, 'Café Aurora');
  assert.equal(meta.url, 'https://aurora.example/cafe');

  const paragraphMeta = parseLinkMetadata(
    `<html><head><title>Wikipédia</title></head><body><nav>Menu principal</nav>
      <p>O Rio de Janeiro é uma cidade litorânea localizada no estado homônimo, conhecida pelas praias e pelo Cristo Redentor.</p></body></html>`,
    'https://wiki.example/rio',
  );
  assert.equal(paragraphMeta.description.startsWith('O Rio de Janeiro é uma cidade litorânea'), true);
  assert.equal(paragraphMeta.description.includes('Menu principal'), false);
});

test('referências: upload de imagem/vídeo/áudio (validação), análise com VLM fake, cache e force', opts, async () => {
  // Imagem válida
  const img = await uploadBuffer(srv.baseUrl, TINY_PNG, 'foto.png', 'image/png');
  assert.equal(img.status, 201, JSON.stringify(img.body));
  const assetId = img.body.data.assetId as string;
  assert.equal(img.body.data.mediaKind, 'image');
  assert.equal(img.body.data.mime, 'image/png');

  // Vídeo e áudio aceitos pela assinatura mágica (mesmo sem conteúdo real)
  const vid = await uploadBuffer(srv.baseUrl, FAKE_MP4, 'clipe.mp4', 'video/mp4');
  assert.equal(vid.status, 201, JSON.stringify(vid.body));
  assert.equal(vid.body.data.mediaKind, 'video');
  assert.equal(vid.body.data.mime, 'video/mp4');
  const wav = await uploadBuffer(srv.baseUrl, FAKE_WAV, 'voz.wav', 'audio/wav');
  assert.equal(wav.status, 201, JSON.stringify(wav.body));
  assert.equal(wav.body.data.mediaKind, 'audio');

  // Formato não suportado
  const bad = await uploadBuffer(srv.baseUrl, Buffer.from('isto não é mídia nenhuma, apenas texto'), 'nota.txt', 'text/plain');
  assert.equal(bad.status, 400);
  assert.equal(bad.body.code, 'UPLOAD_INVALID');

  // Analisar imagem com o VLM fake
  const analyzed = await postJson<any>(srv.baseUrl, '/api/v1/references/analyze', { assetId });
  assert.equal(analyzed.status, 200, JSON.stringify(analyzed.body));
  const reference = analyzed.body.data.reference;
  assert.equal(reference.source, 'asset');
  assert.equal(reference.kind, 'image');
  assert.equal(reference.analyzed, true);
  assert.equal(reference.analysis.engine, 'transformers');
  assert.equal(reference.analysis.model, 'local-vlm-test');
  assert.equal(reference.analysis.frames, 1);
  assert.ok(String(reference.analysis.text).startsWith('Fake vision description 1'));
  assert.equal(analyzed.body.data.warning, null);

  // A análise fica salva no asset (meta.analysis) e o 2º pedido usa cache (não roda o runtime)
  const stored = await api<any>(srv.baseUrl, `/api/v1/assets/${assetId}`);
  assert.equal(stored.body.data?.meta.analysis.text, reference.analysis.text);
  const scriptBackup = env.RUNTIME_VLM_SCRIPT;
  setEnv('RUNTIME_VLM_SCRIPT', path.join(tempRoot, 'does-not-exist.py'));
  const cached = await postJson<any>(srv.baseUrl, '/api/v1/references/analyze', { assetId });
  assert.equal(cached.status, 200, JSON.stringify(cached.body));
  assert.equal(cached.body.data.reference.analysis.text, reference.analysis.text);
  const forced = await postJson<any>(srv.baseUrl, '/api/v1/references/analyze', { assetId, force: true });
  assert.equal(forced.status, 503, JSON.stringify(forced.body));
  assert.equal(forced.body.code, 'ENGINE_UNAVAILABLE');
  setEnv('RUNTIME_VLM_SCRIPT', scriptBackup);

  // Áudio: upload ok, análise automática não disponível
  const audioAnalyze = await postJson<any>(srv.baseUrl, '/api/v1/references/analyze', { assetId: wav.body.data.assetId });
  assert.equal(audioAnalyze.status, 400);
  assert.equal(audioAnalyze.body.code, 'UNSUPPORTED_MEDIA');

  // Lista de referências inclui os uploads com a análise
  const list = await api<any>(srv.baseUrl, '/api/v1/references');
  assert.equal(list.status, 200);
  const items: any[] = list.body.data?.items ?? [];
  const listed = items.find((item) => item.id === assetId);
  assert.ok(listed);
  assert.equal(listed.analyzed, true);
  assert.ok(items.some((item: any) => item.id === vid.body.data.assetId && item.kind === 'video'));
});

test('referências: limites de upload por tipo, VLM ausente e entradas inválidas', opts, async () => {
  const img = await uploadBuffer(srv.baseUrl, TINY_PNG, 'foto.png', 'image/png');
  const assetId = img.body.data.assetId as string;

  // Limite de imagem (força um limite minúsculo só neste teste)
  const prevImageMb = env.UPLOAD_MAX_IMAGE_MB;
  setEnv('UPLOAD_MAX_IMAGE_MB', 0.00001);
  const tooBig = await uploadBuffer(srv.baseUrl, TINY_PNG, 'grande.png', 'image/png');
  assert.equal(tooBig.status, 400);
  assert.equal(tooBig.body.code, 'UPLOAD_INVALID');
  assert.ok(String(tooBig.body.message).includes('aceitam até'));
  setEnv('UPLOAD_MAX_IMAGE_MB', prevImageMb);

  // Modelo de visão sem pesos instalados -> 409 VLM_UNAVAILABLE acionável
  setEnv('VLM_MODEL', 'missing-vlm-test');
  const missing = await postJson<any>(srv.baseUrl, '/api/v1/references/analyze', { assetId });
  assert.equal(missing.status, 409, JSON.stringify(missing.body));
  assert.equal(missing.body.code, 'VLM_UNAVAILABLE');
  assert.ok(String(missing.body.message).includes('Explorador'));
  setEnv('VLM_MODEL', 'local-vlm-test');

  // Entradas inválidas
  const both = await postJson<any>(srv.baseUrl, '/api/v1/references/analyze', { assetId, url: 'https://example.com' });
  assert.equal(both.status, 400);
  const neither = await postJson<any>(srv.baseUrl, '/api/v1/references/analyze', {});
  assert.equal(neither.status, 400);
  const notFound = await postJson<any>(srv.baseUrl, '/api/v1/references/analyze', { assetId: 'nao-existe' });
  assert.equal(notFound.status, 404);

  // Links: bloqueia endereços locais/privados e protocolos inválidos (SSRF)
  const local = await postJson<any>(srv.baseUrl, '/api/v1/references/analyze', { url: 'http://127.0.0.1:3333/api/v1/engine/status' });
  assert.equal(local.status, 400);
  assert.equal(local.body.code, 'LINK_BLOCKED');
  const localhost = await postJson<any>(srv.baseUrl, '/api/v1/references/analyze', { url: 'http://localhost/teste' });
  assert.equal(localhost.status, 400);
  assert.equal(localhost.body.code, 'LINK_BLOCKED');
  const ftp = await postJson<any>(srv.baseUrl, '/api/v1/references/analyze', { url: 'ftp://example.com/arquivo' });
  assert.equal(ftp.status, 400);
  assert.equal(ftp.body.code, 'LINK_INVALID');
  const invalid = await postJson<any>(srv.baseUrl, '/api/v1/references/analyze', { url: 'não é um link' });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.body.code, 'LINK_INVALID');
});

test('referências: links no banco aparecem na lista e podem ser removidos', async () => {
  const referenceId = 'link-de-teste-123';
  db.insert('link_references', {
    referenceId,
    userId: 'local',
    url: 'https://exemplo.com/artigo',
    title: 'Artigo de exemplo',
    description: 'Descrição do artigo.',
    siteName: 'exemplo.com',
    imageUrl: null,
    text: '',
    analysis: {
      text: 'Artigo de exemplo. Descrição do artigo.',
      engine: 'metadata',
      model: null,
      kind: 'link',
      frames: 0,
      elapsedSec: 0,
      analyzedAt: new Date().toISOString(),
    },
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    version: 1,
  });
  const list = await api<any>(srv.baseUrl, '/api/v1/references');
  const link = (list.body.data?.items ?? []).find((item: any) => item.id === referenceId);
  assert.ok(link);
  assert.equal(link.source, 'link');
  assert.equal(link.kind, 'link');
  assert.equal(link.analyzed, true);
  assert.equal(link.analysis.engine, 'metadata');

  const removed = await api<any>(srv.baseUrl, `/api/v1/references/${referenceId}`, { method: 'DELETE' });
  assert.equal(removed.status, 200);
  assert.equal(removed.body.data.deleted, true);
  const again = await api<any>(srv.baseUrl, `/api/v1/references/${referenceId}`, { method: 'DELETE' });
  assert.equal(again.status, 404);
  const after = await api<any>(srv.baseUrl, '/api/v1/references');
  assert.equal((after.body.data?.items ?? []).some((item: any) => item.id === referenceId), false);
});

test('geração: descrições das referências entram no prompt respeitando o limite; áudio ignora', async () => {
  const created = await postJson<any>(srv.baseUrl, '/api/v1/generations', {
    kind: 'image',
    modelId: 'mock-image',
    prompt: 'xícara de café na mesa',
    references: [
      { title: 'Cabana', description: 'A cozy wooden cabin in snowy woods.' },
      { title: 'Duplicada', description: 'A cozy wooden cabin in snowy woods.' },
      { description: 'Warm golden window light.' },
    ],
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const gen = created.body.data;
  assert.ok(gen.prompt.startsWith('xícara de café na mesa\n\nReference details: Cabana: A cozy wooden cabin in snowy woods. | Warm golden window light.'));
  assert.equal((gen.prompt.match(/cozy wooden cabin/g) ?? []).length, 1, 'descrição duplicada não pode repetir');
  assert.deepEqual(gen.warnings, []);
  assert.ok(Array.isArray(gen.params.referenceNotes) && gen.params.referenceNotes.length === 2);

  // Take simulado real: o prompt persistido é o prompt efetivo (com as referências)
  await drainQueue();
  const done = await api<any>(srv.baseUrl, `/api/v1/generations/${gen.generationId}`);
  assert.equal(done.body.data?.status, 'done', JSON.stringify(done.body.data?.error));
  assert.ok(String(done.body.data?.prompt).includes('Reference details:'));

  // Prompt quase no limite (mock-image: 2000 caracteres) → descrições são resumidas/ignoradas com aviso
  const longPrompt = 'a'.repeat(1985);
  const truncated = await postJson<any>(srv.baseUrl, '/api/v1/generations', {
    kind: 'image',
    modelId: 'mock-image',
    prompt: longPrompt,
    references: [{ description: 'A very long reference description that will not fit in the remaining characters.' }],
  });
  assert.equal(truncated.status, 201, JSON.stringify(truncated.body));
  assert.ok(truncated.body.data.prompt.length <= 2000);
  assert.ok(truncated.body.data.warnings.some((w: string) => w.includes('ignoradas') || w.includes('resumidas')));

  // Narração ignora referências extras com aviso
  const audio = await postJson<any>(srv.baseUrl, '/api/v1/generations', {
    kind: 'audio',
    modelId: 'mock-audio',
    prompt: 'Olá mundo',
    references: [{ description: 'Cena ensolarada.' }],
  });
  assert.equal(audio.status, 201, JSON.stringify(audio.body));
  assert.equal(audio.body.data.prompt, 'Olá mundo');
  assert.ok(audio.body.data.warnings.some((w: string) => w.includes('Referências extras')));

  // Validação: descrição vazia/ longa demais
  const invalidRef = await postJson<any>(srv.baseUrl, '/api/v1/generations', {
    kind: 'image',
    modelId: 'mock-image',
    prompt: 'x',
    references: [{ description: '' }],
  });
  assert.equal(invalidRef.status, 400);
  const tooMany = await postJson<any>(srv.baseUrl, '/api/v1/generations', {
    kind: 'image',
    modelId: 'mock-image',
    prompt: 'x',
    references: Array.from({ length: 9 }, () => ({ description: 'algo' })),
  });
  assert.equal(tooMany.status, 400);
});
