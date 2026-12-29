import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { env } from '../../src/config/env.ts';
import { JsonDatabase } from '../../src/providers/jsonDb.ts';

interface Item {
  id: string;
  name: string;
  count: number;
}

test('JsonDatabase persiste em arquivo JSON, recarrega e aplica update/remove', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'estudio-db-test-'));
  const previous = env.DATA_FILE;
  env.DATA_FILE = path.join(dir, 'db.json');
  try {
    const db1 = new JsonDatabase();
    db1.load();
    db1.insert<Item>('items', { id: 'a', name: 'primeiro', count: 1 });
    db1.insert<Item>('items', { id: 'b', name: 'segundo', count: 2 });
    db1.update<Item>('items', (doc) => doc.id === 'a', (doc) => ({ ...doc, count: doc.count + 10 }));
    db1.remove<Item>('items', (doc) => doc.id === 'b');
    await db1.flush();

    const raw = JSON.parse(readFileSync(env.DATA_FILE, 'utf-8')) as { schemaVersion: number; collections: { items: Item[] } };
    assert.equal(raw.schemaVersion, 1);
    assert.equal(raw.collections.items.length, 1);
    assert.equal(raw.collections.items[0]?.count, 11);

    const db2 = new JsonDatabase();
    db2.load();
    assert.equal(db2.all<Item>('items').length, 1);
    assert.equal(db2.all<Item>('items')[0]?.name, 'primeiro');
  } finally {
    env.DATA_FILE = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('JsonDatabase recupera arquivo corrompido sem derrubar (cria backup e inicia vazio)', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'estudio-db-corrupt-'));
  const file = path.join(dir, 'db.json');
  writeFileSync(file, '{ isto não é json', 'utf-8');
  const previous = env.DATA_FILE;
  env.DATA_FILE = file;
  try {
    const db = new JsonDatabase();
    db.load();
    assert.equal(db.all<Item>('items').length, 0);
  } finally {
    env.DATA_FILE = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});
