import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { env } from '../../src/config/env.ts';
import { hubAuthHeaders } from '../../src/modules/hub/installRunner.ts';
import { templateEnhance, cleanEnhancedText } from '../../src/modules/llm/llmService.ts';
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

test('chaves de API: lista mascarada, salvar/remover, nunca devolve a chave e envia token só para huggingface.co no Hub', async () => {
  const initial = await api<any>(srv.baseUrl, '/api/v1/settings/api-keys');
  assert.equal(initial.status, 200);
  const providers = initial.body.data.providers as any[];
  assert.ok(providers.length >= 8);
  assert.ok(providers.some((p) => p.id === 'huggingface' && p.category === 'hub' && p.configured === false));
  assert.ok(providers.some((p) => p.id === 'minimax' && p.category === 'video'));
  assert.ok(providers.some((p) => p.id === 'openrouter' && p.category === 'cloud'));
  for (const provider of providers) {
    assert.equal('apiKey' in provider, false);
    assert.equal(provider.configured, false);
    assert.equal(provider.masked, null);
  }
  // Sem chave: nenhum header de autorização
  assert.deepEqual(hubAuthHeaders('https://huggingface.co/Lykon/dreamshaper-8/resolve/main/model_index.json'), {});

  const secret = 'hf_TestSecretKey1234567890abcd';
  const saved = await api<any>(srv.baseUrl, '/api/v1/settings/api-keys/huggingface', { method: 'PUT', body: JSON.stringify({ apiKey: secret }) });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal(saved.body.data.configured, true);
  assert.equal(saved.body.data.masked, 'hf_…abcd');
  assert.equal(JSON.stringify(saved.body).includes(secret), false, 'a chave não pode voltar em texto claro');
  const afterSave = await api<any>(srv.baseUrl, '/api/v1/settings/api-keys');
  assert.equal(JSON.stringify(afterSave.body).includes(secret), false);
  assert.equal(afterSave.body.data.providers.find((p: any) => p.id === 'huggingface').configured, true);

  // Arquivo local de segredos fora do db.json
  const secretsFile = path.join(env.STORAGE_DIR, 'secrets.json');
  assert.ok(existsSync(secretsFile), 'secrets.json deve existir no storage local');
  assert.ok(readFileSync(secretsFile, 'utf-8').includes(secret));

  // Header enviado só para huggingface.co (não para espelhos/outros hosts)
  assert.deepEqual(hubAuthHeaders('https://huggingface.co/Lykon/dreamshaper-8/resolve/main/x'), { Authorization: `Bearer ${secret}` });
  assert.deepEqual(hubAuthHeaders('https://cdn-lfs.huggingface.co/x'), { Authorization: `Bearer ${secret}` });
  assert.deepEqual(hubAuthHeaders('https://espelho.exemplo.com/huggingface.co/x'), {});
  assert.deepEqual(hubAuthHeaders('https://hf-mirror.com/x'), {});

  // Validações
  const shortKey = await api<any>(srv.baseUrl, '/api/v1/settings/api-keys/openai', { method: 'PUT', body: JSON.stringify({ apiKey: 'abc' }) });
  assert.equal(shortKey.status, 400);
  const badProvider = await api<any>(srv.baseUrl, '/api/v1/settings/api-keys/nao-existe', { method: 'PUT', body: JSON.stringify({ apiKey: secret }) });
  assert.equal(badProvider.status, 404);
  const emptyBody = await api<any>(srv.baseUrl, '/api/v1/settings/api-keys/openai', { method: 'PUT', body: JSON.stringify({}) });
  assert.equal(emptyBody.status, 400);

  // Remover
  const removed = await api<any>(srv.baseUrl, '/api/v1/settings/api-keys/huggingface', { method: 'DELETE' });
  assert.equal(removed.status, 200);
  assert.equal(removed.body.data.removed, true);
  assert.deepEqual(hubAuthHeaders('https://huggingface.co/x'), {});
  const removedAgain = await api<any>(srv.baseUrl, '/api/v1/settings/api-keys/huggingface', { method: 'DELETE' });
  assert.equal(removedAgain.body.data.removed, false);
});

