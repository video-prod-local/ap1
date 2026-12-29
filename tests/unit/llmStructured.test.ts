import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildQaMessages,
  buildScenesFromDrafts,
  buildStoryboardMessages,
  parseJsonLoose,
  parseQaResult,
  parseStoryboardDrafts,
} from '../../src/providers/llm/structured.ts';
import type { ProjectRecord, SceneDoc, SceneQa } from '../../src/types/project.ts';

const project = {
  projectId: '11111111-2222-4333-8444-555555555555',
  name: 'Café Aurora',
  description: 'Vídeo curto de produto',
  format: { aspectRatio: '16:9', targetDurationSec: 10, fps: 24 },
  context: {
    briefing: 'Café artesanal da Serra Mineira',
    objective: 'Apresentar o produto',
    audience: 'jovens',
    tone: 'acolhedor',
    visualStyle: 'luz natural e madeira',
    palette: [],
    negativePrompt: 'blurry, low quality',
    restrictions: ['sem texto na tela'],
    characters: [{ name: 'Marina', description: 'barista' }],
    products: [{ name: 'Café Aurora', description: 'torra média' }],
  },
} as unknown as ProjectRecord;

test('parseJsonLoose extrai JSON dentro de cercas markdown e de texto ao redor', () => {
  assert.deepEqual(parseJsonLoose('```json\n{"a":1}\n```'), { a: 1 });
  assert.deepEqual(parseJsonLoose('Segue o resultado: {"ok":true} — fim.'), { ok: true });
  assert.deepEqual(parseJsonLoose('[{"x":1}]'), [{ x: 1 }]);
  assert.throws(() => parseJsonLoose('sem json aqui'), (error: any) => error?.code === 'LLM_INVALID_OUTPUT');
});

test('prompt de roteiro inclui contexto, formato e contagem de cenas', () => {
  const { system, prompt } = buildStoryboardMessages(project, 2);
  assert.ok(system.includes('SOMENTE com JSON'));
  assert.ok(prompt.includes('Café artesanal da Serra Mineira'));
  assert.ok(prompt.includes('Marina'));
  assert.ok(prompt.includes('Café Aurora'));
  assert.ok(prompt.includes('Crie exatamente 2 cena(s)'));
  assert.ok(prompt.includes('16:9'));
});

test('parseStoryboardDrafts normaliza cenas do LLM e buildScenesFromDrafts cria SceneDoc completos', () => {
  const text =
    '```json\n{"scenes":[{"title":"Abertura","action":"Xícara na mesa","durationSec":"7","camera":"Close","onScreenText":"Café Aurora","narration":"Bom dia!","prompt":"coffee cup, morning light","negativePrompt":"blurry"},{"action":"","prompt":"","title":"Ignorar"},{"title":"Cena 2","action":"Preparo","durationSec":99,"prompt":""}]}\n```';
  const drafts = parseStoryboardDrafts(text, project, 0);
  assert.equal(drafts.length, 2);
  assert.equal(drafts[0]?.title, 'Abertura');
  assert.equal(drafts[0]?.durationSec, 7);
  assert.equal(drafts[0]?.prompt, 'coffee cup, morning light');
  assert.equal(drafts[1]?.durationSec, 30); // clamp 1..30
  // prompt vazio vira um prompt utilizável a partir da ação + estilo visual do projeto
  assert.ok(drafts[1]?.prompt.startsWith('Preparo, luz natural e madeira'));
  assert.equal(drafts[1]?.negativePrompt, 'blurry, low quality'); // herda do projeto
  assert.equal(drafts[1]?.camera, 'Plano médio');

  const scenes = buildScenesFromDrafts(project, drafts);
  assert.equal(scenes.length, 2);
  assert.equal(scenes[0]?.order, 0);
  assert.equal(scenes[0]?.status, 'draft');
  assert.equal(scenes[0]?.qa.status, 'idle');
  assert.equal(typeof scenes[0]?.seed, 'number');
  assert.match(scenes[0]?.sceneId ?? '', /^11111111-01-[0-9a-f]{8}$/);

  assert.throws(
    () => parseStoryboardDrafts('{"scenes":[]}', project, 0),
    (error: any) => error?.code === 'LLM_INVALID_OUTPUT',
  );
  assert.throws(
    () => parseStoryboardDrafts('texto qualquer', project, 0),
    (error: any) => error?.code === 'LLM_INVALID_OUTPUT',
  );
});

