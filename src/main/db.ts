import { createWriteStream, readFileSync } from 'node:fs';
import { rename, rm } from 'node:fs/promises';
import { once } from 'node:events';
import { isIP } from 'node:net';
import type { Writable } from 'node:stream';
import tls from 'node:tls';
import pg from 'pg';
import Cursor from 'pg-cursor';
import { tr } from '../shared/i18n';
import { copyLine } from '../shared/csv';
import { exporter } from '../shared/export';
import { buildWrites, ident, lockRow, relation, selectAll, selectCount, selectPage, splitSql } from '../shared/sql';
import type {
  IActivity,
  IBackend,
  IChangeSet,
  IColumn,
  IConnection,
  ICsvImport,
  IError,
  IField,
  IPage,
  IRelation,
  IRunResult,
  ISecrets,
  ISessionInfo,
  IStatementResult,
  IStructure,
  ITableQuery,
  TExportFormat,
  TRelKind,
  TRow,
} from '../shared/types';
import { assertUnchanged, rowsOf, type ICsvFile } from './csv';
import { expandHome, openTunnel, type ITunnel, type TVerifyHost } from './tunnel';

/** Hands back Postgres' own text for every type: no float rounding, no Date truncation. */
const RAW = { getTypeParser: () => (value: string) => value } as unknown as pg.CustomTypesConfig;
const BROWSE_TIMEOUT = '60s';

/** pg-cursor lacks COPY handlers, and the client calls them blindly. */
class SqlCursor extends Cursor {
  copied = false;
  handleCopyInResponse(connection: { sendCopyFail(message: string): void }) {
    connection.sendCopyFail(tr('ไม่รองรับ COPY FROM STDIN', 'COPY FROM STDIN is not supported'));
  }
  handleCopyData() {
    this.copied = true;
  }
}

type TWork<T> = (client: pg.PoolClient, config: pg.ClientConfig) => Promise<T>;

interface ICopyConnection {
  query(text: string): void;
  sendCopyFromChunk(chunk: Buffer): void;
  endCopyFrom(): void;
  sendCopyFail(message: string): void;
  stream: Writable;
}

/** COPY ... FROM STDIN, fed as fast as the server takes it. */
class CopyIn {
  resolve!: (rows: number) => void;
  reject!: (error: unknown) => void;
  readonly done = new Promise<number>((resolve, reject) => Object.assign(this, { resolve, reject }));
  private readonly settled = new AbortController();
  private failure: unknown;
  private rows = 0;

  constructor(
    private readonly text: string,
    private readonly source: AsyncIterable<string>,
  ) {}

  submit(connection: ICopyConnection) {
    connection.query(this.text);
  }
  async handleCopyInResponse(connection: ICopyConnection) {
    const { signal } = this.settled;
    try {
      for await (const text of this.source) {
        if (signal.aborted) return;
        if (text) connection.sendCopyFromChunk(Buffer.from(text));
        if (connection.stream.writableNeedDrain) await once(connection.stream, 'drain', { signal });
      }
      if (!signal.aborted) connection.endCopyFrom();
    } catch (e) {
      if (signal.aborted) return;
      this.failure = e;
      // The server answers with an error, which ends the statement.
      connection.sendCopyFail('stopped');
    }
  }
  handleCommandComplete(message: { text: string }) {
    this.rows = Number(message.text.split(' ')[1]);
  }
  handleReadyForQuery() {
    this.settled.abort();
    this.resolve(this.rows);
  }
  handleError(error: unknown) {
    this.settled.abort();
    this.reject(this.failure ?? error);
  }
}

interface IEditor {
  client: pg.Client;
  running: boolean;
  cancelled: boolean;
  lost: boolean;
  /** Set before we end the connection ourselves. */
  closing: boolean;
  notices: string[];
}

interface ISession {
  config: pg.ClientConfig;
  pool: pg.Pool;
  /** Lists and kills queries. Separate, because blocked queries can fill the other one. */
  monitor: pg.Pool;
  tunnel?: ITunnel;
  version: string;
  editors: Map<string, Promise<IEditor>>;
}

/** Where a program of its own can reach the same database. */
export interface ITarget {
  connection: IConnection;
  config: pg.ClientConfig;
  pool: pg.Pool;
}

export interface IDatabaseDeps {
  connection(id: string): IConnection;
  secrets(id: string): ISecrets;
  verifyHost: TVerifyHost;
}

export class Database {
  private readonly sessions = new Map<string, Promise<ISession>>();
  /** Explicit choices only; they outlive a dropped connection but not a disconnect. */
  private readonly writable = new Map<string, boolean>();
  /** Editor tabs whose connection dropped while idle, taking any transaction with it. */
  private readonly lostTabs = new Set<string>();
  private readonly commits = new Map<string, number>();
  private importing = { cancel: new AbortController(), sent: 0 };

