import assert from 'node:assert/strict';
import { test } from 'node:test';
import { canonicalJson, sha256Hex } from '../../src/helpers/hash.ts';
import {
  computeClipListHash,
  computeProjectHashes,
  evaluateGates,
  gateValidity,
  keyframesMissing,
  storyboardMissing,
} from '../../src/modules/projects/projectGates.ts';
import { emptyContext, idleGate, idleQa } from '../../src/types/project.ts';
import type { ProjectRecord, SceneDoc } from '../../src/types/project.ts';

function scene(overrides: Partial<SceneDoc> = {}): SceneDoc {
  return {
    sceneId: 'cena-1',
    order: 0,
    title: 'Abertura',
    action: 'Mostrar o produto',
    durationSec: 5,
    camera: 'plano médio',
    onScreenText: '',
    narration: 'Mostrar o produto',
    prompt: 'produto em cima da mesa',
    negativePrompt: '',
    seed: 123,
    refAssetIds: [],
    status: 'draft',
    keyframeAssetId: null,
    motionAssetId: null,
    redrawAssetId: null,
    clipAssetId: null,
    qa: idleQa(),
    error: null,
    version: 1,
    ...overrides,
  };
}

function project(overrides: Partial<ProjectRecord> = {}): ProjectRecord {
  const now = '2026-12-29T12:00:00.000Z';
  return {
    projectId: 'proj-1',
    userId: 'local',
    name: 'Projeto teste',
    description: '',
    status: 'in_progress',
    context: { ...emptyContext(), briefing: 'Briefing original' },
    format: { aspectRatio: '16:9', targetDurationSec: 30, fps: 24 },
    scenes: [scene()],
    gates: { storyboard: idleGate(), keyframes: idleGate(), final: idleGate() },
    workflow: { nodes: [], edges: [], updatedAt: null },
    finalAssetId: null,
    finalClipHash: null,
    referenceAssetIds: [],
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
    version: 1,
    ...overrides,
  };
}

test('canonicalJson ordena chaves e preserva arrays', () => {
  assert.equal(canonicalJson({ b: 1, a: { d: 2, c: [3, 1] } }), '{"a":{"c":[3,1],"d":2},"b":1}');
  assert.equal(canonicalJson([{ z: 1, a: 2 }]), '[{"a":2,"z":1}]');
  assert.equal(sha256Hex('abc').length, 64);
});

test('hashes mudam com contexto, roteiro, keyframe, clipe e final', () => {
  const base = project();
  const h0 = computeProjectHashes(base);
  assert.equal(h0.context, computeProjectHashes(project()).context);

  const withContext = project({ context: { ...emptyContext(), briefing: 'Outro briefing' } });
  assert.notEqual(computeProjectHashes(withContext).context, h0.context);
  assert.notEqual(computeProjectHashes(withContext).storyboard, h0.storyboard);

  const withRef = project({ referenceAssetIds: ['asset-ref'] });
  assert.notEqual(computeProjectHashes(withRef).context, h0.context);

  const withKeyframe = project({ scenes: [scene({ keyframeAssetId: 'kf-1' })] });
  assert.notEqual(computeProjectHashes(withKeyframe).keyframes, h0.keyframes);
  assert.equal(computeProjectHashes(withKeyframe).storyboard, h0.storyboard);

  const withClip = project({ scenes: [scene({ clipAssetId: 'clip-1' })] });
  assert.notEqual(computeProjectHashes(withClip).final, h0.final);

  const withFinal = project({ finalAssetId: 'final-1' });
  assert.notEqual(computeProjectHashes(withFinal).final, h0.final);
});

test('evaluateGates invalida aprovações em cascata (roteiro → keyframes → final)', () => {
  const p = project({ scenes: [scene({ keyframeAssetId: 'kf-1', clipAssetId: 'clip-1' })], finalAssetId: 'final-1' });
  const hashes = computeProjectHashes(p);
  p.gates.storyboard = { status: 'approved', hash: hashes.storyboard, approvedAt: 'x', approvedBy: 'local', note: '' };
  p.gates.keyframes = { status: 'approved', hash: hashes.keyframes, approvedAt: 'x', approvedBy: 'local', note: '' };
  p.gates.final = { status: 'approved', hash: hashes.final, approvedAt: 'x', approvedBy: 'local', note: '' };
  assert.deepEqual(gateValidity(p), { storyboard: true, keyframes: true, final: true });

  // Editar uma cena muda o roteiro → tudo a jusante cai.
  (p.scenes[0] as SceneDoc).title = 'Novo título';
  assert.equal(evaluateGates(p), true);
  assert.equal(p.gates.storyboard.status, 'pending');
  assert.equal(p.gates.storyboard.hash, null);
  assert.equal(p.gates.keyframes.status, 'pending');
  assert.equal(p.gates.final.status, 'pending');
  assert.deepEqual(gateValidity(p), { storyboard: false, keyframes: false, final: false });
});

test('gateValidity exige cadeia aprovada: keyframes sem storyboard não vale', () => {
  const p = project({ scenes: [scene({ keyframeAssetId: 'kf-1', clipAssetId: 'clip-1' })], finalAssetId: 'final-1' });
  const hashes = computeProjectHashes(p);
  p.gates.keyframes = { status: 'approved', hash: hashes.keyframes, approvedAt: 'x', approvedBy: 'local', note: '' };
  p.gates.final = { status: 'approved', hash: hashes.final, approvedAt: 'x', approvedBy: 'local', note: '' };
  assert.equal(gateValidity(p).keyframes, false);
  assert.equal(gateValidity(p).final, false);
  evaluateGates(p);
  assert.equal(p.gates.keyframes.status, 'pending');
});

test('pré-condições do roteiro e dos keyframes', () => {
  assert.ok(storyboardMissing(project({ scenes: [] })).length > 0);
  assert.ok(storyboardMissing(project({ scenes: [scene({ action: '' })] })).some((m) => m.includes('ação')));
  assert.ok(storyboardMissing(project({ scenes: [scene({ durationSec: 31 })] })).length > 0);
  assert.deepEqual(storyboardMissing(project()), []);

  const p = project();
  const hashes = computeProjectHashes(p);
  p.gates.storyboard = { status: 'approved', hash: hashes.storyboard, approvedAt: 'x', approvedBy: 'local', note: '' };
  assert.ok(keyframesMissing(p).some((m) => m.includes('keyframe')));
  (p.scenes[0] as SceneDoc).keyframeAssetId = 'kf-1';
  assert.deepEqual(keyframesMissing(p, computeProjectHashes(p)), []);
});

test('computeClipListHash muda quando a ordem ou os clipes mudam', () => {
  const a = scene({ sceneId: 'a', order: 0, clipAssetId: 'c1' });
  const b = scene({ sceneId: 'b', order: 1, clipAssetId: 'c2' });
  const p = project({ scenes: [a, b] });
  const h = computeClipListHash(p);
  const reordered = project({ scenes: [{ ...a, order: 1 }, { ...b, order: 0 }] });
  assert.notEqual(computeClipListHash(reordered), h);
  const changed = project({ scenes: [{ ...a, clipAssetId: 'c3' }, b] });
  assert.notEqual(computeClipListHash(changed), h);
});
