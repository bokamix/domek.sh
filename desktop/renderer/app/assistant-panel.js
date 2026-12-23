// 210 e2: the Assistant's panel – a column on the right of the window, in every view (projects, sessions, Inbox).
// 228 e2: from the top the **briefing** – what waits for you now, one numbered list of sentences: the open pings
// (src/notify/pings.js – an agent wants something from you) and the sessions left alone (src/notify/stale.js – waiting
// > 24 h, finished and idle > 2 days; their exact summary), one row per session, the newest first (248). A row: project, one
// sentence, how long, and its actions as links (proposed answers, Approve / Deny, Reply – an own answer, Go to chat,
// Close session – a second click confirms –, Remind me tomorrow, Dismiss). Nothing happens without a click (168).
// Under it the conversation with the Assistant (168 – the same chat: its entries drawn by entryNodes, its drafts
// Send / Edit / Cancel from assistant.js mounted above the field). An empty conversation: the briefing takes the
// panel ("Start with <project>"); nothing waits → "Nothing waits for you" and example questions (227). A conversation
// with entries: the briefing folds to one line over it (a click unfolds it). The history is the Inbox's (227).
// The header: Open in tab and close. No memory between conversations (DECYZJE 2026-12-15).
// A wide window only (> 900 px; the phone is e3). Open / width remembered per browser (zb.ap, zb.apW). ⌘J toggles it.
// Opening it calls assistantOpen() – the daily reset of the conversation happens there (a thin separator after it).
// A new ping while it is closed: a quiet toast at the right edge (no sound) and a dot with the count on its button.
// Everything from the server goes into text nodes (h()), never innerHTML.
// 210 e3 – a phone / a window ≤ 900 px: the same panel (the same nodes, the same rendering) as a sheet from the bottom
// (body.ap-sheet-open, a layer of the back stack in phone-gestures.js), opened from a round ✨ bubble at the bottom
// right with the count of the briefing (above the tab bar / a session's field, hidden with the keyboard); a new ping
// with the sheet closed: a one-line "speech bubble" by it for a few seconds. A notification of an item with a ping
// (091 / 092, #open/{…, ping}) → openPing(): the panel / sheet with that row highlighted. Offline (153): the last
// rows stay readable, their actions off ("Offline").
// 230: the rows, their order and their actions come from briefing.js – shared with the ⌘D window (decisions.js).
import { ctx } from './ctx.js';
import { $, ctxNode, h, I, IS_MAC, lsGet, lsSet, offline, reduceMotion, toast } from './helpers.js';
import { dragGrip, rpReclamp, rpVisible } from './right-panel.js';
import { bf, briefItems, briefSupported, goToItem, isHidden, loadBrief, offTitle, onBrief } from './briefing.js';
import { briefList } from './brief-list.js';

