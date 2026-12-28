import type { IChangeSet, ITableQuery, TCell, TValues } from './types';

export const ident = (name: string) => `"${name.replaceAll('"', '""')}"`;
export const relation = (schema: string, table: string) => `${ident(schema)}.${ident(table)}`;

export function literal(value: TCell): string {
  if (value === null) return 'NULL';
  const quoted = `'${value.replaceAll("'", "''")}'`;
  // E'' reads the same whatever standard_conforming_strings is set to.
  return quoted.includes('\\') ? `E${quoted.replaceAll('\\', '\\\\')}` : quoted;
}

export interface IStatement {
  text: string;
  values: TCell[];
}

type TBind = (value: TCell) => string;

/** Builds with $n placeholders to execute; the preview uses `literal` instead. */
function parameterized(build: (bind: TBind) => string): IStatement {
  const values: TCell[] = [];
  const text = build((v) => (v === null ? 'NULL' : `$${values.push(v)}`));
  return { text, values };
}

function where(query: ITableQuery, bind: TBind): string {
  const parts = query.filters.map(({ column, op, value }) => {
    const col = ident(column);
    if (op === 'is null') return `${col} IS NULL`;
    if (op === 'is not null') return `${col} IS NOT NULL`;
    if (op === 'contains') return `${col}::text ILIKE ${bind(`%${value.replace(/[\\%_]/g, '\\$&')}%`)}`;
    return `${col} ${op} ${bind(value)}`;
  });
  return parts.length ? ` WHERE ${parts.join(' AND ')}` : '';
}

function orderBy({ sort, primaryKey }: ITableQuery): string {
  const parts = sort ? [`${ident(sort.column)}${sort.desc ? ' DESC' : ''}`] : [];
  for (const key of primaryKey) if (key !== sort?.column) parts.push(ident(key));
  return parts.length ? ` ORDER BY ${parts.join(', ')}` : '';
}

export const selectAll = (q: ITableQuery) =>
  parameterized((bind) => `SELECT * FROM ${relation(q.schema, q.table)}${where(q, bind)}${orderBy(q)}`);

export function selectPage(q: ITableQuery): IStatement {
  const { text, values } = selectAll(q);
  // One extra row tells whether there is a next page.
  return { text: `${text} LIMIT ${Number(q.limit) + 1} OFFSET ${Number(q.offset)}`, values };
}

export const selectCount = (q: ITableQuery) =>
  parameterized((bind) => `SELECT count(*) FROM ${relation(q.schema, q.table)}${where(q, bind)}`);

const matchKey = (key: TValues, bind: TBind) =>
  Object.entries(key)
    .map(([column, value]) => `${ident(column)} = ${bind(value)}`)
    .join(' AND ');

/** Locks one row and reads the columns that must still hold what the user saw. */
export const lockRow = (schema: string, table: string, key: TValues, columns: string[]) =>
  parameterized(
    (bind) =>
      `SELECT ${columns.map(ident).join(', ')} FROM ${relation(schema, table)} WHERE ${matchKey(key, bind)} FOR UPDATE`,
  );

export const deleteRow = (schema: string, table: string, key: TValues, bind: TBind) =>
  `DELETE FROM ${relation(schema, table)} WHERE ${matchKey(key, bind)}`;

export const updateRow = (schema: string, table: string, key: TValues, changes: TValues, bind: TBind) =>
  `UPDATE ${relation(schema, table)} SET ${Object.entries(changes)
    .map(([column, value]) => `${ident(column)} = ${bind(value)}`)
    .join(', ')} WHERE ${matchKey(key, bind)}`;

export function insertRow(schema: string, table: string, row: TValues, bind: TBind): string {
  const columns = Object.keys(row);
  if (!columns.length) return `INSERT INTO ${relation(schema, table)} DEFAULT VALUES`;
  return `INSERT INTO ${relation(schema, table)} (${columns.map(ident).join(', ')}) VALUES (${columns
    .map((c) => bind(row[c]))
    .join(', ')})`;
}

export interface IWrite extends IStatement {
  /** Present for updates and deletes. */
  guard?: { key: TValues; original: TValues };
}

