// @ts-check
// 241: the one model of what waits for you – the Inbox's numbered list on top, the ⌘D window and the Assistant's sheet
// on a phone read it (briefing.js loads it and runs the actions; brief-list.js draws its rows). Pure – no DOM, no
// imports –, tested in node (test/decisions-236.test.js, test/inbox-241.test.js).
//  - the items: the open pings (an agent wants something from you), the finished sessions nobody has looked at (248:
//    "waiting" in the left column, asks nothing) and the sessions left alone, one item per session
//  - which Inbox items they cover (an item with an open ping is a row of the list, not a card under it)
//  - the counts: the Inbox's (everything that waits for you) and the list's (the decisions)
//  - 236: the ⌘D window's heading, its "new" marks and its keyboard between the list and the Assistant's field

const msOf = (/** @type {any} */ v) => {
  const t = typeof v === 'number' ? v : Date.parse(v || '');
  return Number.isFinite(t) ? t : Date.now();
};

/** The Inbox item types an agent's ping is made of (src/notify/pings.js PING_KINDS). */
export const DECISION_TYPES = new Set(['approval', 'question', 'waiting', 'input']);

/**
 * The items: each open stale item (with the open ping of the same session, matched by its terminal or its conversation
 * – one item, the stale item's exact summary, the ping's answers) and the pings of no stale item. 248: one order,
 * the newest first – by the moment the item began to wait for you (since); no groups. A session with both: the ping's
 * time – the question open now; the stale item is looked at every 10 minutes only and may still tell of an earlier one.
 * @param {any[]} pings  the open pings
 * @param {any[]} stale  the open items of the sessions left alone
 * @param {(id: string) => boolean} [hidden]  acted on here, not yet gone on the server
 * @param {any[]} [unseen]  the Inbox items of type 'unseen' (src/appdata/inbox.js) – part of the row of the same session
 *   when it has one, else a row of its own
 * @param {any[]} [far]  260: what waits on the other computers (farRows) – rows of their own, never matched with a session
 *   of this one: no dir, no target, no ping, only the link that leads there
 */
export function mergeItems(pings, stale, hidden = () => false, unseen = [], far = []) {
  const open = (pings || []).filter((p) => p && p.state === 'open' && !hidden(p.id));
  const fin = (unseen || []).filter((u) => u && u.key && !hidden(u.key));
  const used = new Set();
  const out = [];
  /** The finished turn of a row's session – taken: it is this row, not one of its own. */
  const finOf = (/** @type {any[]} */ ...targets) => {
    const u = fin.find((x) => !used.has(x.key) && targets.some((t) => t && ((t.pty && t.pty === x.source?.pty) || (t.runId && t.runId === x.source?.runId))));
    if (u) used.add(u.key);
    return u || null;
  };
  for (const s of stale || []) {
    if (!s || hidden(s.id)) continue;
    const t = s.target || {};
    const p = open.find((q) => !used.has(q.id) && ((t.pty && q.target?.pty === t.pty) || (t.runId && (q.runId === t.runId || q.target?.runId === t.runId))));
    if (p) used.add(p.id);
    const u = finOf(s.target, p?.target);
    out.push({ key: `s:${s.id}`, stale: s, ping: p || null, unseen: u, project: s.project || p?.project || null, dir: s.dir || p?.dir || null, since: msOf((p && (p.since || p.createdAt)) || u?.since || s.since), target: p?.target || s.target });
  }
  for (const p of open) if (!used.has(p.id)) out.push({ key: `p:${p.id}`, stale: null, ping: p, unseen: finOf(p.target), project: p.project, dir: p.dir, since: msOf(p.since || p.createdAt), target: p.target });
  for (const u of fin) if (!used.has(u.key)) out.push({ key: `u:${u.key}`, stale: null, ping: null, unseen: u, project: u.project, dir: u.dir, since: msOf(u.since), target: u.target });
  for (const f of far || []) out.push({ key: `f:${f.key}`, far: f, stale: null, ping: null, unseen: null, project: f.project, dir: null, since: f.since ? msOf(f.since) : 0, target: null });
  return out.sort((a, b) => b.since - a.since || (a.key < b.key ? -1 : 1));
}

/**
 * 260: the answer of window.ccs.otherInboxes → what waits on the computers other than `here` (the page's; null = the main
 * one), each with its computer's name. A computer that is away has no items.
 */
export function farRows(/** @type {any} */ r, /** @type {string|null} */ here) {
  const from = (/** @type {any} */ c) => (c?.items || []).map((/** @type {any} */ i) => ({ ...i, computer: c.name }));
  return [...(here ? from(r?.main) : []), ...(r?.computers || []).filter((/** @type {any} */ c) => c.id !== here).flatMap(from)];
}

