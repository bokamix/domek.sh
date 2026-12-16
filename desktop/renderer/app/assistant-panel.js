// 210 e2: the Assistant's panel – a column on the right of the window, in every view (projects, sessions, Inbox).
// From the top: the pings (src/notify/pings.js – an agent wants something from you: a 1–2 sentence summary, quick
// replies, your own answer, Go to chat, Dismiss; answered / closed ones folded and greyed), then the conversation with
// the Assistant (168 – the same chat: its entries drawn by entryNodes, its drafts Send / Edit / Cancel from
// assistant.js mounted above the field). The header: Open in tab and close. No memory between conversations
// (removed – DECYZJE 2026-12-15): each day / a long conversation starts fresh.
// A wide window only (> 900 px; the phone is e3). Open / width remembered per browser (zb.ap, zb.apW). ⌘J toggles it.
// Opening it calls assistantOpen() – the daily reset of the conversation happens there (a thin separator after it).
// A new ping while it is closed: a quiet toast at the right edge (no sound) and a dot with the count on its button.
// Everything from the server goes into text nodes (h()), never innerHTML.
// 210 e3 – a phone / a window ≤ 900 px: the same panel (the same nodes, the same rendering) as a sheet from the bottom
// (body.ap-sheet-open, a layer of the back stack in phone-gestures.js), opened from a round ✨ bubble at the bottom
// right with the count of open pings (above the tab bar / a session's field, hidden with the keyboard); a new ping
// with the sheet closed: a one-line "speech bubble" by it for a few seconds. A notification of an item with a ping
// (091 / 092, #open/{…, ping}) → openPing(): the panel / sheet with that ping highlighted. Offline (153): the last
// pings stay readable, their buttons off ("Offline").
import { ctx } from './ctx.js';
import { $, ctxNode, h, I, lsGet, lsSet, offline, toast } from './helpers.js';
import { dragGrip, rpReclamp, rpVisible, toggleRp } from './right-panel.js';

const AP_W = 360;
const AP_MIN = 300;
const AP_MAX = 640;
const CLOSED_SHOWN = 8; // answered / dismissed pings kept (folded) under the open ones
const WIDE = window.matchMedia('(min-width: 901px)');
const KIND_TXT = { approval: 'Approval', question: 'Question', waiting: 'Waiting for you', input: 'Input requested' };
const ASKS_TXT = { trust: 'Its agent asks whether you trust the Assistant’s folder (once).', approval: 'The Assistant asks for your permission.', question: 'The Assistant asks you something.' };
const RESET_TXT = { daily: 'New day – fresh conversation', limit: 'Fresh conversation – the last one got long' };

export const ap = {
  open: false,
  w: AP_W,
  pings: [],
  openN: 0,
  loaded: false,
  seen: new Set(), // ping ids known to this page (a new open one while the panel is closed → the toast)
  busy: new Set(), // ping ids with a reply / dismiss on its way
  texts: new Map(), // ping id → own answer being typed
  nodes: new Map(), // ping id → { node, sig }
  chat: null, // { dir, id, entries, next, busy, sending, pending, timer, gen, openTools }
  needOpen: true, // assistantOpen() is due (each time the panel opens)
  opening: null,
  convErr: null,
  reset: null, // 'daily' | 'limit' – this page saw the reset
  deb: 0,
  toastTimer: 0,
  sheet: false, // 210 e3: the sheet is open (a narrow window; not remembered – a reload starts with it closed)
  hl: /** @type {string|null} */ (null), // the ping to highlight (opened from a notification / the speech bubble)
  hlOn: /** @type {string|null} */ (null), // the ping lit right now
  hlTimer: 0,
  bubbleTimer: 0,
  offNode: /** @type {HTMLElement|null} */ (null), // the 'Offline' line over the pings
  offWas: false, // offline when last drawn
};

const supported = () => !!window.ccs?.assistantPings && !!window.ccs.assistantOpen && !!window.zbAssistant && !ctx.state.screenshot;
/** The panel is on screen – a column of a wide window or the sheet of a narrow one. */
export const apShown = () => supported() && (WIDE.matches ? ap.open : ap.sheet);
/** 210 e3: the sheet (narrow window) is open – a layer of the phone's back stack. */
export const apSheetOpen = () => apShown() && !WIDE.matches;
/** Its width while shown as a column (the right panel and the left column leave it room); the sheet takes none. */
export const apWidth = () => (apShown() && WIDE.matches ? ap.w : 0);
const MAIN_MIN = 480; // Files + Assistant in a wide window: below this for the main area one of them goes
/** 210 e3: the Files panel and this one together would leave the main area too little (rpW: the Files panel's width). */
export const apCrowded = (rpW = rpVisible() ? $('rpanel').getBoundingClientRect().width : 0) =>
  window.innerWidth - ($('sidebar')?.getBoundingClientRect().width || 0) - rpW - Math.max(AP_MIN, ap.w) < MAIN_MIN;
