// Several computers in one app (260): the list of other computers running `domek serve` that this one (the main
// computer) is paired with, and the HTTP client to reach them. Used by domek serve and by the desktop app.
//
// ~/.domek/computers.json (0600): { version, self, computers: [{ id, name, url, secret, machineId, addedAt, renewedAt, expiresAt }] }
//   self    – the random id of this install (told to a paired computer, so the same one is not added twice)
//   secret  – this computer's device session on the other one (`zbs_…`, like a phone's cookie). It never leaves this
//             module except in the Authorization header to that computer's own address: publicView() is what pages get.
// For the other computer we are an ordinary remote device: what it allows only locally stays closed to us.
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { CMD } from '../core/brand.js';
import { homeDir, privateDir, withFileLock } from '../core/registry.js';
import { cmpVersion } from '../core/release.js';
import { startStamp } from './codestamp.js';
import { COMPUTER_UA, SESSION_MAX_AGE_S, isOwnPairCode } from './serve-auth.js';

export const STATUS_TIMEOUT_MS = 4000;
const PAIR_TIMEOUT_MS = 10_000;
const MAX_JSON = 256 * 1024;
const RENEW_AFTER_MS = 24 * 3600_000; // extended about once a day – 29 days of being off or apart are fine
const WARN_BEFORE_MS = 7 * 24 * 3600_000; // online, yet the extending keeps failing – said before it ends
const MAX_COMPUTERS = 30;

export const computersFile = () => path.join(homeDir(), 'computers.json');
export const ownVersion = () => startStamp().version || null;
export const ownName = () => cleanName(os.hostname().replace(/\.(local|lan|home)$/i, '')) || 'computer';

/** One line without control, bidi or invisible characters – the name may come from the other computer. */
function cleanName(s) {
  return String(s ?? '').replace(/[\p{C}\p{Zl}\p{Zp}\s]+/gu, ' ').trim().slice(0, 60).trim();
}

// ---------- the list ----------

/** A broken file is an error, never an empty list: the next write would throw the saved access away. */
function readStore() {
  let text;
  try {
    text = fs.readFileSync(computersFile(), 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return { version: 1, self: null, computers: [] };
    throw new Error(`cannot read ${computersFile()} (${e.code || 'error'})`);
  }
  let raw = null;
  try {
    raw = JSON.parse(text);
  } catch {}
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.computers)) throw new Error(`${computersFile()} is not valid – fix or delete it (then add your computers again)`);
  return { ...raw, computers: raw.computers.filter((c) => c && typeof c.id === 'string' && typeof c.url === 'string' && typeof c.secret === 'string') };
}