test('receitas (presets): criar, listar, validar, excluir e escopo local', async () => {
  const empty = await api<any[]>(srv.baseUrl, '/api/v1/presets');
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.body.data, []);

  const created = await postJson<any>(srv.baseUrl, '/api/v1/presets', {
    name: 'Retrato dramático',
    kind: 'image',
    modelId: 'dreamshaper-8',
    prompt: 'retrato dramático com luz lateral',
    negativePrompt: 'blurry',
    advanced: { seed: '', steps: '24', quantization: '8' },
    format: { aspectRatio: '9:16', resolution: '640' },
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const recipe = created.body.data;
  assert.ok(recipe.presetId);
  assert.equal(recipe.name, 'Retrato dramático');
  assert.equal(recipe.kind, 'image');
  assert.equal(recipe.advanced.quantization, '8');
  assert.equal(recipe.format.aspectRatio, '9:16');
  assert.equal(recipe.audioParams && typeof recipe.audioParams, 'object');

  const audioRecipe = await postJson<any>(srv.baseUrl, '/api/v1/presets', {
    name: 'Narração suspense',
    kind: 'audio',
    modelId: 'kokoro-pt-br',
    prompt: 'Atenção…',
    audioParams: { voice: 'pf_dora', emotion: 'suspense', speed: '0.95' },
  });
  assert.equal(audioRecipe.status, 201);
  assert.equal(audioRecipe.body.data.audioParams.emotion, 'suspense');

  const list = await api<any[]>(srv.baseUrl, '/api/v1/presets');
  assert.equal(list.body.data?.length, 2);

  const invalidName = await postJson<any>(srv.baseUrl, '/api/v1/presets', { name: '   ', kind: 'image', modelId: 'x' });
  assert.equal(invalidName.status, 400);
  const invalidKind = await postJson<any>(srv.baseUrl, '/api/v1/presets', { name: 'X', kind: 'text', modelId: 'x' });
  assert.equal(invalidKind.status, 400);

  const presetId = recipe.presetId as string;
  const del = await api<any>(srv.baseUrl, `/api/v1/presets/${presetId}`, { method: 'DELETE' });
  assert.equal(del.status, 200);
  assert.equal(del.body.data.deleted, true);
  const delMissing = await api<any>(srv.baseUrl, `/api/v1/presets/${presetId}`, { method: 'DELETE' });
  assert.equal(delMissing.status, 404);
  const listAfter = await api<any[]>(srv.baseUrl, '/api/v1/presets');
  assert.equal(listAfter.body.data?.length, 1);
});

test('melhorar prompt sem LLM/chave: template determinístico por tipo + validação', async () => {
  const image = await postJson<any>(srv.baseUrl, '/api/v1/llm/enhance', { kind: 'image', prompt: 'xícara de café na mesa' });
  assert.equal(image.status, 200, JSON.stringify(image.body));
  assert.equal(image.body.data.mode, 'template');
  assert.ok(image.body.data.enhanced.startsWith('xícara de café na mesa, highly detailed'));
  assert.ok(image.body.data.enhanced.includes('cinematic lighting'));

  const video = await postJson<any>(srv.baseUrl, '/api/v1/llm/enhance', { kind: 'video', prompt: 'cabana na neve' });
  assert.equal(video.body.data.mode, 'template');
  assert.ok(video.body.data.enhanced.includes('smooth camera movement'));

  const audio = await postJson<any>(srv.baseUrl, '/api/v1/llm/enhance', { kind: 'audio', prompt: 'Olá bem vindo ao estúdio ... hoje vamos criar uma narração. Segunda frase! Terceira frase? Quarta frase.' });
  assert.equal(audio.body.data.mode, 'template');
  assert.ok(audio.body.data.enhanced.endsWith('.'));
  assert.ok(audio.body.data.enhanced.includes('…'));
  assert.ok(audio.body.data.enhanced.includes('\n\n'));

  const bad = await postJson<any>(srv.baseUrl, '/api/v1/llm/enhance', { kind: 'image', prompt: '' });
  assert.equal(bad.status, 400);
  const badKind = await postJson<any>(srv.baseUrl, '/api/v1/llm/enhance', { kind: 'texto', prompt: 'oi' });
  assert.equal(badKind.status, 400);

  assert.equal(cleanEnhancedText('```\nPrompt: "a cat, cinematic"\n```'), 'a cat, cinematic');
  assert.ok(templateEnhance('audio', 'texto sem ponto').endsWith('.'));
});

test('Auto-Tune: sugestões coerentes com o hardware (VRAM/RAM/CPU)', async () => {
  const res = await api<any>(srv.baseUrl, '/api/v1/engine/autotune');
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const data = res.body.data;
  assert.equal(data.hardware.vramBudgetGb, env.RUNTIME_GPU_VRAM_GB);
  assert.ok(data.hardware.ramTotalGb > 0);
  assert.ok(data.hardware.cpuCores >= 1);
  assert.equal(data.suggestions.videoResolution, '480p');
  assert.ok(['auto', '8', '4'].includes(data.suggestions.quantization));
  assert.ok(data.suggestions.videoDurationSec === 2 || data.suggestions.videoDurationSec === 4);
  assert.ok(typeof data.note === 'string' && data.note.length > 10);
});
