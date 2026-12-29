// 230: the briefing's model – one source for the Assistant panel's briefing (assistant-panel.js, 228 e2) and the
// ⌘D window of the decisions waiting for you (decisions.js). What waits: the open pings (src/notify/pings.js – an
// agent wants something from you) and the sessions left alone (src/notify/stale.js), one item per session, in one
// order – the newest first (248); each item's actions (proposed answers, Approve / Deny, an own answer, Go to chat, Close session, Remind me
// tomorrow, Dismiss) and running them. Nothing happens without the user's act (168). The views keep their own state
// (an own answer being typed, the Close confirmation, the selection) and draw on a change (onBrief).
import { ctx } from './ctx.js';
import { offline, toast } from './helpers.js';
import { markRead } from './data.js';
import { ageWords, clipW, coverage, endDot, inboxCount, mergeItems, ownText, rowText, withUnseen } from './decisions-model.js';

const HIDE_MS = 15 * 60_000; // an item acted on stays hidden until the server agrees (at most this long; > its 10-min look)
export const offTitle = 'Offline – answer once the connection is back';

export const bf = {
  pings: [],
  stale: [], // 228: open items of the sessions left alone
  unseen: [], // 248: finished sessions nobody has looked at – "waiting" in the left column (setUnseen)
  far: [], // 260: what waits on the other computers (far-inbox.js)
  loaded: false,
  seen: new Set(), // ping ids known to this page (a new open one while the panel is closed → the toast)
  busy: new Set(), // item keys with an action on its way
  hide: new Map(), // ping / stale id, unseen key → until (ms): answered, snoozed, closed here – gone before the server says so
};

/** The Assistant (its pings, its stale items) is there on this page. */
export const briefSupported = () => !!window.ccs?.assistantPings && !!window.ccs.assistantOpen && !!window.zbAssistant && !ctx.state.screenshot;

const subs = new Set();
/** fn({ type: 'load', fresh, first } | { type: 'act', key, r? }) after each change of the list or of an item's state. */
export const onBrief = (fn) => subs.add(fn);
const emit = (ev) => {
  for (const fn of subs) fn(ev);
};

// ---------- the items (241: the pure part is decisions-model.js – one model for the Inbox, ⌘D and the sheet) ----------
export { ageWords, clipW, endDot, rowText, ownText };
export const isHidden = (id) => {
  const u = bf.hide.get(id);
  if (!u) return false;
  if (Date.now() > u) {
    bf.hide.delete(id);
    return false;
  }
  return true;
};
/** The list's items, one per session, in their order (decisions-model.js mergeItems). */
export function briefItems() {
  return mergeItems(bf.pings, bf.stale, isHidden, bf.unseen, bf.far);
}
export function setFar(rows) {
  bf.far = rows;
  if (bf.loaded && briefSupported()) emit({ type: 'load', fresh: [], first: false });
}
/**
 * 248: the finished sessions nobody has looked at, as the server's last answer has them (`active` – with the states of the
 * left column, so a row and its "waiting" come and go together – and the Inbox's own look).
 */
export function setUnseen(items) {
  const next = (Array.isArray(items) ? items : []).filter((i) => i?.type === 'unseen' && i.key);
  const keys = (l) => l.map((i) => i.key).sort().join('\n');
  const same = keys(next) === keys(bf.unseen);
  bf.unseen = next;
  for (const id of [...bf.hide.keys()]) if (id.startsWith('unseen:') && !next.some((i) => i.key === id)) bf.hide.delete(id);
  if (!same && bf.loaded && briefSupported()) emit({ type: 'load', fresh: [], first: false });
}
/** 248: the Inbox's items, their finished sessions from the latest answer, without the ones acted on here. */
export const inboxItemsNow = (items) => withUnseen(items, bf.unseen, isHidden);
/** 241: the Inbox items that are rows of the list (no card for them) and the rows left to their card (coverage). */
export const briefCoverage = (inboxItems) => (briefSupported() && bf.loaded ? coverage(mergeItems(bf.pings, bf.stale, undefined, bf.unseen), inboxItems) : { covered: new Set(), cardRows: new Set() });
/** 241: the Inbox's count (the left column, the tab bar, the title, the palette) – one number everywhere. */
export const inboxTotalOf = (inbox, drafts) => inboxCount({ inbox, drafts, items: briefSupported() && bf.loaded ? briefItems() : [] });
/**
 * The item's actions, in the order shown: the proposed answers (the ping's – Approve / Deny too –, then the stale
 * item's own proposal), Reply (an own answer), Go to chat, Close session, Remind me tomorrow / Dismiss. 248: a finished
 * session nobody has looked at – Go to chat first, Reply, Mark as read.
 * Each: { kind: 'answer' | 'own' | 'go' | 'close' | 'snooze' | 'dismiss' | 'read', label, title, main (in the item's sentence,
 * else on the line under it), sends (off while offline or busy), run (answer, snooze, dismiss, close – the view asks
 * before close; own takes { text }) }.
 */