/** 248: the Inbox's cards under the list – the newest first too; one without a time goes last. */
export function newestFirst(/** @type {any[]} */ items) {
  const at = (/** @type {any} */ i) => Date.parse(i.since || '') || 0;
  return [...(items || [])].sort((a, b) => at(b) - at(a));
}

/**
 * The same wait under another key: a ping whose session became a stale item too (p: → s:, after a day), a finished
 * session left alone (u: → s:), and back. Never two different requests of one session – another ping is another question.
 */
export function sameWait(/** @type {any} */ a, /** @type {any} */ b) {
  return !!((a.ping && a.ping.id === b.ping?.id) || (a.stale && a.stale.id === b.stale?.id) || (a.unseen && a.unseen.key === b.unseen?.key));
}

/**
 * 248: a new item goes on top, so every row under it moves – not while a finger or the pointer is on the list (held):
 * the rows drawn stay as they are. A new one waits until the list is let go; one that is gone keeps its place, marked
 * gone (nothing on it works any more); one whose key changed (sameWait) stays as it was. Nothing left to click in the
 * rows drawn: the new ones come at once.
 * @param {any[]|null} shown  the items drawn last (with their gone marks)
 * @param {any[]} items  mergeItems()
 * @param {boolean} held
 * @returns {{ items: any[], waits: boolean }}  what to draw; waits – the list is to be drawn again once let go
 */
export function holdOrder(shown, items, held) {
  if (!held || !shown?.length) return { items, waits: false };
  const by = new Map(items.map((it) => [it.key, it]));
  const kept = shown.map((old) => {
    const now = by.get(old.key);
    if (now) return now;
    if (!old.gone && items.some((it) => sameWait(it, old))) return old;
    return old.gone ? old : { ...old, gone: true };
  });
  if (kept.every((it) => it.gone)) return { items, waits: false };
  return { items: kept, waits: kept.length !== items.length || kept.some((it, i) => it !== items[i]) };
}

/** The rows drawn before whose key is another one now (sameWait): old key → new key – what was typed in them moves along. */
export function movedKeys(/** @type {any[]|null} */ shown, /** @type {any[]} */ items) {
  const out = new Map();
  const now = new Set((items || []).map((it) => it.key));
  for (const old of shown || []) {
    if (now.has(old.key) || old.gone) continue;
    const it = items.find((x) => sameWait(x, old));
    if (it) out.set(old.key, it.key);
  }
  return out;
}

/** A mouse resting on a list holds it this long after its last move (capped like a finger, helpers.js fingerOn). */
export const POINTER_MS = 8000;
/**
 * 248: whether the user is about to click in a list – a finger on the screen (finger()), or the mouse on one of the
 * watched nodes, moved within the last POINTER_MS. Meanwhile no row may change place (holdOrder). again(fn): once let
 * go, fn draws what waited. The clock and the timers are given in tests.
 * @param {{ finger?: () => boolean, now?: () => number, later?: (fn: () => void, ms: number) => any, cancel?: (t: any) => void }} [o]
 */
export function createHold({ finger = () => false, now = () => performance.now(), later = (fn, ms) => setTimeout(fn, ms), cancel = (t) => clearTimeout(t) } = {}) {
  let at = -Infinity;
  /** @type {any} */
  let timer = null;
  let pos = '';
  const held = () => finger() || now() - at < POINTER_MS;
  // a real move only: a row drawn under a resting mouse is no sign of a click
  const over = (/** @type {any} */ e) => {
    const p = `${e.screenX},${e.screenY}`;
    if (e.pointerType === 'touch' || (e.type === 'pointermove' && p === pos)) return;
    pos = p;
    at = now();
  };
  return {
    held,
    /** @template T @param {T & { addEventListener: Function }} node @returns {T} */
    watch(node) {
      for (const ev of ['pointermove', 'pointerdown']) node.addEventListener(ev, over, { passive: true });
      node.addEventListener('pointerleave', () => (at = -Infinity));
      return node;
    },
    again(/** @type {() => void} */ fn) {
      cancel(timer);
      const look = () => (held() ? (timer = later(look, 250)) : fn());
      timer = later(look, 250);
    },
    stop: () => cancel(timer),
  };
}

/**
 * 248: the Inbox's items with the finished sessions as they are known now. The Inbox and the left column ask the server
 * apart: a session just marked as read would come back as a card until the Inbox's own next answer.
 */
export function withUnseen(/** @type {any[]} */ items, /** @type {any[]} */ unseen, /** @type {(key: string) => boolean} */ hidden = () => false) {
  return [...(items || []).filter((i) => i?.type !== 'unseen'), ...(unseen || []).filter((u) => !hidden(u.key))];
}