const AP_W = 360;
const AP_MIN = 300;
const AP_MAX = 640;
const WIDE = window.matchMedia('(min-width: 901px)');
const ASKS_TXT = { trust: 'Its agent asks whether you trust the Assistant’s folder (once).', approval: 'The Assistant asks for your permission.', question: 'The Assistant asks you something.' };
const RESET_TXT = { daily: 'New day – fresh conversation', limit: 'Fresh conversation – the last one got long' };
const WORDS = ['No', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten'];

export const ap = {
  open: false,
  w: AP_W,
  openN: 0, // rows of the briefing
  list: /** @type {any} */ (null), // 241: its rows – brief-list.js, the same drawing as the Inbox's list
  briefOpen: false, // the folded briefing (a conversation going on) unfolded
  wasShown: false,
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
  offWas: false, // offline when last drawn
  bf: /** @type {Record<string, HTMLElement>|null} */ (null), // the briefing's fixed parts
  inDec: false, // 236: the conversation's nodes are in the ⌘D window (apChatTo)
  decHead: /** @type {HTMLElement|null} */ (null), // 236: its line there
};

const supported = briefSupported;
/**
 * The panel is on screen – the sheet of a narrow window. 236: a wide window has no column any more – the ⌘D window
 * (decisions.js) holds the briefing and this conversation there (apChatTo); ⌘J, ✨ and the palette open it.
 */
export const apShown = () => supported() && !WIDE.matches && ap.sheet;
/** 210 e3: the sheet (narrow window) is open – a layer of the phone's back stack. */
export const apSheetOpen = () => apShown();
/** 236: the conversation is on screen – in the sheet or in the ⌘D window. */
export const apChatShown = () => apShown() || ap.inDec;
/** 236: what leaves the conversation for another view (Open in tab, Go to chat): the sheet or the ⌘D window closes. */
const leave = () => (ap.inDec ? ctx.closeModal() : closeSheet());
/** Its width while shown as a column (the right panel and the left column leave it room); the sheet takes none. */
export const apWidth = () => (apShown() && WIDE.matches ? ap.w : 0);
const MAIN_MIN = 480; // Files + Assistant in a wide window: below this for the main area one of them goes
/** 210 e3: the Files panel and this one together would leave the main area too little (rpW: the Files panel's width). */
export const apCrowded = (rpW = rpVisible() ? $('rpanel').getBoundingClientRect().width : 0) =>
  window.innerWidth - ($('sidebar')?.getBoundingClientRect().width || 0) - rpW - Math.max(AP_MIN, ap.w) < MAIN_MIN;
// the main area keeps ≥ 440 px next to the left column and the Files panel (when open); a too narrow window → the minimum
const rpW = () => (ctx.rpVisible?.() ? $('rpanel').getBoundingClientRect().width : 0);
const maxW = () => Math.max(AP_MIN, Math.min(AP_MAX, window.innerWidth - ($('sidebar')?.getBoundingClientRect().width || 0) - rpW() - 440));
function setW(w, save = false) {
  ap.w = Math.round(Math.min(maxW(), Math.max(AP_MIN, Number(w) || AP_W)));
  document.body.style.setProperty('--ap-w', `${ap.w}px`); // the panel's width and the toasts left of it
  if (save) lsSet('zb.apW', String(ap.w));
}
const who = (p) => [p.project || 'Inbox', p.session || p.agentName || 'session'].join(' · ');

// ---------- open / close ----------
export function applyAp() {
  const ok = supported();
  $('apBtn').classList.toggle('hidden', !ok);
  $('apFab').classList.toggle('hidden', !ok);
  const show = apShown();
  const col = show && WIDE.matches;
  const sheet = show && !WIDE.matches;
  const wasSheet = ap.wasShown && $('asstPanel').classList.contains('ap-sheet');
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
  if (sheet !== !!wasSheet) sheetMoves(sheet);
  paintBadge();
  rpReclamp(); // the Files panel gives room (or takes it back)
  if (show) {
    hideToast();
    hideBubble();
    if (col) setW(ap.w);
    renderHead();
    renderConv();
    renderBrief();
    ensureConv();
    pollConv();
    if (!ap.wasShown) loadBrief(true); // the full look (a scan of the sessions, up to a few seconds) once per opening
  } else if (!ap.inDec) {
    ap.needOpen = true;
    clearTimeout(ap.chat?.timer);
    window.zbAssistant?.mountPanel?.(null);
  }
  ap.wasShown = show;
  if (!sheet) placeFab();
  requestAnimationFrame(() => ctx.termFitSoon?.(ctx.getTerm?.()));
}
/**
 * ⌘J, ✨, the palette: a narrow window toggles the sheet. 236: a wide one opens the ⌘D window with the focus in the
 * Assistant's field (⌘J / ✨ again closes it); force false there: nothing (no column to hide – Files has its room).
 */
export function toggleAp(force) {
  if (!supported()) return;
  if (!WIDE.matches) {
    ap.sheet = force ?? !ap.sheet;
    if (!ap.sheet) $('apInput').blur();
    return applyAp(); // no focus in the field: on a phone that would bring the keyboard over the briefing
  }
  if (force === false) return;
  if (force) return ctx.showDecisions?.({ chat: true });
  ctx.toggleDecisions?.({ chat: true });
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
    if (apChatShown()) renderHead(); // 211: no ctx % of the previous conversation
  }
  if (apChatShown()) window.zbAssistant.mountPanel?.($('apDrafts'), id);
}
async function pollConv() {
  const c = ap.chat;
  if (!c) return;
  clearTimeout(c.timer);
  if (!apChatShown() || document.hidden) return;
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
  if (apChatShown()) c.timer = setTimeout(pollConv, c.busy || c.sending ? 1000 : 5000);
}
/** 223 e2: an empty conversation – another agent for it (227: by the field, not in the empty state). */
function renderPick(show) {
  const el = $('apAgent');
  const btn = show ? window.zbAssistant.pickButton?.('btn ghost tiny ap-agent-pick', true) : null;
  btn?.addEventListener('click', () => (ap.inDec ? null : closeSheet())); // its menu opens over the ⌘D window
  el.replaceChildren(...(btn ? [h('span', { class: 'ap-agent-lbl' }, 'New conversations run on'), btn] : []));
  el.classList.toggle('hidden', !btn);
}
/** 227: what to ask – a click puts the text in the field (sent only by you). The same examples as the Assistant's chat. */
const EXAMPLES = ['What is going on in my sessions?', 'What did we decide about the login last week?', 'Tell the session in api to run the tests.'];
function useExample(t) {
  const ta = $('apInput');
  ta.value = t;
  ta.dispatchEvent(new Event('input', { bubbles: true }));
  ta.focus();
  ta.setSelectionRange?.(t.length, t.length);
}
/** Today's line over the briefing: "SUNDAY, 20 DEC · 11:20" (capitals from CSS). */
function dateLine() {
  const d = new Date();
  const day = d.toLocaleDateString('en-GB', { weekday: 'long' });
  const dm = d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
  return `${day}, ${dm} · ${d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}`;
}
/** 228 e2: nothing waits – one sentence and the example questions of 227. */
const emptyNode = () =>
  h(
    'div',
    { class: 'ap-empty' },
    h('div', { class: 'bf-date' }, dateLine()),
    h('h2', { class: 'bf-h' }, 'Nothing waits for you.'),
    h('div', { class: 'ap-empty-sub' }, 'Ask about any project – what is going on, a past session, a message to a session. Nothing is sent without your OK.'),
    h('div', { class: 'ap-ex', role: 'group', 'aria-label': 'Example questions' }, EXAMPLES.map((t) => h('button', { type: 'button', class: 'ap-ex-btn', title: 'Put this in the field', onclick: () => useExample(t) }, t))),
  );
