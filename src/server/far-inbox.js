// 260 e4: what waits for the user on the other computers – read from each one's own Inbox and kept here, for the one list
// "Needs you" / Inbox, its counters and the notifications. Used by domek serve and by the desktop app (which takes it from
// a serve running on this computer when there is one, so a computer is not asked twice).
//  - only the Inbox a computer has of ITSELF is asked for (its `inbox`, what it collected is never in there) and what is
//    collected here is told only to our own pages (`otherInboxes`, a HOME method of machine-split.js: never forwarded) –
//    so two computers with each other on their lists do not hand items back and forth
//  - what comes is untrusted: known types and fields only, limits of count and length, text as text; the links are built
//    here from OUR id of the computer and a checked target (cleanItems)
//  - every computer is looked at on its own: a slow one holds up nobody; one that does not answer is asked less and less
//    often, its items leave the lists after a second miss (had: how many there were and when – never shown as current)
//  - events (Web Push, the page's and the app's notifications): the first look at a computer is silent; back after being
//    away or many at once = one notification with the number
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createInboxEvents, itemTarget, targetHref } from '../notify/inbox-events.js';
import { answerPreview } from '../notify/inbox-wait.js';
import { accessMarks, askComputer, computersFile, listComputers, ownName } from './computers.js';

const MB = 1024 * 1024;
export const MAX_ITEMS = 100; // of one computer – the newest
const MAX_SCAN = 2000;
const MAX_ANSWER = 2 * MB;
const EVERY_MS = 8000;
const RETRY_MS = 3000; // after the first miss – a single lost answer changes nothing
const AWAY_MS = [10_000, 20_000, 40_000, 60_000];
const STALE_EVERY_MS = 60_000; // the sessions left alone change slowly
const TIMEOUT_MS = 6000;
const FEW = 3; // more new ones than this in one look: one notification with the number
const BURST = 12; // notifications of one computer in BURST_MS at most
const BURST_MS = 5 * 60_000;

// ---------- one item, checked ----------
const TYPES = new Set(['approval', 'input', 'missing_output', 'question', 'waiting', 'unseen', 'agent', 'paid_api', 'not_delivered', 'left', 'draft']);
const IN_INBOX = new Set(['agent', 'paid_api', 'not_delivered', 'draft']); // what is decided on a card of its Inbox, not in a session
const KINDS = new Set(['terminal', 'chat', 'run', 'agent', 'message']);
const ID = /^[\w.:@+-]{1,200}$/;
const AGENT = /^[a-z][a-z0-9-]{0,29}$/;
const AGENT_NAMES = { claude: 'Claude', hermes: 'Hermes', antigravity: 'Antigravity', codex: 'Codex' };

/** One line of plain text: no control, bidi or invisible characters. */
const line = (v, max) => {
  if (typeof v !== 'string') return '';
  const s = v.slice(0, max * 4).replace(/[\p{C}\p{Zl}\p{Zp}\s]+/gu, ' ').trim();
  return s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s;
};
const idOr = (v) => (typeof v === 'string' && ID.test(v) ? v : null);
// eslint-disable-next-line no-control-regex
const dirOr = (v) => (typeof v === 'string' && v.length <= 1000 && /^(\/|[A-Za-z]:\\)/.test(v) && !/[\u0000-\u001f\u007f]/.test(v) ? v : null);
const hash = (s) => crypto.createHash('sha1').update(s).digest('hex').slice(0, 16);