  constructor(private readonly deps: IDatabaseDeps) {}

  // --- connections -------------------------------------------------------

  async test(conn: IConnection, secrets: ISecrets): Promise<string> {
    const { config, tunnel } = await this.configure(conn, secrets);
    const client = new pg.Client(config);
    client.on('error', () => {});
    try {
      await client.connect();
      return await serverVersion(client);
    } catch (e) {
      throw explain(e, tunnel);
    } finally {
      await client.end().catch(() => {});
      tunnel?.close();
    }
  }

  async connect(id: string): Promise<ISessionInfo> {
    const { version } = await this.session(id);
    return { writable: this.isWritable(id), version };
  }

  async target(id: string): Promise<ITarget> {
    const { config, pool } = await this.session(id);
    return { connection: this.deps.connection(id), config, pool };
  }

  async disconnect(id: string): Promise<void> {
    this.writable.delete(id);
    const pending = this.sessions.get(id);
    this.sessions.delete(id);
    const session = await pending?.catch(() => undefined);
    if (!session) return;
    await this.stopEditors(session);
    await close(session);
  }

  isWritable = (id: string) => this.writable.get(id) ?? this.deps.connection(id).env !== 'production';

  /** Editors and commits that would lose work if the connection were locked. */
  async openTransactions(id: string): Promise<number> {
    const editors = await this.editors(id);
    return editors.filter((e) => e.running || inTransaction(e)).length + (this.commits.get(id) ?? 0);
  }

  async setWritable(id: string, writable: boolean): Promise<void> {
    if (writable === this.isWritable(id)) return;
    this.writable.set(id, writable);
    if (writable) return;
    // Dropping the editor connections rolls back whatever they had open.
    const session = await this.sessions.get(id);
    if (!session) return;
    // Their SET and temp tables go too, so the next run in each tab has to say so.
    for (const tabId of session.editors.keys()) this.lostTabs.add(tabId);
    await this.stopEditors(session);
  }

  private async stopEditors(session: ISession): Promise<void> {
    const editors = [...session.editors.values()];
    session.editors.clear();
    // Each on its own: one that is still connecting must not keep an open transaction alive.
    await Promise.allSettled(editors.map((opening) => opening.then((editor) => stop(session.config, editor))));
  }

  private async configure(conn: IConnection, secrets: ISecrets) {
    const tunnel = conn.ssh && (await openTunnel(conn.ssh, secrets.ssh, conn, this.deps.verifyHost));
    try {
      const config: pg.ClientConfig = {
        host: tunnel ? '127.0.0.1' : conn.host,
        port: tunnel ? tunnel.port : conn.port,
        database: conn.database || conn.user,
        user: conn.user,
        password: secrets.password || undefined,
        ssl: sslOptions(conn),
        connectionTimeoutMillis: 15_000,
        keepAlive: true,
        application_name: 'Joinery',
        types: RAW,
      };
      return { config, tunnel };
    } catch (e) {
      tunnel?.close();
      throw e;
    }
  }

  private session(id: string): Promise<ISession> {
    const existing = this.sessions.get(id);
    if (existing) return existing;
    const opening = this.open(id);
    this.sessions.set(id, opening);
    opening.then(
      (session) =>
        session.tunnel?.onClose(() => {
          if (this.sessions.get(id) === opening) this.sessions.delete(id);
          void close(session);
        }),
      () => {
        if (this.sessions.get(id) === opening) this.sessions.delete(id);
      },
    );
    return opening;
  }

  private async open(id: string): Promise<ISession> {
    const { config, tunnel } = await this.configure(this.deps.connection(id), this.deps.secrets(id));
    const pool = createPool(config, 5);
    try {
      const client = await pool.connect();
      try {
        return { config, pool, monitor: createPool({ ...config, query_timeout: 15_000 }, 1), tunnel, version: await serverVersion(client), editors: new Map() };
      } finally {
        client.release();
      }
    } catch (e) {
      void pool.end();
      tunnel?.close();
      throw explain(e, tunnel);
    }
  }

  /**
   * Read-only per transaction rather than per session: a session-level SET would leak
   * to other clients behind a transaction-pooling PgBouncer.
   */
  private async read<T>(id: string, run: (client: pg.PoolClient) => Promise<T>, timeout = BROWSE_TIMEOUT, via: 'pool' | 'monitor' = 'pool'): Promise<T> {
    const client = await (await this.session(id))[via].connect();
    let broken: Error | undefined;
    try {
      await client.query('BEGIN READ ONLY');
      await client.query(`SET LOCAL statement_timeout = '${timeout}'`);
      const result = await run(client);
      await client.query('COMMIT');
      return result;
    } catch (e) {
      await client.query('ROLLBACK').catch((err) => (broken = err));
      throw e;
    } finally {
      client.release(broken);
    }
  }

