// Webhook trigger: a small HTTP listener in the daemon (`domek daemon`) that starts automations with
// "webhook": true on `POST /hooks/<key>/<token>` (or `POST /hooks/<key>` + `Authorization: Bearer <token>`).
//
// - <key> = "<6+ hex of sha256(project path)>-<task id>": task ids repeat between projects, the hash prefix makes the
//   address unique; it is stored in ~/.domek/hooks.json and stays the same when the token is rotated.
// - tokens live only in ~/.domek/hooks.json (0600), never in domek.json, logs or history (masked "***").
// - wrong/missing token, unknown key, a disabled / invalid / unapproved task → 404 (existence is not revealed);
//   a method other than POST → 405; body over 256 KB → 413; too many requests or a full queue → 429.
// - files (022 e2, src/webhookfiles.js): JSON "files": [{ name, contentBase64, input? }] or multipart/form-data, up to
//   10 files × 25 MB (64 MB per request) → .domek/uploads/<runId>/, listed in the prompt, a declared "file" input
//   of the same name gets the file; a malformed body → 400.
// - the answer comes at once: 202 {status:"started", runId} or 202 {status:"queued", position} when a run of the task
//   is still going (queue of 5 per task). A repeated X-GitHub-Delivery / Idempotency-Key → 200 {status:"duplicate"}.
// - the body + selected headers go to <data>/inputs/<runId>/request.json (data outside the project, 112) or
//   <project>/.domek/inputs/<runId>.json (an old project with .domek/ in it); the prompt gets the path and a note
//   that it is untrusted data (src/runner.js promptWithInput).
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { homeDir, canon, globalConfig } from '../core/registry.js';
import { listRuns } from '../core/store.js';
import { tokenMatches, randomToken } from '../guards/secret.js';
import { extractFiles, mayCarryFiles, HOOK_FILES_BODY } from '../files/webhookfiles.js';

const isLoopbackHost = (h) => /^(127\.\d+\.\d+\.\d+|::1|localhost)$/i.test(String(h || '').replace(/^\[|\]$/g, ''));

export const DEFAULT_HOOKS_PORT = 7789;
export const DEFAULT_HOOKS_HOST = '127.0.0.1';
export const MAX_BODY = 256 * 1024;
export const QUEUE_LIMIT = 5;
export const RATE_MAX = 30; // requests per hook per minute
const RATE_WINDOW_MS = 60 * 1000;
const SEEN_MAX = 500; // remembered delivery ids per hook
const RETRY_LISTEN_MS = 60 * 1000;
const DUMMY = randomToken(); // compared against for unknown keys, so timing does not tell them apart

// ---------- hooks.json: tokens ----------

export const hooksFile = () => path.join(homeDir(), 'hooks.json');

export function readHooks() {
  try {
    const d = JSON.parse(fs.readFileSync(hooksFile(), 'utf8'));
    return { hooks: Array.isArray(d?.hooks) ? d.hooks.filter((h) => h && typeof h === 'object') : [] };
  } catch {
    return { hooks: [] };
  }
}

