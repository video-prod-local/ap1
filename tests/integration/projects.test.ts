import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { getFfmpegInfo } from '../../src/helpers/ffmpeg.ts';
import { db } from '../../src/providers/jsonDb.ts';
import { drainQueue } from '../../src/modules/jobs/worker.ts';
import { defaultWorkflow } from '../../src/modules/projects/projectWorkflow.ts';
import { api, postJson, startTestServer } from '../helpers.ts';
import type { TestServer } from '../helpers.ts';

let srv: TestServer;
const hasFfmpeg = getFfmpegInfo(true).available;
const ffmpegSkip = hasFfmpeg ? false : 'ffmpeg indisponível nesta máquina';

before(async () => {
  srv = await startTestServer();
});

after(async () => {
  await srv.close();
});

/* eslint-disable @typescript-eslint/no-explicit-any */

async function createProject(body: Record<string, unknown>): Promise<any> {
  const response = await postJson<any>(srv.baseUrl, '/api/v1/projects', body);
  assert.equal(response.status, 201, JSON.stringify(response.body));
  return response.body.data;
}

async function getProject(projectId: string): Promise<any> {
  const response = await api<any>(srv.baseUrl, `/api/v1/projects/${projectId}`);
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return response.body.data;
}

async function addScene(projectId: string, scene: Record<string, unknown>): Promise<any> {
  const response = await postJson<any>(srv.baseUrl, `/api/v1/projects/${projectId}/scenes`, scene);
  assert.equal(response.status, 201, JSON.stringify(response.body));
  return response.body.data;
}

async function approve(projectId: string, gate: string, note?: string): Promise<{ status: number; body: any }> {
  return postJson<any>(srv.baseUrl, `/api/v1/projects/${projectId}/gates/${gate}/approve`, note ? { note } : {});
}

async function runProject(projectId: string, body: Record<string, unknown> = {}): Promise<{ status: number; body: any }> {
  return postJson<any>(srv.baseUrl, `/api/v1/projects/${projectId}/run`, body);
}

async function jobsFor(projectId: string): Promise<any[]> {
  const response = await api<any>(srv.baseUrl, `/api/v1/jobs?projectId=${projectId}&limit=50`);
  assert.equal(response.status, 200);
  return response.body.data.items;
}

// ============================================================================

test('projetos: criar, validar, atualizar contexto, listar e escopo por userId', async () => {
  const created = await createProject({
    name: 'Meu projeto',
    description: 'Teste de CRUD',
    format: { aspectRatio: '9:16', targetDurationSec: 45, fps: 24 },
  });
  assert.ok(created.projectId);
  assert.equal(created.status, 'draft');
  assert.equal(created.format.aspectRatio, '9:16');
  assert.equal(created.format.targetDurationSec, 45);
  assert.equal(created.workflow.nodes.length, 12);
  assert.equal(created.workflow.edges.length, 11);
  assert.equal(created.scenes.length, 0);
  assert.deepEqual(created.gateValidity, { storyboard: false, keyframes: false, final: false });
  assert.ok(created.hashes.storyboard);
  assert.equal(created.activeJob, null);

  const noName = await postJson(srv.baseUrl, '/api/v1/projects', { name: '   ' });
  assert.equal(noName.status, 400);
  assert.equal(noName.body.code, 'VALIDATION_ERROR');

  const badAspect = await postJson(srv.baseUrl, '/api/v1/projects', { name: 'X', format: { aspectRatio: '2:1' } });
  assert.equal(badAspect.status, 400);

  const oldContextHash = created.hashes.storyboard;
  const updated = await api<any>(srv.baseUrl, `/api/v1/projects/${created.projectId}`, {
    method: 'PATCH',
    body: JSON.stringify({
      context: {
        briefing: 'Briefing do café',
        visualStyle: 'luz natural',
        palette: ['#112233'],
        restrictions: ['não mostrar marca concorrente'],
        characters: [{ name: 'Marina' }],
      },
    }),
  });
  assert.equal(updated.status, 200, JSON.stringify(updated.body));
  const project = updated.body.data;
  assert.equal(project.context.briefing, 'Briefing do café');
  assert.equal(project.context.characters.length, 1);
  assert.ok(project.context.characters[0].characterId);
  assert.notEqual(project.hashes.storyboard, oldContextHash);

  const list = await api<any>(srv.baseUrl, '/api/v1/projects?limit=10');
  assert.equal(list.status, 200);
  assert.ok(list.body.data.items.some((item: any) => item.projectId === created.projectId));

  // Documento de outro userId não aparece nem por id (escopo do repository).
  const foreign = { ...created, projectId: '00000000-0000-4000-8000-000000000123', userId: 'outro', name: 'Projeto de outro usuário' };
  db.insert('projects', foreign);
  const listAfter = await api<any>(srv.baseUrl, '/api/v1/projects?limit=50');
  assert.equal(listAfter.body.data.items.some((item: any) => item.projectId === foreign.projectId), false);
  const foreignGet = await api(srv.baseUrl, `/api/v1/projects/${foreign.projectId}`);
  assert.equal(foreignGet.status, 404);

  const removed = await api<any>(srv.baseUrl, `/api/v1/projects/${created.projectId}`, { method: 'DELETE' });
  assert.equal(removed.status, 200);
  const missing = await api(srv.baseUrl, `/api/v1/projects/${created.projectId}`);
  assert.equal(missing.status, 404);
});

