import { join } from 'node:path';
import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, safeStorage, type MenuItemConstructorOptions } from 'electron';
import { setLang, tr } from '../shared/i18n';
import { needsReconnect } from '../shared/connection';
import { exporter } from '../shared/export';
import type { IApi, TExportFormat, TMenuAction, TMenuEntry } from '../shared/types';
import { Backups } from './backup';
import { CsvFiles } from './csv';
import { Database, toError, writeFileSafely } from './db';
import { Store } from './store';

// Joinery was first called PG Client. The data folder and the Keychain entry that encrypts
// the saved passwords keep the old name, or an update would lose both. Electron takes the entry's
// name from the app's name while it starts, so the real name comes back once it is ready.
// A dev build has its own of each.
const title = app.name;
const storage = app.isPackaged ? 'PG Client' : 'PG Client Dev';
app.setName(storage);
if (!app.commandLine.hasSwitch('user-data-dir')) app.setPath('userData', join(app.getPath('appData'), storage));
// Two instances would overwrite each other's state file.
if (!app.requestSingleInstanceLock()) app.exit();

let win: BrowserWindow | null = null;
let unsaved = 0;

async function confirm(message: string, detail: string, action: string): Promise<boolean> {
  const options = { type: 'warning' as const, message, detail, buttons: [action, tr('ยกเลิก', 'Cancel')], defaultId: 1, cancelId: 1 };
  const { response } = await (win ? dialog.showMessageBox(win, options) : dialog.showMessageBox(options));
  return response === 0;
}

async function askSavePath(name: string, format: TExportFormat | 'dump'): Promise<string | null> {
  const { filePath } = await dialog.showSaveDialog(win!, { defaultPath: `${name.replace(/[/\\:]/g, '_')}.${format}` });
  return filePath || null;
}

function showMenu(entries: TMenuEntry[]): Promise<number | null> {
  return new Promise((resolve) => {
    const build = (entry: TMenuEntry): MenuItemConstructorOptions => {
      if (!entry) return { type: 'separator' };
      const { id, enabled, submenu } = entry;
      // A single & would be read as a mnemonic.
      const label = entry.label.replaceAll('&', '&&');
      return submenu ? { label, enabled, submenu: submenu.map(build) } : { label, enabled, click: () => resolve(id) };
    };
    // Closing may be reported before the click that caused it.
    Menu.buildFromTemplate(entries.map(build)).popup({ window: win!, callback: () => setTimeout(resolve, 200, null) });
  });
}

