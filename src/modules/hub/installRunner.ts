import { createHash } from 'node:crypto';
import { createWriteStream, existsSync, statSync } from 'node:fs';
import { mkdir, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { once } from 'node:events';
import { env } from '../../config/env.ts';
import { getModelById } from '../../catalog/loader.ts';
import type { InstallFileSpec, ModelSpec } from '../../catalog/schema.ts';
import { ApiError } from '../../exceptions/ApiError.ts';
import { hubBaseUrls, modelFilePath, modelsRoot } from '../../helpers/paths.ts';
import JobRepository from '../jobs/jobRepository.ts';
import ApiKeyStore from '../settings/apiKeyStore.ts';
import type { JobRecord } from '../../types/job.ts';

// ============================================================================
// installRunner — baixa os arquivos de um modelo direto de um repositório
// público (ex.: Hugging Face) para MODELS_DIR/<modelId>/, com progresso,
// retomada (.part + Range), verificação de tamanho/sha256 e cancelamento.
// É o ÚNICO ponto do app que acessa a internet — e só quando o usuário manda
// instalar um modelo. Nada é executado dos arquivos baixados aqui.
// ============================================================================

const RETRYABLE_CODES = new Set(['HUB_UNREACHABLE']);

function nowIso(): string {
  return new Date().toISOString();
}

function jobLog(jobId: string, level: 'info' | 'warn' | 'error', message: string): void {
  JobRepository.appendLog(jobId, { at: nowIso(), level, message });
}

function encodePathSegments(filePath: string): string {
  return filePath
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
}

export function hubFileUrl(baseUrl: string, model: ModelSpec, fileOrPath: InstallFileSpec | string): string {
  const install = model.install;
  if (!install) throw new Error('Modelo sem install spec');
  const base = baseUrl.replace(/\/+$/, '');
  let filePath: string;
  let repo = install.repo;
  let revisionRaw = install.revision || 'main';
  if (typeof fileOrPath === 'string') {
    filePath = fileOrPath;
  } else {
    // Arquivo pode vir de outro repositório público (ex.: motion adapter do AnimateDiff).
    filePath = fileOrPath.path;
    repo = fileOrPath.repo ?? repo;
    revisionRaw = fileOrPath.revision ?? revisionRaw;
  }
  const revision = encodeURIComponent(revisionRaw);
  return `${base}/${repo}/resolve/${revision}/${encodePathSegments(filePath)}?download=true`;
}

/**
 * Cabeçalho de autenticação opcional para downloads no Hugging Face quando o
 * usuário configurou um token em Configurações → Chaves de API (modelos gated).
 * Só envia o token para hosts huggingface.co (nunca para espelhos/outros hosts).
 */
export function hubAuthHeaders(baseUrl: string): Record<string, string> {
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    if (host !== 'huggingface.co' && !host.endsWith('.huggingface.co')) return {};
    const key = ApiKeyStore.getKey('huggingface');
    return key ? { Authorization: `Bearer ${key}` } : {};
  } catch {
    return {};
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function cancelled(jobId: string): boolean {
  return Boolean(JobRepository.getOneById(jobId)?.cancelRequested);
}

async function headSize(url: string, idleMs: number): Promise<number | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), idleMs);
  try {
    const response = await fetch(url, {
      method: 'HEAD',
      redirect: 'follow',
      signal: controller.signal,
      headers: { 'User-Agent': 'EstudioLocal/0.1 (download de modelo; uso local)', ...hubAuthHeaders(url) },
    });
    if (!response.ok) return null;
    const length = Number(response.headers.get('content-length') ?? '');
    return Number.isFinite(length) && length > 0 ? length : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

interface ResolvedFile extends InstallFileSpec {
  destPath: string;
  urlPath: string;
}

export async function runModelInstallJob(job: JobRecord): Promise<void> {
  const modelId = String(job.params['modelId'] ?? '');
  const model = getModelById(modelId);

  const finishFailed = (error: { code: string; message: string }): void => {
    const finishedAt = nowIso();
    const fresh = JobRepository.getOneById(job.jobId);
    if (RETRYABLE_CODES.has(error.code) && fresh && fresh.attempts < fresh.maxAttempts) {
      JobRepository.update(job.jobId, { status: 'queued', currentStep: 'Tentando novamente…', workerId: null, heartbeatAt: null, error: null });
      JobRepository.appendLog(job.jobId, { at: finishedAt, level: 'warn', message: `${error.code}: ${error.message} — nova tentativa será feita.` });
      return;
    }
    JobRepository.update(job.jobId, {
      status: 'failed',
      error,
      currentStep: 'Falhou',
      finishedAt,
      lockKey: null,
      workerId: null,
      heartbeatAt: null,
    });
    JobRepository.appendLog(job.jobId, { at: finishedAt, level: 'error', message: `${error.code}: ${error.message}` });
  };

  if (!model || !model.install) {
    finishFailed({ code: 'MODEL_NOT_FOUND', message: 'Modelo sem arquivos de instalação declarados no catálogo.' });
    return;
  }

  const install = model.install;
  const files: ResolvedFile[] = install.files.map((file) => ({
    ...file,
    urlPath: file.path,
    destPath: modelFilePath(modelId, file.dest ?? file.path),
  }));
  const baseUrls = hubBaseUrls();
  const totalFiles = files.length;
  const heartbeat = setInterval(() => {
    try {
      JobRepository.heartbeat(job.jobId);
    } catch {
      /* não interrompe o download por falha de heartbeat */
    }
  }, env.WORKER_HEARTBEAT_MS);

  try {
    JobRepository.update(job.jobId, { progress: 1, currentStep: 'Conectando ao repositório…' });
    jobLog(job.jobId, 'info', `Instalando "${model.name}" de ${install.repo} (${totalFiles} arquivo(s)).`);

    // Pré-voo: descobre tamanhos que o catálogo não declarou (só para a barra de progresso).
    const sizes: Array<number | null> = [];
    let lastSizeMs = 0;
    for (const file of files) {
      if (cancelled(job.jobId)) throw new Error('CANCELLED');
      if (file.sizeBytes) {
        sizes.push(file.sizeBytes);
        continue;
      }
      // Limita o número de HEADs (arquivos pequenos de config): no máximo 1 por 60 ms.
      const wait = Math.max(0, 60 - (Date.now() - lastSizeMs));
      if (wait > 0) await sleep(wait);
      lastSizeMs = Date.now();
      let size: number | null = null;
      for (const base of baseUrls) {
        size = await headSize(hubFileUrl(base, model, file), env.MODEL_HUB_CONNECT_TIMEOUT_MS);
        if (size !== null) break;
      }
      sizes.push(size);
    }
    const allKnown = sizes.every((size): size is number => typeof size === 'number' && size > 0);
    const totalBytes = allKnown ? (sizes as number[]).reduce((sum, size) => sum + size, 0) : null;

    let completedBytes = 0;
    let filesDone = 0;
    let lastProgressAt = 0;

    const reportProgress = (currentBytes: number, step: string, force = false): void => {
      const now = Date.now();
      if (!force && now - lastProgressAt < 300) return;
      lastProgressAt = now;
      let percent: number;
      if (allKnown && totalBytes) {
        percent = Math.floor(((completedBytes + currentBytes) / totalBytes) * 99);
      } else {
        const frac = filesDone / totalFiles;
        percent = Math.floor(frac * 99);
      }
      JobRepository.update(job.jobId, { progress: Math.max(1, Math.min(99, percent)), currentStep: step });
    };

    // Arquivos já completos (retomada / reinstalação parcial) contam direto.
    for (let index = 0; index < files.length; index++) {
      const file = files[index] as ResolvedFile;
      const expected = file.sizeBytes ?? sizes[index] ?? null;
      if (existsSync(file.destPath)) {
        const actual = statSync(file.destPath).size;
        if (actual > 0 && (expected === null || actual === expected)) {
          completedBytes += actual;
          filesDone++;
        }
      }
    }
    reportProgress(0, filesDone > 0 ? `Retomando instalação (${filesDone}/${totalFiles} já baixados)…` : 'Baixando arquivos…', true);

    for (let index = 0; index < files.length; index++) {
      if (cancelled(job.jobId)) throw new Error('CANCELLED');
      const file = files[index] as ResolvedFile;
      const expected = file.sizeBytes ?? sizes[index] ?? null;
      if (existsSync(file.destPath)) {
        const actual = statSync(file.destPath).size;
        if (actual > 0 && (expected === null || actual === expected)) continue;
      }

      await mkdir(path.dirname(file.destPath), { recursive: true });
      const partPath = `${file.destPath}.part`;
      let existing = existsSync(partPath) ? statSync(partPath).size : 0;
      if (expected !== null && existing > expected) {
        await rm(partPath, { force: true });
        existing = 0;
      }
      if (expected !== null && existing === expected && existing > 0) {
        // .part já estava completo (interrupção antes do rename) → valida e finaliza.
        await verifyAndFinalize(job.jobId, partPath, file.destPath, file, expected);
        completedBytes += existing;
        filesDone++;
        reportProgress(0, `Arquivo ${filesDone}/${totalFiles} concluído`, true);
        continue;
      }

      const displayName = path.basename(file.urlPath);
      let response: Response | null = null;
      const failures: string[] = [];
      for (const base of baseUrls) {
        const url = hubFileUrl(base, model, file);
        try {
          response = await fetchWithIdleTimeout(url, existing, env.MODEL_HUB_CONNECT_TIMEOUT_MS, job.jobId);
          if (!response) throw new Error('cancelado');
          if (response.status === 206 || response.status === 200 || response.status === 416) {
            if (response.status === 200 && existing > 0) existing = 0; // servidor ignorou Range → recomeça
            if (response.status === 416) {
              // .part já tem todo o conteúdo: trata como completo
              await response.body?.cancel().catch(() => undefined);
              response = null;
              break;
            }
            break;
          }
          failures.push(`${new URL(base).host}: HTTP ${response.status}`);
          await response.body?.cancel().catch(() => undefined);
          response = null;
        } catch (error) {
          if ((error as Error).message === 'CANCELLED') throw new Error('CANCELLED');
          failures.push(`${new URL(base).host}: ${(error as Error).message}`);
          response = null;
        }
      }

      if (!response) {
        if (failures.length === 0 && existing > 0) {
          // 416: .part já estava completo
          await verifyAndFinalize(job.jobId, partPath, file.destPath, file, expected);
          completedBytes += existing;
          filesDone++;
          continue;
        }
        throw new ApiError(502, 'HUB_UNREACHABLE', `Não foi possível baixar "${file.urlPath}" do repositório (${failures.join(' | ') || 'sem resposta'}).`);
      }

      const append = existing > 0 && response.status === 206;
      if (!append) existing = 0;
      const body = response.body;
      if (!body) throw new ApiError(502, 'HUB_UNREACHABLE', `Resposta vazia ao baixar "${file.urlPath}".`);

      const reader = body.getReader();
      const hash = file.sha256 && !append ? createHash('sha256') : null;
      const stream = createWriteStream(partPath, { flags: append ? 'a' : 'w' });
      let fileBytes = 0;
      let lastEmit = 0;
      try {
        // eslint-disable-next-line no-constant-condition
        while (true) {
          if (cancelled(job.jobId)) {
            await reader.cancel().catch(() => undefined);
            throw new Error('CANCELLED');
          }
          const { done, value } = await reader.read();
          if (done) break;
          if (!value) continue;
          fileBytes += value.length;
          hash?.update(value);
          if (!stream.write(value)) await once(stream, 'drain');
          const now = Date.now();
          if (now - lastEmit > 300) {
            lastEmit = now;
            const mb = ((existing + fileBytes) / (1024 * 1024)).toFixed(0);
            reportProgress(existing + fileBytes, `Baixando ${displayName} (${index + 1}/${totalFiles}) — ${mb} MB…`);
          }
        }
      } finally {
        stream.end();
        await once(stream, 'close').catch(() => undefined);
        reader.releaseLock();
      }

      const finalSize = existing + fileBytes;
      if (expected !== null && finalSize !== expected) {
        await rm(partPath, { force: true }).catch(() => undefined);
        throw new ApiError(502, 'MODEL_DOWNLOAD_FAILED', `Tamanho inesperado em "${displayName}": recebido ${finalSize} bytes, esperado ${expected}.`);
      }
      if (file.sha256) {
        let digest: string;
        if (hash) digest = hash.digest('hex');
        else digest = await sha256File(partPath);
        if (digest.toLowerCase() !== file.sha256.toLowerCase()) {
          await rm(partPath, { force: true }).catch(() => undefined);
          throw new ApiError(502, 'MODEL_FILE_HASH_MISMATCH', `Arquivo corrompido/incompleto: "${displayName}" não confere com o sha256 do catálogo.`);
        }
      }

      await rename(partPath, file.destPath).catch(async () => {
        // Windows: se o destino existir, remove antes de renomear.
        await rm(file.destPath, { force: true }).catch(() => undefined);
        await rename(partPath, file.destPath);
      });
      completedBytes += finalSize;
      filesDone++;
      reportProgress(0, `Arquivo ${filesDone}/${totalFiles} concluído (${displayName})`, true);
    }

    // Confirmação final: todos os arquivos existem e têm tamanho > 0.
    for (const file of files) {
      if (!existsSync(file.destPath) || statSync(file.destPath).size === 0) {
        throw new ApiError(502, 'MODEL_DOWNLOAD_FAILED', `Arquivo ausente após o download: ${file.dest}.`);
      }
    }

    const finishedAt = nowIso();
    JobRepository.update(job.jobId, {
      status: 'done',
      progress: 100,
      currentStep: `Modelo instalado (${totalFiles} arquivo(s))`,
      result: { modelId, files: totalFiles, bytes: completedBytes, localPath: path.join(env.MODELS_DIR, modelId) },
      finishedAt,
      lockKey: null,
      workerId: null,
      heartbeatAt: null,
      error: null,
    });
    JobRepository.appendLog(job.jobId, { at: finishedAt, level: 'info', message: `Modelo "${model.name}" instalado — ${(completedBytes / (1024 * 1024)).toFixed(0)} MB em ${env.MODELS_DIR}/${modelId}.` });
  } catch (error) {
    const finishedAt = nowIso();
    const cancelledErr = error instanceof Error && error.message === 'CANCELLED';
    if (cancelledErr || cancelled(job.jobId)) {
      JobRepository.update(job.jobId, { status: 'cancelled', currentStep: 'Cancelado', finishedAt, lockKey: null, workerId: null, heartbeatAt: null });
      JobRepository.appendLog(job.jobId, { at: finishedAt, level: 'warn', message: 'Download cancelado (arquivos parciais .part mantidos para retomar).' });
      return;
    }
    if (error instanceof ApiError) {
      finishFailed({ code: error.code, message: error.message });
    } else {
      console.error('[hub] erro inesperado no download:', error);
      finishFailed({ code: 'MODEL_DOWNLOAD_FAILED', message: error instanceof Error ? error.message : 'Falha inesperada no download do modelo.' });
    }
  } finally {
    clearInterval(heartbeat);
  }
}

async function sha256File(filePath: string): Promise<string> {
  const { createReadStream } = await import('node:fs');
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', reject);
  });
}

