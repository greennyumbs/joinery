export type TEnv = 'local' | 'development' | 'staging' | 'production';
export type TSslMode = 'disable' | 'require' | 'verify-full';

export interface ISshConfig {
  host: string;
  port: number;
  user: string;
  auth: 'agent' | 'password' | 'key';
  keyPath?: string;
}

export interface IConnection {
  id: string;
  name: string;
  groupId: string | null;
  env: TEnv;
  color: string;
  host: string;
  port: number;
  database: string;
  user: string;
  sslMode: TSslMode;
  caPath?: string;
  ssh?: ISshConfig;
}

/** undefined = keep the stored value, '' = remove it. */
export interface ISecrets {
  password?: string;
  ssh?: string;
}

export interface IGroup {
  id: string;
  name: string;
  collapsed?: boolean;
}

export type TLanguage = 'th' | 'en';

export interface ITheme {
  id: string;
  name: string;
  mode: 'light' | 'dark';
  accent: string;
}

/** Shape, depth and type of the whole UI; colours come from ITheme and work with both. */
export type TUiStyle = 'glass' | 'classic';

export interface ISavedQuery {
  id: string;
  name: string;
  sql: string;
}

export interface IHistoryItem {
  connectionId: string;
  sql: string;
  at: number;
  ms: number;
  ok: boolean;
}

export type TPane = 'sidebar' | 'details';

export interface IAppState {
  connections: IConnection[];
  groups: IGroup[];
  language: TLanguage;
  /** User-made themes; presets live in the renderer. */
  themes: ITheme[];
  /** Theme id, or 'system'. */
  themeId: string;
  ui: TUiStyle;
  /** The diagonal reflection of the Glass UI. */
  reflection: boolean;
  /** Whether the pane with every column of the selected row is open. */
  details: boolean;
  /** Pixels each side pane is wider than its smallest width. */
  paneExtra: Record<TPane, number>;
  savedQueries: ISavedQuery[];
}

/** An open tab, kept so it comes back the next time its connection opens. */
export type TSavedTab = { active: boolean } & (
  | { schema: string; name: string; filters: IFilter[]; linked: boolean }
  | { title: string; sql: string }
);

export type TRelKind = 'table' | 'view' | 'matview' | 'foreign';

export interface IRelation {
  schema: string;
  name: string;
  kind: TRelKind;
  /** Planner estimate; -1 when never analyzed. */
  estimate: number;
  columns: string[];
  /** The partitioned table this belongs to, the topmost one when nested. */
  parent?: string;
}

export interface IColumn {
  name: string;
  type: string;
  notNull: boolean;
  default: string | null;
  comment: string | null;
  /** Generated or GENERATED ALWAYS identity: Postgres rejects writes. */
  readOnly: boolean;
}

export interface IForeignKey {
  columns: string[];
  schema: string;
  table: string;
  /** The referenced columns, in the order of `columns`. */
  targets: string[];
}

export interface IStructure {
  columns: IColumn[];
  primaryKey: string[];
  indexes: { name: string; definition: string }[];
  constraints: { name: string; definition: string }[];
  foreignKeys: IForeignKey[];
}

/** Every value is Postgres' own text output, so nothing is rounded. */
export type TCell = string | null;
export type TRow = TCell[];

export const FILTER_OPS = ['=', '<>', '>', '>=', '<', '<=', 'contains', 'is null', 'is not null'] as const;
export type TFilterOp = (typeof FILTER_OPS)[number];

export interface IFilter {
  column: string;
  op: TFilterOp;
  value: string;
}

export interface ISort {
  column: string;
  desc: boolean;
}

export interface ITableQuery {
  schema: string;
  table: string;
  filters: IFilter[];
  sort: ISort | null;
  /** Tie-breaker that keeps paging stable. */
  primaryKey: string[];
  limit: number;
  offset: number;
}

export interface IPage {
  columns: string[];
  /** Type of each column. */
  oids: number[];
  rows: TRow[];
  hasMore: boolean;
  ms: number;
}

export type TValues = Record<string, TCell>;

export interface IChangeSet {
  schema: string;
  table: string;
  /** `original` holds the values the user saw, for conflict detection. */
  updates: { key: TValues; original: TValues; changes: TValues }[];
  deletes: { key: TValues; original: TValues }[];
  inserts: TValues[];
}

export interface IField {
  name: string;
  oid: number;
}

export interface IStatementResult {
  sql: string;
  command: string;
  rowCount: number | null;
  fields: IField[];
  rows: TRow[];
  truncated: boolean;
  ms: number;
}

export interface IError {
  message: string;
  detail?: string;
  hint?: string;
  /** Offset into the submitted SQL. */
  position?: number;
}

export interface IRunResult {
  results: IStatementResult[];
  error: IError | null;
  notices: string[];
  /** True when the tab's connection still has an open transaction. */
  inTransaction: boolean;
  /** True when this run lost the tab's connection, with its session state. */
  connectionLost: boolean;
}

export interface ISessionInfo {
  writable: boolean;
  version: string;
}

export type TExportFormat = 'csv' | 'json';

/** As TablePlus shows them, plus how long the backend has been in its state. */
export const BACKEND_COLUMNS = [
  'datname', 'pid', 'leader_pid', 'usename', 'application_name', 'client_addr', 'client_port', 'query_start', 'elapsed', 'state', 'query_id', 'query',
] as const;
/** `key` tells this backend and transaction from a later one with the same pid. */
export type IBackend = Record<(typeof BACKEND_COLUMNS)[number] | 'key', TCell>;

