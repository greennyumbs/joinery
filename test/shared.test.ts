import { expect, test } from 'vitest';
import { needsReconnect } from '../src/shared/connection';
import { copyLine, csvReader, guessDelimiter } from '../src/shared/csv';
import { exporter, toTsv } from '../src/shared/export';
import { formatSql } from '../src/shared/format';
import { record, startHistory, travel, type IHistory } from '../src/shared/history';
import { formatJson } from '../src/shared/json';
import { groupPartitions } from '../src/shared/partitions';
import { literal, previewWrites, selectPage, splitSql, statementAt } from '../src/shared/sql';
import { parsePgUrl } from '../src/shared/url';

const texts = (sql: string) => splitSql(sql).map((s) => s.text);

test('splitSql ignores semicolons inside strings, comments and dollar quotes', () => {
  expect(texts('select 1; select 2;')).toEqual(['select 1', 'select 2']);
  expect(texts(`select 'a;b''c;'; select ";""x;"`)).toEqual([`select 'a;b''c;'`, `select ";""x;"`]);
  expect(texts(String.raw`select E'it\';s'; select '\'; select 3`)).toEqual([
    String.raw`select E'it\';s'`,
    String.raw`select '\'`,
    'select 3',
  ]);
  expect(texts('do $x$ begin; $$ ; end $x$; select 1')).toEqual(['do $x$ begin; $$ ; end $x$', 'select 1']);
  expect(texts('select 1 -- a;b\n; /* ; /* ; */ ; */ select 2')).toEqual([
    'select 1 -- a;b',
    '/* ; /* ; */ ; */ select 2',
  ]);
  expect(texts('select a$b$c; select $1; select 2')).toEqual(['select a$b$c', 'select $1', 'select 2']);
  expect(texts(' ;; -- only a comment\n; /* x */ ')).toEqual([]);
  expect(texts("select 'open; select 2")).toEqual(["select 'open; select 2"]);
});

test('statementAt picks the statement under the cursor', () => {
  const sql = 'select 1;\nselect 2;';
  expect(statementAt(sql, 3)?.text).toBe('select 1');
  expect(statementAt(sql, 9)?.text).toBe('select 1');
  expect(statementAt(sql, 12)?.text).toBe('select 2');
  expect(statementAt(sql, sql.length)?.text).toBe('select 2');
  // Never the statement after the one just typed.
  const spaced = 'select 1 ;\n\n  delete from t;\n\n';
  expect(statementAt(spaced, 10)?.text).toBe('select 1');
  expect(statementAt(spaced, 11)?.text).toBe('select 1');
  expect(statementAt(spaced, 13)?.text).toBe('delete from t');
  expect(statementAt(spaced, spaced.length)?.text).toBe('delete from t');
  expect(statementAt('\n\nselect 1', 0)?.text).toBe('select 1');
  const at = (marked: string) => statementAt(marked.replace('|', ''), marked.indexOf('|'))?.text;
  expect(at('select 1; -- note|\ndelete from t;')).toBe('select 1');
  expect(at('select 1; /* n */|\n\ndelete from t;')).toBe('select 1');
  expect(at('select 1;\n|\n-- note\ndelete from t;')).toBe('select 1');
  expect(at('select 1;\n-- note|\ndelete from t;')).toBeUndefined();
  expect(at('select 1;\n-- note\n|delete from t;')).toBe('-- note\ndelete from t');
  expect(at('-- note|\nselect 1;')).toBe('-- note\nselect 1');
  expect(at('select 1;\n-- end|')).toBeUndefined();
  expect(at('delete from t;\n-- next\n|\nselect 2;')).toBeUndefined();
  expect(at('delete from t;\n/* a\n|\nb */\nselect 2;')).toBeUndefined();
});