const offTitle = 'Offline – answer once the connection is back';
// the main area keeps ≥ 440 px next to the left column and the Files panel (when open); a too narrow window → the minimum
const rpW = () => (ctx.rpVisible?.() ? $('rpanel').getBoundingClientRect().width : 0);
const maxW = () => Math.max(AP_MIN, Math.min(AP_MAX, window.innerWidth - ($('sidebar')?.getBoundingClientRect().width || 0) - rpW() - 440));
function setW(w, save = false) {
  ap.w = Math.round(Math.min(maxW(), Math.max(AP_MIN, Number(w) || AP_W)));
  document.body.style.setProperty('--ap-w', `${ap.w}px`); // the panel's width and the toasts left of it
  if (save) lsSet('zb.apW', String(ap.w));
}
const who = (p) => [p.project || 'Inbox', p.session || p.agentName || 'session'].join(' · ');
const pingTime = (p) => ctx.relTime?.(p.since || p.createdAt) || '';

// ---------- open / close ----------
export function applyAp() {
  const ok = supported();
  $('apBtn').classList.toggle('hidden', !ok);
  $('apFab').classList.toggle('hidden', !ok);
  const show = apShown();
  const col = show && WIDE.matches;
  const sheet = show && !WIDE.matches;
  $('asstPanel').classList.toggle('hidden', !show);
  $('asstPanel').classList.toggle('ap-sheet', !WIDE.matches);
  $('asstPanel').setAttribute('role', sheet ? 'dialog' : 'complementary');
  if (sheet) $('asstPanel').setAttribute('aria-modal', 'true');
  else $('asstPanel').removeAttribute('aria-modal');
  $('apScrim').classList.toggle('hidden', !sheet);
  document.body.classList.toggle('ap-open', col);
  document.body.classList.toggle('ap-sheet-open', sheet); // phone-gestures.js: the 'asst' layer (Back closes it)
  $('apBtn').classList.toggle('on', col);
  $('apBtn').setAttribute('aria-expanded', String(col));
  $('apFab').setAttribute('aria-expanded', String(sheet));
  $('asstPanel').style.transform = '';
  paintBadge();
  rpReclamp(); // the Files panel gives room (or takes it back)
  if (show) {
    hideToast();
    hideBubble();
    if (col) setW(ap.w);
    renderHead();
    renderPings();
    renderConv();
    ensureConv();
    pollConv();
  } else {
    ap.needOpen = true;
    clearTimeout(ap.chat?.timer);
    window.zbAssistant?.mountPanel?.(null);
  }
  if (!sheet) placeFab();
  requestAnimationFrame(() => ctx.termFitSoon?.(ctx.getTerm?.()));
}
/** ⌘J, ✨, the palette: a wide window toggles the column (remembered), a narrow one the sheet. */
export function toggleAp(force) {
  if (!supported()) return;
  if (!WIDE.matches) {
    ap.sheet = force ?? !ap.sheet;
    if (!ap.sheet) $('apInput').blur();
    return applyAp(); // no focus in the field: on a phone that would bring the keyboard over the pings
  }
  const was = ap.open;
  ap.open = force ?? !ap.open;
  lsSet('zb.ap', ap.open ? '1' : '0');
  // 210 e3: with the Files panel open the main area would get too narrow – the one opened last stays
  if (ap.open && !was && rpVisible() && apCrowded()) {
    toggleRp(false);
    toast('Files panel hidden to make room for the Assistant', 'info');
  }
  applyAp();
  if (ap.open) setTimeout(() => $('apInput')?.focus({ preventScroll: true }), 60);
}
/** 210 e3: the sheet goes when something takes its place (Go to chat, Open in tab). */
const closeSheet = () => apSheetOpen() && toggleAp(false);

