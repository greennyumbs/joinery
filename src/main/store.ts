import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { IAppState, IConnection, IGroup, IHistoryItem, ISavedQuery, ISecrets, ITheme, TUiStyle } from '../shared/types';

const MAX_HISTORY = 1000;

interface IFile extends IAppState {
  history: IHistoryItem[];
  /** Encrypted, base64. */
  secrets: Record<string, ISecrets>;
  /** SSH `host:port` to SHA256 fingerprint, trusted on first use. */
  sshHosts: Record<string, string>;
}

export interface ICrypt {
  encrypt(text: string): string;
  decrypt(data: string): string;
}

/** ponytail: one JSON file rewritten on each change; move history to SQLite if it ever feels slow. */
export class Store {
  private readonly path: string;
  private data: IFile = {
    connections: [],
    groups: [],
    themes: [],
    themeId: 'system',
    ui: 'glass',
    reflection: true,
    savedQueries: [],
    history: [],
    secrets: {},
    sshHosts: {},
  };

  constructor(
    dir: string,
    private readonly crypt: ICrypt,
  ) {
    mkdirSync(dir, { recursive: true });
    this.path = join(dir, 'state.json');
    if (!existsSync(this.path)) return;
    try {
      this.data = { ...this.data, ...JSON.parse(readFileSync(this.path, 'utf8')) };
      // 0.2.0 called its default 'lacquer'.
      if (this.data.ui !== 'classic') this.data.ui = 'glass';
    } catch {
      // Keep the unreadable file: the next save would otherwise destroy it.
      renameSync(this.path, `${this.path}.broken-${Date.now()}`);
    }
  }

  private save(change: Partial<IFile>): IAppState {
    const next = { ...this.data, ...change };
    // Write then rename, so a crash cannot leave half a file.
    writeFileSync(`${this.path}.tmp`, JSON.stringify(next, null, 2), { mode: 0o600 });
    renameSync(`${this.path}.tmp`, this.path);
    this.data = next;
    return this.state();
  }

  state(): IAppState {
    const { connections, groups, themes, themeId, ui, reflection, savedQueries } = this.data;
    return { connections, groups, themes, themeId, ui, reflection, savedQueries };
  }

  connection(id: string): IConnection {
    const found = this.data.connections.find((c) => c.id === id);
    if (!found) throw new Error('ไม่พบ connection นี้');
    return found;
  }

  /** Stored secrets, with `overrides` winning where they are defined. */
  secrets(id: string, overrides: ISecrets = {}): ISecrets {
    const saved = this.data.secrets[id] ?? {};
    const read = (key: keyof ISecrets) => {
      if (overrides[key] !== undefined) return overrides[key];
      return saved[key] ? this.crypt.decrypt(saved[key]) : undefined;
    };
    return { password: read('password'), ssh: read('ssh') };
  }

  saveConnection(connection: IConnection, secrets: ISecrets): IAppState {
    const stored = { ...this.data.secrets[connection.id] };
    for (const key of ['password', 'ssh'] as const) {
      const value = secrets[key];
      if (value === '') delete stored[key];
      else if (value !== undefined) stored[key] = this.crypt.encrypt(value);
    }
    return this.save({
      connections: upsert(this.data.connections, connection),
      secrets: { ...this.data.secrets, [connection.id]: stored },
    });
  }

  duplicateConnection(id: string): IAppState {
    const source = this.connection(id);
    const copy = { ...source, id: randomUUID(), name: `${source.name} copy` };
    const connections = [...this.data.connections];
    connections.splice(connections.indexOf(source) + 1, 0, copy);
    return this.save({
      connections,
      secrets: { ...this.data.secrets, [copy.id]: { ...this.data.secrets[id] } },
    });
  }

  deleteConnection(id: string): IAppState {
    const { [id]: _removed, ...secrets } = this.data.secrets;
    return this.save({
      connections: this.data.connections.filter((c) => c.id !== id),
      history: this.data.history.filter((h) => h.connectionId !== id),
      secrets,
    });
  }

  moveConnection(id: string, groupId: string | null, beforeId: string | null): IAppState {
    if (id === beforeId) return this.state();
    const moved = { ...this.connection(id), groupId };
    const connections = this.data.connections.filter((c) => c.id !== id);
    const at = connections.findIndex((c) => c.id === beforeId);
    connections.splice(at < 0 ? connections.length : at, 0, moved);
    return this.save({ connections });
  }

  saveGroup = (group: IGroup) => this.save({ groups: upsert(this.data.groups, group) });

  /** The connections inside survive and move to the top level. */
  deleteGroup = (id: string) =>
    this.save({
      groups: this.data.groups.filter((g) => g.id !== id),
      connections: this.data.connections.map((c) => (c.groupId === id ? { ...c, groupId: null } : c)),
    });

  setTheme = (themeId: string) => this.save({ themeId });
  setUi = (ui: TUiStyle) => this.save({ ui });
  setReflection = (reflection: boolean) => this.save({ reflection });
  saveTheme = (theme: ITheme) => this.save({ themes: upsert(this.data.themes, theme), themeId: theme.id });
  deleteTheme = (id: string) =>
    this.save({
      themes: this.data.themes.filter((t) => t.id !== id),
      themeId: this.data.themeId === id ? 'system' : this.data.themeId,
    });

  saveQuery = (query: ISavedQuery) => this.save({ savedQueries: upsert(this.data.savedQueries, query) });
  deleteQuery = (id: string) => this.save({ savedQueries: this.data.savedQueries.filter((q) => q.id !== id) });

  history = (connectionId: string) => this.data.history.filter((h) => h.connectionId === connectionId);

  addHistory(item: IHistoryItem): void {
    // Statements such as ALTER ROLE ... PASSWORD would leave a secret in plain text.
    if (/password/i.test(item.sql)) return;
    this.save({ history: [item, ...this.data.history].slice(0, MAX_HISTORY) });
  }

  sshHost = (host: string): string | undefined => this.data.sshHosts[host];
  trustSshHost = (host: string, fingerprint: string) =>
    this.save({ sshHosts: { ...this.data.sshHosts, [host]: fingerprint } });
}

function upsert<T extends { id: string }>(list: T[], item: T): T[] {
  return list.some((x) => x.id === item.id) ? list.map((x) => (x.id === item.id ? item : x)) : [...list, item];
}