  // --- browsing ----------------------------------------------------------

  listRelations(id: string): Promise<IRelation[]> {
    return this.read(id, async (client) => {
      const { rows } = await client.query<string[]>({
        rowMode: 'array',
        text: `SELECT n.nspname, c.relname, c.relkind::text, c.reltuples::bigint,
                 (SELECT coalesce(json_agg(a.attname ORDER BY a.attnum), '[]')
                    FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped),
                 (SELECT p.relname FROM pg_class p
                    WHERE c.relispartition AND p.oid = pg_partition_root(c.oid) AND p.relnamespace = c.relnamespace)
               FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
               WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f')
                 AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname !~ '^pg_(toast|temp)'
               ORDER BY 1, 2`,
      });
      const kinds: Record<string, TRelKind> = { v: 'view', m: 'matview', f: 'foreign' };
      return rows.map(([schema, name, kind, estimate, columns, parent]) => ({
        schema,
        name,
        kind: kinds[kind] ?? 'table',
        estimate: Number(estimate),
        columns: JSON.parse(columns),
        parent: parent ?? undefined,
      }));
    });
  }

  structure(id: string, schema: string, table: string): Promise<IStructure> {
    return this.read(id, async (client) => {
      const ask = async (text: string) =>
        (await client.query<(string | null)[]>({ rowMode: 'array', text, values: [relation(schema, table)] })).rows;
      const columns = await ask(
        `SELECT a.attname, format_type(a.atttypid, a.atttypmod), a.attnotnull,
                CASE a.attidentity WHEN 'a' THEN 'GENERATED ALWAYS AS IDENTITY' WHEN 'd' THEN 'GENERATED BY DEFAULT AS IDENTITY'
                  ELSE pg_get_expr(d.adbin, d.adrelid) END,
                col_description(a.attrelid, a.attnum), a.attidentity = 'a' OR a.attgenerated <> ''
         FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
         WHERE a.attrelid = $1::text::regclass AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum`,
      );
      const primaryKey = await ask(
        `SELECT a.attname FROM pg_index i
         CROSS JOIN LATERAL unnest(i.indkey::int2[]) WITH ORDINALITY k(attnum, ord)
         JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum
         WHERE i.indrelid = $1::text::regclass AND i.indisprimary ORDER BY k.ord`,
      );
      const indexes = await ask(
        `SELECT c.relname, pg_get_indexdef(i.indexrelid) FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
         WHERE i.indrelid = $1::text::regclass ORDER BY i.indisprimary DESC, 1`,
      );
      const constraints = await ask(
        `SELECT conname, pg_get_constraintdef(oid) FROM pg_constraint
         WHERE conrelid = $1::text::regclass ORDER BY contype, 1`,
      );
      const foreignKeys = await ask(
        // A key to a partitioned table also has a row per partition; those have a parent on the same table.
        `SELECT n.nspname, t.relname, (
           SELECT json_agg(json_build_array(a.attname, b.attname) ORDER BY k.ord)
           FROM unnest(c.conkey, c.confkey) WITH ORDINALITY k(own, other, ord)
           JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.own
           JOIN pg_attribute b ON b.attrelid = c.confrelid AND b.attnum = k.other)
         FROM pg_constraint c JOIN pg_class t ON t.oid = c.confrelid JOIN pg_namespace n ON n.oid = t.relnamespace
         WHERE c.conrelid = $1::text::regclass AND c.contype = 'f'
           AND NOT EXISTS (SELECT 1 FROM pg_constraint p WHERE p.oid = c.conparentid AND p.conrelid = c.conrelid)
         ORDER BY c.conname`,
      );
      const named = (rows: (string | null)[][]) => rows.map(([name, definition]) => ({ name: name!, definition: definition! }));
      return {
        columns: columns.map(
          ([name, type, notNull, def, comment, readOnly]): IColumn => ({
            name: name!,
            type: type!,
            notNull: notNull === 't',
            default: def,
            comment,
            readOnly: readOnly === 't',
          }),
        ),
        primaryKey: primaryKey.map(([name]) => name!),
        indexes: named(indexes),
        constraints: named(constraints),
        foreignKeys: foreignKeys.map(([target, name, pairs]) => {
          const columns: [string, string][] = JSON.parse(pairs!);
          return { columns: columns.map(([own]) => own), schema: target!, table: name!, targets: columns.map(([, other]) => other) };
        }),
      };
    });
  }

