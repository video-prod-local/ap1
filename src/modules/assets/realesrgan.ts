import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { env } from '../../config/env.ts';

// ============================================================================
// Real-ESRGAN ncnn Vulkan (opcional) — upscale neural de IMAGENS.
// O binário e os modelos (.param/.bin) não vão para o repositório: aponte
// REALESRGAN_EXE para o executável (ex.: tools/realesrgan/realesrgan-ncnn-vulkan.exe
// do skill local-ai-video) e, se preciso, REALESRGAN_MODELS_DIR para a pasta
// models (padrão: <pasta do exe>/models). Sem exe/modelo configurado, o
// upscale usa ffmpeg/lanczos (fallback automático).
// ============================================================================

export interface RealesrganInfo {
  available: boolean;
  exe: string;
  modelsDir: string;
  model: string;
  reason: string | null;
}

export function getRealesrganInfo(): RealesrganInfo {
  const model = (env.REALESRGAN_MODEL || 'realesrgan-x4plus').trim();
  const exe = (env.REALESRGAN_EXE || '').trim();
  if (!exe) {
    return { available: false, exe: '', modelsDir: '', model, reason: 'REALESRGAN_EXE não configurado no API/.env (usando ffmpeg/lanczos).' };
  }
  if (!existsSync(exe)) {
    return { available: false, exe, modelsDir: '', model, reason: `Executável do Real-ESRGAN não encontrado em ${exe}.` };
  }
  const modelsDir = (env.REALESRGAN_MODELS_DIR || path.join(path.dirname(exe), 'models')).trim();
  const param = path.join(modelsDir, `${model}.param`);
  const bin = path.join(modelsDir, `${model}.bin`);
  if (!existsSync(param) || !existsSync(bin)) {
    return {
      available: false,
      exe,
      modelsDir,
      model,
      reason: `Modelo "${model}" não encontrado em ${modelsDir} (esperados ${model}.param e ${model}.bin).`,
    };
  }
  return { available: true, exe, modelsDir, model, reason: null };
}

export interface RunRealesrganOptions {
  inputPath: string;
  outputPath: string;
  scale: 2 | 3 | 4;
  model?: string;
  modelsDir?: string;
  exe?: string;
  timeoutMs?: number;
  shouldCancel?: () => Promise<boolean> | boolean;
}

export interface RunRealesrganResult {
  ok: boolean;
  code: number | null;
  cancelled: boolean;
  stderr: string;
}

/** Executa o realesrgan-ncnn-vulkan em uma imagem (spawn direto, sem shell). */
export function runRealesrgan(options: RunRealesrganOptions): Promise<RunRealesrganResult> {
  const info = getRealesrganInfo();
  const exe = options.exe ?? info.exe;
  const model = options.model ?? info.model;
  const modelsDir = options.modelsDir ?? info.modelsDir;
  const timeoutMs = options.timeoutMs ?? 300_000;
  return new Promise((resolve, reject) => {
    if (!exe || !existsSync(exe)) {
      reject(new Error('Executável do Real-ESRGAN não encontrado.'));
      return;
    }
    // A pasta de modelos precisa estar ao lado do executável OU ser informada em -m.
    const args = ['-i', options.inputPath, '-o', options.outputPath, '-n', model, '-s', String(options.scale)];
    if (modelsDir && path.resolve(modelsDir) !== path.resolve(path.dirname(exe), 'models')) {
      args.push('-m', modelsDir);
    }
    const child = spawn(exe, args, { windowsHide: true });
    let stderr = '';
    let settled = false;
    let cancelled = false;
    const finish = (result: RunRealesrganResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearInterval(cancelPoll);
      resolve(result);
    };
    const timer = setTimeout(() => {
      if (settled) return;
      child.kill('SIGKILL');
      stderr += '\n[realesrgan] timeout';
    }, timeoutMs);
    const cancelPoll = setInterval(() => {
      if (settled || cancelled || !options.shouldCancel) return;
      void Promise.resolve(options.shouldCancel())
        .then((should) => {
          if (should && !settled && !cancelled) {
            cancelled = true;
            child.kill('SIGKILL');
          }
        })
        .catch(() => undefined);
    }, 250);
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length < 8000) stderr += chunk.toString('utf-8');
    });
    child.stdout.on('data', (chunk: Buffer) => {
      if (stderr.length < 8000) stderr += chunk.toString('utf-8');
    });
    child.on('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearInterval(cancelPoll);
      reject(error);
    });
    child.on('close', (code) => finish({ ok: code === 0, code, cancelled, stderr }));
  });
}
