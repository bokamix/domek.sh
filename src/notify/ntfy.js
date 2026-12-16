// ntfy as a channel of Inbox events (src/inbox-events.js). Every new Inbox item that needs the user becomes a
// push on the user's ntfy topic: title / short text, click → the PWA (the item's window), and for an approval two `http`
// action buttons (Approve / Deny) – a tap POSTs to `domek serve` at /ntfy/act/<token>. Each button has its own random,
// one-time token valid for 30 min and bound to that one request; using one kills its sibling (Deny after Approve: refused).
// No other authentication on that endpoint – the token is the whole permission, so it is long, single-use and short-lived.
// Questions with one single-choice question of at most 3 options (ntfy's limit) get a button per option; others: click.
//
// Settings: ~/.domek/config.json → ntfy: { enabled, server, topic, token, baseUrl } (never domek.json of a project).
// Nothing is sent while enabled is false; the topic acts as a password (anyone who knows it reads the pushes).
import crypto from 'node:crypto';
import { globalConfig, updateGlobalConfig } from '../core/registry.js';
import { adapterOf, isAgentId } from '../agents/index.js';
import { CMD } from '../core/brand.js';

export const NTFY_DEFAULT_SERVER = 'https://ntfy.sh';
export const ACTION_TTL_MS = 30 * 60_000;
const TOPIC_RE = /^[A-Za-z0-9_-]{1,64}$/;
const TOKEN_RE = /^[A-Za-z0-9_-]{20,100}$/;

/**
 * A topic nobody guesses: 18 random bytes (24 url-safe characters) behind a readable prefix – the app's command
 * (src/brand.js, 128: was "zenobot-"). Only new topics: a saved one is never changed.
 */
export const randomTopic = () => `${CMD}-${crypto.randomBytes(18).toString('base64url')}`;

/** An http(s) URL without query / fragment / trailing slash (a pairing URL's ?token= must never end up in a push). */
export function cleanUrl(v) {
  const s = String(v ?? '').trim();
  if (!s) return '';
  let u;
  try {
    u = new URL(s);
  } catch {
    return null;
  }
  if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.username || u.password || s.length > 300) return null;
  return `${u.origin}${u.pathname.replace(/\/+$/, '')}`;
}

function stored() {
  let c = {};
  try {
    c = globalConfig().ntfy;
  } catch {}
  return c && typeof c === 'object' && !Array.isArray(c) ? c : {};
}

/** The saved settings (cfg) and what Settings shows (no access token – only whether there is one). */
export function ntfyConfig() {
  const c = stored();
  return {
    enabled: c.enabled === true && typeof c.topic === 'string' && TOPIC_RE.test(c.topic),
    server: cleanUrl(c.server) || NTFY_DEFAULT_SERVER,
    topic: typeof c.topic === 'string' && TOPIC_RE.test(c.topic) ? c.topic : '',
    token: typeof c.token === 'string' ? c.token : '',
    baseUrl: cleanUrl(c.baseUrl) || '',
  };
}
export function ntfySettings() {
  const c = ntfyConfig();
  return { ok: true, enabled: c.enabled, server: c.server, topic: c.topic || randomTopic(), topicSaved: !!c.topic, hasToken: !!c.token, baseUrl: c.baseUrl, defaults: { server: NTFY_DEFAULT_SERVER } };
}

