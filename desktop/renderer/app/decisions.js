// 230: ⌘D (Alt+D off a Mac) – every decision waiting for you in one window in the middle, done with the keyboard.
// The same items, order and actions as the Assistant panel's briefing (briefing.js – one source). The selected item
// unfolds: project, session, how long, its full summary (what it did, where it stopped, what it asks) and its actions
// with their keys; the others are one sentence. Keys: ↑/↓ or J/K select · 1–9 a proposed answer (Approve / Deny) ·
// Enter the first one (none: Go to chat – never Close) · R an own answer (Enter sends, Esc back to the list) · G Go to
// chat · T Remind me tomorrow · X Close session (a second X within 4 s confirms) · D Dismiss · Esc / ⌘D close.
// The shortcut is caught on window in the capture phase (like 229's Option+digit): it works from the terminal and the
// fields, and the key reaches neither. Nothing is sent without a key / click of the user (168). Offline (153): readable,
// the sending actions off, Go to chat works. The phone: no shortcut (the palette still opens it).
// 236: in a wide window (> 900 px) this window replaces the Assistant's panel on the right: under the list the
// conversation with the Assistant (assistant-panel.js lends its nodes – the same chat, its history, its drafts; they go
// back when the window closes). Tab: list ↔ field; Esc in the field: back to the list. ⌘J, the ✨ button, the palette
// and a notification of a ping open it too. On opening: what is known at once, and a look at the sources right away
// (the pings, the sessions left alone, the Inbox) – what it adds is marked "new", the selection stays; "Nothing waits"
// only after that look answered.
// 248: the newest first – a new item comes in on top: the selection stays on its item (its key), the keys and clicks act
// on the rows as drawn, and while a finger or the mouse is on the list no row moves (the new one waits until let go, one
// that is gone stays dimmed). M Mark as read – a finished session nobody has looked at.
import { ctx } from './ctx.js';
import { $, h, I, IS_MAC, offline } from './helpers.js';
import { ageWords, bf, briefItems, briefSupported, clipW, endDot, itemActions, loadBrief, offTitle, onBrief, rowText } from './briefing.js';
import { listHold } from './brief-list.js';
import { escTarget, headText, holdOrder, keyAction, moveIndex, movedKeys, newKeys, primaryAction, selectedIndex, tabTarget } from './decisions-model.js';

const WIDE = window.matchMedia('(min-width: 901px)'); // the Assistant's panel's own threshold (assistant-panel.js)

const CONFIRM_MS = 4000;
const KEY_OF = { own: 'R', go: 'G', close: 'X', snooze: 'T', dismiss: 'D', read: 'M' }; // the keys: decisions-model.js keyAction
const dl = {
  el: /** @type {HTMLElement|null} */ (null),
  list: null,
  head: null,
  note: null,
  foot: null,
  sel: /** @type {string|null} */ (null), // the selected item's key
  idx: 0,
  reply: /** @type {string|null} */ (null), // the item whose own-answer field is open
  inp: /** @type {HTMLInputElement|null} */ (null),
  confirm: /** @type {string|null} */ (null), // the item whose Close waits for the second X
  confirmTimer: 0,
  err: /** @type {{ key: string, msg: string }|null} */ (null),
  offWas: false,
  tick: 0,
  keyAt: 0, // the last ⌘D from the page (the desktop menu's accelerator may fire for the same press)
  menuAt: 0, // the last View → Decisions Waiting… (its accelerator)
  selWas: /** @type {string|null} */ (null), // the item selected when last drawn
  chat: /** @type {HTMLElement|null} */ (null), // 236: the Assistant's conversation (a wide window)
  fresh: false, // 236: this opening's look at the sources answered
  known: /** @type {Set<string>|null} */ (null), // 236: the items known when the window opened
  gen: 0,
  shown: /** @type {any[]} */ ([]), // 248: the items as drawn – what a key or a click means
};
const hold = listHold();

