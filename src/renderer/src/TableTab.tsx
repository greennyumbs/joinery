import {
  IconChevronLeft,
  IconChevronRight,
  IconDownload,
  IconFilter,
  IconPlus,
  IconRefresh,
  IconTrash,
  IconUpload,
} from '@tabler/icons-react';
import { useCallback, useEffect, useMemo, useRef, useState, type FocusEvent } from 'react';
import { record, startHistory, travel } from '../../shared/history';
import { tr } from '../../shared/i18n';
import { insertRow, literal, previewWrites } from '../../shared/sql';
import {
  FILTER_OPS,
  type IChangeSet,
  type IFilter,
  type IPage,
  type IRelation,
  type ISort,
  type IStructure,
  type ITableQuery,
  type TCell,
  type TExportFormat,
  type TFilterOp,
  type TRow,
  type TValues,
} from '../../shared/types';
import { api, messageOf } from './api';
import { DataGrid, type ILink, type TSpan } from './DataGrid';
import { Modal, useMenu, type TMenuItem } from './ui';

const PAGE = 300;

interface IEdits {
  updates: Record<number, TValues>;
  deletes: number[];
  inserts: TValues[];
}
const NO_EDITS: IEdits = { updates: {}, deletes: [], inserts: [] };

interface IProps {
  connectionId: string;
  relation: IRelation;
  initialFilters: IFilter[];
  active: boolean;
  writable: boolean;
  /** A finished import into this table. */
  imported: { rows: number } | null;
  onImport: () => void;
  onUnsaved: (count: number) => void;
  onFilters: (filters: IFilter[]) => void;
  /** Undefined when that table is not in the sidebar. */
  opener: (schema: string, table: string) => ((filters: IFilter[]) => void) | undefined;
}