/** A patch from Settings checked against the saved values → { ok, cfg } | { ok:false, error }. token: undefined = keep, '' = remove. */
export function mergeSettings(patch, cur = ntfyConfig()) {
  const p = patch && typeof patch === 'object' ? patch : {};
  const cfg = { ...cur };
  if (p.server !== undefined) {
    const s = p.server === '' ? NTFY_DEFAULT_SERVER : cleanUrl(p.server);
    if (!s) return { ok: false, error: 'server: an http(s) address, e.g. https://ntfy.sh' };
    cfg.server = s;
  }
  if (p.topic !== undefined) {
    const t = String(p.topic ?? '').trim();
    if (!TOPIC_RE.test(t)) return { ok: false, error: 'topic: 1–64 letters, digits, - or _' };
    cfg.topic = t;
  }
  if (p.token !== undefined) {
    const t = String(p.token ?? '').trim();
    if (t && (t.length > 300 || /[\s\x00-\x1f]/.test(t))) return { ok: false, error: 'access token: one word, at most 300 characters' };
    cfg.token = t;
  }
  if (p.baseUrl !== undefined) {
    const b = cleanUrl(p.baseUrl);
    if (b === null) return { ok: false, error: 'address of this server: an http(s) address the phone can open, e.g. http://100.64.0.1:7788' };
    cfg.baseUrl = b;
  }
  if (p.enabled !== undefined) cfg.enabled = p.enabled === true;
  if (cfg.enabled && !cfg.topic) return { ok: false, error: 'set a topic first' };
  return { ok: true, cfg };
}
export function setNtfySettings(patch) {
  const m = mergeSettings(patch);
  if (!m.ok) return m;
  try {
    updateGlobalConfig((g) => {
      g.ntfy = { enabled: m.cfg.enabled, server: m.cfg.server, topic: m.cfg.topic, baseUrl: m.cfg.baseUrl, ...(m.cfg.token ? { token: m.cfg.token } : {}) };
      return g;
    });
  } catch (e) {
    return { ok: false, error: e.message };
  }
  return ntfySettings();
}

// ---------- what goes into a push: short, no secrets ----------

