import { execFile, spawn, type ChildProcess, type StdioOptions } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readdir, rename, rm } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { Transform } from 'node:stream';
import { promisify } from 'node:util';
import { tr } from '../shared/i18n';
import { ident, literal } from '../shared/sql';
import type { IBackup, IRestore } from '../shared/types';
import type { Database, ITarget } from './db';
import { expandHome } from './tunnel';

const run = promisify(execFile);
const HOMES = ['/opt/homebrew/opt', '/usr/local/opt', '/Applications/Postgres.app/Contents/Versions', '/Library/PostgreSQL'];

/** The newest pg_dump, pg_restore and psql on this Mac: they refuse servers and files newer than themselves. */
async function findTools(): Promise<string> {
  const list = async (home: string) =>
    (await readdir(home).catch(() => [])).filter((n) => /^(libpq|postgresql|\d)/.test(n)).map((n) => join(home, n, 'bin'));
  const dirs = (await Promise.all(HOMES.map(list))).flat();
  const found = await Promise.all(
    dirs.map(async (dir) => {
      const versions = ['pg_dump', 'pg_restore', 'psql'].map((name) => run(join(dir, name), ['--version']));
      const [dump] = await Promise.all(versions).catch(() => []);
      return { dir, version: parseFloat(dump?.stdout.match(/\d+(\.\d+)?/)?.[0] ?? '0') };
    }),
  );
  const best = found.sort((a, b) => b.version - a.version)[0];
  if (!best?.version) throw new Error(tr('ไม่พบ pg_dump ในเครื่องนี้ ติดตั้งก่อนด้วยคำสั่ง: brew install libpq', 'pg_dump was not found on this Mac. Install it first with: brew install libpq'));
  return best.dir;
}

/** Only what is named here: the user's own PG* variables must not redirect a restore. */
function environment({ connection, config }: ITarget, database = config.database): NodeJS.ProcessEnv {
  const verify = connection.sslMode === 'verify-full';
  return {
    HOME: process.env.HOME,
    LC_ALL: 'C',
    PGHOST: connection.host,
    // Through a tunnel the socket goes to 127.0.0.1; the certificate names the real host.
    ...(connection.ssh && { PGHOSTADDR: '127.0.0.1' }),
    PGPORT: String(config.port),
    PGUSER: config.user,
    PGDATABASE: database,
    ...(config.password && { PGPASSWORD: String(config.password) }),
    PGSSLMODE: connection.sslMode,
    // Named even when unused: a ~/.postgresql/root.crt would make `require` verify against it.
    PGSSLROOTCERT: !verify ? '/nonexistent' : connection.caPath ? expandHome(connection.caPath) : 'system',
    PGGSSENCMODE: 'disable',
    PGCONNECT_TIMEOUT: '15',
    PGAPPNAME: 'Joinery',
  };
}

const XID = 'joinery-xid ';

const LOST = 'joinery-lost ';
const LINKS = `FROM pg_inherits i JOIN pg_class p ON p.oid = i.inhparent AND p.relkind IN ('p', 'r') AND p.relpersistence <> 't'
    JOIN pg_namespace pn ON pn.oid = p.relnamespace
    JOIN pg_class c ON c.oid = i.inhrelid JOIN pg_namespace n ON n.oid = c.relnamespace`;
/**
 * Dropping a partitioned table takes its partitions along without asking for CASCADE, and a table that is
 * recreated is no longer part of a parent that stays. So the script notes every parent and child when it
 * starts. Before its COMMIT each child must exist, and each parent that was not replaced must still have it.
 * The locks stop new ones in between, and let everyone else read and write.
 */
