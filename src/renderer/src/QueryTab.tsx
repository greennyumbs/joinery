import { autocompletion } from '@codemirror/autocomplete';
import { PostgreSQL, sql as sqlLanguage } from '@codemirror/lang-sql';
import { HighlightStyle, syntaxHighlighting } from '@codemirror/language';
import { Compartment, EditorState, Prec } from '@codemirror/state';
import { keymap } from '@codemirror/view';
import { tags } from '@lezer/highlight';
import { IconAlignLeft, IconDeviceFloppy, IconHistory, IconPlayerPlay, IconPlayerStop, IconRoute } from '@tabler/icons-react';
import { basicSetup, EditorView } from 'codemirror';
import { useEffect, useRef, useState } from 'react';
import { tr } from '../../shared/i18n';
import { formatSql } from '../../shared/format';
import { splitSql, statementAt } from '../../shared/sql';
import type { IHistoryItem, IRelation, IRunResult, ISavedQuery, TExportFormat } from '../../shared/types';
import { api, messageOf } from './api';
import { DataGrid } from './DataGrid';
import { ExportButtons } from './TableTab';
import { Modal, popup } from './ui';

const JSON_TYPES: Record<number, string> = { 114: 'json', 3802: 'jsonb' };
const LIMITS = [500, 1000, 5000, 20_000];

const editorTheme = [
  EditorView.theme({
    '&': { height: '100%', fontSize: '13px' },
    '.cm-scroller': { fontFamily: 'var(--mono)' },
  }),
  syntaxHighlighting(
    HighlightStyle.define([
      { tag: tags.keyword, color: 'var(--ac-tx)', fontWeight: '500' },
      { tag: [tags.string, tags.special(tags.string)], color: 'var(--str)' },
      { tag: [tags.number, tags.bool, tags.null], color: 'var(--num)' },
      { tag: tags.comment, color: 'var(--mut)', fontStyle: 'italic' },
      { tag: tags.typeName, color: 'var(--num)' },
    ]),
  ),
];

function language(relations: IRelation[]) {
  const schema: Record<string, Record<string, string[]>> = {};
  for (const r of relations) {
    // Not `??=`: a schema named "constructor" would find Object.prototype's.
    if (!Object.hasOwn(schema, r.schema)) schema[r.schema] = {};
    schema[r.schema][r.name] = r.columns;
  }
  return sqlLanguage({ dialect: PostgreSQL, schema, defaultSchema: 'public', upperCaseKeywords: true });
}

interface IProps {
  tabId: string;
  initialSql: string;
  onSql: (sql: string) => void;
  connectionId: string;
  active: boolean;
  writable: boolean;
  relations: IRelation[];
  savedQueries: ISavedQuery[];
  onUnsaved: (count: number) => void;
  onSaveQuery: (query: ISavedQuery) => void;
  onDeleteQuery: (id: string) => void;
}