/** The conversation has something in it (the briefing folds over it). */
const convBusy = () => !!(ap.chat && (ap.chat.entries.length || ap.chat.pending));
function renderConv() {
  const el = $('apConv');
  const c = ap.chat;
  const dec = ap.inDec; // 236: in the ⌘D window – its list says what waits; here only the conversation
  const waits = !dec && briefItems().length > 0;
  const sig = JSON.stringify([c?.id, c?.next, c?.entries.length, c?.busy, c?.sending, c?.pending, c?.asks, c?.loaded, ap.reset, ap.convErr, !!ap.opening, offline(), window.zbAssistant._state().agent, waits, dec]);
  if (el.zbSig !== sig) {
    el.zbSig = sig;
    const stick = !el.children.length || el.scrollHeight - el.scrollTop - el.clientHeight < 40;
    const nodes = [];
    if (ap.reset) nodes.push(h('div', { class: 'chat-compact chat-newconv ap-reset', role: 'separator', title: 'The Assistant starts each day (or a long conversation) fresh' }, h('span', { class: 'cc-line', 'aria-hidden': 'true' }), h('span', { class: 'cc-label' }, RESET_TXT[ap.reset] || RESET_TXT.daily), h('span', { class: 'cc-line', 'aria-hidden': 'true' })));
    if (ap.convErr) nodes.push(h('div', { class: 'chat-meta err ap-err' }, `The Assistant: ${ap.convErr}`, h('button', { type: 'button', class: 'btn ghost tiny', onclick: () => (ensureConv(), renderConv()) }, 'Try again')));
    else if (dec ? !!ap.opening && !c?.entries.length : (!c || (!c.loaded && !c.entries.length)) && !waits) nodes.push(h('div', { class: 'ap-hint dim' }, 'Opening the conversation…'));
    const empty = !ap.convErr && !!c?.loaded && !c.entries.length && !c.pending;
    // 236: the ⌘D window – no conversation yet (it opens with the first focus on the field) or an empty one: one line
    if (dec && !ap.convErr && !ap.opening && (!c || empty)) nodes.push(decEmptyNode());
    else if (empty && !waits) nodes.push(emptyNode());
    if (c) {
      nodes.push(...ctx.entryNodes(c.entries, c.openTools, c.dir));
      if (c.pending) nodes.push(h('div', { class: 'msg user pending' }, c.pending));
      const wait = ctx.workingNode(c.entries.concat(c.pending ? [{ role: 'user' }] : []), c.busy || c.sending, 'Assistant');
      if (wait && !c.asks) nodes.push(wait);
      if (c.asks) nodes.push(h('div', { class: 'ap-hint ap-asks' }, ASKS_TXT[c.asks], ' ', h('button', { type: 'button', class: 'btn ghost tiny', onclick: () => (leave(), ctx.openAssistant?.({ chatId: c.id })) }, 'Open the conversation')));
    }
    el.replaceChildren(...nodes);
    renderPick(empty && !dec);
    if (stick) el.scrollTop = el.scrollHeight;
    $('apSend').disabled = (!c && !dec) || !!ap.convErr || offline();
    $('apInput').placeholder = offline() ? 'Offline' : dec ? 'Ask the Assistant about any project…' : waits && !convBusy() ? 'Ask about any of these…' : 'Ask the Assistant…';
  }
  if (!dec) renderBrief(); // folds / unfolds with the conversation
}
/** 236: the ⌘D window's empty conversation – one quiet line with the example questions (a click: into the field). */
const decEmptyNode = () =>
  h(
    'div',
    { class: 'dec-chat-empty' },
    h('span', { class: 'dim' }, 'Ask about any project – nothing is sent to a session without your OK. Try: '),
    ...EXAMPLES.flatMap((t, i) => [i ? h('span', { class: 'dim' }, ' · ') : null, h('button', { type: 'button', class: 'linkish dec-ex', title: 'Put this in the field', onclick: () => useExample(t) }, t)]),
  );