test('cenas, roteiro aprovado e invalidação por hash (editar, reordenar, excluir)', async () => {
  const project = await createProject({ name: 'Cenas', format: { aspectRatio: '16:9', targetDurationSec: 10, fps: 24 } });
  const id = project.projectId as string;

  const earlyApprove = await approve(id, 'storyboard');
  assert.equal(earlyApprove.status, 409);
  assert.equal(earlyApprove.body.code, 'GATE_NOT_READY');

  let current = await addScene(id, { title: 'Cena 1', action: 'Abrir com o produto', durationSec: 5 });
  assert.equal(current.scenes.length, 1);
  assert.equal(current.status, 'in_progress');
  assert.equal(current.scenes[0].status, 'draft');
  current = await addScene(id, { title: 'Cena 2', action: 'Detalhe do produto', durationSec: 5 });
  assert.equal(current.scenes.length, 2);
  assert.deepEqual(current.scenes.map((scene: any) => scene.order), [0, 1]);

  const approvedStoryboard = await approve(id, 'storyboard', 'roteiro ok');
  assert.equal(approvedStoryboard.status, 200, JSON.stringify(approvedStoryboard.body));
  current = approvedStoryboard.body.data;
  assert.equal(current.gates.storyboard.status, 'approved');
  assert.equal(current.gates.storyboard.hash, current.hashes.storyboard);
  assert.equal(current.gateValidity.storyboard, true);

  // Editar a cena invalida o roteiro aprovado (hash diverge → pending).
  const scene1 = current.scenes[0];
  const edited = await api<any>(srv.baseUrl, `/api/v1/projects/${id}/scenes/${scene1.sceneId}`, {
    method: 'PATCH',
    body: JSON.stringify({ title: 'Cena 1 (revisada)' }),
  });
  assert.equal(edited.status, 200, JSON.stringify(edited.body));
  current = edited.body.data;
  assert.equal(current.scenes[0].title, 'Cena 1 (revisada)');
  assert.equal(current.gates.storyboard.status, 'pending');
  assert.equal(current.gates.storyboard.hash, null);
  assert.equal(current.gateValidity.storyboard, false);
  assert.notEqual(current.hashes.storyboard, approvedStoryboard.body.data.hashes.storyboard);

  // Reaprovar e reordenar → invalida de novo.
  assert.equal((await approve(id, 'storyboard')).status, 200);
  const badOrder = await api(srv.baseUrl, `/api/v1/projects/${id}/scenes/reorder`, {
    method: 'PUT',
    body: JSON.stringify({ sceneIds: [scene1.sceneId] }),
  });
  assert.equal(badOrder.status, 400);

  current = await getProject(id);
  const ids = current.scenes.map((scene: any) => scene.sceneId);
  const reordered = await api<any>(srv.baseUrl, `/api/v1/projects/${id}/scenes/reorder`, {
    method: 'PUT',
    body: JSON.stringify({ sceneIds: [ids[1], ids[0]] }),
  });
  assert.equal(reordered.status, 200);
  current = reordered.body.data;
  assert.deepEqual(current.scenes.map((scene: any) => scene.sceneId), [ids[1], ids[0]]);
  assert.deepEqual(current.scenes.map((scene: any) => scene.order), [0, 1]);
  assert.equal(current.gates.storyboard.status, 'pending');

  // Excluir cena também invalida; aprovar de novo funciona.
  assert.equal((await approve(id, 'storyboard')).status, 200);
  const removed = await api<any>(srv.baseUrl, `/api/v1/projects/${id}/scenes/${ids[1]}`, { method: 'DELETE' });
  assert.equal(removed.status, 200);
  current = removed.body.data;
  assert.equal(current.scenes.length, 1);
  assert.equal(current.scenes[0].order, 0);
  assert.equal(current.gates.storyboard.status, 'pending');
  assert.equal((await approve(id, 'storyboard')).status, 200);

  const missingScene = await api(srv.baseUrl, `/api/v1/projects/${id}/scenes/nao-existe`, {
    method: 'PATCH',
    body: JSON.stringify({ title: 'x' }),
  });
  assert.equal(missingScene.status, 404);
  assert.equal(missingScene.body.code, 'SCENE_NOT_FOUND');
});

