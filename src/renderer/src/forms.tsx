import { IconX } from '@tabler/icons-react';
import { useRef, useState, type FormEvent } from 'react';
import { LANGUAGES, tr } from '../../shared/i18n';
import { needsReconnect } from '../../shared/connection';
import type { IAppState, IConnection, IGroup, ISecrets, ISshConfig, ITheme, TEnv, TLanguage, TSslMode } from '../../shared/types';
import { parsePgUrl } from '../../shared/url';
import { api, messageOf } from './api';
import { presets } from './theme';
import { Modal } from './ui';

const ENV_COLOR: Record<TEnv, string> = { local: '#2e9e62', development: '#2a9d9d', staging: '#3d7fd6', production: '#d98a00' };

const colors = (): Record<string, string> => ({
  [tr('แดง', 'Red')]: '#dc4545',
  [tr('ส้ม', 'Orange')]: '#e2621b',
  [tr('อำพัน', 'Amber')]: ENV_COLOR.production,
  [tr('เขียวมะนาว', 'Lime')]: '#7c9f22',
  [tr('เขียว', 'Green')]: ENV_COLOR.local,
  [tr('เขียวน้ำทะเล', 'Teal')]: ENV_COLOR.development,
  [tr('ฟ้า', 'Blue')]: ENV_COLOR.staging,
  [tr('คราม', 'Indigo')]: '#5b5bd6',
  [tr('ม่วง', 'Purple')]: '#8e4ec6',
  [tr('ชมพู', 'Pink')]: '#d6409f',
  [tr('น้ำตาล', 'Brown')]: '#9c6b4e',
  [tr('เทา', 'Grey')]: '#7b8190',
});

export const newConnection = (groupId: string | null = null): IConnection => ({
  id: crypto.randomUUID(),
  name: '',
  groupId,
  env: 'local',
  color: ENV_COLOR.local,
  host: 'localhost',
  port: 5432,
  database: '',
  user: 'postgres',
  sslMode: 'disable',
});