function writeHooks(data) {
  const p = hooksFile();
  const tmp = `${p}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, p);
  try {
    fs.chmodSync(p, 0o600);
  } catch {}
}

const projectHash = (dir) => crypto.createHash('sha256').update(canon(dir)).digest('hex');

/** The hook entry of a task, or null. */
export function getHook(projectDir, id) {
  const project = canon(projectDir);
  return readHooks().hooks.find((h) => h.project === project && h.id === id) || null;
}

/** The hook of a task – created (with a new token) when missing. */
export function ensureHook(projectDir, id, { rotate = false } = {}) {
  const project = canon(projectDir);
  const data = readHooks();
  let h = data.hooks.find((x) => x.project === project && x.id === id);
  if (h && !rotate && h.token) return h;
  if (!h) {
    const hash = projectHash(project);
    let key = null;
    for (let len = 6; len <= hash.length && !key; len += 2) {
      const k = `${hash.slice(0, len)}-${id}`;
      if (!data.hooks.some((x) => x.key === k)) key = k;
    }
    h = { key, project, id, createdAt: new Date().toISOString() };
    data.hooks.push(h);
  }
  if (h.token) h.rotatedAt = new Date().toISOString();
  h.token = randomToken(24);
  writeHooks(data);
  return h;
}

export const rotateHook = (projectDir, id) => ensureHook(projectDir, id, { rotate: true });

/** Where the listener runs: hooksHost / hooksPort in ~/.domek/config.json. Non-loopback requires hooksAllowRemote: true. */
export function hooksAddress(cfg = globalConfig()) {
  const port = Number.isInteger(cfg.hooksPort) && cfg.hooksPort >= 0 && cfg.hooksPort <= 65535 ? cfg.hooksPort : DEFAULT_HOOKS_PORT;
  const rawHost = typeof cfg.hooksHost === 'string' && cfg.hooksHost.trim() ? cfg.hooksHost.trim() : DEFAULT_HOOKS_HOST;
  const clamped = !isLoopbackHost(rawHost) && cfg.hooksAllowRemote !== true;
  return { host: clamped ? DEFAULT_HOOKS_HOST : rawHost, port, clamped, requestedHost: rawHost };
}

/** Computes `sha256=<hex>` HMAC-SHA256 for webhook signing / verification (GitHub-compatible when ts is omitted). */
export function signWebhookBody(secret, rawBody, timestamp = null) {
  const buf = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody ?? ''), 'utf8');
  const h = crypto.createHmac('sha256', String(secret || ''));
  if (timestamp != null && timestamp !== '') {
    h.update(String(timestamp));
    h.update('.');
  }
  h.update(buf);
  return `sha256=${h.digest('hex')}`;
}

/**
 * Verifies X-Hub-Signature-256 or X-Zeno-Signature-256 (constant-time HMAC-SHA256 over the raw body).
 * If X-Zeno-Timestamp is present, rejects skew > maxSkewMs (default 5 min) and checks `HMAC(secret, "<ts>.<body>")`.
 */
export function verifyHmacSignature(secret, rawBody, headers = {}, { now = Date.now(), maxSkewMs = 5 * 60_000 } = {}) {
  if (!secret) return false;
  const sigHeader = String(headers['x-zeno-signature-256'] || headers['x-hub-signature-256'] || '').trim();
  const m = /^sha256=([0-9a-f]{64})$/i.exec(sigHeader);
  if (!m) return false;
  const tsRaw = headers['x-zeno-timestamp'];
  let ts = null;
  if (tsRaw != null && String(tsRaw).trim() !== '') {
    const n = Number(String(tsRaw).trim());
    if (!Number.isFinite(n)) return false;
    const ms = n < 1e12 ? n * 1000 : n;
    if (Math.abs(now - ms) > maxSkewMs) return false;
    ts = String(tsRaw).trim();
  }
  const expected = signWebhookBody(secret, rawBody, ts).slice(7);
  const a = Buffer.from(m[1].toLowerCase(), 'hex');
  const b = Buffer.from(expected, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** Host as it goes into a URL (a wildcard bind is reached via 127.0.0.1 from this machine). */
export function urlHost(host) {
  const h = !host || host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host;
  return h.includes(':') && !h.startsWith('[') ? `[${h}]` : h;
}

export function hookUrl(hook, { host, port } = hooksAddress()) {
  return `http://${urlHost(host)}:${port}/hooks/${hook.key}/${hook.token}`;
}

// ---------- request input ----------

const HEADER_DENY = /authorization|cookie|token|secret|signature|password|api-key/i;
const HEADER_PICK = new Set(['content-type', 'user-agent', 'idempotency-key', 'x-request-id', 'x-github-hook-id', 'x-github-hook-installation-target-type']);

