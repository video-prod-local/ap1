import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { env } from '../../src/config/env.ts';
import { api, startTestServer } from '../helpers.ts';
import type { TestServer } from '../helpers.ts';

/* eslint-disable @typescript-eslint/no-explicit-any */

let srv: TestServer;
let tempRoot = '';
const previousEnv: Record<string, unknown> = {};

function setEnv(key: string, value: unknown): void {
  if (!(key in previousEnv)) previousEnv[key] = (env as unknown as Record<string, unknown>)[key];
  (env as unknown as Record<string, unknown>)[key] = value;
}

before(async () => {
  tempRoot = mkdtempSync(path.join(os.tmpdir(), 'estudio-front-dist-'));
  mkdirSync(path.join(tempRoot, 'assets'), { recursive: true });
  writeFileSync(path.join(tempRoot, 'index.html'), '<!doctype html><html><body><div id="root">Estudio Local SPA</div></body></html>', 'utf-8');
  writeFileSync(path.join(tempRoot, 'assets', 'app.js'), "console.log('estudio-front-ok');", 'utf-8');
  setEnv('SERVE_FRONT', true);
  setEnv('FRONT_DIST_DIR', tempRoot);
  srv = await startTestServer();
});

after(async () => {
  await srv.close();
  for (const [key, value] of Object.entries(previousEnv)) {
    (env as unknown as Record<string, unknown>)[key] = value;
  }
  rmSync(tempRoot, { recursive: true, force: true });
});

test('SERVE_FRONT: API serve o FRONT compilado (index, assets e fallback da SPA) sem atrapalhar /api e /files', async () => {
  const root = await fetch(`${srv.baseUrl}/`);
  assert.equal(root.status, 200);
  assert.ok((root.headers.get('content-type') ?? '').includes('text/html'));
  assert.ok((await root.text()).includes('Estudio Local SPA'));

  const asset = await fetch(`${srv.baseUrl}/assets/app.js`);
  assert.equal(asset.status, 200);
  assert.ok((await asset.text()).includes('estudio-front-ok'));

  // Rota da SPA (ex.: /editor/123, /projects) cai no index.html
  const spa = await fetch(`${srv.baseUrl}/projects/abc`);
  assert.equal(spa.status, 200);
  assert.ok((await spa.text()).includes('Estudio Local SPA'));

  // /api e /files continuam com o comportamento normal (404 JSON)
  const apiMissing = await api<any>(srv.baseUrl, '/api/v1/rota-que-nao-existe');
  assert.equal(apiMissing.status, 404);
  assert.equal(apiMissing.body.code, 'NOT_FOUND');

  const filesMissing = await fetch(`${srv.baseUrl}/files/assets/local/nao/existe.png`);
  assert.equal(filesMissing.status, 404);
  assert.equal(((await filesMissing.json()) as any).code, 'NOT_FOUND');

  // POST em rota desconhecida não vira HTML (cai no 404 JSON)
  const postUnknown = await fetch(`${srv.baseUrl}/qualquer-rota`, { method: 'POST' });
  assert.equal(postUnknown.status, 404);
  assert.equal(((await postUnknown.json()) as any).code, 'NOT_FOUND');

  // Health continua funcionando
  const health = await api<any>(srv.baseUrl, '/api/v1/health');
  assert.equal(health.status, 200);
  assert.equal(health.body.data?.status, 'ok');
});
