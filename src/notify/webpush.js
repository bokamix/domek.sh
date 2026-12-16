// Web Push for the PWA – "an agent is waiting for you" on a phone with no domek.sh page open.
// Everything is local: the VAPID key pair is generated here and kept (with the devices' subscriptions) in
// <domek data folder>/webpush.json (0600); messages go straight from this machine to the browser's push service
// (Apple / Google / Mozilla) – no domek.sh server in between.
//
// No dependency (the `web-push` package would add ~4 packages for two small things node:crypto does):
//   - VAPID (RFC 8292): an ES256 JWT { aud: origin of the endpoint, exp ≤ 24 h, sub } → `Authorization: vapid t=…, k=…`
//   - payload encryption (RFC 8291, Content-Encoding: aes128gcm, one record) – checked against the RFC's example.
// The payload is a Declarative Web Push message (web_push: 8030; iOS/iPadOS 18.4+ shows it without waking the
// service worker, with the Inbox counter as app_badge); elsewhere desktop/renderer/pwa/sw.js shows the same fields.
import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import fs from 'node:fs';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';

/**
 * 128 (P2-11): POST to a push endpoint connected to the address already checked (pin = { address, family }) – the
 * name is never resolved a second time (DNS rebinding). TLS SNI, certificate check and the Host header keep the
 * endpoint's own name. No redirects (https.request never follows one). → { status }
 */
export function pinnedPost(endpoint, { headers = {}, body }, pin, { requestImpl = https.request, timeoutMs = 15_000 } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(endpoint);
    const host = u.hostname.replace(/^\[|\]$/g, '');
    const lookup = (_name, opts, cb) => {
      if (typeof opts === 'function') {
        cb = opts;
        opts = {};
      }
      // every checked address (Node may try them in turn, e.g. IPv4 when IPv6 does not answer) – never a new lookup
      if (opts?.all) cb(null, pin.all?.length ? pin.all : [{ address: pin.address, family: pin.family }]);
      else cb(null, pin.address, pin.family);
    };
    const req = requestImpl(
      {
        protocol: 'https:',
        hostname: host,
        port: 443,
        path: `${u.pathname}${u.search}`,
        method: 'POST',
        headers: { ...headers, 'Content-Length': body.length },
        lookup,
        servername: net.isIP(host) ? undefined : host,
        agent: false, // a fresh connection: never a pooled socket opened for another address
        timeout: timeoutMs,
      },
      (res) => {
        res.resume();
        resolve({ status: res.statusCode });
      },
    );
    req.on('timeout', () => req.destroy(new Error('push service timed out')));
    req.on('error', reject);
    req.end(body);
  });
}

/** True for loopback, RFC1918, link-local (incl. cloud metadata), Tailscale/CGNAT, ULA, multicast or reserved IPs. */
export function isPrivateIp(ip) {
  let s = String(ip || '').trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/%.*$/, '');
  if (!s) return true;
  if (s.startsWith('::ffff:')) s = s.slice(7);
  const v = net.isIP(s);
  if (v === 4) {
    const [a, b] = s.split('.').map(Number);
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT / Tailscale
    if (a === 169 && b === 254) return true; // link-local / cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918
    if (a === 192 && b === 168) return true; // RFC1918
    if (a === 192 && b === 0) return true; // IETF protocol / TEST-NET-1
    if (a === 198 && (b === 18 || b === 19)) return true; // benchmark
    if (a >= 224) return true; // multicast / reserved
    return false;
  }
  if (v === 6) {
    if (s === '::' || s === '::1') return true;
    const first = parseInt(s.split(':')[0] || '0', 16);
    if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
    if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    if ((first & 0xff00) === 0xff00) return true; // ff00::/8 multicast
    if (s.startsWith('0:0:0:0:0:ffff:')) return isPrivateIp(s.slice('0:0:0:0:0:ffff:'.length));
    return false;
  }
  return true;
}

const PRIVATE_HOST_RE = /^(localhost|.*\.localhost|.*\.local|.*\.internal|.*\.ts\.net|.*\.home\.arpa)$/i;

export const b64u = (buf) => Buffer.from(buf).toString('base64url');
export const unb64u = (s) => Buffer.from(String(s || ''), 'base64url');

const hmac = (key, data) => crypto.createHmac('sha256', key).update(data).digest();
/** HKDF with one block of output (all Web Push needs: ≤ 32 bytes). */
const hkdf = (salt, ikm, info, len) => hmac(hmac(salt, ikm), Buffer.concat([info, Buffer.from([1])])).subarray(0, len);

/**
 * RFC 8291 aes128gcm: payload → body to POST. keys = the subscription's { p256dh, auth } (base64url).
 * opts.salt / opts.asPrivate only for the test against the RFC example (normally random / a fresh key per message).
 */
