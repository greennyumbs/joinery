import { IconArrowDown, IconArrowUp, IconArrowUpRight, IconCheck, IconCopy, IconKey, IconX } from '@tabler/icons-react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent, type PointerEvent, type RefObject } from 'react';
import { formatJson } from '../../shared/json';
import { exporter, readBool, toTsv } from '../../shared/export';
import type { ISort, TCell, TExportFormat, TRow } from '../../shared/types';
import { api } from './api';
import { popup, type TMenuItem } from './ui';

const ROW_HEIGHT = 26;
const GUTTER = 52;
const NONE: ReadonlySet<number> = new Set();

export interface IGridColumn {
  name: string;
  oid: number;
  type?: string;
  isKey?: boolean;
  readOnly?: boolean;
}

export interface ILink {
  label: string;
  open: () => void;
}

interface IProps {
  label: string;
  columns: IGridColumn[];
  rows: TRow[];
  firstRow?: number;
  sort?: ISort | null;
  onSort?: (column: string) => void;
  /** Enables editing. Called on every keystroke, so no draft lives only in the grid; undefined restores the original. */
  onEdit?: (row: number, column: number, value: TCell | undefined) => void;
  /** The value before any edit; undefined for a new row. */
  loadedValue?: (row: number, column: number) => TCell | undefined;
  /** Identity of the loaded data. Row numbers mean other rows after it changes. */
  source: unknown;
  onToggleDelete?: (rows: number[]) => void;
  /** The rows a cell refers to through its foreign keys. */
  links?: (row: number, column: number) => ILink[];
  /** Enables "copy as INSERT". */
  toInsert?: (rows: number[]) => string;
  cellMenu?: (row: number, column: number) => TMenuItem[];
  rowClass?: (row: number) => string;
  isEdited?: (row: number, column: number) => boolean;
  /** Text for a cell that has no value yet, such as DEFAULT in a new row. */
  placeholder?: (row: number, column: number) => string | undefined;
}