// ---------- the conversation (168's chat, drawn here) ----------
/** assistantOpen() once per opening of the panel: its reset, the current conversation. */
function ensureConv() {
  if (ap.opening || !ap.needOpen) return;
  ap.needOpen = false;
  ap.opening = (async () => {
    let r;
    try {
      r = await window.zbAssistant.open({});
    } catch (e) {
      r = { ok: false, error: e.message };
    }
    ap.opening = null;
    if (!r?.ok) {
      ap.convErr = r?.error || 'could not open the Assistant';
      ap.needOpen = true;
    } else {
      ap.convErr = null;
      useChat(r.dir, r.chatId, r.reset || null);
      if (r.reset || r.created) ctx.refresh?.();
    }
    renderConv();
    pollConv();
  })();
}
/** The conversation shown (reset: it was just started by the daily / long-conversation reset → its separator). */
function useChat(dir, id, reset = null) {
  if (!dir || !id) return;
  if (reset) ap.reset = reset;
  if (!ap.chat || ap.chat.id !== id || ap.chat.dir !== dir) {
    if (!reset && ap.chat) ap.reset = null; // another conversation (New conversation, a pick in the left column)
    clearTimeout(ap.chat?.timer);
    ap.chat = { dir, id, entries: [], next: 0, busy: false, sending: false, pending: null, timer: 0, gen: 0, openTools: new Set(), loaded: false };
    $('apConv').zbSig = null;
    if (apShown()) renderHead(); // 211: no ctx % of the previous conversation
  }
  if (apShown()) window.zbAssistant.mountPanel?.($('apDrafts'), id);
}
async function pollConv() {
  const c = ap.chat;
  if (!c) return;
  clearTimeout(c.timer);
  if (!apShown() || document.hidden) return;
  const gen = ++c.gen;
  let r;
  try {
    r = await window.ccs.chatEvents(c.dir, c.id, c.next);
  } catch (e) {
    r = { ok: false, error: e.message };
  }
  if (ap.chat !== c || gen !== c.gen) return;
  if (r?.ok) {
    // 223: a live session – its questions are answered in its window; /clear there = another conversation
    const moved = typeof r.conv === 'string' && c.conv != null && c.conv !== r.conv && r.from > 0;
    if (typeof r.conv === 'string') c.conv = r.conv;
    c.live = !!r.live;
    c.ended = !!r.ended;
    c.asks = !c.live ? null : r.trust ? 'trust' : r.approvals?.length ? 'approval' : r.question ? 'question' : null;
    if (c.pending && !c.sending && (Date.now() - c.sentAt > 15_000 || (r.entries || []).some((e) => e.role === 'user'))) c.pending = null;
    if (r.from > c.entries.length || moved) c.next = 0;
    else {
      c.entries = c.entries.slice(0, r.from).concat(r.entries || []);
      c.next = r.next;
      c.busy = !!r.busy;
      c.loaded = true;
      const was = JSON.stringify(c.context || null);
      c.context = r.context || null; // 211
      if (JSON.stringify(c.context) !== was) renderHead();
    }
    renderConv();
  }
  if (apShown()) c.timer = setTimeout(pollConv, c.busy || c.sending ? 1000 : 5000);
}
/** 223 e2: an empty conversation – another agent for it. */
function emptyPick() {
  const btn = window.zbAssistant.pickButton?.('btn ghost tiny', true);
  btn?.addEventListener('click', () => closeSheet());
  return btn ? h('div', { class: 'asst-empty-agent' }, 'New conversations run on ', btn) : null;
}
function renderConv() {
  const el = $('apConv');
  const c = ap.chat;
  const sig = JSON.stringify([c?.id, c?.next, c?.entries.length, c?.busy, c?.sending, c?.pending, c?.asks, c?.loaded, ap.reset, ap.convErr, !!ap.opening, offline(), window.zbAssistant._state().agent]);
  if (el.zbSig === sig) return;
  el.zbSig = sig;
  const stick = !el.children.length || el.scrollHeight - el.scrollTop - el.clientHeight < 40;
  const nodes = [];
  if (ap.reset) nodes.push(h('div', { class: 'chat-compact chat-newconv ap-reset', role: 'separator', title: 'The Assistant starts each day (or a long conversation) fresh' }, h('span', { class: 'cc-line', 'aria-hidden': 'true' }), h('span', { class: 'cc-label' }, RESET_TXT[ap.reset] || RESET_TXT.daily), h('span', { class: 'cc-line', 'aria-hidden': 'true' })));
  if (ap.convErr) nodes.push(h('div', { class: 'chat-meta err ap-err' }, `The Assistant: ${ap.convErr}`, h('button', { type: 'button', class: 'btn ghost tiny', onclick: () => (ensureConv(), renderConv()) }, 'Try again')));
  else if (!c || (!c.loaded && !c.entries.length)) nodes.push(h('div', { class: 'ap-hint dim' }, 'Opening the conversation…'));
  else if (!c.entries.length && !c.pending) nodes.push(h('div', { class: 'ap-hint dim' }, 'Ask what is going on in your projects, find a past session, or have it write to a session – nothing is sent without your OK.', emptyPick()));
  if (c) {
    nodes.push(...ctx.entryNodes(c.entries, c.openTools, c.dir));
    if (c.pending) nodes.push(h('div', { class: 'msg user pending' }, c.pending));
    const wait = ctx.workingNode(c.entries.concat(c.pending ? [{ role: 'user' }] : []), c.busy || c.sending, 'Assistant');
    if (wait && !c.asks) nodes.push(wait);
    if (c.asks) nodes.push(h('div', { class: 'ap-hint ap-asks' }, ASKS_TXT[c.asks], ' ', h('button', { type: 'button', class: 'btn ghost tiny', onclick: () => (closeSheet(), ctx.openAssistant?.({ chatId: c.id })) }, 'Open the conversation')));
  }
  el.replaceChildren(...nodes);
  if (stick) el.scrollTop = el.scrollHeight;
  $('apSend').disabled = !c || !!ap.convErr || offline();
  $('apInput').placeholder = offline() ? 'Offline' : 'Ask the Assistant…';
}
async function sendConv(e) {
  e?.preventDefault();
  const c = ap.chat;
  const ta = $('apInput');
  const text = ta.value.trim();
  if (!text || !c) return;
  if (offline()) return toast(offTitle, 'warn');
  if (c.sending) return;
  if (c.busy) return toast('The Assistant is still answering – send when it is done', 'info');
  c.sending = true;
  c.sentAt = Date.now();
  c.pending = text;
  ta.value = '';
  grow();
  renderConv();
  let r;
  // the same text again after a failure keeps its id: sent once, even when only the answer got lost
  const was = c.retry;
  const mid = was?.text === text ? was.mid : window.zbMsgOut.newId();
  c.retry = { text, mid };
  try {
    // 223: ended meanwhile (closed in its window, a restart) – it goes on where it was
    r = c.ended ? await window.zbAssistant.open({ chatId: c.id }) : null;
    if (!r || r.ok) r = await window.ccs.chatSend(c.dir, c.id, { text, attachments: [], mid });
  } catch (err) {
    r = { ok: false, error: err.message };
    ctx.reportMsg({ id: mid, text, kind: 'assistant', via: 'assistant', dir: c.dir, runId: c.id, title: 'Assistant', reason: err.message });
  }
  c.sending = false;
  if (!r?.ok || !c.live) c.pending = null; // live: until the conversation has it
  if (r?.ended) c.ended = true;
  if (r?.ok) {
    c.busy = true;
    c.retry = null;
    if (was && was.mid !== mid) ctx.replaceMsg(was.mid); // it came back to the field and was edited
  } else {
    ta.value = window.zbMsgOut.textBack(text, ta.value); // also when something was typed meanwhile
    grow();
    toast(`✗ not sent to the Assistant – ${r?.error || 'error'}`, 'err');
  }
  renderConv();
  pollConv();
}
function grow() {
  const ta = $('apInput');
  ta.style.height = 'auto';
  ta.style.height = `${Math.min(160, ta.scrollHeight)}px`;
}