/** ⌘D on a Mac, Alt+D elsewhere (Ctrl+D ends a terminal's input; Option+D on a Mac stays a character). By e.code. */
export function decisionsShortcut(e) {
  return e.type === 'keydown' && e.code === 'KeyD' && !e.shiftKey && !e.ctrlKey && (IS_MAC ? e.metaKey && !e.altKey : e.altKey && !e.metaKey);
}
export const decisionsOpen = () => !!dl.el?.isConnected && ctx.modalOpen() && $('modal').contains(dl.el);
/** Opens the window, or closes it when open; another dialog open → nothing. */
export function toggleDecisions(o = {}) {
  if (decisionsOpen()) return ctx.closeModal();
  if (!briefSupported() || ctx.modalOpen()) return;
  openDecisions(o);
}
/**
 * 236: opens it (already open: stays) – chat: the focus in the Assistant's field; ping: that ping's item selected
 * (a notification, the quiet toast). Another dialog open → nothing.
 */
export function showDecisions(o = {}) {
  if (!briefSupported()) return;
  if (!decisionsOpen()) {
    if (ctx.modalOpen()) return;
    openDecisions(o);
  } else if (o.ping) selectPing(o.ping);
  else if (o.chat) chatField()?.focus();
}
/** The Assistant's field is in this window (a wide window). */
export const decisionsChat = () => !!dl.chat && decisionsOpen();
const chatField = () => (dl.chat?.isConnected ? dl.chat.querySelector('textarea') : null);
function selectPing(id) {
  const it = briefItems().find((x) => x.ping?.id === id);
  if (!it) return;
  dl.shown = []; // asked for: drawn now, also while the list is held
  select(it.key);
}
/**
 * View → Decisions Waiting… (the desktop app): the same press may reach the page too, before or after – it counts once
 * (whichever comes first toggles; the other within 600 ms is ignored).
 */
export function decisionsFromMenu() {
  if (Date.now() - dl.keyAt < 600) return;
  dl.menuAt = Date.now();
  toggleDecisions();
}

function openDecisions(o = {}) {
  Object.assign(dl, { sel: null, idx: 0, reply: null, inp: null, confirm: null, err: null, fresh: false, shown: [] });
  dl.known = bf.loaded ? new Set(briefItems().map((it) => it.key)) : null; // 236: what is new marked against this
  // 236: a wide window – the Assistant's conversation under the list (the phone and a narrow window keep the sheet)
  const chat = WIDE.matches && !ctx.isPhone() && !!ctx.apChatTo;
  // the focus: the list when something is known to wait, else (or asked for: ⌘J, ✨) the Assistant's field
  const toField = (dl.toField = chat && (o.chat || !briefItems().length));
  dl.head = h('h2', { class: 'dec-h', id: 'decTitle' });
  dl.note = h('p', { class: 'dec-note hidden', role: 'status' });
  dl.list = hold.watch(h('ul', { class: 'dec-list', role: 'listbox', tabindex: '0', autofocus: !toField, 'aria-labelledby': 'decTitle' }));
  dl.foot = h('div', { class: 'dec-foot' });
  dl.chat = chat ? h('section', { class: 'dec-chat', 'aria-label': 'Conversation with the Assistant' }) : null;
  dl.el = h(
    'div',
    { class: `dialog dec-dlg${chat ? ' with-chat' : ''}`, 'aria-labelledby': 'decTitle' },
    h('div', { class: 'dec-top' }, dl.head, h('span', { class: 'spacer' }), h('button', { type: 'button', class: 'x', title: `close (esc / ${IS_MAC ? '⌘D' : 'Alt+D'})`, 'aria-label': 'Close', onclick: () => ctx.closeModal() }, I('close'))),
    dl.note,
    dl.list,
    dl.chat,
    dl.foot,
  );
  dl.el.addEventListener('focusin', renderFoot);
  render();
  const lent = dl.chat;
  ctx.openModal(dl.el, onKey, () => {
    // closed (or replaced): the conversation's nodes go back to the panel before the dialog is emptied
    if (lent) ctx.apChatTo(null);
    if (dl.chat === lent) dl.chat = null;
    dl.gen++;
  });
  if (lent) ctx.apChatTo(lent); // openModal's focus comes a frame later: the field is there by then
  if (o.ping) selectPing(o.ping);
  // the look at the sources, at once: the pings, the sessions left alone (a full scan), the Inbox
  const gen = ++dl.gen;
  ctx.refresh?.();
  loadBrief(true).then(() => {
    if (gen !== dl.gen || !decisionsOpen()) return;
    dl.fresh = true;
    render();
    if (o.ping) selectPing(o.ping);
  });
  clearInterval(dl.tick);
  dl.tick = setInterval(() => {
    if (!decisionsOpen()) return clearInterval(dl.tick);
    if (dl.offWas !== offline()) render(); // 153: the connection came or went
  }, 1000);
}

