// Per-device session store, one-time pairing codes, token rotation/revocation and hardened cookie helpers
// for `domek serve` and the desktop app's "Connect phone" dialog (pairing links: src/tailscale.js pairingInfo).
//
// Secrets are stored hashed (SHA-256) in ~/.domek/serve-sessions.json (mode 0600); raw session secrets and
// one-time pairing codes only ever exist in memory at creation time and in the recipient's cookie / QR code.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { homeDir, privateDir, updateGlobalConfig, withFileLock } from '../core/registry.js';

export const SESSION_MAX_AGE_S = 30 * 24 * 3600; // 30 days
export const PAIR_TTL_MS = 10 * 60 * 1000; // 10 minutes, single-use
const MAX_SESSIONS = 30;
/**
 * 260: another domek.sh (the "main" computer that lists this one under Settings → Computers) signs in with this
 * User-Agent – src/server/computers.js. Only such a session may be extended (renewSession): nobody opens that
 * connection by hand, so its 30 days would run out unnoticed. Phones and browsers keep their fixed 30 days.
 */
export const COMPUTER_UA = 'domek.sh-computer/';
export const isComputerSession = (s) => String(s?.ua || '').startsWith(COMPUTER_UA);
const MAX_PAIR_CODES = 20;

export const sessionsFile = () => path.join(homeDir(), 'serve-sessions.json');

const sha256 = (s) => crypto.createHash('sha256').update(String(s || ''), 'utf8').digest('hex');

function hexEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

function readStore(now = Date.now()) {
  let raw = null;
  try {
    raw = JSON.parse(fs.readFileSync(sessionsFile(), 'utf8'));
  } catch {
    raw = null;
  }
  const sessions = Array.isArray(raw?.sessions)
    ? raw.sessions.filter((s) => s && typeof s.id === 'string' && typeof s.hash === 'string' && Date.parse(s.expiresAt || 0) > now)
    : [];
  const pairCodes = Array.isArray(raw?.pairCodes)
    ? raw.pairCodes.filter((c) => c && typeof c.hash === 'string' && Date.parse(c.expiresAt || 0) > now)
    : [];
  return { sessions, pairCodes };
}

