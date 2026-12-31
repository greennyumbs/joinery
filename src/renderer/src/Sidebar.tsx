import {
  IconChevronDown,
  IconChevronRight,
  IconEye,
  IconFolder,
  IconFolderPlus,
  IconLock,
  IconPencil,
  IconPlugConnectedX,
  IconPlus,
  IconTable,
} from '@tabler/icons-react';
import { useMemo, useState, type DragEvent } from 'react';
import { tr } from '../../shared/i18n';
import { groupPartitions } from '../../shared/partitions';
import type { IAppState, IConnection, IGroup, IRelation } from '../../shared/types';
import { api } from './api';

export interface ISession {
  status: 'connecting' | 'open';
  writable: boolean;
  version: string;
  relations: IRelation[];
}

interface IProps {
  state: IAppState;
  sessions: Record<string, ISession>;
  current: string | null;
  openRelation: string | null;
  onState: (state: IAppState) => void;
  onOpen: (id: string) => void;
  onDisconnect: (id: string) => void;
  onEdit: (connection: IConnection) => void;
  onAdd: () => void;
  onEditGroup: (group: IGroup | null) => void;
  onOpenRelation: (relation: IRelation) => void;
  onRelationMenu: (relation: IRelation) => void;
  onConnectionMenu: (connection: IConnection) => void;
}

const DRAG = 'application/x-connection';

