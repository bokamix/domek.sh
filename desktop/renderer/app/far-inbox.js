// 260 e4: what waits for you on the other computers – asked of the main one (window.ccs.otherInboxes: it collects them,
// src/server/far-inbox.js) and given to the one list of what waits (briefing.js: the Inbox, ⌘D, the phone's lists, every
// count). A page that works on another computer gets the main one's own items the same way, and its notifications: the
// chosen computer tells its page only about itself. Nothing runs until another computer is on the list (machines.js).
import { ctx } from './ctx.js';
import { setFar } from './briefing.js';
import { showInboxEvents, syncNotch } from './data.js';
import { farRows } from './decisions-model.js';
import { offline } from './helpers.js';

const M = window.zbMachine;
const EVERY_MS = 4000;
const PUSHED_MS = 12000; // the server tells of a change (web-api.js pushLive)

let last = null; // the last answer
let rows = [];
let at = 0;
let busy = false;
let again = false;
let timer = 0;
let sig = '[]';
const cursor = { since: undefined, boot: undefined };

/** The main computer answers with its events: this page's notifications come from there (data.js takeInboxEvents). */
export const farEvents = () => !!M?.id && !!last?.inboxEvents;
/** What waits elsewhere is known – a count with it is the count of all. */
export const farKnown = () => !!last;
export const farItems = () => rows;

export async function loadFar() {
  if (!timer) return;
  if (busy) return void (again = true);
  busy = true;
  at = Date.now();
  const o = {};
  if (M?.id) {
    o.main = true;
    if (!M.app) {
      // the app's notifications are main-watch.js's
      Object.assign(o, { inboxSince: cursor.since, inboxBoot: cursor.boot });
      const pushId = window.ccs.webPush?.id?.();
      if (pushId) Object.assign(o, { pushId, focused: !document.hidden && document.hasFocus() }); // no push to a device that is looking
    }
  }
  const r = await window.ccs.otherInboxes(o).catch(() => null);
  busy = false;
  if (r?.ok && Array.isArray(r.computers)) {
    last = r;
    paint();
    const ev = r.inboxEvents;
    if (M?.id && !M.app && ev) {
      cursor.since = ev.seq ?? cursor.since;
      cursor.boot = ev.boot ?? cursor.boot;
      showInboxEvents(ev.events);
    }
  } else if (last && !offline()) {
    // no answer though the page is not offline: nothing is known now (offline, the whole page says "as of")
    last = null;
    paint();
  }
  if (again) (again = false), loadFar();
}
function paint() {
  rows = farRows(last, M?.id || null);
  const next = JSON.stringify([rows, last?.computers.map((c) => [c.id, c.state, c.had])]);
  if (next === sig) return;
  sig = next;
  setFar(rows);
  syncNotch();
  if (!ctx.gestureHeld?.()) ctx.renderLive?.();
}

/** machines.js: are there other computers? */
export function farOn(on) {
  if (!window.ccs.otherInboxes || on === !!timer) return;
  if (!on) {
    clearInterval(timer);
    timer = 0;
    last = null;
    return paint();
  }
  timer = setInterval(() => {
    // a hidden page: only what notifies or carries the number in the Dock
    if (document.hidden && !(M?.app || (M?.id && ctx.ux.notifyOn?.(true)))) return;
    if (!M?.id && window.ccs.pushLive?.() && Date.now() - at < PUSHED_MS) return;
    loadFar();
  }, EVERY_MS);
  loadFar();
}
window.ccs.onChanged?.(() => timer && !document.hidden && loadFar());
document.addEventListener('visibilitychange', () => timer && !document.hidden && loadFar());

/** One computer (null: the main one) as last heard: { count, state, had } | null (not known). */
export function farOf(id) {
  if ((id || null) === (M?.id || null)) return { count: Math.max(0, ctx.inboxTotal() - rows.length), state: null, had: null };
  if (!id) return last?.main ? { count: last.main.items.length, state: 'online', had: null } : null;
  const c = last?.computers.find((x) => x.id === id);
  return c ? { count: c.items.length, state: c.state, had: c.had } : null;
}
const hhmm = (iso) => {
  const d = new Date(iso);
  const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  return d.toDateString() === new Date().toDateString() ? time : `${d.toLocaleDateString([], { day: 'numeric', month: 'short' })}, ${time}`;
};
/** "2 waiting" · "2 waited at 14:05" (away now) · ''. */
export function farWords(id) {
  const f = farOf(id);
  return f?.had ? `${f.had.count} waited at ${hhmm(f.had.at)}` : f?.count ? `${f.count} waiting` : '';
}
/** The computers that are away and had something waiting – said under the Inbox's list, never as rows of now. */
export const farNotes = () => (last?.computers || []).filter((c) => c.had && c.id !== M?.id).map((c) => `“${c.name}” is offline – ${c.had.count === 1 ? 'one thing' : `${c.had.count} things`} waited there at ${hhmm(c.had.at)}.`);
