import crypto from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { env } from '../../config/env.ts';
import { ApiError } from '../../exceptions/ApiError.ts';
import { storageRoot } from '../../helpers/paths.ts';

// ============================================================================
// LicenseService — licença offline self-hosted (Ed25519), Fase 4.
//   • formato da chave:  EL1.<payloadBase64Url>.<assinaturaBase64Url>
//     onde a assinatura Ed25519 cobre os bytes "EL1.<payloadBase64Url>";
//   • payload: { v:1, id, holder, plan: 'trial'|'pro'|'team', issuedAt,
//     expiresAt?, machine?, features? };
//   • a chave pública padrão fica embutida aqui (LICENSE_PUBLIC_KEY no .env
//     pode sobrescrever); a chave PRIVADA nunca vai para o repositório
//     (scripts/license-keygen.mjs grava em storage/keys/, gitignored);
//   • a licença ativada fica em storage/license.json (fora do db.json);
//   • `LICENSE_ENFORCEMENT` (off|warn|strict): nesta fase é informativo
//     (off) — nenhum recurso é bloqueado; a UI mostra status e ativação.
// ============================================================================

export const LICENSE_PREFIX = 'EL1';

/** Chave pública Ed25519 padrão (SPKI PEM) — sobrescreva com LICENSE_PUBLIC_KEY se gerar outro par. */
export const DEFAULT_LICENSE_PUBLIC_KEY = [
  '-----BEGIN PUBLIC KEY-----',
  'MCowBQYDK2VwAyEA4RppCuSFuKry7TU96kwq84SafPq/w+E5qnlWFHG9B9g=',
  '-----END PUBLIC KEY-----',
  '',
].join('\n');

export const LICENSE_PLANS = ['trial', 'pro', 'team'] as const;
export type LicensePlan = (typeof LICENSE_PLANS)[number];

const licensePayloadSchema = z
  .object({
    v: z.literal(1),
    id: z.string().trim().min(1).max(80),
    holder: z.string().trim().min(1).max(120),
    plan: z.enum(LICENSE_PLANS),
    issuedAt: z.string().min(10).max(40),
    expiresAt: z.string().min(10).max(40).nullable().optional(),
    machine: z.string().min(4).max(40).nullable().optional(),
    features: z.array(z.string().min(1).max(40)).max(30).optional(),
  })
  .strict();

export type LicensePayload = z.infer<typeof licensePayloadSchema>;

export type LicenseStatusName = 'unlicensed' | 'active' | 'trial' | 'expired' | 'invalid';

export interface LicenseStatus {
  status: LicenseStatusName;
  plan: LicensePlan | null;
  holder: string | null;
  licenseId: string | null;
  issuedAt: string | null;
  expiresAt: string | null;
  daysLeft: number | null;
  features: string[];
  machineBound: boolean;
  machineFingerprint: string;
  enforcement: 'off' | 'warn' | 'strict';
  reason: string | null;
  message: string;
}

export interface VerifiedLicense {
  ok: true;
  payload: LicensePayload;
  status: 'active' | 'trial';
  daysLeft: number | null;
}

export interface FailedLicense {
  ok: false;
  reason: 'format' | 'signature' | 'schema' | 'machine' | 'expired';
  message: string;
}

interface StoredLicense {
  version: 1;
  key: string;
  activatedAt: string;
}

let cachedFingerprint: string | null = null;

/** Impressão digital estável da máquina (16 hex em 4 grupos) usada para vincular licenças. */
export function machineFingerprint(): string {
  if (cachedFingerprint) return cachedFingerprint;
  const cpus = os.cpus();
  const material = [os.hostname(), os.platform(), os.arch(), cpus[0]?.model ?? 'cpu'].join('|');
  const hash = crypto.createHash('sha256').update(material).digest('hex').slice(0, 16).toUpperCase();
  cachedFingerprint = hash.replace(/(.{4})(?=.)/g, '$1-');
  return cachedFingerprint;
}

export function licenseFilePath(): string {
  return path.join(storageRoot(), 'license.json');
}