async function verifyAndFinalize(jobId: string, partPath: string, destPath: string, file: ResolvedFile, _expected: number | null): Promise<void> {
  if (file.sha256) {
    const digest = await sha256File(partPath);
    if (digest.toLowerCase() !== file.sha256.toLowerCase()) {
      await rm(partPath, { force: true }).catch(() => undefined);
      throw new ApiError(502, 'MODEL_FILE_HASH_MISMATCH', `Arquivo corrompido/incompleto: "${path.basename(file.urlPath)}" não confere com o sha256 do catálogo.`);
    }
  }
  if (existsSync(destPath)) await rm(destPath, { force: true }).catch(() => undefined);
  await rename(partPath, destPath);
  jobLog(jobId, 'info', `Arquivo finalizado a partir de .part: ${path.basename(destPath)}`);
}

/** GET com Range (retomada) e timeout de conexão inatividade; devolve null se cancelado. */
async function fetchWithIdleTimeout(url: string, existing: number, timeoutMs: number, jobId: string): Promise<Response | null> {
  if (cancelled(jobId)) throw new Error('CANCELLED');
  const controller = new AbortController();
  let abortReason: 'timeout' | 'cancelled' | null = null;
  const timer = setTimeout(() => {
    abortReason = 'timeout';
    controller.abort();
  }, env.MODEL_HUB_IDLE_TIMEOUT_MS || timeoutMs);
  const cancelPoll = setInterval(() => {
    if (cancelled(jobId) && !controller.signal.aborted) {
      abortReason = 'cancelled';
      controller.abort();
    }
  }, 300);
  try {
    const headers: Record<string, string> = { 'User-Agent': 'EstudioLocal/0.1 (download de modelo; uso local)', ...hubAuthHeaders(url) };
    if (existing > 0) headers['Range'] = `bytes=${existing}-`;
    const response = await fetch(url, { headers, redirect: 'follow', signal: controller.signal });
    // Mantém o timer vivo até o corpo terminar? O abort só afeta a conexão inicial;
    // o stream em si é monitorado pelo loop de leitura/cancelamento acima.
    clearTimeout(timer);
    clearInterval(cancelPoll);
    return response;
  } catch (error) {
    clearTimeout(timer);
    clearInterval(cancelPoll);
    if (abortReason === 'cancelled') throw new Error('CANCELLED');
    if (abortReason === 'timeout') throw new Error(`tempo esgotado (${Math.round((env.MODEL_HUB_IDLE_TIMEOUT_MS || timeoutMs) / 1000)}s)`);
    throw error;
  }
}

/** Remove a pasta de um modelo instalado; devolve bytes liberados. */
export async function removeModelFiles(modelId: string): Promise<{ removed: boolean; freedBytes: number }> {
  const safeId = modelId.replace(/[^a-zA-Z0-9._-]/g, '');
  if (safeId !== modelId || safeId.length === 0) throw new ApiError(400, 'VALIDATION_ERROR', 'Identificador de modelo inválido.');
  const dir = path.join(modelsRoot(), safeId);
  if (!existsSync(dir)) return { removed: false, freedBytes: 0 };
  const freedBytes = await directorySize(dir);
  await rm(dir, { recursive: true, force: true });
  return { removed: true, freedBytes };
}

async function directorySize(dir: string): Promise<number> {
  const { readdir, stat: statFile } = await import('node:fs/promises');
  let total = 0;
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) total += await directorySize(full);
    else {
      try {
        total += (await statFile(full)).size;
      } catch {
        /* arquivo removido durante a contagem */
      }
    }
  }
  return total;
}


