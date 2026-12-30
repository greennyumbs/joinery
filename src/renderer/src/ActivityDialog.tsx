import { useEffect, useState, type KeyboardEvent } from 'react';
import { tr } from '../../shared/i18n';
import { BACKEND_COLUMNS, type IActivity, type IBackend, type IConnection } from '../../shared/types';
import { api, messageOf } from './api';
import { Modal } from './ui';

/** What the server is running now, for every client and not just this app. */
export function ActivityDialog({ connection, onClose }: { connection: IConnection; onClose: () => void }) {
  const [activity, setActivity] = useState<IActivity | null>(null);
  const [picked, setPicked] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [killing, setKilling] = useState(false);
  const target = activity?.backends.find((b) => b.key === picked);

  const run = async (work: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await work();
    } catch (e) {
      setError(messageOf(e));
    }
    // Also after a failed kill, which often means that the query has just ended.
    await api.listActivity(connection.id).then(setActivity, (e) => setError((earlier) => earlier ?? messageOf(e)));
    setBusy(false);
  };
  const refresh = () => run(async () => {});
  useEffect(() => void refresh(), []); // eslint-disable-line react-hooks/exhaustive-deps

  const kill = (b: IBackend) =>
    run(async () => {
      const detail =
        `${b.usename ?? ''} ${b.application_name ?? ''}\n${(b.query ?? '').slice(0, 300)}\n\n` +
        tr('Connection นี้จะถูกตัด งานใน transaction ที่ยังไม่ commit จะถูก rollback', 'This connection will be closed. Work in a transaction that is not committed will be rolled back') +
        (connection.env === 'production' ? tr('\n\nนี่คือ PRODUCTION', '\n\nThis is PRODUCTION') : '');
      if (!(await api.confirm(`Kill pid ${b.pid}?`, detail, 'Kill'))) return;
      setKilling(true);
      await api.killBackend(connection.id, b.pid!, b.key!).finally(() => setKilling(false));
    });
  const move = (e: KeyboardEvent<HTMLElement>) => {
    const row = e.target as HTMLElement;
    const next = { ArrowDown: row.nextElementSibling, ArrowUp: row.previousElementSibling }[e.key];
    if (next === undefined) return;
    e.preventDefault();
    (next as HTMLElement | null)?.focus();
  };

  return (
    <Modal title="Running Queries" wide="full" busy={killing} onClose={onClose}>
      <div className="activity">
        <table>
          <thead>
            <tr>
              {BACKEND_COLUMNS.map((c) => (
                <th key={c}>{c}</th>
              ))}
            </tr>
          </thead>
          <tbody onKeyDown={move}>
            {activity?.backends.map((b, i) => (
              // Focus selects, for a click and the arrow keys alike. Only one row is a tab stop, so Tab goes on to Kill.
              <tr key={b.key} tabIndex={(target ? b === target : i === 0) ? 0 : -1} aria-selected={b.key === picked} onFocus={() => setPicked(b.key)}>
                {BACKEND_COLUMNS.map((c) => (
                  <td key={c}>{b[c]}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
        {!activity?.backends.length && <p className="muted">{activity ? tr('ไม่มี query ที่รันอยู่', 'No queries are running') : !error && tr('กำลังโหลด…', 'Loading…')}</p>}
      </div>
      {target && <pre className="sql-preview">{target.query}</pre>}
      {error && (
        <pre className="error" role="alert">
          {error}
        </pre>
      )}
      <footer>
        <button disabled={killing} onClick={onClose}>Dismiss</button>
        <span className="muted grow">
          {activity && activity.hidden > 0 && tr(`มองไม่เห็นอีก ${activity.hidden} connection ของ user อื่น (ต้องมีสิทธิ์ pg_read_all_stats)`, `Connections of other users that you cannot see: ${activity.hidden} (needs pg_read_all_stats)`)}
        </span>
        <button disabled={busy} onClick={() => void refresh()}>
          Refresh
        </button>
        <button className="danger" disabled={busy || !target} onClick={() => void kill(target!)}>
          Kill
        </button>
      </footer>
    </Modal>
  );
}
