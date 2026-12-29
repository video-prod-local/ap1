import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { planGeneration } from '../../src/catalog/plan.ts';
import { getFfmpegInfo } from '../../src/helpers/ffmpeg.ts';
import { MockProvider } from '../../src/providers/engine/mock.ts';
import { RunCancelledError } from '../../src/providers/engine/types.ts';
import type { EngineRunInput, ProviderCtx } from '../../src/providers/engine/types.ts';

function makeInput(overrides: Partial<EngineRunInput> & { modelId: 'mock-image' | 'mock-video'; kind: 'image' | 'video' }): EngineRunInput {
  const plan = planGeneration({
    kind: overrides.kind,
    modelId: overrides.modelId,
    params: overrides.params ?? {},
    media: [],
  });
  return {
    jobId: 'job-test',
    generationId: 'gen-test',
    kind: overrides.kind,
    mode: plan.mode.id,
    model: plan.model,
    prompt: overrides.prompt ?? 'Um gato astronauta flutuando sobre a lua',
    negativePrompt: '',
    params: plan.params,
    resolved: plan.resolved,
    media: overrides.media ?? [],
    workDir: overrides.workDir ?? mkdtempSync(path.join(os.tmpdir(), 'estudio-mock-')),
  };
}

function makeCtx(options: { cancelAfter?: number } = {}): { ctx: ProviderCtx; progress: Array<{ percent: number; message?: string }> } {
  const progress: Array<{ percent: number; message?: string }> = [];
  let calls = 0;
  const ctx: ProviderCtx = {
    onProgress(update) {
      progress.push({ percent: update.percent, ...(update.message ? { message: update.message } : {}) });
    },
    shouldCancel() {
      calls++;
      return options.cancelAfter !== undefined && calls > options.cancelAfter;
    },
  };
  return { ctx, progress };
}

test('MockProvider imagem: gera SVG marcado como SIMULADO com progresso crescente', async () => {
  const workDir = mkdtempSync(path.join(os.tmpdir(), 'estudio-mock-img-'));
  try {
    const provider = new MockProvider();
    const input = makeInput({ modelId: 'mock-image', kind: 'image', workDir, params: { aspectRatio: '16:9', resolution: '768', seed: 42 } });
    const { ctx, progress } = makeCtx();
    const output = await provider.run(input, ctx);

    assert.equal(output.files.length, 1);
    const file = output.files[0];
    assert.ok(file);
    assert.equal(file.kind, 'image');
    assert.equal(file.mime, 'image/svg+xml');
    assert.equal(file.width, 768);
    assert.equal(file.height, 432);
    const svg = readFileSync(file.path, 'utf-8');
    assert.ok(svg.includes('IMAGEM SIMULADA'));
    assert.ok(svg.includes('Um gato astronauta'));
    assert.ok(svg.includes('seed 42'));
    assert.ok(progress.length >= 5);
    assert.ok(progress.every((p) => p.percent <= 99));
    const percents = progress.map((p) => p.percent);
    assert.deepEqual(percents, [...percents].sort((a, b) => a - b));
    assert.equal(output.meta['mock'], true);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('MockProvider respeita cancelamento (RunCancelledError)', async () => {
  const workDir = mkdtempSync(path.join(os.tmpdir(), 'estudio-mock-cancel-'));
  try {
    const provider = new MockProvider();
    const input = makeInput({ modelId: 'mock-image', kind: 'image', workDir, params: { seed: 1 } });
    const { ctx } = makeCtx({ cancelAfter: 2 });
    await assert.rejects(() => provider.run(input, ctx), (error: unknown) => error instanceof RunCancelledError);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('MockProvider vídeo: gera MP4 via ffmpeg com duração/resolução pedidas', async (t) => {
  const ffmpeg = getFfmpegInfo(true);
  if (!ffmpeg.available) {
    t.skip('ffmpeg indisponível nesta máquina');
    return;
  }
  const workDir = mkdtempSync(path.join(os.tmpdir(), 'estudio-mock-vid-'));
  try {
    const provider = new MockProvider();
    const input = makeInput({ modelId: 'mock-video', kind: 'video', workDir, params: { aspectRatio: '16:9', resolution: '480p', durationSec: 2, seed: 7 } });
    const { ctx, progress } = makeCtx();
    const output = await provider.run(input, ctx);

    assert.equal(output.files.length, 1);
    const file = output.files[0];
    assert.ok(file);
    assert.equal(file.kind, 'video');
    assert.equal(file.mime, 'video/mp4');
    assert.equal(file.width, 854);
    assert.equal(file.height, 480);
    assert.equal(file.durationSec, 2);
    assert.ok(statSync(file.path).size > 1000, 'MP4 deveria ter conteúdo');
    assert.ok(progress.some((p) => (p.message ?? '').includes('Gerando frame')));
    assert.equal(output.meta['durationSec'], 2);
    assert.equal(output.meta['mock'], true);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});