export function Sidebar(props: IProps) {
  const { state, sessions, current } = props;
  const [search, setSearch] = useState('');
  /** Schemas start open and partitions closed; these are the ones the user switched. */
  const [toggled, setToggled] = useState<string[]>([]);
  const toggle = (key: string) => setToggled((all) => (all.includes(key) ? all.filter((k) => k !== key) : [...all, key]));
  const [over, setOver] = useState<string | null>(null);
  const needle = search.trim().toLowerCase();

  const dropZone = (key: string, groupId: string | null, beforeId: string | null) => ({
    onDragOver: (e: DragEvent) => {
      if (!e.dataTransfer.types.includes(DRAG)) return;
      e.preventDefault();
      e.stopPropagation();
      setOver(key);
    },
    onDragLeave: () => setOver(null),
    onDrop: (e: DragEvent) => {
      e.preventDefault();
      e.stopPropagation();
      setOver(null);
      const id = e.dataTransfer.getData(DRAG);
      if (id) void api.moveConnection(id, groupId, beforeId).then(props.onState);
    },
  });

  const connection = (c: IConnection) => {
    const session = sessions[c.id];
    return (
      <div
        key={c.id}
        className={`row ${groupOf(c) ? 'nested' : ''} ${current === c.id ? 'selected' : ''} ${over === c.id ? 'over' : ''}`}
        draggable
        onContextMenu={() => props.onConnectionMenu(c)}
        onDragStart={(e) => e.dataTransfer.setData(DRAG, c.id)}
        {...dropZone(c.id, c.groupId, c.id)}
      >
        <button className="main" aria-current={current === c.id} title={`${c.user}@${c.host}:${c.port}/${c.database}`} onClick={() => props.onOpen(c.id)}>
          <i className={`dot ${session ? 'on' : ''}`} style={{ color: c.color }} />
          <span>{c.name}</span>
          {session?.status === 'connecting' && <span className="muted">…</span>}
          {session?.status === 'open' && !session.writable && <IconLock size={12} aria-label="read-only" />}
        </button>
        {session?.status === 'open' && (
          <button className="icon hover" aria-label={`Disconnect ${c.name}`} title="Disconnect" onClick={() => props.onDisconnect(c.id)}>
            <IconPlugConnectedX size={13} />
          </button>
        )}
        <button className="icon hover" aria-label={`Edit ${c.name}`} title="Edit" onClick={() => props.onEdit(c)}>
          <IconPencil size={13} />
        </button>
      </div>
    );
  };

  const groupOf = (c: IConnection) => (state.groups.some((g) => g.id === c.groupId) ? c.groupId : null);
  const found = state.connections.filter((c) => !needle || `${c.name} ${c.host} ${c.database}`.toLowerCase().includes(needle));
  const relations = current ? sessions[current]?.relations : undefined;
  const schemas = useMemo(
    () => [...Map.groupBy(relations ?? [], (r) => r.schema)].map(([schema, items]) => ({ schema, tables: groupPartitions(items) })),
    [relations],
  );
  const matches = (r: IRelation) => r.name.toLowerCase().includes(needle);
  const isOpen = (r: IRelation) => props.openRelation === relationKey(r);

  const relationRow = (r: IRelation, partitions?: { count: number; open: boolean; toggle: () => void }) => (
    <div key={r.name} onContextMenu={() => props.onRelationMenu(r)} className={`row nested ${isOpen(r) ? 'selected' : ''}`}>
      <button className="main" title={r.name} onClick={() => props.onOpenRelation(r)}>
        {r.kind === 'table' ? <IconTable size={14} className="muted" /> : <IconEye size={14} className="muted" />}
        <span>{r.name}</span>
      </button>
      {partitions && (
        <button className="icon fold" aria-expanded={partitions.open} aria-label={tr(`Partition ของ ${r.name}`, `Partitions of ${r.name}`)} title={`${partitions.count.toLocaleString()} partition`} onClick={partitions.toggle}>
          {partitions.count.toLocaleString()}
          {partitions.open ? <IconChevronDown size={13} /> : <IconChevronRight size={13} />}
        </button>
      )}
    </div>
  );

  return (
    <nav className="sidebar" aria-label={tr('Connections และ tables', 'Connections and tables')}>
      <input type="search" aria-label={tr('ค้นหา connection หรือ table', 'Search connections and tables')} placeholder={tr('ค้นหา', 'Search')} value={search} onChange={(e) => setSearch(e.target.value)} />
      <div className="heading">
        <span>Connections</span>
        <button className="icon" aria-label="New group" title="New group" onClick={() => props.onEditGroup(null)}>
          <IconFolderPlus size={15} />
        </button>
        <button className="icon" aria-label="New connection" title="New connection (Cmd+N)" onClick={props.onAdd}>
          <IconPlus size={15} />
        </button>
      </div>
      <div className="connections" {...dropZone('root', null, null)}>
        {state.groups.map((g) => {
          const items = found.filter((c) => c.groupId === g.id);
          if (needle && !items.length) return null;
          const open = needle ? true : !g.collapsed;
          return (
            <div key={g.id} {...dropZone(g.id, g.id, null)}>
              <div className={`row ${over === g.id ? 'over' : ''}`}>
                <button className="main muted" aria-expanded={open} onClick={() => void api.saveGroup({ ...g, collapsed: !g.collapsed }).then(props.onState)}>
                  {open ? <IconChevronDown size={13} /> : <IconChevronRight size={13} />}
                  <IconFolder size={14} />
                  <span>{g.name}</span>
                </button>
                <button className="icon hover" aria-label={`Edit group ${g.name}`} onClick={() => props.onEditGroup(g)}>
                  <IconPencil size={13} />
                </button>
              </div>
              {open && items.length > 0 && <div className="members">{items.map(connection)}</div>}
            </div>
          );
        })}
        <div className="loose">{found.filter((c) => !groupOf(c)).map(connection)}</div>
      </div>
      {current && sessions[current]?.status === 'open' && (
        <div className="relations">
          {schemas.map(({ schema, tables }) => {
            const key = `${current}:${schema}`;
            const open = !!needle || !toggled.includes(key);
            const shown = tables.filter((t) => matches(t.relation) || t.partitions.some(matches));
            if (!shown.length) return null;
            return (
              <div key={key}>
                <div className="row">
                  <button className="main muted" aria-expanded={open} onClick={() => toggle(key)}>
                    {open ? <IconChevronDown size={13} /> : <IconChevronRight size={13} />}
                    <span>{schema}</span>
                  </button>
                </div>
                {open &&
                  shown.map(({ relation, partitions }) => {
                    if (!partitions.length) return relationRow(relation);
                    const id = `${current}:${relationKey(relation)}`;
                    // A search that only partitions match has to show them.
                    const unfolded = toggled.includes(id) || !matches(relation);
                    // The one on screen stays in sight when its group is folded.
                    const listed = partitions.filter(unfolded ? matches : isOpen);
                    return (
                      <div key={relation.name}>
                        {relationRow(relation, { count: partitions.length, open: unfolded, toggle: () => toggle(id) })}
                        {listed.length > 0 && <div className="members">{listed.map((r) => relationRow(r))}</div>}
                      </div>
                    );
                  })}
              </div>
            );
          })}
          {!relations?.length && <p className="muted">{tr('ไม่มี table', 'No tables')}</p>}
        </div>
      )}
    </nav>
  );
}

export const relationKey = (r: { schema: string; name: string }) => JSON.stringify([r.schema, r.name]);