const NOTE_PARTITIONS = `DO $$ DECLARE parent regclass; BEGIN
  FOR parent IN SELECT oid FROM pg_class c WHERE relpersistence <> 't'
      AND (relkind = 'p' OR relkind = 'r' AND EXISTS (SELECT FROM pg_inherits WHERE inhparent = c.oid)) LOOP
    BEGIN EXECUTE format('LOCK TABLE ONLY %s IN SHARE UPDATE EXCLUSIVE MODE', parent);
    EXCEPTION WHEN insufficient_privilege THEN NULL; -- Then it cannot be dropped either.
    END;
  END LOOP;
  PERFORM set_config('joinery.partitions', (SELECT coalesce(jsonb_agg(jsonb_build_array(p.oid, n.nspname, c.relname)), '[]') ${LINKS})::text, true);
END $$;`;
const CHECK_PARTITIONS = `DO $$ DECLARE lost text; BEGIN
  SELECT string_agg(concat(l->>1, '.', l->>2), ', ') INTO lost FROM jsonb_array_elements(current_setting('joinery.partitions')::jsonb) l
    LEFT JOIN (pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace) ON n.nspname = l->>1 AND c.relname = l->>2
    WHERE c.oid IS NULL OR EXISTS (SELECT FROM pg_class WHERE oid = (l->>0)::oid)
      AND NOT EXISTS (SELECT FROM pg_inherits WHERE inhparent = (l->>0)::oid AND inhrelid = c.oid);
  IF lost IS NOT NULL THEN RAISE EXCEPTION '${LOST}%', lost; END IF;
END $$;`;
const lostPartitions = (names: string) =>
  tr(
    `เขียนทับไม่ได้ เพราะ partition หรือ table ลูกเหล่านี้ไม่ตรงกับในไฟล์ backup และจะหายหรือหลุดจาก table แม่: ${names}\n` +
      'ให้ restore เป็น database ใหม่แทน หรือ แยกออกก่อน (DETACH PARTITION หรือ NO INHERIT)',
    `Cannot replace: these partitions or child tables differ from the backup file and would be lost or cut off from their parent: ${names}\n` +
      'Restore to a new database instead, or detach them first (DETACH PARTITION or NO INHERIT)',
  );

/** Fits the script's opening SET lines and its final COMMIT to this server; the data between passes untouched. */
function adaptScript() {
  const TAIL = 4096;
  const latin = (text: Buffer) => text.toString('latin1');
  const adapted = (text: Buffer) =>
    latin(text)
      // The database may have other defaults. This has to come before the first query.
      .replace('SET statement_timeout = 0;', '$& SET TRANSACTION ISOLATION LEVEL READ COMMITTED READ WRITE;')
      // Servers before 17 do not know it.
      .replace('SET transaction_timeout = 0;', "SELECT set_config(name, '0', false) FROM pg_settings WHERE name = 'transaction_timeout';")
      // Waiting for a lock also blocks everyone who comes after. The id tells later whether the COMMIT was done.
      .replace('SET lock_timeout = 0;', () => `SET lock_timeout = '30s'; SELECT '${XID}' || txid_current(); ${NOTE_PARTITIONS}`);
  let started = false;
  let held = Buffer.alloc(0);
  return new Transform({
    transform(chunk: Buffer, _encoding, done) {
      held = Buffer.concat([held, chunk]);
      if (!started) {
        if (!held.includes('SET row_security')) return done();
        held = Buffer.from(adapted(held), 'latin1');
        started = true;
      }
      const ready = held.subarray(0, Math.max(0, held.length - TAIL));
      held = held.subarray(ready.length);
      done(null, ready);
    },
    flush(done) {
      const text = started ? latin(held) : adapted(held);
      const at = text.lastIndexOf('\nCOMMIT;\n');
      done(null, Buffer.from(at < 0 ? text : `${text.slice(0, at)}\n${CHECK_PARTITIONS}${text.slice(at)}`, 'latin1'));
    },
  });
}

const within = <T>(ms: number, work: Promise<T>): Promise<T> =>
  Promise.race([work, new Promise<never>((_, reject) => setTimeout(reject, ms, new Error(tr('Server ไม่ตอบ', 'The server is not responding'))).unref())]);

/** What every target already has. It stays, so its entries are left out of the restore. */
const BLANK = ['SCHEMA - public', 'EXTENSION - plpgsql'];