// ---------- drawing ----------
/** The rows that still wait (a held list keeps the gone ones in their places). */
const liveN = () => dl.shown.filter((it) => !it.gone).length;
const ageTxt = (it) => {
  if (!it.since) return 'Waiting'; // 260: another computer did not say since when
  const a = ageWords(Date.now() - it.since);
  const how = it.stale?.kind === 'abandoned' ? 'Idle' : 'Waiting';
  return a ? `${how} ${a}` : `${how} under an hour`;
};
/** What the item says in full: [label, text] lines (a summary on its way / a fallback: the facts it has). */
function summaryLines(it) {
  const s = it.stale;
  const p = it.ping;
  const m = s?.summary || {};
  const out = [];
  if (s && m.state !== 'pending' && m.by !== 'fallback' && (m.did || m.stopped || m.asks)) {
    if (m.did) out.push(['Did', m.did]);
    if (m.stopped) out.push(['Stopped', m.stopped]);
    if (m.asks || p?.what) out.push(['Asks', m.asks || p.what]);
    return out;
  }
  const { text } = rowText(it);
  if (text) out.push(['', text]);
  const q = p?.what || s?.waitingFor?.text || '';
  if (q && !String(text).includes(q)) out.push(['Asks', q]);
  return out;
}

function render() {
  if (!dl.el) return;
  const r = holdOrder(dl.shown, briefItems(), hold.held());
  // 248: the same wait under another key (a ping that is a stale item too now): the selection and the answer typed go along
  for (const [from, to] of movedKeys(dl.shown, r.items)) {
    if (dl.sel === from) dl.sel = to;
    if (dl.reply === from) (dl.reply = to), dl.inp && (dl.inp.dataset.key = to);
  }
  const items = (dl.shown = r.items);
  if (r.waits) hold.again(() => decisionsOpen() && render());
  else hold.stop();
  const off = offline();
  dl.offWas = off;
  dl.idx = Math.max(0, selectedIndex(items, dl.sel, dl.idx)); // the selected one done: the next (or the one before, when last)
  const cur = items[dl.idx] || null;
  dl.sel = cur?.key || null;
  if (dl.reply && dl.reply !== dl.sel) (dl.reply = null), (dl.inp = null);
  if (dl.err && dl.err.key !== dl.sel) dl.err = null;
  const n = liveN();
  dl.head.textContent = headText(n, dl.fresh);
  dl.note.classList.toggle('hidden', !off || !n);
  renderFoot();
  const fresh = newKeys(dl.known, items.map((it) => it.key));
  dl.note.replaceChildren(...(off ? [I('warning', 13), ' Offline – answers wait for the connection. Go to chat still works.'] : []));
  // what had the focus in the old rows comes back (a new copy of it): typing an answer, an action's button
  const a = document.activeElement;
  const typing = a && a === dl.inp ? [a.selectionStart, a.selectionEnd] : null;
  const actFocus = a && dl.list.contains(a) && dl.selWas === dl.sel ? a.getAttribute('data-act') : null; // the same item only
  dl.selWas = dl.sel;
  const rows = items.map((it, j) => markNew(j === dl.idx ? bigRow(it, j, off) : smallRow(it, j), fresh.has(it.key)));
  if (!n) rows.push(h('li', { class: 'dec-empty' }, dl.fresh ? `Every session has what it needs.${ctx.isPhone() ? '' : dl.chat ? ' Ask the Assistant below, or Esc to close.' : ' Esc closes this window.'}` : ''));
  dl.list.replaceChildren(...rows);
  if (cur) dl.list.setAttribute('aria-activedescendant', `dec-o${dl.idx}`);
  else dl.list.removeAttribute('aria-activedescendant');
  if (typing && dl.inp?.isConnected) (dl.inp.focus({ preventScroll: true }), dl.inp.setSelectionRange(...typing));
  else if (actFocus) dl.list.querySelector(`.dec-item.on [data-act="${CSS.escape(actFocus)}"]:not(:disabled)`)?.focus({ preventScroll: true });
  if (decisionsOpen() && !dl.el.contains(document.activeElement)) (dl.toField && chatField()) ? chatField().focus({ preventScroll: true }) : dl.list.focus({ preventScroll: true });
  dl.list.querySelector('.dec-item.on')?.scrollIntoView({ block: 'nearest' });
}
/** 236: an item that came with this opening's look – a quiet "new" by its project (the selection does not move to it). */
function markNew(li, on) {
  if (!on) return li;
  li.classList.add('dec-new');
  li.querySelector('b')?.after(h('span', { class: 'dec-newtag', title: 'Came in while this window was open' }, 'new'));
  return li;
}
/** The keys line: the list's keys, or – the focus in the Assistant's field – the field's. */
function renderFoot() {
  if (!dl.foot) return;
  const k = (t) => h('kbd', {}, t);
  const s = (...c) => h('span', {}, ...c);
  const n = liveN();
  const inField = !!dl.chat && document.activeElement === chatField();
  const want = inField ? (n ? 'field' : 'field0') : n ? (dl.chat ? 'list+chat' : 'list') : dl.chat ? 'empty+chat' : 'none';
  if (dl.foot.dataset.mode === want) return;
  dl.foot.dataset.mode = want;
  const listKeys = [s(k('↑'), k('↓'), ' select'), s(k('1–9'), ' answer'), s(k('↵'), ' first answer'), s(k('R'), ' reply'), s(k('G'), ' go to chat'), s(k('T'), ' tomorrow'), s(k('X'), ' close session'), s(k('D'), ' dismiss'), s(k('M'), ' mark as read')];
  const parts = {
    list: [...listKeys, s(k('esc'), ' close')],
    'list+chat': [...listKeys, s(k('tab'), ' ask the Assistant'), s(k('esc'), ' close')],
    field: [s(k('↵'), ' send'), s(k('⇧'), k('↵'), ' new line'), s(k('tab'), ' / ', k('esc'), ' back to the list')],
    field0: [s(k('↵'), ' send'), s(k('⇧'), k('↵'), ' new line'), s(k('esc'), ' close')],
    'empty+chat': [s(k('tab'), ' ask the Assistant'), s(k('esc'), ' close')],
    none: [],
  }[want];
  dl.foot.replaceChildren(...parts);
  dl.foot.classList.toggle('hidden', !parts.length); // nothing to act on: no keys to list
}
function smallRow(it, j) {
  const { text } = rowText(it);
  return h(
    'li',
    { class: `dec-item${it.gone ? ' row-gone' : ''}`, role: 'option', id: `dec-o${j}`, 'aria-selected': 'false', 'aria-disabled': it.gone ? 'true' : null, onclick: () => !it.gone && select(it.key) },
    h('p', { class: 'dec-line' }, h('b', {}, it.project || it.ping?.agentName || 'Session'), it.far ? h('span', { class: 'bf-mach' }, it.far.computer) : null, text ? ` – ${endDot(clipW(text, 140))}` : '', h('span', { class: 'dec-age' }, it.gone ? ' No longer on the list.' : ` ${ageTxt(it)}.`)),
  );
}
function bigRow(it, j, off) {
  const s = it.stale;
  const p = it.ping;
  const busy = bf.busy.has(it.key);
  const acts = itemActions(it);
  const pri = primaryAction(acts);
  const sum = summaryLines(it);
  const pending = rowText(it).pending;
  let num = 0;
  const btns = [];
  for (const a of acts) {
    if (a.kind === 'own' && dl.reply === it.key) continue; // its field is open below
    const key = a.kind === 'answer' ? (++num <= 9 ? String(num) : null) : KEY_OF[a.kind];
    const sure = a.kind === 'close' && dl.confirm === it.key;
    const label = a.kind === 'answer' ? clipW(a.full, 80) : sure ? 'Really close? Press X again' : a.label;
    const dis = (a.sends || a.kind === 'own') && (off || busy);
    btns.push(
      h(
        'button',
        {
          type: 'button',
          class: `dec-a${a === pri ? ' pri' : ''}${sure ? ' danger' : ''}`,
          'data-act': a.kind === 'answer' ? `a${num}` : a.kind,
          disabled: dis,
          title: dis && off ? offTitle : sure ? 'It cannot be undone' : a.kind === 'answer' && a.full !== label ? a.full : a.title,
          'aria-keyshortcuts': key || null,
          onclick: () => run(it, a),
        },
        key ? h('kbd', {}, key) : null,
        h('span', {}, label),
        a === pri ? h('span', { class: 'dec-enter', 'aria-hidden': 'true' }, '↵') : null,
      ),
    );
  }
  let field = null;
  if (dl.reply === it.key) {
    if (!dl.inp || dl.inp.dataset.key !== it.key) {
      dl.inp = h('input', { type: 'text', class: 'dec-own-in', 'data-key': it.key, placeholder: ctx.isPhone() ? 'Your answer…' : 'Your answer… (Enter sends, Esc back)', enterkeyhint: 'send', 'aria-label': `Your answer to ${it.project || 'this session'}`, onkeydown: ownKey });
      dl.inp.value = '';
    }
    dl.inp.disabled = off || busy;
    field = h('div', { class: 'dec-own' }, dl.inp);
  }
  return h(
    'li',
    { class: `dec-item on${busy ? ' busy' : ''}`, role: 'option', id: `dec-o${j}`, 'aria-selected': 'true' },
    h('p', { class: 'dec-who' }, h('b', {}, it.project || p?.agentName || 'Session'), it.far ? h('span', { class: 'bf-mach' }, it.far.computer) : null, h('span', { class: 'dec-meta' }, [it.far?.title || s?.title || p?.session || it.unseen?.source?.title, ageTxt(it)].filter(Boolean).join(' · '))),
    sum.length
      ? h(
          'dl',
          { class: 'dec-sum' },
          sum.map(([k, v]) => h('div', { class: `dec-sl${k ? '' : ' plain'}` }, k ? h('dt', {}, k) : null, h('dd', {}, endDot(String(v).trim())))),
        )
      : null,
    pending ? h('p', { class: 'dec-pend' }, 'The summary is on its way – this is what the session said.') : null,
    busy ? h('p', { class: 'dec-pend', role: 'status' }, 'Sending…') : null,
    dl.err?.key === it.key ? h('p', { class: 'dec-err', role: 'alert' }, `Not done – ${dl.err.msg}`) : null,
    h('div', { class: 'dec-acts' }, btns),
    field,
  );
}

