#!/usr/bin/env node
// Gera um par de chaves Ed25519 para licenças offline do Estúdio Local.
//
// Uso (na pasta API/):
//   node scripts/license-keygen.mjs [caminho-da-chave-privada.pem]
//
// - A chave PRIVADA é gravada no caminho informado (padrão:
//   storage/keys/license-private.pem, dentro de storage/ que é gitignored) com
//   permissão restrita. NUNCA versione este arquivo.
// - A chave PÚBLICA é impressa no terminal: cole em LICENSE_PUBLIC_KEY no
//   API/.env (com \n literal em uma linha ou entre aspas) ou substitua
//   DEFAULT_LICENSE_PUBLIC_KEY em src/modules/license/licenseService.ts.
import crypto from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const target = process.argv[2] || path.join('storage', 'keys', 'license-private.pem');
if (existsSync(target) && !process.argv.includes('--force')) {
  console.error(`Já existe ${target}. Use --force para sobrescrever (isso invalida licenças emitidas com a chave antiga).`);
  process.exit(1);
}
const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
const publicPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
mkdirSync(path.dirname(target), { recursive: true });
writeFileSync(target, privatePem, { mode: 0o600 });

console.log('Chave privada gravada em:', target);
console.log('(gitignored — guarde em local seguro e nunca faça commit)');
console.log('\nChave pública (SPKI PEM):\n' + publicPem);
console.log('Para o API/.env (uma linha, com \\n literal):');
console.log(`LICENSE_PUBLIC_KEY="${publicPem.trim().replace(/\n/g, '\\n')}"`);