const textOf = (line: string) => /^\d+; \d+ \d+ (.*)$/.exec(line)?.[1] ?? '';

/**
 * `TABLE app users` and its other beginnings, for a contents line such as `221; 1259 16604 TABLE app users some_owner`.
 * Nothing is quoted there, so the end of a name cannot be told from its owner: `users` also matches `users old`.
 */
function keysOf(line: string): string[] {
  const words = textOf(line).split(' ');
  return words.slice(1).map((_, i) => words.slice(0, i + 1).join(' '));
}

/** `roles` are the known owners with a space in their name. */
function entriesFor(toc: string[], kept: string[], roles: string[]): string[] {
  const texts = new Set(toc.map(textOf));
  const left = new Set(kept);
  return toc.filter((line) => {
    const text = textOf(line);
    // Only an extension's owner may comment on it, and on hosted servers that is not the user.
    if (text.startsWith('COMMENT - EXTENSION ')) return false;
    // Rows whose table is in the file as well are not an extension's, whatever the names look like.
    if (texts.has(text.replace(/^TABLE DATA /, 'TABLE ').replace(/^SEQUENCE SET /, 'SEQUENCE ')) && /^(TABLE DATA|SEQUENCE SET) /.test(text)) return true;
    return !keysOf(line).some((key) => {
      const owner = text.slice(key.length + 1);
      return left.has(key) && (!key.startsWith('SCHEMA ') || !owner.includes(' ') || roles.includes(owner));
    });
  });
}

/** The contents to restore over a database that is in use, in an order in which the old objects can be dropped. */
async function entriesToReplace({ pool }: ITarget, toc: string[], roles: string[]): Promise<string[]> {
  const ask = async (text: string) => (await pool.query<string[]>({ rowMode: 'array', text })).rows;
  // Dropping a schema or an extension would take, or trip over, what the backup lacks. The rows in an
  // extension's own tables stay with it.
  const existing = await ask(`SELECT 'SCHEMA - ' || nspname FROM pg_namespace UNION ALL SELECT 'EXTENSION - ' || extname FROM pg_extension
    UNION ALL SELECT kind || n.nspname || ' ' || c.relname
      FROM pg_extension e CROSS JOIN unnest(e.extconfig) config JOIN pg_class c ON c.oid = config
      JOIN pg_namespace n ON n.oid = c.relnamespace CROSS JOIN (VALUES ('TABLE DATA '), ('SEQUENCE SET ')) kinds (kind)`);
  const entries = entriesFor(toc, [...BLANK, ...existing.map(([entry]) => entry)], roles);

  // The script checks this for certain, but only after a possibly long restore.
  const keys = new Set(entries.flatMap(keysOf));
  const partitions = await ask(`SELECT pn.nspname || ' ' || p.relname, n.nspname || ' ' || c.relname ${LINKS}`);
  const holds = (table: string) => keys.has(`TABLE ${table}`) || keys.has(`FOREIGN TABLE ${table}`);
  const lost = partitions.filter(([parent, child]) => holds(parent) !== holds(child));
  if (lost.length) throw new Error(lostPartitions(lost.map(([, child]) => child.replace(' ', '.')).join(', ')));

  // Drops run from the last entry to the first, and a partition's key goes only together with its parent's.
  const parents = await ask(`SELECT 'CONSTRAINT ' || n.nspname || ' ' || c.relname || ' ' || k.conname
    FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid AND c.relkind = 'p' JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE k.contype IN ('p', 'u', 'x') ORDER BY (SELECT count(*) FROM pg_partition_ancestors(c.oid)) DESC`);
  const rank = new Map(parents.map(([key], i) => [key, i]));
  const rankOf = (line: string) => Math.max(-1, ...keysOf(line).map((key) => rank.get(key) ?? -1));
  const isConstraint = (line: string) => /^\d+; \d+ \d+ CONSTRAINT /.test(line);
  const ordered = entries.filter(isConstraint).sort((a, b) => rankOf(a) - rankOf(b));
  const isComment = (line: string) => /^\d+; \d+ \d+ COMMENT .+? CONSTRAINT /.test(line);
  const moved = entries.map((line) => (isConstraint(line) ? ordered.shift()! : line));
  return [...moved.filter((line) => !isComment(line)), ...moved.filter(isComment)];
}

