import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, type AddressInfo, type Socket } from 'node:net';
import { homedir } from 'node:os';
import ssh2 from 'ssh2';
import { tr } from '../shared/i18n';
import type { ISshConfig } from '../shared/types';

export type TVerifyHost = (host: string, fingerprint: string) => Promise<boolean>;

export interface ITunnel {
  port: number;
  close(): void;
  onClose(listener: () => void): void;
  /** Why the last forward failed; Postgres only sees a dropped socket. */
  lastError(): string | undefined;
}

export const expandHome = (path: string) => path.replace(/^~(?=\/)/, homedir());

const sha256 = (key: Buffer) => `SHA256:${createHash('sha256').update(key).digest('base64').replace(/=+$/, '')}`;

/** Says what was offered, since the server never says why it refused. */
function refused(ssh: ISshConfig, secret: string | undefined): string {
  const who = tr(`SSH: ${ssh.host} ไม่ให้ user "${ssh.user}" login`, `SSH: ${ssh.host} refused to log in user "${ssh.user}"`);
  if (ssh.auth === 'password') return tr(`${who} ด้วย password นี้ (บาง server รับแค่ private key)`, `${who} with this password (some servers accept only a private key)`);
  if (ssh.auth === 'agent') return tr(`${who} ด้วย key ใน SSH agent ลองเปลี่ยนเป็น Private key แล้วเลือกไฟล์`, `${who} with the keys in the SSH agent. Try Private key and choose the file`);
  const key = ssh2.utils.parseKey(readFileSync(expandHome(ssh.keyPath ?? '')), secret);
  const used = key instanceof Error ? '' : `\n${key.type} ${sha256(key.getPublicSSH())}`;
  return tr(`${who} ด้วย key ${ssh.keyPath}${used}\nน่าจะเลือก key ผิดไฟล์ หรือ SSH user ไม่ตรง`, `${who} with the key ${ssh.keyPath}${used}\nThis is probably the wrong key file, or the wrong SSH user`);
}

/** Forwards a random loopback port to host:port as seen from the SSH server. */
export async function openTunnel(
  ssh: ISshConfig,
  secret: string | undefined,
  target: { host: string; port: number },
  verifyHost: TVerifyHost,
): Promise<ITunnel> {
  const client = new ssh2.Client();
  let rejected = false;
  await new Promise<void>((resolve, reject) => {
    client
      .once('ready', resolve)
      .on('error', (e) => {
        if (rejected) return reject(new Error(tr('SSH host key ไม่ได้รับการยืนยัน', 'The SSH host key was not trusted')));
        reject(new Error(e.level === 'client-authentication' ? refused(ssh, secret) : `SSH: ${e.message}`));
      })
      .once('close', () => reject(new Error('SSH: connection closed')))
      .connect({
        host: ssh.host,
        port: ssh.port,
        username: ssh.user,
        // Long enough to read the host key question.
        readyTimeout: 60_000,
        keepaliveInterval: 15_000,
        hostVerifier: (key: Buffer, done: (ok: boolean) => void) => {
          verifyHost(`${ssh.host}:${ssh.port}`, sha256(key)).then(
            (ok) => {
              rejected = !ok;
              done(ok);
            },
            () => done(false),
          );
        },
        ...(ssh.auth === 'agent' && { agent: process.env.SSH_AUTH_SOCK }),
        ...(ssh.auth === 'password' && { password: secret ?? '' }),
        ...(ssh.auth === 'key' && {
          privateKey: readFileSync(expandHome(ssh.keyPath ?? '')),
          passphrase: secret || undefined,
        }),
      });
  }).catch((e) => {
    client.end();
    throw e;
  });

  let lastError: string | undefined;
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => socket.destroy()).on('close', () => sockets.delete(socket));
    client.forwardOut('127.0.0.1', socket.remotePort ?? 0, target.host, target.port, (err, stream) => {
      if (err) {
        lastError = `SSH forward: ${err.message}`;
        socket.destroy();
        return;
      }
      stream.on('error', () => socket.destroy()).on('close', () => socket.destroy());
      socket.on('close', () => stream.destroy());
      socket.pipe(stream).pipe(socket);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject).listen(0, '127.0.0.1', resolve);
  });
  const stop = () => {
    server.close();
    for (const socket of sockets) socket.destroy();
  };
  client.once('close', stop);
  return {
    port: (server.address() as AddressInfo).port,
    close: () => client.end(),
    onClose: (listener) => void client.once('close', listener),
    lastError: () => lastError,
  };
}