test('identifiers and literals cannot break out', () => {
  expect(literal(`a'; drop table x; --`)).toBe(`'a''; drop table x; --'`);
  expect(literal(String.raw`\'`)).toBe(String.raw`E'\\'''`);
  const q = selectPage({
    schema: 'public',
    table: 'a"b',
    filters: [{ column: 'x"y', op: 'contains', value: '50%_' }],
    sort: { column: 'n', desc: true },
    primaryKey: ['id'],
    limit: 10,
    offset: 20,
  });
  expect(q.text).toBe(
    'SELECT * FROM "public"."a""b" WHERE "x""y"::text ILIKE $1 ORDER BY "n" DESC, "id" LIMIT 11 OFFSET 20',
  );
  expect(q.values).toEqual(['%50\\%\\_%']);
});

test('previewWrites shows deletes, updates, then inserts', () => {
  expect(
    previewWrites({
      schema: 's',
      table: 't',
      updates: [{ key: { id: '1' }, original: { a: 'x' }, changes: { a: null } }],
      deletes: [{ key: { id: '2' }, original: {} }],
      inserts: [{}, { a: "o'k" }],
    }),
  ).toBe(
    [
      `DELETE FROM "s"."t" WHERE "id" = '2';`,
      `UPDATE "s"."t" SET "a" = NULL WHERE "id" = '1';`,
      `INSERT INTO "s"."t" DEFAULT VALUES;`,
      `INSERT INTO "s"."t" ("a") VALUES ('o''k');`,
    ].join('\n'),
  );
});

test('export keeps NULL, precision and valid JSON', () => {
  const fields = [
    { name: 'a,b', oid: 25 },
    { name: 'big', oid: 20 },
    { name: 'j', oid: 3802 },
    { name: 'ok', oid: 16 },
  ];
  const rows = [
    ['x"y', '9007199254740993', '{"a": 1}', 't'],
    ['', null, null, 'f'],
  ];
  const all = (f: 'csv' | 'json') => {
    const w = exporter(fields, f);
    return w.head + w.chunk([rows[0]]) + w.chunk([rows[1]]) + w.tail;
  };
  expect(all('csv')).toBe('"a,b",big,j,ok\r\n"x""y",9007199254740993,"{""a"": 1}",t\r\n"",,,f\r\n');
  expect(JSON.parse(all('json'))).toEqual([
    { 'a,b': 'x"y', big: '9007199254740993', j: { a: 1 }, ok: true },
    { 'a,b': '', big: null, j: null, ok: false },
  ]);
});

test('parsePgUrl reads plain URLs', () => {
  expect(parsePgUrl('postgresql://me:p%40ss@db.host:6000/my%20db?sslmode=verify-ca')).toEqual({
    connection: { host: 'db.host', port: 6000, user: 'me', database: 'my db', sslMode: 'verify-full' },
    secrets: { password: 'p@ss' },
  });
  expect(parsePgUrl('postgres://localhost')?.connection).toMatchObject({ host: 'localhost', port: 5432, database: '' });
  for (const bad of ['mysql://x/y', 'nope', 'postgres://%zz@h/d', 'mysql+ssh://a@b/c:d@e/f', 'postgresql+ssh://a@b', 'postgresql+ssh://a@b/']) {
    expect(parsePgUrl(bad), bad).toBeNull();
  }
});

test('parsePgUrl reads TablePlus SSH URLs', () => {
  const options =
    'statusColor=007F3D&env=development&name=Base%20Development&tLSMode=0&usePrivateKey=true&safeModeLevel=0&driverVersion=0&lazyload=false';
  expect(parsePgUrl(`postgresql+ssh://ec2-user@203.0.113.7/app_dev:s3cret@base-db.example.com/base_dev?${options}`)).toEqual({
    connection: {
      name: 'Base Development',
      env: 'development',
      color: '#007f3d',
      host: 'base-db.example.com',
      port: 5432,
      user: 'app_dev',
      database: 'base_dev',
      sslMode: 'require',
      ssh: { host: '203.0.113.7', port: 22, user: 'ec2-user', auth: 'key' },
    },
    secrets: { password: 's3cret' },
  });
  expect(parsePgUrl('postgresql+ssh://u:sp%40ss@jump:2222/me:p%2Fw@10.0.0.5:6543/db')).toEqual({
    connection: { host: '10.0.0.5', port: 6543, user: 'me', database: 'db', ssh: { host: 'jump', port: 2222, user: 'u', auth: 'password' } },
    secrets: { password: 'p/w', ssh: 'sp@ss' },
  });
  expect(parsePgUrl('postgresql+ssh://u@jump/me@db/x')?.connection.ssh?.auth).toBe('agent');
});

