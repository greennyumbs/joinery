import { IconCode, IconLayoutSidebarRight, IconLock, IconLockOpen, IconSearch, IconSettings, IconTable, IconX } from '@tabler/icons-react';
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { setLang, tr } from '../../shared/i18n';
import { relation as sqlName } from '../../shared/sql';
import type { IAppState, IBackup, IConnection, ICsv, IFilter, IGroup, IRelation, IStructure, TPane, TSavedTab } from '../../shared/types';
import { ActivityDialog } from './ActivityDialog';
import { api, messageOf } from './api';
import { BackupDialog, RestoreDialog } from './BackupDialogs';
import { DetailsContext } from './DataGrid';
import { ConnectionForm, GroupForm, newConnection, SettingsDialog } from './forms';
import { ImportDialog } from './ImportDialog';
import { QueryTab } from './QueryTab';
import { relationKey, Sidebar, type ISession } from './Sidebar';
import { TableTab } from './TableTab';
import { useTheme } from './theme';
import { Modal, PaneEdge, popup, TabBoundary, useMenu } from './ui';

/**
 * `filters` are the applied ones, `linked` marks a tab opened through a foreign key,
 * and `sql` is only what the tab started with.
 */
type TTab = { id: string; connectionId: string } & ({ relation: IRelation; filters: IFilter[]; linked: boolean } | { title: string; sql: string });
interface IPendingImport {
  connectionId: string;
  relation: IRelation;
  structure: IStructure;
  file: ICsv;
  /** The tab it was started from. */
  tabId: string | null;
}
type TDialog =
  | { kind: 'connection'; connection: IConnection; isNew: boolean }
  | { kind: 'group'; group: IGroup | null }
  | { kind: 'backup'; connection: IConnection }
  | { kind: 'restore'; connection: IConnection; file: IBackup }
  | { kind: 'activity'; connection: IConnection }
  | { kind: 'settings' }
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
  // Before anything below renders, so that all of it is in one language.
  setLang(state.language);
  useTheme(state);
  const [sessions, setSessions] = useState<Record<string, ISession>>({});
  const [current, setCurrent] = useState<string | null>(null);
  const [tabs, setTabs] = useState<TTab[]>([]);
  /** Active tab per connection, so switching connections returns to the same place. */
  const [activeTabs, setActiveTabs] = useState<Record<string, string>>({});
  const [unsaved, setUnsaved] = useState<Record<string, number>>({});
  const [dialog, setDialog] = useState<TDialog | null>(null);
  const [csv, setCsv] = useState<IPendingImport | null>(null);
  /** The last import, for the tab that shows its table. */
  const [imported, setImported] = useState<{ tabId: string; rows: number } | null>(null);
  /** Goes up when a restore replaced the tables, so that their tabs start over. */
  const [restores, setRestores] = useState<Record<string, number>>({});
  const [error, setError] = useState<string | null>(null);
  /** Current text of the SQL tabs; a ref, so typing does not render the whole app. */
  const drafts = useRef<Record<string, string>>({});
  /** The latest attempt per connection. An older one must not finish after its connection was edited. */
  const attempts = useRef<Record<string, symbol>>({});
  /** Tabs shown at least once. Restored ones load only then, not all at the same time. */
  const seen = useRef(new Set<string>());

  const session = current ? sessions[current] : undefined;
  const connection = state.connections.find((c) => c.id === current);
  const myTabs = tabs.filter((t) => t.connectionId === current);
  const activeTab = myTabs.find((t) => t.id === (current && activeTabs[current]));
  if (activeTab) seen.current.add(activeTab.id);
  const totalUnsaved = Object.values(unsaved).reduce((a, b) => a + b, 0);

  useEffect(() => {
    void api.setUnsaved(totalUnsaved);
  }, [totalUnsaved]);

  const saveTabs = (connectionId: string) => {
    if (sessions[connectionId]?.status !== 'open') return;
    const saved = tabs
      .filter((t) => t.connectionId === connectionId)
      .map((t): TSavedTab => {
        const active = t.id === activeTabs[connectionId];
        if ('relation' in t) return { active, schema: t.relation.schema, name: t.relation.name, filters: t.filters, linked: t.linked };
        return { active, title: t.title, sql: drafts.current[t.id] ?? t.sql };
      });
    void api.saveTabs(connectionId, saved).catch((e) => setError(messageOf(e)));
  };
  useEffect(() => Object.keys(sessions).forEach(saveTabs), [tabs, activeTabs, sessions]); // eslint-disable-line react-hooks/exhaustive-deps

  const patchSession = (id: string, patch: Partial<ISession>) =>
    setSessions((s) => (s[id] ? { ...s, [id]: { ...s[id], ...patch } } : s));

  const open = async (id: string) => {
    setCurrent(id);
    setError(null);
    if (sessions[id]) return;
    const attempt = (attempts.current[id] = Symbol());
    const stale = () => attempts.current[id] !== attempt;
    setSessions((s) => ({ ...s, [id]: { status: 'connecting', writable: false, version: '', relations: [] } }));
    try {
      const info = await api.connect(id);
      if (stale()) return;
      const relations = await api.listRelations(id);
      const saved = await api.getTabs(id);
      if (stale()) return;
      const restored = saved.flatMap((saved): { active: boolean; tab: TTab }[] => {
        const base = { id: crypto.randomUUID(), connectionId: id };
        const { active } = saved;
        if ('sql' in saved) return [{ active, tab: { ...base, title: saved.title, sql: saved.sql } }];
        const relation = relations.find((r) => relationKey(r) === relationKey(saved));
        return relation ? [{ active, tab: { ...base, relation, filters: saved.filters, linked: saved.linked } }] : [];
      });
      setTabs((all) => [...all.filter((t) => t.connectionId !== id), ...restored.map((r) => r.tab)]);
      const front = restored.find((r) => r.active) ?? restored[0];
      if (front) activate(front.tab);
      patchSession(id, { ...info, relations, status: 'open' });
    } catch (e) {
      if (stale()) return;
      setSessions(({ [id]: _failed, ...rest }) => rest);
      setError(messageOf(e));
    }
  };

  const forget = (id: string) => {
    delete attempts.current[id];
    setSessions(({ [id]: _closed, ...rest }) => rest);
    const gone = tabs.filter((t) => t.connectionId === id).map((t) => t.id);
    setTabs((all) => all.filter((t) => t.connectionId !== id));
    setUnsaved((u) => Object.fromEntries(Object.entries(u).filter(([tab]) => !gone.includes(tab))));
  };

  const confirmDiscard = async (ids: string[]) => {
    const count = ids.reduce((n, id) => n + (unsaved[id] ?? 0), 0);
    return !count || api.confirm(tr('ทิ้งงานที่ยังไม่ commit?', 'Discard uncommitted work?'), tr(`มี ${count} รายการ (การแก้ข้อมูล หรือ transaction ที่เปิดค้าง)`, `Not committed yet: ${count} (edits or open transactions)`), tr('ทิ้ง', 'Discard'));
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
  const openRelation = (relation: IRelation): string => {
    // A tab that followed a foreign key shows only some rows, so it does not count.
    const existing = myTabs.find((t) => 'relation' in t && !(t.linked && t.filters.length) && relationKey(t.relation) === relationKey(relation));
    if (existing) {
      activate(existing);
      return existing.id;
    }
    const id = crypto.randomUUID();
    addTab({ id, connectionId: current!, relation, filters: [], linked: false });
    return id;
  };
  const chooseCsv = async (relation: IRelation, tabId: string | null) => {
    setError(null);
    try {
      const file = await api.openCsv();
      if (!file) return;
      const structure = await api.getStructure(current!, relation.schema, relation.name);
      // Never swap the file under a dialog that is already open.
      setCsv((open) => open ?? { connectionId: current!, relation, structure, file, tabId });
    } catch (e) {
      setError(messageOf(e));
    }
  };
  const closeImport = (done: IPendingImport) => setCsv((open) => (open === done ? null : open));
  const newQuery = (sql = '') => {
    if (session?.status !== 'open') return;
    let n = 1;
    while (myTabs.some((t) => 'title' in t && t.title === `Query ${n}`)) n++;
    addTab({ id: crypto.randomUUID(), connectionId: current!, title: `Query ${n}`, sql });
  };
  const relationMenu = (r: IRelation) =>
    void popup([
      { label: tr('เปิด', 'Open'), run: () => openRelation(r) },
      { label: tr('SELECT ใน SQL tab', 'SELECT in SQL Tab'), run: () => newQuery(`SELECT * FROM ${sqlName(r.schema, r.name)} LIMIT 100;`) },
      { label: 'Import CSV…', disabled: r.kind !== 'table' || !session?.writable, run: () => void chooseCsv(r, null) },
      null,
      { label: tr('Copy ชื่อ', 'Copy Name'), run: () => void api.copyText(r.name) },
    ]);
  const chooseBackup = async (connection: IConnection) => {
    setError(null);
    try {
      const file = await api.openBackup();
      if (file) setDialog((open) => open ?? { kind: 'restore', connection, file });
    } catch (e) {
      setError(messageOf(e));
    }
  };
  const connectionMenu = (c: IConnection) => {
    const s = sessions[c.id];
    const isOpen = s?.status === 'open';
    void popup([
      isOpen ? { label: 'Disconnect', run: () => void disconnect(c.id) } : { label: 'Connect', disabled: !!s, run: () => void open(c.id) },
      { label: 'Edit…', run: () => setDialog({ kind: 'connection', connection: c, isNew: false }) },
      null,
      { label: 'Backup database…', disabled: !isOpen, run: () => setDialog({ kind: 'backup', connection: c }) },
      { label: 'Restore database…', disabled: !isOpen || !s.writable, run: () => void chooseBackup(c) },
    ]);
  };
  const closeTabs = async (closing: TTab[]) => {
    const ids = closing.map((t) => t.id);
    if (!(await confirmDiscard(ids))) return;
    setTabs((all) => all.filter((t) => !ids.includes(t.id)));
    setUnsaved((u) => Object.fromEntries(Object.entries(u).filter(([tab]) => !ids.includes(tab))));
    if (!activeTab || !ids.includes(activeTab.id)) return;
    // The nearest tab that stays, the one on the right first.
    const at = myTabs.indexOf(activeTab);
    const stays = (t: TTab) => !ids.includes(t.id);
    const next = myTabs.slice(at).find(stays) ?? myTabs.slice(0, at).findLast(stays);
    if (next) activate(next);
  };
  const tabMenu = (tab: TTab) => {
    const at = myTabs.indexOf(tab);
    const close = (label: string, closing: TTab[]) => ({ label, disabled: !closing.length, run: () => void closeTabs(closing) });
    void popup([
      { label: 'New Tab', run: () => newQuery() },
      null,
      close('Close Tab', [tab]),
      close('Close Other Tabs', myTabs.filter((t) => t !== tab)),
      close('Close Tabs to the Right', myTabs.slice(at + 1)),
      close('Close Tabs to the Left', myTabs.slice(0, at)),
    ]);
  };

  const toggleWritable = async () => {
    if (!current || !session) return;
    try {
      patchSession(current, { writable: await api.setWritable(current, !session.writable) });
    } catch (e) {
      setError(messageOf(e));
    }
  };

  const resizePane = useCallback(
    (pane: TPane, extra: number) => void api.setPaneExtra(pane, extra).then(setState, (e) => setError(messageOf(e))),
    [setState],
  );
  const details = useMemo(
    () => ({
      open: state.details,
      set: (on: boolean) => void api.setDetails(on).then(setState, (e) => setError(messageOf(e))),
      resize: (extra: number) => resizePane('details', extra),
    }),
    [state.details, setState, resizePane],
  );
  const addConnection = () => setDialog({ kind: 'connection', connection: newConnection(connection?.groupId), isNew: true });

  useMenu(true, {
    'new-connection': addConnection,
    backup: () => connection && session?.status === 'open' && setDialog({ kind: 'backup', connection }),
    restore: () => {
      if (!connection || session?.status !== 'open') return;
      if (session.writable) void chooseBackup(connection);
      else setError(tr('Connection นี้เป็น read-only กดปุ่ม Read-only ด้านบนเพื่อปลดล็อกก่อน', 'This connection is read-only. Press the Read-only button at the top to unlock it first'));
    },
    activity: () => connection && session?.status === 'open' && setDialog({ kind: 'activity', connection }),
    details: () => details.set(!details.open),
    settings: () => setDialog({ kind: 'settings' }),
    'new-query': () => newQuery(),
    'quick-open': () => session?.status === 'open' && setDialog({ kind: 'open' }),
    'close-tab': () => activeTab && void closeTabs([activeTab]),
    refresh: () => void refreshRelations(),
  });

  const done = (next: IAppState) => {
    setState(next);
    setDialog(null);
  };

  return (
    <div
      className="app"
      style={
        {
          '--conn': connection?.color ?? 'var(--ac)',
          '--sidebar-extra': `${state.paneExtra.sidebar}px`,
          '--details-extra': `${state.paneExtra.details}px`,
        } as CSSProperties
      }
    >
      <header className="titlebar">
        {connection ? (
          <>
            <i className="dot on" style={{ color: connection.color }} />
            <b title={connection.name}>{connection.name}</b>
            <span className="muted" title={`${connection.host}:${connection.port}/${connection.database || connection.user}`}>
              {connection.host}:{connection.port}/{connection.database || connection.user}
            </span>
            <span className={`tag ${connection.env === 'production' ? 'warn' : ''}`}>{connection.env}</span>
            {session?.status === 'open' && (
              <button onClick={() => void toggleWritable()} title={session.writable ? tr('กดเพื่อล็อกเป็น read-only', 'Click to make it read-only') : tr('กดเพื่อปลดล็อก', 'Click to unlock')}>
                {session.writable ? <IconLockOpen size={14} /> : <IconLock size={14} />}
                {session.writable ? tr('เขียนได้', 'Writable') : 'Read-only'}
              </button>
            )}
          </>
        ) : (
          <b>Joinery</b>
        )}
        <span className="grow" />
        {session?.status === 'open' && (
          <>
            <button onClick={() => setDialog({ kind: 'open' })}>
              <IconSearch size={14} /> Cmd+P
            </button>
            <button className="primary" onClick={() => newQuery()}>
              <IconCode size={14} /> SQL
            </button>
            <button
              className="icon"
              aria-label={tr('รายละเอียดแถว', 'Row details')}
              aria-pressed={details.open}
              title={tr('รายละเอียดแถว (Option+Cmd+0)', 'Row details (Option+Cmd+0)')}
              onClick={() => details.set(!details.open)}
            >
              <IconLayoutSidebarRight size={16} />
            </button>
          </>
        )}
        <button className="icon" aria-label={tr('ตั้งค่า', 'Settings')} title={tr('ตั้งค่า (Cmd+,)', 'Settings (Cmd+,)')} onClick={() => setDialog({ kind: 'settings' })}>
          <IconSettings size={16} />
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
        onRelationMenu={relationMenu}
        onConnectionMenu={connectionMenu}
      />
      <PaneEdge pane="sidebar" label={tr('ปรับความกว้างแถบซ้าย', 'Resize sidebar')} onResize={(extra) => resizePane('sidebar', extra)} />
      <main>
        {myTabs.length > 0 && (
          <div className="tabs">
            {myTabs.map((t) => (
              <div key={t.id} onContextMenu={() => tabMenu(t)} className={`tab ${t.id === activeTab?.id ? 'selected' : ''}`}>
                <button aria-current={t.id === activeTab?.id} onClick={() => activate(t)}>
                  {'relation' in t ? <IconTable size={13} /> : <IconCode size={13} />}
                  {'relation' in t ? t.relation.name : t.title}
                  {'relation' in t && t.filters.length > 0 && (
                    <span className="muted">{t.filters.map((f) => f.value || f.op).join(', ').slice(0, 24)}</span>
                  )}
                  {unsaved[t.id] > 0 && <i className="unsaved" aria-label={tr('ยังไม่ commit', 'Not committed')} />}
                </button>
                <button className="icon" aria-label={tr('ปิด tab', 'Close tab')} onClick={() => void closeTabs([t])}>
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
        {tabs.filter((t) => seen.current.has(t.id)).map((t) => {
          const onUnsaved = (n: number) => setUnsaved((u) => ({ ...u, [t.id]: n }));
          const shared = { onUnsaved, connectionId: t.connectionId, active: t.id === activeTab?.id, writable: sessions[t.connectionId]?.writable ?? false };
          const body = 'relation' in t ? (
            <TableTab
              {...shared}
              relation={t.relation}
              initialFilters={t.filters}
              imported={imported?.tabId === t.id ? imported : null}
              onImport={() => void chooseCsv(t.relation, t.id)}
              onFilters={(filters) => setTabs((all) => all.map((x) => (x.id === t.id ? { ...x, filters } : x)))}
              opener={(schema, name) => {
                const target = sessions[t.connectionId]?.relations.find((r) => relationKey(r) === relationKey({ schema, name }));
                return target && ((filters) => addTab({ id: crypto.randomUUID(), connectionId: t.connectionId, relation: target, filters, linked: true }));
              }}
            />
          ) : (
            <QueryTab
              {...shared}
              tabId={t.id}
              initialSql={t.sql}
              onSql={(sql) => {
                drafts.current[t.id] = sql;
                saveTabs(t.connectionId);
              }}
              relations={sessions[t.connectionId]?.relations ?? []}
              savedQueries={state.savedQueries}
              onSaveQuery={(q) => void api.saveQuery(q).then(setState)}
              onDeleteQuery={(id) => void api.deleteQuery(id).then(setState)}
            />
          );
          return (
            <TabBoundary key={'relation' in t ? `${t.id}:${restores[t.connectionId] ?? 0}` : t.id} active={shared.active}>
              <DetailsContext value={details}>{body}</DetailsContext>
            </TabBoundary>
          );
        })}
        {!activeTab && (
          <div className="empty">
            {!state.connections.length ? (
              <button className="primary" onClick={addConnection}>
                {tr('เพิ่ม connection แรก', 'Add your first connection')}
              </button>
            ) : session?.status === 'connecting' ? (
              tr('กำลังต่อ…', 'Connecting…')
            ) : session ? (
              tr('เลือก table ทางซ้าย หรือ Cmd+T เปิด SQL', 'Choose a table on the left, or press Cmd+T for SQL')
            ) : (
              tr('เลือก connection ทางซ้าย', 'Choose a connection on the left')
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
      {csv && (
        <ImportDialog
          {...csv}
          onDone={(rows) => {
            closeImport(csv);
            const tabId = csv.tabId && tabs.some((t) => t.id === csv.tabId) ? csv.tabId : openRelation(csv.relation);
            setImported({ tabId, rows });
          }}
          onLateError={(message) => setError(tr(`Import CSV เข้า ${csv.relation.name}: ${message}`, `CSV import into ${csv.relation.name}: ${message}`))}
          onClose={() => closeImport(csv)}
        />
      )}
      {dialog?.kind === 'group' && <GroupForm group={dialog.group} onDone={done} onClose={() => setDialog(null)} />}
      {dialog?.kind === 'backup' && <BackupDialog connection={dialog.connection} onClose={() => setDialog(null)} />}
      {dialog?.kind === 'activity' && <ActivityDialog connection={dialog.connection} onClose={() => setDialog(null)} />}
      {dialog?.kind === 'restore' && (
        <RestoreDialog
          {...dialog}
          confirmDiscard={() => confirmDiscard(tabs.filter((t) => t.connectionId === dialog.connection.id).map((t) => t.id))}
          onDone={(next, created) => {
            const { id } = dialog.connection;
            const known = new Set(state.connections.map((c) => c.id));
            done(next);
            const added = next.connections.find((c) => !known.has(c.id));
            if (created && added) return void open(added.id);
            setRestores((r) => ({ ...r, [id]: (r[id] ?? 0) + 1 }));
            api.listRelations(id).then((relations) => patchSession(id, { relations }), (e) => setError(messageOf(e)));
          }}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog?.kind === 'settings' && <SettingsDialog state={state} onChange={setState} onClose={() => setDialog(null)} />}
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
        aria-label={tr('ชื่อ table', 'Table name')}
        placeholder={tr('ชื่อ table', 'Table name')}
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