export function encrypt(payload, keys, { salt = crypto.randomBytes(16), asPrivate = null, rs = 4096 } = {}) {
  const uaPublic = unb64u(keys?.p256dh);
  const authSecret = unb64u(keys?.auth);
  if (uaPublic.length !== 65 || uaPublic[0] !== 4) throw new Error('bad p256dh key');
  if (authSecret.length < 16) throw new Error('bad auth secret');
  const as = crypto.createECDH('prime256v1');
  if (asPrivate) as.setPrivateKey(asPrivate);
  else as.generateKeys();
  const asPublic = as.getPublicKey();
  const ecdhSecret = as.computeSecret(uaPublic);
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic]);
  const ikm = hkdf(authSecret, ecdhSecret, keyInfo, 32);
  const cek = hkdf(salt, ikm, Buffer.from('Content-Encoding: aes128gcm\0'), 16);
  const nonce = hkdf(salt, ikm, Buffer.from('Content-Encoding: nonce\0'), 12);
  const plain = Buffer.concat([Buffer.from(payload), Buffer.from([2])]); // 0x02: the last (only) record, no padding
  if (plain.length + 16 > rs) throw new Error('payload too large');
  const c = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const ct = Buffer.concat([c.update(plain), c.final(), c.getAuthTag()]);
  const head = Buffer.alloc(21);
  salt.copy(head, 0);
  head.writeUInt32BE(rs, 16);
  head[20] = asPublic.length;
  return Buffer.concat([head, asPublic, ct]);
}

/** A new VAPID key pair: { publicKey: raw uncompressed point, privateKey: d } (both base64url). */
export function generateVapidKeys() {
  const e = crypto.createECDH('prime256v1');
  e.generateKeys();
  return { publicKey: b64u(e.getPublicKey()), privateKey: b64u(e.getPrivateKey()) };
}

function vapidKeyObject({ publicKey, privateKey }) {
  const pub = unb64u(publicKey);
  return crypto.createPrivateKey({ format: 'jwk', key: { kty: 'EC', crv: 'P-256', x: b64u(pub.subarray(1, 33)), y: b64u(pub.subarray(33, 65)), d: privateKey } });
}