test('formatJson only changes whitespace', () => {
  const raw = '{"n":12345678901234567890.10,"a":[],"b":{"c":"x, {y}: \\"z\\""},"d":[1,null]}';
  const pretty = formatJson(raw);
  expect(pretty).toContain('"n": 12345678901234567890.10,\n');
  expect(pretty).toContain('"a": [],');
  expect(JSON.stringify(JSON.parse(pretty))).toBe(JSON.stringify(JSON.parse(raw)));
  expect(formatJson('"only"')).toBe('"only"');
});

test('JSON export renames repeated columns', () => {
  const w = exporter([{ name: 'id', oid: 23 }, { name: 'id', oid: 23 }, { name: 'id_2', oid: 23 }], 'json');
  expect(JSON.parse(w.head + w.chunk([['1', '2', '3']]) + w.tail)).toEqual([{ id: 1, id_2: 2, id_2_2: 3 }]);
});

test('needsReconnect only when the target changes', () => {
  const c = { id: 'a', name: 'n', groupId: null, env: 'local', color: '#1', host: 'h', port: 1, database: 'd', user: 'u', sslMode: 'disable' } as const;
  expect(needsReconnect(c, { ...c, name: 'x', color: '#2', groupId: 'g' }, {})).toBe(false);
  expect(needsReconnect(c, { ...c, env: 'production' }, {})).toBe(true);
  expect(needsReconnect(c, c, { password: 'p' })).toBe(true);
});

test('formatSql only moves white space, and refuses what it cannot read', () => {
  const sql = `select a::int[],j->>'k  k',$$ a  b $$ from t -- note\nwhere v<=>'[1]'<1 and x=-1`;
  const out = formatSql(sql);
  expect(out).toContain(`j ->> 'k  k'`);
  expect(out).toContain('$$ a  b $$');
  expect(out).toMatch(/-- note\nwhere/);
  expect(out.replace(/\s/g, '')).toBe(sql.replace(/\s/g, ''));
  expect(() => formatSql("select 'open")).toThrow();
});

test('JSON stays valid for values that were typed but not committed', () => {
  const fields = [{ name: 'ok', oid: 16 }, { name: 'n', oid: 23 }];
  const w = exporter(fields, 'json');
  const text = w.head + w.chunk([['true', ''], ['maybe', '007'], ['f', '-5']]) + w.tail;
  expect(JSON.parse(text)).toEqual([{ ok: true, n: '' }, { ok: 'maybe', n: '007' }, { ok: false, n: -5 }]);
});

test('csvReader reads the same rows wherever the pieces are cut', () => {
  const text = 'a,b,c\r\n1,,""\n"x ""y"", z","two\r\nlines",5" pipe\r\n\nก็,"",last';
  const rows = [['a', 'b', 'c'], ['1', null, ''], ['x "y", z', 'two\r\nlines', '5" pipe'], [null], ['ก็', '', 'last']];
  for (let size = 1; size <= text.length; size++) {
    const reader = csvReader(',');
    const out = [];
    for (let i = 0; i < text.length; i += size) out.push(...reader.push(text.slice(i, i + size)));
    expect([...out, ...reader.end()]).toEqual(rows);
  }
  const all = (csv: string, delimiter = ',') => {
    const reader = csvReader(delimiter);
    return [...reader.push(csv), ...reader.end()];
  };
  expect(all('a|b\r1|2\r', '|')).toEqual([['a', 'b'], ['1', '2']]);
  expect(all('1,')).toEqual([['1', null]]);
  expect(all('""')).toEqual([['']]);
  expect(all('')).toEqual([]);
  expect(() => all('a,"b')).toThrow('ยังไม่ปิด');
  expect(['a;b,c;d', 'a\tb', '"x;y;z",b', 'one'].map(guessDelimiter)).toEqual([';', '\t', ',', ',']);
  // What export writes comes back as it was.
  const values = [[null, '', 'a"b,c\n', '\\N'], ['x', ' y ', '\t', "'"]];
  const w = exporter(['a', 'b', 'c', 'd'].map((name) => ({ name, oid: 25 })), 'csv');
  expect(all(w.head + w.chunk(values)).slice(1)).toEqual(values);
  expect(copyLine([null, '', '\\N', 'a\tb\nc\r'])).toBe('\\N\t\t\\\\N\ta\\tb\\nc\\r\n');
});