function createApi(store: Store, db: Database, backups: Backups): IApi {
  const csv = new CsvFiles();
  return {
    getState: async () => store.state(),
    saveConnection: async (connection, secrets) => {
      const before = store.state().connections.find((c) => c.id === connection.id);
      const state = store.saveConnection(connection, secrets);
      if (before && needsReconnect(before, connection, secrets)) await db.disconnect(connection.id);
      return state;
    },
    duplicateConnection: async (id) => store.duplicateConnection(id),
    deleteConnection: async (id) => {
      await db.disconnect(id);
      return store.deleteConnection(id);
    },
    moveConnection: async (id, groupId, beforeId) => store.moveConnection(id, groupId, beforeId),
    saveGroup: async (group) => store.saveGroup(group),
    deleteGroup: async (id) => store.deleteGroup(id),
    setLanguage: async (language) => {
      const state = store.setLanguage(language);
      setLang(language);
      return state;
    },
    setTheme: async (id) => store.setTheme(id),
    setUi: async (ui) => store.setUi(ui),
    setReflection: async (on) => store.setReflection(on),
    setDetails: async (on) => store.setDetails(on),
    setPaneExtra: async (pane, extra) => store.setPaneExtra(pane, extra),
    saveTheme: async (theme) => store.saveTheme(theme),
    deleteTheme: async (id) => store.deleteTheme(id),
    saveQuery: async (query) => store.saveQuery(query),
    deleteQuery: async (id) => store.deleteQuery(id),
    getHistory: async (id) => store.history(id),
    getTabs: async (id) => store.tabs(id),
    saveTabs: async (id, tabs) => store.saveTabs(id, tabs),

    testConnection: (connection, secrets) => db.test(connection, store.secrets(connection.id, secrets)),
    connect: (id) => db.connect(id),
    disconnect: (id) => db.disconnect(id),
    setWritable: async (id, writable) => {
      const { env, name } = store.connection(id);
      if (writable && env === 'production') {
        const detail = tr('หลังปลดล็อก การแก้ข้อมูลและ SQL ทุกคำสั่งจะเขียนลง production จริง', 'Once unlocked, every edit and SQL statement writes to the real production database');
        if (!(await confirm(tr(`ปลดล็อกการเขียนของ "${name}"?`, `Unlock writing to "${name}"?`), detail, tr('ปลดล็อก', 'Unlock')))) return false;
      }
      if (!writable && (await db.openTransactions(id))) {
        const detail = tr('มี transaction หรือ query ที่ยังไม่จบ ถ้าล็อกตอนนี้จะถูก rollback', 'A transaction or query is not finished. Locking now will roll it back');
        if (!(await confirm(tr(`ล็อก "${name}"?`, `Lock "${name}"?`), detail, tr('ล็อกและ rollback', 'Lock and Roll Back')))) return true;
      }
      await db.setWritable(id, writable);
      // Read it back: another click may have changed it while this one waited.
      return db.isWritable(id);
    },

    listRelations: (id) => db.listRelations(id),
    getStructure: (id, schema, table) => db.structure(id, schema, table),
    fetchPage: (id, query) => db.fetchPage(id, query),
    countRows: (id, query) => db.countRows(id, query),
    commitChanges: (id, changes) => db.commit(id, changes),

    runSql: async (id, tabId, sql, limit) => {
      const at = Date.now();
      const result = await db.run(id, tabId, sql, limit);
      try {
        store.addHistory({ connectionId: id, sql, at, ms: Date.now() - at, ok: !result.error });
      } catch (e) {
        // The SQL already ran; losing its result over a history write would invite a second run.
        console.error('history not saved', e);
      }
      return result;
    },
    cancelSql: (id, tabId) => db.cancel(id, tabId),
    closeEditor: (id, tabId) => db.closeEditor(id, tabId),

    listActivity: (id) => db.listActivity(id),
    killBackend: (id, pid, key) => db.killBackend(id, pid, key),

    exportTable: async (id, query, format) => {
      const path = await askSavePath(query.table, format);
      if (path) await db.exportTable(id, query, format, path);
      return path;
    },
    exportRows: async (name, fields, rows, format) => {
      const path = await askSavePath(name, format);
      if (path) {
        const { head, chunk, tail } = exporter(fields, format);
        await writeFileSafely(path, (write) => write(head + chunk(rows) + tail));
      }
      return path;
    },

    openCsv: async () => {
      const filters = [{ name: 'CSV', extensions: ['csv', 'tsv', 'txt'] }];
      const { filePaths } = await dialog.showOpenDialog(win!, { properties: ['openFile'], filters });
      return filePaths[0] ? csv.open(filePaths[0]) : null;
    },
    readCsv: (file, delimiter) => csv.reopen(file, delimiter),
    importCsv: (id, file, spec) => db.importCsv(id, csv.get(file), spec),
    importProgress: async () => db.importProgress(),
    cancelImport: async () => db.cancelImport(),

    backup: async (id) => {
      const { database, user } = store.connection(id);
      // Local time, sortable, and without the colons that file names cannot hold.
      const at = new Date().toLocaleString('sv').replace(' ', '-').replaceAll(':', '').slice(0, -2);
      const path = await askSavePath(`${database || user}-${at}`, 'dump');
      if (path) await backups.backup(id, path);
      return path;
    },
    openBackup: async () => {
      const { filePaths } = await dialog.showOpenDialog(win!, { properties: ['openFile'] });
      return filePaths[0] ? backups.open(filePaths[0]) : null;
    },
    restore: async (id, file, options) => {
      const { name, database, user, env } = store.connection(id);
      if (options.database === null) {
        const detail =
          tr(
            'ทุก table ที่มีในไฟล์ backup จะถูกลบแล้วสร้างใหม่ ข้อมูลที่เพิ่มหรือแก้หลังวันที่ backup จะหายและกู้คืนไม่ได้\n\nถ้ายังไม่แน่ใจ ให้ backup ของปัจจุบันไว้ก่อน',
            'Every table in the backup file will be dropped and created again. Data added or changed since the backup will be lost and cannot be recovered\n\nIf you are not sure, back up the current database first',
          ) + (env === 'production' ? tr('\n\nนี่คือ PRODUCTION', '\n\nThis is PRODUCTION') : '');
        if (!(await confirm(tr(`เขียนทับ "${database || user}" ของ "${name}"?`, `Replace "${database || user}" on "${name}"?`), detail, tr('เขียนทับ', 'Replace')))) return null;
      }
      await backups.restore(id, file, options);
      if (options.database === null) return store.state();
      return store.duplicateConnection(id, { name: `${name} (${options.database})`, database: options.database });
    },
    backupProgress: async () => backups.progress(),
    cancelBackup: async () => backups.cancel(),

    pickFile: async () => {
      const options = { properties: ['openFile' as const, 'showHiddenFiles' as const], defaultPath: join(app.getPath('home'), '.ssh') };
      return (await dialog.showOpenDialog(win!, options)).filePaths[0] ?? null;
    },
    showMenu,
    copyText: async (text) => clipboard.writeText(text),
    confirm,
    setUnsaved: async (count) => {
      unsaved = count;
      win?.setDocumentEdited(count > 0);
    },
  };
}