/** Headers that go to the agent: content type, user agent, event/delivery names – never credentials. */
export function pickHeaders(headers) {
  const out = {};
  for (const [k, v] of Object.entries(headers || {})) {
    const name = k.toLowerCase();
    if (HEADER_DENY.test(name)) continue;
    if (HEADER_PICK.has(name) || /^x-[a-z0-9-]*-(event|delivery)$/.test(name)) out[name] = String(v).slice(0, 500);
  }
  return out;
}

/** Delivery id for duplicate detection (GitHub's X-GitHub-Delivery, the generic Idempotency-Key). */
export function deliveryIdOf(headers) {
  const v = headers['x-github-delivery'] || headers['idempotency-key'];
  return v ? String(v).slice(0, 200) : null;
}

// ---------- the listener ----------

const send = (res, status, obj, headers = {}) => {
  if (res.headersSent) return;
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(JSON.stringify(obj) + '\n');
};
const NOT_FOUND = { error: 'not found' };

export class HookServer {
  /**
   * hub: the daemon's Hub (engines by canonical project path). host/port override config.json (tests: port 0).
   * log: general messages (start, port in use); per-project messages go to the project's scheduler.log.
   */
  constructor({ hub, host, port, log, rateMax = RATE_MAX, queueLimit = QUEUE_LIMIT, maxBody = MAX_BODY, maxFilesBody = HOOK_FILES_BODY, allowRemote, requireHmac, allowUrlToken } = {}) {
    this.maxFilesBody = maxFilesBody;
    this.hub = hub;
    this.override = { host, port, allowRemote, requireHmac, allowUrlToken };
    this.log = log || ((m) => hub?.echo && process.stdout.write(`${new Date().toISOString()} ${m}\n`));
    this.rateMax = rateMax;
    this.queueLimit = queueLimit;
    this.maxBody = maxBody;
    this.server = null;
    this.queues = new Map(); // key -> [{ input, deliveryId }]
    this.seen = new Map(); // key -> Map(deliveryId -> { at, runId })
    this.hits = new Map(); // key -> [timestamps]
    this.warned = new Set();
    this.failedAt = 0;
  }

  address() {
    const cfg = globalConfig();
    const a = hooksAddress(cfg);
    const rawHost = this.override.host ?? a.requestedHost;
    const allowRemote = this.override.allowRemote ?? cfg.hooksAllowRemote === true;
    const clamped = !isLoopbackHost(rawHost) && !allowRemote;
    return { host: clamped ? DEFAULT_HOOKS_HOST : rawHost, port: this.override.port ?? a.port, clamped, requestedHost: rawHost };
  }

  /** Webhook tasks the hub knows about (also logs config warnings once). */
  webhookTasks() {
    const out = [];
    for (const e of this.hub.engines.values()) {
      for (const s of e.schedules) {
        if (!s.webhook) continue;
        out.push({ engine: e, s });
        if (s.warning && !this.warned.has(`${e.projectDir}\n${s.id}\n${s.warning}`)) {
          this.warned.add(`${e.projectDir}\n${s.id}\n${s.warning}`);
          this.hub.logger(e.projectDir)(`[${s.name}] warning: ${s.warning}`);
        }
      }
    }
    return out;
  }

  /** Daemon: listen only while some project has a webhook task. Called every few seconds. */
  sync() {
    try {
      const want = this.webhookTasks().length > 0;
      if (want && !this.server && !this.starting && Date.now() - this.failedAt > RETRY_LISTEN_MS) this.listen().catch(() => {});
      else if (!want && this.server && !this.queues.size) this.closeServer();
      this.drainAll();
    } catch (e) {
      this.log(`webhooks: ${e.message}`);
    }
  }

  start() {
    this.timer = setInterval(() => this.sync(), 3000);
    this.timer.unref?.();
    this.sync();
    return this;
  }

