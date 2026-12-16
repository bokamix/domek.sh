/**
 * "Reveal in Finder" / "Open in Finder" for domek serve: shows a file or folder of the server's
 * machine in its file manager. Only for a client on the same machine (src/serve.js checks isLocalAddress) and only
 * for a realpath inside a project (src/files.js resolveIn) – this module just runs the command, without a shell.
 *
 * macOS: a folder → `open <folder>` (Finder opens it); a file, or a folder with an extension (a bundle such as
 * Foo.app, which `open` would launch) → `open -R <path>` (Finder selects it). Linux: `xdg-open <folder>` – the folder
 * itself or the file's folder. Tests: DOMEK_REVEAL_CMD = a program called with
 * (<mode>, <path>) instead (mode: "open" or "reveal").
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { envVar } from '../core/brand.js';

/** Remote address of a request → is it this machine (loopback or one of its interface addresses)? */
export function isLocalAddress(addr) {
  let a = String(addr || '')
    .trim()
    .toLowerCase()
    .replace(/%.*$/, ''); // fe80::1%en0 → fe80::1
  if (!a) return false;
  if (a.startsWith('::ffff:')) a = a.slice(7);
  if (a === '::1' || /^127\.\d+\.\d+\.\d+$/.test(a)) return true;
  for (const list of Object.values(os.networkInterfaces())) {
    for (const i of list || []) if (String(i.address).toLowerCase().replace(/%.*$/, '') === a) return true;
  }
  return false;
}

/** The request comes from a browser on this machine: the socket's address is local, no proxy sits in between, and Host/Origin are local. */
export function isLocalRequest(req, { remoteSession = false } = {}) {
  if (remoteSession) return false;
  const hd = req?.headers || {};
  // any proxy / tunnel / CDN mark (incl. `tailscale serve`'s identity headers) → the browser may be elsewhere
  const proxyHeaders = [
    'x-forwarded-for',
    'forwarded',
    'x-real-ip',
    'x-forwarded-host',
    'x-forwarded-proto',
    'x-forwarded-port',
    'via',
    'cf-connecting-ip',
    'true-client-ip',
    'tailscale-user-login',
    'tailscale-user-name',
    'tailscale-user-profile-pic',
  ];
  for (const h of proxyHeaders) if (hd[h]) return false;
  if (!isLocalAddress(req?.socket?.remoteAddress)) return false;
  if (hd.host) {
    const rawHost = String(hd.host).trim();
    const h = rawHost.startsWith('[') ? rawHost.slice(1, rawHost.indexOf(']') > 0 ? rawHost.indexOf(']') : undefined) : rawHost.split(':')[0];
    const hl = h.toLowerCase();
    if (!(hl === 'localhost' || hl.endsWith('.localhost') || isLocalAddress(hl))) return false;
  }
  if (hd.origin) {
    try {
      const oh = new URL(String(hd.origin)).hostname.toLowerCase();
      if (!(oh === 'localhost' || oh.endsWith('.localhost') || isLocalAddress(oh))) return false;
    } catch {
      return false;
    }
  }
  return true;
}

/** Can this machine show files at all (a desktop OS)? */
export const revealSupported = () => !!envVar('REVEAL_CMD') || process.platform === 'darwin' || process.platform === 'linux';

/** Shows an absolute, already validated path. → Promise<{ ok, error? }> */
export function revealPath(real) {
  let isDir = false;
  try {
    isDir = fs.statSync(real).isDirectory();
  } catch {
    return Promise.resolve({ ok: false, error: 'no such file' });
  }
  const bundle = isDir && /.\.[A-Za-z0-9]+$/.test(path.basename(real));
  const mode = isDir && !bundle ? 'open' : 'reveal';
  const custom = envVar('REVEAL_CMD');
  let cmd;
  let args;
  if (custom) [cmd, args] = [custom, [mode, real]];
  else if (process.platform === 'darwin') [cmd, args] = ['open', mode === 'open' ? [real] : ['-R', real]];
  else if (process.platform === 'linux') [cmd, args] = ['xdg-open', [isDir && !bundle ? real : path.dirname(real)]];
  else return Promise.resolve({ ok: false, error: 'not supported on this system' });
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: 15000, windowsHide: true }, (err) => resolve(err ? { ok: false, error: err.message } : { ok: true }));
  });
}