test('workflow: padrão, salvar, validar ciclos/entradas e restaurar', async () => {
  const project = await createProject({ name: 'Workflow', format: { aspectRatio: '16:9', targetDurationSec: 10, fps: 24 } });
  const id = project.projectId as string;

  const defaults = await api<any>(srv.baseUrl, '/api/v1/engine/default-workflow');
  assert.equal(defaults.status, 200);
  assert.equal(defaults.body.data.nodes.length, 12);
  assert.equal(defaults.body.data.edges.length, 11);

  const workflow = defaultWorkflow();
  const cyclic = { nodes: workflow.nodes, edges: [...workflow.edges, { id: 'back', source: 'output', target: 'input' }] };
  const cycle = await api(srv.baseUrl, `/api/v1/projects/${id}/workflow`, { method: 'PUT', body: JSON.stringify(cyclic) });
  assert.equal(cycle.status, 400);
  assert.equal(cycle.body.code, 'WORKFLOW_INVALID');

  const noOutput = { nodes: workflow.nodes.filter((node) => node.type !== 'output'), edges: workflow.edges };
  const invalid = await api(srv.baseUrl, `/api/v1/projects/${id}/workflow`, { method: 'PUT', body: JSON.stringify(noOutput) });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.body.code, 'WORKFLOW_INVALID');

  const saved = await api<any>(srv.baseUrl, `/api/v1/projects/${id}/workflow`, {
    method: 'PUT',
    body: JSON.stringify({ nodes: workflow.nodes, edges: workflow.edges }),
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.ok(saved.body.data.workflow.updatedAt);

  const reset = await postJson<any>(srv.baseUrl, `/api/v1/projects/${id}/workflow/reset`, {});
  assert.equal(reset.status, 200);
  assert.equal(reset.body.data.workflow.updatedAt, null);
  assert.equal(reset.body.data.workflow.nodes.length, 12);
});

test('lock do projeto, cancelamento na fila, gate pendente e rejeição', { skip: false }, async () => {
  const project = await createProject({ name: 'Lock e gates', format: { aspectRatio: '16:9', targetDurationSec: 6, fps: 24 } });
  const id = project.projectId as string;
  let current = await addScene(id, { title: 'Cena única', action: 'Ação da cena', durationSec: 6 });
  const sceneId = current.scenes[0].sceneId as string;
  assert.equal((await approve(id, 'storyboard')).status, 200);

  const firstRun = await runProject(id);
  assert.equal(firstRun.status, 202, JSON.stringify(firstRun.body));
  const jobA = firstRun.body.data.job;
  assert.equal(jobA.type, 'workflow');
  assert.equal(jobA.status, 'queued');
  assert.equal(firstRun.body.data.project.status, 'in_progress');

  const secondRun = await runProject(id);
  assert.equal(secondRun.status, 409);
  assert.equal(secondRun.body.code, 'PROJECT_LOCKED');

  const workflowLocked = await api(srv.baseUrl, `/api/v1/projects/${id}/workflow`, { method: 'PUT', body: JSON.stringify(defaultWorkflow()) });
  assert.equal(workflowLocked.status, 409);
  assert.equal(workflowLocked.body.code, 'PROJECT_LOCKED');

  const approveLocked = await approve(id, 'storyboard');
  assert.equal(approveLocked.status, 409);
  assert.equal(approveLocked.body.code, 'PROJECT_LOCKED');

  // Cancelar na fila libera o lock.
  const cancelled = await postJson<any>(srv.baseUrl, `/api/v1/jobs/${jobA.jobId}/cancel`, {});
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.body.data.status, 'cancelled');

  // Roda de novo: keyframes (SVG, não precisa de ffmpeg) → para no gate keyframes.
  const runB = await runProject(id);
  assert.equal(runB.status, 202, JSON.stringify(runB.body));
  await drainQueue();
  const jobB = (await jobsFor(id)).find((job) => job.jobId === runB.body.data.job.jobId);
  assert.ok(jobB);
  assert.equal(jobB.status, 'done', JSON.stringify(jobB.error));
  assert.equal(jobB.result.waitingApproval, 'keyframes');

  current = await getProject(id);
  assert.equal(current.status, 'awaiting_approval');
  assert.equal(current.gates.storyboard.status, 'approved');
  assert.equal(current.gates.keyframes.status, 'pending');
  assert.equal(current.scenes[0].keyframeAssetId !== null, true);
  assert.equal(current.scenes[0].status, 'keyframe_ready');

  // Rejeitar exige motivo; rejeitado não apaga o keyframe e o fluxo para de novo no mesmo gate.
  const emptyReject = await postJson(srv.baseUrl, `/api/v1/projects/${id}/gates/keyframes/reject`, { note: '   ' });
  assert.equal(emptyReject.status, 400);
  const rejected = await postJson<any>(srv.baseUrl, `/api/v1/projects/${id}/gates/keyframes/reject`, { note: 'Keyframe precisa de ajuste' });
  assert.equal(rejected.status, 200, JSON.stringify(rejected.body));
  assert.equal(rejected.body.data.gates.keyframes.status, 'rejected');
  assert.equal(rejected.body.data.gates.keyframes.note, 'Keyframe precisa de ajuste');
  assert.equal(rejected.body.data.status, 'in_progress');
  assert.ok(rejected.body.data.scenes[0].keyframeAssetId);

  const runC = await runProject(id);
  assert.equal(runC.status, 202);
  await drainQueue();
  const jobC = (await jobsFor(id)).find((job) => job.jobId === runC.body.data.job.jobId);
  assert.equal(jobC.result.waitingApproval, 'keyframes');
  current = await getProject(id);
  assert.equal(current.gates.keyframes.status, 'rejected');
  assert.equal(current.status, 'awaiting_approval');

  // Aprovar depois de rejeitar é permitido (precondições ok).
  const approved = await approve(id, 'keyframes', 'agora ficou bom');
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  assert.equal(approved.body.data.gates.keyframes.status, 'approved');
  assert.equal(approved.body.data.gates.keyframes.note, 'agora ficou bom');

  // Rejeitar um gate já aprovado e válido → 409.
  const rejectApproved = await postJson(srv.baseUrl, `/api/v1/projects/${id}/gates/keyframes/reject`, { note: 'x' });
  assert.equal(rejectApproved.status, 409);
  assert.equal(rejectApproved.body.code, 'CONFLICT');

  // Gate final ainda bloqueado; rerun render liberado pois keyframes está válido.
  const finalBlocked = await approve(id, 'final');
  assert.equal(finalBlocked.status, 409);
  assert.equal(finalBlocked.body.code, 'GATE_NOT_READY');
  assert.equal(typeof sceneId, 'string');
});