/** An Inbox item as a computer sent it → the fields we know, checked; null: nothing we would show. Clean stays clean. */
export function cleanItem(raw, now = Date.now()) {
  if (!raw || typeof raw !== 'object' || !TYPES.has(raw.type) || typeof raw.key !== 'string' || !raw.key || raw.key.length > 1200) return null;
  const s = raw.source && typeof raw.source === 'object' ? raw.source : {};
  const at = Date.parse(typeof raw.since === 'string' ? raw.since : '');
  const dir = dirOr(raw.dir);
  const detail = raw.type === 'approval' ? line(raw.approval?.detail, 200) : '';
  const what = [line(raw.what, 300), detail].filter(Boolean).join(' – ');
  const it = {
    type: raw.type,
    key: raw.key,
    dir,
    project: line(raw.project, 80) || (dir ? line(path.basename(dir), 80) : '') || null,
    source: { kind: KINDS.has(s.kind) ? s.kind : null, pty: idOr(s.pty), runId: idOr(s.runId), title: line(s.title, 120) || null, agent: AGENT.test(s.agent || '') ? s.agent : 'claude' },
    what,
    // no time (goes last): also one in the future, which would stay on top of the list for ever (its clock may be a bit ahead)
    since: at > 0 && at < now + 5 * 60_000 ? new Date(at).toISOString() : null,
    chatId: idOr(raw.chatId),
    runId: idOr(raw.runId),
  };
  if (raw.type === 'waiting' || raw.type === 'unseen') it.text = line(answerPreview(String(raw.text || '').slice(0, 8000), 300), 300);
  if (raw.quiet === true) it.quiet = true;
  return it;
}
/** The newest MAX_ITEMS of a list, each once. */
export function cleanItems(list, now = Date.now()) {
  const by = new Map();
  for (const raw of (Array.isArray(list) ? list : []).slice(0, MAX_SCAN)) {
    const it = cleanItem(raw, now);
    if (it && !by.has(it.key)) by.set(it.key, it);
  }
  return [...by.values()].sort((a, b) => (b.since || '').localeCompare(a.since || '') || (a.key < b.key ? -1 : 1)).slice(0, MAX_ITEMS);
}
/**
 * All that waits on one computer: its Inbox items, the Assistant's drafts and the sessions left alone that are no item –
 * one entry per thing its own Inbox counts (decisions-model.js inboxCount), so the number of rows is the number shown.
 */
export function allOf({ items, drafts = 0, stale = [] }, now = Date.now()) {
  const list = (Array.isArray(items) ? items : []).filter((i) => i && i.type !== 'left' && i.type !== 'draft');
  const has = new Set();
  for (const i of list) if (['approval', 'question', 'waiting', 'input', 'unseen'].includes(i.type)) for (const id of [i.source?.pty, i.source?.runId, i.runId, i.chatId]) if (id) has.add(id);
  const left = (Array.isArray(stale) ? stale : [])
    .filter((x) => x && x.state === 'open' && x.kind !== 'waiting' && typeof x.id === 'string' && ![x.target?.pty, x.target?.runId, x.target?.chatId].some((id) => id && has.has(id)))
    .map((x) => {
      const t = x.target || {};
      return { type: 'left', key: `left:${x.id}`, dir: x.dir || t.dir, project: x.project, source: { kind: t.type === 'term' ? 'terminal' : t.type === 'chat' ? 'chat' : 'run', pty: t.pty, runId: t.runId || t.chatId, title: x.title, agent: x.agent }, what: x.summary?.text || 'Finished and left open.', since: x.since };
    });
  const n = Math.min(20, Math.max(0, Math.floor(Number(drafts)) || 0));
  const made = Array.from({ length: n }, (_, i) => ({ type: 'draft', key: `draft:${i}`, project: 'Assistant', source: { kind: 'agent' }, what: 'A draft of the Assistant waits for your OK.' }));
  return cleanItems([...list.slice(0, MAX_SCAN), ...left, ...made], now);
}

/** A link to `target` on the computer id (null: the main one – the old form without an id). */
export const atHref = (id, href) => (id ? `#at/${id}/${href.slice(1)}` : href);
const targetOf = (it) => {
  const t = IN_INBOX.has(it.type) ? { type: 'inbox' } : itemTarget(it);
  return t.type === 'inbox' || t.dir ? t : { type: 'inbox' };
};
function textOf(it) {
  const title = it.source.title;
  if (it.type === 'approval') return `Asks for permission – ${it.what || 'a tool'}`;
  if (it.type === 'waiting') return it.text || it.what || 'Waits for your answer.';
  if (it.type === 'unseen') return `Finished${title ? ` “${line(title, 60)}”` : ''} – you have not looked yet.${it.text ? ` It said: ${it.text}` : ''}`;
  if (it.type === 'agent') return `${AGENT_NAMES[it.source.agent] || it.source.agent} is signed out – its automations do not start.`;
  return it.what || 'Waits for you.';
}
/** What a page gets of an item (id: the computer's, null = the main one). */
const pub = (id, it) => ({ key: `${id || 'main'}:${hash(it.key)}`, type: it.type, project: it.project || AGENT_NAMES[it.source.agent] || null, agent: it.source.agent, title: it.source.title, text: textOf(it), since: it.since, href: atHref(id, targetHref(targetOf(it))) });

