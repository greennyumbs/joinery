// Needs the throwaway server from `npm run test:db`. Never point this at real data.
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createConnection, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPairSync } from 'node:crypto';
import ssh2, { type ParsedKey } from 'ssh2';
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import { Backups } from '../src/main/backup';
import { CsvFiles, inspectCsv } from '../src/main/csv';
import { Database, toError } from '../src/main/db';
import type { IConnection, ICsvImport, ITableQuery } from '../src/shared/types';

const base: IConnection = {
  id: 'dev',
  name: 'dev',
  groupId: null,
  env: 'local',
  color: '',
  host: '127.0.0.1',
  port: 55432,
  database: 'postgres',
  user: 'postgres',
  sslMode: 'disable',
};
const connections: Record<string, IConnection> = { dev: base, prod: { ...base, id: 'prod', env: 'production' } };
let trust = true;
const hosts: string[] = [];
const db = new Database({
  connection: (id) => connections[id],
  secrets: () => ({ password: 'test', ssh: 'sshpass' }),
  verifyHost: async (host, fingerprint) => (hosts.push(`${host} ${fingerprint}`), trust),
});
const sql = (text: string, tab = 't', id = 'dev', limit = 100) => db.run(id, tab, text, limit);
const ok = async (text: string, tab?: string, id?: string) => {
  const r = await sql(text, tab, id);
  expect(r.error).toBeNull();
  return r;
};
const q = (table: string, more: Partial<ITableQuery> = {}): ITableQuery => ({
  schema: 'app',
  table,
  filters: [],
  sort: null,
  primaryKey: ['id'],
  limit: 100,
  offset: 0,
  ...more,
});

beforeAll(async () => {
  expect(await db.test(base, { password: 'test' })).toMatch(/^17/);
});
beforeEach(async () => {
  await ok(`rollback; drop schema if exists app cascade; create schema app;
    create table app.users (id bigint primary key, name text, ok bool, amount numeric(20,4), at timestamptz,
      doc json, fixed char(5), pt point, f float8, tags text[], gen int generated always as (1) stored);
    insert into app.users values
      (9007199254740993, 'a', true, 0.1000, '2020-01-01 00:00:00.123456+00', '{"a":  1}', 'x', '(1,2)', 0.1, '{a,"b,c"}'),
      (2, null, false, 1, null, null, null, null, 'NaN', null), (3, 'c%', null, 2, null, null, null, null, null, null);
    create view app.v as select id, name from app.users;
    create index on app.users (name); comment on column app.users.name is 'hi';`);
});
afterAll(async () => {
  await db.disconnect('dev');
  await db.disconnect('prod');
  for (const id of ['bk', 'bkNew', 'bk_new']) await db.disconnect(id);
});

test('browses with exact values, filters, sort and paging', async () => {
  const page = await db.fetchPage('dev', q('users', { sort: { column: 'id', desc: true }, limit: 1 }));
  expect(page.hasMore).toBe(true);
  expect(page.rows[0].slice(0, 5)).toEqual(['9007199254740993', 'a', 't', '0.1000', '2020-01-01 00:00:00.123456+00']);
  const ids = async (f: ITableQuery['filters']) =>
    (await db.fetchPage('dev', q('users', { filters: f }))).rows.map((r) => r[0]);
  expect(await ids([{ column: 'name', op: 'contains', value: '%' }])).toEqual(['3']);
  expect(await ids([{ column: 'name', op: 'is null', value: '' }])).toEqual(['2']);
  expect(await ids([{ column: 'id', op: '>', value: '2' }, { column: 'amount', op: '<', value: '1' }])).toEqual(['9007199254740993']);
  expect(await db.countRows('dev', q('users'))).toBe('3');
  await expect(db.fetchPage('dev', q('users', { filters: [{ column: 'id', op: '=', value: 'x' }] }))).rejects.toThrow('bigint');
});

test('reads relations and structure', async () => {
  const relations = (await db.listRelations('dev')).filter((r) => r.schema === 'app');
  expect(relations.map((r) => [r.name, r.kind])).toEqual([['users', 'table'], ['v', 'view']]);
  expect(relations[1].columns).toEqual(['id', 'name']);
  const s = await db.structure('dev', 'app', 'users');
  expect(s.primaryKey).toEqual(['id']);
  expect(s.columns[1]).toEqual({ name: 'name', type: 'text', notNull: false, default: null, comment: 'hi', readOnly: false });
  expect(s.columns.at(-1)!.readOnly).toBe(true);
  expect(s.indexes).toHaveLength(2);
  expect((await db.structure('dev', 'app', 'v')).primaryKey).toEqual([]);
});

test('reads foreign keys, with composite ones in order and partitions left out', async () => {
  await ok(`create table app.pair (a int, b text, primary key (a, b));
    create table app.parts (id int primary key) partition by range (id);
    create table app.parts1 partition of app.parts for values from (0) to (9);
    create table app.child (y text, x int, u bigint references app.users, p int references app.parts,
      constraint z_pair foreign key (x, y) references app.pair (a, b));`);
  const parents = (await db.listRelations('dev')).filter((r) => r.name.startsWith('parts')).map((r) => [r.name, r.parent]);
  expect(parents).toEqual([['parts', undefined], ['parts1', 'parts']]);
  const { foreignKeys } = await db.structure('dev', 'app', 'child');
  expect(foreignKeys).toEqual([
    { columns: ['p'], schema: 'app', table: 'parts', targets: ['id'] },
    { columns: ['u'], schema: 'app', table: 'users', targets: ['id'] },
    { columns: ['x', 'y'], schema: 'app', table: 'pair', targets: ['a', 'b'] },
  ]);
});