export function licensePublicKeyPem(): string {
  const custom = (env.LICENSE_PUBLIC_KEY ?? '').trim();
  if (!custom) return DEFAULT_LICENSE_PUBLIC_KEY;
  return custom.replace(/\\n/g, '\n').replace(/\r/g, '');
}

function decodeBase64Url(value: string): Buffer {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) throw new Error('base64url inválido');
  return Buffer.from(value.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
}

/**
 * Verifica uma chave de licença offline (formato, assinatura Ed25519, schema,
 * vínculo de máquina e validade). Função pura — usada pela API e pelos testes.
 */
export function verifyLicenseKey(
  key: string,
  options: { publicKeyPem: string; fingerprint: string; nowMs?: number },
): VerifiedLicense | FailedLicense {
  const trimmed = String(key ?? '').trim();
  const parts = trimmed.split('.');
  if (parts.length !== 3 || parts[0] !== LICENSE_PREFIX || !parts[1] || !parts[2]) {
    return { ok: false, reason: 'format', message: `Formato de licença inválido: use a chave no formato ${LICENSE_PREFIX}.<dados>.<assinatura>.` };
  }
  const [, payloadPart, signaturePart] = parts as [string, string, string];
  let payloadJson: string;
  let signature: Buffer;
  try {
    payloadJson = decodeBase64Url(payloadPart).toString('utf-8');
    signature = decodeBase64Url(signaturePart);
  } catch {
    return { ok: false, reason: 'format', message: 'Licença inválida: não foi possível decodificar o conteúdo.' };
  }
  let publicKey: crypto.KeyObject;
  try {
    publicKey = crypto.createPublicKey(options.publicKeyPem);
  } catch {
    return { ok: false, reason: 'signature', message: 'A chave pública de licença configurada (LICENSE_PUBLIC_KEY) é inválida.' };
  }
  let signatureOk = false;
  try {
    signatureOk = crypto.verify(null, Buffer.from(`${LICENSE_PREFIX}.${payloadPart}`, 'utf-8'), publicKey, signature);
  } catch {
    signatureOk = false;
  }
  if (!signatureOk) {
    return { ok: false, reason: 'signature', message: 'Assinatura da licença inválida — a chave não foi emitida para esta chave pública (ou foi alterada).' };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(payloadJson);
  } catch {
    return { ok: false, reason: 'schema', message: 'Licença inválida: conteúdo não é um JSON válido.' };
  }
  const parsed = licensePayloadSchema.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, reason: 'schema', message: `Licença inválida: ${parsed.error.issues[0]?.message ?? 'dados fora do formato esperado'}.` };
  }
  const payload = parsed.data;
  const issuedMs = Date.parse(payload.issuedAt);
  if (!Number.isFinite(issuedMs)) {
    return { ok: false, reason: 'schema', message: 'Licença inválida: data de emissão (issuedAt) não reconhecida.' };
  }
  const nowMs = options.nowMs ?? Date.now();
  if (payload.machine && payload.machine.trim().toUpperCase() !== options.fingerprint.toUpperCase()) {
    return {
      ok: false,
      reason: 'machine',
      message: `Esta licença está vinculada a outra máquina (${payload.machine}). Gere uma licença para a impressão digital ${options.fingerprint}.`,
    };
  }
  let daysLeft: number | null = null;
  if (payload.expiresAt) {
    const expiresMs = Date.parse(payload.expiresAt);
    if (!Number.isFinite(expiresMs)) {
      return { ok: false, reason: 'schema', message: 'Licença inválida: data de expiração (expiresAt) não reconhecida.' };
    }
    if (nowMs > expiresMs) {
      return { ok: false, reason: 'expired', message: `Licença expirada em ${payload.expiresAt}. Renove para continuar.` };
    }
    daysLeft = Math.max(0, Math.ceil((expiresMs - nowMs) / 86_400_000));
  }
  return { ok: true, payload, status: payload.plan === 'trial' ? 'trial' : 'active', daysLeft };
}

