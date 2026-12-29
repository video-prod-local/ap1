import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseSrt } from '../../src/modules/editor/editorComposer.ts';

test('parseSrt: interpreta SRT com BOM/CRLF, tags HTML, múltiplas linhas e ignora blocos inválidos', () => {
  const srt = '\uFEFF1\r\n00:00:00,500 --> 00:00:02,000\r\nOlá <i>mundo</i>!\r\nSegunda linha\r\n\r\n2\r\n00:00:02,500 --> 00:00:04,000 align:start position:0%\r\nCafé &amp; pão\r\n\r\nbloco inválido sem tempo\r\n\r\n3\r\n00:00:05,000 --> 00:00:04,000\r\nduração negativa\r\n\r\n4\r\n00:00:06,000 --> 00:00:07,250\r\n\r\n';
  const cues = parseSrt(srt);
  assert.equal(cues.length, 2);
  assert.equal(cues[0]?.startSec, 0.5);
  assert.equal(cues[0]?.endSec, 2);
  assert.equal(cues[0]?.text, 'Olá mundo!\nSegunda linha');
  assert.equal(cues[1]?.startSec, 2.5);
  assert.equal(cues[1]?.endSec, 4);
  assert.equal(cues[1]?.text, 'Café & pão');
});

test('parseSrt: vazio, sem setas, sem horas e milissegundos com ponto', () => {
  assert.deepEqual(parseSrt(''), []);
  assert.deepEqual(parseSrt('texto qualquer\nsem tempo'), []);
  const cues = parseSrt('1\n00:01,250 --> 00:02.5\nOi\n');
  assert.equal(cues.length, 1);
  assert.equal(cues[0]?.startSec, 1.25);
  assert.equal(cues[0]?.endSec, 2.5);
  assert.equal(cues[0]?.text, 'Oi');
});