/** `Authorization` header value for one endpoint (RFC 8292): ES256 JWT in JOSE (r‖s) form, not DER. */
export function vapidAuthorization(endpoint, vapid, { subject, now = Date.now(), ttlSec = 12 * 3600 } = {}) {
  const aud = new URL(endpoint).origin;
  const head = b64u(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
  const body = b64u(JSON.stringify({ aud, exp: Math.floor(now / 1000) + ttlSec, sub: subject || DEFAULT_SUBJECT }));
  const sig = crypto.sign('sha256', Buffer.from(`${head}.${body}`), { key: vapidKeyObject(vapid), dsaEncoding: 'ieee-p1363' });
  return `vapid t=${head}.${body}.${b64u(sig)}, k=${vapid.publicKey}`;
}
/** The JWT's contact (`sub`): generic on purpose – never the user's e-mail. Apple refuses "localhost" addresses. */
export const DEFAULT_SUBJECT = 'https://domek.sh';

const clip = (s, n) => {
  const t = String(s ?? '');
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

/**
 * The message for one device: Declarative Web Push (iOS 18.4+ needs no service worker for it) + our fields for the
 * service worker elsewhere. navigate must be absolute: the page's address saved with the subscription + #open/….
 * app_badge: where the WebKit example puts it (in notification, a string) and where the WHATWG draft does (top level).
 */
export function pushPayload(ev, { base, badge = null } = {}) {
  const href = ev?.pingHref || ev?.href || '#inbox'; // 210 e3: an item with a ping opens it in the Assistant's panel
  let navigate = href;
  try {
    navigate = new URL(href, base).href;
  } catch {}
  const n = Number.isInteger(badge) && badge >= 0 ? badge : null;
  const msg = {
    web_push: 8030,
    notification: { title: clip(ev?.title || 'domek.sh', 120), body: clip(ev?.body || '', 300), navigate, tag: `inbox:${ev?.id || 'test'}`, lang: 'en', dir: 'ltr', silent: false, ...(n != null ? { app_badge: String(n) } : {}) },
    ...(n != null ? { app_badge: n } : {}),
    zb: { id: ev?.id || null, href, kind: ev?.kind || null, test: !!ev?.test },
  };
  return JSON.stringify(msg);
}

const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('base64url').slice(0, 16);
/** A device's id = a hash of its endpoint (the endpoint itself is a capability – not sent back to pages). */
export const subscriptionId = (endpoint) => sha(endpoint);

/**
 * createWebPush({ file, allowHttp, fetchImpl, now, activeMs }) → the serve side:
 *   publicKey() · status(id) · subscribe(sub, { base, ua }) · unsubscribe(id) · markActive(id) · count()
 *   send(event, { badge }) – every device except one with a focused domek.sh window right now · test(id, { badge })
 * allowHttp: tests only (a local fake push service); real endpoints are https.
 */
export function createWebPush({ file, allowHttp = false, fetchImpl = null, requestImpl = https.request, lookupImpl = (h) => dns.lookup(h, { all: true }), now = () => Date.now(), activeMs = 15_000, onError = null } = {}) {
  if (!file) throw new Error('webpush: file required');
  const seen = new Map(); // device id → last time a page on it said "focused and visible"
  let db = null;

  function load() {
    if (db) return db;
    try {
      db = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      db = null;
    }
    if (!db || typeof db !== 'object') db = {};
    if (!Array.isArray(db.subs) || !db.vapid?.publicKey) db.subs = []; // subscriptions belong to a key
    return db;
  }
  /** The VAPID key pair – made on first use (a status / subscribe), not when serve starts. */
  function vapid() {
    load();
    if (!db.vapid?.publicKey || !db.vapid?.privateKey) {
      db.vapid = { ...generateVapidKeys(), created: new Date(now()).toISOString() };
      db.subs = []; // a new key makes the old subscriptions useless
      save();
    }
    return db.vapid;
  }
  function save() {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(db, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, file);
  }
  const subs = () => load().subs;
  const pub = (s) => ({ id: s.id, ua: s.ua || null, created: s.created || null, lastOk: s.lastOk || null, lastError: s.lastError || null });

  function okEndpoint(endpoint) {
    try {
      const u = new URL(endpoint);
      if (allowHttp && u.protocol === 'http:') return true;
      if (u.protocol !== 'https:') return false;
      if (u.username || u.password) return false;
      if (u.port && u.port !== '443') return false;
      const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
      if (!host || PRIVATE_HOST_RE.test(host)) return false;
      if (net.isIP(host)) return !isPrivateIp(host);
      return true;
    } catch {
      return false;
    }
  }

  /** false = blocked; true = allowHttp (tests); else the checked address to connect to: { address, family }. */
  async function resolvePublicEndpoint(endpoint) {
    if (allowHttp) return true;
    let host;
    try {
      const u = new URL(endpoint);
      if (u.protocol !== 'https:' || u.username || u.password || (u.port && u.port !== '443')) return false;
      host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    } catch {
      return false;
    }
    if (!host || PRIVATE_HOST_RE.test(host)) return false;
    if (net.isIP(host)) return isPrivateIp(host) ? false : { address: host, family: net.isIP(host) };
    try {
      const addrs = await lookupImpl(host);
      if (!Array.isArray(addrs) || !addrs.length) return false;
      const list = addrs.map((a) => (typeof a === 'string' ? a : a?.address));
      if (!list.every((ip) => ip && net.isIP(ip) && !isPrivateIp(ip))) return false;
      return { address: list[0], family: net.isIP(list[0]), all: list.map((ip) => ({ address: ip, family: net.isIP(ip) })) };
    } catch {
      return false;
    }
  }

  async function post(s, payload) {
    const pin = await resolvePublicEndpoint(s.endpoint);
    if (!pin) {
      const at = new Date(now()).toISOString();
      s.lastError = { at, status: 0, text: 'blocked private push endpoint' };
      save();
      return { id: s.id, ok: false, status: 0, error: 'blocked private push endpoint' };
    }
    const keys = vapid();
    const body = encrypt(payload, s.keys);
    const headers = {
      Authorization: vapidAuthorization(s.endpoint, keys, { subject: keys.subject, now: now() }),
      'Content-Encoding': 'aes128gcm',
      'Content-Type': 'application/octet-stream',
      TTL: '86400',
      Urgency: 'high',
    };
    // a real endpoint: connected to the checked address (pinnedPost); fetchImpl / allowHttp: tests with a local service
    const res =
      fetchImpl || pin === true
        ? await (fetchImpl || globalThis.fetch)(s.endpoint, { method: 'POST', redirect: 'error', headers, body })
        : await pinnedPost(s.endpoint, { headers, body }, pin, { requestImpl });
    const at = new Date(now()).toISOString();
    if (res.status >= 200 && res.status < 300) {
      s.lastOk = at;
      s.lastError = null;
      save();
      return { id: s.id, ok: true, status: res.status };
    }
    if (res.status === 404 || res.status === 410) {
      // the browser dropped the subscription (app removed, permission taken back): forget the device
      db.subs = db.subs.filter((x) => x.id !== s.id);
      save();
      return { id: s.id, ok: false, status: res.status, gone: true };
    }
    // Do not reflect arbitrary upstream response bodies back to callers (prevents SSRF response oracle)
    s.lastError = { at, status: res.status, text: `HTTP ${res.status}` };
    save();
    return { id: s.id, ok: false, status: res.status, error: `HTTP ${res.status}` };
  }
  async function deliver(list, ev, badge) {
    const out = await Promise.all(
      list.map((s) =>
        post(s, pushPayload(ev, { base: s.base, badge })).catch((e) => {
          onError?.(e, s);
          return { id: s.id, ok: false, error: e.message };
        }),
      ),
    );
    return out;
  }

  return {
    file,
    publicKey: () => vapid().publicKey,
    count: () => subs().length,
    status(id) {
      const list = subs();
      return { ok: true, publicKey: vapid().publicKey, devices: list.length, subscribed: !!(id && list.some((s) => s.id === id)) };
    },
    /** sub = PushSubscription.toJSON() of a page; base = the page's address (navigate in the message). */
    subscribe(sub, { base, ua, owner = null } = {}) {
      const endpoint = sub?.endpoint;
      if (typeof endpoint !== 'string' || !okEndpoint(endpoint) || endpoint.length > 2000) return { ok: false, error: 'bad push endpoint' };
      const keys = { p256dh: String(sub.keys?.p256dh || ''), auth: String(sub.keys?.auth || '') };
      try {
        encrypt('x', keys); // the keys work (a point on the curve, an auth secret)
      } catch (e) {
        return { ok: false, error: e.message };
      }
      let b = null;
      try {
        const u = new URL(String(base || ''));
        if (u.protocol === 'https:' || u.protocol === 'http:') b = `${u.origin}${u.pathname}`;
      } catch {}
      vapid(); // the page subscribed with this key (status gave it); make sure it is stored
      const id = subscriptionId(endpoint);
      const list = subs().filter((s) => s.id !== id);
      // 127 (P2-2): owner = who subscribed from another device ({ session: dev_… } or { token: fingerprint }) – the
      // subscription goes when that device session is revoked or the master token rotated (pruneOwners)
      const own = owner && typeof owner === 'object' && (owner.session || owner.token) ? { session: owner.session || null, token: owner.token || null } : null;
      list.push({ id, endpoint, keys, base: b, ua: ua ? clip(ua, 160) : null, created: new Date(now()).toISOString(), lastOk: null, lastError: null, ...(own ? { owner: own } : {}) });
      db.subs = list.slice(-20); // a handful of devices; the oldest goes first
      save();
      return { ok: true, id, devices: db.subs.length };
    },
    /**
     * 127 (P2-2): drops the subscriptions of a remote device that lost its access – its session is no longer in
     * `sessions` (a Set of ids), or it used a master token whose fingerprint is not `token`. → number removed
     */
    pruneOwners({ sessions, token } = {}) {
      const list = subs();
      const keep = list.filter((s) => {
        const o = s.owner;
        if (!o) return true;
        if (o.session) return !!sessions?.has?.(o.session);
        if (o.token) return o.token === token;
        return true;
      });
      if (keep.length === list.length) return 0;
      db.subs = keep;
      save();
      return list.length - keep.length;
    },
    unsubscribe(id) {
      const before = subs().length;
      db.subs = subs().filter((s) => s.id !== id);
      if (db.subs.length !== before) save();
      return { ok: true, removed: before - db.subs.length, devices: db.subs.length };
    },
    devices: () => subs().map(pub),
    /** A page on this device is on screen and focused: it shows the Inbox itself (091), no push for a while. */
    markActive(id) {
      if (id) seen.set(String(id), now());
    },
    isActive: (id) => now() - (seen.get(id) || -Infinity) < activeMs,
    async send(ev, { badge = null } = {}) {
      const list = subs().filter((s) => !(now() - (seen.get(s.id) || -Infinity) < activeMs));
      if (!list.length) return [];
      return deliver(list, ev, badge);
    },
    /** "Send test" from Settings: only the device that asked, focused or not. */
    async test(id, { badge = null } = {}) {
      const s = subs().find((x) => x.id === id);
      if (!s) return { ok: false, error: 'This device is not subscribed' };
      const [r] = await deliver([s], { id: `test-${now().toString(36)}`, test: true, kind: 'test', title: 'domek.sh', body: 'Test notification – push works on this device', href: '#inbox' }, badge);
      return r.ok ? { ok: true } : { ok: false, error: r.gone ? 'The browser dropped this subscription – turn push on again' : `Push service answered ${r.status || ''} ${r.error || ''}`.trim() };
    },
  };
}