export interface IActivity {
  backends: IBackend[];
  /** Connections of other users that this one may not look into. */
  hidden: number;
}

/** A chosen CSV file. */
export interface ICsv {
  /** Names the file, as it was when it was read, to the main process. */
  id: string;
  name: string;
  encoding: string;
  delimiter: string;
  /** The first rows, with the header if there is one. */
  sample: TRow[];
  /** Including the header. */
  rows: number;
  /** Why the file cannot be imported. */
  problem: string | null;
}

/** A chosen backup file. */
export interface IBackup {
  id: string;
  name: string;
  database: string;
  createdAt: string;
  serverVersion: string;
  tables: number;
}

export interface IRestore {
  /** Name of a database to create, or null to replace what this one has. */
  database: string | null;
  /** Restore owners and grants too. */
  owners: boolean;
}

export interface ICsvImport {
  schema: string;
  table: string;
  /** Target of each CSV column; null leaves it out. */
  columns: (string | null)[];
  encoding: string;
  delimiter: string;
  header: boolean;
  emptyAsNull: boolean;
}

/** null draws a separator. `id` is what choosing the entry answers with. */
export type TMenuEntry = { id: number; label: string; enabled: boolean; submenu?: TMenuEntry[] } | null;

export interface IApi {
  getState(): Promise<IAppState>;
  saveConnection(connection: IConnection, secrets: ISecrets): Promise<IAppState>;
  duplicateConnection(id: string): Promise<IAppState>;
  deleteConnection(id: string): Promise<IAppState>;
  /** Moves before `beforeId`, or to the end of the group. */
  moveConnection(id: string, groupId: string | null, beforeId: string | null): Promise<IAppState>;
  saveGroup(group: IGroup): Promise<IAppState>;
  deleteGroup(id: string): Promise<IAppState>;
  setLanguage(language: TLanguage): Promise<IAppState>;
  setTheme(themeId: string): Promise<IAppState>;
  setUi(ui: TUiStyle): Promise<IAppState>;
  setReflection(on: boolean): Promise<IAppState>;
  setDetails(on: boolean): Promise<IAppState>;
  setPaneExtra(pane: TPane, extra: number): Promise<IAppState>;
  saveTheme(theme: ITheme): Promise<IAppState>;
  deleteTheme(id: string): Promise<IAppState>;
  saveQuery(query: ISavedQuery): Promise<IAppState>;
  deleteQuery(id: string): Promise<IAppState>;
  getHistory(connectionId: string): Promise<IHistoryItem[]>;
  getTabs(connectionId: string): Promise<TSavedTab[]>;
  saveTabs(connectionId: string, tabs: TSavedTab[]): Promise<void>;

  testConnection(connection: IConnection, secrets: ISecrets): Promise<string>;
  connect(id: string): Promise<ISessionInfo>;
  disconnect(id: string): Promise<void>;
  setWritable(id: string, writable: boolean): Promise<boolean>;

  listRelations(id: string): Promise<IRelation[]>;
  getStructure(id: string, schema: string, table: string): Promise<IStructure>;
  fetchPage(id: string, query: ITableQuery): Promise<IPage>;
  countRows(id: string, query: ITableQuery): Promise<string>;
  commitChanges(id: string, changes: IChangeSet): Promise<number>;

  runSql(id: string, tabId: string, sql: string, limit: number): Promise<IRunResult>;
  cancelSql(id: string, tabId: string): Promise<void>;
  closeEditor(id: string, tabId: string): Promise<void>;

  /** Everything the server is running, except idle connections. */
  listActivity(id: string): Promise<IActivity>;
  /** Ends the whole connection. Fails if it has moved on to another transaction. */
  killBackend(id: string, pid: string, key: string): Promise<void>;

  /** Resolves to the written path, or null when the user cancels. */
  exportTable(id: string, query: ITableQuery, format: TExportFormat): Promise<string | null>;
  exportRows(name: string, fields: IField[], rows: TRow[], format: TExportFormat): Promise<string | null>;

  /** Asks for a file, which readCsv and importCsv then use by its id. */
  openCsv(): Promise<ICsv | null>;
  readCsv(file: string, delimiter: string): Promise<ICsv>;
  /** All rows or none. Resolves to how many were added. */
  importCsv(id: string, file: string, spec: ICsvImport): Promise<number>;
  /** Rows sent so far by the running import. */
  importProgress(): Promise<number>;
  cancelImport(): Promise<void>;

  /** Asks where, then backs up the whole database. Resolves to the path, or null when the user cancels. */
  backup(id: string): Promise<string | null>;
  /** Asks for a backup file, which restore then uses by its id. */
  openBackup(): Promise<IBackup | null>;
  /** All or nothing. A new database gets its own connection. Resolves to null when the user cancels. */
  restore(id: string, file: string, options: IRestore): Promise<IAppState | null>;
  /** The table being copied by the running backup or restore. */
  backupProgress(): Promise<string>;
  cancelBackup(): Promise<void>;

  pickFile(): Promise<string | null>;
  /** A native menu at the pointer. Resolves to the index of the chosen entry. */
  showMenu(entries: TMenuEntry[]): Promise<number | null>;
  copyText(text: string): Promise<void>;
  confirm(message: string, detail: string, action: string): Promise<boolean>;
  /** Lets the window warn before it closes. */
  setUnsaved(count: number): Promise<void>;
}

export type TMenuAction =
  | 'new-query'
  | 'close-tab'
  | 'quick-open'
  | 'details'
  | 'refresh'
  | 'commit'
  | 'new-connection'
  | 'backup'
  | 'restore'
  | 'activity'
  | 'settings';
