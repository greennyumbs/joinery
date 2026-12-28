import type { IConnection, ISecrets, TEnv, TSslMode } from './types';

const SSL: Record<string, TSslMode> = {
  disable: 'disable',
  allow: 'disable',
  prefer: 'disable',
  require: 'require',
  // Never weaken what the URL asked for.
  'verify-ca': 'verify-full',
  'verify-full': 'verify-full',
};

const ENV: Record<string, TEnv> = {
  local: 'local',
  development: 'development',
  testing: 'staging',
  staging: 'staging',
  production: 'production',
};

export interface IParsedUrl {
  connection: Partial<IConnection>;
  secrets: ISecrets;
}

/**
 * Reads postgresql://user:password@host:port/db, and TablePlus' SSH form
 * postgresql+ssh://sshUser:sshPassword@sshHost:port/user:password@host:port/db.
 */
export function parsePgUrl(input: string): IParsedUrl | null {
  try {
    const url = new URL(input.trim());
    const scheme = /^postgres(?:ql)?(\+ssh)?:$/.exec(url.protocol);
    if (!scheme || !url.hostname) return null;
    if (!scheme[1]) return database(url);

    // What follows the SSH host is a complete database URL without its scheme.
    const inner = database(new URL(`postgresql://${url.pathname.slice(1)}${url.search}`));
    if (!inner.connection.host || !url.username) return null;
    const password = decodeURIComponent(url.password);
    inner.connection.ssh = {
      host: host(url),
      port: Number(url.port) || 22,
      user: decodeURIComponent(url.username),
      auth: url.searchParams.get('usePrivateKey') === 'true' ? 'key' : password ? 'password' : 'agent',
    };
    if (password) inner.secrets.ssh = password;
    return inner;
  } catch {
    return null;
  }
}

const host = (url: URL) => url.hostname.replace(/^\[|\]$/g, '');

function database(url: URL): IParsedUrl {
  const param = (name: string) => url.searchParams.get(name) ?? '';
  const connection: Partial<IConnection> = {
    host: host(url),
    port: Number(url.port) || 5432,
    user: decodeURIComponent(url.username),
    database: decodeURIComponent(url.pathname.slice(1)),
  };
  // TablePlus' tLSMode=0 means "preferred". Encrypting is the safe reading: a server without SSL says so.
  const ssl = SSL[param('sslmode')] ?? (param('tLSMode') ? 'require' : undefined);
  if (ssl) connection.sslMode = ssl;
  if (param('name')) connection.name = param('name');
  const env = Object.hasOwn(ENV, param('env')) ? ENV[param('env')] : undefined;
  if (env) connection.env = env;
  if (/^[0-9a-f]{6}$/i.test(param('statusColor'))) connection.color = `#${param('statusColor').toLowerCase()}`;
  const password = decodeURIComponent(url.password);
  return { connection, secrets: password ? { password } : {} };
}