/** read → change → write under the file lock (serve, the desktop app and other processes share the file). */
function mutate(fn) {
  const dir = privateDir(homeDir());
  return withFileLock(computersFile(), () => {
    const store = readStore();
    const { write, result } = fn(store);
    if (write) {
      const tmp = path.join(dir, `computers.json.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);
      fs.writeFileSync(tmp, JSON.stringify(store, null, 2) + '\n', { mode: 0o600 });
      fs.renameSync(tmp, computersFile());
    }
    return result;
  });
}

/** The random id of this install, made on first use. */
export function ownMachineId() {
  const cur = readStore().self;
  if (cur) return cur;
  return mutate((s) => {
    const had = !!s.self;
    s.self ||= `mac_${crypto.randomBytes(12).toString('hex')}`;
    return { write: !had, result: s.self };
  });
}

const renewalDue = (c, now = Date.now()) => !(Math.abs(now - Date.parse(c.renewedAt)) < RENEW_AFTER_MS);
const publicView = (c) => ({ id: c.id, name: c.name, url: c.url, addedAt: c.addedAt, expiresAt: c.expiresAt || null });
const find = (id) => readStore().computers.find((c) => c.id === id) || null;
/** Changes one entry – only while it still has the same secret (not removed or paired again meanwhile). */
const patch = (rec, fields) =>
  mutate((s) => {
    const cur = s.computers.find((c) => c.id === rec.id && c.secret === rec.secret);
    if (cur) Object.assign(cur, fields);
    return { write: !!cur, result: cur ? publicView(cur) : null };
  });

// ---------- addresses ----------

/** May the secret travel to this address? https anywhere; plain http only to this machine or a Tailscale IPv4 address. */
function addressError(u) {
  if (u.username || u.password) return 'The address must not contain a user name or password.';
  if (u.protocol === 'https:') return null;
  if (u.protocol !== 'http:') return 'The link must start with https://.';
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host === '::1') return null;
  if (net.isIPv4(host)) {
    const [a, b] = host.split('.').map(Number);
    if (a === 127 || (a === 100 && b >= 64 && b <= 127)) return null; // 100.64.0.0/10: encrypted by Tailscale itself
  }
  return 'Plain http:// is not safe for this address. Use the https:// address from Tailscale (tailscale serve) on that computer.';
}

/** A pasted `https://…/?pair=zbp_…` link → { url, code } | { error }. The error never repeats the link (it holds a code). */
export function parsePairLink(text) {
  const raw = /https?:\/\/\S+/i.exec(String(text || ''))?.[0];
  let u;
  try {
    u = new URL(raw);
  } catch {
    return { error: `Paste the whole link that \`${CMD} serve pair\` printed on the other computer (https://…/?pair=…).` };
  }
  const bad = addressError(u);
  if (bad) return { error: bad };
  const code = u.searchParams.get('pair') || '';
  if (!/^zbp_[\w-]{16,}$/.test(code)) return { error: `This link has no pairing code. Run \`${CMD} serve pair\` on the other computer and paste the link with ?pair= in it.` };
  return { url: u.origin + u.pathname.replace(/[^/]*$/, ''), code };
}

// ---------- the client ----------

class PeerError extends Error {
  constructor(message, code) {
    super(message);
    this.code = code;
  }
}

// never passed on from a caller: who we are is said by our own Authorization only
const DROP = new Set(['authorization', 'cookie', 'host', 'origin', 'referer', 'user-agent', 'connection', 'proxy-authorization']);
const userAgent = () => `${COMPUTER_UA}${ownVersion() || '0'} (${ownName().replace(/[^\x20-\x7e]|[()]/g, '_')})`;

/**
 * One request to a computer → its response (IncomingMessage) once the headers are here; the body is the caller's.
 * Redirects are never followed (the secret or the code would go to another address) – an error instead. timeoutMs: until
 * the headers. connectMs: until the connection is there (a sleeping computer is noticed soon also when the answer itself
 * may take minutes). signal: gives up, also in the middle of the body. body: string, Buffer or a readable stream.
 */
function open({ url, secret }, { method = 'GET', path: p = '/', headers = {}, body = null, timeoutMs = STATUS_TIMEOUT_MS, connectMs = 0, signal } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const bad = addressError(u);
    if (bad) throw new PeerError(bad, 'ADDRESS');
    if (!p.startsWith('/')) throw new PeerError('bad path', 'ADDRESS');
    const h = {};
    for (const [k, v] of Object.entries(headers)) if (v != null && !DROP.has(k.toLowerCase())) h[k] = v;
    h['User-Agent'] = userAgent();
    if (secret) h.Authorization = `Bearer ${secret}`;
    if (typeof body === 'string' || Buffer.isBuffer(body)) h['Content-Length'] = Buffer.byteLength(body);
    const lib = u.protocol === 'https:' ? https : http;
    // host + path given apart, never joined into one URL: a path like "//other.host/" stays a path
    const req = lib.request({ protocol: u.protocol, hostname: u.hostname.replace(/^\[|\]$/g, ''), port: u.port || undefined, path: u.pathname.replace(/\/$/, '') + p, method, headers: h, signal, agent: false });
    const timer = setTimeout(() => req.destroy(new PeerError('no answer in time', 'TIMEOUT')), timeoutMs);
    // agent: false – a connection of its own for every call: a kept one to a computer that fell asleep looks open, and
    // the call would hang until timeoutMs (or fail on one just closed there)
    let dial = null;
    if (connectMs)
      req.on('socket', (s) => {
        dial = setTimeout(() => req.destroy(new PeerError('no answer in time', 'TIMEOUT')), connectMs);
        s.once(u.protocol === 'https:' ? 'secureConnect' : 'connect', () => clearTimeout(dial));
      });
    req.on('error', (e) => (clearTimeout(timer), clearTimeout(dial), reject(e)));
    req.on('response', (res) => {
      clearTimeout(timer);
      if (res.statusCode >= 300 && res.statusCode < 400) {
        res.destroy();
        return reject(new PeerError('it answered with a redirect to another address', 'REDIRECT'));
      }
      resolve(res);
    });
    if (body && typeof body.pipe === 'function') body.on('error', (e) => req.destroy(e)).pipe(req);
    else req.end(body ?? undefined);
  });
}

/** A whole small answer (maxBytes) → { status, headers, json } (json: null when it is not JSON). timeoutMs covers the body too. */
async function ask(target, opts = {}) {
  const t0 = Date.now();
  const timeoutMs = opts.timeoutMs || STATUS_TIMEOUT_MS;
  const res = await open(target, { ...opts, timeoutMs });
  const timer = setTimeout(() => res.destroy(new PeerError('no answer in time', 'TIMEOUT')), Math.max(1, timeoutMs - (Date.now() - t0)));
  try {
    const chunks = [];
    let size = 0;
    for await (const c of res) {
      size += c.length;
      if (size > (opts.maxBytes || MAX_JSON)) throw new PeerError('the answer is too large', 'SIZE');
      chunks.push(c);
    }
    let json = null;
    try {
      json = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {}
    return { status: res.statusCode, headers: res.headers, json };
  } finally {
    clearTimeout(timer);
  }
}

/** Why a computer could not be reached, in words (never the raw error: it may name addresses or carry a link). */
function why(e) {
  const c = String(e?.code || '');
  if (c === 'TIMEOUT' || c === 'ETIMEDOUT') return 'It did not answer in time. Is it awake and connected to Tailscale?';
  if (c === 'ENOTFOUND' || c === 'EAI_AGAIN') return 'Its address was not found. Is Tailscale connected on both computers?';
  if (c === 'ECONNREFUSED') return `Nothing listens at its address. Is \`${CMD} serve\` running there?`;
  if (c === 'EHOSTUNREACH' || c === 'ENETUNREACH' || c === 'EHOSTDOWN') return 'It cannot be reached from here. Is Tailscale connected on both computers?';
  if (c === 'REDIRECT') return 'Its address redirects somewhere else, so nothing more was sent. Use the final address of that computer.';
  if (c === 'ADDRESS') return e.message;
  if (/CERT|SSL|TLS|SELF_SIGNED|VERIFY/.test(c)) return 'Its HTTPS certificate is not valid.';
  return `The connection failed${/^[A-Z_]{3,40}$/.test(c) ? ` (${c})` : ''}.`;
}

/** An API / file request to a computer of the list → its raw response. Rejects when it is not there or not reachable. */
export async function requestComputer(id, opts) {
  const rec = find(id);
  if (!rec) throw new PeerError('unknown computer', 'UNKNOWN');
  return open(rec, opts);
}
/** The same with its whole answer read, within timeoutMs and maxBytes → { status, json }. */
export async function askComputer(id, opts) {
  const rec = find(id);
  if (!rec) throw new PeerError('unknown computer', 'UNKNOWN');
  const { status, json } = await ask(rec, opts);
  return { status, json };
}
/** Why `e` (a failed connection to the computer `name`) happened, in words for a page. */
export const whyOffline = (name, e) => `“${name}” is offline. ${why(e).replace(/`/g, '')}`;
/** id → a mark of the access it has now (not the secret): another one = paired again. Throws when the file is broken. */
export const accessMarks = () => new Map(readStore().computers.map((c) => [c.id, crypto.createHash('sha256').update(c.secret).digest('hex').slice(0, 16)]));

/** Where and with which headers to open that computer's WebSocket. Holds the secret – only for a connection made in Node. */
export function computerTarget(id) {
  const rec = find(id);
  if (!rec) return null;
  if (addressError(new URL(rec.url))) return null;
  return { name: rec.name, url: rec.url, headers: { Authorization: `Bearer ${rec.secret}`, 'User-Agent': userAgent() } };
}

// ---------- what the app calls (all → { ok, error? }) ----------

export function listComputers() {
  try {
    return { ok: true, self: { name: ownName() }, computers: readStore().computers.map(publicView) };
  } catch (e) {
    return { ok: false, error: e.message, computers: [] };
  }
}

const isDomek = (r) => r.status === 200 && r.json?.app === 'domek.sh';
const isoOr = (v, fb) => (Number.isFinite(Date.parse(v)) ? new Date(v).toISOString() : fb);

/**
 * One computer's state now, at most STATUS_TIMEOUT_MS (twice when its access is due to be extended, about once a day):
 *   state: 'online' | 'offline' (not reachable) | 'revoked' (reachable, our access ended)
 *   versions: 'same' | 'older' | 'newer' | 'unsupported' (online, but too old to extend the access)
 *   detail: a sentence for the user when something is not right
 */
export async function computerStatus(id) {
  let rec;
  try {
    rec = find(id);
  } catch (e) {
    return { ok: false, id, error: e.message };
  }
  if (!rec) return { ok: false, id, error: 'This computer is not on the list any more.' };
  const out = (state, more = {}) => ({ ok: true, id, state, version: null, ownVersion: ownVersion(), versions: null, expiresAt: rec.expiresAt || null, detail: null, ...more });
  try {
    let r = await ask(rec, { path: '/auth/session' });
    if (r.status === 401) return out('revoked', { detail: `“${rec.name}” no longer lets this computer in. Run \`${CMD} serve pair\` there and add the new link here.` });
    if (r.status === 404 || r.status === 405) {
      const until = rec.expiresAt ? ` before ${rec.expiresAt.slice(0, 10)}` : '';
      return out('online', { versions: 'unsupported', detail: `“${rec.name}” runs an older domek.sh that cannot keep this connection for longer than 30 days. Update it${until}, or it will have to be paired again.` });
    }
    if (r.status >= 500) return out('offline', { detail: `“${rec.name}” answers, but domek.sh does not. Is \`${CMD} serve\` running there?` });
    if (!isDomek(r)) return out('offline', { detail: `Something other than domek.sh answers at the address of “${rec.name}”.` });
    const fields = {};
    if (!rec.machineId && typeof r.json.machineId === 'string') fields.machineId = r.json.machineId.slice(0, 80);
    if (r.json.renews && renewalDue(rec)) {
      const more = await ask(rec, { method: 'POST', path: '/auth/session' }).catch(() => null); // failed – the next look tries again
      if (more && isDomek(more)) {
        r = more;
        fields.renewedAt = new Date().toISOString();
      }
    }
    const expiresAt = isoOr(r.json.expiresAt, rec.expiresAt);
    if (expiresAt !== rec.expiresAt) fields.expiresAt = expiresAt;
    if (Object.keys(fields).length) patch(rec, fields);
    const version = typeof r.json.version === 'string' ? cleanName(r.json.version) : null;
    const c = version && ownVersion() ? cmpVersion(version, ownVersion()) : 0;
    const versions = !c ? 'same' : c < 0 ? 'older' : 'newer';
    const detail =
      Date.parse(expiresAt) - Date.now() < WARN_BEFORE_MS ? `The access to “${rec.name}” could not be extended and ends on ${expiresAt.slice(0, 10)}. Then pair it again with a new link.`
      : versions === 'older' ? `“${rec.name}” runs domek.sh ${version}, this computer ${ownVersion()}. Update “${rec.name}”.`
      : versions === 'newer' ? `“${rec.name}” runs domek.sh ${version}, this computer ${ownVersion()}. Update this computer.`
      : null;
    return out('online', { version, versions, expiresAt, detail });
  } catch (e) {
    return out('offline', { detail: `“${rec.name}” is offline. ${why(e)}` });
  }
}