export function ConnectionForm(props: {
  initial: IConnection;
  isNew: boolean;
  groups: IGroup[];
  /** Asks before the open session is dropped. */
  confirmDisconnect: () => Promise<boolean>;
  onDone: (state: IAppState, disconnected: boolean) => void;
  onClose: () => void;
}) {
  const [conn, setConn] = useState(props.initial);
  const [secrets, setSecrets] = useState<ISecrets>({});
  const [url, setUrl] = useState('');
  /** A group typed here; it is created when the connection is saved. */
  const [newGroup, setNewGroup] = useState<IGroup | null>(null);
  const [status, setStatus] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const set = (patch: Partial<IConnection>) => setConn((c) => ({ ...c, ...patch }));
  const setSsh = (patch: Partial<ISshConfig>) => setConn((c) => ({ ...c, ssh: { ...c.ssh!, ...patch } }));
  const keep = props.isNew ? '' : tr('เว้นว่าง = ใช้ค่าที่บันทึกไว้', 'Leave empty to keep the saved one');

  /** Fills the form, then clears the field so the password is not left readable on screen. */
  const applyUrl = (text: string): boolean => {
    if (!text.trim()) return false;
    const parsed = parsePgUrl(text);
    if (!parsed) {
      setStatus({ ok: false, text: tr('อ่าน URL นี้ไม่ได้ ถ้า password มี @ / ? # ต้อง encode ก่อน เช่น @ เป็น %40', 'Cannot read this URL. If the password has @ / ? # in it, encode them first, such as @ as %40') });
      return false;
    }
    const { env } = parsed.connection;
    set({ ...(env && { color: ENV_COLOR[env] }), ...parsed.connection });
    setSecrets((s) => ({ ...s, ...parsed.secrets }));
    setUrl('');
    setStatus(
      parsed.connection.ssh?.auth === 'key'
        ? { ok: true, text: tr('เติมจาก URL แล้ว เหลือเลือกไฟล์ private key เพราะ URL ไม่มี path มาด้วย', 'Filled in from the URL. Now choose the private key file, as the URL does not say where it is') }
        : { ok: true, text: tr('เติมจาก URL แล้ว', 'Filled in from the URL') },
    );
    return true;
  };

  const guard = async (work: () => Promise<void>) => {
    setBusy(true);
    setStatus(null);
    try {
      await work();
    } catch (e) {
      setStatus({ ok: false, text: messageOf(e) });
    } finally {
      setBusy(false);
    }
  };
  const clean = (): IConnection => ({ ...conn, name: conn.name.trim() || conn.database || conn.host });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    void guard(async () => {
      const reconnect = needsReconnect(props.initial, clean(), secrets);
      if (reconnect && !(await props.confirmDisconnect())) return;
      const saved = clean();
      if (newGroup) {
        const name = newGroup.name.trim();
        const group = props.groups.find((g) => g.name === name) ?? { ...newGroup, name };
        if (group.id === newGroup.id) await api.saveGroup(group);
        saved.groupId = group.id;
      }
      props.onDone(await api.saveConnection(saved, secrets), reconnect);
    });
  };

  return (
    <Modal title={props.isNew ? 'New connection' : 'Edit connection'} onClose={props.onClose}>
      <form onSubmit={submit} className="fields">
        <label className="full">
          Connection URL
          <input
            value={url}
            placeholder={tr('วาง postgresql:// หรือ postgresql+ssh:// แล้วเติมให้', 'Paste postgresql:// or postgresql+ssh:// to fill in the form')}
            onChange={(e) => {
              setUrl(e.target.value);
              setStatus(null);
            }}
            onPaste={(e) => {
              if (applyUrl(e.clipboardData.getData('text/plain'))) e.preventDefault();
            }}
            onBlur={() => applyUrl(url)}
            onKeyDown={(e) => {
              if (e.key !== 'Enter' || e.nativeEvent.isComposing) return;
              e.preventDefault();
              applyUrl(url);
            }}
          />
        </label>
        <label className="full">
          {tr('ชื่อ', 'Name')}
          <input autoFocus value={conn.name} onChange={(e) => set({ name: e.target.value })} />
        </label>
        {newGroup ? (
          <div className="file">
            <label>
              {tr('Group ใหม่', 'New group')}
              <input
                autoFocus
                required
                pattern=".*\S.*"
                title={tr('ใส่ชื่อ group', 'Enter a group name')}
                value={newGroup.name}
                onChange={(e) => setNewGroup({ ...newGroup, name: e.target.value })}
              />
            </label>
            <button type="button" className="icon" aria-label={tr('กลับไปเลือก group เดิม', 'Back to the existing groups')} title={tr('กลับไปเลือก group เดิม', 'Back to the existing groups')} onClick={() => setNewGroup(null)}>
              <IconX size={14} />
            </button>
          </div>
        ) : (
          <label>
            Group
            <select
              value={conn.groupId ?? ''}
              onChange={(e) => (e.target.value === 'new' ? setNewGroup({ id: crypto.randomUUID(), name: '' }) : set({ groupId: e.target.value || null }))}
            >
              <option value="">{tr('ไม่มี', 'None')}</option>
              {props.groups.map((g) => (
                <option key={g.id} value={g.id}>
                  {g.name}
                </option>
              ))}
              <option value="new">{tr('+ สร้าง group ใหม่…', '+ New group…')}</option>
            </select>
          </label>
        )}
        <label>
          Environment
          <select
            value={conn.env}
            onChange={(e) => {
              const env = e.target.value as TEnv;
              set({ env, ...(conn.color === ENV_COLOR[conn.env] && { color: ENV_COLOR[env] }) });
            }}
          >
            <option>local</option>
            <option>development</option>
            <option>staging</option>
            <option>production</option>
          </select>
        </label>
        <ColorTray label={tr('สี', 'Color')} value={conn.color} onChange={(color) => set({ color })} />
        <label>
          Host
          <input required value={conn.host} onChange={(e) => set({ host: e.target.value.trim() })} />
        </label>
        <label>
          Port
          <input type="number" required min={1} max={65535} value={conn.port || ''} onChange={(e) => set({ port: Number(e.target.value) })} />
        </label>
        <label>
          User
          <input required value={conn.user} onChange={(e) => set({ user: e.target.value })} />
        </label>
        <label>
          Password
          <input
            type="password"
            placeholder={keep}
            value={secrets.password ?? ''}
            onChange={(e) => setSecrets((s) => ({ ...s, password: e.target.value || undefined }))}
          />
        </label>
        <label>
          Database
          <input value={conn.database} placeholder={conn.user} onChange={(e) => set({ database: e.target.value })} />
        </label>
        <label>
          SSL
          <select value={conn.sslMode} onChange={(e) => set({ sslMode: e.target.value as TSslMode })}>
            <option value="disable">disable</option>
            <option value="require">{tr('require (ไม่ตรวจ certificate)', 'require (certificate not checked)')}</option>
            <option value="verify-full">verify-full</option>
          </select>
        </label>
        {conn.sslMode === 'verify-full' && (
          <FileField label={tr('CA certificate (ถ้ามี)', 'CA certificate (optional)')} value={conn.caPath} onChange={(caPath) => set({ caPath })} />
        )}
        <label className="check full">
          <input
            type="checkbox"
            checked={!!conn.ssh}
            onChange={(e) => set({ ssh: e.target.checked ? { host: '', port: 22, user: '', auth: 'agent' } : undefined })}
          />
          {tr('ต่อผ่าน SSH tunnel', 'Connect through an SSH tunnel')}
        </label>
        {conn.ssh && (
          <>
            <label>
              SSH host
              <input required value={conn.ssh.host} onChange={(e) => setSsh({ host: e.target.value.trim() })} />
            </label>
            <label>
              SSH port
              <input type="number" required min={1} max={65535} value={conn.ssh.port || ''} onChange={(e) => setSsh({ port: Number(e.target.value) })} />
            </label>
            <label>
              SSH user
              <input required value={conn.ssh.user} onChange={(e) => setSsh({ user: e.target.value })} />
            </label>
            <label>
              {tr('Login ด้วย', 'Log in with')}
              <select value={conn.ssh.auth} onChange={(e) => setSsh({ auth: e.target.value as ISshConfig['auth'] })}>
                <option value="agent">SSH agent</option>
                <option value="key">Private key</option>
                <option value="password">Password</option>
              </select>
            </label>
            {conn.ssh.auth === 'key' && (
              <FileField required label="Private key" value={conn.ssh.keyPath} onChange={(keyPath) => setSsh({ keyPath })} />
            )}
            {conn.ssh.auth !== 'agent' && (
              <label className="full">
                {conn.ssh.auth === 'key' ? tr('Passphrase (ถ้ามี)', 'Passphrase (optional)') : 'SSH password'}
                <input
                  type="password"
                  placeholder={keep}
                  value={secrets.ssh ?? ''}
                  onChange={(e) => setSecrets((s) => ({ ...s, ssh: e.target.value || undefined }))}
                />
              </label>
            )}
          </>
        )}
        <pre className={`full ${status?.ok ? 'success' : 'error'}`} role="status" hidden={!status}>
          {status?.text}
        </pre>
        <footer className="full">
          {!props.isNew && (
            <>
              <button type="button" onClick={() => void guard(async () => props.onDone(await api.duplicateConnection(conn.id), false))}>
                Duplicate
              </button>
              <button
                type="button"
                className="danger"
                onClick={() =>
                  void guard(async () => {
                    const detail = tr('ลบ connection, password และ history ของมันออกจากเครื่องนี้ ไม่กระทบ database', 'Removes the connection, its password and its history from this Mac. The database is not affected');
                    if ((await props.confirmDisconnect()) && (await api.confirm(tr(`ลบ "${props.initial.name}"?`, `Delete "${props.initial.name}"?`), detail, tr('ลบ', 'Delete')))) {
                      props.onDone(await api.deleteConnection(conn.id), true);
                    }
                  })
                }
              >
                Delete
              </button>
            </>
          )}
          <span className="grow" />
          <button
            type="button"
            disabled={busy}
            onClick={(e) =>
              e.currentTarget.form!.reportValidity() &&
              void guard(async () => {
                const version = await api.testConnection(clean(), secrets);
                setStatus({ ok: true, text: tr(`ต่อได้ PostgreSQL ${version}`, `Connected to PostgreSQL ${version}`) });
              })
            }
          >
            Test
          </button>
          <button className="primary" disabled={busy}>
            Save
          </button>
        </footer>
      </form>
    </Modal>
  );
}