  /** Starts listening. Resolves { host, port, url }; a busy port is logged once per retry, the daemon keeps going. */
  listen() {
    const { host, port, clamped, requestedHost } = this.address();
    if (clamped) this.log(`webhooks: refused non-loopback host "${requestedHost}" (set "hooksAllowRemote": true in config.json to opt in) – binding to ${host}`);
    this.starting = true;
    return new Promise((resolve, reject) => {
      const srv = http.createServer((req, res) => this.handle(req, res));
      srv.requestTimeout = 60 * 1000;
      srv.headersTimeout = 20 * 1000;
      srv.once('error', (e) => {
        this.starting = false;
        this.failedAt = Date.now();
        // logged once – the retry every minute stays quiet until it works
        if (!this.reportedFailure) this.log(
          e.code === 'EADDRINUSE'
            ? `webhooks: port ${port} on ${host} is already in use (another domek daemon?) – webhooks are off; set "hooksPort" in ${path.join(homeDir(), 'config.json')} (retrying every minute)`
            : `webhooks: cannot listen on ${host}:${port}: ${e.message}`,
        );
        this.reportedFailure = true;
        reject(e);
      });
      srv.listen(port, host, () => {
        this.starting = false;
        this.reportedFailure = false;
        this.server = srv;
        const p = srv.address().port;
        this.port = p;
        this.url = `http://${urlHost(host)}:${p}`;
        this.log(`webhooks: listening on ${this.url}/hooks/…${isLoopbackHost(host) ? '' : ' (NOT loopback – reachable from the network, only the tokens protect it)'}`);
        resolve({ host, port: p, url: this.url });
      });
    });
  }

  closeServer() {
    const srv = this.server;
    this.server = null;
    if (!srv) return Promise.resolve();
    return new Promise((ok) => {
      srv.close(() => ok());
      srv.closeAllConnections?.();
    });
  }

  close() {
    this.closed = true;
    this.queues.clear(); // a run finishing later must not start queued requests of a closed listener
    clearInterval(this.timer);
    clearInterval(this.drainTimer);
    this.drainTimer = null;
    return this.closeServer();
  }

  /** Resolves a hook entry to a runnable task – null when it must look like it does not exist. */
  target(hook) {
    const engine = this.hub.engines.get(hook.project);
    if (!engine) return null;
    const s = engine.schedules.find((x) => x.id === hook.id);
    if (!s || !s.webhook || !s.enabled || s.error) return null;
    if (engine.checkApproval()) return null; // found automatically / command changed – waits for approval
    return { engine, s };
  }

  busy(engine, s) {
    if ([...engine.active.values()].some((r) => r.scheduleId === s.id)) return true;
    return listRuns(engine.projectDir).some((r) => r.scheduleId === s.id && r.status === 'running');
  }

  rateOk(key, now = Date.now()) {
    const list = (this.hits.get(key) || []).filter((t) => now - t < RATE_WINDOW_MS);
    list.push(now);
    this.hits.set(key, list);
    return list.length <= this.rateMax;
  }

  remember(key, deliveryId, runId) {
    if (!deliveryId) return;
    const m = this.seen.get(key) || new Map();
    m.set(deliveryId, { at: Date.now(), runId });
    while (m.size > SEEN_MAX) m.delete(m.keys().next().value);
    this.seen.set(key, m);
  }

  duplicateOf(key, deliveryId, engine, s) {
    if (!deliveryId) return null;
    const m = this.seen.get(key)?.get(deliveryId);
    if (m) return { runId: m.runId || null };
    const r = listRuns(engine.projectDir).find((x) => x.scheduleId === s.id && x.deliveryId === deliveryId);
    return r ? { runId: r.id } : null;
  }

  start1(hook, t, item) {
    const { run, done } = t.engine.fire(t.s, 'webhook', null, { input: item.input, extra: item.deliveryId ? { deliveryId: item.deliveryId } : null });
    this.hub.logger(t.engine.projectDir)(`[${t.s.name}] webhook /hooks/${hook.key}/***: started ${run.id}`);
    done.then(
      () => this.drain(hook.key),
      () => this.drain(hook.key),
    );
    return run;
  }

