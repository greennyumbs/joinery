// Needs the throwaway server from `npm run test:db`. Never point this at real data.
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createConnection, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPairSync } from 'node:crypto';
import ssh2, { type ParsedKey } from 'ssh2';
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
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