  fetchPage(id: string, query: ITableQuery): Promise<IPage> {
    return this.read(id, async (client) => {
      const started = performance.now();
      const { fields, rows } = await client.query<TRow>({ rowMode: 'array', ...selectPage(query) });
      return {
        columns: fields.map((f) => f.name),
        oids: fields.map((f) => f.dataTypeID),
        rows: rows.slice(0, query.limit),
        hasMore: rows.length > query.limit,
        ms: Math.round(performance.now() - started),
      };
    });
  }

  countRows(id: string, query: ITableQuery): Promise<string> {
    return this.read(id, async (client) => {
      const { rows } = await client.query<string[]>({ rowMode: 'array', ...selectCount(query) });
      return rows[0][0];
    });
  }

  exportTable(id: string, query: ITableQuery, format: TExportFormat, path: string): Promise<void> {
    return this.read(
      id,
      async (client) => {
        const { text, values } = selectAll(query);
        const cursor = client.query(new Cursor(text, values, { rowMode: 'array', types: RAW }));
        let writer: ReturnType<typeof exporter> | undefined;
        await writeFileSafely(path, async (write) => {
          for (;;) {
            const { rows, fields } = await readCursor(cursor, 1000);
            if (!writer) {
              writer = exporter(fields, format);
              await write(writer.head);
            }
            if (!rows.length) break;
            await write(writer.chunk(rows));
          }
          await write(writer.tail);
        }).finally(() => closeCursor(client, cursor));
      },
      '0',
    );
  }

  // --- server activity ---------------------------------------------------

  private monitor<T>(id: string, run: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    return this.read(id, run, '10s', 'monitor');
  }

  listActivity(id: string): Promise<IActivity> {
    return this.monitor(id, async (client) => {
      // Replication is left out: it never ends, and killing it stops a replica.
      const { rows } = await client.query<IBackend>(
        // leader_pid came with PostgreSQL 13 and query_id with 14; through jsonb a missing one is NULL.
        `SELECT json_build_array(backend_start::text, xact_start::text, query_start::text)::text AS key, datname, pid, to_jsonb(a)->>'leader_pid' AS leader_pid, usename, application_name,
                host(client_addr) AS client_addr, client_port, date_trunc('second', query_start)::text AS query_start,
                date_trunc('second', clock_timestamp() - state_change)::text AS elapsed, state,
                to_jsonb(a)->>'query_id' AS query_id, query
         FROM pg_stat_activity a
         WHERE state NOT IN ('idle', 'disabled') AND pid <> pg_backend_pid() AND backend_type <> 'walsender'
         ORDER BY state_change`,
      );
      const { rows: hidden } = await client.query<string[]>({
        rowMode: 'array',
        text: `SELECT count(*) FROM pg_stat_activity WHERE query = '<insufficient privilege>' AND datname IS NOT NULL`,
      });
      return { backends: rows, hidden: Number(hidden[0][0]) };
    });
  }