// ---------- the collector ----------
/**
 * own() → { items, drafts, stale } of this computer (for a page that works on another one); inboxEvents: the host's
 * (inbox-events.js) – the other computers' events go into it with `computer: { id, name }`; onChange(): the lists moved;
 * markActive(pushId): this device looks at the page; adopt() → records() of a serve on this computer | null.
 */
export function createFarInbox({ own, inboxEvents, onChange = () => {}, markActive = () => {}, adopt = null, everyMs = EVERY_MS, retryMs = RETRY_MS, awayMs = AWAY_MS, tickMs = 2000, timeoutMs = TIMEOUT_MS, now = () => Date.now() }) {
  const recs = new Map(); // id → rec
  let fileSig = null;
  let shown = '[]';
  let adoptAt = 0;
  let adopting = false;
  let closed = false;

  const mark = (id) => {
    try {
      return accessMarks().get(id) || null;
    } catch {
      return null;
    }
  };
  /** The list as the file has it now – read only when it changed. */
  function sync() {
    let sig = '';
    try {
      const st = fs.statSync(computersFile());
      sig = `${st.ino}:${st.mtimeMs}:${st.size}`;
    } catch {}
    if (sig === fileSig) return;
    let list = [];
    let marks = new Map();
    if (sig) {
      const r = listComputers();
      if (!r.ok) return; // broken for a moment: as before
      list = r.computers;
      try {
        marks = accessMarks();
      } catch {
        return;
      }
    }
    fileSig = sig;
    for (const [id, rec] of recs) if (marks.get(id) !== rec.mark) (rec.stop?.abort(), recs.delete(id)); // removed, or paired anew
    for (const c of list) {
      const rec = recs.get(c.id);
      if (rec) rec.name = c.name;
      else recs.set(c.id, { id: c.id, name: c.name, mark: marks.get(c.id), state: null, at: 0, items: [], had: null, misses: 0, next: 0, busy: false, stop: null, stale: [], staleAt: 0, events: createInboxEvents({ now }), looked: false, sent: [] });
    }
    tell();
  }
  function tell() {
    const sig = JSON.stringify([...recs.values()].map((r) => [r.id, r.name, r.state, r.had, r.items]));
    if (sig === shown) return;
    shown = sig;
    onChange();
  }

  function send(rec, ev) {
    const t = now();
    rec.sent = rec.sent.filter((x) => t - x < BURST_MS);
    if (rec.sent.length >= BURST) return; // the rows are there all the same
    rec.sent.push(t);
    inboxEvents?.push({ ...ev, computer: { id: rec.id, name: rec.name } });
  }
  function accept(rec, items, at = now()) {
    const back = rec.looked && rec.state !== 'online';
    Object.assign(rec, { state: 'online', at, items, had: null, misses: 0, next: now() + everyMs, looked: true });
    // the count goes with the first notification: the lists first, then the events
    tell();
    const fresh = rec.events.observe(items);
    if (fresh.length > (back ? 1 : FEW))
      return send(rec, { id: `${rec.id}:many:${now().toString(36)}`, kind: 'many', type: 'many', title: `${rec.name}: ${fresh.length} things wait for you`, body: '', target: { type: 'inbox' }, href: atHref(rec.id, '#inbox'), pingHref: null });
    for (const e of fresh) {
      const it = items.find((x) => x.key === e.id);
      const target = targetOf(it);
      const href = targetHref(target);
      const ping = e.pingId && target.type !== 'inbox' ? targetHref({ ...target, ping: e.pingId }) : null;
      send(rec, { id: `${rec.id}:${hash(e.id)}`, kind: e.kind, type: e.type, dir: e.dir, project: e.project, agent: e.agent, source: e.source, what: e.what, since: e.since, title: `${rec.name}: ${e.title}`, body: e.body, target, href: atHref(rec.id, href), pingHref: ping && atHref(rec.id, ping) });
    }
  }
  function miss(rec, state) {
    rec.misses++;
    const once = state === 'offline' && rec.misses === 1 && rec.state === 'online';
    rec.next = now() + (once ? retryMs : awayMs[Math.min(awayMs.length - 1, state === 'offline' ? Math.max(0, rec.misses - 2) : awayMs.length - 1)]);
    if (once) return;
    leave(rec, state, state === 'offline' && rec.items.length ? { count: rec.items.length, at: new Date(rec.at).toISOString() } : null);
  }
  function leave(rec, state, had) {
    if (rec.state !== state || had) rec.had = had;
    Object.assign(rec, { state, items: [] });
    tell();
  }

  /** What one computer has: { items } | { state }. */
  async function read(rec, signal) {
    const post = (name, args) => askComputer(rec.id, { method: 'POST', path: `/api/${name}`, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(args), timeoutMs, maxBytes: MAX_ANSWER, signal });
    const due = now() - rec.staleAt >= STALE_EVERY_MS;
    const [box, left] = await Promise.all([post('inbox', []), due ? post('assistantStale', [{ scan: false }]).catch(() => null) : null]);
    if (box.status === 401) return { state: 'revoked' };
    if (box.status === 404 || box.status === 405) return { state: 'old' };
    const r = box.status === 200 ? box.json?.result : null;
    if (!Array.isArray(r?.items)) return { state: 'offline' };
    if (left) (rec.stale = Array.isArray(left.json?.result?.items) ? left.json.result.items.slice(0, MAX_ITEMS) : []), (rec.staleAt = now());
    return { items: allOf({ items: r.items, drafts: r.assistantDrafts, stale: rec.stale }, now()) };
  }
  async function look(rec) {
    if (rec.busy) return;
    rec.busy = true;
    rec.stop = new AbortController();
    const got = await read(rec, rec.stop.signal).catch(() => ({ state: 'offline' }));
    rec.busy = false;
    // taken off the list or paired anew meanwhile: this answer does not count
    if (closed || recs.get(rec.id) !== rec || mark(rec.id) !== rec.mark) return;
    if (got.items) accept(rec, got.items);
    else miss(rec, got.state);
  }
  /** What a serve on this computer has already (its records()). */
  function take(list) {
    for (const rec of recs.values()) {
      const a = list.find((x) => x?.id === rec.id);
      if (!a || !a.state) continue;
      if (a.state !== 'online') leave(rec, a.state, a.had || null);
      else if (a.at !== rec.at || rec.state !== 'online') accept(rec, cleanItems(a.items, now()), a.at);
    }
  }
  /** One round: every computer that is due (the ones on their way go on – nobody waits for another). */
  async function round() {
    sync();
    if (!recs.size || closed || adopting) return;
    if (adopt && now() >= adoptAt) {
      adopting = true;
      const r = await Promise.resolve(adopt()).catch(() => null);
      adopting = false;
      if (closed) return;
      if (Array.isArray(r)) return take(r);
      adoptAt = now() + 60_000; // none, or one from before: we look ourselves, and ask it again in a while
    }
    await Promise.all([...recs.values()].filter((r) => now() >= r.next).map(look));
  }
  const timer = setInterval(() => void round().catch(() => {}), tickMs);
  timer.unref?.();

  const count = () => [...recs.values()].reduce((n, r) => n + r.items.length, 0);
  return {
    round,
    count,
    /** For the desktop app on this computer (the local socket) – cleaned items, no address, no secret. */
    records: () => (sync(), [...recs.values()].map((r) => ({ id: r.id, state: r.state, at: r.at, had: r.had, items: r.items }))),
    /**
     * The page's call (window.ccs.otherInboxes). o.main: also what waits on this computer (the page works on another one);
     * o.inboxSince / inboxBoot: its cursor in the events; o.pushId + focused: this device is looking.
     */
    async view(o) {
      const q = o && typeof o === 'object' ? o : {};
      sync();
      if (q.pushId && q.focused) markActive(String(q.pushId));
      const computers = [...recs.values()].map((r) => ({ id: r.id, name: r.name, state: r.state, asOf: r.at ? new Date(r.at).toISOString() : null, had: r.had, items: r.items.map((it) => pub(r.id, it)) }));
      const main = q.main && recs.size ? { name: ownName(), items: allOf(await own(), now()).map((it) => pub(null, it)) } : null;
      return { ok: true, main, computers, inboxEvents: inboxEvents?.since(q.inboxSince, q.inboxBoot) || null };
    },
    close() {
      closed = true;
      clearInterval(timer);
      for (const r of recs.values()) r.stop?.abort();
    },
  };
}
