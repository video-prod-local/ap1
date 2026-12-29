import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { env } from '../../src/config/env.ts';
import { api, postJson, startTestServer } from '../helpers.ts';
import type { TestServer } from '../helpers.ts';

/* eslint-disable @typescript-eslint/no-explicit-any */

const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
const publicPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
const otherKeys = crypto.generateKeyPairSync('ed25519');

let srv: TestServer;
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

function signLicense(payload: Record<string, unknown>, key: crypto.KeyObject = privateKey): string {
  const payloadPart = Buffer.from(JSON.stringify(payload), 'utf-8').toString('base64url');
  const signature = crypto.sign(null, Buffer.from(`EL1.${payloadPart}`, 'utf-8'), key).toString('base64url');
  return `EL1.${payloadPart}.${signature}`;
}

function basePayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const now = Date.now();
  return {
    v: 1,
    id: 'LIC-TESTE-1',
    holder: 'Cliente Teste',
    plan: 'pro',
    issuedAt: new Date(now - 60_000).toISOString(),
    expiresAt: new Date(now + 30 * 86_400_000).toISOString(),
    machine: null,
    ...overrides,
  };
}

before(async () => {
  setEnv('LICENSE_PUBLIC_KEY', publicPem);
  setEnv('LICENSE_ENFORCEMENT', 'off');
  srv = await startTestServer();
});

after(async () => {
  await srv.close();
  restoreEnv();
});

test('licença: sem licença → unlicensed (modo desenvolvimento, sem bloqueio) com impressão digital', async () => {
  const res = await api<any>(srv.baseUrl, '/api/v1/license');
  assert.equal(res.status, 200);
  const data = res.body.data;
  assert.equal(data.status, 'unlicensed');
  assert.equal(data.enforcement, 'off');
  assert.equal(data.plan, null);
  assert.match(data.machineFingerprint, /^[0-9A-F]{4}(-[0-9A-F]{4}){3}$/);
  assert.ok(String(data.message).includes('Sem licença'));
});

test('licença: ativar válida (pro vinculada à máquina), estado persistido e remoção', async () => {
  const status = (await api<any>(srv.baseUrl, '/api/v1/license')).body.data;
  const fingerprint = status.machineFingerprint as string;
  const key = signLicense(basePayload({ id: 'LIC-PRO-1', holder: 'Maria da Silva', machine: fingerprint, features: ['editor', 'projetos'] }));

  const activated = await postJson<any>(srv.baseUrl, '/api/v1/license/activate', { key });
  assert.equal(activated.status, 200, JSON.stringify(activated.body));
  const data = activated.body.data;
  assert.equal(data.status, 'active');
  assert.equal(data.plan, 'pro');
  assert.equal(data.holder, 'Maria da Silva');
  assert.equal(data.licenseId, 'LIC-PRO-1');
  assert.equal(data.machineBound, true);
  assert.equal(data.daysLeft, 30);
  assert.deepEqual(data.features, ['editor', 'projetos']);
  assert.equal(data.reason, null);

  // Persistido em storage/license.json (fora do db.json)
  const licenseFile = path.join(env.STORAGE_DIR, 'license.json');
  assert.ok(existsSync(licenseFile), 'license.json deve existir no storage');
  const persisted = JSON.parse((await import('node:fs')).readFileSync(licenseFile, 'utf-8')) as any;
  assert.equal(persisted.key, key);

  // GET reflete a licença ativa
  const got = await api<any>(srv.baseUrl, '/api/v1/license');
  assert.equal(got.body.data.status, 'active');
  assert.equal(got.body.data.licenseId, 'LIC-PRO-1');

  // Remover volta para unlicensed
  const removed = await api<any>(srv.baseUrl, '/api/v1/license', { method: 'DELETE' });
  assert.equal(removed.status, 200);
  assert.equal(removed.body.data.status, 'unlicensed');
  assert.equal(existsSync(licenseFile), false);

  // Trial sem vínculo de máquina
  const trial = signLicense(basePayload({ id: 'LIC-TRIAL-1', holder: 'Avaliação', plan: 'trial', expiresAt: new Date(Date.now() + 10 * 86_400_000).toISOString(), machine: null }));
  const trialRes = await postJson<any>(srv.baseUrl, '/api/v1/license/activate', { key: trial });
  assert.equal(trialRes.status, 200, JSON.stringify(trialRes.body));
  assert.equal(trialRes.body.data.status, 'trial');
  assert.equal(trialRes.body.data.plan, 'trial');
  assert.equal(trialRes.body.data.daysLeft, 10);
  assert.equal(trialRes.body.data.machineBound, false);
  assert.equal(trialRes.body.data.licenseId, 'LIC-TRIAL-1');
  await api<any>(srv.baseUrl, '/api/v1/license', { method: 'DELETE' });
});