  drain(key) {
    if (this.closed) return;
    let item = null;
    try {
      const q = this.queues.get(key);
      if (!q?.length) return this.queues.delete(key);
      const hook = readHooks().hooks.find((h) => h.key === key);
      const t = hook && this.target(hook);
      if (!t) {
        // task removed / disabled / token gone meanwhile – queued requests are dropped
        this.queues.delete(key);
        this.log(`webhooks: ${q.length} queued request(s) for /hooks/${key}/*** dropped – the task is no longer available`);
        return;
      }
      if (this.busy(t.engine, t.s)) return;
      item = q.shift();
      if (!q.length) this.queues.delete(key);
      const run = this.start1(hook, t, item);
      if (item.deliveryId) this.remember(key, item.deliveryId, run.id);
    } catch (e) {
      // a retry of this delivery must be accepted again, not answered "duplicate"
      if (item?.deliveryId) this.seen.get(key)?.delete(item.deliveryId);
      this.log(`webhooks: queue error for /hooks/${key}/***: ${e.message}`);
    } finally {
      this.armDrain();
    }
  }

  drainAll() {
    for (const key of [...this.queues.keys()]) this.drain(key);
  }

  /** A queued run may wait for a run of another process (TUI, domek run) – nobody tells us when it ends. */
  armDrain() {
    if (this.queues.size && !this.drainTimer) {
      this.drainTimer = setInterval(() => this.drainAll(), 2000);
      this.drainTimer.unref?.();
    } else if (!this.queues.size && this.drainTimer) {
      clearInterval(this.drainTimer);
      this.drainTimer = null;
    }
  }

  handle(req, res) {
    try {
      this.handleUnsafe(req, res);
    } catch (e) {
      this.log(`webhooks: request error: ${e.message}`);
      send(res, 500, { error: 'internal error' });
    }
  }