test('commits updates, deletes and inserts of every type together', async () => {
  const { columns, rows } = await db.fetchPage('dev', q('users'));
  const original = (i: number) => Object.fromEntries(columns.map((c, j) => [c, rows[i][j]]));
  // Every column is guarded, so each type must survive the round trip unchanged.
  const n = await db.commit('dev', {
    schema: 'app',
    table: 'users',
    updates: [{ key: { id: rows[2][0] }, original: original(2), changes: { name: "o'k", doc: null, ok: 'false', tags: '{z}' } }],
    deletes: [{ key: { id: '2' }, original: original(0) }],
    inserts: [{ id: '4', name: '' }],
  });
  expect(n).toBe(3);
  const after = (await db.fetchPage('dev', q('users'))).rows;
  expect(after.map((r) => [r[0], r[1]])).toEqual([['3', 'c%'], ['4', ''], ['9007199254740993', "o'k"]]);
  expect([after[2][2], after[2][5], after[2][9]]).toEqual(['f', null, '{z}']);
});

test('a conflict or a bad value rolls back the whole commit', async () => {
  const good = { key: { id: '3' }, original: { name: 'c%' }, changes: { name: 'changed' } };
  const commit = (updates: (typeof good)[]) => db.commit('dev', { schema: 'app', table: 'users', updates, deletes: [], inserts: [] });
  await expect(commit([good, { key: { id: '2' }, original: { name: 'stale' }, changes: { name: 'x' } }])).rejects.toThrow('ถูกแก้จากที่อื่น (name)');
  await expect(commit([good, { key: { id: '99' }, original: { name: 'c%' }, changes: { name: 'x' } }])).rejects.toThrow('ถูกลบไปแล้ว');
  await expect(commit([good, { key: { id: '2' }, original: { name: null as never }, changes: { id: 'x' } as never }])).rejects.toThrow('bigint');
  expect((await ok('select name from app.users where id = 3')).results[0].rows).toEqual([['c%']]);
});

test('production is read-only until unlocked, even with a stray COMMIT', async () => {
  await db.setWritable('prod', false);
  for (const text of ['delete from app.users', 'commit; delete from app.users', 'begin; set transaction read write; delete from app.users',
    'set default_transaction_read_only = off; delete from app.users', 'explain analyze delete from app.users',
    'commit and chain; delete from app.users', 'do $$ begin commit; delete from app.users; end $$']) {
    expect((await sql(text, 'p', 'prod')).error, text).not.toBeNull();
  }
  await expect(db.commit('prod', { schema: 'app', table: 'users', updates: [], deletes: [], inserts: [{ id: '9' }] })).rejects.toThrow('read-only');
  expect((await ok('select count(*) from app.users', 'p', 'prod')).results[0].rows).toEqual([['3']]);
  await db.setWritable('prod', true);
  await ok('delete from app.users where id = 2', 'p', 'prod');
  await ok('begin; delete from app.users', 'p', 'prod');
  expect(await db.openTransactions('prod')).toBe(1);
  await db.setWritable('prod', false);
  expect((await ok('select count(*) from app.users')).results[0].rows).toEqual([['2']]);
});

test('editor runs scripts, caps rows, reports errors and keeps session state', async () => {
  const r = await sql(`create temp table tmp as select 1 as a; select * from generate_series(1, 5); update app.users set name = 'z' returning id; select 'ก', nope`, 's', 'dev', 3);
  expect(r.results.map((x) => [x.command, x.rows.length, x.truncated])).toEqual([['SELECT', 0, false], ['SELECT', 3, true], ['UPDATE', 3, false]]);
  expect(r.results[1].fields[0].name).toBe('generate_series');
  expect(r.error!.message).toContain('nope');
  expect(r.error!.position).toBe(`create temp table tmp as select 1 as a; select * from generate_series(1, 5); update app.users set name = 'z' returning id; select 'ก', `.length);
  expect((await ok('select a from tmp', 's')).results[0].rows).toEqual([['1']]);
  expect((await sql('select a from tmp', 'other')).error).not.toBeNull();
  expect((await ok('begin; select 1', 's')).inTransaction).toBe(true);
  expect((await sql('select nope', 's')).inTransaction).toBe(true);
  expect((await ok('rollback', 's')).inTransaction).toBe(false);
  expect((await ok(`do $$ begin raise notice 'hey'; end $$`, 's')).notices).toEqual(['NOTICE: hey']);
  expect((await ok('vacuum app.users', 's')).results[0].command).toBe('VACUUM');
  expect((await sql('copy app.users from stdin', 's')).error).not.toBeNull();
});

test('cancels a running query and survives a killed connection', async () => {
  await ok('select 1', 'c');
  const running = sql('select pg_sleep(30); select 2', 'c');
  await new Promise((r) => setTimeout(r, 200));
  await db.cancel('dev', 'c');
  expect((await running).error!.message).toContain('canceling');
  const killed = await sql('select pg_terminate_backend(pg_backend_pid())', 'c');
  expect(killed.error).not.toBeNull();
  expect(killed.connectionLost).toBe(true);
  expect((await ok('select 3', 'c')).results[0].rows).toEqual([['3']]);
});

test('streams a whole table to a file', async () => {
  await ok('create table app.big as select g as id, repeat(\'x\', 100) t from generate_series(1, 25000) g');
  const path = join(mkdtempSync(join(tmpdir(), 'pgc-')), 'big.json');
  await db.exportTable('dev', q('big'), 'json', path);
  const rows = JSON.parse(readFileSync(path, 'utf8'));
  expect([rows.length, rows[24999].id]).toEqual([25000, 25000]);
  await expect(db.exportTable('dev', q('missing'), 'csv', `${path}2`)).rejects.toThrow('missing');
  expect(existsSync(`${path}2`) || existsSync(`${path}2.partial`)).toBe(false);
});