function writeStore(data) {
  const dir = privateDir(homeDir());
  const p = path.join(dir, 'serve-sessions.json');
  const tmp = `${p}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, p);
  try {
    fs.chmodSync(p, 0o600);
  } catch {}
}

/**
 * 128 (P2-7): every read → change → write of serve-sessions.json under its file lock (like projects.json, 121), so
 * serve (touch, login, pairing), the desktop app (pairing codes) and the CLI (revoke, rotate-token) never undo each
 * other's change. fn(store) changes store in place and returns { write, result }.
 */
function mutateStore(now, fn) {
  privateDir(homeDir());
  return withFileLock(sessionsFile(), () => {
    const store = readStore(now);
    const { write, result } = fn(store);
    if (write) writeStore(store);
    return result;
  });
}

/** Creates a per-device session secret (stored hashed) → { id, token, remote, createdAt, expiresAt }. */
export function createSession({ ua = '', remote = false, now = Date.now(), maxAgeSeconds = SESSION_MAX_AGE_S } = {}) {
  const id = `dev_${crypto.randomBytes(6).toString('hex')}`;
  const token = `zbs_${crypto.randomBytes(24).toString('base64url')}`;
  const createdAt = new Date(now).toISOString();
  const expiresAt = new Date(now + maxAgeSeconds * 1000).toISOString();
  const entry = {
    id,
    hash: sha256(token),
    ua: String(ua || '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, 160) || null,
    remote: !!remote,
    createdAt,
    lastSeenAt: createdAt,
    expiresAt,
  };
  mutateStore(now, (store) => {
    store.sessions.push(entry);
    // the oldest go first, but not a main computer's (260): it is always among the oldest and would drop out silently
    while (store.sessions.length > MAX_SESSIONS) {
      const i = store.sessions.findIndex((s) => !isComputerSession(s));
      store.sessions.splice(Math.max(i, 0), 1);
    }
    return { write: true };
  });
  return { id, token, remote: entry.remote, createdAt, expiresAt };
}

/** Checks a raw session cookie token (constant-time on SHA-256) → { id, remote, ua } | null. */
export function verifySession(rawToken, { now = Date.now(), touch = true } = {}) {
  if (typeof rawToken !== 'string' || !rawToken.startsWith('zbs_') || rawToken.length < 20) return null;
  const store = readStore(now);
  if (!store.sessions.length) return null;
  const want = sha256(rawToken);
  let hit = null;
  for (const s of store.sessions) {
    if (hexEqual(s.hash, want)) hit = s;
  }
  if (!hit) return null;
  if (touch) {
    const last = Date.parse(hit.lastSeenAt || 0);
    if (!Number.isFinite(last) || now - last > 60_000) {
      try {
        // re-read under the lock: a revoke that landed meanwhile is never undone by this touch
        mutateStore(now, (fresh) => {
          const cur = fresh.sessions.find((s) => s.id === hit.id && s.hash === hit.hash);
          if (!cur) return { write: false };
          cur.lastSeenAt = new Date(now).toISOString();
          return { write: true };
        });
      } catch {}
    }
  }
  return { id: hit.id, remote: !!hit.remote, ua: hit.ua || null, createdAt: hit.createdAt, expiresAt: hit.expiresAt };
}

/**
 * 260: a main computer's session valid for another 30 days – the same secret, so a lost answer breaks nothing. Looked up
 * again under the lock: a session revoked meanwhile (revoke, rotate-token) or expired never comes back.
 * → { id, expiresAt } | { error: 'gone' | 'not-a-computer' }
 */
export function renewSession(rawToken, { now = Date.now(), maxAgeSeconds = SESSION_MAX_AGE_S } = {}) {
  if (typeof rawToken !== 'string' || !rawToken.startsWith('zbs_')) return { error: 'gone' };
  const want = sha256(rawToken);
  return mutateStore(now, (store) => {
    const cur = store.sessions.find((s) => hexEqual(s.hash, want));
    if (!cur) return { write: false, result: { error: 'gone' } };
    if (!isComputerSession(cur)) return { write: false, result: { error: 'not-a-computer' } };
    cur.expiresAt = new Date(now + maxAgeSeconds * 1000).toISOString();
    cur.lastSeenAt = new Date(now).toISOString();
    return { write: true, result: { id: cur.id, expiresAt: cur.expiresAt } };
  });
}

/** Active paired devices (public metadata only – never hashes or tokens). */
export function listSessions({ now = Date.now() } = {}) {
  return readStore(now).sessions.map((s) => ({
    id: s.id,
    ua: s.ua || null,
    remote: !!s.remote,
    createdAt: s.createdAt,
    lastSeenAt: s.lastSeenAt || s.createdAt,
    expiresAt: s.expiresAt,
  }));
}

/**
 * 127 (P1-1): the ids of the device sessions still valid – read from the file each time, so a `domek serve revoke`
 * / `rotate-token` run in another process is seen by a running serve (its periodic check of open WebSockets).
 */
export function activeSessionIds({ now = Date.now() } = {}) {
  return new Set(readStore(now).sessions.map((s) => s.id));
}

/** A short fingerprint of the master token (never the token) – which token an open connection / subscription used. */
export const tokenFingerprint = (token) => (token ? sha256(`zb-tok:${token}`).slice(0, 24) : null);

/** Revokes one device session by id, or 'all' (also clears pending one-time pairing codes). */
export function revokeSession(id, { now = Date.now() } = {}) {
  return mutateStore(now, (store) => {
    const before = store.sessions.length;
    if (id === 'all' || id === '*') {
      store.sessions = [];
      store.pairCodes = [];
      return { write: true, result: { ok: true, removed: before, all: true } };
    }
    const target = String(id || '').trim();
    store.sessions = store.sessions.filter((s) => s.id !== target);
    const removed = before - store.sessions.length;
    return { write: removed > 0, result: { ok: true, removed, all: false } };
  });
}

/** Mints a single-use pairing code (10 min TTL) for QR / pairing URLs so the master token never travels in a URL. */
export function createPairCode({ now = Date.now(), ttlMs = PAIR_TTL_MS } = {}) {
  const code = `zbp_${crypto.randomBytes(20).toString('base64url')}`;
  const createdAt = new Date(now).toISOString();
  const expiresAt = new Date(now + ttlMs).toISOString();
  mutateStore(now, (store) => {
    store.pairCodes.push({ id: `pair_${crypto.randomBytes(4).toString('hex')}`, hash: sha256(code), createdAt, expiresAt });
    if (store.pairCodes.length > MAX_PAIR_CODES) store.pairCodes = store.pairCodes.slice(-MAX_PAIR_CODES);
    return { write: true };
  });
  return { code, expiresAt };
}

/** 260: is this pending code one of ours? (nothing is consumed) – a link pasted on the very computer that made it. */
export function isOwnPairCode(code, { now = Date.now() } = {}) {
  const want = sha256(code);
  return readStore(now).pairCodes.some((c) => hexEqual(c.hash, want));
}

/** Consumes a single-use pairing code (returns true once, then deletes it). */
export function consumePairCode(code, { now = Date.now() } = {}) {
  if (typeof code !== 'string' || !code.startsWith('zbp_') || code.length < 20) return false;
  const want = sha256(code);
  return mutateStore(now, (store) => {
    let idx = -1;
    for (let i = 0; i < store.pairCodes.length; i++) {
      if (hexEqual(store.pairCodes[i].hash, want)) idx = i;
    }
    if (idx < 0) return { write: false, result: false };
    store.pairCodes.splice(idx, 1); // under the lock: two requests with one code → only one gets true
    return { write: true, result: true };
  });
}

/** Rotates `serveToken` in ~/.domek/config.json and revokes every device session and pending pairing code. */
export function rotateServeToken({ now = Date.now() } = {}) {
  const fresh = crypto.randomBytes(24).toString('base64url');
  updateGlobalConfig((c) => {
    c.serveToken = fresh;
    // 127 (P2-13): a running `serve --token X` follows a rotation (this marker), never a token merely created later
    c.serveTokenRotatedAt = new Date(now).toISOString();
  });
  const rev = revokeSession('all', { now });
  return { ok: true, token: fresh, revokedSessions: rev.removed };
}

/** True when the browser reached us over HTTPS (direct TLS or reverse proxy such as `tailscale serve`). */
export function isSecureRequest(req) {
  if (req?.socket?.encrypted) return true;
  const proto = String(req?.headers?.['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  return proto === 'https';
}

/**
 * Hardened Set-Cookie header for a session secret:
 * - Over HTTPS (e.g. `tailscale serve` / TLS): `__Host-<cookieName>` + `Secure` (RFC 6265bis).
 * - Over plain local HTTP (127.0.0.1): `<cookieName>` without `Secure` (browsers reject `__Host-`/`Secure` on plain HTTP).
 */
export function sessionCookieHeader(req, { cookieName, value, maxAge = SESSION_MAX_AGE_S }) {
  const secure = isSecureRequest(req);
  const name = secure ? `__Host-${cookieName}` : cookieName;
  return `${name}=${encodeURIComponent(value)}; HttpOnly; ${secure ? 'Secure; ' : ''}SameSite=Strict; Path=/; Max-Age=${maxAge}`;
}