function readStoredLicense(): StoredLicense | null {
  const file = licenseFilePath();
  if (!existsSync(file)) return null;
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf-8')) as Partial<StoredLicense>;
    return typeof parsed.key === 'string' && parsed.key.trim() ? { version: 1, key: parsed.key.trim(), activatedAt: typeof parsed.activatedAt === 'string' ? parsed.activatedAt : new Date().toISOString() } : null;
  } catch {
    return null;
  }
}

function writeStoredLicense(key: string): void {
  const file = licenseFilePath();
  mkdirSync(path.dirname(file), { recursive: true });
  const data: StoredLicense = { version: 1, key, activatedAt: new Date().toISOString() };
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: 'utf-8', mode: 0o600 });
  renameSync(tmp, file);
}

const ENFORCEMENT_NOTE: Record<'off' | 'warn' | 'strict', string> = {
  off: 'Modo desenvolvimento (LICENSE_ENFORCEMENT=off): nenhum recurso é bloqueado sem licença.',
  warn: 'Aviso (LICENSE_ENFORCEMENT=warn): sem licença válida a API apenas registra avisos.',
  strict: 'Exigência estrita (LICENSE_ENFORCEMENT=strict): na distribuição, recursos podem exigir licença válida.',
};

export default class LicenseService {
  static fingerprint(): string {
    return machineFingerprint();
  }

  static status(): LicenseStatus {
    const fingerprint = machineFingerprint();
    const enforcement = env.LICENSE_ENFORCEMENT;
    const base = {
      machineFingerprint: fingerprint,
      enforcement,
      plan: null,
      holder: null,
      licenseId: null,
      issuedAt: null,
      expiresAt: null,
      daysLeft: null,
      features: [] as string[],
      machineBound: false,
      reason: null as string | null,
    };
    const stored = readStoredLicense();
    if (!stored) {
      return {
        ...base,
        status: 'unlicensed',
        message: `Sem licença ativada. ${ENFORCEMENT_NOTE[enforcement]} Ative uma licença Ed25519 offline em Configurações → Licença (impressão digital desta máquina: ${fingerprint}).`,
      };
    }
    const verified = verifyLicenseKey(stored.key, { publicKeyPem: licensePublicKeyPem(), fingerprint });
    if (!verified.ok) {
      const expired = verified.reason === 'expired';
      return {
        ...base,
        status: expired ? 'expired' : 'invalid',
        reason: verified.reason,
        message: `${verified.message} ${ENFORCEMENT_NOTE[enforcement]}`,
      };
    }
    const payload = verified.payload;
    const bound = Boolean(payload.machine);
    const validity = payload.expiresAt ? `válida até ${payload.expiresAt}${verified.daysLeft !== null ? ` (${verified.daysLeft} dia(s))` : ''}` : 'sem expiração';
    return {
      ...base,
      status: verified.status,
      plan: payload.plan,
      holder: payload.holder,
      licenseId: payload.id,
      issuedAt: payload.issuedAt,
      expiresAt: payload.expiresAt ?? null,
      daysLeft: verified.daysLeft,
      features: payload.features ?? [],
      machineBound: bound,
      message: `Licença ${verified.status === 'trial' ? 'de avaliação (trial)' : 'ativa'} para ${payload.holder} — ${validity}. ${ENFORCEMENT_NOTE[enforcement]}`,
    };
  }

  static activate(payload: unknown): LicenseStatus {
    const key = typeof payload === 'object' && payload !== null && typeof (payload as { key?: unknown }).key === 'string' ? (payload as { key: string }).key.trim() : '';
    if (key.length < 20 || key.length > 8000) {
      throw ApiError.badRequest('Cole uma chave de licença válida (formato EL1.<dados>.<assinatura>).', 'LICENSE_INVALID');
    }
    const fingerprint = machineFingerprint();
    const verified = verifyLicenseKey(key, { publicKeyPem: licensePublicKeyPem(), fingerprint });
    if (!verified.ok) {
      throw new ApiError(400, 'LICENSE_INVALID', verified.message, { reason: verified.reason });
    }
    writeStoredLicense(key);
    return LicenseService.status();
  }

  static remove(): LicenseStatus {
    rmSync(licenseFilePath(), { force: true });
    return LicenseService.status();
  }
}