const csvFile = (content: string | Buffer) => {
  const path = join(mkdtempSync(join(tmpdir(), 'pgc-')), 'in.csv');
  writeFileSync(path, content);
  return path;
};
const files = new CsvFiles();
const chosen = async (path: string) => files.get((await files.open(path)).id);
const into = (table: string, columns: (string | null)[], more: Partial<ICsvImport> = {}): ICsvImport => ({
  schema: 'app', table, columns, encoding: 'utf-8', delimiter: ',', header: true, emptyAsNull: true, ...more,
});
const count = async (table: string) => (await ok(`select count(*) from app.${table}`)).results[0].rows[0][0];

test('imports back exactly what it exported', async () => {
  await ok('create table app.copy (like app.users including all)');
  await ok(`insert into app.users (id, name, doc) values (4, '', '"\\\\N"'), (5, E'tab\\tline\\r\\nback\\\\slash "q", ก็', null)`);
  const path = csvFile('');
  await db.exportTable('dev', q('users'), 'csv', path);
  const { sample, ...info } = await inspectCsv(path);
  expect(info).toEqual({ name: 'in.csv', encoding: 'utf-8', delimiter: ',', rows: 6, problem: null });
  const columns = sample[0].map((name) => (name === 'gen' ? null : name));
  expect(await db.importCsv('dev', await chosen(path), into('copy', columns))).toBe(5);
  expect((await ok('select u::text from app.users u except all select c::text from app.copy c')).results[0].rows).toEqual([]);
});

test('an import adds every row or none, and names the row at fault', async () => {
  const run = async (text: string, columns: (string | null)[] = ['id', 'name', 'ok'], more?: Partial<ICsvImport>) =>
    db.importCsv('dev', await chosen(csvFile(text)), into('users', columns, more));
  await expect(run('id,name,ok\n10,a,true\n11,b,maybe\n')).rejects.toThrow(/แถวที่ 3 ในไฟล์, column ok: "maybe"/);
  await expect(run('10,a,true\n2,b,true\n', undefined, { header: false })).rejects.toThrow(/แถวที่ 2 ในไฟล์\n.*duplicate key/);
  await expect(run('id,name,ok\n10,a,true\n11,b\n')).rejects.toThrow('แถวที่ 3 ในไฟล์มี 2 ช่อง');
  await expect(db.importCsv('dev', { path: '/nope.csv', version: '' }, into('users', ['id']))).rejects.toThrow('ENOENT');
  await expect(db.importCsv('prod', await chosen(csvFile('id\n10')), into('users', ['id']))).rejects.toThrow('read-only');
  expect(await count('users')).toBe('3');
  // The connection is still good, and a skipped column stays out.
  expect(await run('id,junk,name\n10,zzz,\n', ['id', null, 'name'], { emptyAsNull: false })).toBe(1);
  expect((await ok('select name from app.users where id = 10')).results[0].rows).toEqual([['']]);
});

test('reads Thai from Excel, and reports a broken file before writing', async () => {
  const thai = Buffer.concat([Buffer.from('id;name\r\n10;'), Buffer.from([0xca, 0xc7, 0xd1, 0xca, 0xb4, 0xd5]), Buffer.from('\r\n')]);
  const path = csvFile(thai);
  const { encoding, delimiter, sample } = await inspectCsv(path);
  expect([encoding, delimiter, sample[1]]).toEqual(['windows-874', ';', ['10', 'สวัสดี']]);
  await db.importCsv('dev', await chosen(path), into('users', ['id', 'name'], { encoding, delimiter }));
  expect((await ok('select name from app.users where id = 10')).results[0].rows).toEqual([['สวัสดี']]);
  const utf16 = await inspectCsv(csvFile(Buffer.from('\ufeffid\tname\n1\tก\n', 'utf16le')));
  expect([utf16.encoding, utf16.delimiter, utf16.sample]).toEqual(['utf-16le', '\t', [['id', 'name'], ['1', 'ก']]]);
  expect((await inspectCsv(csvFile('\ufeffid\n1\n'))).sample).toEqual([['id'], ['1']]);
  expect((await inspectCsv(csvFile('a,b\n1\n'))).problem).toContain('แถวที่ 2');
  expect((await inspectCsv(csvFile(''))).problem).toContain('ว่าง');
});

test('a large import can be cancelled, and survives a lost connection', async () => {
  await ok('create table app.big (id int, t text)');
  const path = await chosen(csvFile(`id,t\n${Array.from({ length: 300_000 }, (_, i) => `${i},${'x'.repeat(60)}`).join('\n')}\n`));
  const spec = into('big', ['id', 't']);
  const underway = async () => {
    while (!db.importProgress()) await pause(1);
  };
  const cancelled = expect(db.importCsv('dev', path, spec)).rejects.toThrow('ยกเลิกแล้ว');
  await underway();
  db.cancelImport();
  await cancelled;
  const dropped = expect(db.importCsv('dev', path, spec)).rejects.toThrow();
  await underway();
  await ok("select pg_terminate_backend(pid) from pg_stat_activity where query like 'COPY %' and pid <> pg_backend_pid()", 'killer');
  await dropped;
  expect(await count('big')).toBe('0');
  expect(await db.importCsv('dev', path, spec)).toBe(300_000);
  expect([await count('big'), db.importProgress(), await db.openTransactions('dev')]).toEqual(['300000', 300_000, 0]);
});

test('refuses a file that changed after it was shown', async () => {
  const path = csvFile('id,name\n10,a\n');
  const file = await chosen(path);
  writeFileSync(path, 'name,id\nb,11\n');
  await expect(db.importCsv('dev', file, into('users', ['id', 'name']))).rejects.toThrow('ไฟล์ถูกแก้');
  expect(await count('users')).toBe('3');
  expect(await db.importCsv('dev', await chosen(path), into('users', ['name', 'id']))).toBe(1);
  // UTF-8 with one broken byte must not pass as Windows-874.
  await expect(inspectCsv(csvFile(Buffer.concat([Buffer.from('id,name\n10,กขค'), Buffer.from([0xff, 10])])))).rejects.toThrow('อ่านตัวหนังสือ');
});

