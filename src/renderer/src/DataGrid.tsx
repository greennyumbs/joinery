import { IconArrowDown, IconArrowUp, IconCopy, IconKey } from '@tabler/icons-react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent, type RefObject } from 'react';
import { formatJson } from '../../shared/json';
import type { ISort, TCell, TRow } from '../../shared/types';

const ROW_HEIGHT = 26;
const GUTTER = 52;

export interface IGridColumn {
  name: string;
  type?: string;
  isKey?: boolean;
  readOnly?: boolean;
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
  onToggleDelete?: (row: number) => void;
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
  const [editing, setEditing] = useState(false);
  const [source, setSource] = useState(props.source);
  if (source !== props.source) {
    setSource(props.source);
    setEditing(false);
    // The same position may now hold another row, and the inspector would keep typing into it.
    setSelected(null);
  }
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

  const select = (r: number, c: number) => {
    const next = { r: clamp(r, rows.length), c: clamp(c, columns.length) };
    setSelected(next);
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
    if (moves[e.key]) select(...moves[e.key]);
    else if (cell && (e.key === 'Enter' || e.key === 'F2')) startEdit(r, c);
    else if (cell && (e.key === 'Delete' || e.key === 'Backspace') && props.onToggleDelete) props.onToggleDelete(r);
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
        tabIndex={0}
        onKeyDown={onKeyDown}
        onCopy={(e) => {
          if (!cell || editing) return;
          e.preventDefault();
          e.clipboardData.setData('text/plain', rows[cell.r][cell.c] ?? '');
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
              className={`tr ${props.rowClass?.(r) ?? ''} ${cell?.r === r ? 'current' : ''}`}
              style={{ transform: `translateY(${start}px)`, height: ROW_HEIGHT }}
            >
              <span className="gutter" style={{ width: GUTTER }}>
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
                return (
                  <div
                    key={c}
                    role="gridcell"
                    aria-selected={active}
                    className={`td ${active ? 'active' : ''} ${props.isEdited?.(r, c) ? 'edited' : ''} ${value === null ? 'null' : ''}`}
                    style={{ width: widths[c] }}
                    onMouseDown={() => setSelected({ r, c })}
                    onDoubleClick={() => startEdit(r, c)}
                  >
                    {hint ?? (value === null ? 'NULL' : value.slice(0, 300).replace(/\s+/g, ' '))}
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