export function itemActions(it) {
  // 260: on another computer – only the way there; it is answered where it is asked
  if (it.far) return [{ kind: 'go', label: `Open on ${it.far.computer}`, title: `Switch to ${it.far.computer} and open it there`, main: true, sends: false, run: () => goToItem(it) }];
  const s = it.stale;
  const p = it.ping;
  const out = [];
  const go = { kind: 'go', label: 'Go to chat', title: 'Open this session', main: true, sends: false, run: () => goToItem(it) };
  if (!s && !p)
    return [
      go,
      ...(ownText(it) ? [{ kind: 'own', label: 'Reply', title: 'Type your own message to the session', main: true, sends: false, run: (o) => replyUnseen(it, o.text) }] : []),
      { kind: 'read', label: 'Mark as read', title: 'Seen – it stops waiting here and in the left column', main: false, sends: true, run: () => readUnseen(it) },
    ];
  for (const r of p?.replies || [])
    out.push({ kind: 'answer', label: r.label, full: r.label, title: r.suggested ? 'Proposed by the Assistant – sent to the session as is' : 'Sent to the session at once', main: true, sends: true, run: () => replyPing(it, { choice: r.id }) });
  const sug = s?.canReply && s.summary?.recommendation !== 'close' ? String(s.summary?.reply || '').trim() : '';
  if (sug && !(p?.replies || []).some((r) => r.label === sug))
    out.push({ kind: 'answer', label: `“${clipW(sug, 48)}”`, full: sug, title: `Proposed by the Assistant – sent to the session as is:\n${sug}`, main: true, sends: true, run: () => replyStale(it, { suggested: true }) });
  const own = ownText(it);
  if (own) out.push({ kind: 'own', label: 'Reply', title: 'Type your own answer', main: true, sends: false, run: (o) => (own === 'ping' ? replyPing(it, { text: o.text }) : replyStale(it, { text: o.text })) });
  out.push(go);
  if (s) {
    out.push({ kind: 'close', label: 'Close session', title: 'End this session (asks once more)', main: s.kind === 'abandoned' || s.summary?.recommendation === 'close', sends: true, run: () => endStale(it) });
    out.push({ kind: 'snooze', label: 'Remind me tomorrow', title: 'Hide it for a day – it comes back unless the session moves', main: false, sends: true, run: () => snoozeStale(it) });
  } else out.push({ kind: 'dismiss', label: 'Dismiss', title: 'Hide this – the session still waits', main: false, sends: true, run: () => dismissPing(it) });
  return out;
}
/** Its session's window (the view closes itself first). */
export function goToItem(it) {
  if (it.far) return ctx.openLink(it.far.href);
  ctx.openInboxTarget(it.target || { type: 'inbox' });
}

// ---------- loading ----------
async function loadPings() {
  let r;
  try {
    r = await window.ccs.assistantPings({ openOnly: true }); // 227: no "Earlier" – the history is the Inbox's
  } catch {
    return null;
  }
  if (!r?.ok) return null;
  const pings = (Array.isArray(r.pings) ? r.pings : []).filter((p) => p.state === 'open'); // an older server sends closed ones too
  const fresh = pings.filter((p) => !bf.seen.has(p.id));
  for (const p of pings) bf.seen.add(p.id);
  bf.pings = pings;
  return fresh;
}
/** scan: the full look (the server reads the sessions – a few seconds, at most once a minute); else what it knows. */
async function loadStale(scan) {
  if (!window.ccs.assistantStale) return;
  let r;
  try {
    r = await window.ccs.assistantStale(scan ? {} : { scan: false });
  } catch {
    return;
  }
  if (r?.ok && Array.isArray(r.items)) bf.stale = r.items.filter((x) => x.state === 'open'); // an older server: none
}
let loadGen = 0;
export async function loadBrief(scan = false) {
  if (!briefSupported()) return;
  const gen = ++loadGen;
  const [fresh] = await Promise.all([loadPings(), loadStale(scan)]);
  if (gen !== loadGen && !scan) return; // a newer look answered meanwhile
  const first = !bf.loaded;
  bf.loaded = true;
  // acted on here and gone on the server too: forget it
  for (const id of [...bf.hide.keys()]) if (!id.startsWith('unseen:') && !bf.pings.some((p) => p.id === id) && !bf.stale.some((s) => s.id === id)) bf.hide.delete(id);
  emit({ type: 'load', fresh, first });
}