export function TableTab(props: IProps) {
  const { connectionId, relation, initialFilters, active, writable, imported, onUnsaved, onFilters, opener } = props;
  const { schema, name: table, kind } = relation;
  const [structure, setStructure] = useState<IStructure | null>(null);
  const [page, setPage] = useState<IPage | null>(null);
  const [view, setView] = useState<'data' | 'structure'>('data');
  const [filters, setFilters] = useState(initialFilters);
  const [applied, setApplied] = useState(initialFilters);
  const [sort, setSort] = useState<ISort | null>(null);
  const [offset, setOffset] = useState(0);
  const [count, setCount] = useState<string | null>(null);
  const [history, setHistory] = useState(() => startHistory(NO_EDITS));
  const edits = history.now;
  /** Goes up whenever the focus moves, so that edits before and after it are undone apart. */
  const visit = useRef(0);
  const focused = useRef<EventTarget>(null);
  const setEdits = (change: (prev: IEdits) => IEdits, key: string | null = null) => {
    const at = Date.now();
    setHistory((h) => record(h, change(h.now), key, at));
  };
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState(false);
  const request = useRef(0);
  /** Set at once, unlike `busy`, so a repeated Cmd+S cannot commit twice. */
  const committing = useRef(false);

  const editCount = new Set([...Object.keys(edits.updates).map(Number), ...edits.deletes]).size + edits.inserts.length;
  useEffect(() => onUnsaved(editCount), [editCount]); // eslint-disable-line react-hooks/exhaustive-deps

  const query = useCallback(
    (over: Partial<ITableQuery>, keys: string[]): ITableQuery => ({
      schema,
      table,
      filters: applied,
      sort,
      primaryKey: keys,
      limit: PAGE,
      offset,
      ...over,
    }),
    [schema, table, applied, sort, offset],
  );

  /** Edits point at rows by index, so they never survive a reload. */
  const load = async (over: Partial<ITableQuery> = {}): Promise<boolean> => {
    if (committing.current) return false;
    if (editCount && !(await api.confirm(tr('ทิ้งการแก้?', 'Discard edits?'), tr(`มี ${editCount} รายการที่ยังไม่ commit`, `Not committed yet: ${editCount}`), tr('ทิ้งการแก้', 'Discard Edits')))) {
      return false;
    }
    return reload(over);
  };

  const reload = async (over: Partial<ITableQuery> = {}): Promise<boolean> => {
    const id = ++request.current;
    setBusy(true);
    setError(null);
    try {
      const s = await api.getStructure(connectionId, schema, table);
      const next = query(over, s.primaryKey);
      const result = await api.fetchPage(connectionId, next);
      if (id !== request.current) return false;
      setStructure(s);
      setPage(result);
      setHistory(startHistory(NO_EDITS));
      setSort(next.sort);
      setApplied(next.filters);
      setOffset(next.offset);
      if (over.filters) {
        setCount(null);
        onFilters(over.filters);
      }
      return true;
    } catch (e) {
      if (id === request.current) setError(messageOf(e));
      return false;
    } finally {
      if (id === request.current) setBusy(false);
    }
  };

  useEffect(() => {
    void reload();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!imported) return;
    setCount(null);
    const text = tr(`Import แล้ว ${imported.rows.toLocaleString()} rows`, `Imported ${imported.rows.toLocaleString()} rows`);
    // A reload would drop the pending edits.
    setNotice(editCount ? tr(`${text} กด Refresh เพื่อดู`, `${text}. Press Refresh to see them`) : text);
    if (!editCount) void reload();
  }, [imported]); // eslint-disable-line react-hooks/exhaustive-deps

  const primaryKey = structure?.primaryKey ?? [];
  const editable = writable && kind === 'table' && primaryKey.length > 0 && !busy;
  const whyNot =
    kind !== 'table'
      ? tr('แก้ได้เฉพาะ table', 'Only tables can be edited')
      : structure && !primaryKey.length
        ? tr('ไม่มี primary key จึงแก้ไม่ได้', 'Cannot be edited without a primary key')
        : !writable
          ? 'Read-only'
          : null;

  const columns = useMemo(
    () =>
      (page?.columns ?? []).map((name, c) => {
        const meta = structure?.columns.find((x) => x.name === name);
        return { name, oid: page!.oids[c], type: meta?.type, readOnly: meta?.readOnly, isKey: structure?.primaryKey.includes(name) };
      }),
    [page, structure],
  );
  const loaded = page?.rows.length ?? 0;
  const rows = useMemo<TRow[]>(() => {
    if (!page) return [];
    const patched = page.rows.map((row, r) => {
      const change = edits.updates[r];
      return change ? row.map((v, c) => (Object.hasOwn(change, page.columns[c]) ? change[page.columns[c]] : v)) : row;
    });
    return [...patched, ...edits.inserts.map((row) => page.columns.map((c) => (Object.hasOwn(row, c) ? row[c] : null)))];
  }, [page, edits]);

  const edit = (r: number, c: number, value: TCell | undefined) => {
    const column = page!.columns[c];
    setEdits((prev) => {
      if (r >= loaded) {
        const inserts = prev.inserts.map((row, i) => {
          if (i !== r - loaded) return row;
          const { [column]: _old, ...rest } = row;
          return value === undefined ? rest : { ...rest, [column]: value };
        });
        return { ...prev, inserts };
      }
      const { [column]: _old, ...rest } = prev.updates[r] ?? {};
      const change = value === undefined || page!.rows[r][c] === value ? rest : { ...rest, [column]: value };
      const { [r]: _row, ...others } = prev.updates;
      return { ...prev, updates: Object.keys(change).length ? { ...others, [r]: change } : others };
    }, `${visit.current}:${r}:${c}`);
  };

  const onFocus = (e: FocusEvent) => {
    // Coming back from another app focuses the same field again.
    if (e.target !== focused.current) visit.current++;
    focused.current = e.target;
  };

  /** While typing it goes back a few letters at a time, elsewhere by whole edits. Answers false if anything but the field being typed in changed. */
  const undo = (redo: boolean, typing: boolean): boolean => {
    const to = redo ? 'future' : 'past';
    if (!history[to].length) return true;
    const stays = typing && !!history[to].at(-1)?.key?.startsWith(`${visit.current}:`);
    setHistory((h) => travel(h, to, !stays));
    return stays;
  };

  /** Marks the rows, or unmarks them when every one is marked already. New rows just go away. */
  const toggleDelete = (targets: number[]) =>
    setEdits((prev) => {
      const old = targets.filter((r) => r < loaded);
      const marked = old.every((r) => prev.deletes.includes(r));
      return {
        ...prev,
        inserts: prev.inserts.filter((_, i) => !targets.includes(i + loaded)),
        deletes: marked ? prev.deletes.filter((r) => !old.includes(r)) : [...new Set([...prev.deletes, ...old])],
      };
    });

  /** A new row's untouched column holds no value yet. */
  const isDefault = (r: number, c: number) => r >= loaded && !Object.hasOwn(edits.inserts[r - loaded] ?? {}, page!.columns[c]);

  const links = (r: number, c: number): ILink[] =>
    (structure?.foreignKeys ?? [])
      .filter((key) => key.columns.includes(page!.columns[c]))
      .flatMap((key) => {
        const open = opener(key.schema, key.table);
        const values = key.columns.map((name) => rows[r][page!.columns.indexOf(name)]);
        // A key with a NULL part refers to nothing.
        if (!open || values.some((v) => v == null)) return [];
        const target = key.targets.map((column, i) => ({ column, op: '=' as const, value: values[i]! }));
        return [{ label: tr(`เปิด row ใน ${key.table}`, `Open Row in ${key.table}`), open: () => open(target) }];
      });

  const addFilter = (filter: IFilter) => {
    const next = [...applied, filter];
    void load({ filters: next, offset: 0 }).then((ok) => ok && setFilters(next));
  };
  const cellMenu = (r: number, c: number): TMenuItem[] => {
    const [column, value] = [page!.columns[c], rows[r][c]];
    return [
      {
        label: tr('Filter ด้วยค่านี้', 'Filter by This Value'),
        disabled: isDefault(r, c),
        run: () => addFilter(value === null ? { column, op: 'is null', value: '' } : { column, op: '=', value }),
      },
    ];
  };

  const toInsert = (targets: number[], span: TSpan | null) =>
    targets
      .map((r) => {
        // Postgres refuses a value for generated columns.
        const cells = columns.flatMap((col, c) => (col.readOnly || isDefault(r, c) || (span && (c < span[0] || c > span[1])) ? [] : [[col.name, rows[r][c]]]));
        return `${insertRow(schema, table, Object.fromEntries(cells), literal)};`;
      })
      .join('\n');

  const changes = (): IChangeSet => {
    const pick = (r: number, names: string[]): TValues =>
      Object.fromEntries(names.map((n) => [n, page!.rows[r][page!.columns.indexOf(n)]]));
    return {
      schema,
      table,
      updates: Object.entries(edits.updates)
        .filter(([r]) => !edits.deletes.includes(Number(r)))
        .map(([r, change]) => ({
          key: pick(Number(r), primaryKey),
          original: pick(Number(r), Object.keys(change)),
          changes: change,
        })),
      deletes: edits.deletes.map((r) => ({ key: pick(r, primaryKey), original: pick(r, page!.columns) })),
      inserts: edits.inserts,
    };
  };

  const commit = async () => {
    if (!editCount || busy || committing.current) return;
    committing.current = true;
    setPreview(false);
    setBusy(true);
    setError(null);
    try {
      const n = await api.commitChanges(connectionId, changes());
      setNotice(tr(`Commit แล้ว ${n} รายการ`, `Committed: ${n}`));
      setHistory(startHistory(NO_EDITS));
      setCount(null);
      await reload();
    } catch (e) {
      setError(messageOf(e));
    } finally {
      committing.current = false;
      setBusy(false);
    }
  };

  const exportAs = async (format: TExportFormat) => {
    setNotice(tr('กำลัง export…', 'Exporting…'));
    try {
      const path = await api.exportTable(connectionId, query({}, primaryKey), format);
      setNotice(path && tr(`บันทึกแล้ว: ${path}`, `Saved: ${path}`));
    } catch (e) {
      setNotice(null);
      setError(messageOf(e));
    }
  };

  const countExactly = async () => {
    setCount('…');
    try {
      setCount(Number(await api.countRows(connectionId, query({}, primaryKey))).toLocaleString());
    } catch (e) {
      setCount(null);
      setError(messageOf(e));
    }
  };

  useMenu(active, { refresh: () => void load(), commit: () => void commit() });

  const nextSort = (column: string): ISort | null =>
    sort?.column !== column ? { column, desc: false } : sort.desc ? null : { column, desc: true };
  const estimate = !applied.length && relation.estimate >= 0 ? `~${relation.estimate.toLocaleString()}` : '?';

  return (
    <section className="tab-body" hidden={!active} aria-label={`${schema}.${table}`} onFocus={onFocus}>
      {view === 'data' && (
        <form
          className="filters"
          onSubmit={(e) => {
            e.preventDefault();
            void load({ filters, offset: 0 });
          }}
        >
          {filters.map((f, i) => {
            const set = (patch: Partial<IFilter>) => setFilters(filters.map((x, j) => (j === i ? { ...x, ...patch } : x)));
            return (
              <span className="filter" key={i}>
                <select aria-label="Column" value={f.column} onChange={(e) => set({ column: e.target.value })}>
                  {structure?.columns.map((c) => <option key={c.name}>{c.name}</option>)}
                </select>
                <select aria-label="Operator" value={f.op} onChange={(e) => set({ op: e.target.value as TFilterOp })}>
                  {FILTER_OPS.map((op) => <option key={op}>{op}</option>)}
                </select>
                {!f.op.startsWith('is') && (
                  <input aria-label="Value" autoFocus value={f.value} onChange={(e) => set({ value: e.target.value })} />
                )}
                <button
                  type="button"
                  className="icon"
                  aria-label={tr('ลบ filter', 'Remove filter')}
                  onClick={() => {
                    const rest = filters.filter((_, j) => j !== i);
                    void load({ filters: rest, offset: 0 }).then((ok) => ok && setFilters(rest));
                  }}
                >
                  <IconTrash size={14} />
                </button>
              </span>
            );
          })}
          <button
            type="button"
            disabled={!structure}
            onClick={() => setFilters([...filters, { column: structure!.columns[0]?.name ?? '', op: '=', value: '' }])}
          >
            <IconFilter size={14} /> Filter
          </button>
          {filters.length > 0 && <button className="primary">Apply</button>}
        </form>
      )}
      {error && (
        <pre className="error" role="alert">
          {error}
        </pre>
      )}
      {view === 'data' ? (
        page && (
          <DataGrid
            key={page.columns.join('\0')}
            label={tr(`ข้อมูล ${table}`, `Data of ${table}`)}
            source={page}
            loadedValue={(r, c) => (r < loaded ? page.rows[r][c] : undefined)}
            columns={columns}
            rows={rows}
            firstRow={offset + 1}
            sort={sort}
            onSort={(column) => void load({ sort: nextSort(column), offset: 0 })}
            onEdit={editable ? edit : undefined}
            onToggleDelete={editable ? toggleDelete : undefined}
            onUndo={active && !busy ? undo : undefined}
            links={links}
            cellMenu={cellMenu}
            toInsert={toInsert}
            rowClass={(r) => (r >= loaded ? 'new' : edits.deletes.includes(r) ? 'deleted' : '')}
            isEdited={(r, c) => r < loaded && Object.hasOwn(edits.updates[r] ?? {}, page.columns[c])}
            placeholder={(r, c) => (isDefault(r, c) ? 'DEFAULT' : undefined)}
          />
        )
      ) : (
        <Structure structure={structure} />
      )}
      <footer className="bar">
        <div className="segmented" role="group" aria-label={tr('มุมมอง', 'View')}>
          <button aria-pressed={view === 'data'} onClick={() => setView('data')}>
            Data
          </button>
          <button aria-pressed={view === 'structure'} onClick={() => setView('structure')}>
            Structure
          </button>
        </div>
        {editable ? (
          <button onClick={() => setEdits((e) => ({ ...e, inserts: [...e.inserts, {}] }))}>
            <IconPlus size={14} /> Row
          </button>
        ) : (
          whyNot && <span className="muted">{whyNot}</span>
        )}
        <button className="icon" aria-label="Refresh" title="Refresh (Cmd+R)" onClick={() => void load()}>
          <IconRefresh size={15} className={busy ? 'spin' : ''} />
        </button>
        <button className="icon" aria-label={tr('หน้าก่อน', 'Previous page')} disabled={!offset} onClick={() => void load({ offset: Math.max(0, offset - PAGE) })}>
          <IconChevronLeft size={15} />
        </button>
        <span className="muted">
          {loaded ? `${offset + 1}–${offset + loaded}` : 0} /{' '}
          <button className="link" title={tr('นับจำนวนจริง', 'Count exactly')} onClick={() => void countExactly()}>
            {count ?? estimate}
          </button>
        </span>
        <button className="icon" aria-label={tr('หน้าถัดไป', 'Next page')} disabled={!page?.hasMore} onClick={() => void load({ offset: offset + PAGE })}>
          <IconChevronRight size={15} />
        </button>
        <ExportButtons onExport={(f) => void exportAs(f)} />
        {kind === 'table' && writable && (
          <button onClick={props.onImport}>
            <IconUpload size={14} /> Import CSV
          </button>
        )}
        <span className="muted grow" aria-live="polite">
          {notice}
        </span>
        {editCount > 0 && (
          <span className="edit-actions">
            <span className="pending">{tr('แก้ค้าง', 'Pending edits:')} {editCount}</span>
            <button title={tr('ทิ้งทั้งหมด (Cmd+Z ย้อนทีละขั้น)', 'Discard all (Cmd+Z undoes one step)')} onClick={() => setEdits(() => NO_EDITS)}>
              Discard
            </button>
            <button onClick={() => setPreview(true)}>Preview SQL</button>
            <button className="primary" disabled={busy} title="Cmd+S" onClick={() => void commit()}>
              Commit
            </button>
          </span>
        )}
      </footer>
      {preview && (
        <Modal wide title={tr('SQL ที่จะรัน', 'SQL to run')} onClose={() => setPreview(false)}>
          <pre className="sql-preview">{previewWrites(changes())}</pre>
          <footer>
            <span className="muted grow">{tr('รันใน transaction เดียว', 'Runs in one transaction')}</span>
            <button className="primary" onClick={() => void commit()}>
              Commit
            </button>
          </footer>
        </Modal>
      )}
    </section>
  );
}