test('a slow trigger can be cancelled, and its error names the row in the file', async () => {
  await ok(`create table app.slow (id int generated by default as identity, t text);
    create function app.check_row() returns trigger language plpgsql as $$
      begin if new.t = 'bad' then raise 'refused'; end if; perform pg_sleep(new.t::float8); return new; end $$;
    create trigger t before insert on app.slow for each row execute function app.check_row()`);
  expect((await db.structure('dev', 'app', 'slow')).columns[0].default).toBe('GENERATED BY DEFAULT AS IDENTITY');
  // Blank lines count, as they do in a spreadsheet.
  const bad = await chosen(csvFile('\nid,t\n1,0\n\n\n2,bad\n'));
  await expect(db.importCsv('dev', bad, into('slow', ['id', 't']))).rejects.toThrow(/แถวที่ 6 ในไฟล์\n.*refused/);
  const work = expect(db.importCsv('dev', await chosen(csvFile('id,t\n1,30\n')), into('slow', ['id', 't']))).rejects.toThrow(/^ยกเลิกแล้ว$/);
  await pause(200);
  const start = Date.now();
  db.cancelImport();
  await work;
  expect(Date.now() - start).toBeLessThan(2000);
  expect([await count('slow'), await db.openTransactions('dev')]).toEqual(['0', 0]);
});

test('backs up a database, then replaces it or restores beside it', async () => {
  await ok('drop database if exists bk with (force)', 'admin');
  await ok('drop database if exists bk_new with (force)', 'admin');
  await ok('create database bk', 'admin');
  connections.bk = { ...base, id: 'bk', database: 'bk' };
  connections.bkNew = { ...base, id: 'bkNew', database: 'bk_new' };
  const bk = (text: string, id = 'bk') => ok(text, `tab-${id}`, id);
  const names = async (id = 'bk') => (await bk('select id, name, m from app."We""ird ตาราง" order by id', id)).results[0].rows;
  await bk(`create extension hstore; create schema app; create type app.mood as enum ('sad');
    create table app."We""ird ตาราง" (id serial primary key, name text, m app.mood, h hstore);
    insert into app."We""ird ตาราง" (name, m) values ('สมชาย', 'sad'), (E'SET lock_timeout = 0;\\n\\\\.', null);
    create table app.child (parent int references app."We""ird ตาราง"); insert into app.child values (1);
    create view app.v as select * from app.child; select lo_from_bytea(0, 'x');
    alter table app.child owner to pg_monitor; grant select on app.child to pg_read_all_stats`);
  const original = [['1', 'สมชาย', 'sad'], ['2', 'SET lock_timeout = 0;\n\\.', null]];
  const backups = new Backups(db);
  const path = join(mkdtempSync(join(tmpdir(), 'pgc-')), 'bk.dump');
  await backups.backup('bk', path);
  const file = await backups.open(path);
  expect(file).toMatchObject({ name: 'bk.dump', database: 'bk', tables: 2, serverVersion: expect.stringMatching(/^17/) });
  expect(existsSync(`${path}.partial`)).toBe(false);

  await bk(`update app."We""ird ตาราง" set name = 'x'; delete from app.child; create table app.later (id int)`);
  await bk('begin');
  await expect(backups.restore('bk', file.id, { database: null, owners: true })).rejects.toThrow('ยังไม่จบ');
  await bk('rollback');
  await backups.restore('bk', file.id, { database: null, owners: true });
  expect(await names()).toEqual(original);
  const state = `select to_regclass('app.later') is not null, (select count(*) from app.v), pg_get_userbyid(relowner),
    has_table_privilege('pg_read_all_stats', oid, 'select') from pg_class where oid = 'app.child'::regclass`;
  expect((await bk(state)).results[0].rows).toEqual([['t', '1', 'pg_monitor', 't']]);

  // Something made since then stands in the way: nothing changes, and the reason is shown.
  await bk(`create view public.newer as select * from app.child; update app."We""ird ตาราง" set name = 'kept'`);
  await expect(backups.restore('bk', file.id, { database: null, owners: true })).rejects.toThrow(/^ERROR: +cannot drop.*[^]*newer/);
  expect((await names()).map((r) => r[1])).toEqual(['kept', 'kept']);

  await backups.restore('bk', file.id, { database: 'bk_new', owners: false });
  expect(await names('bkNew')).toEqual(original);
  expect((await bk(state.replace("'app.later'", "'app.child'"), 'bkNew')).results[0].rows).toEqual([['t', '1', 'postgres', 'f']]);
  await expect(backups.restore('bk', file.id, { database: 'bk_new', owners: false })).rejects.toThrow('already exists');
  expect(await names('bkNew')).toEqual(original);

  await db.setWritable('bk', false);
  await expect(backups.restore('bk', file.id, { database: 'bk_no', owners: true })).rejects.toThrow('read-only');
  await db.setWritable('bk', true);
  await expect(backups.open(csvFile('select 1;'))).rejects.toThrow('เปิดเป็นไฟล์ backup ไม่ได้');
  await expect(backups.backup('bk', '/nope/x.dump')).rejects.toThrow('No such file');
}, 20_000);