// ---------- the header ----------
/** The agent of the conversation shown (the left column's list knows it). */
const chatAgent = () => (ctx.state.act?.assistant?.chats || []).find((c) => c.runId === ap.chat?.id)?.agent || null;
function renderHead() {
  const el = $('apHead');
  const n = ap.openN;
  const nodes = [
    h('span', { class: 'ap-av', 'aria-hidden': 'true' }, I('sparkle', 14)),
    h('span', { class: 'ap-title' }, 'Assistant'),
    ctx.asstAgentTag?.(chatAgent()), // 223 e2
    ctxNode(ap.chat?.context), // 211: how full its context is
    n ? h('span', { class: 'ap-count', title: `${n} agent${n === 1 ? '' : 's'} want${n === 1 ? 's' : ''} something from you` }, `${n} waiting`) : null,
    h('span', { class: 'spacer' }),
    h('button', { type: 'button', class: 'btn ghost icon ap-tab-btn', title: 'Open the conversation in a tab', 'aria-label': 'Open the conversation in a tab', onclick: () => (closeSheet(), ctx.openAssistant?.(ap.chat ? { chatId: ap.chat.id } : {})) }, I('external', 14)),
    h('button', { type: 'button', class: 'btn ghost icon ap-close', title: WIDE.matches ? 'Hide the panel (⌘J)' : 'Close', 'aria-label': 'Hide the Assistant panel', onclick: () => toggleAp(false) }, I('close', 14)),
  ];
  el.replaceChildren(...nodes.filter(Boolean));
}
// ---------- the pings ----------
async function loadPings() {
  if (!supported()) return;
  let r;
  try {
    r = await window.ccs.assistantPings({ limit: 40 });
  } catch {
    return;
  }
  if (!r?.ok) return;
  const pings = Array.isArray(r.pings) ? r.pings : [];
  const fresh = pings.filter((p) => p.state === 'open' && !ap.seen.has(p.id));
  for (const p of pings) ap.seen.add(p.id);
  const first = !ap.loaded;
  ap.loaded = true;
  ap.pings = pings;
  ap.openN = typeof r.open === 'number' ? r.open : pings.filter((p) => p.state === 'open').length;
  paintBadge();
  if (!first && fresh.length && !apShown()) (WIDE.matches ? showToast : showBubble)(fresh[0], fresh.length);
  if (apShown()) (renderHead(), renderPings());
}
function paintBadge() {
  const b = $('apBadge');
  const n = ap.openN;
  const on = n > 0 && !apShown();
  b.classList.toggle('hidden', !on);
  b.textContent = on ? String(n > 9 ? '9+' : n) : '';
  const t = n ? `Assistant – ${n} agent${n === 1 ? '' : 's'} want${n === 1 ? 's' : ''} something from you` : 'Assistant';
  $('apBtn').title = `${t} (⌘J)`;
  // 210 e3: the phone's bubble – the same count
  const f = $('apFabN');
  f.classList.toggle('hidden', !n);
  f.textContent = n ? String(n > 9 ? '9+' : n) : '';
  $('apFab').title = t;
  $('apFab').setAttribute('aria-label', t);
}
const byTime = (a, b) => String(b.since || b.createdAt).localeCompare(String(a.since || a.createdAt));
function renderPings() {
  const el = $('apPings');
  const open = ap.pings.filter((p) => p.state === 'open').sort(byTime);
  const closed = ap.pings
    .filter((p) => p.state !== 'open')
    .sort((a, b) => String(b.closedAt || b.createdAt).localeCompare(String(a.closedAt || a.createdAt)))
    .slice(0, CLOSED_SHOWN);
  const nodes = open.map(pingNode);
  // 153: offline – the last pings stay, their buttons are off; one line says why (the same node while it lasts)
  if (offline() && nodes.length) nodes.unshift((ap.offNode ||= h('div', { class: 'ap-off', role: 'status' }, I('warning', 13), 'Offline – the last pings; answer once the connection is back')));
  if (closed.length) nodes.push(h('div', { class: 'ap-earlier dim' }, 'Earlier'), ...closed.map(pingNode));
  const same = nodes.length === el.children.length && nodes.every((n, i) => el.children[i] === n);
  if (!same) {
    const a = document.activeElement;
    const sel = a && el.contains(a) && 'selectionStart' in a ? [a.selectionStart, a.selectionEnd] : null;
    el.replaceChildren(...nodes);
    if (sel && a.isConnected) (a.focus({ preventScroll: true }), a.setSelectionRange?.(...sel));
  }
  el.classList.toggle('hidden', !nodes.length);
  for (const id of [...ap.nodes.keys()]) if (!ap.pings.some((p) => p.id === id)) ap.nodes.delete(id);
  if (ap.hl || ap.hlOn) flashPing();
}
/**
 * 210 e3: the ping opened from a notification / the speech bubble – scrolled to once and lit for a few seconds (also
 * on a node drawn anew meanwhile – its summary from the model arriving).
 */
