#!/usr/bin/env node
// Emite (assina) uma licença offline Ed25519 do Estúdio Local.
//
// Uso (na pasta API/):
//   node scripts/license-sign.mjs --key storage/keys/license-private.pem \
//        --holder "Nome do cliente" --plan pro [--days 365] \
//        [--machine XXXX-XXXX-XXXX-XXXX] [--features editor,projetos] \
//        [--id LIC-0001] [--out licenca.txt]
//
// --plan: trial | pro | team. --days 0 = sem expiração (padrão 365).
// --machine: vincula à impressão digital mostrada em Configurações → Licença
// (ou GET /api/v1/license). Sem --machine a licença vale em qualquer máquina.
// A chave emitida (formato EL1.<dados>.<assinatura>) é impressa no terminal.
import crypto from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';

function fail(message) {
  console.error(message);
  process.exit(1);
}

const args = process.argv.slice(2);
const options = {};
for (let i = 0; i < args.length; i += 1) {
  const token = args[i];
  if (!token.startsWith('--')) continue;
  const name = token.slice(2);
  const value = args[i + 1] && !args[i + 1].startsWith('--') ? args[++i] : 'true';
  options[name] = value;
}
const keyPath = options.key || process.env.LICENSE_PRIVATE_KEY_FILE || 'storage/keys/license-private.pem';
if (!options.holder) fail('Informe --holder "Nome do cliente".');
const plan = options.plan || 'pro';
if (!['trial', 'pro', 'team'].includes(plan)) fail('--plan deve ser trial, pro ou team.');
const days = options.days === undefined ? 365 : Number(options.days);
if (!Number.isFinite(days) || days < 0) fail('--days deve ser um número >= 0 (0 = sem expiração).');

let privateKey;
try {
  privateKey = crypto.createPrivateKey(readFileSync(keyPath, 'utf-8'));
} catch (error) {
  fail(`Não foi possível ler a chave privada em ${keyPath}: ${error.message}. Rode scripts/license-keygen.mjs antes.`);
}

const now = new Date();
const payload = {
  v: 1,
  id: options.id || `LIC-${now.getTime().toString(36).toUpperCase()}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`,
  holder: String(options.holder).trim(),
  plan,
  issuedAt: now.toISOString(),
  expiresAt: days > 0 ? new Date(now.getTime() + days * 86_400_000).toISOString() : null,
  machine: options.machine ? String(options.machine).trim().toUpperCase() : null,
  ...(options.features ? { features: String(options.features).split(',').map((f) => f.trim()).filter(Boolean) } : {}),
};
const payloadPart = Buffer.from(JSON.stringify(payload), 'utf-8').toString('base64url');
const signingInput = Buffer.from(`EL1.${payloadPart}`, 'utf-8');
const signaturePart = crypto.sign(null, signingInput, privateKey).toString('base64url');
const licenseKey = `EL1.${payloadPart}.${signaturePart}`;

if (options.out) {
  writeFileSync(options.out, `${licenseKey}\n`, 'utf-8');
  console.log(`Licença gravada em ${options.out}`);
}
console.log(JSON.stringify({ id: payload.id, holder: payload.holder, plan, issuedAt: payload.issuedAt, expiresAt: payload.expiresAt, machine: payload.machine }, null, 2));
console.log('\nChave de licença (cole em Configurações → Licença):\n');
console.log(licenseKey);
