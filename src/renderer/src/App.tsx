import { IconCode, IconLock, IconLockOpen, IconPalette, IconSearch, IconTable, IconX } from '@tabler/icons-react';
import { useEffect, useRef, useState, type CSSProperties } from 'react';
import type { IAppState, IConnection, IGroup, IRelation } from '../../shared/types';
import { api, messageOf } from './api';
import { ConnectionForm, GroupForm, newConnection, ThemePicker } from './forms';
import { QueryTab } from './QueryTab';
import { relationKey, Sidebar, type ISession } from './Sidebar';
import { TableTab } from './TableTab';
import { useTheme } from './theme';
import { Modal, TabBoundary, useMenu } from './ui';

type TTab = { id: string; connectionId: string } & ({ relation: IRelation } | { title: string });
type TDialog =
  | { kind: 'connection'; connection: IConnection; isNew: boolean }
  | { kind: 'group'; group: IGroup | null }
  | { kind: 'theme' }
  | { kind: 'open' };

export function App() {
  const [state, setState] = useState<IAppState | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    api.getState().then(setState, (e) => setError(messageOf(e)));
  }, []);
  if (error) return <pre className="error">{error}</pre>;
  return state && <Workspace state={state} setState={setState} />;
}

function Workspace({ state, setState }: { state: IAppState; setState: (state: IAppState) => void }) {
  useTheme(state);
  const [sessions, setSessions] = useState<Record<string, ISession>>({});
  const [current, setCurrent] = useState<string | null>(null);
  const [tabs, setTabs] = useState<TTab[]>([]);
  /** Active tab per connection, so switching connections returns to the same place. */
  const [activeTabs, setActiveTabs] = useState<Record<string, string>>({});
  const [unsaved, setUnsaved] = useState<Record<string, number>>({});
  const [dialog, setDialog] = useState<TDialog | null>(null);
  const [error, setError] = useState<string | null>(null);
  const queryCount = useRef(0);

  const session = current ? sessions[current] : undefined;
  const connection = state.connections.find((c) => c.id === current);
  const myTabs = tabs.filter((t) => t.connectionId === current);
  const activeTab = myTabs.find((t) => t.id === (current && activeTabs[current]));
  const totalUnsaved = Object.values(unsaved).reduce((a, b) => a + b, 0);

  useEffect(() => {
    void api.setUnsaved(totalUnsaved);
  }, [totalUnsaved]);

  const patchSession = (id: string, patch: Partial<ISession>) =>
    setSessions((s) => (s[id] ? { ...s, [id]: { ...s[id], ...patch } } : s));

  const open = async (id: string) => {
    setCurrent(id);
    setError(null);
    if (sessions[id]) return;
    setSessions((s) => ({ ...s, [id]: { status: 'connecting', writable: false, version: '', relations: [] } }));
    try {
      const info = await api.connect(id);
      const relations = await api.listRelations(id);
      patchSession(id, { ...info, relations, status: 'open' });
    } catch (e) {
      setSessions(({ [id]: _failed, ...rest }) => rest);
      setError(messageOf(e));
    }
  };

  const forget = (id: string) => {
    setSessions(({ [id]: _closed, ...rest }) => rest);
    const gone = tabs.filter((t) => t.connectionId === id).map((t) => t.id);
    setTabs((all) => all.filter((t) => t.connectionId !== id));
    setUnsaved((u) => Object.fromEntries(Object.entries(u).filter(([tab]) => !gone.includes(tab))));
  };

  const confirmDiscard = async (ids: string[]) => {
    const count = ids.reduce((n, id) => n + (unsaved[id] ?? 0), 0);
    return !count || api.confirm('ทิ้งงานที่ยังไม่ commit?', `มี ${count} รายการ (การแก้ข้อมูล หรือ transaction ที่เปิดค้าง)`, 'ทิ้ง');
  };

  const disconnect = async (id: string) => {
    if (!(await confirmDiscard(tabs.filter((t) => t.connectionId === id).map((t) => t.id)))) return;
    forget(id);
    await api.disconnect(id);
  };

  const refreshRelations = async () => {
    if (!current || session?.status !== 'open') return;
    try {
      patchSession(current, { relations: await api.listRelations(current) });
    } catch (e) {
      setError(messageOf(e));
    }
  };

  const activate = (tab: TTab) => setActiveTabs((a) => ({ ...a, [tab.connectionId]: tab.id }));
  const addTab = (tab: TTab) => {
    setTabs((all) => [...all, tab]);
    activate(tab);
  };
  const openRelation = (relation: IRelation) => {
    const existing = myTabs.find((t) => 'relation' in t && relationKey(t.relation) === relationKey(relation));
    if (existing) activate(existing);
    else addTab({ id: crypto.randomUUID(), connectionId: current!, relation });
  };
  const newQuery = () => {
    if (session?.status !== 'open') return;
    addTab({ id: crypto.randomUUID(), connectionId: current!, title: `Query ${++queryCount.current}` });
  };
  const closeTab = async (tab: TTab) => {
    if (!(await confirmDiscard([tab.id]))) return;
    const at = myTabs.indexOf(tab);
    setTabs((all) => all.filter((t) => t.id !== tab.id));
    setUnsaved(({ [tab.id]: _closed, ...rest }) => rest);
    const next = myTabs[at + 1] ?? myTabs[at - 1];
    if (tab.id === activeTab?.id && next) activate(next);
  };

  const toggleWritable = async () => {
    if (!current || !session) return;
    try {
      patchSession(current, { writable: await api.setWritable(current, !session.writable) });
    } catch (e) {
      setError(messageOf(e));
    }
  };

  const addConnection = () => setDialog({ kind: 'connection', connection: newConnection(connection?.groupId), isNew: true });

  useMenu(true, {
    'new-connection': addConnection,
    'new-query': newQuery,
    'quick-open': () => session?.status === 'open' && setDialog({ kind: 'open' }),
    'close-tab': () => activeTab && void closeTab(activeTab),
    refresh: () => void refreshRelations(),
  });

  const done = (next: IAppState) => {
    setState(next);
    setDialog(null);
  };

  return (
    <div className="app" style={{ '--conn': connection?.color ?? 'var(--ac)' } as CSSProperties}>
      <header className="titlebar">
        {connection ? (
          <>
            <i className="dot on" style={{ color: connection.color }} />
            <b>{connection.name}</b>
            <span className="muted">
              {connection.host}:{connection.port}/{connection.database || connection.user}
            </span>
            <span className={`tag ${connection.env === 'production' ? 'warn' : ''}`}>{connection.env}</span>
            {session?.status === 'open' && (
              <button onClick={() => void toggleWritable()} title={session.writable ? 'กดเพื่อล็อกเป็น read-only' : 'กดเพื่อปลดล็อก'}>
                {session.writable ? <IconLockOpen size={14} /> : <IconLock size={14} />}
                {session.writable ? 'เขียนได้' : 'Read-only'}
              </button>
            )}
          </>
        ) : (
          <b>GamblePlus</b>
        )}
        <span className="grow" />
        {session?.status === 'open' && (
          <>
            <button onClick={() => setDialog({ kind: 'open' })}>
              <IconSearch size={14} /> Cmd+P
            </button>
            <button className="primary" onClick={newQuery}>
              <IconCode size={14} /> SQL
            </button>
          </>
        )}
        <button className="icon" aria-label="Theme" title="Theme" onClick={() => setDialog({ kind: 'theme' })}>
          <IconPalette size={16} />
        </button>
      </header>
      <Sidebar
        state={state}
        sessions={sessions}
        current={current}
        openRelation={activeTab && 'relation' in activeTab ? relationKey(activeTab.relation) : null}
        onState={setState}
        onOpen={(id) => void open(id)}
        onDisconnect={(id) => void disconnect(id)}
        onEdit={(c) => setDialog({ kind: 'connection', connection: c, isNew: false })}
        onAdd={addConnection}
        onEditGroup={(group) => setDialog({ kind: 'group', group })}
        onOpenRelation={openRelation}
      />
      <main>
        {myTabs.length > 0 && (
          <div className="tabs">
            {myTabs.map((t) => (
              <div key={t.id} className={`tab ${t.id === activeTab?.id ? 'selected' : ''}`}>
                <button aria-current={t.id === activeTab?.id} onClick={() => activate(t)}>
                  {'relation' in t ? <IconTable size={13} /> : <IconCode size={13} />}
                  {'relation' in t ? t.relation.name : t.title}
                  {unsaved[t.id] > 0 && <i className="unsaved" aria-label="ยังไม่ commit" />}
                </button>
                <button className="icon" aria-label="ปิด tab" onClick={() => void closeTab(t)}>
                  <IconX size={12} />
                </button>
              </div>
            ))}
          </div>
        )}
        {error && (
          <pre className="error" role="alert">
            {error}
          </pre>
        )}
        {tabs.map((t) => {
          const onUnsaved = (n: number) => setUnsaved((u) => ({ ...u, [t.id]: n }));
          const shared = { onUnsaved, connectionId: t.connectionId, active: t.id === activeTab?.id, writable: sessions[t.connectionId]?.writable ?? false };
          const body = 'relation' in t ? (
            <TableTab {...shared} relation={t.relation} />
          ) : (
            <QueryTab
              {...shared}
              tabId={t.id}
              relations={sessions[t.connectionId]?.relations ?? []}
              savedQueries={state.savedQueries}
              onSaveQuery={(q) => void api.saveQuery(q).then(setState)}
              onDeleteQuery={(id) => void api.deleteQuery(id).then(setState)}
            />
          );
          return (
            <TabBoundary key={t.id} active={shared.active}>
              {body}
            </TabBoundary>
          );
        })}
        {!activeTab && (
          <div className="empty">
            {!state.connections.length ? (
              <button className="primary" onClick={addConnection}>
                เพิ่ม connection แรก
              </button>
            ) : session?.status === 'connecting' ? (
              'กำลังต่อ…'
            ) : session ? (
              'เลือก table ทางซ้าย หรือ Cmd+T เปิด SQL'
            ) : (
              'เลือก connection ทางซ้าย'
            )}
          </div>
        )}
      </main>
      {dialog?.kind === 'connection' && (
        <ConnectionForm
          initial={dialog.connection}
          isNew={dialog.isNew}
          groups={state.groups}
          onClose={() => setDialog(null)}
          confirmDisconnect={() => confirmDiscard(tabs.filter((t) => t.connectionId === dialog.connection.id).map((t) => t.id))}
          onDone={(next, disconnected) => {
            if (disconnected) forget(dialog.connection.id);
            if (!next.connections.some((c) => c.id === current)) setCurrent(null);
            done(next);
          }}
        />
      )}
      {dialog?.kind === 'group' && <GroupForm group={dialog.group} onDone={done} onClose={() => setDialog(null)} />}
      {dialog?.kind === 'theme' && <ThemePicker state={state} onChange={setState} onClose={() => setDialog(null)} />}
      {dialog?.kind === 'open' && session && (
        <QuickOpen
          relations={session.relations}
          onPick={(r) => {
            setDialog(null);
            openRelation(r);
          }}
          onClose={() => setDialog(null)}
        />
      )}
    </div>
  );
}