/** With `custom` the last swatch opens a colour picker. */
function ColorTray({ label, value, custom, onChange }: { label: string; value: string; custom?: boolean; onChange: (color: string) => void }) {
  // A colour that is not in the tray (picked, pasted in a URL, from an older version) stays on offer after another one is tried.
  const other = useRef<string>(undefined);
  const tray = colors();
  if (!Object.values(tray).includes(value)) other.current = value;
  return (
    <fieldset className="full colors">
      <legend>{label}</legend>
      {Object.entries({ ...tray, ...(!custom && other.current && { [tr('สีเดิม', 'Original color')]: other.current }) }).map(([name, color]) => (
        <input key={name} type="radio" name="color" aria-label={name} title={name} style={{ background: color }} checked={color === value} onChange={() => onChange(color)} />
      ))}
      {custom && (
        <input
          type="color"
          aria-label={tr('เลือกสีเอง', 'Choose your own color')}
          title={tr('เลือกสีเอง', 'Choose your own color')}
          className={`${other.current ? 'set' : ''} ${other.current === value ? 'on' : ''}`}
          value={other.current ?? value}
          // Picking the same colour again sends no change event, so the click itself selects it.
          onClick={() => other.current && onChange(other.current)}
          onChange={(e) => onChange(e.target.value)}
        />
      )}
    </fieldset>
  );
}