function flashPing() {
  if (ap.hl) {
    const el = $('apPings').querySelector(`[data-ping="${CSS.escape(ap.hl)}"]`);
    if (!el) return;
    ap.hlOn = ap.hl;
    ap.hl = null;
    requestAnimationFrame(() => el.scrollIntoView({ block: 'nearest' }));
    clearTimeout(ap.hlTimer);
    ap.hlTimer = setTimeout(() => ((ap.hlOn = null), flashPing()), 4000);
  }
  for (const o of $('apPings').querySelectorAll('[data-ping]')) o.classList.toggle('ap-hl', o.getAttribute('data-ping') === ap.hlOn);
}
function pingNode(p) {
  const old = ap.nodes.get(p.id);
  const sig = JSON.stringify([p.state, p.closedBy, p.answer, p.summary?.text, p.replies, p.freeText, ap.busy.has(p.id), pingTime(p), offline()]);
  const typing = old?.node.isConnected && document.activeElement?.matches?.('.ap-own-in') && old.node.contains(document.activeElement) && p.state === 'open' && !ap.busy.has(p.id);
  if (old && (old.sig === sig || typing)) return old.node;
  const node = p.state === 'open' ? openPingNode(p) : closedPing(p);
  ap.nodes.set(p.id, { node, sig });
  return node;
}
function openPingNode(p) {
  const off = offline(); // 153: readable, not answerable
  const busy = ap.busy.has(p.id) || off;
  const offT = off ? offTitle : null;
  const replies = (p.replies || []).map((r) =>
    h('button', { type: 'button', class: `btn small ap-reply${r.suggested ? ' sug' : ''}`, disabled: busy, title: offT || (r.suggested ? 'Proposed by the Assistant – sent to the session as is' : 'Sent to the session at once'), onclick: () => reply(p, { choice: r.id }) }, r.suggested ? I('sparkle', 11) : null, r.label),
  );
  let own = null;
  if (p.freeText) {
    const send = () => {
      const t = (ap.texts.get(p.id) || '').trim();
      if (t) reply(p, { text: t });
    };
    const inp = h('input', { type: 'text', class: 'ap-own-in', placeholder: off ? 'Offline' : 'Your own answer…', title: offT, 'aria-label': `Your own answer to ${who(p)}`, value: ap.texts.get(p.id) || '', disabled: busy, oninput: (e) => ap.texts.set(p.id, e.target.value), onkeydown: (e) => (e.key === 'Enter' && !e.isComposing ? (e.preventDefault(), send()) : null) });
    own = h('div', { class: 'ap-own' }, inp, h('button', { type: 'button', class: 'btn ghost icon', title: offT || 'Send this answer to the session', 'aria-label': 'Send', disabled: busy, onclick: send }, I('arrow-up', 14)));
  }
  return h(
    'article',
    { class: `ap-ping ap-k-${p.kind}${busy && !off ? ' busy' : ''}${off ? ' off' : ''}`, 'data-ping': p.id, 'aria-label': `${who(p)} wants something from you` },
    h('div', { class: 'ap-p-meta' }, h('span', { class: 'ap-kind' }, KIND_TXT[p.kind] || 'Needs you'), h('span', { class: 'dim', title: ctx.fullDate?.(p.since) || '' }, pingTime(p)), busy && !off ? h('span', { class: 'ap-sending dim' }, 'sending…') : null),
    h('div', { class: 'ap-p-lead' }, h('b', {}, who(p)), ' wants something from you'),
    h('div', { class: `ap-p-sum${p.summary?.state === 'pending' ? ' pending' : ''}` }, p.summary?.text || p.what || ''),
    replies.length ? h('div', { class: 'ap-replies' }, replies) : null,
    own,
    h('div', { class: 'ap-p-acts' }, h('button', { type: 'button', class: 'btn ghost tiny ap-go', onclick: () => goTo(p) }, 'Go to chat', I('chevron-right', 12)), h('span', { class: 'spacer' }), h('button', { type: 'button', class: 'btn ghost tiny ap-dismiss', disabled: busy, title: offT || 'Hide this ping – the session still waits', onclick: () => dismiss(p) }, 'Dismiss')),
  );
}
function closedPing(p) {
  const st = p.state === 'dismissed' ? 'dismissed' : p.closedBy === 'elsewhere' ? 'answered elsewhere' : 'answered';
  return h(
    'div',
    { class: `ap-ping ap-closed ap-st-${p.state}`, 'data-ping': p.id, title: p.summary?.text || p.what || '' },
    I(p.state === 'dismissed' ? 'close' : 'check', 12),
    h('span', { class: 'ap-c-who' }, who(p)),
    h('span', { class: 'ap-c-st' }, st, p.answer && p.closedBy === 'panel' ? `: ${p.answer}` : ''),
    h('button', { type: 'button', class: 'btn ghost tiny ap-c-go', title: 'Go to the chat', 'aria-label': `Go to ${who(p)}`, onclick: () => goTo(p) }, I('chevron-right', 12)),
  );
}
function goTo(p) {
  closeSheet();
  ctx.openInboxTarget(p.target || { type: 'inbox' });
}
function replaceLocal(np) {
  if (!np?.id) return;
  const i = ap.pings.findIndex((x) => x.id === np.id);
  if (i >= 0) ap.pings[i] = np;
}
async function reply(p, body) {
  if (ap.busy.has(p.id)) return;
  ap.busy.add(p.id);
  renderPings();
  let r;
  try {
    r = await window.ccs.assistantPingReply({ pingId: p.id, ...body });
  } catch (e) {
    r = { ok: false, error: e.message };
  }
  ap.busy.delete(p.id);
  replaceLocal(r?.ping);
  if (r?.gone) toast('Already answered or ended – nothing was sent', 'info');
  else if (r?.ok) {
    ap.texts.delete(p.id);
    toast(`✓ Sent to ${who(p)}`, 'ok');
  } else toast(`✗ ${r?.error || 'not sent'}`, 'err');
  renderPings();
  loadPings();
}
async function dismiss(p) {
  if (ap.busy.has(p.id)) return;
  ap.busy.add(p.id);
  renderPings();
  let r;
  try {
    r = await window.ccs.assistantPingDismiss(p.id);
  } catch (e) {
    r = { ok: false, error: e.message };
  }
  ap.busy.delete(p.id);
  if (!r?.ok) toast(`✗ ${r?.error || 'could not dismiss'}`, 'err');
  loadPings();
}

