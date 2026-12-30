import { IconX } from '@tabler/icons-react';
import { Component, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { tr } from '../../shared/i18n';
import type { TMenuAction } from '../../shared/types';
import { api } from './api';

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

/** null is a separator. */
export type TMenuItem = { label: string; run: () => void; disabled?: boolean } | null;

export async function popup(items: TMenuItem[]): Promise<void> {
  const chosen = await api.showMenu(items.map((item) => item && { label: item.label, enabled: !item.disabled }));
  if (chosen !== null) items[chosen]?.run();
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