export function DataGrid(props: IProps) {
  const { columns, rows, onEdit } = props;
  const scroller = useRef<HTMLDivElement>(null);
  const [resized, setResized] = useState<Record<string, number>>({});
  const [selected, setSelected] = useState<{ r: number; c: number } | null>(null);
  /** Whole rows picked by Shift, Cmd or the row number; empty while only a cell is selected. */
  const [picked, setPicked] = useState(NONE);
  const anchor = useRef(0);
  const [editing, setEditing] = useState(false);
  const [source, setSource] = useState(props.source);
  if (source !== props.source) {
    setSource(props.source);
    setEditing(false);
    // The same position may now hold another row, and the inspector would keep typing into it.
    setSelected(null);
    setPicked(NONE);
    anchor.current = 0;
  }
  const latestSource = useRef(props.source);
  latestSource.current = props.source;
  const inspector = useRef<HTMLTextAreaElement>(null);

  const widths = useMemo(
    () =>
      columns.map((col, c) => {
        const longest = rows.slice(0, 50).reduce((n, row) => Math.max(n, row[c]?.length ?? 4), col.name.length + 3);
        return Object.hasOwn(resized, col.name)
          ? resized[col.name]
          : Math.min(320, Math.max(64, longest * 7.4 + 20));
      }),
    [columns, rows, resized],
  );
  const total = widths.reduce((a, b) => a + b, GUTTER);
  const virtual = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scroller.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: 12,
  });

  const cell = selected && selected.r < rows.length && selected.c < columns.length ? selected : null;
  const canEdit = (c: number) => !!onEdit && !columns[c].readOnly;

  /** A one-line input would drop line breaks, so those values open in the inspector. */
  const startEdit = (r: number, c: number) => {
    if (!canEdit(c)) return;
    if (/[\r\n]/.test(rows[r][c] ?? '')) inspector.current?.focus();
    else setEditing(true);
  };

  const range = (a: number, b: number) =>
    new Set(Array.from({ length: Math.abs(a - b) + 1 }, (_, i) => Math.min(a, b) + i));

  const point = (r: number, c: number, rowsPicked = NONE) => {
    anchor.current = r;
    setPicked(rowsPicked);
    setSelected({ r, c });
  };

  const press = (e: MouseEvent, r: number, c: number, wholeRow = false) => {
    // Ctrl+click is a right click on a Mac.
    if (e.button !== 0 || e.ctrlKey) return;
    if (e.shiftKey || e.metaKey || wholeRow) setEditing(false);
    if (e.shiftKey && cell) {
      setPicked(range(anchor.current, r));
      setSelected({ r, c });
    } else if (e.metaKey) {
      const next = new Set(picked.size || !cell ? picked : [cell.r]);
      if (next.has(r) && next.size > 1) next.delete(r);
      else next.add(r);
      point(r, c, next);
    } else point(r, c, wholeRow ? new Set([r]) : NONE);
  };

  const pickedRows = (set = picked) => [...set].filter((r) => r < rows.length).sort((a, b) => a - b);

  const copyAs = (list: number[], format: TExportFormat | 'tsv') => {
    const chosen = list.map((r) => rows[r]);
    if (format === 'tsv') return void api.copyText(toTsv(chosen));
    const { head, chunk, tail } = exporter(columns, format);
    void api.copyText(head + chunk(chosen) + tail);
  };

  const openMenu = (e: MouseEvent, r: number, c: number) => {
    e.preventDefault();
    setEditing(false);
    // A right click inside the picked rows acts on all of them.
    const many = picked.has(r);
    if (many) setSelected({ r, c });
    else point(r, c);
    const list = many ? pickedRows() : [r];
    const what = `${list.length.toLocaleString()} row`;
    const value = rows[r][c];
    const { cellMenu, links, onToggleDelete, source: from, toInsert } = props;
    /** A reload while the menu was open means the row numbers are of other rows now. */
    const guarded = (change: () => void) => () => latestSource.current === from && change();
    void popup([
      ...(many ? [] : [{ label: 'Copy ค่า', run: () => void api.copyText(value ?? '') }]),
      { label: `Copy ${what}`, run: () => copyAs(list, 'tsv') },
      { label: `Copy ${what} เป็น CSV`, run: () => copyAs(list, 'csv') },
      { label: `Copy ${what} เป็น JSON`, run: () => copyAs(list, 'json') },
      ...(toInsert ? [{ label: `Copy ${what} เป็น INSERT`, run: () => void api.copyText(toInsert(list)) }] : []),
      ...(many ? [] : [...(links?.(r, c) ?? []).map((l) => ({ label: l.label, run: l.open })), ...(cellMenu?.(r, c) ?? [])]).flatMap(
        (item, i) => (i ? [item] : [null, item]),
      ),
      ...(canEdit(c) || onToggleDelete ? [null] : []),
      ...(canEdit(c) && !many ? [{ label: 'Set NULL', disabled: value === null, run: guarded(() => onEdit!(r, c, null)) }] : []),
      ...(onToggleDelete ? [{ label: `ลบ / เลิกลบ ${what}`, run: guarded(() => toggleDelete(list)) }] : []),
    ]);
  };

  const toggleDelete = (list: number[]) => {
    props.onToggleDelete!(list);
    // New rows disappear at once, so the picked numbers may now mean other rows.
    setPicked(NONE);
  };

  const select = (r: number, c: number, extend = false) => {
    const next = { r: clamp(r, rows.length), c: clamp(c, columns.length) };
    if (extend) {
      setPicked(range(anchor.current, next.r));
      setSelected(next);
    } else point(next.r, next.c);
    virtual.scrollToIndex(next.r);
    const el = scroller.current;
    if (!el) return;
    const left = widths.slice(0, next.c).reduce((a, b) => a + b, 0);
    if (left < el.scrollLeft) el.scrollLeft = left;
    else if (left + widths[next.c] + GUTTER > el.scrollLeft + el.clientWidth) {
      el.scrollLeft = left + widths[next.c] + GUTTER - el.clientWidth;
    }
  };

  // A new page or order starts from the top.
  useEffect(() => {
    scroller.current?.scrollTo({ top: 0 });
  }, [props.firstRow, props.sort]);

  // Bring a freshly added row into view.
  const lastCount = useRef(rows.length);
  useEffect(() => {
    if (rows.length > lastCount.current && props.rowClass?.(rows.length - 1) === 'new') select(rows.length - 1, 0);
    lastCount.current = rows.length;
  }, [rows.length]); // eslint-disable-line react-hooks/exhaustive-deps

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.target !== e.currentTarget) return;
    if (e.metaKey && e.key === 'a' && rows.length) {
      e.preventDefault();
      if (!cell) setSelected({ r: 0, c: 0 });
      anchor.current = 0;
      setPicked(range(0, rows.length - 1));
      return;
    }
    if (editing || !rows.length || e.metaKey || e.ctrlKey || e.altKey) return;
    const { r, c } = cell ?? { r: 0, c: 0 };
    const moves: Record<string, [number, number]> = {
      ArrowUp: [r - 1, c],
      ArrowDown: [r + 1, c],
      ArrowLeft: [r, c - 1],
      ArrowRight: [r, c + 1],
      PageUp: [r - 20, c],
      PageDown: [r + 20, c],
      Home: [r, 0],
      End: [r, columns.length - 1],
    };
    if (moves[e.key]) select(...moves[e.key], e.shiftKey && moves[e.key][0] !== r);
    else if (e.key === 'Escape' && picked.size) setPicked(NONE);
    else if (cell && (e.key === 'Enter' || e.key === 'F2')) startEdit(r, c);
    else if (cell && (e.key === 'Delete' || e.key === 'Backspace') && props.onToggleDelete) toggleDelete(picked.size ? pickedRows() : [r]);
    else return;
    e.preventDefault();
  };

  const startResize = (e: PointerEvent, name: string, width: number) => {
    e.preventDefault();
    const from = e.clientX;
    const target = e.currentTarget as HTMLElement;
    target.setPointerCapture(e.pointerId);
    target.onpointermove = (m) => setResized((w) => ({ ...w, [name]: Math.max(40, width + m.clientX - from) }));
    target.onpointerup = () => (target.onpointermove = null);
  };

  const finish = (move: number) => {
    setEditing(false);
    if (!cell) return;
    if (move) select(cell.r, cell.c + move);
    scroller.current?.focus();
  };

  return (
    <div className="grid-pane">
      <div
        ref={scroller}
        className="grid"
        role="grid"
        aria-label={props.label}
        aria-rowcount={rows.length}
        aria-colcount={columns.length}
        aria-multiselectable
        tabIndex={0}
        onKeyDown={onKeyDown}
        onCopy={(e) => {
          if (!cell || editing) return;
          e.preventDefault();
          e.clipboardData.setData('text/plain', picked.size ? toTsv(pickedRows().map((r) => rows[r])) : (rows[cell.r][cell.c] ?? ''));
        }}
      >
        <div className="grid-head" role="row" style={{ width: total }}>
          <span className="gutter" style={{ width: GUTTER }} />
          {columns.map((col, c) => {
            const sorted = props.sort?.column === col.name ? props.sort : null;
            return (
              <div
                key={c}
                role="columnheader"
                aria-sort={sorted ? (sorted.desc ? 'descending' : 'ascending') : undefined}
                className="th"
                style={{ width: widths[c] }}
                title={col.type ? `${col.name} · ${col.type}` : col.name}
              >
                <button disabled={!props.onSort} onClick={() => props.onSort?.(col.name)}>
                  {col.isKey && <IconKey size={12} />}
                  <span>{col.name}</span>
                  {sorted && (sorted.desc ? <IconArrowDown size={12} /> : <IconArrowUp size={12} />)}
                </button>
                <i className="resize" onPointerDown={(e) => startResize(e, col.name, widths[c])} />
              </div>
            );
          })}
        </div>
        <div style={{ height: virtual.getTotalSize(), width: total, position: 'relative' }}>
          {virtual.getVirtualItems().map(({ index: r, start }) => (
            <div
              key={r}
              role="row"
              aria-rowindex={r + 1}
              aria-selected={picked.has(r)}
              className={`tr ${r % 2 ? 'odd' : ''} ${props.rowClass?.(r) ?? ''} ${picked.has(r) ? 'picked' : cell?.r === r ? 'current' : ''}`}
              style={{ transform: `translateY(${start}px)`, height: ROW_HEIGHT }}
            >
              <span
                className="gutter"
                style={{ width: GUTTER }}
                onMouseDown={(e) => press(e, r, cell?.c ?? 0, true)}
                onContextMenu={(e) => openMenu(e, r, cell?.c ?? 0)}
              >
                {(props.firstRow ?? 1) + r}
              </span>
              {rows[r].map((value, c) => {
                const active = cell?.r === r && cell.c === c;
                if (active && editing && canEdit(c)) {
                  return (
                    <CellInput
                      key={c}
                      width={widths[c]}
                      value={value}
                      original={props.placeholder?.(r, c) ? undefined : value}
                      loaded={props.loadedValue?.(r, c)}
                      onEdit={(v) => onEdit!(r, c, v)}
                      onDone={finish}
                      onMultiline={() => {
                        setEditing(false);
                        inspector.current?.focus();
                      }}
                    />
                  );
                }
                const hint = props.placeholder?.(r, c);
                const link = props.links?.(r, c)[0];
                return (
                  <div
                    key={c}
                    role="gridcell"
                    aria-selected={active}
                    className={`td ${active ? 'active' : ''} ${props.isEdited?.(r, c) ? 'edited' : ''} ${value === null ? 'null' : ''} ${link ? 'linked' : ''}`}
                    style={{ width: widths[c] }}
                    onMouseDown={(e) => press(e, r, c)}
                    onContextMenu={(e) => openMenu(e, r, c)}
                    onDoubleClick={() => startEdit(r, c)}
                  >
                    {hint ?? (value === null ? 'NULL' : <Shown value={value} oid={columns[c].oid} />)}
                    {link && (
                      <button className="follow" tabIndex={-1} aria-label={link.label} title={link.label} onClick={link.open}>
                        <IconArrowUpRight size={13} />
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          ))}
        </div>
      </div>
      {cell && (
        <Inspector
          key={`${cell.r}:${cell.c}`}
          textarea={inspector}
          column={columns[cell.c]}
          value={rows[cell.r][cell.c]}
          onEdit={canEdit(cell.c) ? (value) => onEdit!(cell.r, cell.c, value) : undefined}
        />
      )}
    </div>
  );
}

function Shown({ value, oid }: { value: string; oid: number }) {
  const bool = readBool(value, oid);
  if (bool === undefined) return value.slice(0, 300).replace(/\s+/g, ' ');
  return bool ? <IconCheck className="yes" size={15} role="img" aria-label="true" /> : <IconX className="no" size={15} role="img" aria-label="false" />;
}

const clamp = (n: number, length: number) => Math.max(0, Math.min(length - 1, n));

function CellInput(props: {
  width: number;
  value: TCell;
  /** Restored by Escape; undefined when the cell had no value yet. */
  original: TCell | undefined;
  loaded: TCell | undefined;
  onEdit: (value: TCell | undefined) => void;
  onDone: (move: number) => void;
  onMultiline: () => void;
}) {
  const [original] = useState(props.original);
  return (
    <input
      autoFocus
      className="td cell-input"
      style={{ width: props.width }}
      aria-label="แก้ค่า"
      value={props.value ?? ''}
      // Erasing what was typed gives back NULL or DEFAULT; an empty string is set in the inspector.
      onChange={(e) => props.onEdit(e.target.value === '' && props.loaded == null ? props.loaded : e.target.value)}
      onPaste={(e) => {
        const text = e.clipboardData.getData('text/plain');
        if (!/[\r\n]/.test(text)) return;
        e.preventDefault();
        const { value, selectionStart, selectionEnd } = e.currentTarget;
        props.onEdit(value.slice(0, selectionStart ?? 0) + text + value.slice(selectionEnd ?? 0));
        props.onMultiline();
      }}
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing) return;
        if (e.key === 'Escape') {
          props.onEdit(original);
          props.onDone(0);
        } else if (e.key === 'Enter') props.onDone(0);
        else if (e.key === 'Tab') props.onDone(e.shiftKey ? -1 : 1);
        else return;
        e.preventDefault();
        e.stopPropagation();
      }}
    />
  );
}

/** Full value of the selected cell, for long text and JSON. */
function Inspector(props: {
  column: IGridColumn;
  value: TCell;
  textarea: RefObject<HTMLTextAreaElement | null>;
  onEdit?: (value: TCell) => void;
}) {
  const { column, value } = props;
  const [draft, setDraft] = useState<string | null>(null);
  // A textarea only speaks \n. Pure CRLF text is converted back; a mix could not be, so it stays read-only.
  const crlf = !!value?.includes('\r\n') && !/(^|[^\r])\n|\r(?!\n)/.test(value);
  const mixed = !crlf && !!value?.includes('\r');
  const onEdit = mixed ? undefined : props.onEdit;
  const toValue = (text: string) => (crlf ? text.replaceAll('\n', '\r\n') : text);
  const text = (value ?? '').replace(/\r\n?/g, '\n');
  // A draft that no longer matches was discarded elsewhere.
  const live = draft !== null && toValue(draft) === value;
  const shown = live ? draft : /^jsonb?$/.test(column.type ?? '') ? formatJson(text) : text;
  return (
    <aside className="inspector" aria-label="ค่าของ cell">
      <header>
        <b title={column.name}>{column.name}</b>
        <span className="muted">{column.type}</span>
      </header>
      <textarea
        ref={props.textarea}
        aria-label={`ค่า ${column.name}`}
        spellCheck={false}
        readOnly={!onEdit}
        value={shown}
        placeholder={value === null ? 'NULL' : 'ข้อความว่าง'}
        onChange={(e) => {
          setDraft(e.target.value);
          onEdit!(toValue(e.target.value));
        }}
      />
      {mixed && props.onEdit && <p className="muted">มี \r ปนกับ \n แก้ผ่าน SQL แทน</p>}
      <footer>
        <button onClick={() => void navigator.clipboard.writeText(value ?? '')}>
          <IconCopy size={14} /> Copy
        </button>
        {onEdit && (
          <button
            disabled={value === null}
            onClick={() => {
              setDraft(null);
              onEdit(null);
            }}
          >
            Set NULL
          </button>
        )}
      </footer>
    </aside>
  );
}