test('toTsv quotes only what would break the cells apart', () => {
  expect(toTsv([['a', null, ''], ['x\ty', 'l1\nl2', 'q"']])).toBe('a\t\t\n"x\ty"\t"l1\nl2"\t"q"""');
});

test('groupPartitions puts partitions, and tables with a dated name, below their table', () => {
  const relation = (name: string, parent?: string, kind: 'table' | 'view' = 'table') => ({ schema: 's', name, kind, estimate: 0, columns: [], parent });
  const groups = (...list: ReturnType<typeof relation>[]) =>
    groupPartitions(list).map((g) => [g.relation.name, ...g.partitions.map((p) => p.name)].join(' > '));
  expect(groups(relation('bill'), relation('bill_t8_2026_11_18'), relation('bill_p202611'), relation('bill_2026_11'), relation('user_2'), relation('user'))).toEqual([
    'bill > bill_t8_2026_11_18 > bill_p202611 > bill_2026_11',
    'user_2',
    'user',
  ]);
  // The database knows best: any name can be a partition, and a dated table can have its own.
  expect(groups(relation('log'), relation('north', 'log'), relation('log_2026_11'), relation('log_2026_11_18', 'log_2026_11'))).toEqual([
    'log > north',
    'log_2026_11 > log_2026_11_18',
  ]);
  // Without its table, or below a view, a dated name is a table like any other.
  expect(groups(relation('gone_2026_11_18'), relation('v', undefined, 'view'), relation('v_2026_11_18'))).toHaveLength(3);
});

test('history undoes typing by pauses, or a whole edit at once', () => {
  type TState = Record<string, string>;
  const at = (h: IHistory<TState>) => h.now.x ?? '';
  let h = startHistory<TState>({});
  h = record(h, { x: 'a' }, 'x', 0);
  h = record(h, { x: 'ab' }, 'x', 100);
  h = record(h, { x: 'abc' }, 'x', 5000);
  expect(h.past).toHaveLength(2);
  expect([at(travel(h, 'past', false)), at(travel(h, 'past', true))]).toEqual(['ab', '']);
  // The same field edited again later is another edit.
  const twice = record(h, { x: 'z' }, 'x again', 5100);
  const back = travel(twice, 'past', true);
  expect([at(back), at(travel(back, 'past', true)), at(travel(travel(back, 'past', true), 'future', true)), at(travel(back, 'future', true))]).toEqual(['abc', '', 'abc', 'z']);
  // An equal state is no step and keeps what can be redone; a new one ends it.
  expect(record(back, { x: 'abc' }, null, 6000)).toBe(back);
  expect(record(back, { x: 'q' }, null, 6000).future).toEqual([]);
  // Typed and erased changes nothing, so undo goes on to the step before it.
  let erased = record(h, { x: 'abcd' }, 'y', 9000);
  erased = record(erased, { x: 'abc' }, 'y', 20000);
  expect(at(travel(erased, 'past', true))).toBe('');
  // Erased at once, it leaves no step at all.
  expect(record(record(h, { x: 'abcd' }, 'y', 9000), { x: 'abc' }, 'y', 9100).past).toEqual(h.past);
  expect(travel(startHistory({}), 'past', true).now).toEqual({});
});
