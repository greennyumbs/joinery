import { IconArrowDown, IconArrowUp, IconArrowUpRight, IconCheck, IconCopy, IconKey, IconX } from '@tabler/icons-react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { createContext, useContext, useEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent, type PointerEvent, type RefObject } from 'react';
import { tr } from '../../shared/i18n';
import { formatJson } from '../../shared/json';
import { BOOL, exporter, readBool, toTsv } from '../../shared/export';
import type { ISort, TCell, TExportFormat, TRow } from '../../shared/types';
import { api } from './api';
import { PaneEdge, popup, type TMenuItem } from './ui';

const ROW_HEIGHT = 26;
const GUTTER = 52;
const NONE: ReadonlySet<number> = new Set();

/** The pane with every column of the selected row, one setting for all tabs. */
export const DetailsContext = createContext({ open: true, set: (_open: boolean) => {}, resize: (_extra: number) => {} });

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

/** The first and the last column of a block of cells. */
export type TSpan = [number, number];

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
  /** Cmd+Z and Shift+Cmd+Z. Answers whether only the field being typed in changed. */
  onUndo?: (redo: boolean, typing: boolean) => boolean;
  /** The rows a cell refers to through its foreign keys. */
  links?: (row: number, column: number) => ILink[];
  /** Enables "copy as INSERT"; `span` limits it to some columns. */
  toInsert?: (rows: number[], span: TSpan | null) => string;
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
  /** Rows picked by Shift, Cmd, the row number or a drag; empty while only a cell is selected. */
  const [picked, setPicked] = useState(NONE);
  /** The columns of a dragged block; null when whole rows are picked. */
  const [span, setSpan] = useState<TSpan | null>(null);
  const inSpan = (c: number) => !!span && c >= span[0] && c <= span[1];
  /** Where a range started; the selected cell is its other end. */
  const anchor = useRef({ r: 0, c: 0 });
  const unpick = () => {
    setPicked(NONE);
    setSpan(null);
  };
  const [editing, setEditing] = useState(false);
  const [source, setSource] = useState(props.source);
  if (source !== props.source) {
    setSource(props.source);
    setEditing(false);
    // The same position may now hold another row, and the row details would keep typing into it.
    setSelected(null);
    unpick();
    anchor.current = { r: 0, c: 0 };
  }
  const latestSource = useRef(props.source);
  latestSource.current = props.source;
  const details = useContext(DetailsContext);
  /** The selected cell's own field in the row details. */
  const inspector = useRef<HTMLTextAreaElement>(null);
  const wantsInspector = useRef(false);
  /** The pane shows while a cell is selected. */
  const [inspecting, setInspecting] = useState(false);
  const focusInspector = () => {
    setEditing(false);
    if (inspector.current) return inspector.current.focus();
    wantsInspector.current = true;
    setInspecting(true);
    if (!details.open) details.set(true);
  };
  useEffect(() => {
    if (!wantsInspector.current || !inspector.current) return;
    wantsInspector.current = false;
    inspector.current.focus();
  });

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

  /** A one-line input would drop line breaks, so those values open in the row details. */
  const startEdit = (r: number, c: number) => {
    if (!canEdit(c)) return;
    if (/[\r\n]/.test(rows[r][c] ?? '')) focusInspector();
    else setEditing(true);
  };

  const range = (a: number, b: number) =>
    new Set(Array.from({ length: Math.abs(a - b) + 1 }, (_, i) => Math.min(a, b) + i));

  const point = (r: number, c: number, rowsPicked = NONE) => {
    anchor.current = { r, c };
    setPicked(rowsPicked);
    setSpan(null);
    setSelected({ r, c });
  };

  const selecting = !!cell;
  useEffect(() => {
    if (!selecting) return setInspecting(false);
    // The pane takes at most 60% of the width. Where it may cover the cell just clicked, it waits for a second click.
    const el = scroller.current!;
    const right = GUTTER + widths.slice(0, cell!.c + 1).reduce((a, b) => a + b, 0) - el.scrollLeft;
    const timer = setInterval(() => {
      if (drag.current && !drag.current.signal.aborted) return;
      clearInterval(timer);
      setInspecting(true);
    }, right < el.clientWidth * 0.4 ? 30 : 500);
    return () => clearInterval(timer);
  }, [selecting]); // eslint-disable-line react-hooks/exhaustive-deps
  const inspected = details.open && inspecting && cell;
  const covering = !!inspected;
  useEffect(() => {
    // Whole rows have no column to bring back.
    if (covering && selected && !picked.size) reveal(selected.c);
  }, [covering]); // eslint-disable-line react-hooks/exhaustive-deps

  /** Picks from the anchor to this cell: whole rows, or only the columns between the two. */
  const extend = (r: number, c: number, wholeRows: boolean) => {
    // An open editor would follow the drag from cell to cell, and keep Cmd+C to itself.
    setEditing(false);
    scroller.current?.focus({ preventScroll: true });
    const from = anchor.current;
    const block = !wholeRows && (r !== from.r || c !== from.c);
    setPicked(wholeRows || block ? range(from.r, r) : NONE);
    setSpan(block ? [Math.min(from.c, c), Math.max(from.c, c)] : null);
    setSelected({ r, c });
  };

  const drag = useRef<AbortController>(undefined);
  useEffect(() => () => drag.current?.abort(), []);
  /** Follows the mouse until its button is released. Past an edge the grid scrolls, faster the farther out. */
  const track = (e: MouseEvent, r: number, c: number, wholeRows: boolean) => {
    drag.current?.abort();
    const stop = (drag.current = new AbortController());
    const from = latestSource.current;
    let last = { r, c };
    let mouse: { x: number; y: number } | null = null;
    const follow = () => {
      const el = scroller.current;
      // The rows of a reload are not the ones the drag began on.
      if (!el || latestSource.current !== from) return stop.abort();
      if (!mouse) return;
      const box = el.getBoundingClientRect();
      const head = (el.firstElementChild as HTMLElement).offsetHeight;
      const [left, right, top, bottom] = [box.left + GUTTER, box.left + el.clientWidth - 1, box.top + head, box.top + el.clientHeight - 1];
      const x = Math.max(left, Math.min(right, mouse.x));
      const y = Math.max(top, Math.min(bottom, mouse.y));
      el.scrollTop += (mouse.y - y) / 4;
      if (!wholeRows) el.scrollLeft += (mouse.x - x) / 4;
      const body = el.lastElementChild!.getBoundingClientRect();
      const next = { r: clamp(Math.floor((y - body.top) / ROW_HEIGHT), rows.length), c };
      if (!wholeRows) {
        next.c = 0;
        for (let end = body.left + GUTTER + widths[0]; x >= end && next.c < widths.length - 1; end += widths[next.c]) next.c++;
      }
      if (next.r !== last.r || next.c !== last.c) extend(next.r, next.c, wholeRows);
      last = next;
    };
    // Every frame, not every move: past an edge it scrolls on while the mouse rests.
    const loop = () => {
      if (stop.signal.aborted) return;
      follow();
      requestAnimationFrame(loop);
    };
    const options = { signal: stop.signal };
    const move = (m: globalThis.MouseEvent) => {
      if (!(m.buttons & 1)) return stop.abort();
      // A click that trembles inside its cell is no drag.
      if (!mouse && Math.hypot(m.clientX - e.clientX, m.clientY - e.clientY) < 4) return;
      if (!mouse) requestAnimationFrame(loop);
      mouse = { x: m.clientX, y: m.clientY };
    };
    window.addEventListener('mousemove', move, options);
    // A quick drag may end before its first frame.
    window.addEventListener('mouseup', () => (follow(), stop.abort()), options);
    window.addEventListener('blur', () => stop.abort(), options);
  };

  const press = (e: MouseEvent, r: number, c: number, wholeRow = false) => {
    // Ctrl+click is a right click on a Mac.
    if (e.button !== 0 || e.ctrlKey) return;
    if (e.shiftKey || e.metaKey || wholeRow) setEditing(false);
    if (e.shiftKey && cell) extend(r, c, wholeRow || !span);
    else if (e.metaKey) {
      const next = new Set(picked.size || !cell ? picked : [cell.r]);
      if (next.has(r) && next.size > 1) next.delete(r);
      else next.add(r);
      return point(r, c, next);
    } else point(r, c, wholeRow ? new Set([r]) : NONE);
    track(e, r, c, wholeRow || (e.shiftKey && !span));
  };

  const pickedRows = (set = picked) => [...set].filter((r) => r < rows.length).sort((a, b) => a - b);

  const part = <T,>(row: T[], cols: TSpan | null) => (cols ? row.slice(cols[0], cols[1] + 1) : row);
  const copyAs = (list: number[], cols: TSpan | null, format: TExportFormat | 'tsv') => {
    const chosen = list.map((r) => part(rows[r], cols));
    if (format === 'tsv') return void api.copyText(toTsv(chosen));
    const { head, chunk, tail } = exporter(part(columns, cols), format);
    void api.copyText(head + chunk(chosen) + tail);
  };

  const openMenu = (e: MouseEvent, r: number, c: number, wholeRow = false) => {
    e.preventDefault();
    setEditing(false);
    // A right click inside the picked rows or cells acts on all of them.
    const many = picked.has(r) && (!span || (!wholeRow && inSpan(c)));
    if (many) setSelected({ r, c });
    else point(r, c);
    const list = many ? pickedRows() : [r];
    const count = `${list.length.toLocaleString()} row`;
    const value = rows[r][c];
    const { cellMenu, links, onToggleDelete, source: from, toInsert } = props;
    /** A reload while the menu was open means the row numbers are of other rows now. */
    const guarded = (change: () => void) => () => latestSource.current === from && change();
    const copyMenu = (label: string, cols: TSpan | null) => ({
      label,
      items: [
        { label: 'TSV', run: () => copyAs(list, cols, 'tsv') },
        { label: 'CSV', run: () => copyAs(list, cols, 'csv') },
        { label: 'JSON', run: () => copyAs(list, cols, 'json') },
        ...(toInsert && !part(columns, cols).every((col) => col.readOnly) ? [{ label: 'INSERT', run: () => void api.copyText(toInsert(list, cols)) }] : []),
      ],
    });
    void popup([
      ...(many ? [] : [{ label: tr('Copy ค่า', 'Copy Value'), run: () => void api.copyText(value ?? '') }]),
      ...(many && span ? [copyMenu(`Copy Selected Cells (${list.length.toLocaleString()} × ${span[1] - span[0] + 1}) As`, span)] : []),
      copyMenu(many ? `Copy Selected Rows (${list.length.toLocaleString()}) As` : 'Copy Row As', null),
      ...(many ? [] : [...(links?.(r, c) ?? []).map((l) => ({ label: l.label, run: l.open })), ...(cellMenu?.(r, c) ?? [])]).flatMap(
        (item, i) => (i ? [item] : [null, item]),
      ),
      ...(canEdit(c) || onToggleDelete ? [null] : []),
      ...(canEdit(c) && !many ? [{ label: 'Set NULL', disabled: value === null, run: guarded(() => onEdit!(r, c, null)) }] : []),
      ...(onToggleDelete ? [{ label: tr(`ลบ / เลิกลบ ${count}`, `Delete / Undelete ${count}`), run: guarded(() => toggleDelete(list)) }] : []),
    ]);
  };

  const toggleDelete = (list: number[]) => {
    props.onToggleDelete!(list);
    // New rows disappear at once, so the picked numbers may now mean other rows.
    unpick();
  };

  // On the window: after a click on a button that went away, nothing has the focus.
  useEffect(() => {
    const { onUndo } = props;
    if (!onUndo) return;
    const onKey = (e: globalThis.KeyboardEvent) => {
      // The key code is the same in a Thai layout.
      if (e.keyCode !== 90 || !e.metaKey || e.ctrlKey || e.altKey || e.isComposing || document.querySelector('dialog[open]')) return;
      const target = e.target as HTMLElement;
      const typing = target.matches('input, textarea');
      // Other fields, such as a filter, undo their own text.
      if (typing && !scroller.current!.parentElement!.contains(target)) return;
      e.preventDefault();
      if (onUndo(e.shiftKey, typing)) return;
      // New rows may have come or gone, so the numbers may now mean other rows.
      setEditing(false);
      unpick();
      scroller.current!.focus({ preventScroll: true });
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  /** Scrolls sideways until the column is in view. */
  const reveal = (c: number) => {
    const el = scroller.current;
    if (!el) return;
    const left = widths.slice(0, c).reduce((a, b) => a + b, 0);
    if (left < el.scrollLeft) el.scrollLeft = left;
    else if (left + widths[c] + GUTTER > el.scrollLeft + el.clientWidth) el.scrollLeft = left + widths[c] + GUTTER - el.clientWidth;
  };

  const select = (r: number, c: number, grow = false) => {
    const next = { r: clamp(r, rows.length), c: clamp(c, columns.length) };
    if (grow) extend(next.r, next.c, !span);
    else point(next.r, next.c);
    virtual.scrollToIndex(next.r);
    reveal(next.c);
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
      anchor.current = { r: 0, c: 0 };
      setSpan(null);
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
    if (moves[e.key]) select(...moves[e.key], e.shiftKey && (!!span || moves[e.key][0] !== r));
    else if (e.key === 'Escape' && picked.size) unpick();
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
          e.clipboardData.setData('text/plain', picked.size ? toTsv(pickedRows().map((r) => part(rows[r], span))) : (rows[cell.r][cell.c] ?? ''));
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
              aria-selected={picked.has(r) && !span}
              className={`tr ${r % 2 ? 'odd' : ''} ${props.rowClass?.(r) ?? ''} ${span ? '' : picked.has(r) ? 'picked' : cell?.r === r ? 'current' : ''}`}
              style={{ transform: `translateY(${start}px)`, height: ROW_HEIGHT }}
            >
              <span
                className="gutter"
                style={{ width: GUTTER }}
                onMouseDown={(e) => press(e, r, cell?.c ?? 0, true)}
                onContextMenu={(e) => openMenu(e, r, cell?.c ?? 0, true)}
              >
                {(props.firstRow ?? 1) + r}
              </span>
              {rows[r].map((value, c) => {
                const active = cell?.r === r && cell.c === c;
                const inBlock = picked.has(r) && inSpan(c);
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
                      onMultiline={focusInspector}
                    />
                  );
                }
                const hint = props.placeholder?.(r, c);
                const link = props.links?.(r, c)[0];
                return (
                  <div
                    key={c}
                    role="gridcell"
                    aria-selected={active || inBlock}
                    className={`td ${active ? 'active' : ''} ${inBlock ? 'in-block' : ''} ${props.isEdited?.(r, c) ? 'edited' : ''} ${value === null ? 'null' : ''} ${link ? 'linked' : ''}`}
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
      {inspected && <PaneEdge pane="details" label={tr('ปรับความกว้างรายละเอียดแถว', 'Resize row details')} onResize={details.resize} />}
      {inspected && (
        <aside className="inspector" aria-label={tr('รายละเอียดแถว', 'Row details')}>
          {columns.map((column, c) => (
            <Field
              key={`${inspected.r}:${c}`}
              textarea={c === inspected.c ? inspector : undefined}
              active={c === inspected.c}
              column={column}
              value={rows[inspected.r][c]}
              loaded={props.loadedValue?.(inspected.r, c)}
              hint={props.placeholder?.(inspected.r, c)}
              edited={props.isEdited?.(inspected.r, c)}
              onFocus={() => {
                setEditing(false);
                setSelected({ r: inspected.r, c });
              }}
              onEdit={canEdit(c) ? (value) => onEdit!(inspected.r, c, value) : undefined}
            />
          ))}
        </aside>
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
      aria-label={tr('แก้ค่า', 'Edit value')}
      value={props.value ?? ''}
      // Erasing what was typed gives back NULL or DEFAULT; an empty string has its own button in the row details.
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

/** One column of the selected row, with its full value. */
function Field(props: {
  column: IGridColumn;
  value: TCell;
  /** The value before any edit; undefined for a new row. */
  loaded: TCell | undefined;
  hint?: string;
  active: boolean;
  edited?: boolean;
  textarea?: RefObject<HTMLTextAreaElement | null>;
  onFocus: () => void;
  onEdit?: (value: TCell | undefined) => void;
}) {
  const { column, value, active, loaded } = props;
  const [draft, setDraft] = useState<string | null>(null);
  const field = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (active) field.current?.scrollIntoView({ block: 'nearest' });
  }, [active]);
  // A textarea only speaks \n. Pure CRLF text is converted back; a mix could not be, so it stays read-only.
  const { crlf, mixed, shown } = useMemo(() => {
    const crlf = !!value?.includes('\r\n') && !/(^|[^\r])\n|\r(?!\n)/.test(value);
    const text = (value ?? '').replace(/\r\n?/g, '\n');
    return { crlf, mixed: !crlf && !!value?.includes('\r'), shown: /^jsonb?$/.test(column.type ?? '') ? formatJson(text) : text };
  }, [value, column.type]);
  const onEdit = mixed ? undefined : props.onEdit;
  const toValue = (text: string) => (crlf ? text.replaceAll('\n', '\r\n') : text);
  // A draft that no longer matches was discarded elsewhere.
  const live = draft !== null && toValue(draft) === value;
  const bool = readBool(value, column.oid);
  const isBool = column.oid === BOOL && (value === null || bool !== undefined);
  return (
    <div ref={field} className={`field ${active ? 'active' : ''} ${props.edited ? 'edited' : ''}`} onFocus={props.onFocus}>
      <header>
        {column.isKey && <IconKey size={12} />}
        <b title={column.name}>{column.name}</b>
        <span className="muted">{column.type}</span>
        <button className="icon" aria-label={`Copy ${column.name}`} title="Copy" onClick={() => void navigator.clipboard.writeText(value ?? '')}>
          <IconCopy size={13} />
        </button>
        {onEdit && !(isBool && value === null) && (
          <button
            className="link"
            aria-label={value === null ? `Set empty ${column.name}` : `Set NULL ${column.name}`}
            title={value === null ? tr('ตั้งเป็นข้อความว่าง', 'Set to empty text') : tr('ตั้งเป็น NULL', 'Set to NULL')}
            onClick={() => {
              setDraft(null);
              onEdit(value === null ? '' : null);
            }}
          >
            {value === null ? tr('ว่าง', 'Empty') : 'NULL'}
          </button>
        )}
      </header>
      {isBool ? (
        <select
          aria-label={tr(`ค่า ${column.name}`, `Value of ${column.name}`)}
          disabled={!onEdit}
          value={props.hint ? 'default' : bool === undefined ? '' : bool ? 't' : 'f'}
          onChange={(e) => onEdit!(e.target.value === 'default' ? undefined : e.target.value || null)}
        >
          {(props.hint || (onEdit && loaded === undefined)) && <option value="default">DEFAULT</option>}
          <option value="">NULL</option>
          <option value="t">✓ true</option>
          <option value="f">✗ false</option>
        </select>
      ) : (
        <textarea
          ref={props.textarea}
          aria-label={tr(`ค่า ${column.name}`, `Value of ${column.name}`)}
          rows={1}
          spellCheck={false}
          readOnly={!onEdit}
          value={live ? draft : shown}
          placeholder={value === null ? (props.hint ?? 'NULL') : tr('ข้อความว่าง', 'empty text')}
          // As in a cell, erasing what was typed gives back NULL or DEFAULT.
          onChange={(e) => {
            setDraft(e.target.value);
            onEdit!(e.target.value === '' && loaded == null ? loaded : toValue(e.target.value));
          }}
        />
      )}
      {mixed && props.onEdit && <p className="muted">{tr('มี \\r ปนกับ \\n แก้ผ่าน SQL แทน', 'Has both \\r and \\n line breaks. Edit it with SQL instead')}</p>}
    </div>
  );
}