// ---------- the actions (each only on the user's act – 168) ----------
/** Runs one action of an item; done → its ping, stale item and finished turn hidden until the server agrees. → the server's answer. */
async function act(it, call, okMsg) {
  if (bf.busy.has(it.key)) return null;
  if (offline()) return toast(offTitle, 'warn'), null;
  bf.busy.add(it.key);
  emit({ type: 'act', key: it.key });
  let r;
  try {
    r = await call();
  } catch (e) {
    r = { ok: false, error: e.message };
  }
  bf.busy.delete(it.key);
  const keep = r?.ok && r.ping?.state === 'open'; // a ping still open after the answer (more to answer): it stays
  if ((r?.ok || r?.gone) && !keep) for (const id of [it.ping?.id, it.stale?.id, it.unseen?.key]) if (id) bf.hide.set(id, Date.now() + HIDE_MS);
  if (r?.gone) toast('Already answered or ended – nothing was sent', 'info');
  else if (r?.ok) toast(okMsg, 'ok');
  else toast(`✗ ${r?.error || 'failed'}`, 'err');
  emit({ type: 'act', key: it.key, r: r || { ok: false } });
  if (it.unseen && r?.ok) {
    // 248: the left column's "waiting" goes with the row – at once, a refresh can take seconds (the server's answer then says the same)
    const row = ctx.state?.act?.active?.find((x) => x.pty && x.pty === it.unseen.source?.pty);
    if (row?.state === 'waiting') (row.state = 'idle'), ctx.renderLive?.();
    ctx.refresh?.();
  }
  loadBrief();
  return r;
}
const name = (it) => it.project || 'the session';
const replyPing = (it, body) => act(it, () => window.ccs.assistantPingReply({ pingId: it.ping.id, ...body }), `✓ Sent to ${name(it)}`);
const replyStale = (it, body) => act(it, () => window.ccs.assistantStaleReply({ id: it.stale.id, ...body }), `✓ Sent to ${name(it)}`);
const dismissPing = (it) => act(it, () => window.ccs.assistantPingDismiss(it.ping.id), `Dismissed – ${name(it)} still waits in the Inbox, under the list`);
// 248: a message typed again after an answer that got lost keeps its id – the session gets it once
const sentAs = new Map(); // unseen key → { text, mid }
const replyUnseen = (it, text) =>
  act(
    it,
    async () => {
      const was = sentAs.get(it.unseen.key);
      const mid = was?.text === text ? was.mid : window.zbMsgOut?.newId();
      sentAs.set(it.unseen.key, { text, mid });
      const r = await window.ccs.ptyReply(it.unseen.source.pty, text, { ...(mid ? { mid } : {}), via: 'inbox' });
      if (r?.ok) sentAs.delete(it.unseen.key);
      return r;
    },
    `✓ Sent to ${name(it)}`,
  );
/** Mark as read (183) – seen without opening it: "waiting" ends in the left column and here. */
const readUnseen = (it) => act(it, () => markRead(it.target), `${name(it)} – marked as read`);
/** Remind me tomorrow – the stale item snoozed, its ping (the same session) dismissed and its finished turn read with it. */
const snoozeStale = (it) =>
  act(
    it,
    async () => {
      const r = await window.ccs.assistantStaleSnooze({ id: it.stale.id });
      if (r?.ok && it.ping) await window.ccs.assistantPingDismiss(it.ping.id).catch(() => null);
      if (r?.ok && it.unseen) await markRead(it.target).catch(() => null);
      return r;
    },
    `${name(it)} comes back tomorrow`,
  );
/** Close session – it cannot be undone: the view asks first (a second click / X within a few seconds). */
const endStale = (it) => act(it, () => window.ccs.assistantStaleEnd({ id: it.stale.id }), `✓ Closed ${name(it)}`);