/** Ends our own session on the other computer → true (gone there) | 'old' (it cannot do that) | false (not reached). */
async function signOut(target) {
  try {
    const r = await ask(target, { method: 'DELETE', path: '/auth/session' });
    return r.status === 200 || r.status === 401 ? true : r.status === 404 || r.status === 405 ? 'old' : false;
  } catch {
    return false;
  }
}

/** Pairs with the computer behind a `domek serve pair` link. An entry whose access ended is renewed in place (same id, name). */
export async function addComputer(link, name) {
  const { url, code, error } = parsePairLink(link);
  if (error) return { ok: false, error };
  let secret = null;
  try {
    if (isOwnPairCode(code)) return { ok: false, error: `This link leads to this very computer. Run \`${CMD} serve pair\` on the other one.` };
    const list = readStore().computers;
    if (list.length >= MAX_COMPUTERS) return { ok: false, error: `The list is full (${MAX_COMPUTERS} computers).` };
    const same = list.find((c) => c.url === url);
    // checked before the code is used up; only an entry that was let go there takes the new link
    if (same && (await computerStatus(same.id)).state !== 'revoked') return { ok: false, error: `This computer is already on the list as “${same.name}”.` };

    let r;
    try {
      r = await ask({ url }, { method: 'POST', path: '/auth/login', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: code }), timeoutMs: PAIR_TIMEOUT_MS });
    } catch (e) {
      return { ok: false, error: `Could not connect. ${why(e)}` };
    }
    if (r.status === 401) return { ok: false, error: `This link was already used or has expired (it works once, for 10 minutes). Run \`${CMD} serve pair\` on the other computer again.` };
    // the cookie is ccs_token_<port>, with __Host- over https – the port behind tailscale serve is unknown, so by the value
    for (const c of r.headers['set-cookie'] || []) secret ||= /^[^=;]+=(zbs_[\w-]{20,})(?:;|$)/.exec(c)?.[1] || null;
    if (r.status !== 200 || !secret) return { ok: false, error: r.status >= 500 ? `That computer answers, but domek.sh does not. Is \`${CMD} serve\` running there?` : 'The address in this link does not answer like domek.sh.' };

    const info = await ask({ url, secret }, { path: '/auth/session' }).catch(() => null); // an older serve: 404
    const j = info && isDomek(info) ? info.json : {};
    const machineId = typeof j.machineId === 'string' ? j.machineId.slice(0, 80) : null;
    const now = Date.now();
    const host = new URL(url).hostname;
    const saved = mutate((s) => {
      if (machineId && machineId === s.self) return { write: false, result: { error: 'This link leads to this very computer.' } };
      const dup = s.computers.find((c) => c.url === url || (machineId && c.machineId === machineId));
      if (dup && dup.id !== same?.id) return { write: false, result: { error: `This computer is already on the list as “${dup.name}” (${new URL(dup.url).host}). Remove it first to use the new address.` } };
      const access = { secret, machineId: machineId || dup?.machineId || null, renewedAt: new Date(now).toISOString(), expiresAt: isoOr(j.expiresAt, new Date(now + SESSION_MAX_AGE_S * 1000).toISOString()) };
      const rec = dup || { id: `cmp_${crypto.randomBytes(6).toString('hex')}`, name: '', url, addedAt: new Date(now).toISOString() };
      Object.assign(rec, access);
      rec.name = cleanName(name) || rec.name || cleanName(j.name) || (net.isIPv4(host) ? host : host.split('.')[0]);
      if (!dup) s.computers.push(rec);
      return { write: true, result: { computer: publicView(rec), repaired: !!dup } };
    });
    if (saved.error) {
      await signOut({ url, secret }); // the session just made there would stay behind
      return { ok: false, error: saved.error };
    }
    return { ok: true, ...saved };
  } catch (e) {
    if (secret) await signOut({ url, secret });
    return { ok: false, error: e.message };
  }
}

