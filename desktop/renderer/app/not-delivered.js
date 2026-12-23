// Messages to agents that did not get there: "Not delivered" of the Inbox and All messages (the server's log –
// src/sessions/message-log.js, src/appdata/messages.js). A row leads back to its conversation, also of an ended session.
// Nothing here sends by itself, and Send again keeps the message's id, so it is typed once. The text is shown as text.
import { ctx } from './ctx.js';
import { I, OFFLINE_TEXT, act, errShort, h, keep, mark, offline, patchKids, toast } from './helpers.js';

const STATE = { failed: ['Not delivered', 'err'], unconfirmed: ['Not confirmed', 'muted'], pending: ['On its way', 'muted'], arrived: ['Delivered', 'ok'] };
const open = new Set(); // ids of the rows shown whole
const full = new Map(); // id -> the whole text of one the Inbox got cut
const busy = new Set();
const whoOf = (m) => ctx.AGENT_NAME[m.agent] || 'the agent';
const textOf = (m) => full.get(m.id) ?? m.text;
/** Why, in plain words – one sentence with a capital. */
function reasonOf(m) {
  const t = String((window.zbErr ? window.zbErr.explain(m.reason).text : m.reason) || '').trim();
  return t ? t.charAt(0).toUpperCase() + t.slice(1) : '';
}
/** An image is in the conversation only as "[Image 1]" and the log keeps no files: these are attached again by hand. */
const filesOf = (m) => (m.files?.length ? m.files : m.kind === 'session' && /\[Image #?\d+\]/i.test(m.text) ? ['the image'] : []);
async function wholeText(m) {
  if (!m.more || full.has(m.id)) return textOf(m);
  const r = await window.ccs.messageLog({ ids: [m.id] });
  const t = r?.messages?.[0]?.text;
  if (typeof t !== 'string') throw new Error('this message is no longer in the log');
  full.set(m.id, t);
  return t;
}

// ---------- the conversation ----------
const GONE = 'That conversation is no longer in domek.sh – copy the text to use it elsewhere';
const liveTermOf = (m) => (ctx.state.act?.active || []).find((a) => a.type === 'term' && a.dir === m.dir && a.runId === m.runId) || null;
/** Opens it: live → its window, a chat → its chat, an ended session → its entry (Continue there). → its tab / true, or null when it is gone. */
async function openConversation(m) {
  if (offline()) return toast(OFFLINE_TEXT, 'warn'), null;
  const gone = () => (toast(GONE, 'warn'), null);
  if (m.gone) return gone();
  ctx.closeModal();
  ctx.setDrawer(false);
  if (m.kind === 'assistant') {
    await ctx.openAssistant({ chatId: m.runId });
    return ctx.tabs.list.find((t) => (t.type === 'chat' || t.type === 'term') && t.dir === m.dir && (t.type === 'term' ? t.runId : t.id) === m.runId) || null;
  }
  if (!m.runId) return ctx.openExternal(m.dir, { agent: m.agent, sessionId: m.sessionId, name: m.title });
  if (m.kind === 'chat') return ctx.openChat(m.dir, m.runId);
  const live = liveTermOf(m);
  if (live) return ctx.openActive(live);
  const r = await window.ccs.run(m.dir, m.runId).catch(() => null);
  if (!r) return gone();
  if (r.live) return ctx.openTab({ type: 'term', pty: r.live, dir: m.dir, runId: m.runId, agent: r.agent, title: m.title });
  if (m.state === 'failed') ctx.seedOut(m, await wholeText(m).catch(() => textOf(m))); // it waits there for Continue and Retry (keptNote)
  return ctx.openTab({ type: 'run', dir: m.dir, runId: m.runId, title: m.title, agent: r.agent });
}

// ---------- Send again ----------
/** Its chat with the text in the field: Send there keeps the message's id. */
async function backToField(m, text, why) {
  const t = await openConversation(m);
  if (!t) return;
  if (t.chat) {
    ctx.chatTextBack(t.chat, text);
    t.chat.retry = { text: text.trim(), mid: m.id };
    ctx.setChatRetry(m.dir, m.runId, t.chat.retry);
  }
  toast(why, 'info');
}
/** The same text left in the chat's field (it came back there when it was not sent): gone once it is sent from here. */
function clearField(m, text) {
  const key = ctx.tabKey({ type: 'chat', dir: m.dir, id: m.runId });
  const same = (v) => String(v || '').trim() === text.trim();
  if (same(ctx.draftStore.get(key))) ctx.draftStore.del(key);
  const C = ctx.tabOf(key)?.chat;
  if (C && same(C.draft)) C.draft = '';
  const el = document.getElementById('chatInput');
  if (C && ctx.chatV === C && same(el.value)) {
    el.value = '';
    ctx.autoGrow();
  }
  if (C?.retry?.mid === m.id) C.retry = null;
  ctx.setChatRetry(m.dir, m.runId, null);
}
async function sendAgain(m) {
  const text = await wholeText(m);
  const files = filesOf(m);
  const attach = `Attach ${files.join(', ')} again, then send`;
  if (m.kind !== 'session') {
    if (!m.runId) return void (await openConversation(m), ctx.copyText(text, 'text copied – paste it into the conversation'));
    if (files.length) return backToField(m, /^\[[^\]]*\]$/.test(text) ? '' : text, attach);
    const chat = await window.ccs.chatEvents(m.dir, m.runId, 1e9); // asked now; run() does not know a chat whose first message failed
    if (!chat?.ok) return toast(GONE, 'warn');
    if (chat.live || chat.ended) {
      // 223: the Assistant's live session – an ended one starts again first; it keeps what comes while it works
      if (!chat.live && !(await openConversation(m))) return;
      const r = await window.ccs.chatSend(m.dir, m.runId, { text, attachments: [], mid: m.id, via: 'inbox' });
      if (!r?.ok) throw new Error(r?.error || 'not sent');
      ctx.outSentAgain(m.id);
      return toast(`✓ sent to ${whoOf(m)}`, 'ok');
    }
    if (!chat.open) return backToField(m, text, 'This conversation has ended – Send continues it with your text');
    if (chat.busy) return backToField(m, text, `${whoOf(m)} is busy there – send it when the turn is over`);
    const r = await window.ccs.chatSend(m.dir, m.runId, { text, attachments: [], mid: m.id, via: 'inbox' });
    if (!r?.ok) throw new Error(r?.error || 'not sent');
    clearField(m, text);
    return toast(`✓ sent to ${whoOf(m)}`, 'ok');
  }
  const live = liveTermOf(m)?.pty || (await window.ccs.run(m.dir, m.runId))?.live;
  if (live && files.length) return void ((await openConversation(m)) && toast(attach, 'info'));
  if (live) {
    const r = await window.ccs.ptyReply(live, text, { mid: m.id, via: 'inbox', again: true });
    if (r?.ok) {
      ctx.outSentAgain(m.id);
      return toast(`↩ sent to ${whoOf(m)}`, 'ok');
    }
    if (!r?.gone) throw new Error(r?.error || 'not sent');
  }
  // the session has ended: the message waits in it as "Not sent" – the user continues the session and presses Retry
  ctx.seedOut(m, text);
  // (keptNote says so in its entry)
  if ((await openConversation(m)) && files.length) toast(attach, 'info');
}
/** In the entry of an ended session: the message that waits for Continue. */
export function keptNote(dir, r) {
  if (!dir || !r) return null;
  const kept = ctx.outsOf(dir, r.id);
  if (!kept.length) return null;
  return h('div', { class: 'banner warn kept-note', role: 'note' }, h('b', {}, kept.length === 1 ? 'A message did not arrive' : `${kept.length} messages did not arrive`), kept.map((o) => h('div', { class: 'nd-text' }, o.text)), h('div', { class: 'small dim' }, r.canContinue ? 'Continue this session, then press Retry under the message. Nothing is sent by itself.' : 'This session cannot be continued – copy the text to use it elsewhere.'));
}

// ---------- a row ----------
async function rowAct(m, which, fn) {
  if (busy.has(m.id)) return;
  if (offline()) return toast(OFFLINE_TEXT, 'warn');
  busy.add(m.id);
  repaint();
  try {
    await act(`msg:${m.id}:${which}`, fn, { hold: 0 });
  } catch (e) {
    toast(`✗ ${e.message || 'failed'}`, 'err');
  }
  busy.delete(m.id);
  if (ctx.tabs.active === 'inbox') await ctx.inboxPoll(false);
  repaint();
  ctx.refresh();
}
async function dismiss(m) {
  const r = await window.ccs.messageLogRemove(m.id);
  if (r && !r.ok && !/no such message/.test(r.error || '')) throw new Error(r.error);
  ctx.dropOuts([m.id]);
  full.delete(m.id);
}
function row(m) {
  const [label, cls] = STATE[m.state] || STATE.pending;
  const text = textOf(m);
  const long = m.more || text.length > 280 || text.split('\n').length > 4;
  const whole = open.has(m.id);
  const b = busy.has(m.id);
  const project = m.kind === 'assistant' ? 'Assistant' : String(m.dir || '').split('/').filter(Boolean).pop() || 'unknown project';
  const btn = (which, text2, cls2, title, onclick, icon = null) => h('button', { type: 'button', class: `btn ${cls2} nd-${which}`, disabled: b, title, 'data-act': `msg:${m.id}:${which}`, onclick }, icon ? I(icon, 14) : null, text2);
  const toggle = async () => {
    if (whole) open.delete(m.id);
    else {
      try {
        await wholeText(m);
      } catch (e) {
        return toast(`✗ ${e.message}`, 'err');
      }
      open.add(m.id);
    }
    repaint();
  };
  const el = h(
    'div',
    { class: `inbox-item type-message st-${m.state}`, 'data-msg': m.id },
    h(
      'div',
      { class: 'inbox-head' },
      h('span', { class: `pill ${cls}` }, label),
      h('span', { class: 'inbox-src' }, h('b', {}, project), m.kind === 'assistant' ? null : [' · ', ctx.agentIcon(m.agent || 'claude'), h('span', { class: 'nd-conv' }, ` ${ctx.plainTitle(m.title) || 'Conversation'}`)]),
      h('span', { class: 'spacer' }),
      h('span', { class: 'dim small nd-when', 'data-since': m.at, title: new Date(m.at).toLocaleString() }),
    ),
    h('blockquote', { class: 'inbox-said nd-said' }, h('div', { class: `nd-text${whole ? ' whole' : ''}` }, text)),
    long ? h('button', { type: 'button', class: 'linkish small nd-more', 'aria-expanded': whole ? 'true' : 'false', onclick: toggle }, whole ? 'Show less' : 'Show all') : null,
    m.state !== 'arrived' && m.reason ? h('div', { class: 'small nd-why' }, reasonOf(m)) : null,
    m.gone ? h('div', { class: 'small nd-gone' }, mark('warning', m.runId || m.sessionId ? 'This conversation is no longer in domek.sh. Copy the text to use it elsewhere.' : 'It is not known which conversation this was for. Copy the text to use it.')) : null,
    h(
      'div',
      { class: 'approval-btns' },
      m.state === 'failed' && !m.gone ? btn('again', 'Send again', 'primary', 'To the same conversation; an ended one opens so you can continue it', () => rowAct(m, 'again', () => sendAgain(m)), 'refresh') : null,
      m.gone ? null : btn('open', 'Open conversation', 'ghost', 'Open the conversation it was written to', () => rowAct(m, 'open', () => openConversation(m))),
      btn('copy', 'Copy', 'ghost', 'Copy the text', () => rowAct(m, 'copy', async () => ctx.copyText(await wholeText(m), 'message copied')), 'copy'),
      m.state === 'pending' ? null : btn('dismiss', 'Dismiss', 'ghost', 'Remove it from the log, with its text', () => rowAct(m, 'dismiss', () => dismiss(m))),
    ),
  );
  return keep(el, `msg:${m.id}`, m, whole, b);
}
/** Rows kept as they are while nothing of them changed (patchKids); only the times move. */
function paint(root, nodes) {
  patchKids(root, nodes);
  for (const el of root.querySelectorAll('[data-since]')) {
    const t = `${ctx.since(el.dataset.since)} ago`;
    if (el.textContent !== t) el.textContent = t;
  }
}
let slot = null; // the Inbox's part and what is in it
/** The Inbox's section – only while something was not delivered. */
export function renderNotDelivered(root, items) {
  slot = { root, items };
  paint(root, items.length ? [h('section', { class: 'inbox-group group-not_delivered', 'data-patch': 'nd' }, keep(h('div', { class: 'inbox-gtitle' }, 'Not delivered', h('span', { class: 'dim' }, ` ${items.length}`)), 'nd-title'), items.map((i) => row(i.message)))] : []);
}

// ---------- All messages ----------
const FILTERS = [
  ['failed', 'Not delivered'],
  ['unconfirmed', 'Not confirmed'],
  ['all', 'All'],
];
const LIMIT = 200;
const log = { el: null, filter: 'all', list: null, error: null, seq: 0 };
const logOpen = () => !!log.el?.isConnected;
async function loadLog() {
  const seq = ++log.seq;
  let r;
  try {
    r = await window.ccs.messageLog({ limit: LIMIT, ...(log.filter === 'all' ? {} : { states: [log.filter] }) });
  } catch (e) {
    r = { ok: false, error: e.message };
  }
  if (seq !== log.seq) return; // another filter was picked meanwhile
  log.error = r?.ok ? null : r?.error || 'could not read the messages';
  if (r?.ok) log.list = r.messages;
  paintLog();
}
const NONE = { failed: 'Every message got there.', unconfirmed: 'Nothing here. Slash commands show up here: the conversation does not say whether they arrived.', all: 'No messages in the last 30 days.' };
function paintLog() {
  if (!logOpen()) return;
  for (const b of log.el.querySelectorAll('.seg button')) {
    b.classList.toggle('on', b.dataset.filter === log.filter);
    b.setAttribute('aria-pressed', String(b.dataset.filter === log.filter));
  }
  const l = log.list;
  const note = (t, cls = 'dim') => keep(h('div', { class: `small ml-note ${cls}` }, t), 'ml-note');
  paint(log.el.querySelector('.ml-list'), [log.error ? note(errShort(`✗ ${log.error}`), 'err') : !l ? note('Loading…') : !l.length ? note(NONE[log.filter]) : null, (l || []).map(row), l?.length >= LIMIT ? keep(h('div', { class: 'dim small' }, `The newest ${LIMIT}. More in a terminal: domek logs --messages --all -n 1000`), 'ml-end') : null]);
}
/** Every message sent to an agent and what became of it (also when nothing was lost). */
export function openMessageLog() {
  if (offline()) return toast(OFFLINE_TEXT, 'warn');
  log.filter = ctx.state.act?.undelivered?.length ? 'failed' : 'all';
  log.list = log.error = null;
  log.el = h(
    'div',
    { class: 'ml' },
    h('div', { class: 'ml-top' }, h('div', { class: 'seg', role: 'group', 'aria-label': 'Show' }, FILTERS.map(([k, label]) => h('button', { type: 'button', 'data-filter': k, onclick: () => ((log.filter = k), (log.list = null), paintLog(), loadLog()) }, label)))),
    h('div', { class: 'dim small ml-hint' }, 'Messages you sent to agents in the last 30 days. They are kept only on this computer and are never part of a bug report.'),
    h('div', { class: 'ml-list' }),
  );
  ctx.openModal(ctx.dialogBox('All messages', log.el, null, 'msglog-dlg'));
  paintLog();
  loadLog();
}
function repaint() {
  if (slot?.root.isConnected && ctx.tabs.active === 'inbox') renderNotDelivered(slot.root, ctx.inboxV.items.filter((i) => i.type === 'not_delivered'));
  paintLog();
}

// ---------- the bubbles of this device follow what happened in the Inbox or on another one ----------
let asked = { sig: '', at: 0 };
/**
 * After every `active` (pushed changes refresh the page): it lists the ids not delivered now. A bubble / a kept message
 * that is not among them was sent, or dismissed somewhere – asked once, and then it goes from here too.
 */
export async function syncNotDelivered() {
  if (logOpen()) loadLog();
  const a = ctx.state.act;
  if (!Array.isArray(a?.undelivered) || a.cached || offline()) return;
  const now = new Set(a.undelivered);
  const ids = ctx.keptOuts().filter((id) => !now.has(id));
  const sig = ids.join();
  if (!ids.length || (sig === asked.sig && Date.now() - asked.at < 15_000)) return;
  asked = { sig, at: Date.now() };
  const states = await ctx.msgStates(ids);
  const done = ids.filter((id) => ['arrived', 'removed'].includes(states?.[id]?.state));
  if (done.length) ctx.dropOuts(done);
}
