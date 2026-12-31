import { IconX } from '@tabler/icons-react';
import { Component, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react';
import { tr } from '../../shared/i18n';
import type { TMenuAction, TMenuEntry, TPane } from '../../shared/types';
import { api } from './api';

/**
 * The edge of a side pane, which must be the element next to it: drag to widen, double-click for the smallest width.
 * CSS holds the limits: `min-width`, `max-width`, and a width of the minimum plus `--<pane>-extra`.
 */
export function PaneEdge(props: { pane: TPane; label: string; onResize: (extra: number) => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const start = useRef<{ x: number; extra: number } | null>(null);
  const outward = props.pane === 'sidebar' ? 1 : -1;
  const extra = () => {
    const edge = ref.current!;
    const pane = (props.pane === 'sidebar' ? edge.previousElementSibling : edge.nextElementSibling) as HTMLElement;
    return Math.round(pane.offsetWidth - parseFloat(getComputedStyle(pane).minWidth));
  };
  const show = (px: number) => ref.current!.closest<HTMLElement>('.app')!.style.setProperty(`--${props.pane}-extra`, `${Math.max(0, px)}px`);
  /** Keeps what is on screen, so a drag past a limit leaves no dead zone for the next one. */
  const save = () => {
    const now = extra();
    // Hidden by a switch to another tab during the drag, so there is nothing to measure.
    if (now < 0) return;
    show(now);
    props.onResize(now);
  };
  return (
    <div
      ref={ref}
      className={`pane-edge of-${props.pane}`}
      role="separator"
      aria-orientation="vertical"
      aria-label={props.label}
      tabIndex={0}
      // The sidebar's draggable rows grow under the mouse, and the browser would drag one of them instead.
      onMouseDown={(e) => e.preventDefault()}
      onPointerDown={(e: PointerEvent) => {
        if (e.button !== 0) return;
        ref.current!.setPointerCapture(e.pointerId);
        start.current = { x: e.clientX, extra: extra() };
      }}
      onPointerMove={(e) => start.current && show(start.current.extra + (e.clientX - start.current.x) * outward)}
      onLostPointerCapture={(e) => {
        const moved = start.current?.x !== e.clientX;
        start.current = null;
        if (moved) save();
      }}
      onDoubleClick={() => {
        show(0);
        save();
      }}
      onKeyDown={(e: KeyboardEvent) => {
        if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
        e.preventDefault();
        show(extra() + (e.key === 'ArrowRight' ? 16 : -16) * outward);
        save();
      }}
    />
  );
}

/** While `busy` it cannot be closed, so the outcome is always seen. */
export function Modal(props: { title: string; wide?: boolean | 'full'; busy?: boolean; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  // showModal moves the focus to the close button, so the fields come after it and autoFocus wins.
  const [open, setOpen] = useState(false);
  useLayoutEffect(() => {
    ref.current?.showModal();
    setOpen(true);
  }, []);
  return (
    <dialog ref={ref} className={props.wide === 'full' ? 'full' : props.wide ? 'wide' : ''} aria-label={props.title} onClose={props.onClose} {...{ closedby: props.busy ? 'none' : 'closerequest' }}>
      <header>
        <h2>{props.title}</h2>
        <button className="icon" aria-label={tr('ปิด', 'Close')} disabled={props.busy} onClick={() => ref.current?.close()}>
          <IconX size={16} />
        </button>
      </header>
      {open && props.children}
    </dialog>
  );
}

/** Runs menu shortcuts while `active`; always calls the latest handlers. */
export function useMenu(active: boolean, handlers: Partial<Record<TMenuAction, () => void>>) {
  const latest = useRef(handlers);
  useEffect(() => {
    latest.current = handlers;
  });
  useEffect(() => {
    if (!active) return;
    return window.bridge.onMenu((action) => {
      // A modal owns the keyboard while it is open.
      if (!document.querySelector('dialog[open]')) latest.current[action]?.();
    });
  }, [active]);
}

/** null is a separator; an item with `items` opens a submenu. */
export type TMenuItem = { label: string; disabled?: boolean } & ({ run: () => void } | { items: TMenuItem[] }) | null;

export async function popup(items: TMenuItem[]): Promise<void> {
  const runs: (() => void)[] = [];
  const entry = (item: TMenuItem): TMenuEntry => {
    if (!item) return null;
    const { label, disabled } = item;
    if ('items' in item) return { id: -1, label, enabled: !disabled, submenu: item.items.map(entry) };
    return { id: runs.push(item.run) - 1, label, enabled: !disabled };
  };
  const chosen = await api.showMenu(items.map(entry));
  if (chosen !== null) runs[chosen]?.();
}

/** A bug in one tab must not take down the others and their pending edits. */
export class TabBoundary extends Component<{ active: boolean; children: ReactNode }, { error: Error | null }> {
  state = { error: null as Error | null };
  static getDerivedStateFromError = (error: Error) => ({ error });
  render() {
    if (!this.state.error) return this.props.children;
    return (
      <pre className="error" role="alert" hidden={!this.props.active}>
        {tr('Tab นี้มีข้อผิดพลาด ปิดแล้วเปิดใหม่', 'Something went wrong in this tab. Close it and open it again')}{'\n'}
        {this.state.error.message}
      </pre>
    );
  }
}