test('a backup or restore can be cancelled, and a damaged file changes nothing', async () => {
  await db.disconnect('bk');
  await ok('drop database if exists bk with (force)', 'admin');
  await ok('create database bk', 'admin');
  connections.bk = { ...base, id: 'bk', database: 'bk' };
  await ok(`create table big as select g as id, md5(g::text) t from generate_series(1, 600000) g`, 'half', 'bk');
  const backups = new Backups(db);
  const path = join(mkdtempSync(join(tmpdir(), 'pgc-')), 'big.dump');
  const underway = async () => {
    while (!backups.progress()) await pause(1);
  };
  const cancelled = expect(backups.backup('bk', path)).rejects.toThrow(/^ยกเลิกแล้ว$/);
  await underway();
  backups.cancel();
  await cancelled;
  expect([existsSync(path), existsSync(`${path}.partial`)]).toEqual([false, false]);

  await backups.backup('bk', path);
  await ok('delete from big where id > 5', 'half', 'bk');
  const left = async () => (await ok('select count(*) from big', 'half', 'bk')).results[0].rows[0][0];
  const { id } = await backups.open(path);
  for (const database of [null, 'bk_half']) {
    const stopped = expect(backups.restore('bk', id, { database, owners: true })).rejects.toThrow(/^ยกเลิกแล้ว$/);
    await underway();
    backups.cancel();
    await stopped;
  }
  const whole = readFileSync(path);
  const cut = csvFile(whole.subarray(0, whole.length / 2));
  await expect(backups.restore('bk', (await backups.open(cut)).id, { database: null, owners: true })).rejects.toThrow('end of file');
  expect(await left()).toBe('5');
  expect((await ok(`select count(*) from pg_database where datname = 'bk_half'`)).results[0].rows).toEqual([['0']]);
  await backups.restore('bk', id, { database: null, owners: true });
  expect([await left(), backups.isRunning()]).toEqual(['600000', false]);
}, 30_000);

test('replacing a database keeps what the backup lacks', async () => {
  const fresh = async (database: string, options = '') => {
    await db.disconnect(database);
    await ok(`drop database if exists ${database} with (force)`, 'admin');
    await ok(`create database ${database} ${options}`, 'admin');
    connections[database] = { ...base, id: database, database };
  };
  let tab = 0;
  const on = async (id: string, text: string) => (await ok(text, `r${tab++}`, id)).results.at(-1)!.rows;
  const backups = new Backups(db);
  const dir = mkdtempSync(join(tmpdir(), 'pgc-'));
  const replace = { database: null, owners: true };

  await fresh('bk', `template template0 locale_provider icu icu_locale 'th-TH'`);
  await ok(`do $$ begin create role "John Smith"; exception when duplicate_object then null; end $$`, 'admin');
  // Nested partitions with a key, an index and foreign keys on both sides.
  await on('bk', `create schema app authorization "John Smith";
    create table app.ev (id int, d int, primary key (id, d), unique (d, id)) partition by range (d);
    create table app.ev1 partition of app.ev for values from (0) to (10) partition by range (id);
    create table app.ev1a partition of app.ev1 for values from (0) to (100);
    create table app.plain (id int primary key); insert into app.plain values (1);
    alter table app.ev add column p int references app.plain; create index on app.ev (p);
    comment on constraint ev_pkey on app.ev is 'key'; create table app.old (id int not null, d int not null, p int); insert into app.old values (6, 25, 1);
    create table app.child (id int, d int, foreign key (id, d) references app.ev);
    insert into app.ev values (1, 1, 1); insert into app.child values (1, 1)`);
  await backups.backup('bk', join(dir, 'a.dump'));
  const { id } = await backups.open(join(dir, 'a.dump'));
  // The database's own defaults must not get in the way.
  await on('bk', `create table app.later (id int); insert into app.ev values (2, 2, 1)`);
  await on('bk', `alter database bk set default_transaction_read_only = on; alter database bk set transaction_timeout = '20ms'`);
  await backups.restore('bk', id, replace);
  await on('dev', 'alter database bk reset all');
  const rows = `select (select count(*) from app.ev), (select count(*) from app.child), to_regclass('app.later') is not null,
    (select count(*) from pg_index where not indisvalid)`;
  await db.disconnect('bk');
  expect(await on('bk', rows)).toEqual([['1', '1', 't', '0']]);

  await on('bk', 'create table app.ev2 partition of app.ev for values from (10) to (20); insert into app.ev values (5, 15, 1)');
  await expect(backups.restore('bk', id, replace)).rejects.toThrow(/partition .*: app.ev2\n/);
  expect(await on('bk', rows)).toEqual([['2', '1', 't', '0']]);
  // The early check cannot read an owner this server does not know; the script's own check still stops it.
  await on('bk', 'alter table app.ev detach partition app.ev2; drop table app.ev2');
  await on('bk', 'alter table app.ev owner to "John Smith"');
  await backups.backup('bk', join(dir, 'c.dump'));
  await on('dev', 'alter role "John Smith" rename to john');
  await on('bk', 'create table app.ev2 partition of app.ev for values from (10) to (20); insert into app.ev values (5, 15, 1)');
  const unknown = (await backups.open(join(dir, 'c.dump'))).id;
  const failed = backups.restore('bk', unknown, { database: null, owners: false });
  await expect(failed.finally(() => on('dev', 'alter role john rename to "John Smith"'))).rejects.toThrow(/partition .*: app.ev2\n/);
  expect(await on('bk', rows)).toEqual([['2', '1', 't', '0']]);
  await on('bk', 'alter table app.ev detach partition app.ev2; drop table app.ev2');
  // A table of the file that has since become a partition of one that is not in it.
  await on('bk', `create table app.neu (id int, d int, p int) partition by range (d);
    alter table app.neu attach partition app.old for values from (20) to (30)`);
  await expect(backups.restore('bk', id, replace)).rejects.toThrow(/partition .*: app.old\n/);
  expect(await on('bk', 'select count(*) from app.neu')).toEqual([['1']]);
  await on('bk', 'alter table app.neu detach partition app.old');

  await on('bk', 'create table app.kin (id int, d int, p int); alter table app.old inherit app.kin');
  await expect(backups.restore('bk', id, replace)).rejects.toThrow(/partition .*: app.old\n/);
  await on('bk', 'alter table app.old no inherit app.kin');
  // Attached since, but both are in the file, so they simply go back to how they were.
  await on('bk', 'alter table app.ev attach partition app.old for values from (20) to (30)');
  await backups.restore('bk', id, replace);
  expect(await on('bk', 'select (select count(*) from app.ev), (select count(*) from app.old)')).toEqual([['1', '1']]);

  // Added after the early check, which only the script itself can notice.
  connections.other = { ...base, id: 'other', database: 'bk' };
  await ok('begin; lock table app.ev in share update exclusive mode', 'adds', 'other');
  const refused = expect(backups.restore('bk', id, replace)).rejects.toThrow(/partition .*: app.ev3\n/);
  const waits = `select count(*) from pg_stat_activity where datname = 'bk' and wait_event_type = 'Lock'`;
  while ((await on('dev', waits))[0][0] === '0') await pause(20);
  await ok('create table app.ev3 partition of app.ev for values from (30) to (40); commit', 'adds', 'other');
  await refused;
  await db.disconnect('other');
  await on('bk', 'alter table app.ev detach partition app.ev3; drop table app.ev3');
  await backups.restore('bk', id, replace);
  expect(await on('bk', `select obj_description(oid) from pg_constraint where conname = 'ev_pkey'`)).toEqual([['key']]);

  connections.bk_new = { ...base, id: 'bk_new', database: 'bk_new' };
  for (const old of ['bkNew', 'bk_new']) await db.disconnect(old);
  await ok('drop database if exists bk_new with (force)', 'admin');
  await backups.restore('bk', id, { database: 'bk_new', owners: true });
  const locale = `select datlocprovider, datlocale from pg_database where datname = 'bk_new'`;
  expect(await on('dev', locale)).toEqual([['i', 'th-TH']]);
  // Names that begin with the name of something that is kept; the extension's own table keeps its rows.
  await on('bk', `create table public.cfg (id int); create table public."cfg old" (id int); insert into public."cfg old" values (1);
    create schema "app old"; create table "app old".t (id int); create schema "public data" authorization "John Smith";
    insert into public.cfg values (1); alter extension plpgsql add table public.cfg;
    update pg_extension set extconfig = array['public.cfg'::regclass::oid], extcondition = array[''] where extname = 'plpgsql'`);
  await backups.backup('bk', join(dir, 'names.dump'));
  const names = (await backups.open(join(dir, 'names.dump'))).id;
  await on('bk', 'drop schema "app old" cascade');
  await backups.restore('bk', names, replace);
  const kept = `select (select count(*) from public.cfg), (select count(*) from public."cfg old"), to_regclass('"app old".t') is not null`;
  expect(await on('bk', kept)).toEqual([['1', '1', 't']]);
  await on('dev', 'drop database if exists bk_names with (force)');
  await on('bk', 'update pg_extension set extconfig = null, extcondition = null; alter extension plpgsql drop table public.cfg');
  await backups.backup('bk', join(dir, 'names.dump'));
  await backups.restore('bk', (await backups.open(join(dir, 'names.dump'))).id, { database: 'bk_names', owners: true });
  await expect(backups.restore('bk', id, { database: 'ก'.repeat(22), owners: true })).rejects.toThrow('63 bytes');
}, 20_000);

