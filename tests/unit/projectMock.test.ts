import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { mockEvaluateQa, mockStoryboardScenes, renderMockKeyframeSvg, writeKeyframeSvg } from '../../src/providers/engine/projectMock.ts';
import { emptyContext, idleGate } from '../../src/types/project.ts';
import type { ProjectRecord, SceneDoc } from '../../src/types/project.ts';

function baseProject(): ProjectRecord {
  const now = '2026-12-29T12:00:00.000Z';
  return {
    projectId: '11111111-2222-3333-4444-555555555555',
    userId: 'local',
    name: 'Projeto mock',
    description: '',
    status: 'in_progress',
    context: { ...emptyContext(), briefing: 'Xícara de café artesanal', visualStyle: 'luz natural', palette: ['#1b1f3a', '#3b2a6b', '#22d3ee'] },
    format: { aspectRatio: '16:9', targetDurationSec: 24, fps: 24 },
    scenes: [],
    gates: { storyboard: idleGate(), keyframes: idleGate(), final: idleGate() },
    workflow: { nodes: [], edges: [], updatedAt: null },
    finalAssetId: null,
    finalClipHash: null,
    referenceAssetIds: [],
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
    version: 1,
  };
}

test('mockStoryboardScenes é determinístico, respeita contagem e soma de duração', () => {
  const project = baseProject();
  const a = mockStoryboardScenes(project, 3);
  const b = mockStoryboardScenes(project, 3);
  assert.equal(a.length, 3);
  assert.deepEqual(a.map((scene) => scene.title), ['Abertura', 'Desenvolvimento', 'Detalhe']);
  assert.deepEqual(a.map((scene) => scene.seed), b.map((scene) => scene.seed));
  assert.equal(a.reduce((sum, scene) => sum + scene.durationSec, 0), 24);
  assert.ok(a.every((scene) => scene.prompt.includes('luz natural')));
  assert.ok(a.every((scene) => scene.durationSec >= 1 && scene.durationSec <= 30));
  assert.ok(a.every((scene) => scene.status === 'draft'));

  // automático = 1 cena a cada ~8 s
  const auto = mockStoryboardScenes(project, 0);
  assert.equal(auto.length, 3); // 24 / 8
});

test('renderMockKeyframeSvg gera SVG marcado como KEYFRAME SIMULADO e writeKeyframeSvg grava arquivo', async () => {
  const project = baseProject();
  const [scene] = mockStoryboardScenes(project, 1) as [SceneDoc];
  const svg = renderMockKeyframeSvg(project, scene, 0, 1);
  assert.ok(svg.includes('KEYFRAME SIMULADO'));
  assert.ok(svg.includes('Cena 01'));
  assert.ok(svg.includes('1280'));
  // A cena não pode injetar XML no SVG
  const malicious = { ...scene, title: '<script>alert(1)</script>', prompt: 'a & b < c' };
  const safeSvg = renderMockKeyframeSvg(project, malicious, 0, 1);
  assert.equal(safeSvg.includes('<script>'), false);
  assert.ok(safeSvg.includes('&lt;script&gt;'));

  const dir = mkdtempSync(path.join(os.tmpdir(), 'estudio-kf-'));
  try {
    const out = path.join(dir, 'kf.svg');
    const dims = await writeKeyframeSvg(project, scene, 0, 1, out);
    assert.deepEqual(dims, { width: 1280, height: 720 });
    assert.ok(readFileSync(out, 'utf-8').includes('KEYFRAME SIMULADO'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('mockEvaluateQa reprova sem assets e aprova com keyframe + redraw', () => {
  const project = baseProject();
  const [scene] = mockStoryboardScenes(project, 1) as [SceneDoc];
  const failed = mockEvaluateQa(project, scene, 0.75);
  assert.equal(failed.status, 'failed');
  assert.ok(failed.score !== null && failed.score < 0.75);
  assert.ok(failed.checks.some((check) => check.name === 'keyframe' && !check.ok));

  const ready: SceneDoc = { ...scene, keyframeAssetId: 'kf', redrawAssetId: 'rw' };
  const passed = mockEvaluateQa(project, ready, 0.75);
  assert.equal(passed.status, 'passed');
  assert.equal(passed.score, 1);
  assert.ok(passed.checks.every((check) => check.ok));
});