// ---------- the quiet toast (a new ping, the panel closed) ----------
function showToast(p, n) {
  const el = $('apToast');
  const more = n > 1 ? h('span', { class: 'ap-t-more' }, `+${n - 1}`) : null;
  el.replaceChildren(
    h('button', { type: 'button', class: 'ap-t-main', title: 'Open the Assistant panel', onclick: () => toggleAp(true) }, h('span', { class: 'ap-av', 'aria-hidden': 'true' }, I('sparkle', 13)), h('span', { class: 'ap-t-txt' }, h('b', {}, who(p)), ` – ${p.summary?.text || p.what || 'wants something from you'}`), more),
    h('button', { type: 'button', class: 'ap-t-x', title: 'Dismiss', 'aria-label': 'Dismiss', onclick: hideToast }, I('close', 12)),
  );
  el.classList.remove('hidden');
  clearTimeout(ap.toastTimer);
  ap.toastTimer = setTimeout(hideToast, 9000);
}
function hideToast() {
  clearTimeout(ap.toastTimer);
  $('apToast').classList.add('hidden');
}

// ---------- 210 e3: the phone – the ✨ bubble, its speech bubble, the sheet ----------
/** A new ping, the sheet closed: one line by the bubble for a few seconds; a tap opens the sheet at that ping. */
function showBubble(p, n) {
  const el = $('apBubble');
  el.replaceChildren(h('b', {}, who(p)), ` – ${p.summary?.text || p.what || 'wants something from you'}`, ...(n > 1 ? [h('span', { class: 'ap-t-more' }, ` +${n - 1}`)] : []));
  el.title = 'Open the Assistant';
  el.onclick = () => ((ap.hl = p.id), toggleAp(true));
  el.classList.remove('hidden');
  placeFab();
  clearTimeout(ap.bubbleTimer);
  ap.bubbleTimer = setTimeout(hideBubble, 5000);
}
function hideBubble() {
  clearTimeout(ap.bubbleTimer);
  $('apBubble').classList.add('hidden');
}
/**
 * A notification of an Inbox item with a ping (#open/{…target, ping}): the panel / sheet with it highlighted while it
 * is open; answered, dismissed or unknown (no Assistant here) → its window, as before (openInboxTarget).
 */