export function QueryTab(props: IProps) {
  const { tabId, connectionId, active, relations } = props;
  const host = useRef<HTMLDivElement>(null);
  const editor = useRef<EditorView>(null);
  const [languageSlot] = useState(() => new Compartment());
  const [limit, setLimit] = useState(1000);
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<IRunResult | null>(null);
  const [shown, setShown] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [library, setLibrary] = useState(false);
  const [saving, setSaving] = useState(false);
  const [inTransaction, setInTransaction] = useState(false);

  const atRisk = running || inTransaction;
  useEffect(() => props.onUnsaved(atRisk ? 1 : 0), [atRisk]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    // Locking the connection rolls back what was open.
    if (!props.writable) setInTransaction(false);
  }, [props.writable]);

  /** The selection, or else the statement at the cursor. */
  const pick = () => {
    const { doc, selection } = editor.current!.state;
    const { from, to, empty, head } = selection.main;
    const text = doc.toString();
    const target = empty ? statementAt(text, head) : { text: text.slice(from, to), from };
    if (target && splitSql(target.text).length) return target;
    if (text.trim()) setError(tr('Cursor ไม่ได้อยู่ในคำสั่งไหนชัดเจน วาง cursor ในคำสั่งหรือเลือกข้อความก่อน', 'The cursor is not clearly inside a statement. Put it in one, or select the text first'));
  };

  const run = async (all: boolean) => {
    const view = editor.current;
    if (!view || running) return;
    const doc = view.state.doc.toString();
    const target = all ? { text: doc, from: 0 } : pick();
    if (target && splitSql(target.text).length) await execute(target);
  };

  const explain = async (analyze: boolean) => {
    const target = !running && pick();
    if (!target) return;
    const statements = splitSql(target.text);
    if (statements.length > 1) return setError(tr('Explain ได้ทีละคำสั่ง', 'Explain takes one statement at a time'));
    const [{ text, from, head }] = statements;
    const body = text.slice(head - from);
    if (/^explain\b/i.test(body)) return setError(tr('คำสั่งนี้เป็น EXPLAIN อยู่แล้ว กด Run ได้เลย', 'This statement is already an EXPLAIN. Press Run'));
    // Always asked: the text cannot show whether a function or view writes.
    if (analyze && props.writable) {
      const ok = await api.confirm(tr('ANALYZE จะรันคำสั่งนี้จริง', 'ANALYZE really runs this statement'), tr('ถ้าคำสั่งหรือ function ที่เรียกแก้ข้อมูล ข้อมูลใน database จะเปลี่ยน', 'If the statement or a function it calls changes data, the database will change'), tr('รันจริง', 'Run'));
      if (!ok) return;
    }
    // Spelled out, so a statement that itself starts with ANALYZE is a syntax error and does not run.
    const prefix = analyze ? 'EXPLAIN (ANALYZE, BUFFERS) ' : 'EXPLAIN (ANALYZE FALSE) ';
    // An error position counts from the start of what was sent.
    await execute({ text: prefix + body, from: target.from + head - prefix.length });
  };

  const format = () => {
    const view = editor.current!;
    const { from, to, empty } = view.state.selection.main;
    const range = empty ? { from: 0, to: view.state.doc.length } : { from, to };
    const text = view.state.sliceDoc(range.from, range.to);
    if (!text.trim()) return;
    try {
      const insert = formatSql(text);
      setError(null);
      if (insert !== text) view.dispatch({ changes: { ...range, insert }, selection: { anchor: range.from + insert.length } });
      view.focus();
    } catch (e) {
      setError(tr(`จัดรูปแบบ SQL นี้ไม่ได้ ข้อความเดิมไม่ถูกแก้\n${messageOf(e)}`, `Cannot format this SQL. The text was not changed\n${messageOf(e)}`));
    }
  };

  const execute = async (target: { text: string; from: number }) => {
    const view = editor.current!;
    const doc = view.state.doc.toString();
    setRunning(true);
    setError(null);
    setNotice(null);
    try {
      const r = await api.runSql(connectionId, tabId, target.text, limit);
      setResult(r);
      setInTransaction(r.inTransaction);
      // The last result with rows, or simply the last command.
      const withRows = r.results.findLastIndex((x) => x.fields.length > 0);
      setShown(withRows < 0 ? Math.max(0, r.results.length - 1) : withRows);
      if (r.error) {
        const { message, detail, hint, position } = r.error;
        const lost = r.connectionLost ? tr('Connection ของ tab นี้หลุด ครั้งหน้าจะต่อใหม่ (BEGIN, SET, temp table หายไป)', 'The connection of this tab was lost. The next run reconnects (BEGIN, SET and temp tables are gone)') : null;
        setError([message, detail, hint, lost].filter(Boolean).join('\n'));
        // The text may have changed while the query ran.
        if (position !== undefined && view.state.doc.toString() === doc) {
          view.dispatch({ selection: { anchor: Math.max(0, Math.min(target.from + position, doc.length)) }, scrollIntoView: true });
        }
      }
    } catch (e) {
      // Nothing ran, and the connection that held a transaction is gone.
      setInTransaction(false);
      setError(messageOf(e));
    } finally {
      setRunning(false);
    }
  };

  const latest = useRef({ run, format, onSql: props.onSql });
  useEffect(() => {
    latest.current = { run, format, onSql: props.onSql };
  });

  useEffect(() => {
    const go = (all: boolean) => () => {
      void latest.current.run(all);
      return true;
    };
    const view = new EditorView({
      parent: host.current!,
      state: EditorState.create({
        doc: props.initialSql,
        extensions: [
          Prec.highest(
            keymap.of([
              { key: 'Mod-Enter', run: go(false) },
              { key: 'Mod-Shift-Enter', run: go(true) },
              { key: 'Mod-Shift-f', run: () => (latest.current.format(), true) },
            ]),
          ),
          basicSetup,
          autocompletion(),
          languageSlot.of(language(relations)),
          editorTheme,
          EditorView.updateListener.of((u) => u.docChanged && latest.current.onSql(u.state.doc.toString())),
          EditorView.contentAttributes.of({ 'aria-label': 'SQL editor' }),
        ],
      }),
    });
    editor.current = view;
    return () => {
      view.destroy();
      void api.closeEditor(connectionId, tabId).catch(() => {});
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    editor.current?.dispatch({ effects: languageSlot.reconfigure(language(relations)) });
  }, [relations, languageSlot]);

  useEffect(() => {
    if (active) editor.current?.focus();
  }, [active]);

  const insert = (text: string) => {
    const view = editor.current!;
    const end = view.state.doc.length;
    const gap = end && !view.state.doc.toString().endsWith('\n') ? '\n' : '';
    view.dispatch({ changes: { from: end, insert: `${gap}${text}` }, selection: { anchor: end + gap.length + text.length } });
    setLibrary(false);
    view.focus();
  };

  const current = result?.results[shown];
  const exportAs = async (format: TExportFormat) => {
    try {
      const path = await api.exportRows('query', current!.fields, current!.rows, format);
      setNotice(path && tr(`บันทึก ${current!.rows.length.toLocaleString()} row แล้ว: ${path}`, `Rows saved: ${current!.rows.length.toLocaleString()}, to ${path}`));
    } catch (e) {
      setError(messageOf(e));
    }
  };

  return (
    <section className="tab-body" hidden={!active} aria-label="SQL">
      <div className="bar top">
        {running ? (
          <button className="primary" onClick={() => void api.cancelSql(connectionId, tabId).catch((e) => setError(messageOf(e)))}>
            <IconPlayerStop size={14} /> Cancel
          </button>
        ) : (
          <button className="primary" title={tr('Cmd+Enter: คำสั่งที่ cursor หรือที่เลือก', 'Cmd+Enter: the statement at the cursor, or the selection')} onClick={() => void run(false)}>
            <IconPlayerPlay size={14} /> Run
          </button>
        )}
        <button disabled={running} title="Cmd+Shift+Enter" onClick={() => void run(true)}>
          Run all
        </button>
        <button
          disabled={running}
          onClick={() =>
            void popup([
              { label: tr('ดูแผน (ไม่รันคำสั่ง)', 'Show Plan (Does Not Run It)'), run: () => void explain(false) },
              { label: tr('รันจริงและจับเวลา (ANALYZE)', 'Run and Time It (ANALYZE)'), run: () => void explain(true) },
            ])
          }
        >
          <IconRoute size={14} /> Explain
        </button>
        <button title={tr('Cmd+Shift+F: ทั้งหมดหรือที่เลือก', 'Cmd+Shift+F: everything, or the selection')} onClick={format}>
          <IconAlignLeft size={14} /> Format
        </button>
        <label className="muted">
          {tr('จำกัด', 'Limit')}{' '}
          <select value={limit} onChange={(e) => setLimit(Number(e.target.value))}>
            {LIMITS.map((n) => (
              <option key={n} value={n}>
                {n.toLocaleString()} row
              </option>
            ))}
          </select>
        </label>
        <span className="grow" />
        {!props.writable && <span className="tag warn">read-only</span>}
        {inTransaction && <span className="tag warn">{tr('transaction เปิดค้าง', 'open transaction')}</span>}
        <button onClick={() => setLibrary(true)}>
          <IconHistory size={14} /> History
        </button>
        <button onClick={() => setSaving(true)}>
          <IconDeviceFloppy size={14} /> Save
        </button>
      </div>
      <div className="editor" ref={host} />
      {error && (
        <pre className="error" role="alert">
          {error}
        </pre>
      )}
      {result && result.notices.length > 0 && <pre className="notices">{result.notices.join('\n')}</pre>}
      {result && result.results.length > 1 && (
        <div className="results" role="group" aria-label={tr('ผลลัพธ์', 'Results')}>
          {result.results.map((r, i) => (
            <button key={i} aria-pressed={i === shown} title={r.sql} onClick={() => setShown(i)}>
              {i + 1}. {r.command}
            </button>
          ))}
        </div>
      )}
      {current?.fields[0]?.name === 'QUERY PLAN' ? (
        // The indentation is the tree, which grid cells would collapse.
        <pre className="plan" tabIndex={0} aria-label="Query plan">
          {current.rows.map(([line]) => line).join('\n')}
        </pre>
      ) : current && current.fields.length > 0 ? (
        <DataGrid
          key={`${shown}:${current.fields.map((f) => f.name).join('\0')}`}
          label={tr('ผลลัพธ์', 'Results')}
          source={current}
          columns={current.fields.map((f) => ({ name: f.name, oid: f.oid, type: JSON_TYPES[f.oid] }))}
          rows={current.rows}
        />
      ) : (
        <div className="empty">{running ? tr('กำลังรัน…', 'Running…') : !current && tr('Cmd+Enter เพื่อรัน', 'Cmd+Enter to run')}</div>
      )}
      <footer className="bar">
        {current && (
          <span className="muted" aria-live="polite">
            {current.command} ·{' '}
            {current.truncated
              ? tr(`แสดง ${current.rows.length.toLocaleString()} row แรก ยังมีต่อ`, `Showing the first ${current.rows.length.toLocaleString()} rows. There are more`)
              : `${(current.rowCount ?? 0).toLocaleString()} row`}{' '}
            · {current.ms} ms · <code title={current.sql}>{current.sql.replace(/\s+/g, ' ').slice(0, 80)}</code>
          </span>
        )}
        {current && current.fields.length > 0 && <ExportButtons onExport={(f) => void exportAs(f)} />}
        <span className="muted grow">{notice}</span>
      </footer>
      {library && (
        <Library
          connectionId={connectionId}
          saved={props.savedQueries}
          onPick={insert}
          onDelete={props.onDeleteQuery}
          onClose={() => setLibrary(false)}
        />
      )}
      {saving && (
        <Modal title={tr('บันทึก query', 'Save query')} onClose={() => setSaving(false)}>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              const name = String(new FormData(e.currentTarget).get('name')).trim();
              const sql = editor.current!.state.doc.toString();
              if (name && sql.trim()) props.onSaveQuery({ id: crypto.randomUUID(), name, sql });
              setSaving(false);
            }}
          >
            <label>
              {tr('ชื่อ', 'Name')}
              <input name="name" required autoFocus />
            </label>
            <footer>
              <button className="primary">Save</button>
            </footer>
          </form>
        </Modal>
      )}
    </section>
  );
}