  async killBackend(id: string, pid: string, key: string): Promise<void> {
    const [backend, transaction, statement] = JSON.parse(key) as TRow;
    const sent = await this.monitor(id, (client) =>
      // A pid is reused by later connections, and a pooled connection by later queries, so the pid alone
      // could end one that the user never saw. A procedure that commits keeps its statement but not its
      // transaction; a session that is idle in a transaction keeps the transaction. A fastpath call keeps
      // the start time of the query before it.
      client.query(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
         WHERE pid = $1 AND backend_start::text = $2 AND state NOT IN ('idle', 'fastpath function call') AND (xact_start::text = $3 OR query_start::text = $4)`,
        [pid, backend, transaction, statement],
      ),
    );
    if (!sent.rowCount) throw new Error(tr('Query นี้จบไปแล้ว ไม่ได้ kill อะไร', 'This query has already ended. Nothing was killed'));
    // The signal is only a request; the backend ends when it next checks for one.
    for (let i = 0; i < 30; i++) {
      const left = await this.monitor(id, (client) =>
        client.query('SELECT FROM pg_stat_activity WHERE pid = $1 AND backend_start::text = $2', [pid, backend]),
      );
      if (!left.rowCount) return;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error(tr(`ส่งคำสั่ง kill ไปที่ pid ${pid} แล้ว แต่ยังไม่หยุด กด Refresh ดูอีกครั้ง`, `Sent the kill to pid ${pid}, but it has not stopped yet. Press Refresh to check again`));
  }

  // --- editing -----------------------------------------------------------

  /** All or nothing. Fails when a row no longer holds the values the user saw. */
  commit(id: string, changes: IChangeSet): Promise<number> {
    return this.write(id, async (client) => {
      const writes = buildWrites(changes);
      for (const { text, values, guard } of writes) {
        if (guard) {
          const columns = Object.keys(guard.original);
          const lock = lockRow(changes.schema, changes.table, guard.key, columns);
          const { rows } = await client.query<TRow>({ rowMode: 'array', ...lock });
          const row = Object.entries(guard.key)
            .map(([k, v]) => `${k}=${v}`)
            .join(', ');
          if (rows.length !== 1) throw new Error(tr(`Row ${row} ถูกลบไปแล้ว ยังไม่ได้บันทึกอะไร`, `Row ${row} has been deleted. Nothing was saved`));
          const stale = columns.filter((c, i) => rows[0][i] !== guard.original[c]);
          if (stale.length) {
            throw new Error(tr(`Row ${row} ถูกแก้จากที่อื่น (${stale.join(', ')}) ยังไม่ได้บันทึกอะไร ให้ refresh ก่อน`, `Row ${row} was changed elsewhere (${stale.join(', ')}). Nothing was saved. Refresh first`));
          }
        }
        const { rowCount } = await client.query(text, values);
        if (rowCount !== 1) throw new Error(tr(`คาดว่ากระทบ 1 row แต่ได้ ${rowCount}: ${text}`, `Expected to change 1 row but got ${rowCount}: ${text}`));
      }
      return writes.length;
    });
  }

  importProgress = () => this.importing.sent;
  cancelImport = () => this.importing.cancel.abort(new Error(tr('ยกเลิกแล้ว', 'Cancelled')));

  /** All rows or none. One import runs at a time, as its dialog covers the window. */
  importCsv(id: string, file: ICsvFile, spec: ICsvImport): Promise<number> {
    const job = (this.importing = { cancel: new AbortController(), sent: 0 });
    const { signal } = job.cancel;
    const used = spec.columns.flatMap((name, i) => (name === null ? [] : [i]));
    const header = spec.header ? 1 : 0;
    const blanks: number[] = [];
    const lines = async function* () {
      let skip = header;
      await assertUnchanged(file);
      for await (const rows of rowsOf(file.path, spec.encoding, spec.delimiter, blanks)) {
        signal.throwIfAborted();
        const data = rows.slice(skip);
        skip -= rows.length - data.length;
        yield data.map((row) => copyLine(used.map((i) => row[i] ?? (spec.emptyAsNull ? null : '')))).join('');
        job.sent += data.length;
      }
      await assertUnchanged(file);
    };
    /** Postgres counts the rows it was sent; the user looks at the file. */
    const rowInFile = (sent: number) => blanks.reduce((row, blank) => (blank <= row ? row + 1 : row), sent + header);
    return this.write(id, async (client, config) => {
      signal.throwIfAborted();
      await client.query('SET LOCAL statement_timeout = 0');
      const columns = used.map((i) => ident(spec.columns[i]!)).join(', ');
      const copy = new CopyIn(`COPY ${relation(spec.schema, spec.table)} (${columns}) FROM STDIN`, lines());
      // Everything may be sent already, with the server still busy in a trigger or waiting for a lock.
      let cancelled: Promise<void> | undefined;
      const cancel = () => (cancelled = requestCancel(config, client).catch(() => kill(client as unknown as pg.Client)));
      signal.addEventListener('abort', cancel);
      try {
        client.query(copy as unknown as pg.Submittable);
        return await copy.done;
      } catch (err) {
        const e = err as pg.DatabaseError;
        const [, line, column] = /^COPY .*?, line (\d+)(?:, column (.*))?/ms.exec(e.where ?? '') ?? [];
        // A lost connection or a cancelled statement is not the row's fault.
        if (line && !/^(08|57)/.test(e.code ?? '')) {
          e.message = tr(`แถวที่ ${rowInFile(Number(line))} ในไฟล์${column ? `, column ${column}` : ''}\n${e.message}`, `Row ${rowInFile(Number(line))} of the file${column ? `, column ${column}` : ''}\n${e.message}`);
        }
        throw e;
      } finally {
        signal.removeEventListener('abort', cancel);
        // A late cancel would hit the next statement.
        await cancelled;
        signal.throwIfAborted();
      }
    });
  }

  /** One transaction, which commits only if the connection is still writable at the end. */
  private async write<T>(id: string, run: TWork<T>): Promise<T> {
    this.commits.set(id, (this.commits.get(id) ?? 0) + 1);
    try {
      return await this.transact(id, run);
    } finally {
      this.commits.set(id, this.commits.get(id)! - 1);
    }
  }

  private async transact<T>(id: string, run: TWork<T>): Promise<T> {
    this.assertWritable(id);
    const { pool, config } = await this.session(id);
    const client = await pool.connect();
    let broken: Error | undefined;
    let committing = false;
    try {
      await client.query('BEGIN READ WRITE');
      await client.query("SET LOCAL lock_timeout = '10s'");
      const result = await run(client, config);
      // The connection may have been locked while a row lock was awaited.
      this.assertWritable(id);
      committing = true;
      await client.query('COMMIT');
      return result;
    } catch (e) {
      await client.query('ROLLBACK').catch((err) => (broken = err));
      if (committing && !(e as pg.DatabaseError).code) {
        throw new Error(tr('Connection หลุดระหว่าง COMMIT ไม่รู้ว่าบันทึกสำเร็จหรือไม่ ให้ refresh ดูข้อมูลก่อนลองใหม่', 'The connection was lost during COMMIT, so it is not known whether the changes were saved. Refresh and check the data before trying again'));
      }
      throw e;
    } finally {
      client.release(broken);
    }
  }

  assertWritable(id: string) {
    if (!this.isWritable(id)) throw new Error(tr('Connection นี้เป็น read-only อยู่', 'This connection is read-only'));
  }

  // --- SQL editor --------------------------------------------------------

  /** Each editor tab owns a connection, so BEGIN, SET and temp tables last between runs. */
  async run(id: string, tabId: string, sql: string, limit: number): Promise<IRunResult> {
    if (this.lostTabs.delete(tabId)) {
      // Running on a fresh connection would commit at once what the user thinks is in a transaction.
      throw new Error(
        tr('Connection เดิมของ tab นี้หลุดหรือถูกล็อกไปแล้ว BEGIN, SET และ temp table หายไป ยังไม่ได้รันอะไร กดรันอีกครั้งเพื่อต่อใหม่', 'The connection of this tab was lost or locked, so BEGIN, SET and temp tables are gone. Nothing was run. Run again to reconnect'),
      );
    }
    const editor = await this.editor(id, tabId);
    if (editor.running) throw new Error(tr('Query ก่อนหน้ายังรันอยู่', 'The previous query is still running'));
    editor.running = true;
    editor.cancelled = false;
    editor.notices = [];
    const results: IStatementResult[] = [];
    let error: IError | null = null;
    try {
      for (const { text, from, head } of splitSql(sql)) {
        if (editor.cancelled) {
          error = { message: tr('ยกเลิกแล้ว', 'Cancelled') };
          break;
        }
        try {
          results.push(await this.runOne(id, editor, text, text.slice(head - from), limit));
        } catch (e) {
          error = toError(e);
          if (error.position !== undefined) {
            // Postgres counts characters, JavaScript counts UTF-16 units.
            error.position = from + [...text].slice(0, error.position).join('').length;
          }
          break;
        }
      }
    } finally {
      editor.running = false;
    }
    return {
      results,
      error,
      notices: editor.notices,
      inTransaction: inTransaction(editor),
      connectionLost: editor.lost,
    };
  }

  private async runOne(
    id: string,
    editor: IEditor,
    sql: string,
    /** `sql` without its leading comments. */
    body: string,
    limit: number,
  ): Promise<IStatementResult> {
    const { client } = editor;
    // Refused before sending: COPY (DELETE ... RETURNING) TO STDOUT would already have deleted.
    if (/^copy\b[\s\S]*\b(stdin|stdout)\b/i.test(body)) throw new Error(tr('ไม่รองรับ COPY ผ่าน STDIN/STDOUT', 'COPY through STDIN/STDOUT is not supported'));
    // One transaction per statement: a stray COMMIT cannot leave the read-only scope,
    // and the cursor's extended protocol refuses multiple commands in one string.
    // A plain SET runs outside it so it lasts; it cannot write, nor undo BEGIN READ ONLY.
    const locked = !this.isWritable(id);
    if (locked && (editor.closing || inTransaction(editor))) throw new Error(tr('Connection ถูกล็อกแล้ว ยังไม่ได้รันคำสั่งนี้', 'The connection is locked now. This statement was not run'));
    const readOnly = locked && !/^(set|reset)\s/i.test(body);
    if (locked && /^(begin|start|savepoint|declare|prepare|listen)\b/i.test(body)) {
      editor.notices.push(tr('Read-only: แต่ละคำสั่งรันใน transaction ของตัวเอง คำสั่งนี้จึงไม่มีผลกับคำสั่งถัดไป', 'Read-only: each statement runs in its own transaction, so this one has no effect on the next'));
    }
    if (readOnly) await client.query('BEGIN READ ONLY');
    const started = performance.now();
    try {
      const cursor = client.query(new SqlCursor(sql, [], { rowMode: 'array', types: RAW }));
      const { rows, fields, command, rowCount } = await readCursor(cursor, limit + 1);
      const truncated = rows.length > limit;
      if (truncated) await closeCursor(client, cursor);
      if (cursor.copied) throw new Error(tr('ไม่รองรับ COPY TO STDOUT ใช้ปุ่ม export แทน', 'COPY TO STDOUT is not supported. Use the export buttons instead'));
      return {
        sql,
        command: command ?? 'SELECT',
        rowCount: truncated ? null : rowCount,
        fields,
        rows: truncated ? rows.slice(0, limit) : rows,
        truncated,
        ms: Math.round(performance.now() - started),
      };
    } finally {
      // Also waits until the server is ready again, which settles the transaction status.
      await client.query(readOnly ? 'ROLLBACK' : '').catch(() => {});
    }
  }

  async cancel(id: string, tabId: string): Promise<void> {
    const session = await this.sessions.get(id);
    const editor = await session?.editors.get(tabId);
    if (!session || !editor?.running) return;
    editor.cancelled = true;
    try {
      await requestCancel(session.config, editor.client);
    } catch (e) {
      kill(editor.client);
      throw new Error(tr(`ส่งคำสั่ง cancel ไม่ได้ จึงตัด connection แทน query อาจยังรันอยู่ที่ server (${toError(e).message})`, `Could not send the cancel, so the connection was closed instead. The query may still be running on the server (${toError(e).message})`));
    }
  }

  async closeEditor(id: string, tabId: string): Promise<void> {
    const session = await this.sessions.get(id)?.catch(() => undefined);
    const editor = await session?.editors.get(tabId)?.catch(() => undefined);
    session?.editors.delete(tabId);
    this.lostTabs.delete(tabId);
    if (editor) await stop(session!.config, editor);
  }

  /** Connected editors. */
  private async editors(id: string): Promise<IEditor[]> {
    const session = await this.sessions.get(id)?.catch(() => undefined);
    // One that is still connecting holds nothing yet, and must not delay the caller.
    const pending = new Promise<null>((resolve) => setImmediate(resolve, null));
    const now = [...(session?.editors.values() ?? [])].map((e) => Promise.race([e.catch(() => null), pending]));
    return (await Promise.all(now)).filter((e) => e !== null);
  }

  private async editor(id: string, tabId: string): Promise<IEditor> {
    const session = await this.session(id);
    const existing = session.editors.get(tabId);
    if (existing) return existing;
    const forget = () => {
      if (session.editors.get(tabId) === opening) session.editors.delete(tabId);
    };
    const opening = (async () => {
      const client = new pg.Client(session.config);
      const editor: IEditor = { client, running: false, cancelled: false, lost: false, closing: false, notices: [] };
      const lost = () => {
        // 'error' and 'end' both arrive for one loss.
        if (editor.lost) return;
        editor.lost = true;
        forget();
        // A loss during a run is reported by that run.
        if (!editor.closing && !editor.running) this.lostTabs.add(tabId);
      };
      client.on('error', lost).on('end', lost);
      client.on('notice', (n) => editor.notices.push(`${n.severity}: ${n.message}`));
      await client.connect();
      return editor;
    })();
    session.editors.set(tabId, opening);
    opening.catch(forget);
    return opening;
  }
}

const inTransaction = (e: IEditor) =>
  !e.lost && ['T', 'E'].includes((e.client as unknown as { getTransactionStatus(): string }).getTransactionStatus());

function kill(client: pg.Client) {
  client.end().catch(() => {});
}

/** Ends an editor on purpose. Dropping only the socket would leave its query running on the server. */
async function stop(config: pg.ClientConfig, editor: IEditor): Promise<void> {
  editor.closing = true;
  if (editor.running) {
    editor.cancelled = true;
    await requestCancel(config, editor.client).catch(() => {});
  }
  kill(editor.client);
}

/**
 * The protocol's own cancel: it needs no free pool client, and reaches the right
 * backend behind a load balancer or PgBouncer, where a pid alone may not.
 */
function requestCancel(config: pg.ClientConfig, client: pg.ClientBase): Promise<void> {
  const { processID, secretKey } = client as unknown as { processID: number; secretKey: number };
  const connection = new pg.Connection({ ssl: config.ssl } as pg.ConnectionConfig) as unknown as NodeJS.EventEmitter & {
    connect(port: number, host: string): void;
    requestSsl(): void;
    cancel(processID: number, secretKey: number): void;
    stream: { destroy(): void };
  };
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Cancel timeout')), 5000);
    const send = () => connection.cancel(processID, secretKey);
    connection.on('error', reject);
    // The server closes the connection once it has handled the request.
    connection.once('end', () => {
      clearTimeout(timer);
      resolve();
    });
    connection.once('connect', () => (config.ssl ? connection.requestSsl() : send()));
    connection.once('sslconnect', send);
    connection.connect(config.port!, config.host!);
  }).finally(() => connection.stream.destroy());
}

/** Frees the client for its next query. A cursor that failed has already done so. */
async function closeCursor(client: pg.ClientBase, cursor: Cursor): Promise<void> {
  if ((cursor as unknown as { state: string }).state === 'error') return;
  let ended = () => {};
  // close() waits for the server, which never answers on a dropped connection.
  const dropped = new Promise<void>((resolve) => client.once('end', (ended = resolve)));
  await Promise.race([cursor.close().catch(() => {}), dropped]);
  client.off('end', ended);
}

function createPool(config: pg.ClientConfig, max: number): pg.Pool {
  const pool = new pg.Pool({ ...config, max, idleTimeoutMillis: 60_000 });
  // An idle client losing its server is not fatal; the pool replaces it.
  pool.on('error', () => {});
  // The pool stops listening while a client is checked out; its query still rejects.
  pool.on('connect', (client) => client.on('error', () => {}));
  return pool;
}

async function close({ pool, monitor, editors, tunnel }: ISession): Promise<void> {
  for (const editor of editors.values()) editor.then((e) => kill(e.client)).catch(() => {});
  editors.clear();
  const ended = Promise.allSettled([pool.end(), monitor.end()]);
  // A stuck query must not keep the app from closing the connection.
  await Promise.race([ended, new Promise((r) => setTimeout(r, 1000))]);
  tunnel?.close();
}

async function serverVersion(client: pg.ClientBase): Promise<string> {
  const { rows } = await client.query({ rowMode: 'array', text: 'SHOW server_version' });
  return rows[0][0];
}

interface IBatch {
  rows: TRow[];
  fields: IField[];
  command: string | null;
  rowCount: number | null;
}

function readCursor(cursor: Cursor, count: number): Promise<IBatch> {
  return new Promise((resolve, reject) => {
    cursor.read(count, (err, rows, result) => {
      if (err) return reject(err);
      resolve({
        rows: rows as TRow[],
        fields: (result?.fields ?? []).map((f) => ({ name: f.name, oid: f.dataTypeID })),
        command: result?.command ?? null,
        rowCount: result?.rowCount ?? null,
      });
    });
  });
}

function sslOptions(conn: IConnection): pg.ClientConfig['ssl'] {
  if (conn.sslMode === 'disable') return false;
  if (conn.sslMode === 'require') return { rejectUnauthorized: false };
  return {
    rejectUnauthorized: true,
    ca: conn.caPath ? readFileSync(expandHome(conn.caPath), 'utf8') : undefined,
    servername: isIP(conn.host) ? undefined : conn.host,
    // Through a tunnel the socket goes to 127.0.0.1; the certificate names the real host.
    checkServerIdentity: (_host, cert) => tls.checkServerIdentity(conn.host, cert),
  };
}

function explain(e: unknown, tunnel?: ITunnel): Error {
  const error = e as Error;
  if (tunnel?.lastError()) return new Error(tunnel.lastError());
  if (/no pg_hba\.conf entry.*no encryption/.test(error.message)) {
    return new Error(tr(`${error.message}\nServer ต้องการ SSL: เปลี่ยน SSL mode เป็น require หรือ verify-full`, `${error.message}\nThe server requires SSL: change the SSL mode to require or verify-full`));
  }
  if (/does not support SSL/.test(error.message)) {
    return new Error(tr(`${error.message}\nServer ไม่รองรับ SSL: เปลี่ยน SSL mode เป็น disable`, `${error.message}\nThe server does not support SSL: change the SSL mode to disable`));
  }
  return error;
}

export function toError(e: unknown): IError {
  const err = e as pg.DatabaseError & { errors?: Error[]; code?: string };
  return {
    // A refused localhost connection is an AggregateError with an empty message.
    message: err.message || err.errors?.[0]?.message || err.code || String(e),
    detail: err.detail,
    hint: err.hint,
    position: err.position ? Number(err.position) - 1 : undefined,
  };
}

/** Writes beside the target first, so a failed export never replaces a good file. */
export async function writeFileSafely(
  path: string,
  produce: (write: (text: string) => Promise<void>) => Promise<void>,
): Promise<void> {
  const partial = `${path}.partial`;
  const stream = createWriteStream(partial);
  const failed = new Promise<never>((_, reject) => stream.once('error', reject));
  failed.catch(() => {});
  try {
    const work = produce(async (text) => {
      if (!stream.write(text)) await Promise.race([once(stream, 'drain'), failed]);
    });
    await Promise.race([work, failed]);
    stream.end();
    await Promise.race([once(stream, 'finish'), failed]);
    await rename(partial, path);
  } catch (e) {
    stream.destroy();
    await rm(partial, { force: true });
    throw e;
  }
}