// ---------- acting ----------
function select(key) {
  dl.sel = key;
  dl.confirm = null;
  render();
  dl.list.focus({ preventScroll: true });
}
async function run(it, a) {
  if (!a) return;
  if (a.kind === 'go') return ctx.closeModal(), a.run(); // closed first: its focus goes back, then the session's window takes it
  if (a.kind === 'own') return openReply(it);
  if (a.sends && (offline() || bf.busy.has(it.key))) return;
  if (a.kind === 'close') {
    clearTimeout(dl.confirmTimer);
    if (dl.confirm !== it.key) {
      dl.confirm = it.key;
      dl.confirmTimer = setTimeout(() => ((dl.confirm = null), decisionsOpen() && render()), CONFIRM_MS);
      return render();
    }
    dl.confirm = null;
  }
  done(it, await a.run());
}
function done(it, r) {
  dl.err = r && !r.ok && !r.gone ? { key: it.key, msg: r.error || 'failed' } : null;
  if (r?.ok || r?.gone) (dl.reply = null), (dl.inp = null);
  if (!decisionsOpen()) return;
  render();
  if (dl.reply === it.key && dl.inp?.isConnected) dl.inp.focus(); // not sent: the answer is still there to fix (the field was off while it went)
}
function openReply(it) {
  if (offline() || bf.busy.has(it.key)) return;
  dl.reply = it.key;
  render();
  dl.inp?.focus();
}
function ownKey(e) {
  if (e.isComposing) return;
  if (e.key === 'Enter') {
    e.preventDefault();
    const it = dl.shown.find((x) => x.key === dl.reply && !x.gone);
    const t = dl.inp.value.trim();
    const a = it && itemActions(it).find((x) => x.kind === 'own');
    if (a && t && !offline() && !bf.busy.has(it.key)) a.run({ text: t }).then((r) => done(it, r));
  } else if (e.key === 'Escape') {
    e.preventDefault();
    e.stopPropagation(); // back to the list – the window stays
    dl.reply = null;
    dl.inp = null;
    render();
    dl.list.focus({ preventScroll: true });
  }
}
/** The window's keys (settings.js calls it for keys outside a text field; true → handled). */
function onKey(e) {
  if (e.metaKey || e.ctrlKey || e.altKey) return false;
  const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
  // 248: the rows as drawn – the pings may be known before the look that draws them ends (loadBrief), and by index a key
  // would then mean another session
  const items = dl.shown;
  const to = moveIndex(items, dl.idx, k);
  if (to != null) {
    if (to >= 0) select(items[to].key);
    return true;
  }
  const it = items.find((x) => x.key === dl.sel && !x.gone);
  const a = it ? keyAction(k, itemActions(it)) : null;
  if (!it || a === null) return false;
  if (k === 'Enter' && e.target.closest?.('button')) return false; // a focused button: Enter clicks it
  if (e.repeat) return true; // a key held down sends nothing more (168)
  run(it, a); // an action this item has not: nothing
  return true;
}

