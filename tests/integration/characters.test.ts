import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { api, postJson, startTestServer, TINY_PNG } from '../helpers.ts';
import type { TestServer } from '../helpers.ts';

/* eslint-disable @typescript-eslint/no-explicit-any */

let srv: TestServer;

before(async () => {
  srv = await startTestServer();
});

after(async () => {
  await srv.close();
});

test('biblioteca global de personagens: criar, listar, validar referências, atualizar e excluir', async () => {
  const initial = await api<any>(srv.baseUrl, '/api/v1/characters');
  assert.equal(initial.status, 200);
  assert.deepEqual(initial.body.data.items, []);

  const invalid = await postJson<any>(srv.baseUrl, '/api/v1/characters', { name: '   ' });
  assert.equal(invalid.status, 400);
  const unknownRef = await postJson<any>(srv.baseUrl, '/api/v1/characters', { name: 'Marina', refAssetIds: ['nao-existe'] });
  assert.equal(unknownRef.status, 404);

  const form = new FormData();
  form.append('file', new Blob([TINY_PNG], { type: 'image/png' }), 'marina.png');
  const uploaded = await fetch(`${srv.baseUrl}/api/v1/assets`, { method: 'POST', body: form });
  const asset = ((await uploaded.json()) as any).data;

  const created = await postJson<any>(srv.baseUrl, '/api/v1/characters', {
    name: 'Marina',
    description: 'Jovem de 28 anos, cabelo cacheado, jaqueta jeans.',
    refAssetIds: [asset.assetId],
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const maria = created.body.data;
  assert.equal(maria.name, 'Marina');
  assert.deepEqual(maria.refAssetIds, [asset.assetId]);
  assert.ok(maria.characterId);

  const second = await postJson<any>(srv.baseUrl, '/api/v1/characters', { name: 'Bruno', description: 'Apresentador de óculos.' });
  assert.equal(second.status, 201);

  const list = await api<any>(srv.baseUrl, '/api/v1/characters');
  assert.equal(list.body.data.items.length, 2);
  assert.deepEqual(
    (list.body.data.items as any[]).map((item) => item.name),
    ['Bruno', 'Marina'],
  );

  const updated = await api<any>(srv.baseUrl, `/api/v1/characters/${maria.characterId}`, {
    method: 'PATCH',
    body: JSON.stringify({ description: 'Jovem de 29 anos, cabelo cacheado, casaco vermelho.' }),
  });
  assert.equal(updated.status, 200, JSON.stringify(updated.body));
  assert.equal(updated.body.data.description, 'Jovem de 29 anos, cabelo cacheado, casaco vermelho.');
  assert.equal(updated.body.data.version, 2);
  assert.equal(updated.body.data.name, 'Marina');

  const updateMissing = await api<any>(srv.baseUrl, '/api/v1/characters/nao-existe', { method: 'PATCH', body: JSON.stringify({ name: 'X' }) });
  assert.equal(updateMissing.status, 404);

  const removed = await api<any>(srv.baseUrl, `/api/v1/characters/${maria.characterId}`, { method: 'DELETE' });
  assert.equal(removed.status, 200);
  assert.equal(removed.body.data.deleted, true);
  const removedAgain = await api<any>(srv.baseUrl, `/api/v1/characters/${maria.characterId}`, { method: 'DELETE' });
  assert.equal(removedAgain.status, 404);
  const listAfter = await api<any>(srv.baseUrl, '/api/v1/characters');
  assert.equal(listAfter.body.data.items.length, 1);
  assert.equal(listAfter.body.data.items[0].name, 'Bruno');
});
