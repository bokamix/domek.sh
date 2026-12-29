// Inbox event → notification channels. The Inbox (appdata.inboxView) is a list recomputed on every poll; this
// module turns it into events "an agent started waiting for you" – one per new item, never again for the same item.
// Only what needs the user (065/069): an approval, a question (AskUserQuestion / Hermes clarify / a session whose
// last message asks something) and request_input of an automation run. Missing outputs, new outputs and a finished session
// nobody has looked at (type 'unseen', 248 – a row of the Inbox, nothing to answer): no event.
//
// Feeds:   observe(items)  – the hosts call it with every inboxView they compute anyway (the `active` call of a page);
//          start(list, ms) – a timer of its own (092 Web Push / 096 ntfy·Telegram: no page has to be open).
// Readers: since(cursor)   – a page's pull channel: { boot, seq, events } after its cursor (first call: none, just seq);
//          subscribe(fn)   – a push channel: fn(event) for every new event (errors / rejections are swallowed).
//          push(event)     – 260: a ready event of another computer (event.computer = { id, name }, src/server/far-inbox.js)
// The first observe() is a baseline: items that already wait when the process starts are not "new".
import path from 'node:path';
import crypto from 'node:crypto';

/** 210: the Assistant's ping of an Inbox item (src/notify/pings.js) – its id is a hash of the item's key. */
export const pingIdOf = (key) => `p-${crypto.createHash('sha1').update(String(key)).digest('hex').slice(0, 16)}`;
/** 210 e3: the Inbox item types that have a ping (pings.js PING_KINDS) – their notifications open it in the panel. */
const PINGED = new Set(['approval', 'question', 'waiting', 'input']);

/** Inbox item types that send an event, and what they are called in it. */
export const EVENT_KINDS = { approval: 'approval', question: 'question', waiting: 'question', input: 'input', agent: 'agent', paid_api: 'approval' }; // agent = signed out · 093: paid_api – Allow paid API?
const AGENT_NAMES = { claude: 'Claude', hermes: 'Hermes', antigravity: 'Antigravity', shell: 'Shell' };
const KIND_LABEL = { approval: 'Approval', question: 'Question', input: 'Question' };

/** Where a click goes: the live terminal, the chat, or the automation run (the window the item comes from). */
export function itemTarget(it) {
  const s = it?.source || {};
  if (s.kind === 'terminal' && s.pty) return { type: 'term', dir: it.dir, pty: s.pty, runId: s.runId || null, agent: s.agent || 'claude', title: s.title || 'Terminal' };
  if (s.kind === 'chat' || it?.chatId) return { type: 'chat', dir: it.dir, chatId: it.chatId || s.runId };
  if (it?.runId || s.runId) return { type: 'run', dir: it.dir, runId: it.runId || s.runId, title: s.title || null, agent: s.agent || 'claude' };
  return { type: 'inbox' };
}
/** The page's URL fragment for a target (the renderer opens it on load and on hashchange; 092/096 put it in links). */
export const targetHref = (t) => (t && t.type !== 'inbox' ? `#open/${encodeURIComponent(JSON.stringify(t))}` : '#inbox');

