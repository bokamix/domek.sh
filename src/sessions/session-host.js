// Shared terminal sessions (036): one process owns the PTYs – `domek serve`, the one the phone talks to – and the
// terminal on the Mac (`domek claude`, `domek attach`) attaches to the same PTYs through a local Unix socket.
//
// How a client finds it: ~/.domek/serve.json { pid, port, host, sock } (written by the serve that owns the socket,
// mode 0600) and the socket itself – ~/.domek/serve.sock, mode 0600, in the 0700 home folder. The socket is the
// whole authentication: only this user can open it (no token, no new TCP port). It speaks the same WebSocket
// protocol as the page (/ws: pty:attach, pty:write, …) plus pty:start and pty:list, which are accepted only here.
// With several `domek serve` at once (other ports) the first one keeps the socket; the others serve pages only.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import crypto from 'node:crypto';
import { homeDir } from '../core/registry.js';
import { isAlive } from '../core/store.js';

export const infoFile = () => path.join(homeDir(), 'serve.json');
/** macOS allows ~104 bytes in a socket path: a long $DOMEK_HOME falls back to a short per-home name in the tmp dir. */
export const SOCK_MAX = 100;
export function socketPath(home = homeDir()) {
  const p = path.join(home, 'serve.sock');
  if (Buffer.byteLength(p) <= SOCK_MAX) return p;
  const h = crypto.createHash('sha256').update(home).digest('hex').slice(0, 12);
  return path.join(os.tmpdir(), `zb-${process.getuid?.() ?? 'u'}-${h}.sock`);
}

function readInfo() {
  try {
    return JSON.parse(fs.readFileSync(infoFile(), 'utf8'));
  } catch {
    return null;
  }
}

let owning = false; // this process already hosts the socket (a second server in the same process – tests)

/** The serve that owns the shared sessions: { pid, port, host, sock } or null (not running / crashed). */
export function findServer() {
  const i = readInfo();
  if (!i || !Number.isInteger(i.pid) || !isAlive(i.pid) || typeof i.sock !== 'string') return null;
  if (!fs.existsSync(i.sock)) return null;
  return i;
}

/** Does something accept connections on this socket? (ECONNREFUSED / ENOENT → a leftover of a dead serve) */
function answers(sock) {
  return new Promise((ok) => {
    const c = net.connect(sock);
    const done = (v) => {
      c.destroy();
      ok(v);
    };
    c.once('connect', () => done(true));
    c.once('error', () => done(false));
    c.setTimeout(1000, () => done(false));
  });
}

/**
 * Listens on the local socket for this serve (onUpgrade(req, socket, head) handles /ws). Returns { sock, close } or
 * { sock: null, reason } when another live serve owns it.
 */
export async function listenLocal({ port, host, onUpgrade }) {
  const other = findServer();
  // a pid alone can lie (a crash, a reboot – the pid went to another program): the owner must answer on its socket
  if (other && (other.pid !== process.pid || owning) && (await answers(other.sock))) return { sock: null, reason: `another domek serve (pid ${other.pid}, port ${other.port}) hosts the shared sessions` };
  const sock = socketPath();
  try {
    fs.unlinkSync(sock); // left behind by a serve that crashed (its pid is gone – checked above)
  } catch {}
  const server = http.createServer((req, res) => {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('only the WebSocket (/ws) is served here\n');
  });
  server.on('upgrade', onUpgrade);
  const old = process.umask(0o177); // the socket file is created 0600 – no window where others could connect
  try {
    await new Promise((ok, fail) => {
      server.once('error', fail);
      server.listen(sock, () => {
        server.off('error', fail);
        ok();
      });
    });
  } catch (e) {
    return { sock: null, reason: `local socket ${sock}: ${e.message}` };
  } finally {
    process.umask(old);
  }
  try {
    fs.chmodSync(sock, 0o600);
  } catch {}
  const info = { pid: process.pid, port, host, sock, startedAt: new Date().toISOString() };
  const tmp = `${infoFile()}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(info, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, infoFile());
  owning = true;
  let closed = false;
  return {
    sock,
    async close() {
      if (closed) return;
      closed = true;
      owning = false;
      if (readInfo()?.pid === process.pid) {
        try {
          fs.unlinkSync(infoFile());
        } catch {}
      }
      await new Promise((ok) => {
        server.close(() => ok());
        server.closeAllConnections?.();
      });
      try {
        fs.unlinkSync(sock);
      } catch {}
    },
    server,
  };
}