function buildMenu() {
  const item = (label: string, accelerator: string | undefined, action: TMenuAction): MenuItemConstructorOptions => ({
    label,
    accelerator,
    click: () => win?.webContents.send('menu', action),
  });
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      {
        label: app.name,
        submenu: [
          { role: 'about' },
          { type: 'separator' },
          item('Settings…', 'CmdOrCtrl+,', 'settings'),
          { type: 'separator' },
          { role: 'services' },
          { type: 'separator' },
          { role: 'hide' },
          { role: 'hideOthers' },
          { role: 'unhide' },
          { type: 'separator' },
          { role: 'quit' },
        ],
      },
      {
        label: 'File',
        submenu: [
          item('New Connection', 'CmdOrCtrl+N', 'new-connection'),
          item('New Query', 'CmdOrCtrl+T', 'new-query'),
          item('Open Table…', 'CmdOrCtrl+P', 'quick-open'),
          { type: 'separator' },
          item('Commit Changes', 'CmdOrCtrl+S', 'commit'),
          item('Refresh', 'CmdOrCtrl+R', 'refresh'),
          { type: 'separator' },
          item('Backup Database…', undefined, 'backup'),
          item('Restore Database…', undefined, 'restore'),
          { type: 'separator' },
          item('Close Tab', 'CmdOrCtrl+W', 'close-tab'),
        ],
      },
      { role: 'editMenu' },
      {
        label: 'View',
        submenu: [
          { role: 'resetZoom' },
          { role: 'zoomIn' },
          { role: 'zoomOut' },
          { role: 'togglefullscreen' },
          { type: 'separator' },
          item('Row Details', 'Alt+CmdOrCtrl+0', 'details'),
          item('Running Queries…', 'CmdOrCtrl+.', 'activity'),
          ...(app.isPackaged ? [] : [{ role: 'toggleDevTools' as const }]),
        ],
      },
      { label: 'Window', submenu: [{ role: 'minimize' }, { role: 'zoom' }, { role: 'front' }] },
    ]),
  );
}