const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const oneLine = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
/** Hides what looks like a secret: env assignments, Authorization / Bearer, key=value of token-like names, long random strings. */
export function redact(text) {
  return oneLine(text)
    .replace(/\b(authorization|proxy-authorization)\s*:\s*("[^"]*"|'[^']*'|(?:\w+\s+)?\S+)/gi, '$1: …')
    .replace(/\b(bearer|basic|token)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 …')
    .replace(/\b([A-Za-z_][A-Za-z0-9_]*)=("[^"]*"|'[^']*'|\S+)/g, (m, k) => `${k}=…`)
    .replace(/(--?[A-Za-z][\w-]*(?:token|key|secret|pass(?:word)?|auth)[\w-]*)(=|\s+)("[^"]*"|'[^']*'|\S+)/gi, '$1$2…')
    .replace(/\b(?=[A-Za-z0-9_+/=-]*\d)(?=[A-Za-z0-9_+/=-]*[A-Za-z])[A-Za-z0-9_+/=-]{24,}/g, '…');
}
/** An approval in a few words: the tool and its target – a command without leading VAR=… and at most ~80 characters. */
export function shortAction(approval) {
  const a = approval && typeof approval === 'object' ? approval : {};
  const tool = oneLine(a.title || a.tool || 'tool').slice(0, 40);
  let d = oneLine(a.detail || '');
  if (a.file) d = d.split('/').filter(Boolean).pop() || d;
  d = d.replace(/^(?:(?:export\s+)?[A-Za-z_][A-Za-z0-9_]*=("[^"]*"|'[^']*'|\S*)\s+)+/, '');
  d = clip(redact(d), 80);
  return d ? `${tool}: ${d}` : tool;
}

/**
 * The buttons an item can have (without URLs): [{ label, act }] – an approval, or ≤ max options of one single question
 * (ntfy: 3 actions at most; 096 e2 Telegram passes more).
 */
export function itemButtons(item, max = 3) {
  if (!item) return [];
  if (item.type === 'approval' && (item.termKey || item.chatId) && item.requestId) {
    return [
      { label: 'Approve', act: { kind: 'decision', value: 'allow' } },
      { label: 'Deny', act: { kind: 'decision', value: 'deny' } },
    ];
  }
  if (item.type === 'question') {
    const qs = item.question?.questions;
    const q = Array.isArray(qs) && qs.length === 1 ? qs[0] : null;
    const ch = q && !q.multi && Array.isArray(q.choices) ? q.choices : null;
    if (!ch || !ch.length || ch.length > max || !(item.termKey || item.source?.pty)) return [];
    return ch.map((c, i) => ({ label: clip(oneLine(c), 40), act: { kind: 'pick', index: i } }));
  }
  if (item.type === 'input' && item.inputType === 'choice' && Array.isArray(item.options) && item.options.length && item.options.length <= max && item.runId) {
    return item.options.map((o) => ({ label: clip(oneLine(o), 40), act: { kind: 'choice', value: String(o) } }));
  }
  return [];
}

/**
 * The ntfy JSON message for one Inbox event (ev from itemEvent) and its live item. mint(key, act, group) → a one-time
 * token for a button; no baseUrl → no click and no buttons (the phone would not reach this server).
 */
export function buildMessage(ev, item, { topic, baseUrl = '', mint = null } = {}) {
  const kind = ev?.kind || 'question';
  let text;
  if (item?.type === 'approval') text = `Approval: ${shortAction(item.approval || { title: item.what })}`;
  else if (kind === 'agent') text = clip(oneLine(ev?.body || 'Signed out – sign in again'), 160); // 094
  else if (kind === 'question' && item?.type === 'waiting') text = `Waiting: ${clip(redact(item.text || item.what || ''), 160)}`;
  else text = `Question: ${clip(redact(item?.what ?? ev?.what ?? ''), 160)}`;
  const src = item?.source?.title || ev?.source;
  const msg = {
    topic,
    title: clip(oneLine(ev?.title || 'domek.sh'), 120),
    message: `${text}${src ? `\n${clip(redact(src), 80)}` : ''}`,
    priority: kind === 'approval' ? 5 : 4,
    tags: [kind === 'approval' ? 'lock' : 'speech_balloon'],
  };
  if (baseUrl) {
    msg.click = `${baseUrl}/${ev?.href || '#inbox'}`;
    const buttons = mint ? itemButtons(item) : [];
    if (buttons.length) {
      const group = crypto.randomBytes(8).toString('hex');
      msg.actions = buttons.slice(0, 3).map((b) => ({ action: 'http', label: b.label, url: `${baseUrl}/ntfy/act/${mint(ev.id, b.act, group)}`, method: 'POST', clear: true }));
    }
  }
  return msg;
}

// ---------- one-time tokens ----------

/** createActionTokens({ ttlMs, now }) → { mint(key, act, group), take(token), size } – in memory (a restart drops them). */
export function createActionTokens({ ttlMs = ACTION_TTL_MS, now = () => Date.now(), max = 500 } = {}) {
  const map = new Map(); // token → { key, act, group, exp, used }
  const prune = () => {
    const t = now();
    for (const [k, r] of map) if (r.exp + ttlMs < t) map.delete(k); // kept a while after expiry: "expired", not "unknown"
    while (map.size > max) map.delete(map.keys().next().value);
  };
  function mint(key, act, group = null) {
    prune();
    const token = crypto.randomBytes(32).toString('base64url');
    map.set(token, { key, act, group, exp: now() + ttlMs, used: false });
    return token;
  }
  /** → { ok, key, act } (the token and its siblings are used up) | { ok:false, code, error }. */
  function take(token) {
    if (typeof token !== 'string' || !TOKEN_RE.test(token)) return { ok: false, code: 404, error: 'unknown link' };
    const r = map.get(token);
    if (!r) return { ok: false, code: 404, error: 'unknown link – it may come from before a restart of domek.sh; open the app' };
    if (r.used) return { ok: false, code: 409, error: 'already used – this request was answered from this notification' };
    if (now() > r.exp) return { ok: false, code: 410, error: 'expired – open the app to answer' };
    r.used = true;
    if (r.group) for (const o of map.values()) if (o.group === r.group) o.used = true;
    return { ok: true, key: r.key, act: r.act };
  }
  return { mint, take, size: () => map.size };
}

/**
 * Carries out a button for the item it was made for (looked up again by key – the request may be gone).
 * deps: { termDecide(key, rid, d), chatDecide(dir, chatId, rid, d), ptyAnswer(id, qid, answers), answerInput(runId, rid, a) }.
 */
export async function performAction(item, act, deps) {
  if (!item) return { ok: false, code: 410, error: 'this request is no longer waiting – it was answered or has ended' };
  const a = act || {};
  if (item.type === 'approval' && a.kind === 'decision') {
    if (a.value !== 'allow' && a.value !== 'deny') return { ok: false, code: 400, error: 'invalid decision' };
    if (item.termKey) return deps.termDecide(item.termKey, item.requestId, a.value);
    if (item.chatId) return deps.chatDecide(item.dir, item.chatId, item.requestId, a.value);
  }
  if (item.type === 'question' && a.kind === 'pick' && Number.isInteger(a.index)) {
    const answers = [{ pick: a.index }];
    if (item.termKey) return deps.termDecide(item.termKey, item.requestId, { answers });
    if (item.source?.pty && item.question?.id != null) return deps.ptyAnswer(item.source.pty, item.question.id, answers);
  }
  if (item.type === 'input' && a.kind === 'choice' && item.runId) return deps.answerInput(item.runId, item.requestId, { choice: a.value });
  if (a.kind === 'text') return performText(item, a.text, deps);
  return { ok: false, code: 409, error: 'this request cannot be answered from a notification – open the app' };
}

/**
 * can a free text answer this item (a reply in a messenger)? An approval never – only its buttons decide it.
 * A single question (Claude's AskUserQuestion of a terminal, Hermes's clarify), a session that asks something, and
 * an automation's text / choice request (a choice: only one of its options, exactly).
 */
export function acceptsText(item) {
  if (!item) return false;
  if (item.type === 'waiting') return !!item.source?.pty;
  if (item.type === 'input') return !!item.runId && !!item.requestId && (item.inputType === 'text' || item.inputType === 'choice');
  if (item.type === 'question') {
    const qs = item.question?.questions;
    if (!Array.isArray(qs) || qs.length !== 1) return false;
    if (item.termKey && item.requestId) return true;
    // a question an agent asks on its screen only (agy's picker) is answered there, not with a reply
    const ag = item.source?.agent;
    return !!item.source?.pty && item.question?.id != null && !(isAgentId(ag) && adapterOf(ag).live.screenQuestions);
  }
  return false;
}
/** The text answer of acceptsText items → the same calls as the app's Inbox. deps: performAction's + ptyReply(id, text). */
export async function performText(item, text, deps) {
  if (!item) return { ok: false, code: 410, error: 'this request is no longer waiting – it was answered or has ended' };
  const t = String(text ?? '').trim();
  if (!t) return { ok: false, code: 400, error: 'empty answer' };
  if (t.length > 4000) return { ok: false, code: 400, error: 'the answer is too long' };
  if (!acceptsText(item)) return { ok: false, code: 409, error: 'this request cannot be answered with text – use its buttons or open the app' };
  if (item.type === 'waiting') return deps.ptyReply(item.source.pty, t);
  if (item.type === 'input') {
    if (item.inputType === 'text') return deps.answerInput(item.runId, item.requestId, { text: t });
    const opt = (item.options || []).find((o) => String(o).toLowerCase() === t.toLowerCase());
    if (opt == null) return { ok: false, code: 400, error: `choose one of: ${(item.options || []).join(', ')}` };
    return deps.answerInput(item.runId, item.requestId, { choice: String(opt) });
  }
  const q = item.question.questions[0] || {};
  const n = Array.isArray(q.choices) ? q.choices.length : 0;
  const answers = [!n ? { text: t } : q.multi ? { picks: [], other: true, text: t } : { pick: 'other', text: t }];
  if (item.termKey) return deps.termDecide(item.termKey, item.requestId, { answers });
  return deps.ptyAnswer(item.source.pty, item.question.id, answers);
}

/** POST of one JSON message to the ntfy server (its root URL; the topic is in the body). → { ok, status } | { ok:false, error }. */
export async function publish(cfg, msg, { fetchImpl = globalThis.fetch, timeoutMs = 10_000 } = {}) {
  try {
    const headers = { 'Content-Type': 'application/json' };
    if (cfg.token) headers.Authorization = `Bearer ${cfg.token}`;
    const r = await fetchImpl(`${cfg.server}/`, { method: 'POST', headers, body: JSON.stringify(msg), signal: AbortSignal.timeout(timeoutMs) });
    if (!r.ok) {
      const t = await r.text().catch(() => '');
      return { ok: false, status: r.status, error: `ntfy answered ${r.status}${t ? `: ${clip(oneLine(t), 160)}` : ''}` };
    }
    return { ok: true, status: r.status };
  } catch (e) {
    return { ok: false, error: `ntfy not reached: ${e?.cause?.code || e?.message || e}` };
  }
}

/**
 * The channel of one server. getItem(key) → the live Inbox item (or null); deps: as performAction; config(): ntfyConfig.
 * → { onEvent(ev), act(token), test(patch), status(), tokens }
 */
export function createNtfy({ getItem, deps, config = ntfyConfig, fetchImpl = globalThis.fetch, now = () => Date.now(), ttlMs = ACTION_TTL_MS, onChange = null } = {}) {
  const tokens = createActionTokens({ ttlMs, now });
  let last = null; // { at, ok, error } of the last push
  let lastPing = null; // the test button pressed (it proves http actions work on the phone)

  async function onEvent(ev) {
    const cfg = config();
    if (!cfg.enabled || !ev?.id) return null;
    let item = null;
    try {
      item = await getItem(ev.id);
    } catch {}
    const msg = buildMessage(ev, item, { topic: cfg.topic, baseUrl: cfg.baseUrl, mint: tokens.mint });
    const r = await publish(cfg, msg, { fetchImpl });
    last = { at: new Date(now()).toISOString(), ok: r.ok, error: r.error || null };
    return r;
  }
  async function act(token) {
    const t = tokens.take(token);
    if (!t.ok) return t;
    if (t.act?.kind === 'ping') {
      lastPing = new Date(now()).toISOString();
      return { ok: true, message: 'Test button works – domek.sh got it.' };
    }
    let item = null;
    try {
      item = await getItem(t.key);
    } catch {}
    let r;
    try {
      r = await performAction(item, t.act, deps);
    } catch (e) {
      r = { ok: false, error: e.message };
    }
    if (r?.ok) {
      onChange?.();
      return { ok: true, message: t.act.kind === 'decision' ? (t.act.value === 'allow' ? 'Approved.' : 'Denied.') : 'Answer sent.' };
    }
    return { ok: false, code: r?.code || 409, error: r?.error || 'not done' };
  }
  /** A test push with the saved settings changed by patch (not saved); with a base URL also a test button. */
  async function test(patch, { button = true } = {}) {
    const m = mergeSettings(patch, config());
    if (!m.ok) return m;
    const cfg = m.cfg;
    if (!cfg.topic) return { ok: false, error: 'set a topic first' };
    // button: false – the desktop app (its tokens are not the server's, a tap would only say "unknown link")
    const withButton = button && !!cfg.baseUrl;
    const msg = { topic: cfg.topic, title: 'domek.sh: test', message: withButton ? 'ntfy works. Tap “Test button” to check that buttons reach domek.sh from this phone.' : cfg.baseUrl ? 'ntfy works.' : 'ntfy works. Set the address of this server to get Approve / Deny buttons.', priority: 3, tags: ['white_check_mark'] };
    if (cfg.baseUrl) msg.click = `${cfg.baseUrl}/#inbox`;
    if (withButton) {
      msg.actions = [{ action: 'http', label: 'Test button', url: `${cfg.baseUrl}/ntfy/act/${tokens.mint('test', { kind: 'ping' })}`, method: 'POST', clear: true }];
    }
    const r = await publish(cfg, msg, { fetchImpl });
    return r.ok ? { ok: true, sentTo: `${cfg.server}/${cfg.topic}` } : r;
  }
  const status = () => ({ last, lastPing });
  return { onEvent, act, test, status, tokens };
}