/** A ping its row can answer (a proposed answer, Approve / Deny, an own text). */
export const rowAnswers = (/** @type {any} */ p) => !!(p && ((p.replies || []).length || p.freeText));

/**
 * Which Inbox items are rows of the list (the Inbox draws no card for them) and which rows the Inbox leaves to their
 * card. rows: mergeItems() of every open ping and stale item this page knows – also the ones acted on here and hidden,
 * so a card does not come back for the seconds until the server agrees. A finished session nobody has looked at (248) is
 * covered by its key. A row and an Inbox item are one session by the
 * ping's key (241: the server sends it), else by the terminal / the conversation (an older server; a stale row whose
 * ping was dismissed). Only the decision types (DECISION_TYPES) – a missing output of the same run keeps its card.
 * A question or a request the row cannot answer (several questions, a file) stays a card, and the Inbox leaves its row
 * out (⌘D keeps it – Go to chat). A dismissed ping is not open – its item goes back to its card.
 * @param {any[]} rows
 * @param {any[]} inbox  the Inbox's items
 * @returns {{ covered: Set<string>, cardRows: Set<string> }}
 */
export function coverage(rows, inbox) {
  const covered = new Set();
  const cardRows = new Set();
  const dec = (inbox || []).filter((i) => i && i.key && DECISION_TYPES.has(i.type));
  for (const it of rows || []) {
    if (it.unseen) covered.add(it.unseen.key);
    const p = it.ping;
    let match = p?.key ? dec.filter((i) => i.key === p.key) : [];
    if (!match.length) {
      const t = { ...(it.stale?.target || {}), ...(it.target || {}) };
      const pty = t.pty || null;
      const run = t.runId || t.chatId || null;
      match = dec.filter((i) => {
        const s = i.source || {};
        return (pty && s.pty === pty) || (run && (i.runId === run || i.chatId === run || s.runId === run));
      });
    }
    for (const i of match) {
      if (p && !rowAnswers(p) && (i.type === 'question' || i.type === 'input')) cardRows.add(it.key);
      else covered.add(i.key);
    }
  }
  return { covered, cardRows };
}

/** Items of the list that are no Inbox item: a session that finished and lies open (asks nothing), looked at already. */
export function leftAloneCount(/** @type {any[]} */ items) {
  return (items || []).filter((it) => it.stale && it.stale.kind !== 'waiting' && !it.ping && !it.unseen).length;
}

/**
 * The Inbox's count – the left column, the tab bar, the window title, the palette: the server's count of its items
 * (questions, approvals, finished sessions nobody has looked at, missing outputs…), the Assistant's drafts, the sessions left alone that are no item
 * and (260) what waits on the other computers.
 * @param {{ inbox?: number, drafts?: number, items?: any[] }} o
 */
export function inboxCount({ inbox = 0, drafts = 0, items = [] } = {}) {
  return (inbox || 0) + (drafts || 0) + leftAloneCount(items) + (items || []).filter((it) => it.far).length;
}

/** "2 days", "5 hours" – '' under an hour. */
export function ageWords(/** @type {number} */ d) {
  const hrs = Math.floor(d / 3600_000);
  if (hrs < 1) return '';
  if (hrs < 24) return `${hrs} hour${hrs === 1 ? '' : 's'}`;
  const days = Math.floor(hrs / 24);
  return `${days} day${days === 1 ? '' : 's'}`;
}
export const clipW = (/** @type {any} */ s, /** @type {number} */ n) => {
  const t = String(s || '').replace(/\s+/g, ' ').trim();
  if (t.length <= n) return t;
  const cut = t.slice(0, n);
  return `${cut.slice(0, Math.max(cut.lastIndexOf(' '), n * 0.6)).replace(/[\s,;:–-]+$/, '')}…`;
};
export const endDot = (/** @type {string} */ s) => (s && !/[.?!…:)]$/.test(s) ? `${s}.` : s);
/** 248: a finished session nobody has looked at, in words – from what is at hand (no model): its title, its last words. */
export function finishedText(/** @type {any} */ u) {
  const title = clipW(u?.source?.title, 60);
  const said = String(u?.text || '').replace(/\s+/g, ' ').trim();
  return `Finished${title ? ` “${title}”` : ''} – you have not looked yet.${said ? ` It said: ${said}` : ''}`;
}
/** The item's sentence: the stale item's exact summary (what it asks / where it stopped), else the ping's. */
export function rowText(/** @type {any} */ it) {
  if (it.far) return { text: it.far.text, pending: false };
  const s = it.stale;
  const p = it.ping;
  if (s) {
    const m = s.summary || {};
    const text = (s.kind === 'waiting' ? m.asks || m.text : m.stopped || m.did || m.text) || p?.summary?.text || p?.what || '';
    return { text, pending: m.state === 'pending' };
  }
  if (!p) return { text: finishedText(it.unseen), pending: false };
  return { text: p.summary?.text || p.what || '', pending: p.summary?.state === 'pending' };
}
/** Where an own answer goes: 'ping' | 'stale' | 'session' (248: straight to its terminal) | null (none possible). */
export function ownText(/** @type {any} */ it) {
  return it.ping?.freeText ? 'ping' : it.stale ? (it.stale.canReply ? 'stale' : null) : !it.ping && it.unseen?.source?.pty ? 'session' : null;
}