export function ExportButtons({ onExport }: { onExport: (format: TExportFormat) => void }) {
  return (
    <span className="exports">
      <IconDownload size={14} aria-hidden />
      <button onClick={() => onExport('csv')} aria-label="Export CSV">
        CSV
      </button>
      <button onClick={() => onExport('json')} aria-label="Export JSON">
        JSON
      </button>
    </span>
  );
}

function Structure({ structure }: { structure: IStructure | null }) {
  if (!structure) return <div className="empty">{tr('กำลังโหลด…', 'Loading…')}</div>;
  const list = (title: string, items: { name: string; definition: string }[]) =>
    items.length > 0 && (
      <>
        <h3>{title}</h3>
        <table>
          <tbody>
            {items.map((x) => (
              <tr key={x.name}>
                <th scope="row">{x.name}</th>
                <td>{x.definition}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </>
    );
  return (
    <div className="structure">
      <h3>Columns</h3>
      <table>
        <thead>
          <tr>
            <th>Name</th>
            <th>Type</th>
            <th>Nullable</th>
            <th>Default</th>
            <th>Comment</th>
          </tr>
        </thead>
        <tbody>
          {structure.columns.map((c) => (
            <tr key={c.name}>
              <th scope="row">
                {c.name}
                {structure.primaryKey.includes(c.name) && <span className="tag">PK</span>}
              </th>
              <td>{c.type}</td>
              <td>{c.notNull ? 'NOT NULL' : 'yes'}</td>
              <td>{c.default}</td>
              <td>{c.comment}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {list('Indexes', structure.indexes)}
      {list('Constraints', structure.constraints)}
    </div>
  );
}