/** Deletes run first so a freed unique value can be reused in the same commit. */
export function buildWrites(c: IChangeSet): IWrite[] {
  return [
    ...c.deletes.map((d) => ({ ...parameterized((b) => deleteRow(c.schema, c.table, d.key, b)), guard: d })),
    ...c.updates.map((u) => ({
      ...parameterized((b) => updateRow(c.schema, c.table, u.key, u.changes, b)),
      guard: { key: u.key, original: u.original },
    })),
    ...c.inserts.map((row) => parameterized((b) => insertRow(c.schema, c.table, row, b))),
  ];
}

export function previewWrites(c: IChangeSet): string {
  return [
    ...c.deletes.map((d) => deleteRow(c.schema, c.table, d.key, literal)),
    ...c.updates.map((u) => updateRow(c.schema, c.table, u.key, u.changes, literal)),
    ...c.inserts.map((row) => insertRow(c.schema, c.table, row, literal)),
  ]
    .map((s) => `${s};`)
    .join('\n');
}

export interface ISqlRange {
  text: string;
  from: number;
  to: number;
  /** First character that is not a comment. */
  head: number;
  /** Just past the closing semicolon, or `to` when there is none. */
  end: number;
}

const TOKEN =
  /--[^\n\r]*|\/\*|"(?:[^"]|"")*(?:"|$)|(?<![\w$])[eE]'(?:[^'\\]|\\[\s\S]|'')*(?:'|$)|'(?:[^']|'')*(?:'|$)|(?<![\w$])\$(?:[A-Za-z_\u0080-\uffff][\w\u0080-\uffff]*)?\$|;/g;

/**
 * Splits on top-level semicolons, skipping strings, comments and dollar quotes.
 * ponytail: does not know SQL-standard `BEGIN ATOMIC` bodies; use $$ bodies, or add a keyword stack.
 */
export function splitSql(sql: string): ISqlRange[] {
  const out: ISqlRange[] = [];
  let start = 0;
  let head = -1;
  let last = 0;
  /** Notes where the first real token starts within plain text. */
  const plain = (end: number) => {
    const at = sql.slice(last, end).search(/\S/);
    if (head < 0 && at >= 0) head = last + at;
  };
  const flush = (end: number, closed: boolean) => {
    plain(end);
    if (head >= 0) {
      const raw = sql.slice(start, end);
      const from = start + (raw.length - raw.trimStart().length);
      const text = raw.trim();
      out.push({ text, from, to: from + text.length, head, end: closed ? end + 1 : from + text.length });
    }
    head = -1;
  };
  TOKEN.lastIndex = 0;
  for (let m = TOKEN.exec(sql); m; m = TOKEN.exec(sql)) {
    const token = m[0];
    let end = m.index + token.length;
    if (token === ';') {
      flush(m.index, true);
      start = last = end;
      continue;
    }
    plain(m.index);
    if (token === '/*') {
      let depth = 1;
      while (end < sql.length && depth) {
        if (sql.startsWith('/*', end)) (depth++, (end += 2));
        else if (sql.startsWith('*/', end)) (depth--, (end += 2));
        else end++;
      }
    } else if (!token.startsWith('--')) {
      if (head < 0) head = m.index;
      if (token.startsWith('$')) {
        const close = sql.indexOf(token, end);
        end = close < 0 ? sql.length : close + token.length;
      }
    }
    last = TOKEN.lastIndex = end;
  }
  flush(sql.length, false);
  return out;
}

/**
 * The statement at the cursor. On the rest of a statement's last line, or on a blank
 * line after it, that statement still counts. On a comment line between two statements
 * either could be meant, so neither is returned.
 */
export function statementAt(sql: string, pos: number): ISqlRange | undefined {
  const all = splitSql(sql);
  const next = all.findIndex((s) => pos <= s.end);
  const after = next < 0 ? all.length : next;
  const before = all[after - 1];
  const target = all[after];
  if (!before || (target && (pos >= target.head || !sql.slice(pos, target.head).includes('\n')))) return target;
  const between = sql.slice(before.end, pos);
  const lineBreak = between.indexOf('\n');
  if (lineBreak < 0) return before;
  const lineEnd = sql.indexOf('\n', pos);
  const restOfLine = sql.slice(pos, lineEnd < 0 ? undefined : lineEnd);
  // Any text past the first line is a comment, which may belong to the next statement.
  return (between.slice(lineBreak) + restOfLine).trim() ? undefined : before;
}
