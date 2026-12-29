import assert from 'node:assert/strict';
import { test } from 'node:test';
import { getModelById } from '../../src/catalog/loader.ts';
import { planGeneration, resolveSize, IMAGE_CUSTOM_MAX_SIDE, IMAGE_CUSTOM_MIN_SIDE } from '../../src/catalog/plan.ts';

test('dimensões personalizadas de imagem: resolveSize usa width/height quando presentes', () => {
  const mockImage = getModelById('mock-image');
  assert.ok(mockImage);
  assert.deepEqual(resolveSize(mockImage, { aspectRatio: '16:9', resolution: '512', width: 768, height: 512 }), { width: 768, height: 512 });
  assert.deepEqual(resolveSize(mockImage, { aspectRatio: '16:9', resolution: '512' }), { width: 512, height: 288 });
  // Vídeo ignora width/height e segue a proporção/qualidade
  const mockVideo = getModelById('mock-video');
  assert.ok(mockVideo);
  const videoSize = resolveSize(mockVideo, { aspectRatio: '16:9', resolution: '480p', width: 768, height: 512 });
  assert.equal(videoSize.width, 854);
  assert.equal(videoSize.height, 480);
});

test('planGeneration: largura/altura personalizadas (arredonda para múltiplo de 8, limita 64–2048 e avisa)', () => {
  // 768×512 exatos: sem aviso de ajuste
  const exact = planGeneration({ kind: 'image', modelId: 'mock-image', params: { aspectRatio: '16:9', resolution: '512', width: 768, height: 512 }, media: [], prompt: 'xícara' });
  assert.equal(exact.resolved.width, 768);
  assert.equal(exact.resolved.height, 512);
  assert.equal(exact.params['width'], 768);
  assert.equal(exact.params['height'], 512);
  assert.equal(exact.warnings.some((w) => w.includes('Dimensões ajustadas')), false);

  // Valores fora do passo/faixa são arredondados/limitados com aviso
  const adjusted = planGeneration({ kind: 'image', modelId: 'mock-image', params: { aspectRatio: '16:9', resolution: '512', width: 770, height: 515 }, media: [], prompt: 'xícara' });
  assert.equal(adjusted.resolved.width, 768);
  assert.equal(adjusted.resolved.height, 512);
  assert.ok(adjusted.warnings.some((w) => w.includes('Dimensões ajustadas para 768×512')));

  const clamped = planGeneration({ kind: 'image', modelId: 'mock-image', params: { width: 10, height: 9999 }, media: [], prompt: 'xícara' });
  assert.equal(clamped.resolved.width, IMAGE_CUSTOM_MIN_SIDE);
  assert.equal(clamped.resolved.height, IMAGE_CUSTOM_MAX_SIDE);
  assert.ok(clamped.warnings.some((w) => w.includes('Dimensões ajustadas')));

  // Só uma dimensão → ignora e usa proporção + qualidade, com aviso
  const half = planGeneration({ kind: 'image', modelId: 'mock-image', params: { aspectRatio: '16:9', resolution: '768', width: 800 }, media: [], prompt: 'xícara' });
  assert.equal(half.resolved.width, 768);
  assert.equal(half.resolved.height, 432);
  assert.ok(half.warnings.some((w) => w.includes('juntas')));
  assert.equal(half.params['width'], undefined);

  // Valor não numérico → fallback
  const invalid = planGeneration({ kind: 'image', modelId: 'mock-image', params: { aspectRatio: '1:1', resolution: '768', width: 'abc', height: 512 }, media: [], prompt: 'xícara' });
  assert.equal(invalid.resolved.width, 768);
  assert.equal(invalid.resolved.height, 768);
  assert.ok(invalid.warnings.some((w) => w.includes('inválidas')));

  // Vídeo: largura/altura são ignoradas com aviso
  const video = planGeneration({ kind: 'video', modelId: 'mock-video', params: { aspectRatio: '16:9', resolution: '480p', width: 768, height: 512 }, media: [], prompt: 'cena' });
  assert.equal(video.resolved.width, 854);
  assert.equal(video.resolved.height, 480);
  assert.ok(video.warnings.some((w) => w.includes('só valem para imagem')));
});
