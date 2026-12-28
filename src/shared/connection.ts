import type { IConnection, ISecrets } from './types';

/** False for a change of name, group or colour, which can keep the open session. */
export function needsReconnect(before: IConnection, after: IConnection, secrets: ISecrets): boolean {
  const target = ({ host, port, database, user, sslMode, caPath, ssh, env }: IConnection) =>
    JSON.stringify([host, port, database, user, sslMode, caPath, env, ssh && [ssh.host, ssh.port, ssh.user, ssh.auth, ssh.keyPath]]);
  return target(before) !== target(after) || secrets.password !== undefined || secrets.ssh !== undefined;
}