function Library(props: {
  connectionId: string;
  saved: ISavedQuery[];
  onPick: (sql: string) => void;
  onDelete: (id: string) => void;
  onClose: () => void;
}) {
  const [history, setHistory] = useState<IHistoryItem[]>([]);
  const [search, setSearch] = useState('');
  useEffect(() => {
    void api.getHistory(props.connectionId).then(setHistory, () => {});
  }, [props.connectionId]);
  const matches = (text: string) => text.toLowerCase().includes(search.toLowerCase());
  return (
    <Modal wide title={tr('History และ query ที่บันทึก', 'History and saved queries')} onClose={props.onClose}>
      <input aria-label={tr('ค้นหา', 'Search')} placeholder={tr('ค้นหา', 'Search')} autoFocus value={search} onChange={(e) => setSearch(e.target.value)} />
      <div className="library">
        {props.saved
          .filter((q) => matches(q.name + q.sql))
          .map((q) => (
            <div key={q.id} className="entry">
              <button onClick={() => props.onPick(q.sql)}>
                <b>{q.name}</b>
                <code>{q.sql}</code>
              </button>
              <button onClick={() => props.onDelete(q.id)}>{tr('ลบ', 'Delete')}</button>
            </div>
          ))}
        {history
          .filter((h) => matches(h.sql))
          .slice(0, 200)
          .map((h, i) => (
            <div key={i} className="entry">
              <button onClick={() => props.onPick(h.sql)}>
                <span className="muted">
                  {new Date(h.at).toLocaleString(tr('th-TH', 'en-GB'))} · {h.ms} ms {h.ok ? '' : '· error'}
                </span>
                <code>{h.sql}</code>
              </button>
            </div>
          ))}
      </div>
    </Modal>
  );
}