function QuickOpen(props: { relations: IRelation[]; onPick: (relation: IRelation) => void; onClose: () => void }) {
  const [text, setText] = useState('');
  const [index, setIndex] = useState(0);
  const needle = text.trim().toLowerCase();
  const found = props.relations
    .filter((r) => `${r.schema}.${r.name}`.toLowerCase().includes(needle))
    // Names that start with the text come first.
    .sort((a, b) => Number(b.name.toLowerCase().startsWith(needle)) - Number(a.name.toLowerCase().startsWith(needle)))
    .slice(0, 50);
  return (
    <Modal title="Open table" onClose={props.onClose}>
      <input
        autoFocus
        aria-label="ชื่อ table"
        placeholder="ชื่อ table"
        value={text}
        onChange={(e) => {
          setText(e.target.value);
          setIndex(0);
        }}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown') setIndex(Math.min(index + 1, found.length - 1));
          else if (e.key === 'ArrowUp') setIndex(Math.max(index - 1, 0));
          else if (e.key === 'Enter' && found[index]) props.onPick(found[index]);
          else return;
          e.preventDefault();
        }}
      />
      <div className="library">
        {found.map((r, i) => (
          <button key={relationKey(r)} className={`pick ${i === index ? 'selected' : ''}`} onClick={() => props.onPick(r)}>
            {r.name} <span className="muted">{r.schema}</span>
          </button>
        ))}
      </div>
    </Modal>
  );
}