test('QA do LLM: parse do parecer (score, checks, notes) e regra de aprovação', () => {
  const scene = {
    title: 'Abertura',
    action: 'Xícara na mesa',
    narration: 'Bom dia!',
    onScreenText: 'Café Aurora',
    prompt: 'coffee cup',
    negativePrompt: 'blurry',
    camera: 'Close',
    durationSec: 5,
    keyframeAssetId: 'k1',
    redrawAssetId: 'r1',
  } as unknown as SceneDoc;
  const { prompt, system } = buildQaMessages(project as unknown as Record<string, unknown>, scene, 0.75);
  assert.ok(prompt.includes('Abertura'));
  assert.ok(prompt.includes('nota mínima para aprovar: 0.75'));
  assert.ok(system.includes('SOMENTE com JSON'));

  const passed = parseQaResult(
    '```json\n{"score":0.9,"checks":[{"name":"clareza do prompt","ok":true,"note":"ok"},{"name":"duração","ok":true,"note":"5 s"}],"notes":["Boa cena"]}\n```',
    0.75,
  );
  assert.equal(passed.status, 'passed');
  assert.equal(passed.score, 0.9);
  assert.equal(passed.checks.length, 2);
  assert.deepEqual(passed.notes, ['Boa cena']);
  assert.ok(passed.checkedAt);

  const lowScore = parseQaResult('{"score":0.5,"checks":[{"name":"clareza","ok":true,"note":""}]}', 0.75);
  assert.equal(lowScore.status, 'failed');
  const failedCheck = parseQaResult('{"score":0.95,"checks":[{"name":"prontidão técnica","ok":false,"note":"sem clipe"}]}', 0.75);
  assert.equal(failedCheck.status, 'failed');
  assert.ok(failedCheck.notes[0]?.includes('prontidão técnica'));

  assert.throws(
    () => parseQaResult('{"score":0.9,"checks":[]}', 0.75),
    (error: any) => error?.code === 'LLM_INVALID_OUTPUT',
  );
  assert.throws(
    () => parseQaResult('sem nada', 0.75),
    (error: any) => error?.code === 'LLM_INVALID_OUTPUT',
  );

  // Formato simplificado (só score + notes) combinado com o checklist objetivo:
  const objective: SceneQa = {
    status: 'passed',
    score: 1,
    checks: [
      { name: 'keyframe', ok: true, note: 'ok' },
      { name: 'duração', ok: true, note: '5 s' },
    ],
    notes: ['objetivo ok'],
    checkedAt: '2026-01-01T00:00:00Z',
  };
  const merged = parseQaResult('{"score": 0.9, "notes": "Boa cena, coerente com o briefing."}', 0.75, objective);
  assert.equal(merged.status, 'passed');
  assert.equal(merged.score, 0.95);
  assert.equal(merged.checks.length, 3);
  assert.deepEqual(merged.checks[2], {
    name: 'avaliação do LLM local (coerência/contexto)',
    ok: true,
    note: 'Boa cena, coerente com o briefing.',
  });
  assert.ok(merged.notes.includes('Boa cena, coerente com o briefing.'));

  const mergedFail = parseQaResult('{"score": 0.4, "notes": "Prompt confuso."}', 0.75, objective);
  assert.equal(mergedFail.status, 'failed');
  assert.equal(mergedFail.score, 0.7);
  assert.equal(mergedFail.checks[2]?.ok, false);
  assert.equal(parseQaResult('{"score": 0.95, "notes": "ok"}', 0.75, { ...objective, checks: [{ name: 'keyframe', ok: false, note: 'sem keyframe' }], score: 0.5 }).status, 'failed');
  assert.throws(() => parseQaResult('{"notes": "sem nota"}', 0.75, objective), (error: any) => error?.code === 'LLM_INVALID_OUTPUT');
});