/** The new database sorts and compares text as the current one does. */
async function localeOf({ pool }: ITarget): Promise<string> {
  // The columns differ between versions, so take whatever is there.
  const { rows } = await pool.query<[string]>({
    rowMode: 'array',
    text: `SELECT to_jsonb(d) || jsonb_build_object('encoding', pg_encoding_to_char(encoding)) FROM pg_database d WHERE datname = current_database()`,
  });
  const db = JSON.parse(rows[0][0]) as Record<string, string | null>;
  const locale = db.datlocale ?? db.daticulocale;
  const options = [`TEMPLATE template0 ENCODING ${literal(db.encoding)}`, `LC_COLLATE ${literal(db.datcollate)} LC_CTYPE ${literal(db.datctype)}`];
  if (db.datlocprovider === 'i') options.push(`LOCALE_PROVIDER icu ICU_LOCALE ${literal(locale)}`);
  if (db.datlocprovider === 'b') options.push(`LOCALE_PROVIDER builtin BUILTIN_LOCALE ${literal(locale)}`);
  if (db.daticurules) options.push(`ICU_RULES ${literal(db.daticurules)}`);
  return options.join(' ');
}

/** Whether a transaction whose client is gone was committed. */
async function committed({ pool }: ITarget, xid: string, error: string): Promise<boolean> {
  try {
    for (let i = 0; i < 20; i++) {
      const { rows } = await within(5000, pool.query<[string]>({ rowMode: 'array', text: 'SELECT txid_status($1)', values: [xid] }));
      if (rows[0][0] !== 'in progress') return rows[0][0] === 'committed';
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  } catch {
    // Said below.
  }
  throw new Error(tr(`Connection หลุดก่อนรู้ผล อาจบันทึกไปแล้วหรือไม่ก็ได้ ให้ดูข้อมูลก่อนลองใหม่\n${error}`, `The connection was lost before the result was known. It may or may not have been saved, so check the data before trying again\n${error}`));
}

interface IExit {
  code: number | null;
  error: string;
}

/** One backup or restore at a time: its dialog covers the window. */
export class Backups {
  private readonly files = new Map<string, string>();
  private readonly children = new Set<ChildProcess>();
  private running: Promise<void> | null = null;
  private cancelled = false;
  private table = '';

  constructor(private readonly db: Database) {}

  isRunning = () => this.running !== null;
  /** The table being copied. */
  progress = () => this.table;
  cancel = () => {
    this.cancelled = true;
    // SIGINT makes them cancel their statement on the server first.
    for (const child of this.children) {
      child.kill('SIGINT');
      setTimeout(() => child.kill('SIGKILL'), 5000).unref();
    }
  };

  /** Cancels, and resolves when everything half-made is removed. */
  async stop(): Promise<void> {
    this.cancel();
    await this.running?.catch(() => {});
  }

  /** Resolves once `path` holds a complete backup. */
  backup(id: string, path: string): Promise<void> {
    return this.job(async () => {
      const target = await this.db.target(id);
      const tools = await findTools();
      const partial = `${path}.partial`;
      try {
        // A restored copy of a subscription would share the original's slot on the publisher.
        const args = ['-Fc', '-w', '-v', '--no-subscriptions', '--lock-wait-timeout=30s', '-f', partial];
        const { exit } = this.start(join(tools, 'pg_dump'), args, environment(target), ['ignore', 'ignore', 'pipe']);
        this.check(await exit);
        await rename(partial, path);
      } catch (e) {
        await rm(partial, { force: true });
        throw e;
      }
    });
  }

  /** Reads what a backup holds. */
  async open(path: string): Promise<IBackup> {
    const toc = await this.contents(await findTools(), path);
    if (/^\d+; \d+ \d+ TABLE DATA /m.test(toc) && !/^\d+; \d+ \d+ TABLE (?!DATA |ATTACH )/m.test(toc)) {
      throw new Error(tr('ไฟล์นี้มีแต่ข้อมูล ไม่มีโครงสร้าง table (pg_dump --data-only) จึง restore ไม่ได้', 'This file holds only data and no table structure (pg_dump --data-only), so it cannot be restored'));
    }
    const field = (name: string) => toc.match(new RegExp(`^;\\s+${name}:? (.*)$`, 'm'))?.[1] ?? '';
    const id = randomUUID();
    this.files.set(id, path);
    return {
      id,
      name: basename(path),
      database: field('dbname'),
      createdAt: field('Archive created at'),
      serverVersion: field('Dumped from database version').split(' ')[0],
      tables: toc.match(/^\d+; \d+ \d+ TABLE DATA /gm)?.length ?? 0,
    };
  }

  private async contents(tools: string, path: string): Promise<string> {
    try {
      return (await run(join(tools, 'pg_restore'), ['-l', path], { maxBuffer: 1 << 28 })).stdout;
    } catch (e) {
      const reason = String((e as { stderr?: string }).stderr || (e as Error).message).trim();
      throw new Error(tr(`เปิดเป็นไฟล์ backup ไม่ได้ ใช้ได้เฉพาะไฟล์แบบ custom ของ pg_dump (-Fc) ไม่ใช่ไฟล์ .sql\n${reason}`, `Cannot open this as a backup file. Only the custom format of pg_dump (-Fc) works, not .sql files\n${reason}`));
    }
  }

  /** One transaction: either everything in the backup is restored, or nothing changes. */
  restore(id: string, file: string, { database, owners }: IRestore): Promise<void> {
    return this.job(async () => {
      const path = this.files.get(file);
      if (!path) throw new Error(tr('ไม่พบไฟล์ ให้เลือกใหม่', 'File not found. Choose it again'));
      this.db.assertWritable(id);
      if (database === null && (await this.db.openTransactions(id))) {
        throw new Error(tr('มี transaction หรือ query ที่ยังไม่จบใน SQL tab ให้ COMMIT หรือ ROLLBACK ก่อน', 'A SQL tab has an unfinished transaction or query. COMMIT or ROLLBACK it first'));
      }
      const target = await this.db.target(id);
      const tools = await findTools();
      const toc = (await this.contents(tools, path)).split('\n');
      const known = await target.pool.query<{ rolname: string }>(`SELECT rolname FROM pg_roles WHERE rolname LIKE '% %'`);
      const roles = known.rows.map((row) => row.rolname);
      const entries = database === null ? await entriesToReplace(target, toc, roles) : entriesFor(toc, BLANK, roles);
      this.stopIfCancelled();
      if (database === null) return this.load(tools, target, path, entries, undefined, ['--clean', '--if-exists'], owners);

      if (Buffer.byteLength(database) > 63) throw new Error(tr('ชื่อ database ยาวเกิน 63 bytes (อักษรไทยตัวละ 3 bytes)', 'The database name is longer than 63 bytes (a Thai letter takes 3)'));
      await target.pool.query(`CREATE DATABASE ${ident(database)} ${await localeOf(target)}`);
      try {
        await this.load(tools, target, path, entries, database, [], owners);
      } catch (e) {
        await within(15_000, target.pool.query(`DROP DATABASE ${ident(database)}`)).catch((drop: Error) => {
          (e as Error).message += tr(`\nลบ database ${database} ที่สร้างไว้ไม่ได้: ${drop.message}`, `\nCould not drop the new database ${database}: ${drop.message}`);
        });
        throw e;
      }
    });
  }

  /**
   * pg_restore writes the script and psql runs it, because pg_restore on its own sends settings that
   * older servers refuse. The script's last statement is its COMMIT, so a cut one changes nothing.
   */
  private async load(
    tools: string,
    target: ITarget,
    path: string,
    entries: string[],
    database: string | undefined,
    clean: string[],
    owners: boolean,
  ): Promise<void> {
    const env = environment(target, database);
    const args = [...clean, ...(owners ? [] : ['--no-owner', '--no-privileges'])];
    args.push('-v', '--no-subscriptions', '--single-transaction', '-L', '/dev/stdin', '-f', '-', path);
    const reader = this.start(join(tools, 'pg_restore'), args, env, 'pipe');
    const writer = this.start(join(tools, 'psql'), ['-X', '-q', '-A', '-t', '-w', '-v', 'ON_ERROR_STOP=1'], env, 'pipe');
    let output = '';
    let xid: string | undefined;
    writer.child.stdout!.setEncoding('utf8').on('data', (text: string) => {
      if (!xid) xid = (output += text).match(new RegExp(`${XID}(\\d+)\\n`))?.[1];
    });
    // Either end may stop first; the exit codes tell why.
    for (const pipe of [reader.child.stdin!, writer.child.stdin!]) pipe.on('error', () => {});
    reader.child.stdin!.end(entries.join('\n'));
    reader.child.stdout!.pipe(adaptScript()).pipe(writer.child.stdin!);
    const written = await writer.exit;
    // After a success it ends by itself, and may be a moment behind.
    if (written.code !== 0) {
      reader.child.kill();
      // Output nobody reads any more would keep it from ever closing.
      reader.child.stdout!.destroy();
    }
    const read = await reader.exit;
    // A cancel or a lost connection may come just after the COMMIT, and only the server knows. Code 3 is a failed statement.
    const unsure = written.code !== 0 && (this.cancelled || written.code !== 3);
    if (unsure && xid && (await committed(target, xid, written.error))) return;
    this.check(written);
    // psql is content with a script that ends early.
    this.check(read);
  }

  private async job(work: () => Promise<void>): Promise<void> {
    if (this.running) throw new Error(tr('มี backup หรือ restore ที่ยังไม่จบ', 'A backup or restore is still running'));
    this.cancelled = false;
    this.table = '';
    try {
      await (this.running = work());
    } finally {
      this.running = null;
    }
  }

  private stopIfCancelled() {
    if (this.cancelled) throw new Error(tr('ยกเลิกแล้ว', 'Cancelled'));
  }

  private check({ code, error }: IExit) {
    if (code === 0) return;
    this.stopIfCancelled();
    const lost = error.split(LOST)[1]?.split('\n')[0];
    if (lost) throw new Error(lostPartitions(lost));
    const newer = /server version mismatch|unsupported version/.test(error) ? tr('\nอัปเดตก่อนด้วยคำสั่ง: brew upgrade libpq', '\nUpdate it first with: brew upgrade libpq') : '';
    throw new Error((error || tr(`หยุดกลางทาง (code ${code})`, `Stopped before it finished (code ${code})`)) + newer);
  }

  private start(program: string, args: string[], env: NodeJS.ProcessEnv, stdio: StdioOptions) {
    this.stopIfCancelled();
    const child = spawn(program, args, { env, stdio });
    this.children.add(child);
    const errors: string[] = [];
    let rest = '';
    child.stderr!.setEncoding('utf8').on('data', (text: string) => {
      const lines = (rest + text).split('\n');
      rest = lines.pop()!;
      for (const line of lines) {
        const table = /^pg_\w+: (?:dumping contents of|processing data for) table "(.*)"$/.exec(line)?.[1];
        if (table) this.table = table;
        // -v reports every step. The reason comes last, and the server may write it in any language.
        else if (errors.length || !/^pg_\w+: /.test(line) || /error:/.test(line)) errors.push(line);
        // The start names the error and the end explains it.
        if (errors.length > 12) errors.splice(6, 1);
      }
    });
    const exit = new Promise<IExit>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code) => {
        this.children.delete(child);
        const error = errors.join('\n').replace(/^(psql|pg_dump|pg_restore):(<stdin>:\d+:)? (error: )?/gm, '');
        resolve({ code, error });
      });
    });
    return { child, exit };
  }
}