test('fluxo completo em mock: roteiro → keyframes → render/QA/montagem → completed (idempotente, com edição e rerun)', { skip: ffmpegSkip }, async () => {
  const project = await createProject({
    name: 'Principal',
    format: { aspectRatio: '16:9', targetDurationSec: 6, fps: 24 },
    context: {
      briefing: 'Xícara de café artesanal',
      visualStyle: 'luz natural da manhã',
      tone: 'inspirador',
      palette: ['#1b1f3a', '#3b2a6b', '#22d3ee'],
      characters: [{ name: 'Marina' }],
      products: [{ name: 'Café Aurora' }],
    },
  });
  const id = project.projectId as string;

  // 1) Run 1 → LLM mock gera 3 cenas (sceneCount padrão) → para no gate Roteiro.
  const run1 = await runProject(id);
  assert.equal(run1.status, 202);
  await drainQueue();
  const job1 = (await jobsFor(id)).find((job) => job.jobId === run1.body.data.job.jobId);
  assert.equal(job1.status, 'done', JSON.stringify(job1.error));
  assert.equal(job1.result.waitingApproval, 'storyboard');

  let current = await getProject(id);
  assert.equal(current.status, 'awaiting_approval');
  assert.equal(current.scenes.length, 3);
  assert.equal(current.scenes.reduce((sum: number, scene: any) => sum + scene.durationSec, 0), 6);
  assert.ok(current.scenes.every((scene: any) => scene.status === 'draft' && scene.keyframeAssetId === null));
  assert.ok(current.scenes[0].prompt.includes('Xícara de café artesanal'));
  assert.ok(current.scenes[0].prompt.includes('Marina'));
  assert.ok(current.scenes[0].prompt.includes('Café Aurora'));
  assert.equal(current.gates.storyboard.status, 'pending');
  assert.equal(current.gates.keyframes.status, 'idle');
  assert.equal(current.finalAssetId, null);

  const keyframesTooEarly = await approve(id, 'keyframes');
  assert.equal(keyframesTooEarly.status, 409);
  assert.equal(keyframesTooEarly.body.code, 'GATE_NOT_READY');

  // 2) Aprovar roteiro → Run 2 → keyframes SVG → para no gate Keyframes.
  const storyboardApproved = await approve(id, 'storyboard', 'roteiro aprovado');
  assert.equal(storyboardApproved.status, 200, JSON.stringify(storyboardApproved.body));
  current = storyboardApproved.body.data;
  assert.equal(current.gates.storyboard.hash, current.hashes.storyboard);
  assert.equal(current.status, 'in_progress');

  const run2 = await runProject(id);
  assert.equal(run2.status, 202);
  await drainQueue();
  const job2 = (await jobsFor(id)).find((job) => job.jobId === run2.body.data.job.jobId);
  assert.equal(job2.status, 'done', JSON.stringify(job2.error));
  assert.equal(job2.result.waitingApproval, 'keyframes');

  current = await getProject(id);
  assert.equal(current.status, 'awaiting_approval');
  assert.ok(current.scenes.every((scene: any) => typeof scene.keyframeAssetId === 'string' && scene.status === 'keyframe_ready'));
  assert.equal(current.scenes.every((scene: any) => scene.motionAssetId === null), true);
  assert.equal(current.gates.keyframes.status, 'pending');
  const keyframeId = current.scenes[0].keyframeAssetId as string;
  const keyframeAsset = current.assets[keyframeId];
  assert.ok(keyframeAsset);
  assert.equal(keyframeAsset.kind, 'keyframe');
  assert.equal(keyframeAsset.meta.mock, true);
  assert.ok(keyframeAsset.url.startsWith('/files/assets/local/projects/'));
  const keyframeResponse = await fetch(`${srv.baseUrl}${keyframeAsset.url}`);
  assert.equal(keyframeResponse.status, 200);
  const keyframeSvg = await keyframeResponse.text();
  assert.ok(keyframeSvg.includes('KEYFRAME SIMULADO'));
  assert.ok(keyframeSvg.includes('Cena 01'));

  const finalTooEarly = await approve(id, 'final');
  assert.equal(finalTooEarly.status, 409);
  assert.equal(finalTooEarly.body.code, 'GATE_NOT_READY');

  // 3) Aprovar keyframes → Run 3 → movimento/redesenho/QA/pós/montagem → para no gate Corte final.
  const keyframesApproved = await approve(id, 'keyframes', 'keyframes ok');
  assert.equal(keyframesApproved.status, 200, JSON.stringify(keyframesApproved.body));

  const run3 = await runProject(id);
  assert.equal(run3.status, 202);
  await drainQueue();
  const job3 = (await jobsFor(id)).find((job) => job.jobId === run3.body.data.job.jobId);
  assert.equal(job3.status, 'done', JSON.stringify(job3.error));
  assert.equal(job3.result.waitingApproval, 'final');

  current = await getProject(id);
  assert.equal(current.status, 'awaiting_approval');
  assert.equal(current.gates.final.status, 'pending');
  assert.ok(current.finalAssetId);
  for (const scene of current.scenes) {
    assert.ok(scene.motionAssetId, 'motion');
    assert.ok(scene.redrawAssetId, 'redraw');
    assert.ok(scene.clipAssetId, 'clip');
    assert.equal(scene.qa.status, 'passed');
    assert.equal(scene.qa.score, 1);
    assert.equal(scene.status, 'clip_ready');
  }
  const finalAsset = current.assets[current.finalAssetId];
  assert.ok(finalAsset);
  assert.equal(finalAsset.kind, 'final');
  assert.equal(finalAsset.mime, 'video/mp4');
  assert.equal(finalAsset.meta.mock, true);
  assert.equal(finalAsset.meta.durationSec, 6);
  assert.equal(finalAsset.meta.width, 1280);
  assert.equal(finalAsset.meta.height, 720);
  const finalRange = await fetch(`${srv.baseUrl}${finalAsset.url}`, { headers: { Range: 'bytes=0-99' } });
  assert.equal(finalRange.status, 206);
  assert.equal(finalRange.headers.get('content-type'), 'video/mp4');

  // 4) Aprovar corte final → completed.
  const finalApproved = await approve(id, 'final', 'corte aprovado');
  assert.equal(finalApproved.status, 200, JSON.stringify(finalApproved.body));
  current = finalApproved.body.data;
  assert.equal(current.status, 'completed');
  assert.equal(current.gates.final.hash, current.hashes.final);
  assert.deepEqual(current.gateValidity, { storyboard: true, keyframes: true, final: true });
  assert.equal(current.stats.progressPercent, 100);

  // 5) Rodar de novo não refaz nada (idempotente): mesmo final e mesmos clipes.
  const finalId = current.finalAssetId as string;
  const clipIds = current.scenes.map((scene: any) => scene.clipAssetId);
  const keyframesIds = current.scenes.map((scene: any) => scene.keyframeAssetId);
  const run4 = await runProject(id);
  assert.equal(run4.status, 202);
  await drainQueue();
  const job4 = (await jobsFor(id)).find((job) => job.jobId === run4.body.data.job.jobId);
  assert.equal(job4.status, 'done', JSON.stringify(job4.error));
  assert.equal(job4.result.completed, true);
  current = await getProject(id);
  assert.equal(current.status, 'completed');
  assert.equal(current.finalAssetId, finalId);
  assert.deepEqual(current.scenes.map((scene: any) => scene.clipAssetId), clipIds);
  assert.deepEqual(current.scenes.map((scene: any) => scene.keyframeAssetId), keyframesIds);

  // 6) Editar a cena 1 (título) limpa keyframe/clipes dela, zera o final e invalida os gates.
  const scene1 = current.scenes[0];
  const edited = await api<any>(srv.baseUrl, `/api/v1/projects/${id}/scenes/${scene1.sceneId}`, {
    method: 'PATCH',
    body: JSON.stringify({ title: 'Abertura (revisada)' }),
  });
  assert.equal(edited.status, 200, JSON.stringify(edited.body));
  current = edited.body.data;
  assert.equal(current.status, 'in_progress');
  assert.equal(current.finalAssetId, null);
  assert.equal(current.scenes[0].keyframeAssetId, null);
  assert.equal(current.scenes[0].clipAssetId, null);
  assert.equal(current.scenes[0].status, 'draft');
  assert.equal(current.scenes[1].keyframeAssetId, keyframesIds[1]);
  assert.equal(current.scenes[1].clipAssetId, clipIds[1]);
  assert.deepEqual(current.gateValidity, { storyboard: false, keyframes: false, final: false });
  assert.equal(current.gates.storyboard.status, 'pending');
  assert.equal(current.gates.keyframes.status, 'pending');
  assert.equal(current.gates.final.status, 'pending');

  // Reaprovar e rodar: gera só o keyframe da cena editada e para no gate keyframes.
  assert.equal((await approve(id, 'storyboard')).status, 200);
  const run5 = await runProject(id);
  assert.equal(run5.status, 202);
  await drainQueue();
  const job5 = (await jobsFor(id)).find((job) => job.jobId === run5.body.data.job.jobId);
  assert.equal(job5.status, 'done', JSON.stringify(job5.error));
  assert.equal(job5.result.waitingApproval, 'keyframes');
  current = await getProject(id);
  assert.ok(current.scenes[0].keyframeAssetId);
  assert.notEqual(current.scenes[0].keyframeAssetId, keyframesIds[0]);
  assert.equal(current.scenes[1].keyframeAssetId, keyframesIds[1]);
  assert.equal(current.scenes[1].clipAssetId, clipIds[1]);

  // Aprovar keyframes → rodar: renderiza a cena editada e recompõe o final (novo id).
  assert.equal((await approve(id, 'keyframes')).status, 200);
  const run6 = await runProject(id);
  assert.equal(run6.status, 202);
  await drainQueue();
  const job6 = (await jobsFor(id)).find((job) => job.jobId === run6.body.data.job.jobId);
  assert.equal(job6.status, 'done', JSON.stringify(job6.error));
  assert.equal(job6.result.waitingApproval, 'final');
  current = await getProject(id);
  assert.ok(current.scenes[0].clipAssetId);
  assert.equal(current.scenes[1].clipAssetId, clipIds[1]);
  assert.ok(current.finalAssetId);
  assert.notEqual(current.finalAssetId, finalId);
  assert.equal((await approve(id, 'final')).status, 200);

  // 7) Rerun de cena (keyframe): limpa a cena, invalida gates a jusante; render bloqueado até reaprovar keyframes.
  current = await getProject(id);
  const rerun = await postJson<any>(srv.baseUrl, `/api/v1/projects/${id}/scenes/${current.scenes[0].sceneId}/rerun`, { stage: 'keyframe' });
  assert.equal(rerun.status, 202, JSON.stringify(rerun.body));
  assert.equal(rerun.body.data.job.type, 'scene');
  await drainQueue();
  const rerunJob = (await jobsFor(id)).find((job) => job.jobId === rerun.body.data.job.jobId);
  assert.equal(rerunJob.status, 'done', JSON.stringify(rerunJob.error));
  assert.equal(rerunJob.result.stage, 'keyframe');
  current = await getProject(id);
  assert.equal(current.status, 'in_progress');
  assert.equal(current.finalAssetId, null);
  assert.equal(current.gateValidity.storyboard, true);
  assert.equal(current.gateValidity.keyframes, false);
  assert.equal(current.gates.keyframes.status, 'pending');

  const renderBlocked = await postJson(srv.baseUrl, `/api/v1/projects/${id}/scenes/${current.scenes[0].sceneId}/rerun`, { stage: 'render' });
  assert.equal(renderBlocked.status, 409);
  assert.equal(renderBlocked.body.code, 'GATE_NOT_READY');

  // Rerun render liberado com keyframes aprovados: roda video → redraw → qa → post só da cena; invalida o final.
  assert.equal((await approve(id, 'keyframes')).status, 200);
  current = await getProject(id);
  const oldClip = current.scenes[0].clipAssetId;
  const renderRerun = await postJson<any>(srv.baseUrl, `/api/v1/projects/${id}/scenes/${current.scenes[0].sceneId}/rerun`, { stage: 'render' });
  assert.equal(renderRerun.status, 202, JSON.stringify(renderRerun.body));
  await drainQueue();
  const renderJob = (await jobsFor(id)).find((job) => job.jobId === renderRerun.body.data.job.jobId);
  assert.equal(renderJob.status, 'done', JSON.stringify(renderJob.error));
  assert.equal(renderJob.result.stage, 'render');
  current = await getProject(id);
  assert.equal(current.finalAssetId, null);
  assert.ok(current.scenes[0].clipAssetId);
  assert.notEqual(current.scenes[0].clipAssetId, oldClip);
  assert.equal(current.scenes[0].qa.status, 'passed');
  assert.equal(current.gateValidity.keyframes, true);
  assert.equal(current.gates.final.status, 'pending');

  // Rodar para recompor e aprovar o corte final de novo.
  const run7 = await runProject(id);
  assert.equal(run7.status, 202);
  await drainQueue();
  const job7 = (await jobsFor(id)).find((job) => job.jobId === run7.body.data.job.jobId);
  assert.equal(job7.status, 'done', JSON.stringify(job7.error));
  assert.equal(job7.result.waitingApproval, 'final');
  const finalAgain = await approve(id, 'final');
  assert.equal(finalAgain.status, 200);
  assert.equal(finalAgain.body.data.status, 'completed');
});

