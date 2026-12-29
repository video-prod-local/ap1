import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ApiError } from '../../src/exceptions/ApiError.ts';
import { getModelById, getModels } from '../../src/catalog/loader.ts';
import { getModelAvailability, planGeneration, resolveSize } from '../../src/catalog/plan.ts';

test('catálogo carrega os modelos mock e os modelos reais compatíveis (imagem SD 1.5/LCM/Turbo)', () => {
  const ids = getModels().map((model) => model.id).sort();
  assert.deepEqual(ids, [
    'animatediff-lightning',
    'dreamshaper-8',
    'dreamshaper-8-lcm',
    'josiefied-qwen2.5-0.5b-abliterated',
    'juggernaut-xl-v9',
    'kokoro-pt-br',
    'majicmix-realistic-v7',
    'mock-audio',
    'mock-image',
    'mock-video',
    'piper-pt-br',
    'qwen2.5-0.5b-instruct',
    'realistic-vision-51',
    'sd-turbo',
    'sd15-base',
    'sdxl-turbo',
    'smolvlm-256m-instruct',
    'whisper-base',
  ]);
  // Modelos grandes (>2 GB em fp16) que entram quantizados em 8 bits dentro de 80% da VRAM
  const sdxlTurbo = getModelById('sdxl-turbo');
  assert.ok(sdxlTurbo);
  assert.equal(sdxlTurbo.kind, 'image');
  assert.equal(sdxlTurbo.runtime?.pipeline, 'sdxl');
  assert.equal(sdxlTurbo.licenseTier, 'open_restricted');
  assert.equal(sdxlTurbo.unfiltered, false);
  assert.equal(sdxlTurbo.install?.files.length, 18);
  const juggernaut = getModelById('juggernaut-xl-v9');
  assert.ok(juggernaut);
  assert.equal(juggernaut.kind, 'image');
  assert.equal(juggernaut.runtime?.pipeline, 'sdxl');
  assert.equal(juggernaut.unfiltered, true);
  assert.equal(juggernaut.install?.files.length, 18);
  const sdxlBytes = (sdxlTurbo.install?.files ?? []).reduce((sum, file) => sum + (file.sizeBytes ?? 0), 0);
  assert.ok(sdxlBytes > 6_900_000_000, `SDXL-Turbo deve ter >6,9 GB em fp16 (${sdxlBytes})`);
  // Opções "sem filtro" (comunidade): LLM abliterated e imagem SD 1.5 sem safety checker
  const abliterated = getModelById('josiefied-qwen2.5-0.5b-abliterated');
  assert.ok(abliterated);
  assert.equal(abliterated.kind, 'text');
  assert.equal(abliterated.unfiltered, true);
  assert.equal(abliterated.runtime?.pipeline, 'llm');
  assert.equal(abliterated.install?.repo, 'Goekdeniz-Guelmez/Josiefied-Qwen2.5-0.5B-Instruct-abliterated-v1');
  const majic = getModelById('majicmix-realistic-v7');
  assert.ok(majic);
  assert.equal(majic.kind, 'image');
  assert.equal(majic.unfiltered, true);
  assert.equal(majic.runtime?.pipeline, 'sd15');
  assert.equal(majic.licenseTier, 'open_restricted');
  assert.ok((majic.install?.files.length ?? 0) >= 13);
  // Modelos padrão continuam marcados como filtrados/normais
  assert.equal(getModelById('dreamshaper-8')?.unfiltered, false);
  assert.equal(getModelById('qwen2.5-0.5b-instruct')?.unfiltered, false);
  const vision = getModelById('smolvlm-256m-instruct');
  assert.ok(vision);
  assert.equal(vision.kind, 'vision');
  assert.equal(vision.runtime?.pipeline, 'vlm');
  const speech = getModelById('whisper-base');
  assert.ok(speech);
  assert.equal(speech.kind, 'speech');
  assert.equal(speech.runtime?.pipeline, 'stt');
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
  assert.equal(real.recommended, true);
  assert.ok(real.specialties.length > 0);
  assert.ok(real.recommendation.length > 0);
  const availability = getModelAvailability(real, 'mock');
  assert.equal(availability.available, false);
  assert.equal(availability.unavailableReason, 'PROVIDER_MISMATCH');

  // Explorador: cada modelo real tem especialidades, recomendação, velocidade e pesos declarados.
  for (const id of ['dreamshaper-8', 'dreamshaper-8-lcm', 'sd-turbo', 'sd15-base', 'realistic-vision-51']) {
    const model = getModelById(id);
    assert.ok(model, id);
    assert.equal(model.routes.some((route) => route.provider === 'local'), true, id);
    assert.ok(model.install && model.install.files.length >= 12, id);
    assert.ok(model.specialties.length > 0, id);
    assert.ok(model.recommendation.length > 0, id);
    assert.ok(model.speed === 'fast' || model.speed === 'medium' || model.speed === 'slow', id);
    assert.ok(['sd15', 'sd15-lcm', 'sd-turbo'].includes(model.runtime?.pipeline ?? ''), id);
  }
  assert.equal(getModelById('dreamshaper-8-lcm')?.runtime?.pipeline, 'sd15-lcm');
  assert.equal(getModelById('sd-turbo')?.runtime?.pipeline, 'sd-turbo');

  // Áudio: narrador real (Piper) e simulado; personalização de voz/emoção/prosódia no schema.
  const narrator = getModelById('piper-pt-br');
  assert.ok(narrator);
  assert.equal(narrator.kind, 'audio');
  assert.equal(narrator.runtime?.pipeline, 'piper');
  assert.equal(narrator.install?.repo, 'rhasspy/piper-voices');
  assert.equal(narrator.install?.files.length, 10);
  const paramNames = narrator.params.map((param) => param.name);
  for (const name of ['voice', 'emotion', 'emotionIntensity', 'speed', 'pitch', 'volume', 'sentencePauseMs']) {
    assert.ok(paramNames.includes(name), `parâmetro ${name} no narrador`);
  }
  assert.deepEqual(narrator.params.find((param) => param.name === 'voice')?.options, ['faber', 'cadu', 'jeff', 'edresson', 'tugao']);
  assert.deepEqual(narrator.params.find((param) => param.name === 'emotion')?.options, [
    'neutro',
    'alegre',
    'empolgado',
    'serio',
    'triste',
    'calmo',
    'suspense',
    'sussurro',
  ]);
  assert.equal(getModelAvailability(narrator, 'mock').unavailableReason, 'PROVIDER_MISMATCH');
  const mockAudio = getModelById('mock-audio');
  assert.ok(mockAudio);
  assert.equal(mockAudio.kind, 'audio');
  assert.equal(mockAudio.routes[0]?.provider, 'mock');
  assert.equal(getModelAvailability(mockAudio, 'mock').available, true);
  assert.equal(getModelAvailability(mockAudio, 'local').available, true); // fallback "Simulado" no modo local

  // Segunda voz (Kokoro): voz feminina pf_dora + masculinas, 24 kHz, Apache-2.0, pipeline kokoro.
  const kokoro = getModelById('kokoro-pt-br');
  assert.ok(kokoro);
  assert.equal(kokoro.kind, 'audio');
  assert.equal(kokoro.licenseTier, 'open_permissive');
  assert.equal(kokoro.runtime?.pipeline, 'kokoro');
  assert.deepEqual(kokoro.params.find((param) => param.name === 'voice')?.options, ['pf_dora', 'pm_alex', 'pm_santa']);
  assert.equal(kokoro.install?.files.length, 4);
  assert.equal(getModelAvailability(kokoro, 'mock').unavailableReason, 'PROVIDER_MISMATCH');

  // Vídeo real (AnimateDiff-Lightning): base DreamShaper 8 + motion adapter de outro repositório.
  const videoModel = getModelById('animatediff-lightning');
  assert.ok(videoModel);
  assert.equal(videoModel.kind, 'video');
  assert.equal(videoModel.runtime?.pipeline, 'animatediff');
  assert.equal(videoModel.runtime?.nativeMaxSide, 512);
  const motionFile = videoModel.install?.files.find((file) => file.dest?.startsWith('motion/'));
  assert.ok(motionFile);
  assert.equal(motionFile.repo, 'ByteDance/AnimateDiff-Lightning');
  assert.equal(videoModel.install?.files.some((file) => file.path === 'unet/diffusion_pytorch_model.fp16.safetensors' && file.repo === undefined), true);
  assert.equal(videoModel.modes.map((mode) => mode.id).join(','), 't2v');
  assert.equal(getModelAvailability(videoModel, 'mock').unavailableReason, 'PROVIDER_MISMATCH');

  // LLM local (roteiro/QA dos projetos): kind text, pipeline llm, Apache-2.0, 7 arquivos (~1 GB).
  const llm = getModelById('qwen2.5-0.5b-instruct');
  assert.ok(llm);
  assert.equal(llm.kind, 'text');
  assert.equal(llm.licenseTier, 'open_permissive');
  assert.equal(llm.runtime?.pipeline, 'llm');
  assert.equal(llm.install?.repo, 'Qwen/Qwen2.5-0.5B-Instruct');
  assert.equal(llm.install?.files.length, 7);
  assert.equal(getModelAvailability(llm, 'mock').unavailableReason, 'PROVIDER_MISMATCH');
});

test('hubFileUrl usa o repositório do arquivo quando declarado (motion adapter) e o do modelo nos demais', async () => {
  const { hubFileUrl } = await import('../../src/modules/hub/installRunner.ts');
  const model = getModelById('animatediff-lightning');
  assert.ok(model);
  const files = model.install?.files ?? [];
  const baseFile = files.find((file) => file.path === 'unet/config.json');
  const motionFile = files.find((file) => file.dest?.startsWith('motion/'));
  assert.ok(baseFile && motionFile);
  assert.equal(
    hubFileUrl('https://hub.example/', model, baseFile),
    'https://hub.example/Lykon/dreamshaper-8/resolve/main/unet/config.json?download=true',
  );
  assert.equal(
    hubFileUrl('https://hub.example', model, motionFile),
    'https://hub.example/ByteDance/AnimateDiff-Lightning/resolve/main/animatediff_lightning_4step_diffusers.safetensors?download=true',
  );
  // Também aceita string (compatibilidade)
  assert.equal(
    hubFileUrl('https://hub.example', model, 'model_index.json'),
    'https://hub.example/Lykon/dreamshaper-8/resolve/main/model_index.json?download=true',
  );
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
