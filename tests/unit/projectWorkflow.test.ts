import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ApiError } from '../../src/exceptions/ApiError.ts';
import { defaultWorkflow, validateWorkflow } from '../../src/modules/projects/projectWorkflow.ts';

test('grafo padrão é válido e segue input → llm → gate → image → gate → video → redraw → qa → post → compose → gate → output', () => {
  const workflow = defaultWorkflow();
  const validated = validateWorkflow(workflow);
  assert.deepEqual(
    validated.order.map((node) => node.type),
    ['input', 'llm', 'gate', 'image', 'gate', 'video', 'redraw', 'qa', 'post', 'compose', 'gate', 'output'],
  );
  assert.deepEqual(
    validated.order.filter((node) => node.type === 'gate').map((node) => node.gate),
    ['storyboard', 'keyframes', 'final'],
  );
});

test('workflow com ciclo → WORKFLOW_CYCLE', () => {
  const workflow = defaultWorkflow();
  const firstEdge = workflow.edges[0];
  const secondEdge = workflow.edges[1];
  assert.ok(firstEdge && secondEdge);
  workflow.edges.push({ id: 'back', source: 'llm', target: 'input' });
  assert.throws(
    () => validateWorkflow(workflow),
    (error: unknown) => error instanceof ApiError && error.code === 'WORKFLOW_INVALID',
  );
  // ciclo verdadeiro no caminho: input → llm → gate → image → llm
  const cyclic = {
    nodes: workflow.nodes.filter((node) => ['input', 'llm', 'gate-storyboard', 'image', 'output'].includes(node.id)),
    edges: [
      { id: 'e1', source: 'input', target: 'llm' },
      { id: 'e2', source: 'llm', target: 'gate-storyboard' },
      { id: 'e3', source: 'gate-storyboard', target: 'image' },
      { id: 'e4', source: 'image', target: 'llm' },
    ],
  };
  assert.throws(
    () => validateWorkflow(cyclic),
    (error: unknown) => error instanceof ApiError && error.code === 'WORKFLOW_CYCLE',
  );
});

test('workflow sem saída ou com duas entradas → WORKFLOW_INVALID', () => {
  const workflow = defaultWorkflow();
  assert.throws(
    () => validateWorkflow({ nodes: workflow.nodes.filter((node) => node.type !== 'output'), edges: workflow.edges }),
    (error: unknown) => error instanceof ApiError && error.code === 'WORKFLOW_INVALID',
  );

  const twoInputs = defaultWorkflow();
  twoInputs.nodes.push({ id: 'input2', type: 'input', label: 'Outra entrada', position: { x: 0, y: 0 }, params: {} });
  assert.throws(
    () => validateWorkflow(twoInputs),
    (error: unknown) => error instanceof ApiError && error.code === 'WORKFLOW_INVALID',
  );
});

test('gate sem chave ou tipo desconhecido → WORKFLOW_INVALID', () => {
  const workflow = defaultWorkflow();
  const gate = workflow.nodes.find((node) => node.id === 'gate-storyboard');
  assert.ok(gate);
  delete gate.gate;
  assert.throws(
    () => validateWorkflow(workflow),
    (error: unknown) => error instanceof ApiError && error.code === 'WORKFLOW_INVALID',
  );

  const badType = defaultWorkflow();
  (badType.nodes[0] as unknown as Record<string, unknown>)['type'] = 'magia';
  assert.throws(
    () => validateWorkflow(badType),
    (error: unknown) => error instanceof ApiError && error.code === 'WORKFLOW_INVALID',
  );
});