export function renameComputer(id, name) {
  try {
    const n = cleanName(name);
    if (!n) return { ok: false, error: 'The name cannot be empty.' };
    const rec = find(id);
    const computer = rec && patch(rec, { name: n });
    return computer ? { ok: true, computer } : { ok: false, error: 'This computer is not on the list any more.' };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

/** Off the list with its secret first, then signed out over there when it answers. → { ok, signedOut, note? } */
export async function removeComputer(id) {
  let rec;
  try {
    rec = mutate((s) => {
      const i = s.computers.findIndex((c) => c.id === id);
      return i < 0 ? { write: false, result: null } : { write: true, result: s.computers.splice(i, 1)[0] };
    });
  } catch (e) {
    return { ok: false, error: e.message };
  }
  if (!rec) return { ok: false, error: 'This computer is not on the list any more.' };
  const r = await signOut(rec);
  if (r === true) return { ok: true, signedOut: true };
  const how = `To remove it there too, run \`${CMD} serve devices\` and then \`${CMD} serve revoke <id>\` on “${rec.name}”.`;
  return { ok: true, signedOut: false, note: `“${rec.name}” was removed here, but ${r === 'old' ? 'its older domek.sh' : 'it did not answer, so it'} still lists this computer as a paired device. ${how}` };
}

/** The methods of window.ccs (serve: the api map, desktop: IPC). Add / rename / remove are LOCAL_ONLY in serve. */
export const computersApi = () => ({
  computers: () => listComputers(),
  computerStatus: (id) => computerStatus(id),
  computerAdd: (link, name) => addComputer(link, name),
  computerRename: (id, name) => renameComputer(id, name),
  computerRemove: (id) => removeComputer(id),
});

/** Every computer whose access was not extended for a day – looked at (and so extended), all at once. */
export async function renewDue(now = Date.now()) {
  const due = listComputers().computers.length ? readStore().computers.filter((c) => renewalDue(c, now)) : [];
  return Promise.all(due.map((c) => computerStatus(c.id)));
}

/** Keeps the access alive with no Settings open: shortly after the start, then hourly (unref'd). → stop() */
export function startRenewals({ firstMs = 20_000, everyMs = 3600_000 } = {}) {
  const run = () => void renewDue().catch(() => {});
  const first = setTimeout(run, firstMs);
  const timer = setInterval(run, everyMs);
  first.unref?.();
  timer.unref?.();
  return () => (clearTimeout(first), clearInterval(timer));
}
