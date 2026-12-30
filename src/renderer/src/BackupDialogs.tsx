import { useEffect, useState } from 'react';
import type { IAppState, IBackup, IConnection } from '../../shared/types';
import { api, messageOf } from './api';
import { Modal } from './ui';

/** Name of the table being copied, while `running`. */
function useProgress(running: boolean): string {
  const [table, setTable] = useState('');
  useEffect(() => {
    if (!running) return setTable('');
    const timer = setInterval(() => void api.backupProgress().then(setTable), 300);
    return () => clearInterval(timer);
  }, [running]);
  return table;
}

export function BackupDialog({ connection, onClose }: { connection: IConnection; onClose: () => void }) {
  const [result, setResult] = useState<{ path?: string; error?: string } | null>(null);
  const table = useProgress(!result);
  useEffect(() => {
    api.backup(connection.id).then(
      (path) => (path ? setResult({ path }) : onClose()),
      (e) => setResult({ error: messageOf(e) }),
    );
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <Modal title={`Backup ${connection.name}`} busy={!result} onClose={onClose}>
      {result?.error ? (
        <pre className="error" role="alert">
          {result.error}
        </pre>
      ) : (
        <p aria-live="polite" className="path">
          {result ? `บันทึกแล้ว: ${result.path}` : table ? `กำลังเก็บ ${table}` : 'กำลังเริ่ม…'}
        </p>
      )}
      <footer>
        {result ? <button onClick={onClose}>Close</button> : <button onClick={() => void api.cancelBackup()}>Cancel</button>}
      </footer>
    </Modal>
  );
}

export function RestoreDialog(props: {
  connection: IConnection;
  file: IBackup;
  /** Asks before the open tabs lose pending edits. */
  confirmDiscard: () => Promise<boolean>;
  /** `created` names the new database, or is null when this one was replaced. */
  onDone: (state: IAppState, created: string | null) => void;
  onClose: () => void;
}) {
  const { connection, file } = props;
  const current = connection.database || connection.user;
  const [replace, setReplace] = useState(false);
  const [name, setName] = useState(`${file.database || current}_restore`);
  const [owners, setOwners] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [running, setRunning] = useState(false);
  const table = useProgress(running);

  const run = async () => {
    setError(null);
    if (replace && !(await props.confirmDiscard())) return;
    setRunning(true);
    try {
      const database = replace ? null : name.trim();
      const state = await api.restore(connection.id, file.id, { database, owners });
      if (state) props.onDone(state, database);
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setRunning(false);
    }
  };

  return (
    <Modal title={`Restore เข้า ${connection.name}`} busy={running} onClose={props.onClose}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void run();
        }}
      >
        <p className="path">{file.name}</p>
        <p className="muted">
          Database {file.database} มี {file.tables.toLocaleString()} tables, backup เมื่อ {file.createdAt} จาก PostgreSQL {file.serverVersion}
        </p>
        <fieldset className="restore-options" disabled={running}>
          <label className="check">
            <input type="radio" name="target" checked={!replace} onChange={() => setReplace(false)} />
            สร้าง database ใหม่
          </label>
          <input aria-label="ชื่อ database ใหม่" required={!replace} disabled={replace} value={name} onChange={(e) => setName(e.target.value)} />
          {!replace && (
            <p className="muted">
              ไม่แตะ {current} และเพิ่ม connection ของ database ใหม่ให้ สิทธิ์ CONNECT และ setting ของตัว database เองไม่ถูกคืนมาด้วย
            </p>
          )}
          <label className="check">
            <input type="radio" name="target" checked={replace} onChange={() => setReplace(true)} />
            เขียนทับ {current}
          </label>
          {replace && <p className="muted">Table ที่มีในไฟล์จะถูกลบแล้วสร้างใหม่ ส่วน table ที่ไม่มีในไฟล์จะไม่ถูกแตะ</p>}
          <label className="check">
            <input type="checkbox" checked={owners} onChange={(e) => setOwners(e.target.checked)} />
            คืน owner และสิทธิ์ (GRANT) เดิมด้วย
          </label>
          {!owners && replace && <p className="muted">Table ทั้งหมดจะเป็นของ {connection.user} และ role อื่นจะใช้ไม่ได้จนกว่าจะ GRANT ใหม่</p>}
        </fieldset>
        {error && (
          <pre className="error" role="alert">
            {error}
            {owners && /role ".*" does not exist|must be (owner|able to SET ROLE)/.test(error) &&
              '\nServer นี้ไม่มี role เดิม หรือ user นี้ไม่มีสิทธิ์ตั้ง owner ลองไม่ติ๊ก "คืน owner และสิทธิ์"'}
          </pre>
        )}
        <footer>
          <span className="muted grow path" aria-live="polite">
            {running ? (table ? `กำลังคืน ${table}` : 'กำลังเริ่ม…') : 'คืนทั้งหมดหรือไม่เปลี่ยนอะไรเลย'}
          </span>
          {running && (
            <button type="button" onClick={() => void api.cancelBackup()}>
              Cancel
            </button>
          )}
          <button className="primary" disabled={running}>
            {replace ? 'เขียนทับ…' : 'Restore'}
          </button>
        </footer>
      </form>
    </Modal>
  );
}