export async function openPing(tg) {
  const { ping, ...target } = tg || {};
  if (supported() && typeof ping === 'string') {
    if (!ap.loaded || !ap.pings.some((p) => p.id === ping)) await loadPings(); // a cold start from a push: none yet
    if (ap.pings.some((p) => p.id === ping && p.state === 'open')) {
      ap.hl = ping;
      if (apShown()) renderPings();
      else toggleAp(true);
      return;
    }
  }
  ctx.openInboxTarget(target);
}
/**
 * The bubble sits above what is at the bottom of the screen – the tab bar (085) or a session's field and what is over
 * it (queue, attachments) – never over them; the keyboard hides it (CSS). Measured, as their heights change.
 */
let fabRaf = 0;
function placeFab() {
  if (fabRaf || WIDE.matches) return;
  fabRaf = requestAnimationFrame(() => {
    fabRaf = 0;
    const H = window.innerHeight;
    let b = 0;
    const over = (el, edge = 'top') => {
      if (!el || el.closest('.hidden')) return;
      const r = el.getBoundingClientRect();
      if (r.height && r.width) b = Math.max(b, H - r[edge]);
    };
    if (getComputedStyle($('mobNav')).display !== 'none') over($('mobNav'));
    if (!$('chat').classList.contains('hidden')) over($('chat').querySelector('.chat-log-wrap'), 'bottom');
    if (!$('term').classList.contains('hidden')) (over($('termBar')), over($('termAsstDrafts')));
    document.body.style.setProperty('--ap-fab-b', `${Math.max(0, Math.round(b))}px`);
  });
}
/** The sheet follows a finger down its handle / header; far or fast enough → closed, else back up. */
(() => {
  const P = $('asstPanel');
  let y0 = 0;
  let t0 = 0;
  let dy = 0;
  let id = null;
  const start = (e) => {
    if (!apSheetOpen() || e.button > 0 || e.target.closest('button, input, textarea')) return;
    id = e.pointerId;
    y0 = e.clientY;
    t0 = performance.now();
    dy = 0;
    P.classList.add('ap-dragging-y');
    e.currentTarget.setPointerCapture?.(id);
  };
  const move = (e) => {
    if (e.pointerId !== id) return;
    dy = Math.max(0, e.clientY - y0);
    P.style.transform = dy ? `translateY(${dy}px)` : '';
  };
  const end = (e) => {
    if (e.pointerId !== id) return;
    id = null;
    P.classList.remove('ap-dragging-y');
    const v = dy / Math.max(1, performance.now() - t0);
    if (dy > Math.min(140, P.getBoundingClientRect().height * 0.25) || (dy > 30 && v > 0.6)) toggleAp(false);
    else P.style.transform = '';
  };
  for (const el of [$('apGrab'), $('apHead')]) {
    el.addEventListener('pointerdown', start);
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', end);
    el.addEventListener('pointercancel', end);
  }
})();
$('apScrim').addEventListener('click', () => toggleAp(false));
$('apFab').addEventListener('click', () => toggleAp(true));
// what moves the bubble: the window, the views (classes), the tab bar's screen (data-win), the fields' heights
window.addEventListener('resize', placeFab);
{
  const mo = new MutationObserver(() => {
    placeFab();
    if (document.body.classList.contains('drawer') && apSheetOpen()) toggleAp(false); // a swipe from the edge: the drawer wins
    // 153: offline came or went – the pings' buttons and the field follow
    if (ap.offWas !== offline()) {
      ap.offWas = offline();
      if (apShown()) (renderPings(), renderConv(), renderHead());
    }
  });
  mo.observe(document.body, { attributes: true, attributeFilter: ['class', 'data-win'] });
  mo.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
  for (const id of ['chat', 'term', 'termBar']) mo.observe($(id), { attributes: true, attributeFilter: ['class'] });
  if (typeof ResizeObserver === 'function') {
    const ro = new ResizeObserver(placeFab);
    for (const id of ['chatForm', 'termBar', 'termAsstDrafts', 'mobNav']) ro.observe($(id));
    ro.observe($('chat').querySelector('.chat-log-wrap')); // attachments, the queue, drafts over the field change it
  }
}