  handleUnsafe(req, res) {
    const p = String(req.url || '').split('?')[0];
    if (p !== '/hooks' && !p.startsWith('/hooks/')) {
      req.resume();
      return send(res, 404, NOT_FOUND);
    }
    if (req.method !== 'POST') {
      req.resume();
      return send(res, 405, { error: 'method not allowed – use POST' }, { Allow: 'POST' });
    }
    const cfg = globalConfig();
    const allowUrlToken = this.override.allowUrlToken ?? cfg.hooksAllowUrlToken !== false;
    const requireHmac = this.override.requireHmac ?? cfg.hooksRequireHmac === true;
    const parts = p.slice('/hooks/'.length).split('/');
    if (parts.length && parts[parts.length - 1] === '') parts.pop(); // trailing slash
    let key = null;
    let urlToken = null;
    try {
      key = parts.length >= 1 && parts.length <= 2 ? decodeURIComponent(parts[0]) : null;
      urlToken = parts.length === 2 ? decodeURIComponent(parts[1]) : null;
    } catch {}
    if (urlToken && !allowUrlToken) {
      req.resume();
      return send(res, 404, NOT_FOUND);
    }
    let given = urlToken;
    if (!given) {
      const m = /^Bearer\s+(\S+)\s*$/i.exec(String(req.headers.authorization || ''));
      given = m ? m[1] : null;
    }
    const hasHmacHeader = !!(req.headers['x-zeno-signature-256'] || req.headers['x-hub-signature-256']);
    const hook = key ? readHooks().hooks.find((h) => h.key === key) : null; // read every time: `domek hook rotate` runs elsewhere
    const tokenOk = !requireHmac && tokenMatches(given || '', hook?.token || DUMMY) && !!hook?.token;
    const hmacPending = !tokenOk && hasHmacHeader && !!hook?.token;
    const t = tokenOk || hmacPending ? this.target(hook) : null;
    if (!t) {
      req.resume();
      return send(res, 404, NOT_FOUND);
    }
    const label = `/hooks/${hook.key}/***`;
    if (!this.rateOk(hook.key)) {
      req.resume();
      this.hub.logger(t.engine.projectDir)(`[${t.s.name}] webhook ${label}: rate limit (${this.rateMax}/min) – 429`);
      return send(res, 429, { error: `too many requests (limit ${this.rateMax} per minute)` }, { 'Retry-After': '60' });
    }
    // JSON / multipart may carry files (src/webhookfiles.js): a larger limit while streaming, the usual one for the
    // rest of the body after the files are taken out
    const limit = mayCarryFiles(req.headers['content-type']) ? Math.max(this.maxBody, this.maxFilesBody) : this.maxBody;
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > limit) {
      req.resume();
      return send(res, 413, { error: `body too large (limit ${limit} bytes)` }, { Connection: 'close' });
    }
    const chunks = [];
    let size = 0;
    let tooBig = false;
    req.on('data', (c) => {
      if (tooBig) return;
      size += c.length;
      if (size > limit) {
        tooBig = true;
        chunks.length = 0;
        send(res, 413, { error: `body too large (limit ${limit} bytes)` }, { Connection: 'close' });
        return;
      }
      chunks.push(c);
    });
    req.on('error', () => {});
    req.on('end', () => {
      if (tooBig) return;
      try {
        const rawBody = Buffer.concat(chunks);
        if (hmacPending && !verifyHmacSignature(hook.secret || hook.token, rawBody, req.headers)) {
          return send(res, 404, NOT_FOUND);
        }
        this.accept(hook, req, res, rawBody, label);
      } catch (e) {
        this.hub.logger(hook.project)(`webhook ${label}: error: ${e.message}`);
        send(res, 500, { error: 'failed to start the run' });
      }
    });
  }

  accept(hook, req, res, body, label) {
    const t = this.target(hook); // the config may have changed while the body was arriving
    if (!t) return send(res, 404, NOT_FOUND);
    const deliveryId = deliveryIdOf(req.headers);
    const log = this.hub.logger(t.engine.projectDir);
    const queue = this.queues.get(hook.key) || [];
    const dup = this.duplicateOf(hook.key, deliveryId, t.engine, t.s) || (deliveryId && queue.some((q) => q.deliveryId === deliveryId) ? { runId: null } : null);
    if (dup) {
      log(`[${t.s.name}] webhook ${label}: duplicate delivery ${deliveryId} – skipped`);
      return send(res, 200, { status: 'duplicate', deliveryId, ...(dup.runId ? { runId: dup.runId } : { queued: true }) });
    }
    const x = extractFiles(body, req.headers['content-type'], { maxBody: this.maxBody });
    if (!x.ok) {
      log(`[${t.s.name}] webhook ${label}: ${x.error} – ${x.code}`);
      return send(res, x.code, { error: x.error });
    }
    const headers = pickHeaders(req.headers);
    if (x.contentType) headers['content-type'] = x.contentType; // multipart → its text fields as JSON
    const input = { body: x.body, headers, receivedAt: new Date().toISOString(), ...(x.files.length ? { files: x.files } : {}) };
    if (queue.length || this.busy(t.engine, t.s)) {
      if (queue.length >= this.queueLimit) {
        log(`[${t.s.name}] webhook ${label}: queue full (${this.queueLimit}) – 429`);
        return send(res, 429, { error: `a run is in progress and the queue is full (${this.queueLimit})` }, { 'Retry-After': '60' });
      }
      queue.push({ input, deliveryId });
      this.queues.set(hook.key, queue);
      this.remember(hook.key, deliveryId, null);
      this.armDrain();
      log(`[${t.s.name}] webhook ${label}: queued (position ${queue.length})`);
      return send(res, 202, { status: 'queued', position: queue.length });
    }
    const run = this.start1(hook, t, { input, deliveryId });
    this.remember(hook.key, deliveryId, run.id);
    return send(res, 202, { status: 'started', runId: run.id });
  }
}