function createWindow(backups: Backups) {
  unsaved = 0;
  const window = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 820,
    minHeight: 520,
    titleBarStyle: 'hiddenInset',
    webPreferences: {
      preload: join(import.meta.dirname, '../preload/index.cjs'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  win = window;
  let closing = false;
  window.on('close', (event) => {
    if (closing || !(unsaved || backups.isRunning())) return;
    event.preventDefault();
    const reasons = [
      ...(backups.isRunning() ? [tr('Backup หรือ restore ยังไม่จบ และจะถูกยกเลิก', 'A backup or restore is not finished and will be cancelled')] : []),
      ...(unsaved ? [tr(`มี ${unsaved} รายการที่ยังไม่ commit (การแก้ข้อมูล หรือ transaction ที่เปิดค้าง)`, `Not committed yet: ${unsaved} (edits or open transactions)`)] : []),
    ];
    void confirm(tr('ปิดโดยไม่บันทึก?', 'Close without saving?'), reasons.join('\n'), tr('ปิดและทิ้ง', 'Close and Discard')).then(async (ok) => {
      if (!ok) return;
      // Removes the half-made file or database, unless the server no longer answers.
      await Promise.race([backups.stop(), new Promise((resolve) => setTimeout(resolve, 20_000))]);
      closing = true;
      window.close();
    });
  });
  window.on('closed', () => (win = null));
  // Database content is shown in this window; it must never be able to open or load a page.
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event) => event.preventDefault());

  const devUrl = process.env.ELECTRON_RENDERER_URL;
  if (devUrl && !app.isPackaged) void window.loadURL(devUrl);
  else void window.loadFile(join(import.meta.dirname, '../renderer/index.html'));
}

void app.whenReady().then(() => {
  app.setName(title);
  const store = new Store(app.getPath('userData'), {
    encrypt: (text) => {
      if (!safeStorage.isEncryptionAvailable()) throw new Error(tr('เข้าถึง Keychain ไม่ได้ จึงไม่บันทึก password', 'Cannot access the Keychain, so the password was not saved'));
      return safeStorage.encryptString(text).toString('base64');
    },
    decrypt: (data) => {
      try {
        return safeStorage.decryptString(Buffer.from(data, 'base64'));
      } catch {
        throw new Error(tr('ถอดรหัส password ที่บันทึกไว้ไม่ได้ ให้แก้ connection แล้วใส่ password ใหม่', 'Cannot decrypt the saved password. Edit the connection and enter it again'));
      }
    },
  });
  setLang(store.state().language);
  const db = new Database({
    connection: (id) => store.connection(id),
    secrets: (id) => store.secrets(id),
    verifyHost: async (host, fingerprint) => {
      const known = store.sshHost(host);
      if (known === fingerprint) return true;
      const ok = known
        ? await confirm(
            tr(`SSH host key ของ ${host} เปลี่ยนไป`, `The SSH host key of ${host} has changed`),
            tr(`อาจมีคนดักการเชื่อมต่ออยู่ เชื่อต่อเมื่อรู้ว่า server เปลี่ยน key จริง\n\nเดิม: ${known}\nใหม่: ${fingerprint}`, `Someone may be intercepting the connection. Trust it only if you know that the server changed its key\n\nOld: ${known}\nNew: ${fingerprint}`),
            tr('เชื่อ key ใหม่', 'Trust New Key'),
          )
        : await confirm(tr(`เชื่อ SSH server ${host}?`, `Trust the SSH server ${host}?`), tr(`ต่อครั้งแรก เทียบ fingerprint กับ server ก่อน:\n\n${fingerprint}`, `This is the first connection. Compare the fingerprint with the server first:\n\n${fingerprint}`), tr('เชื่อ', 'Trust'));
      if (ok) store.trustSshHost(host, fingerprint);
      return ok;
    },
  });
  const backups = new Backups(db);
  const api = createApi(store, db, backups) as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
  // Errors travel as data: Electron would otherwise keep only the message.
  ipcMain.handle('api', async (event, method: string, args: unknown[]) => {
    if (event.senderFrame !== win?.webContents.mainFrame || !Object.hasOwn(api, method)) {
      return { error: { message: 'Forbidden' } };
    }
    try {
      return { value: await api[method](...args) };
    } catch (e) {
      return { error: toError(e) };
    }
  });
  app.on('will-quit', store.flush);
  buildMenu();
  createWindow(backups);
  app.on('activate', () => {
    if (!win) createWindow(backups);
  });
  app.on('second-instance', () => win?.focus());
});

app.on('window-all-closed', () => {
  // One window holds everything, so closing it ends the app and its connections.
  app.quit();
});
