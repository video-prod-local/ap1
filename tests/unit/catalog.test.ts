import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ApiError } from '../../src/exceptions/ApiError.ts';
import { getModelById, getModels } from '../../src/catalog/loader.ts';
import { getModelAvailability, planGeneration, resolveSize } from '../../src/catalog/plan.ts';

test('catálogo carrega os modelos mock e o modelo real (DreamShaper 8)', () => {
  const ids = getModels().map((model) => model.id).sort();
  assert.deepEqual(ids, ['dreamshaper-8', 'mock-image', 'mock-video']);
  const video = getModelById('mock-video');
  assert.ok(video);
  assert.equal(video.kind, 'video');
  assert.equal(getModelAvailability(video).available, true);

  // Modelo real: não tem rota mock → indisponível no modo simulado; tem install/runtime declarados.
  const real = getModelById('dreamshaper-8');
  assert.ok(real);
  assert.equal(real.kind, 'image');
  assert.equal(real.install?.repo, 'Lykon/dreamshaper-8');
  assert.equal(real.runtime?.pipeline, 'sd15');
  const availability = getModelAvailability(real, 'mock');
  assert.equal(availability.available, false);
  assert.equal(availability.unavailableReason, 'PROVIDER_MISMATCH');
});

test('plan mock-image t2i aplica defaults, gera seed e calcula tamanho/ETA', () => {
  const plan = planGeneration({ kind: 'image', modelId: 'mock-image', params: {}, media: [] });
  assert.equal(plan.mode.id, 't2i');
  assert.equal(plan.provider, 'mock');
  assert.equal(plan.params['aspectRatio'], '16:9');
  assert.equal(plan.params['resolution'], '1024');
  assert.equal(typeof plan.params['seed'], 'number');
  assert.equal(plan.resolved.width, 1024);
  assert.equal(plan.resolved.height, 576);
  assert.equal(plan.etaSec, 2);
  assert.equal(plan.ready, true);
  assert.equal(plan.warnings.length, 0);
});

test('plan mock-video: duração fora da faixa faz clamp com aviso e resolução inválida volta ao default', () => {
  const plan = planGeneration({
    kind: 'video',
    modelId: 'mock-video',
    params: { durationSec: 30, resolution: '1080p', aspectRatio: '9:16' },
    media: [],
  });
  assert.equal(plan.mode.id, 't2v');
  assert.equal(plan.params['durationSec'], 10);
  assert.equal(plan.params['resolution'], '480p');
  assert.equal(plan.resolved.width, 480);
  assert.equal(plan.resolved.height, 854);
  assert.equal(plan.resolved.fps, 24);
  assert.equal(plan.resolved.frames, 240);
  assert.equal(plan.etaSec, 6);
  assert.ok(plan.warnings.some((warning) => warning.includes('Duração ajustada para 10')));
  assert.ok(plan.warnings.some((warning) => warning.includes('Qualidade ajustada')));
});

test('modo é derivado das mídias: start_image → i2v; start+end → flf2v', () => {
  const i2v = planGeneration({ kind: 'video', modelId: 'mock-video', params: {}, media: [{ role: 'start_image' }] });
  assert.equal(i2v.mode.id, 'i2v');
  assert.equal(i2v.ready, true);

  const flf = planGeneration({
    kind: 'video',
    modelId: 'mock-video',
    params: { aspectRatio: '16:9', resolution: '720p' },
    media: [{ role: 'start_image' }, { role: 'end_image' }],
  });
  assert.equal(flf.mode.id, 'flf2v');
  assert.equal(flf.resolved.width, 1280);
  assert.equal(flf.resolved.height, 720);
});

test('modo explícito sem mídia obrigatória devolve missingMedia e ready=false', () => {
  const plan = planGeneration({ kind: 'video', modelId: 'mock-video', mode: 'i2v', params: {}, media: [] });
  assert.equal(plan.mode.id, 'i2v');
  assert.deepEqual(plan.missingMedia, ['start_image']);
  assert.equal(plan.ready, false);
});

test('mídia não aceita no modo explícito → UNSUPPORTED_MEDIA; modo inexistente → MODALITY_NOT_SUPPORTED', () => {
  assert.throws(
    () => planGeneration({ kind: 'video', modelId: 'mock-video', mode: 't2v', params: {}, media: [{ role: 'start_image' }] }),
    (error: unknown) => error instanceof ApiError && error.code === 'UNSUPPORTED_MEDIA' && error.statusCode === 400,
  );
  assert.throws(
    () => planGeneration({ kind: 'video', modelId: 'mock-video', mode: 't2x', params: {}, media: [] }),
    (error: unknown) => error instanceof ApiError && error.code === 'MODALITY_NOT_SUPPORTED',
  );
});

test('modelo inexistente → MODEL_NOT_FOUND; tipo errado → MODALITY_NOT_SUPPORTED', () => {
  assert.throws(
    () => planGeneration({ kind: 'image', modelId: 'nao-existe', params: {}, media: [] }),
    (error: unknown) => error instanceof ApiError && error.code === 'MODEL_NOT_FOUND' && error.statusCode === 404,
  );
  assert.throws(
    () => planGeneration({ kind: 'video', modelId: 'mock-image', params: {}, media: [] }),
    (error: unknown) => error instanceof ApiError && error.code === 'MODALITY_NOT_SUPPORTED',
  );
});

test('seed informada é preservada; parâmetros desconhecidos são ignorados', () => {
  const plan = planGeneration({
    kind: 'image',
    modelId: 'mock-image',
    params: { seed: 123456, inexistente: 'x' },
    media: [],
  });
  assert.equal(plan.params['seed'], 123456);
  assert.equal('inexistente' in plan.params, false);
});

test('resolveSize respeita proporções e arredonda para par', () => {
  const model = getModelById('mock-video');
  assert.ok(model);
  const landscape = resolveSize(model, { aspectRatio: '16:9', resolution: '480p', durationSec: 5 });
  assert.deepEqual(landscape, { width: 854, height: 480, fps: 24, durationSec: 5, frames: 120 });
  const square = resolveSize(model, { aspectRatio: '1:1', resolution: '720p', durationSec: 2 });
  assert.equal(square.width, 720);
  assert.equal(square.height, 720);
  assert.equal(square.width % 2, 0);
  assert.equal(square.height % 2, 0);
});