test('salvar take no projeto: keyframe/clipe/referência, conflito sem replace, tipo inválido e vínculo no take', { skip: ffmpegSkip }, async () => {
  const project = await createProject({ name: 'Salvar take', format: { aspectRatio: '16:9', targetDurationSec: 10, fps: 24 } });
  const id = project.projectId as string;
  let current = await addScene(id, { title: 'Cena via take', action: 'Mostrar o take', durationSec: 5 });
  const sceneId = current.scenes[0].sceneId as string;
  assert.equal((await approve(id, 'storyboard')).status, 200);
  const contextHashBefore = (await getProject(id)).hashes.storyboard;

  // Take de imagem concluído
  const imageCreated = await postJson<any>(srv.baseUrl, '/api/v1/generations', {
    kind: 'image',
    modelId: 'mock-image',
    prompt: 'Xícara azul sobre a mesa',
    params: { aspectRatio: '16:9', resolution: '768' },
  });
  assert.equal(imageCreated.status, 201);
  const imageId = imageCreated.body.data.generationId as string;
  await drainQueue();

  // Take ativo (na fila) não pode ser salvo
  const activeTake = await postJson<any>(srv.baseUrl, '/api/v1/generations', {
    kind: 'image',
    modelId: 'mock-image',
    prompt: 'Ainda na fila',
  });
  const activeSave = await postJson(srv.baseUrl, `/api/v1/generations/${activeTake.body.data.generationId}/save-to-project`, {
    projectId: id,
    sceneId,
    target: 'keyframe',
  });
  assert.equal(activeSave.status, 409);
  assert.equal(activeSave.body.code, 'CONFLICT');
  await postJson(srv.baseUrl, `/api/v1/generations/${activeTake.body.data.generationId}/cancel`, {});

  // Salvar como keyframe
  const savedKeyframe = await postJson<any>(srv.baseUrl, `/api/v1/generations/${imageId}/save-to-project`, {
    projectId: id,
    sceneId,
    target: 'keyframe',
  });
  assert.equal(savedKeyframe.status, 200, JSON.stringify(savedKeyframe.body));
  const keyframe = savedKeyframe.body.data.asset;
  current = savedKeyframe.body.data.project;
  assert.equal(keyframe.kind, 'keyframe');
  assert.equal(keyframe.projectId, id);
  assert.equal(keyframe.meta.mock, true);
  assert.equal(keyframe.meta.savedFromTake, imageId);
  assert.equal(current.scenes[0].keyframeAssetId, keyframe.assetId);
  assert.equal(current.scenes[0].status, 'keyframe_ready');
  assert.equal(current.gateValidity.storyboard, true); // keyframe não afeta o hash do roteiro
  assert.ok(current.assets[keyframe.assetId]);
  const fileResponse = await fetch(`${srv.baseUrl}${keyframe.url}`);
  assert.equal(fileResponse.status, 200);
  assert.ok((await fileResponse.text()).includes('IMAGEM SIMULADA'));

  const takeAfter = await api<any>(srv.baseUrl, `/api/v1/generations/${imageId}`);
  assert.equal(takeAfter.body.data.projectId, id);

  // Sem replace → conflito; com replace → troca
  const conflict = await postJson(srv.baseUrl, `/api/v1/generations/${imageId}/save-to-project`, { projectId: id, sceneId, target: 'keyframe' });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.code, 'CONFLICT');
  const replaced = await postJson<any>(srv.baseUrl, `/api/v1/generations/${imageId}/save-to-project`, {
    projectId: id,
    sceneId,
    target: 'keyframe',
    replace: true,
  });
  assert.equal(replaced.status, 200);
  assert.notEqual(replaced.body.data.asset.assetId, keyframe.assetId);

  // Take de imagem como clipe → tipo inválido
  const wrongKind = await postJson(srv.baseUrl, `/api/v1/generations/${imageId}/save-to-project`, { projectId: id, sceneId, target: 'clip' });
  assert.equal(wrongKind.status, 400);
  assert.equal(wrongKind.body.code, 'UNSUPPORTED_MEDIA');

  // Salvar como referência do projeto → entra no hash de contexto e invalida o roteiro
  const savedRef = await postJson<any>(srv.baseUrl, `/api/v1/generations/${imageId}/save-to-project`, { projectId: id, target: 'reference' });
  assert.equal(savedRef.status, 200, JSON.stringify(savedRef.body));
  current = savedRef.body.data.project;
  assert.equal(current.referenceAssetIds.length, 1);
  assert.equal(current.gateValidity.storyboard, false);
  assert.equal(current.gates.storyboard.status, 'pending');
  assert.notEqual(current.hashes.storyboard, contextHashBefore);

  // Take de vídeo: clipe ok; keyframe inválido
  const videoCreated = await postJson<any>(srv.baseUrl, '/api/v1/generations', {
    kind: 'video',
    modelId: 'mock-video',
    prompt: 'Câmera aproximando devagar',
    params: { aspectRatio: '16:9', resolution: '480p', durationSec: 2 },
  });
  assert.equal(videoCreated.status, 201);
  const videoId = videoCreated.body.data.generationId as string;
  await drainQueue();

  const videoAsKeyframe = await postJson(srv.baseUrl, `/api/v1/generations/${videoId}/save-to-project`, { projectId: id, sceneId, target: 'keyframe' });
  assert.equal(videoAsKeyframe.status, 400);
  assert.equal(videoAsKeyframe.body.code, 'UNSUPPORTED_MEDIA');

  const savedClip = await postJson<any>(srv.baseUrl, `/api/v1/generations/${videoId}/save-to-project`, { projectId: id, sceneId, target: 'clip' });
  assert.equal(savedClip.status, 200, JSON.stringify(savedClip.body));
  current = savedClip.body.data.project;
  assert.equal(current.scenes[0].clipAssetId, savedClip.body.data.asset.assetId);
  assert.equal(current.scenes[0].status, 'clip_ready');
  assert.equal(savedClip.body.data.asset.kind, 'clip');

  // Erros de existência
  const missingProject = await postJson(srv.baseUrl, `/api/v1/generations/${imageId}/save-to-project`, { projectId: 'nao-existe', target: 'reference' });
  assert.equal(missingProject.status, 404);
  const missingScene = await postJson(srv.baseUrl, `/api/v1/generations/${imageId}/save-to-project`, { projectId: id, sceneId: 'nao-existe', target: 'keyframe' });
  assert.equal(missingScene.status, 404);
  assert.equal(missingScene.body.code, 'SCENE_NOT_FOUND');

  // Excluir projeto com job ativo → 409; cancelar e excluir → ok.
  const activeRun = await runProject(id);
  assert.equal(activeRun.status, 202);
  const deleteLocked = await api(srv.baseUrl, `/api/v1/projects/${id}`, { method: 'DELETE' });
  assert.equal(deleteLocked.status, 409);
  assert.equal(deleteLocked.body.code, 'PROJECT_LOCKED');
  await postJson(srv.baseUrl, `/api/v1/jobs/${activeRun.body.data.job.jobId}/cancel`, {});
  const deleted = await api(srv.baseUrl, `/api/v1/projects/${id}`, { method: 'DELETE' });
  assert.equal(deleted.status, 200);
  const gone = await api(srv.baseUrl, `/api/v1/projects/${id}`);
  assert.equal(gone.status, 404);
});