function FileField(props: { label: string; required?: boolean; value?: string; onChange: (path: string | undefined) => void }) {
  return (
    <div className="full file">
      <label>
        {props.label}
        <input required={props.required} value={props.value ?? ''} placeholder="~/.ssh/id_ed25519" onChange={(e) => props.onChange(e.target.value || undefined)} />
      </label>
      <button type="button" onClick={() => void api.pickFile().then((path) => path && props.onChange(path))}>
        {tr('เลือกไฟล์', 'Choose File')}
      </button>
    </div>
  );
}

export function GroupForm(props: {
  group: IGroup | null;
  onDone: (state: IAppState) => void;
  onClose: () => void;
}) {
  const [name, setName] = useState(props.group?.name ?? '');
  return (
    <Modal title={props.group ? 'Edit group' : 'New group'} onClose={props.onClose}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (!name.trim()) return;
          void api.saveGroup({ ...props.group, id: props.group?.id ?? crypto.randomUUID(), name: name.trim() }).then(props.onDone);
        }}
      >
        <label>
          {tr('ชื่อ group', 'Group name')}
          <input autoFocus required value={name} onChange={(e) => setName(e.target.value)} />
        </label>
        <footer>
          {props.group && (
            <button type="button" className="danger" onClick={() => void api.deleteGroup(props.group!.id).then(props.onDone)}>
              {tr('ลบ group (เก็บ connection ไว้)', 'Delete Group (Keeps Connections)')}
            </button>
          )}
          <span className="grow" />
          <button className="primary">Save</button>
        </footer>
      </form>
    </Modal>
  );
}

