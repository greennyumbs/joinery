import { autocompletion } from '@codemirror/autocomplete';
import { PostgreSQL, sql as sqlLanguage } from '@codemirror/lang-sql';
import { HighlightStyle, syntaxHighlighting } from '@codemirror/language';
import { Compartment, EditorState, Prec } from '@codemirror/state';
import { keymap } from '@codemirror/view';
import { tags } from '@lezer/highlight';
import { IconDeviceFloppy, IconHistory, IconPlayerPlay, IconPlayerStop } from '@tabler/icons-react';
import { basicSetup, EditorView } from 'codemirror';
import { useEffect, useRef, useState } from 'react';
import { splitSql, statementAt } from '../../shared/sql';
import type { IHistoryItem, IRelation, IRunResult, ISavedQuery, TExportFormat } from '../../shared/types';
import { api, messageOf } from './api';
import { DataGrid } from './DataGrid';
import { ExportButtons } from './TableTab';
import { Modal } from './ui';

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

  const run = async (all: boolean) => {
    const view = editor.current;
    if (!view || running) return;
    const doc = view.state.doc.toString();
    const { from, to, empty, head } = view.state.selection.main;
    const target = all
      ? { text: doc, from: 0 }
      : empty
        ? statementAt(doc, head)
        : { text: doc.slice(from, to), from };
    if (!target || !splitSql(target.text).length) {
      if (doc.trim()) setError('Cursor ไม่ได้อยู่ในคำสั่งไหนชัดเจน วาง cursor ในคำสั่งหรือเลือกข้อความก่อน');
      return;
    }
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
        const lost = r.connectionLost ? 'Connection ของ tab นี้หลุด ครั้งหน้าจะต่อใหม่ (BEGIN, SET, temp table หายไป)' : null;
        setError([message, detail, hint, lost].filter(Boolean).join('\n'));
        // The text may have changed while the query ran.
        if (position !== undefined && view.state.doc.toString() === doc) {
          view.dispatch({ selection: { anchor: Math.min(target.from + position, doc.length) }, scrollIntoView: true });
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

  const latestRun = useRef(run);
  useEffect(() => {
    latestRun.current = run;
  });

  useEffect(() => {
    const go = (all: boolean) => () => {
      void latestRun.current(all);
      return true;
    };
    const view = new EditorView({
      parent: host.current!,
      state: EditorState.create({
        extensions: [
          Prec.highest(
            keymap.of([
              { key: 'Mod-Enter', run: go(false) },
              { key: 'Mod-Shift-Enter', run: go(true) },
            ]),
          ),
          basicSetup,
          autocompletion(),
          languageSlot.of(language(relations)),
          editorTheme,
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
      setNotice(path && `บันทึก ${current!.rows.length.toLocaleString()} row แล้ว: ${path}`);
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
          <button className="primary" title="Cmd+Enter: คำสั่งที่ cursor หรือที่เลือก" onClick={() => void run(false)}>
            <IconPlayerPlay size={14} /> Run
          </button>
        )}
        <button disabled={running} title="Cmd+Shift+Enter" onClick={() => void run(true)}>
          Run all
        </button>
        <label className="muted">
          จำกัด{' '}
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
        {inTransaction && <span className="tag warn">transaction เปิดค้าง</span>}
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
        <div className="results" role="group" aria-label="ผลลัพธ์">
          {result.results.map((r, i) => (
            <button key={i} aria-pressed={i === shown} title={r.sql} onClick={() => setShown(i)}>
              {i + 1}. {r.command}
            </button>
          ))}
        </div>
      )}
      {current && current.fields.length > 0 ? (
        <DataGrid
          key={`${shown}:${current.fields.map((f) => f.name).join('\0')}`}
          label="ผลลัพธ์"
          source={current}
          columns={current.fields.map((f) => ({ name: f.name, type: JSON_TYPES[f.oid] }))}
          rows={current.rows}
        />
      ) : (
        <div className="empty">{running ? 'กำลังรัน…' : !current && 'Cmd+Enter เพื่อรัน'}</div>
      )}
      <footer className="bar">
        {current && (
          <span className="muted" aria-live="polite">
            {current.command} ·{' '}
            {current.truncated
              ? `แสดง ${current.rows.length.toLocaleString()} row แรก ยังมีต่อ`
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
        <Modal title="บันทึก query" onClose={() => setSaving(false)}>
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
              ชื่อ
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
    <Modal wide title="History และ query ที่บันทึก" onClose={props.onClose}>
      <input aria-label="ค้นหา" placeholder="ค้นหา" autoFocus value={search} onChange={(e) => setSearch(e.target.value)} />
      <div className="library">
        {props.saved
          .filter((q) => matches(q.name + q.sql))
          .map((q) => (
            <div key={q.id} className="entry">
              <button onClick={() => props.onPick(q.sql)}>
                <b>{q.name}</b>
                <code>{q.sql}</code>
              </button>
              <button onClick={() => props.onDelete(q.id)}>ลบ</button>
            </div>
          ))}
        {history
          .filter((h) => matches(h.sql))
          .slice(0, 200)
          .map((h, i) => (
            <div key={i} className="entry">
              <button onClick={() => props.onPick(h.sql)}>
                <span className="muted">
                  {new Date(h.at).toLocaleString('th-TH')} · {h.ms} ms {h.ok ? '' : '· error'}
                </span>
                <code>{h.sql}</code>
              </button>
            </div>
          ))}
      </div>
    </Modal>
  );
}