async function sendConv(e) {
  e?.preventDefault();
  const ta = $('apInput');
  const text = ta.value.trim();
  if (!text) return;
  // 236: the ⌘D window opens the conversation with the field's first focus – a quick Enter waits for it
  if (ap.inDec && !ap.chat) ensureConv();
  if (ap.opening) await ap.opening;
  const c = ap.chat;
  if (!c) return;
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
const waitsTxt = (n) => `${n} thing${n === 1 ? '' : 's'} wait${n === 1 ? 's' : ''} for you`;
function renderHead() {
  if (ap.inDec) return renderDecHead();
  const el = $('apHead');
  const n = ap.openN;
  const nodes = [
    h('span', { class: 'ap-av', 'aria-hidden': 'true' }, I('sparkle', 14)),
    h('span', { class: 'ap-title' }, 'Assistant'),
    ctx.asstAgentTag?.(chatAgent()), // 223 e2
    ctxNode(ap.chat?.context), // 211: how full its context is
    n ? h('span', { class: 'ap-count', title: waitsTxt(n) }, `${n} waiting`) : null,
    h('span', { class: 'spacer' }),
    h('button', { type: 'button', class: 'btn ghost icon ap-tab-btn', title: 'Open the conversation in a tab', 'aria-label': 'Open the conversation in a tab', onclick: () => (closeSheet(), ctx.openAssistant?.(ap.chat ? { chatId: ap.chat.id } : {})) }, I('external', 14)),
    h('button', { type: 'button', class: 'btn ghost icon ap-close', title: WIDE.matches ? 'Hide the panel (⌘J)' : 'Close', 'aria-label': 'Hide the Assistant panel', onclick: () => toggleAp(false) }, I('close', 14)),
  ];
  el.replaceChildren(...nodes.filter(Boolean));
}

// ---------- 236: the conversation in the ⌘D window (a wide window) ----------
/** Its line over the conversation: "Assistant", its agent, how full its context is, Open in tab. */
function renderDecHead() {
  const el = ap.decHead;
  if (!el) return;
  el.replaceChildren(
    ...[
      h('span', { class: 'dec-chat-t' }, 'Assistant'),
      ctx.asstAgentTag?.(chatAgent()),
      ctxNode(ap.chat?.context),
      h('span', { class: 'spacer' }),
      h('button', { type: 'button', class: 'btn ghost icon tiny', title: 'Open the conversation in a tab', 'aria-label': 'Open the conversation in a tab', onclick: () => (leave(), ctx.openAssistant?.(ap.chat ? { chatId: ap.chat.id } : {})) }, I('external', 14)),
    ].filter(Boolean),
  );
}
const CHAT_IDS = ['apConv', 'apDrafts', 'apAgent', 'apForm'];
const chatHome = CHAT_IDS.map((id) => [$(id), $(id).parentNode, $(id).nextSibling]); // where they go back to
/**
 * The ⌘D window lends a place to the conversation (host) – the same nodes as the sheet's, so the same chat, drafts,
 * field, its text and retry; null: they go back (decisions.js calls it as the window closes, before it is emptied).
 * The conversation itself (assistantOpen – its daily reset, a live session) opens with the field's first focus.
 */
export function apChatTo(host) {
  if (host) {
    ap.inDec = true;
    hideToast(); // what it announced is in the window now (and it would lie over its close button)
    ap.decHead = h('div', { class: 'dec-chat-h' });
    host.append(ap.decHead, ...CHAT_IDS.map((id) => $(id)));
    $('apAgent').classList.add('hidden');
    const id = window.zbAssistant?.chatId?.();
    const dir = window.zbAssistant?.dir?.();
    if (!ap.chat && id && dir) useChat(dir, id);
    else if (ap.chat) window.zbAssistant.mountPanel?.($('apDrafts'), ap.chat.id);
    $('apConv').zbSig = null;
    renderDecHead();
    renderConv();
    grow();
    pollConv();
    return;
  }
  if (!ap.inDec) return;
  ap.inDec = false;
  ap.decHead = null;
  for (const [el, par, next] of [...chatHome].reverse()) par.insertBefore(el, next && next.parentNode === par ? next : null);
  $('apConv').zbSig = null;
  if (!apShown()) {
    ap.needOpen = true; // the next opening: assistantOpen() again (its daily reset)
    clearTimeout(ap.chat?.timer);
    window.zbAssistant?.mountPanel?.(null);
  } else renderConv();
}

// ---------- 228 e2: the briefing – pings and sessions left alone, one row per session (230: briefing.js) ----------
// 241: its rows are brief-list.js – the same drawing as the top of the Inbox
/** The briefing's fixed parts – made once, so a row being typed in never leaves the page. */
function bfParts() {
  if (ap.bf) return ap.bf;
  const line = h('button', { type: 'button', class: 'bf-line', 'aria-expanded': 'false', onclick: () => ((ap.briefOpen = !ap.briefOpen), renderBrief()) });
  ap.list = briefList({ goTo, changed: () => renderBrief() });
  ap.bf = {
    line,
    date: h('div', { class: 'bf-date' }),
    head: h('h2', { class: 'bf-h' }),
    list: ap.list.el,
    others: h('p', { class: 'bf-others' }),
    start: ap.list.watch(h('button', { type: 'button', class: 'btn primary bf-start' })),
  };
  $('apBrief').replaceChildren(ap.bf.line, ap.bf.date, ap.bf.head, ap.bf.list, ap.bf.others, ap.bf.start);
  return ap.bf;
}
function renderBrief() {
  const el = $('apBrief');
  const b = bfParts();
  const items = ap.list.render(briefItems()); // the rows drawn (248: a new one may wait while the list is held); 153: offline – they stay, their actions off
  const n = items.length;
  // a conversation going on: one line over it – unless an answer is being typed in a row
  if (convBusy() && ap.list.typing(items)) ap.briefOpen = true;
  const mode = !n ? 'none' : !convBusy() ? 'full' : ap.briefOpen ? 'open' : 'line';
  el.classList.toggle('hidden', mode === 'none');
  el.dataset.mode = mode;
  el.parentElement.classList.toggle('brief-full', mode === 'full');
  if (mode === 'none') return;
  b.line.classList.toggle('hidden', mode === 'full');
  b.line.setAttribute('aria-expanded', String(mode === 'open'));
  b.line.replaceChildren(I(mode === 'open' ? 'chevron-down' : 'chevron-right', 14), h('span', {}, waitsTxt(n)));
  b.date.classList.toggle('hidden', mode !== 'full');
  b.date.textContent = dateLine();
  b.head.classList.toggle('hidden', mode !== 'full');
  b.head.textContent = n === 1 ? 'One thing waits for you.' : `${WORDS[n] || n} things wait for you. The newest is on top.`;
  const fold = mode === 'line';
  b.list.classList.toggle('hidden', fold);
  const dirs = new Set(items.map((it) => it.dir).filter(Boolean));
  const other = (ctx.state.snap?.projects || []).filter((p) => !p.pending && !dirs.has(p.dir)).length;
  b.others.textContent = other === 1 ? 'The other project needs nothing from you.' : `The other ${other} projects need nothing from you.`;
  b.others.classList.toggle('hidden', fold || !other);
  b.start.textContent = `Start with ${items[0].project || 'the newest'}`;
  b.start.title = 'Open the session at the top of the list – the newest one waiting for you';
  b.start.onclick = () => goTo(items[0]);
  b.start.classList.toggle('hidden', fold);
  if (ap.hl && !items.some((it) => it.ping?.id === ap.hl)) ap.hl = null; // closed meanwhile: nothing to light
  if (ap.hl || ap.hlOn) flashPing();
}
/**
 * 210 e3: the ping opened from a notification / the speech bubble – scrolled to once and lit for a few seconds (also
 * on a row drawn anew meanwhile – its summary from the model arriving).
 */
function flashPing() {
  const box = $('apBrief');
  if (ap.hl) {
    const el = box.querySelector(`[data-ping="${CSS.escape(ap.hl)}"]`);
    if (!el) return;
    if (box.dataset.mode === 'line') {
      ap.briefOpen = true;
      return renderBrief();
    }
    ap.hlOn = ap.hl;
    ap.hl = null;
    requestAnimationFrame(() => el.scrollIntoView({ block: 'nearest' }));
    clearTimeout(ap.hlTimer);
    ap.hlTimer = setTimeout(() => ((ap.hlOn = null), flashPing()), 4000);
  }
  for (const o of box.querySelectorAll('[data-key]')) o.classList.toggle('ap-hl', !!ap.hlOn && o.getAttribute('data-ping') === ap.hlOn);
}
function goTo(it) {
  closeSheet();
  goToItem(it);
}

// ---------- loading and acting (briefing.js) → this panel ----------
onBrief((ev) => {
  // an action done (here or in the ⌘D window) and its row gone: its own answer and its field go with it
  if (ev.type === 'act' && ev.r && (ev.r.ok || ev.r.gone) && !briefItems().some((it) => it.key === ev.key)) ap.list?.forget(ev.key);
  ap.openN = briefItems().length;
  paintBadge();
  if (ev.type === 'act' && !ev.r) return renderBrief(); // on its way: the row says "Sending…"
  if (ev.type === 'load' && !ev.first && ev.fresh?.length && !apShown() && !ctx.decisionsOpen?.()) (WIDE.matches ? showToast : showBubble)(ev.fresh[0], ev.fresh.length);
  if (apShown()) (renderHead(), renderConv());
  else if (ap.inDec) renderConv();
});
function paintBadge() {
  const b = $('apBadge');
  const n = ap.openN;
  const on = n > 0 && !apShown();
  b.classList.toggle('hidden', !on);
  b.textContent = on ? String(n > 9 ? '9+' : n) : '';
  const t = n ? `Assistant – ${waitsTxt(n)}` : 'Assistant';
  // 236: a wide window – the button opens the ⌘D window (decisions and the Assistant's chat)
  $('apBtn').title = WIDE.matches ? `${n ? `${waitsTxt(n)} – decisions` : 'Decisions'} and the Assistant (${IS_MAC ? '⌘D' : 'Alt+D'})` : `${t} (⌘J)`;
  // 210 e3: the phone's bubble – the same count
  const f = $('apFabN');
  f.classList.toggle('hidden', !n);
  f.textContent = n ? String(n > 9 ? '9+' : n) : '';
  $('apFab').title = t;
  $('apFab').setAttribute('aria-label', t);
}


// ---------- the quiet toast (a new ping, the panel closed) ----------
function showToast(p, n) {
  const el = $('apToast');
  const more = n > 1 ? h('span', { class: 'ap-t-more' }, `+${n - 1}`) : null;
  el.replaceChildren(
    h('button', { type: 'button', class: 'ap-t-main', title: 'Open the decisions waiting for you', onclick: () => (hideToast(), ctx.showDecisions?.({ ping: p.id })) }, h('span', { class: 'ap-av', 'aria-hidden': 'true' }, I('sparkle', 13)), h('span', { class: 'ap-t-txt' }, h('b', {}, who(p)), ` – ${p.summary?.text || p.what || 'wants something from you'}`), more),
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
 * A notification of an Inbox item with a ping (#open/{…target, ping}): the panel / sheet with its row highlighted while
 * it is open; answered, dismissed or unknown (no Assistant here) → its window, as before (openInboxTarget).
 */
export async function openPing(tg) {
  const { ping, ...target } = tg || {};
  if (supported() && typeof ping === 'string') {
    if (!bf.loaded || !bf.pings.some((p) => p.id === ping)) await loadBrief(); // a cold start from a push: none yet
    if (bf.pings.some((p) => p.id === ping && p.state === 'open') && !isHidden(ping)) {
      if (WIDE.matches) return ctx.showDecisions?.({ ping }); // 236: the ⌘D window with its item selected
      ap.hl = ping;
      if (apShown()) renderBrief();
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
// 252: the sheet's place – y px below its open one. Every way to close it (the finger, ×, the scrim, Back) slides it out
// from where it is; opened or caught again on the way it goes on from there.
const G = window.ccsGestures;
const sheetV = { anims: [], vel: 0 };
const sheetAt = () => {
  const t = getComputedStyle($('asstPanel')).transform;
  return t && t !== 'none' ? new DOMMatrix(t).m42 : 0;
};
function sheetFree() {
  for (const a of sheetV.anims.splice(0)) a.cancel();
  for (const el of [$('asstPanel'), $('apScrim')]) el.classList.remove('pane-keep');
  $('asstPanel').inert = false;
}
function sheetTo(from, to, vel, then) {
  const P = $('asstPanel');
  const H = P.offsetHeight || 1;
  const s = G.spring(from, to, vel, { over: 14 });
  P.style.transform = '';
  if (!s.ms || reduceMotion()) return then();
  const o = { duration: s.ms, easing: 'linear', fill: 'forwards' };
  const mine = (sheetV.anims = [
    P.animate({ transform: s.pos.map((y) => `translate3d(0, ${y.toFixed(2)}px, 0)`) }, o),
    $('apScrim').animate({ opacity: s.pos.map((y) => G.clamp(1 - y / H, 0, 1)) }, o),
  ]);
  mine[0].finished.then(() => sheetV.anims === mine && then(), () => {});
}
/** The sheet was just shown / hidden (applyAp). */
function sheetMoves(open) {
  const P = $('asstPanel');
  const leaving = P.classList.contains('pane-keep');
  const vel = sheetV.vel;
  sheetV.vel = 0;
  const keep = () => [P, $('apScrim')].forEach((el) => el.classList.add('pane-keep')); // drawn until it is out
  if (!open) keep();
  const at = open && !leaving ? P.offsetHeight : sheetAt();
  sheetFree();
  P.style.transform = '';
  if (reduceMotion() || WIDE.matches) return;
  if (!open) (keep(), (P.inert = true)); // it takes no touches any more
  sheetTo(at, open ? 0 : P.offsetHeight, vel, sheetFree);
}
/** The sheet follows a finger down its handle / header; far or fast enough → closed, else back up. */
(() => {
  const P = $('asstPanel');
  let y0 = 0;
  let dy = 0;
  let id = null;
  let tr = null;
  const start = (e) => {
    if (!apSheetOpen() || e.button > 0 || e.target.closest('button, input, textarea')) return;
    id = e.pointerId;
    dy = Math.max(0, sheetAt()); // still on its way: caught where it is
    y0 = e.clientY - dy;
    sheetFree();
    P.style.transform = dy ? `translateY(${dy}px)` : '';
    tr = G.tracker();
    tr.add(e.clientY, e.timeStamp);
    e.currentTarget.setPointerCapture?.(id);
  };
  const move = (e) => {
    if (e.pointerId !== id) return;
    tr.add(e.clientY, e.timeStamp);
    const raw = e.clientY - y0;
    dy = raw < 0 ? -G.rubber(-raw, 14) : raw;
    P.style.transform = dy ? `translateY(${dy}px)` : '';
    $('apScrim').style.opacity = String(G.clamp(1 - dy / P.offsetHeight, 0, 1));
  };
  const end = (e) => {
    if (e.pointerId !== id) return;
    id = null;
    $('apScrim').style.opacity = '';
    const v = tr.release(e.timeStamp);
    const H = P.offsetHeight;
    if (e.type === 'pointerup' && G.shouldComplete(dy, H, v, { ratio: Math.min(140 / H, 0.25) })) {
      sheetV.vel = v;
      toggleAp(false);
    } else sheetTo(dy, 0, v, sheetFree);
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
    // 153: offline came or went – the briefing's actions and the field follow
    if (ap.offWas !== offline()) {
      ap.offWas = offline();
      if (apShown()) (renderConv(), renderHead());
      else if (ap.inDec) renderConv();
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
  ap.open = false; // 236: no column in a wide window any more (zb.ap of before is ignored)
  setW(lsGet('zb.apW') || AP_W);
  applyAp();
  if (!supported()) return;
  loadBrief();
  // the server's push ('assistant': a ping, a stale item, a draft, the conversation) – the desktop app sends no kinds
  window.ccs.onChanged?.((kinds) => {
    if (Array.isArray(kinds) && kinds.length && !kinds.includes('assistant')) return;
    clearTimeout(ap.deb);
    ap.deb = setTimeout(() => {
      loadBrief();
      if (!apChatShown()) return;
      const cur = window.zbAssistant.chatId?.();
      if (cur && ap.chat && cur !== ap.chat.id) useChat(window.zbAssistant.dir(), cur); // a new conversation elsewhere
      pollConv();
    }, 250);
  });
  // every 30 s: what the server knows (it looks at the sessions itself every 10 minutes; a full look only on opening)
  setInterval(() => !document.hidden && loadBrief(), 30000);
  document.addEventListener('visibilitychange', () => !document.hidden && (loadBrief(), pollConv()));
}
$('apBtn').addEventListener('click', () => toggleAp());
$('apForm').addEventListener('submit', sendConv);
$('apInput').addEventListener('input', grow);
$('apInput').addEventListener('focus', () => ap.inDec && ensureConv()); // 236: the ⌘D window – the conversation opens here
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
