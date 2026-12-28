import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { Store } from '../src/main/store';
import type { IConnection } from '../src/shared/types';

const crypt = {
  encrypt: (s: string) => Buffer.from(s).toString('base64'),
  decrypt: (s: string) => Buffer.from(s, 'base64').toString(),
};
const conn = (id: string, groupId: string | null = null): IConnection => ({
  id,
  groupId,
  name: id,
  env: 'local',
  color: '',
  host: 'h',
  port: 1,
  database: 'd',
  user: 'u',
  sslMode: 'disable',
});

test('persists across restarts without exposing secrets', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pgc-'));
  const store = new Store(dir, crypt);
  store.saveGroup({ id: 'g', name: 'G' });
  const state = store.saveConnection(conn('a', 'g'), { password: 'hunter2' });
  expect(JSON.stringify(state)).not.toContain('hunter2');
  expect(readFileSync(join(dir, 'state.json'), 'utf8')).not.toContain('hunter2');
  expect(statSync(join(dir, 'state.json')).mode & 0o777).toBe(0o600);

  const again = new Store(dir, crypt);
  expect(again.secrets('a')).toEqual({ password: 'hunter2', ssh: undefined });
  again.saveConnection({ ...conn('a', 'g'), name: 'renamed' }, {});
  expect(again.secrets('a').password).toBe('hunter2');
  const copy = again.duplicateConnection('a').connections[1];
  expect(again.secrets(copy.id).password).toBe('hunter2');
  again.saveConnection(conn('a', 'g'), { password: '' });
  expect(again.secrets('a').password).toBeUndefined();
  expect(again.deleteGroup('g').connections.map((c) => c.groupId)).toEqual([null, null]);
});

test('moveConnection reorders and regroups', () => {
  const store = new Store(mkdtempSync(join(tmpdir(), 'pgc-')), crypt);
  for (const id of ['a', 'b', 'c']) store.saveConnection(conn(id), {});
  expect(store.moveConnection('c', 'g', 'a').connections.map((c) => c.id + c.groupId)).toEqual(['cg', 'anull', 'bnull']);
  expect(store.moveConnection('c', null, null).connections.map((c) => c.id)).toEqual(['a', 'b', 'c']);
  expect(store.moveConnection('b', null, 'b').connections.map((c) => c.id)).toEqual(['a', 'b', 'c']);
});

test('keeps an unreadable file aside and skips password statements in history', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pgc-'));
  writeFileSync(join(dir, 'state.json'), '{oops');
  const store = new Store(dir, crypt);
  store.addHistory({ connectionId: 'a', sql: "alter role x PASSWORD 'y'", at: 1, ms: 1, ok: true });
  store.addHistory({ connectionId: 'a', sql: 'select 1', at: 1, ms: 1, ok: true });
  expect(store.history('a').map((h) => h.sql)).toEqual(['select 1']);
  expect(readdirSync(dir).some((f) => f.startsWith('state.json.broken-'))).toBe(true);
});

test('the old name of the default UI still loads, and Classic is kept', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pgc-'));
  const load = (ui: string) => {
    writeFileSync(join(dir, 'state.json'), JSON.stringify({ ui }));
    return new Store(dir, crypt).state().ui;
  };
  expect(load('lacquer')).toBe('glass');
  expect(load('classic')).toBe('classic');
});