// ---------- start ----------
export function apInit() {
  ap.open = lsGet('zb.ap') === '1';
  setW(lsGet('zb.apW') || AP_W);
  // 210 e3: both side panels remembered open in a window too narrow for both – the Assistant (every view) stays
  if (ap.open && supported() && WIDE.matches && rpVisible() && apCrowded()) toggleRp(false);
  applyAp();
  if (!supported()) return;
  loadPings();
  // the server's push ('assistant': a ping, a draft, the conversation) – the desktop app sends no kinds
  window.ccs.onChanged?.((kinds) => {
    if (Array.isArray(kinds) && kinds.length && !kinds.includes('assistant')) return;
    clearTimeout(ap.deb);
    ap.deb = setTimeout(() => {
      loadPings();
      if (!apShown()) return;
      const cur = window.zbAssistant.chatId?.();
      if (cur && ap.chat && cur !== ap.chat.id) useChat(window.zbAssistant.dir(), cur); // a new conversation elsewhere
      pollConv();
    }, 250);
  });
  setInterval(() => !document.hidden && loadPings(), 30000);
  document.addEventListener('visibilitychange', () => !document.hidden && (loadPings(), pollConv()));
}
$('apBtn').addEventListener('click', () => toggleAp());
$('apForm').addEventListener('submit', sendConv);
$('apInput').addEventListener('input', grow);
$('apInput').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) sendConv(e);
});
WIDE.addEventListener('change', () => ((ap.sheet = false), applyAp())); // crossing 900 px: the sheet does not become the column
window.addEventListener('resize', () => apShown() && setW(ap.w));
(() => {
  const grip = $('apResize');
  let w0 = 0;
  dragGrip(grip, 'ap-dragging', {
    begin: () => (w0 = $('asstPanel').getBoundingClientRect().width),
    move: (dx) => setW(w0 - dx),
    done: () => setW($('asstPanel').getBoundingClientRect().width, true),
  });
  grip.addEventListener('dblclick', () => setW(AP_W, true));
  grip.addEventListener('keydown', (e) => {
    const d = e.key === 'ArrowLeft' ? 24 : e.key === 'ArrowRight' ? -24 : 0;
    if (d) e.preventDefault(), setW($('asstPanel').getBoundingClientRect().width + d, true);
  });
})();
