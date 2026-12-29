import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import ContextStore, { prepareTakeContext } from '../../src/modules/context/contextStore.ts';
import { env } from '../../src/config/env.ts';
import type { PlanResult } from '../../src/catalog/plan.ts';
import type { GenerationRecord } from '../../src/types/generation.ts';
import type { ProjectRecord } from '../../src/types/project.ts';

// Contexto em ARQUIVO (storage/context): o take e o projeto viram JSONL; nada fica
// residente em memória. O runtime recebe contextFile + contextTokens.

function fakeGeneration(overrides: Record<string, unknown> = {}): GenerationRecord {
  return {
    generationId: '11111111-1111-4111-8111-111111111111',
    projectId: null,
    kind: 'image',
    modelId: 'dreamshaper-8',
    mode: 't2i',
    prompt: 'uma xícara de café',
    negativePrompt: 'borrão',
    params: { aspectRatio: '1:1', resolution: '512', steps: 8, quantization: '8', contextTokens: 1024 },
    ...overrides,
  } as unknown as GenerationRecord;
}

function fakeProject(): ProjectRecord {
  return {
    projectId: '22222222-2222-4222-8222-222222222222',
    name: 'Café da manhã',
    description: 'Vídeo curto de produto',
    context: {
      briefing: 'Café artesanal',
      objective: '',
      audience: '',
      tone: '',
      visualStyle: 'luz natural',
      palette: [],
      negativePrompt: '',
      restrictions: [],
      characters: [],
      products: [],
    },
    format: { aspectRatio: '9:16', targetDurationSec: 10, fps: 30 },
    scenes: [
      {
        sceneId: 's1',
        order: 1,
        title: 'Abertura',
        action: 'xícara na mesa',
        prompt: 'xícara fumegante',
        narration: '',
      },
    ],
    referenceAssetIds: ['asset-1'],
  } as unknown as ProjectRecord;
}

const fakePlan = { resolved: { width: 512, height: 512 }, etaSec: 25 } as unknown as PlanResult;

test('contexto em arquivo: take sem projeto grava JSONL em storage/context/takes e devolve contextFile/contextTokens', () => {
  const gen = fakeGeneration();
  const info = prepareTakeContext(gen, null, fakePlan);
  const expected = ContextStore.filePath('takes', gen.generationId);
  assert.equal(info.contextFile, expected);
  assert.equal(info.contextTokens, 1024);
  assert.equal(info.entries, 1);
  assert.ok(info.contextFile.startsWith(env.STORAGE_DIR) || existsSync(expected));
  assert.ok(existsSync(expected));
  const lines = readFileSync(expected, 'utf-8').trim().split(/\r?\n/);
  assert.equal(lines.length, 1);
  const entry = JSON.parse(lines[0] ?? '{}');
  assert.equal(entry.kind, 'take');
  assert.equal(entry.generationId, gen.generationId);
  assert.equal(entry.prompt, 'uma xícara de café');
  assert.equal(entry.params.quantization, '8');
  assert.equal(entry.resolved.width, 512);
  assert.equal(entry.etaSec, 25);
});

test('contexto em arquivo: retry do take é idempotente (reescreve o arquivo do take, sem duplicar)', () => {
  const gen = fakeGeneration();
  prepareTakeContext(gen, null, fakePlan);
  prepareTakeContext(gen, null, fakePlan);
  assert.equal(ContextStore.read('takes', gen.generationId).length, 1);
});

test('contexto em arquivo: take de projeto inclui snapshot do Cofre de Contexto e mantém histórico sem duplicar snapshot', () => {
  const project = fakeProject();
  const first = fakeGeneration({ projectId: project.projectId, generationId: '33333333-3333-4333-8333-333333333333' });
  const info = prepareTakeContext(first, project, fakePlan);
  assert.equal(info.entries, 2);
  const takeEntries = ContextStore.read('takes', first.generationId);
  assert.equal(takeEntries.length, 2);
  assert.equal(takeEntries[0]?.kind, 'project_context');
  assert.equal(takeEntries[1]?.kind, 'take');
  // Projeto: snapshot + take
  assert.equal(ContextStore.read('projects', project.projectId).length, 2);

  // Retry do MESMO take não duplica o snapshot nem o take no histórico do projeto
  prepareTakeContext(first, project, fakePlan);
  assert.deepEqual(
    ContextStore.read('projects', project.projectId).map((entry) => entry.kind),
    ['project_context', 'take'],
  );
  assert.equal(ContextStore.read('takes', first.generationId).length, 2);

  // Segundo take com o MESMO contexto de projeto: só acrescenta o take (snapshot não repete)
  const second = fakeGeneration({ projectId: project.projectId, generationId: '44444444-4444-4444-8444-444444444444' });
  prepareTakeContext(second, project, fakePlan);
  const projectEntries = ContextStore.read('projects', project.projectId);
  assert.equal(projectEntries.length, 3);
  assert.deepEqual(
    projectEntries.map((entry) => entry.kind),
    ['project_context', 'take', 'take'],
  );

  // Contexto do projeto mudou → novo snapshot entra no arquivo
  const changed = { ...project, context: { ...project.context, briefing: 'Café especial' } } as ProjectRecord;
  prepareTakeContext(fakeGeneration({ projectId: project.projectId, generationId: '55555555-5555-4555-8555-555555555555' }), changed, fakePlan);
  assert.deepEqual(
    ContextStore.read('projects', project.projectId).map((entry) => entry.kind),
    ['project_context', 'take', 'take', 'project_context', 'take'],
  );
});

test('contexto em arquivo: sem contextTokens nos params usa RUNTIME_CONTEXT_TOKENS; ids com traversal são rejeitados', () => {
  const gen = fakeGeneration({ generationId: '66666666-6666-4666-8666-666666666666', params: { steps: 8 } });
  const info = prepareTakeContext(gen, null, fakePlan);
  assert.equal(info.contextTokens, env.RUNTIME_CONTEXT_TOKENS);
  assert.throws(() => ContextStore.filePath('takes', '../escape'));
  assert.throws(() => ContextStore.read('projects', 'a/b'));
});