// ---------- 236: the ⌘D window ----------
/** The window's heading: n items; fresh – this opening's look at the sources has answered. */
export function headText(/** @type {number} */ n, /** @type {boolean} */ fresh) {
  if (n) return `${n} thing${n === 1 ? '' : 's'} wait${n === 1 ? 's' : ''} for you`; // 248: not every row asks for a decision
  return fresh ? 'Nothing waits for you.' : 'Looking for what waits…';
}

/**
 * The keys to mark "new": shown now and not known when the window opened. known null – nothing was known then (the
 * first look of this page): nothing is new, everything is.
 * @param {Set<string>|null} known
 * @param {string[]} keys
 */
export function newKeys(known, keys) {
  if (!known) return new Set();
  return new Set(keys.filter((k) => !known.has(k)));
}

/**
 * The row selected in the window: the one with the key sel; done or gone – the next one that is there at its place (idx),
 * else the one before. → its index, -1: no row to select.
 * @param {any[]} rows  the rows as drawn
 * @param {string|null} sel
 * @param {number} idx
 */
export function selectedIndex(rows, sel, idx) {
  const at = rows.findIndex((it) => it.key === sel);
  if (at >= 0 && !rows[at].gone) return at;
  const from = at >= 0 ? at : idx;
  for (let j = Math.max(0, from); j < rows.length; j++) if (!rows[j].gone) return j;
  for (let j = Math.min(from, rows.length) - 1; j >= 0; j--) if (!rows[j].gone) return j;
  return -1;
}
/** ↑/↓, J/K, Home, End from the selected row (idx) → the index to select (idx itself: no other row); null – another key. */
export function moveIndex(/** @type {any[]} */ rows, /** @type {number} */ idx, /** @type {string} */ k) {
  const live = rows.map((it, i) => (it.gone ? -1 : i)).filter((i) => i >= 0);
  if (k === 'ArrowDown' || k === 'j') return live.find((i) => i > idx) ?? live.at(-1) ?? -1;
  if (k === 'ArrowUp' || k === 'k') return live.filter((i) => i < idx).at(-1) ?? live[0] ?? -1;
  if (k === 'Home') return live[0] ?? -1;
  if (k === 'End') return live.at(-1) ?? -1;
  return null;
}
const KIND_OF = /** @type {Record<string, string>} */ ({ r: 'own', g: 'go', x: 'close', t: 'snooze', d: 'dismiss', m: 'read' });
/** Enter: the first proposed answer; none → Go to chat (never Close). */
export const primaryAction = (/** @type {any[]} */ acts) => acts.find((a) => a.kind === 'answer') || acts.find((a) => a.kind === 'go');
/** What a key does with the selected row: its action, undefined – this row has none, null – not a key of an action. */
export function keyAction(/** @type {string} */ k, /** @type {any[]} */ acts) {
  if (/^[1-9]$/.test(k)) return acts.filter((a) => a.kind === 'answer')[Number(k) - 1];
  if (k === 'Enter') return primaryAction(acts);
  return Object.hasOwn(KIND_OF, k) ? acts.find((a) => a.kind === KIND_OF[k]) : null;
}

/**
 * Tab in the window. zone: where the focus is – 'list' (the list itself), 'field' (the Assistant's field) or 'other'
 * (a button, the own-answer field…). → 'field' | 'list' | null (null: the dialog's usual Tab order).
 * The list: Tab and Shift+Tab go to the field (its actions have their keys). The field: Tab back to the list;
 * Shift+Tab walks back through the conversation (drafts, the agent pick) as usual.
 * @param {string} zone
 * @param {boolean} shift
 */
export function tabTarget(zone, shift) {
  if (zone === 'list') return 'field';
  if (zone === 'field' && !shift) return 'list';
  return null;
}

/** Esc in the window. In the field: back to the list (nothing waits – the window closes). Elsewhere: it closes. */
export function escTarget(/** @type {string} */ zone, /** @type {boolean} */ hasItems) {
  return zone === 'field' && hasItems ? 'list' : 'close';
}