onBrief(() => decisionsOpen() && render());
// 236: Tab and Esc between the list and the Assistant's field – on window in the capture phase: before the dialog's
// Tab trap (settings.js) and its Esc (palette.js), which still handle every other place in the window
window.addEventListener(
  'keydown',
  (e) => {
    if ((e.key !== 'Tab' && e.key !== 'Escape') || e.isComposing || e.metaKey || e.ctrlKey || e.altKey || !decisionsChat()) return;
    const f = chatField();
    const zone = e.target === dl.list ? 'list' : e.target === f ? 'field' : 'other';
    if (zone === 'other') return;
    let to = null;
    if (e.key === 'Tab') to = tabTarget(zone, e.shiftKey);
    else if (zone === 'field') to = escTarget(zone, briefItems().length > 0);
    if (!to) return;
    e.preventDefault();
    e.stopPropagation();
    if (to === 'close') return ctx.closeModal();
    (to === 'field' ? f : dl.list).focus({ preventScroll: true });
  },
  true,
);
// capture: before xterm / the message field / any input – ⌘D must reach neither (a browser: no bookmark either)
window.addEventListener(
  'keydown',
  (e) => {
    if (!decisionsShortcut(e) || ctx.isPhone() || !briefSupported()) return;
    e.preventDefault();
    e.stopPropagation();
    const menu = Date.now() - dl.menuAt < 600; // the desktop menu's accelerator took this press first
    dl.keyAt = Date.now();
    if (e.repeat || menu) return;
    toggleDecisions();
  },
  true,
);