test('licença: rejeita formato inválido, assinatura de outra chave, payload adulterado, máquina diferente e licença expirada', async () => {
  const fingerprint = ((await api<any>(srv.baseUrl, '/api/v1/license')).body.data.machineFingerprint as string);

  const empty = await postJson<any>(srv.baseUrl, '/api/v1/license/activate', {});
  assert.equal(empty.status, 400);
  assert.equal(empty.body.code, 'LICENSE_INVALID');

  const badFormat = await postJson<any>(srv.baseUrl, '/api/v1/license/activate', { key: 'isto-nao-e-uma-licenca-valida-123456' });
  assert.equal(badFormat.status, 400);
  assert.equal(badFormat.body.code, 'LICENSE_INVALID');

  const otherKey = await postJson<any>(srv.baseUrl, '/api/v1/license/activate', { key: signLicense(basePayload(), otherKeys.privateKey) });
  assert.equal(otherKey.status, 400);
  assert.equal(otherKey.body.code, 'LICENSE_INVALID');
  assert.equal((otherKey.body.errors as any)?.reason, 'signature');

  const valid = signLicense(basePayload());
  const [prefix, , signaturePart] = valid.split('.') as [string, string, string];
  const tamperedPayload = Buffer.from(JSON.stringify(basePayload({ holder: 'Outro Nome' })), 'utf-8').toString('base64url');
  const tampered = await postJson<any>(srv.baseUrl, '/api/v1/license/activate', { key: `${prefix}.${tamperedPayload}.${signaturePart}` });
  assert.equal(tampered.status, 400);
  assert.equal(tampered.body.code, 'LICENSE_INVALID');
  assert.equal((tampered.body.errors as any)?.reason, 'signature');

  const wrongMachine = await postJson<any>(srv.baseUrl, '/api/v1/license/activate', { key: signLicense(basePayload({ machine: '0000-0000-0000-0000' })) });
  assert.equal(wrongMachine.status, 400);
  assert.equal(wrongMachine.body.code, 'LICENSE_INVALID');
  assert.equal((wrongMachine.body.errors as any)?.reason, 'machine');
  assert.ok(String(wrongMachine.body.message).includes(fingerprint));

  const expired = await postJson<any>(srv.baseUrl, '/api/v1/license/activate', {
    key: signLicense(basePayload({ issuedAt: new Date(Date.now() - 40 * 86_400_000).toISOString(), expiresAt: new Date(Date.now() - 86_400_000).toISOString() })),
  });
  assert.equal(expired.status, 400);
  assert.equal(expired.body.code, 'LICENSE_INVALID');
  assert.equal((expired.body.errors as any)?.reason, 'expired');

  // Nenhuma ativação inválida deixou licença salva
  const status = await api<any>(srv.baseUrl, '/api/v1/license');
  assert.equal(status.body.data.status, 'unlicensed');
});

test('licença: verifyLicenseKey direto (expiração com relógio injetado, sem expiração e schema inválido)', async () => {
  const { verifyLicenseKey } = await import('../../src/modules/license/licenseService.ts');
  const nowMs = Date.UTC(2026, 0, 15, 12, 0, 0);
  const key = signLicense({ v: 1, id: 'L1', holder: 'Teste', plan: 'team', issuedAt: new Date(nowMs - 1000).toISOString(), expiresAt: new Date(nowMs + 5 * 86_400_000).toISOString(), machine: null });
  const ok = verifyLicenseKey(key, { publicKeyPem: publicPem, fingerprint: 'AAAA-BBBB-CCCC-DDDD', nowMs });
  assert.equal(ok.ok, true);
  if (ok.ok) {
    assert.equal(ok.status, 'active');
    assert.equal(ok.payload.plan, 'team');
    assert.equal(ok.daysLeft, 5);
  }
  const afterExpiry = verifyLicenseKey(key, { publicKeyPem: publicPem, fingerprint: 'AAAA-BBBB-CCCC-DDDD', nowMs: nowMs + 6 * 86_400_000 });
  assert.equal(afterExpiry.ok, false);
  if (!afterExpiry.ok) assert.equal(afterExpiry.reason, 'expired');

  const forever = signLicense({ v: 1, id: 'L2', holder: 'Vitalício', plan: 'pro', issuedAt: new Date(nowMs).toISOString(), expiresAt: null });
  const foreverResult = verifyLicenseKey(forever, { publicKeyPem: publicPem, fingerprint: 'AAAA-BBBB-CCCC-DDDD', nowMs });
  assert.equal(foreverResult.ok, true);
  if (foreverResult.ok) {
    assert.equal(foreverResult.daysLeft, null);
    assert.equal(foreverResult.status, 'active');
  }

  const badSchema = signLicense({ v: 2, id: 'L3', holder: 'X', plan: 'pro', issuedAt: new Date(nowMs).toISOString() });
  const schemaResult = verifyLicenseKey(badSchema, { publicKeyPem: publicPem, fingerprint: 'AAAA-BBBB-CCCC-DDDD', nowMs });
  assert.equal(schemaResult.ok, false);
  if (!schemaResult.ok) assert.equal(schemaResult.reason, 'schema');
});