test('a cancel that comes after the COMMIT reports the restore as done', async () => {
  const proxy = createServer((client) => {
    const server = createConnection(55432, '127.0.0.1');
    for (const socket of [client, server]) socket.on('error', () => {});
    let held = 0;
    client.on('data', (data) => {
      if (data.includes('COMMIT;')) held = 400;
      server.write(data);
    });
    server.on('data', (data) => setTimeout(() => client.write(data), held));
    client.on('close', () => server.destroy());
    server.on('close', () => client.destroy());
  });
  await new Promise<void>((r) => proxy.listen(0, '127.0.0.1', r));
  connections.slow = { ...base, id: 'slow', database: 'bk', port: (proxy.address() as { port: number }).port };
  await db.disconnect('bk');
  await ok('drop database if exists bk with (force)', 'admin');
  await ok('create database bk', 'admin');
  await ok('create table one (id int); insert into one values (1)', 'one', 'slow');
  const path = join(mkdtempSync(join(tmpdir(), 'pgc-')), 'one.dump');
  const backups = new Backups(db);
  await backups.backup('slow', path);
  await ok('delete from one', 'one', 'slow');
  const { id } = await backups.open(path);
  const restore = backups.restore('slow', id, { database: null, owners: true });
  const count = async () => (await sql('select count(*) from one', 'watch', 'bk')).results[0]?.rows[0][0];
  while ((await count()) !== '1') await pause(5);
  await backups.stop();
  await restore;
  await db.disconnect('slow');
  proxy.close();
}, 20_000);

test('explains connection failures', async () => {
  const fail = (c: Partial<IConnection>, password = 'test') => db.test({ ...base, ...c }, { password }).catch((e) => toError(e).message);
  expect(await fail({ port: 1 })).toContain('ECONNREFUSED');
  expect(await fail({ host: 'localhost', port: 1 })).toContain('ECONNREFUSED');
  expect(await fail({}, 'wrong')).toContain('password authentication failed');
  expect(await fail({ sslMode: 'require' })).toContain('disable');
});