/** One Inbox item → the event every channel gets (null: not a type that notifies). */
export function itemEvent(it) {
  const kind = EVENT_KINDS[it?.type];
  if (!kind || !it.key) return null;
  const agentId = it.source?.agent || 'claude';
  const agent = AGENT_NAMES[agentId] || agentId;
  const project = it.project || (it.dir ? path.basename(it.dir) : 'project');
  const cmd = typeof it.approval?.input?.command === 'string' ? it.approval.input.command : '';
  const raw = it.type === 'waiting' ? it.text || it.what || '' : `${it.what || it.question || ''}${cmd ? ` – ${cmd}` : ''}`;
  const what = String(raw).replace(/\s+/g, ' ').trim().slice(0, 200);
  const target = itemTarget(it);
  // 210 e3: the system notification (091) and Web Push (092) open the Assistant's panel / sheet with this ping
  // (when it is still open there; otherwise the target as before) – the same #open/ link with the ping's id inside
  const pingId = PINGED.has(it.type) ? pingIdOf(it.key) : null;
  return {
    pingId,
    pingHref: pingId ? `#open/${encodeURIComponent(JSON.stringify({ ...target, ping: pingId }))}` : null,
    id: it.key,
    kind,
    type: it.type,
    dir: it.dir || null,
    project,
    agent: agentId,
    source: it.source?.title || it.automation || null,
    what,
    since: it.since || null,
    // an agent signed out – about the agent, not a project
    title: kind === 'agent' ? `${agent} is signed out – automations do not start` : `${agent} in ${project} is waiting for you`,
    body: kind === 'agent' ? 'Sign in again (Settings → Agents) or, on a server, use claude setup-token' : [KIND_LABEL[kind], what].filter(Boolean).join(': ') + (it.source?.title ? ` · ${it.source.title}` : ''),
    target,
    href: targetHref(target),
  };
}

/**
 * createInboxEvents({ max, forgetMs, now }) → { observe, push, since, subscribe, start, stop, events }.
 * forgetMs: how long a vanished item is remembered (a terminal missing from one poll and back must not notify twice).
 */
export function createInboxEvents({ max = 100, forgetMs = 10 * 60_000, now = () => Date.now() } = {}) {
  const boot = `${now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const seen = new Map(); // item key → last time it was in the Inbox
  const ring = [];
  const subs = new Set();
  let seq = 0;
  let baseline = false;
  let timer = null;

  function emit(ev) {
    ring.push(ev);
    if (ring.length > max) ring.splice(0, ring.length - max);
    for (const fn of subs) {
      try {
        const p = fn(ev);
        if (p && typeof p.catch === 'function') p.catch(() => {});
      } catch {}
    }
  }
  /** Feed one inboxView item list; returns the new events. */
  function observe(items) {
    const t = now();
    const fresh = [];
    for (const it of Array.isArray(items) ? items : []) {
      if (!it?.key || !EVENT_KINDS[it.type]) continue;
      // 237: a session that asks, still on screen / fresh – listed, not notified (yet: not remembered as seen, so it
      // notifies once it is unseen past the wait)
      if (it.quiet) continue;
      const known = seen.has(it.key);
      seen.set(it.key, t);
      if (known || !baseline) continue;
      const ev = itemEvent(it);
      if (ev) fresh.push({ ...ev, seq: ++seq, at: new Date(t).toISOString() });
    }
    for (const [k, last] of seen) if (t - last > forgetMs) seen.delete(k);
    baseline = true;
    for (const ev of fresh) emit(ev);
    return fresh;
  }
  const push = (ev) => emit({ ...ev, seq: ++seq, at: new Date(now()).toISOString() });
  /** Events after a page's cursor. No cursor, another boot or a cursor from the future: none, only the cursor to keep. */
  function since(cursor, cursorBoot) {
    const c = Number(cursor);
    if (cursor == null || cursor === '' || !Number.isFinite(c) || (cursorBoot && cursorBoot !== boot) || c > seq) return { boot, seq, events: [] };
    return { boot, seq, events: ring.filter((e) => e.seq > c) };
  }
  function subscribe(fn) {
    subs.add(fn);
    return () => subs.delete(fn);
  }
  /** A poll of its own: list() → inboxView items (or { items }); for channels that work with no page open. */
  function start(list, ms = 3000) {
    stop();
    const tick = async () => {
      try {
        const r = await list();
        observe(Array.isArray(r) ? r : r?.items);
      } catch {}
    };
    tick();
    timer = setInterval(tick, ms);
    timer.unref?.();
    return stop;
  }
  function stop() {
    if (timer) clearInterval(timer);
    timer = null;
  }
  return { boot, observe, push, since, subscribe, start, stop, events: () => ring.slice() };
}