export function SettingsDialog(props: { state: IAppState; onChange: (state: IAppState) => void; onClose: () => void }) {
  const { themeId, themes } = props.state;
  const [draft, setDraft] = useState<Omit<ITheme, 'id'>>({ name: '', mode: 'dark', accent: '#d6409f' });
  const option = (theme: ITheme, custom: boolean) => (
    <div key={theme.id} className="theme">
      <button aria-pressed={themeId === theme.id} onClick={() => void api.setTheme(theme.id).then(props.onChange)}>
        <i className="swatch" style={{ background: `linear-gradient(135deg, ${theme.mode === 'dark' ? '#141212' : '#fff'} 50%, ${theme.accent} 50%)` }} />
        {theme.name}
      </button>
      {custom && (
        <button aria-label={tr(`ลบ ${theme.name}`, `Delete ${theme.name}`)} onClick={() => void api.deleteTheme(theme.id).then(props.onChange)}>
          {tr('ลบ', 'Delete')}
        </button>
      )}
    </div>
  );
  return (
    <Modal title={tr('ตั้งค่า', 'Settings')} onClose={props.onClose}>
      <label className="setting">
        {tr('ภาษา', 'Language')}
        <select value={props.state.language} onChange={(e) => void api.setLanguage(e.target.value as TLanguage).then(props.onChange)}>
          {Object.entries(LANGUAGES).map(([id, name]) => (
            <option key={id} value={id}>
              {name}
            </option>
          ))}
        </select>
      </label>
      <h3>Theme</h3>
      <div className="uis" role="group" aria-label={tr('รูปแบบ UI', 'UI style')}>
        {(['glass', 'classic'] as const).map((ui) => (
          <button key={ui} aria-pressed={props.state.ui === ui} onClick={() => void api.setUi(ui).then(props.onChange)}>
            <i className={`ui-preview ${ui}`} aria-hidden>
              <i />
              <i />
              <i />
            </i>
            {ui === 'glass' ? 'Glass' : 'Classic'}
          </button>
        ))}
      </div>
      {props.state.ui === 'glass' && (
        <label className="check reflection">
          <input type="checkbox" checked={props.state.reflection} onChange={(e) => void api.setReflection(e.target.checked).then(props.onChange)} />
          {tr('แสงเงาพาดเฉียง', 'Diagonal reflection')}
        </label>
      )}
      <div className="themes">
        <div className="theme">
          <button aria-pressed={themeId === 'system'} onClick={() => void api.setTheme('system').then(props.onChange)}>
            <i className="swatch" style={{ background: 'linear-gradient(135deg, #fff 50%, #141212 50%)' }} />
            {tr('ตามระบบ', 'Same as system')}
          </button>
        </div>
        {presets().map((t) => option(t, false))}
        {themes.map((t) => option(t, true))}
      </div>
      <form
        className="fields"
        onSubmit={(e) => {
          e.preventDefault();
          void api.saveTheme({ ...draft, name: draft.name.trim() || draft.accent, id: crypto.randomUUID() }).then(props.onChange);
        }}
      >
        <label>
          {tr('ชื่อ theme ใหม่', 'New theme name')}
          <input value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
        </label>
        <label>
          {tr('พื้นหลัง', 'Background')}
          <select value={draft.mode} onChange={(e) => setDraft({ ...draft, mode: e.target.value as ITheme['mode'] })}>
            <option value="light">{tr('ขาว', 'White')}</option>
            <option value="dark">{tr('ดำ', 'Black')}</option>
          </select>
        </label>
        <ColorTray custom label={tr('สีหลัก', 'Accent color')} value={draft.accent} onChange={(accent) => setDraft({ ...draft, accent })} />
        <footer className="full">
          <span className="grow" />
          <button className="primary">{tr('บันทึกและใช้', 'Save and Use')}</button>
        </footer>
      </form>
    </Modal>
  );
}