test('connects through SSH and refuses an unverified host', async () => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  // The PKCS#1 PEM that AWS hands out for EC2 key pairs.
  const pem = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs1', format: 'pem' }) as string;
  const keyPath = join(mkdtempSync(join(tmpdir(), 'pgc-')), 'ec2.pem');
  writeFileSync(keyPath, pem);
  const allowed = ssh2.utils.parseKey(pem) as ParsedKey;
  const server = new ssh2.Server({ hostKeys: [privateKey.export({ type: 'pkcs1', format: 'pem' }) as string] }, (client) => {
    client.on('error', () => {});
    client.on('authentication', (ctx) => {
      if (ctx.method === 'password' && ctx.password === 'sshpass') return ctx.accept();
      if (ctx.method === 'publickey' && ctx.key.data.equals(allowed.getPublicSSH())) {
        // The first request only asks whether the key would do; the second one is signed.
        if (!ctx.signature || allowed.verify(ctx.blob!, ctx.signature, ctx.hashAlgo) === true) return ctx.accept();
      }
      ctx.reject(['password', 'publickey']);
    });
    client.on('ready', () =>
      client.on('tcpip', (accept, _reject, info) => {
        const socket = createConnection(info.destPort, info.destIP);
        const stream = accept();
        socket.on('error', () => {});
        stream.on('error', () => {});
        stream.pipe(socket).pipe(stream);
      }),
    );
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;
  connections.ssh = { ...base, id: 'ssh', ssh: { host: '127.0.0.1', port, user: 'u', auth: 'password' } };
  expect((await db.connect('ssh')).version).toMatch(/^17/);
  expect((await ok('select 7', 'x', 'ssh')).results[0].rows).toEqual([['7']]);
  expect(hosts[0]).toMatch(/^127\.0\.0\.1:\d+ SHA256:/);
  // pg_dump goes through the same tunnel.
  connections.ssh.database = 'template1';
  await db.disconnect('ssh');
  const path = join(mkdtempSync(join(tmpdir(), 'pgc-')), 'ssh.dump');
  const backups = new Backups(db);
  await backups.backup('ssh', path);
  expect((await backups.open(path)).database).toBe('template1');
  connections.ssh.database = 'postgres';
  await db.disconnect('ssh');
  const byKey: IConnection = { ...connections.ssh, ssh: { host: '127.0.0.1', port, user: 'ec2-user', auth: 'key', keyPath } };
  expect(await db.test(byKey, { password: 'test' })).toMatch(/^17/);
  // A refused key is named by file and fingerprint, as `ssh-keygen -lf` prints it.
  const wrongPath = keyPath.replace('ec2.pem', 'wrong.pem');
  const wrong = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
  writeFileSync(wrongPath, wrong.export({ type: 'pkcs1', format: 'pem' }), { mode: 0o600 });
  const print = execFileSync('ssh-keygen', ['-lf', wrongPath], { encoding: 'utf8' }).split(' ')[1];
  const refusal = db.test({ ...byKey, ssh: { ...byKey.ssh!, keyPath: wrongPath } }, { password: 'test' });
  await expect(refusal).rejects.toThrow(`"ec2-user" login ด้วย key ${wrongPath}\nssh-rsa ${print}`);
  trust = false;
  await expect(db.connect('ssh')).rejects.toThrow('host key');
  trust = true;
  await expect(db.test(connections.ssh, { password: 'test', ssh: 'no' })).rejects.toThrow('SSH');
  server.close();
});

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Ends every other backend whose query mentions `text`, as a server restart would. */
const terminate = (text: string) =>
  ok(`select pg_terminate_backend(pid) from pg_stat_activity where query like '%${text}%' and pid <> pg_backend_pid()`, 'killer');
const slowView = () => ok('create view app.slow as select g as id, pg_sleep(0.02)::text from generate_series(1, 400) g');

test('a transaction lost while idle is never replaced by autocommit', async () => {
  const { results } = await ok("begin; update app.users set name = 'x'; select pg_backend_pid()", 'lost');
  await ok(`select pg_terminate_backend(${results[2].rows[0][0]})`, 'killer');
  await pause(100);
  await expect(sql('delete from app.users', 'lost')).rejects.toThrow('หลุดหรือถูกล็อก');
  expect((await ok('select count(*) from app.users')).results[0].rows).toEqual([['3']]);
  await ok('select 1', 'lost');
});

test('a connection dropped during browse or export rejects and frees the pool', async () => {
  await slowView();
  const path = join(mkdtempSync(join(tmpdir(), 'pgc-')), 'x.csv');
  for (let i = 0; i < 3; i++) {
    const work = [db.fetchPage('dev', q('slow', { limit: 1000 })), db.exportTable('dev', q('slow'), 'csv', path)];
    const settled = Promise.allSettled(work);
    await pause(150);
    await terminate('"slow"');
    expect((await settled).map((r) => r.status)).toEqual(['rejected', 'rejected']);
  }
  await expect(db.exportTable('dev', q('users'), 'csv', '/nope/x.csv')).rejects.toThrow('ENOENT');
  expect(await Promise.all(Array.from({ length: 5 }, () => db.countRows('dev', q('users'))))).toEqual(Array(5).fill('3'));
});

test('refuses COPY over the wire without hanging', async () => {
  for (const text of ['/* x */ copy app.users to stdout', '/* x */ copy app.users (id) from stdin',
    '-- x\ncopy (delete from app.users returning id) to stdout']) {
    expect((await sql(text, 'copy')).error?.message, text).toContain('COPY');
    expect((await ok('select count(*) from app.users', 'copy')).results[0].rows).toEqual([['3']]);
  }
});

test('locking stops a commit that is still waiting', async () => {
  await ok('begin; update app.users set amount = 5 where id = 3', 'holder');
  const commit = db.commit('dev', {
    schema: 'app', table: 'users', deletes: [], inserts: [],
    updates: [{ key: { id: '3' }, original: { name: 'c%' }, changes: { name: 'late' } }],
  });
  const settled = expect(commit).rejects.toThrow('read-only');
  await pause(100);
  expect(await db.openTransactions('dev')).toBe(2);
  await db.setWritable('dev', false);
  await settled;
  await db.setWritable('dev', true);
  // Every tab that was open says once that its session state is gone.
  for (const tab of ['t', 'killer']) await expect(sql('delete from app.users', tab)).rejects.toThrow('ถูกล็อก');
  expect((await ok('select name, amount from app.users where id = 3')).results[0].rows).toEqual([['c%', '2.0000']]);
});

test('cancel works while the browse pool is full, and closing a tab stops its query', async () => {
  await slowView();
  const slow = Promise.allSettled(Array.from({ length: 5 }, () => db.fetchPage('dev', q('slow', { limit: 1000 }))));
  await ok('select 1', 'c2');
  expect((await db.listActivity('dev')).backends.filter((b) => b.query!.includes('"slow"')).length).toBeGreaterThan(0);
  const running = sql("select pg_sleep(20), 'marker_cancel'", 'c2');
  await pause(100);
  const started = Date.now();
  await db.cancel('dev', 'c2');
  expect((await running).error!.message).toContain('canceling');
  expect(Date.now() - started).toBeLessThan(1000);
  const closing = sql("select pg_sleep(20), 'marker_cancel'", 'c2');
  await pause(100);
  await db.closeEditor('dev', 'c2');
  expect((await closing).error).not.toBeNull();
  await terminate('"slow"');
  await slow;
  const left = await ok(`select count(*) from pg_stat_activity where state = 'active' and query like '%marker_cancel%' and pid <> pg_backend_pid()`);
  expect(left.results[0].rows).toEqual([['0']]);
});

test('lists what the server runs and kills only the transaction that was shown', async () => {
  const find = async (marker: string) => (await db.listActivity('prod')).backends.find((b) => b.query!.includes(marker));
  await db.setWritable('prod', false);
  const slow = sql("select pg_sleep(20), 'marker_kill'", 'k1');
  await pause(100);
  const running = (await find('marker_kill'))!;
  expect(running).toMatchObject({ datname: 'postgres', usename: 'postgres', application_name: 'Joinery', state: 'active', leader_pid: null });
  expect(running.elapsed).toMatch(/^00:00:0/);
  await db.killBackend('prod', running.pid!, running.key!);
  expect((await slow).error!.message).toContain('terminating connection');
  expect(await find('marker_kill')).toBeUndefined();

  // The same connection, in a later transaction.
  // The e2e run uses another database of the same server, maybe right now.
  const open = async (state = 'idle in transaction') =>
    (await db.listActivity('prod')).backends.filter((b) => b.state === state && b.datname === 'postgres');
  await ok('begin', 'k2');
  const [old] = await open();
  await ok('commit; begin', 'k2');
  await expect(db.killBackend('prod', old.pid!, old.key!)).rejects.toThrow('จบไปแล้ว');
  expect((await open()).map((b) => b.pid)).toEqual([old.pid]);
  await ok('commit', 'k2');
  expect(await open()).toEqual([]);

  // A failed transaction, which has no start time of its own any more.
  await sql('begin; select 1/0', 'k2');
  const [failed] = await open('idle in transaction (aborted)');
  await db.killBackend('prod', failed.pid!, failed.key!);

  // One statement that commits as it goes.
  const batch = sql("do $$ begin for i in 1..400 loop perform pg_sleep(0.05); commit; end loop; end $$ -- marker_batch", 'k4');
  await pause(100);
  const job = (await find('marker_batch'))!;
  await pause(300);
  expect((await find('marker_batch'))!.key).not.toBe(job.key);
  await db.killBackend('prod', job.pid!, job.key!);
  expect((await batch).error!.message).toContain('terminating connection');

  // Without the right to look, a user learns that there is more, and cannot kill it.
  await ok("drop role if exists pgc_low; create role pgc_low login password 'test'");
  connections.low = { ...base, id: 'low', user: 'pgc_low', database: 'postgres' };
  const other = sql("select pg_sleep(20), 'marker_other'", 'k3');
  await pause(100);
  const seen = await db.listActivity('low');
  expect(seen.backends).toEqual([]);
  expect(seen.hidden).toBeGreaterThan(0);
  const target = (await find('marker_other'))!;
  await expect(db.killBackend('low', target.pid!, target.key!)).rejects.toThrow();
  await db.cancel('dev', 'k3');
  expect((await other).error!.message).toContain('canceling');
  await db.disconnect('low');
  await ok('drop role pgc_low');
});

test('SET lasts between runs on a read-only connection, and BEGIN says it does not', async () => {
  await db.setWritable('prod', false);
  await ok("set statement_timeout = '1234ms'", 'ro', 'prod');
  expect((await ok('show statement_timeout', 'ro', 'prod')).results[0].rows).toEqual([['1234ms']]);
  await ok("/* a /* b */ */ -- c\nset statement_timeout = '77s'", 'ro', 'prod');
  expect((await ok('show statement_timeout', 'ro', 'prod')).results[0].rows).toEqual([['77s']]);
  expect((await ok('/* c */ begin', 'ro', 'prod')).notices.join()).toContain('Read-only');
  for (const text of ['set default_transaction_read_only = off; delete from app.users', '/* /* */ set */ delete from app.users',
    'set session characteristics as transaction read write; delete from app.users']) {
    expect((await sql(text, 'ro', 'prod')).error, text).not.toBeNull();
  }
});

test('locking ends an open transaction even while another tab is still connecting', async () => {
  await db.setWritable('prod', true);
  await ok('begin; delete from app.users', 'open', 'prod');
  // A server that accepts the socket and never answers.
  const silent = createServer(() => {}).listen(0, '127.0.0.1');
  await new Promise((r) => silent.once('listening', r));
  const session = await (db as unknown as { sessions: Map<string, Promise<{ config: { port: number } }>> }).sessions.get('prod')!;
  const port = session.config.port;
  session.config.port = (silent.address() as { port: number }).port;
  const connecting = sql('select 1', 'connecting', 'prod').catch(() => {});
  await pause(50);
  session.config.port = port;
  const asked = Date.now();
  expect(await db.openTransactions('prod')).toBe(1);
  expect(Date.now() - asked).toBeLessThan(500);
  const locking = db.setWritable('prod', false);
  // Refused or run on a fresh connection, but never on the one holding the delete.
  await sql('commit', 'open', 'prod').catch(() => {});
  expect((await ok('select count(*) from app.users')).results[0].rows).toEqual([['3']]);
  silent.close();
  void connecting;
  void locking.catch(() => {});
});
