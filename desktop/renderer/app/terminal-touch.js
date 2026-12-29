// Terminal on touch screens, Terminal | Messages mode switching, outgoing delivery/queue, clarify cards, and touch scroll.
import { ctx } from './ctx.js';
import { $, I, fill, h, mark, offline, toast } from './helpers.js';
import { syncRoving } from './a11y-keys.js';
import { startBar, startDirect, startEdited, startFocus, startModeChanged, startSend, startShut } from './start-input.js';

// ---------- the terminal on touch screens + Terminal | Messages (014 e2) ----------
const kit = window.ccsTermKit;
/** Phone-sized window or a finger as the pointer (tablet): floating input bar, touch scrolling, no system keyboard. */
export const touchUI = () => ctx.coarse() || ctx.isPhone();
const TERM_MODE_KEY = 'ccs.termMode';
export function focusTerm() {
  if (touchUI()) return;
  // in Messages the xterm underneath must not take the keys – the text field does
  if (ctx.term.mode === 'messages') $('termInput').focus();
  else if (!startFocus(ctx.term)) ctx.term.t?.focus(); // 263: the field of a program that still starts
}
/** The mode to open in: the one picked last (when this session has it), else phone → Messages, desktop → Terminal. */
export function pickTermMode() {
  let saved = null;
  try {
    saved = localStorage.getItem(TERM_MODE_KEY);
  } catch {}
  // 223: the Assistant opens in Messages (its strip and drafts are there); a pick there is kept with its window only
  if (ctx.isAsstTerm()) saved = ctx.tabOf(`term:${ctx.term.id}`)?.mode || 'messages';
  const want = saved === 'messages' || saved === 'terminal' ? saved : ctx.isPhone() ? 'messages' : 'terminal';
  return want === 'messages' && ctx.term.msgs ? 'messages' : 'terminal';
}
export function setTermMode(mode, byUser = false) {
  if (mode === 'messages' && !ctx.term.msgs) {
    if (byUser) toast('no messages view for this session – it has no Claude session id', 'info');
    mode = 'terminal';
  }
  // a session opened with a message that was not sent: its bubble (Retry) is only in Messages
  if (mode === 'terminal' && !byUser && ctx.term.id && ctx.term.msgs && ctx.term.msgs !== 'text' && !ctx.tabOf(`term:${ctx.term.id}`)?.mode && ctx.term.runId && outsOf(ctx.term.dir, ctx.term.runId).length) mode = 'messages';
  if (byUser) {
    try {
      if (!ctx.isAsstTerm()) localStorage.setItem(TERM_MODE_KEY, mode); // only an explicit pick is remembered
    } catch {}
    const tab = ctx.term.id ? ctx.tabOf(`term:${ctx.term.id}`) : null;
    if (tab) {
      tab.mode = mode;
      ctx.saveTabs();
    }
  }
  ctx.term.mode = mode;
  if (mode !== 'messages' && ctx.subV.src?.kind === 'pty') ctx.closeSub();
  $('term').classList.toggle('msgs', mode === 'messages');
  ctx.syncAssistantTerm(); // 223
  for (const b of $('termModes').querySelectorAll('button')) {
    b.classList.toggle('on', b.dataset.mode === mode);
    b.setAttribute('aria-selected', String(b.dataset.mode === mode));
    const key = touchUI() ? '' : ` (${modeKeyLabel()})`; // the switch's shortcut in the tooltip
    if (b.dataset.mode === 'messages') {
      b.disabled = !ctx.term.msgs;
      b.title = ctx.term.msgs === 'text' ? `The terminal’s text without frames and colours${key}` : ctx.term.msgs ? `Only the messages of this session – tool calls folded${key}` : 'Not available for this session';
    } else b.title = `The terminal itself${key}`;
  }
  syncRoving($('termModes')); // 235: only the selected mode is in the Tab order, ←/→ switch
  $('termMsgs').classList.toggle('hidden', mode !== 'messages');
  startModeChanged(); // 263: what is typed during a start goes along
  ctx.paintTermState(); // 211: the ctx % shows in Messages only
  $('termStopBtn').classList.add('hidden'); // 063 G: Stop belongs to Messages – renderTermMsgs shows it for this session
  termInputHint(); // "Message Claude…" / "Type for the terminal…" / 061: "Answer: <question>"
  updateTermBar();
  clearTimeout(ctx.term.mTimer);
  ownMsgs();
  if (mode === 'messages') {
    ctx.term.mSig = '';
    ctx.term.mJust = true; // open at the latest message
    if (ctx.term.mEntries?.length && ctx.term.msgs !== 'text') renderTermMsgs(); // what is known already, at once
    termMsgsPoll();
    if (byUser) focusTerm();
  } else if (byUser) {
    ctx.term.t?.scrollToBottom();
    focusTerm();
  }
}
/** 253: the log is shared by every session – another one's messages never wait in it for this one's answer. */
function ownMsgs() {
  const log = $('termMsgs');
  if (log.zbOf === ctx.term.el) return;
  log.zbOf = ctx.term.el;
  $('term').classList.remove('working', 'asking');
  log.classList.remove('as-text');
  fill(log, ctx.chatSkeleton());
}
/** The floating bar: always on touch screens, on the desktop only in Messages (there is no other place to type). */
export function updateTermBar() {
  const show = touchUI() || ctx.term.mode === 'messages';
  $('termBar').classList.toggle('hidden', !show);
  if (show) growTermInput(); // the field of the terminal shown now (036: each terminal keeps its own text)
  const off = !ctx.term.id || ctx.term.ended;
  $('termSendBtn').disabled = off && !ctx.term.start; // 263: Send during a start waits for it
  $('termAttach').disabled = off;
  for (const b of $('termBar').querySelectorAll('[data-key]')) b.disabled = off || startShut(ctx.term);
  startBar();
  // the head's mic where the bar (with its own mic) is not shown – desktop Terminal mode
  $('termMic').classList.toggle('hidden', show || !ctx.termDict);
  $('termMic').disabled = off;
}
export function termSendNow() {
  const el = $('termInput');
  if (startSend()) return; // 263: the program still starts – "Sends when ready"
  if (!ctx.term.id || ctx.term.ended) return;
  const text = el.value;
  const id = ctx.term.id;
  if ((ctx.term.att || []).some((a) => !a.path && !a.error)) return toast('a file is still uploading – a moment', 'info');
  // while claude's permission question is open, Enter would answer it in the terminal (the highlighted "Yes")
  if (ctx.term.mode === 'messages' && !ctx.term.ended && ctx.term.mAsks?.length) return toast('Claude waits for your approval – Approve or Deny above first', 'info');
  // Hermes's question panel takes digits and Enter – typed text would pick an option; 061: so the text is the
  // "Other" answer to the open question instead (not a blocking toast)
  if (ctx.term.mode === 'messages' && !ctx.term.ended && termQuestionOpen()) return termAnswerFromField(el);
  let queuedNow = false;
  if (text.trim()) {
    ctx.promptHist.push(text.trim());
    if (ctx.term.id) ctx.draftStore.del(`term:${ctx.term.id}`);
    // an uploaded image's path goes to Claude Code as a paste of its own (it attaches a pasted image path only
    // when the paste is the path alone – like a file dropped on a terminal window); other files & shell / Hermes get
    // the real quoted absolute path inline in the prompt (134)
    // the field shows "[Image N]" / "[File: name]" – the real paths go out
    const sent = (ctx.term.att || []).filter((a) => a.token && a.label && text.includes(a.label));
    const imgTokens = sent.filter((a) => a.isImage).map((a) => a.token);
    ctx.term.imgByN ||= {}; // what this device sent: "[Image #N]" in the transcript → the file (userTextNodes)
    for (const a of sent) {
      if (!a.isImage) continue;
      const m = /\d+/.exec(a.label);
      if (!m) continue;
      const n = Number(m[0]);
      ctx.term.imgByN[n] = a.abs;
      ctx.term.imgSent = Math.max(ctx.term.imgSent || 0, n);
    }
    const writes = kit.termWrites(kit.expandImageLabels(text, sent), imgTokens, ctx.term.agent === 'claude', !!ctx.term.t?.modes?.bracketedPasteMode);
    // Enter as its own write a moment later: TUIs (Ink, prompt_toolkit) take text + \r in one chunk as a paste;
    // after a pasted image path a longer pause – Claude Code reads the file before it puts "[Image #1]" in the prompt
    const gaps = [0];
    for (const w of writes) gaps.push(w.startsWith('\x1b[200~') && imgTokens.some((t) => w === `\x1b[200~${t}\x1b[201~`) ? 500 : 80);
    gaps[gaps.length - 1] += 40;
    // 146: every piece confirmed by the server, the message shown until the conversation has it (msg-out.js);
    // the Enter goes out even when another tab is on top meanwhile (it was dropped with the tab switch)
    const out = window.zbMsgOut.create(text.trim(), [...writes, '\r'], gaps, ctx.term.mEntries, imgTokens);
    // the text of a message that did not go out came back to the field: sent as it was = the same message, edited = that
    // one is settled (214 e2 – else it stays "Not delivered" in the Inbox)
    const back = ctx.term.mBack;
    ctx.term.mBack = null;
    if (back?.text === out.text) out.id = back.id;
    else if (back) ctx.forgetMsg(back.id);
    // 153: no connection (or the socket is just being made again) – in Messages it waits as "queued" and goes out
    // when the server is back (termFlushQueued); Terminal mode sends (and fails, the text back in the field) as before
    queuedNow = ctx.term.mode === 'messages' && termChat() && !!ctx.state.web && (offline() || window.ccs.connected?.() === false);
    if (queuedNow) termQueueOut(ctx.term, window.zbMsgOut.queue(out));
    else termDeliver(ctx.term, out, text);
  } else window.ccs.ptyWrite(id, '\r'); // an empty Send = Enter
  el.value = '';
  ctx.term.att = [];
  ctx.renderTermAtt();
  growTermInput();
  if (ctx.term.mode === 'messages') {
    ctx.term.mJust = true;
    if (text.trim() && termChat() && !queuedNow) {
      ctx.term.mSentAt = ctx.term.mLastSent = Date.now();
      ctx.term.mSentLen = ctx.term.mEntries.length;
      renderTermMsgs();
    }
    clearTimeout(ctx.term.mTimer);
    ctx.term.mTimer = setTimeout(termMsgsPoll, 700);
  } else ctx.term.t?.scrollToBottom();
}
/**
 * 146: one message to a live session – its writes confirmed one by one (ptyWriteAck: the server, or the desktop app's
 * own terminal host) and logged there. In Messages it is a bubble ("Sending…", "Delivered – waiting…") until the conversation
 * shows it; not confirmed → "Not sent – Retry" and it stays. Elsewhere (Terminal mode) the text comes back to the field.
 */
async function termDeliver(inst, out, raw = out.text) {
  const id = inst.id;
  const shown = inst.mode === 'messages' && inst === ctx.term && termChat();
  if (shown && !inst.mOut.includes(out)) inst.mOut.push(out);
  saveOuts(inst); // 146 e2: a reload while it is on its way keeps it (back as "Not sent", Retry with the same ids)
  const ack = window.ccs.ptyWriteAck;
  const via = inst.mode === 'messages' ? 'messages' : 'terminal';
  await window.zbMsgOut.deliver(out, {
    // key: the write's id – a Retry after a lost confirmation is not typed twice (serve skips a key it has)
    write: (d, key, msg) => (ack ? ack(id, d, key, inst.agent === 'shell' ? null : { ...msg, via }) : (window.ccs.ptyWrite(id, d), { ok: true, unconfirmed: true })),
    wait: (ms) => new Promise((ok) => setTimeout(ok, ms)),
    alive: () => !inst.ended && inst.id === id,
  });
  // 153: it failed because the connection went (Messages of domek serve) – it waits as "queued", not "Not sent"
  if (ctx.state.web && inst.mode === 'messages' && window.zbMsgOut.lostLink(out) && !inst.ended) {
    inst.mSentAt = 0;
    termQueueOut(inst, window.zbMsgOut.queue(out));
    return;
  }
  if (out.state === 'failed') {
    inst.mSentAt = 0; // no "working" dots for a message that did not go out
    if (!inst.mOut.includes(out)) {
      const el = $('termInput');
      if (inst === ctx.term && !el.value) {
        if (inst.agent !== 'shell') inst.mBack = { id: out.id, text: out.text };
        el.value = raw;
        growTermInput();
      } else inst.mOut.push(out); // kept: Messages shows it with Retry
      toast(`✗ not sent – ${out.error}`, 'err');
    } else toast('✗ message not sent – Retry under it', 'err');
    if (inst.agent !== 'shell') ctx.reportMsg({ ...outRef(inst), id: out.id, text: out.text, at: out.at, via, reason: out.error });
  }
  saveOuts(inst);
  if (inst === ctx.term && ctx.term.mode === 'messages') renderTermMsgs();
}
/** Where the messages of a terminal are kept: by its history entry – Continue opens it in a new terminal id. */
const outScope = (inst) => (inst.runId && inst.dir ? `run:${inst.dir}\n${inst.runId}` : `term:${inst.id}`);
const outRef = (inst) => ({ kind: window.zbAssistant?.isDir(inst.dir) ? 'assistant' : 'session', dir: inst.dir, runId: inst.runId || null, agent: inst.agent, title: inst.head?.title || null });
/** 146 e2: the session's messages the conversation does not show yet → localStorage; restored by loadOuts. */
function saveOuts(inst) {
  if (inst?.id) ctx.outStore.set(outScope(inst), window.zbMsgOut.toSaved(inst.mOut, inst.agent === 'shell' ? null : outRef(inst)));
}
/**
 * The session ended with messages the conversation did not show: the log says what became of them (the server reads the
 * conversation once more, a moment later). → true when one did not get there: its window stays, "Not sent" with the text.
 */
export async function termOutsEnded(inst) {
  const ids = inst.mOut.map((o) => o.id);
  for (const ms of [300, 900, 1500, 2500]) {
    await new Promise((ok) => setTimeout(ok, ms));
    const states = await ctx.msgStates(ids);
    if (!states) break; // an older server: not known
    inst.mOut = window.zbMsgOut.settle(inst.mOut, null, { states });
    if (!inst.mOut.some((o) => ['sent', 'sending'].includes(o.state) && !o.unsure)) break;
  }
  inst.mOut = inst.mOut.filter((o) => o.state === 'failed' || o.state === 'queued' || (o.state === 'sent' && !o.unsure && !window.zbMsgOut.isCommand(o.text)));
  for (const o of inst.mOut) if (o.state === 'sent') o.unsure = true;
  saveOuts(inst);
  if (inst === ctx.term && ctx.term.mode === 'messages') renderTermMsgs();
  return inst.mOut.length > 0;
}
// ---------- 214 e2: the same messages in the Inbox (app/not-delivered.js) ----------
const allInsts = () => [...new Set([ctx.term, ...ctx.terms.values()])].filter((i) => i?.mOut);
const afterOuts = (inst) => {
  saveOuts(inst);
  if (inst === ctx.term && inst.mode === 'messages') renderTermMsgs();
};
/** The ids of the messages this device still shows as not sent / not confirmed, or keeps for a session (no queued ones). */
export function keptOuts() {
  const ids = new Set(allInsts().flatMap((i) => i.mOut.filter((o) => o.state === 'failed' || o.state === 'sent').map((o) => o.id)));
  for (const scope of ctx.outStore.scopes()) for (const o of ctx.outStore.get(scope)) if (o?.id && !o.queued) ids.add(o.id);
  return [...ids];
}
/** These arrived / were dismissed, here or on another device: their bubbles go, also the ones kept for a closed session. */
export function dropOuts(ids) {
  const gone = new Set(ids);
  for (const inst of allInsts()) {
    const left = inst.mOut.filter((o) => !gone.has(o.id) || o.state === 'sending' || o.state === 'queued');
    if (left.length === inst.mOut.length) continue;
    inst.mOut = left;
    afterOuts(inst);
  }
  for (const scope of ctx.outStore.scopes()) {
    const was = ctx.outStore.get(scope);
    const left = was.filter((o) => !gone.has(o?.id) || o.queued);
    if (left.length !== was.length) ctx.outStore.set(scope, left);
  }
}
/** Sent again from the Inbox: its bubble waits for the conversation like any delivered one. */
export function outSentAgain(id) {
  for (const inst of allInsts()) {
    const o = inst.mOut.find((x) => x.id === id && x.state === 'failed');
    if (!o) continue;
    Object.assign(o, { state: 'sent', error: '', sentAt: Date.now(), next: o.writes.length });
    afterOuts(inst);
  }
}
/** A message of an ended session waits in its conversation: Continue opens it with "Not sent – Retry" (kept once). */
export function seedOut(m, text) {
  const scope = outScope(m);
  const was = ctx.outStore.get(scope);
  if (was.some((o) => o?.id === m.id)) return;
  const kit = window.ccsTermKit;
  ctx.outStore.set(scope, [...was, window.zbMsgOut.savedOf({ ...m, text }, kit.termWrites(text, [], false, /\n/.test(text)), { kind: 'session', dir: m.dir, runId: m.runId, agent: m.agent, title: m.title })]);
}
/** The messages kept for an ended session (its entry in the history says so). */
export const outsOf = (dir, runId) => ctx.outStore.get(outScope({ dir, runId })).filter((o) => o?.id && !o.sentAt);
/** 153: a message waiting for the connection – a bubble "Queued" (Remove under it), kept over a reload. */
function termQueueOut(inst, out) {
  if (!inst.mOut.includes(out)) inst.mOut.push(out);
  saveOuts(inst);
  if (inst === ctx.term && ctx.term.mode === 'messages') renderTermMsgs();
}
/**
 * 153: back online – the queued messages of every terminal of this page go out, oldest first, one at a time (the
 * first that fails stops the rest; their ids make a second flush one message on the server). Only after a fresh read
 * of the session: an open permission prompt / question waits (Enter would answer it), an ended session fails them.
 */
export async function termFlushQueued() {
  if (!ctx.state.web || !window.ccs.connected?.()) return;
  for (const inst of new Set([ctx.term, ...ctx.terms.values()])) {
    if (!inst?.id || inst.mFlushing) continue;
    loadOuts(inst);
    const q = window.zbMsgOut.queuedOf(inst.mOut);
    if (!q.length) continue;
    if (inst.ended) {
      for (const o of q) Object.assign(o, { state: 'failed', error: 'the session has ended' });
      saveOuts(inst);
      if (inst === ctx.term) renderTermMsgs();
      continue;
    }
    inst.mFlushing = true;
    try {
      const id = inst.id;
      let r = null;
      try {
        r = await window.ccs.ptyMessages(id, 0);
      } catch {}
      if (!r?.ok || r.cached || inst.id !== id || inst.ended) continue; // not read yet – the next poll / reconnect tries again
      if ((Array.isArray(r.approvals) && r.approvals.length) || r.question?.id) continue; // waits until it is answered
      const entries = Array.isArray(r.entries) ? r.entries : [];
      for (const out of q) {
        if (out.state !== 'queued' || !inst.mOut.includes(out)) continue;
        out.had = window.zbMsgOut.countText(entries, out);
        await termDeliver(inst, out);
        if (out.state !== 'sent') break;
      }
    } finally {
      inst.mFlushing = false;
    }
    if (inst === ctx.term && ctx.term.mode === 'messages') renderTermMsgs();
  }
}
function termRemoveOut(out) {
  ctx.forgetMsg(out.id);
  ctx.term.mOut = ctx.term.mOut.filter((o) => o !== out);
  saveOuts(ctx.term);
  renderTermMsgs();
}
/** Once per terminal instance: the messages still open before the page reloaded come back (with Retry when not sent). */
function loadOuts(inst) {
  if (!inst?.id || inst.mOutFor === inst.id) return;
  inst.mOutFor = inst.id;
  const old = `term:${inst.id}`; // where an older page kept them
  const scope = outScope(inst);
  const back = window.zbMsgOut.fromSaved([...ctx.outStore.get(scope), ...(scope === old ? [] : ctx.outStore.get(old))], inst.mOut);
  if (!back.length) return;
  inst.mOut = [...back, ...inst.mOut];
  saveOuts(inst);
  if (scope !== old) ctx.outStore.set(old, []);
}
function termHideOut(out) {
  ctx.term.mOut = ctx.term.mOut.filter((o) => o !== out);
  saveOuts(ctx.term);
  renderTermMsgs();
}
function termRetryOut(out) {
  const inst = ctx.term;
  if (inst.ended || !inst.id) return toast('the session has ended – copy the text into a new one', 'info');
  inst.mSentAt = inst.mLastSent = Date.now();
  inst.mSentLen = inst.mEntries.length;
  out.had = window.zbMsgOut.countText(inst.mEntries, out);
  termDeliver(inst, out);
  renderTermMsgs();
}
function termDiscardOut(out) {
  ctx.forgetMsg(out.id); // the user has the text back – nothing is lost any more
  ctx.term.mOut = ctx.term.mOut.filter((o) => o !== out);
  saveOuts(ctx.term);
  const el = $('termInput');
  if (!el.value) {
    el.value = out.text; // back to the field, to edit or send again
    growTermInput();
  }
  renderTermMsgs();
}
/** The messages sent from here that the conversation does not show yet (146). */
function termOutNodes() {
  loadOuts(ctx.term);
  const who = termWho();
  return (ctx.term.mOut || []).map((o) =>
    h(
      'div',
      { class: `msg user pending out-${o.state}`, 'data-out': o.state },
      o.text,
      h(
        'div',
        { class: 'msg-out-state small' },
        o.state === 'failed' ? mark('error', window.zbMsgOut.label(o, who)) : window.zbMsgOut.label(o, who),
        o.state === 'failed' ? h('button', { type: 'button', class: 'btn ghost tiny msg-retry out-retry', onclick: () => termRetryOut(o) }, I('refresh', 12), 'Retry') : null,
        o.state === 'failed' ? h('button', { type: 'button', class: 'btn ghost tiny out-discard', title: 'Remove – the text goes back to the field', onclick: () => termDiscardOut(o) }, 'Edit') : null,
        o.state === 'sent' && (o.unsure || Date.now() - o.sentAt > 60_000) ? h('button', { type: 'button', class: 'btn ghost tiny out-remove', title: 'Hide this line – the message was typed into the session', onclick: () => termHideOut(o) }, I('close', 12), 'Hide') : null,
        o.state === 'queued' ? h('button', { type: 'button', class: 'btn ghost tiny out-remove', title: 'Remove this message – it will not be sent', onclick: () => termRemoveOut(o) }, I('close', 12), 'Remove') : null,
      ),
    ),
  );
}
/**
 * while a terminal is on screen (its tab on top, the page visible), its host hears it every few seconds – a
 * session someone looks at never shows in the Inbox as "waiting for your reply".
 */
function termWatchBeat() {
  if (document.hidden || !ctx.term.id || ctx.term.ended || ctx.curTab()?.type !== 'term' || $('term').classList.contains('hidden')) return;
  window.ccs.ptyWatch?.(ctx.term.id);
}
setInterval(termWatchBeat, 4000);
document.addEventListener('visibilitychange', termWatchBeat);
/** The agent's name in Messages. */
const termWho = () => (ctx.isAsstTerm() ? 'Assistant' : ctx.agentInfo(ctx.term.agent).short);
/** Messages shows the session's own conversation (Claude's transcript, Hermes's state.db) – not the terminal's text. */
const termChat = () => !!ctx.term.msgs && ctx.agentInfoList.some((a) => a.messagesSource === ctx.term.msgs) && !ctx.term.mText;
/** Hermes's clarify question is open and not answered from here yet. */
const termQuestionOpen = () => !!ctx.term.mQ && !termQSent(ctx.term.mQ) && !termStopped();
const userCount = (entries) => entries.filter((e) => e.role === 'user').length;
/** Stop sent Ctrl+C to Hermes and no new message came since. */
const termStopped = (inst = ctx.term) => inst.mStopUsers != null && !inst.mSentAt && userCount(inst.mEntries) <= inst.mStopUsers;
/** The answer to this question went out a moment ago (10 s later it can be sent again – e.g. the terminal moved on). */
const termQSent = (q) => !!q && ctx.term.mQSent === q.id && Date.now() - (ctx.term.mQSentAt || 0) < 10000;
/**
 * Stop in Messages (039 e1): Esc to claude – it interrupts the turn; the transcript then shows it.
 * Hermes (043): Ctrl+C – but its Ctrl+C on an idle prompt quits Hermes and a second one within 2 s force-exits, so it
 * is sent only when a fresh look says the turn still runs, and never twice within 2.5 s.
 */
export async function termStop() {
  if (!ctx.term.id || ctx.term.ended || !termChat()) return;
  const inst = ctx.term;
  // (the Messages source value: Hermes is stopped with Ctrl+C and its state.db watched until the turn ends)
  if (inst.msgs === 'hermes') {
    if (Date.now() - inst.mStopAt < 2500) return;
    inst.mStopAt = Date.now();
    let r = null;
    try {
      r = await window.ccs.ptyMessages(inst.id, inst.mEntries.length);
    } catch {}
    if (inst.ended || !r?.ok || r.source !== 'hermes' || !r.working || termStopped(inst)) {
      inst.mStopAt = 0;
      return toast('Hermes is not working on anything right now', 'info');
    }
    window.ccs.ptyWrite(inst.id, kit.keySeq('ctrlc'));
    // Hermes may write nothing when interrupted (the rows would still look busy): no Stop, dots or card until the
    // next message – a second Ctrl+C on its idle prompt would quit it
    inst.mStopUsers = userCount(inst.mEntries);
  } else window.ccs.ptyWrite(inst.id, kit.keySeq('esc'));
  inst.mSentAt = 0;
  if (inst !== ctx.term) return;
  clearTimeout(ctx.term.mTimer);
  ctx.term.mTimer = setTimeout(termMsgsPoll, 500);
}
/** the answers of Hermes's question → keys to its terminal panel (term-kit clarifyKeys), a moment apart. */
function termAnswerQuestion() {
  const q = ctx.term.mQ;
  if (!q || !ctx.term.id || ctx.term.ended || termQSent(q)) return;
  if (q.claude) return termAnswerClaude(q);
  if (q.agy) return termAnswerAgy(q);
  const keys = kit.clarifyKeys(q.questions, ctx.term.mQAns?.answers || []);
  if (!keys) return toast('pick an answer for every question first', 'info');
  const id = ctx.term.id;
  ctx.term.mQSent = q.id;
  ctx.term.mQSentAt = Date.now();
  let at = 0;
  for (const k of keys) {
    setTimeout(() => id === ctx.term.id && !ctx.term.ended && window.ccs.ptyWrite(id, k), at);
    at += 120;
  }
  renderTermMsgs();
  clearTimeout(ctx.term.mTimer);
  ctx.term.mTimer = setTimeout(termMsgsPoll, at + 500);
}
/** Claude's AskUserQuestion – the answers go to its waiting hook (updatedInput.answers), no keys to the PTY. */
async function termAnswerClaude(q) {
  const key = ctx.term.mKey;
  if (!key) return;
  if (!kit.clarifyKeys(q.questions, ctx.term.mQAns?.answers || [])) return toast('pick an answer for every question first', 'info');
  ctx.term.mQSent = q.id;
  ctx.term.mQSentAt = Date.now();
  renderTermMsgs();
  let r;
  try {
    r = await window.ccs.termDecide(key, q.id, { answers: ctx.term.mQAns.answers });
  } catch (e) {
    r = { ok: false, error: e.message };
  }
  if (!r?.ok) {
    ctx.term.mQSent = null;
    ctx.term.mSig = '';
    renderTermMsgs();
    toast(`✗ ${r?.error || 'not sent'}`, 'err');
  }
  ctx.refresh(); // the Inbox count
  clearTimeout(ctx.term.mTimer);
  ctx.term.mTimer = setTimeout(termMsgsPoll, 400);
}
/**
 * Antigravity's picker – the pick goes to its host (pty:answer), which checks the screen still shows this question
 * and sends the arrows + Enter (or Esc) itself; the same path as the Inbox.
 */
async function termAnswerAgy(q) {
  const id = ctx.term.id;
  if (!questionReady(q, ctx.term.mQAns?.answers)) return toast('pick one of the options first', 'info');
  ctx.term.mQSent = q.id;
  ctx.term.mQSentAt = Date.now();
  renderTermMsgs();
  let r;
  try {
    r = await window.ccs.ptyAnswer(id, q.id, ctx.term.mQAns.answers);
  } catch (e) {
    r = { ok: false, error: e.message };
  }
  if (!r?.ok && id === ctx.term.id) {
    ctx.term.mQSent = null;
    ctx.term.mSig = '';
    renderTermMsgs();
    toast(`✗ ${r?.error || 'not sent'}`, 'err');
  }
  ctx.refresh(); // the Inbox count
  clearTimeout(ctx.term.mTimer);
  ctx.term.mTimer = setTimeout(termMsgsPoll, 600);
}
/** The card's answers are complete: agy (080) – one option or Cancel; others – clarifyKeys. */
export const questionReady = (q, answers) => (q?.agy ? Number.isInteger(answers?.[0]?.pick) || answers?.[0]?.pick === 'cancel' : !!kit.clarifyKeys(q.questions, answers || []));
/**
 * text sent from the message field while a question is open = the "Other" answer of the first question without
 * one (term-kit answerFromText). All answered → sent at once; more questions left → the card shows the answer kept.
 */
function termAnswerFromField(el) {
  const q = ctx.term.mQ;
  const text = el.value;
  // agy's picker has no free answer – typed text would land in its menu
  if (q.agy) return toast('Antigravity waits for your choice above – pick an option or Cancel first', 'info');
  if (!text.trim()) return toast('type your answer, or pick one above', 'info');
  if ((ctx.term.att || []).length) return toast('attachments cannot go into an answer – remove them, or send them after the answer', 'info');
  if (!ctx.term.mQAns || ctx.term.mQAns.id !== q.id) ctx.term.mQAns = { id: q.id, answers: blankAnswers(q) };
  const r = kit.answerFromText(q.questions, ctx.term.mQAns.answers, text);
  if (!r) return;
  ctx.term.mQAns.answers = r.answers;
  ctx.term.mQCard = null; // the kept card's buttons write to the answers replaced just now – draw it again
  el.value = '';
  growTermInput();
  ctx.term.mSig = '';
  if (r.done) termAnswerQuestion(); // renders the card as sent
  else {
    renderTermMsgs();
    toast(`answer ${r.index + 1} of ${q.questions.length} kept – the next one is above`, 'info');
  }
  termInputHint();
}
/** The message field's placeholder: the open question it would answer (061), else "Message Claude…". */
export function termInputHint() {
  const el = $('termInput');
  let hint = ctx.term.mode === 'messages' ? `Message ${ctx.isAsstTerm() ? 'the Assistant' : termWho()}…` : 'Type for the terminal…';
  if (ctx.term.mode === 'messages' && !ctx.term.ended && termQuestionOpen()) {
    const qq = ctx.term.mQ.questions[kit.openQuestion(ctx.term.mQ.questions, ctx.term.mQAns?.id === ctx.term.mQ.id ? ctx.term.mQAns.answers : [])];
    const s = String(qq?.question || '').replace(/\s+/g, ' ').trim();
    hint = ctx.term.mQ.agy ? `${termWho()} waits for your choice above` : `Answer: ${s.length > 60 ? `${s.slice(0, 59)}…` : s}`;
  }
  if (el.placeholder !== hint) el.placeholder = hint;
}
/** The card of the agent's question (Hermes clarify, 045 e2: Claude AskUserQuestion): options as buttons, "Other" with a text field; one question, one tap. */
function hermesQuestionNode(q) {
  if (!ctx.term.mQAns || ctx.term.mQAns.id !== q.id) ctx.term.mQAns = { id: q.id, answers: blankAnswers(q) };
  // the same card node while nothing on it changed – a poll's re-render must not take the "Other" field (focus,
  // keyboard, caret) or a button being tapped away; the text typed lives in the field (and in answers) already
  const sent = termQSent(q);
  const key = JSON.stringify([q, sent, ctx.term.mQAns.answers.map((a) => [a.pick, a.picks, a.other])]);
  if (ctx.term.mQCard?.key === key) return ctx.term.mQCard.node;
  const rerender = () => {
    ctx.term.mSig = '';
    renderTermMsgs();
  };
  const node = clarifyCard(q, ctx.term.mQAns.answers, { sent, onSend: termAnswerQuestion, rerender, root: () => $('termMsgs'), who: q.claude ? 'Claude' : q.agy ? 'Antigravity' : 'Hermes', note: q.agy ? 'Or answer in the terminal.' : 'Or type your answer in the field below (as “Other”), or answer in the terminal.' });
  ctx.term.mQCard = { key, node };
  return node;
}
export const blankAnswers = (q) => q.questions.map(() => ({ pick: null, picks: [], other: false, text: '' }));
/**
 * 043 / 045: a clarify question as a card – in Messages and in the Inbox. ans = the answers picked so far (mutated);
 * onSend() sends them (clarifyKeys), rerender() draws the card again, root() = where its text fields are.
 */
export function clarifyCard(q, ans, { sent, onSend, rerender, root, who = 'Hermes', note = null }) {
  if (q.agy) return agyQuestionCard(q, ans, { sent, onSend, who, note });
  // one single-select question: a tap on an option answers at once; anything else gets "Send answer"
  const oneTap = q.questions.length === 1 && q.questions[0].choices && !q.questions[0].multi;
  const sendAnswer = onSend;
  const field = (a, label, i) =>
    h('input', {
      type: 'text',
      class: 'hq-text',
      'data-q': String(i),
      value: a.text,
      placeholder: label,
      'aria-label': label,
      enterkeyhint: 'send',
      disabled: sent,
      oninput: (e) => (a.text = e.target.value),
      onkeydown: (e) => e.key === 'Enter' && !e.isComposing && (e.preventDefault(), sendAnswer()),
    });
  const blocks = q.questions.map((qq, i) => {
    const a = ans[i];
    const opts = qq.choices
      ? h(
          'div',
          { class: 'hq-opts', role: qq.multi ? 'group' : 'radiogroup' },
          qq.choices.map((c, j) => {
            const on = qq.multi ? a.picks.includes(j) : a.pick === j;
            const pick = () => {
              if (qq.multi) a.picks = on ? a.picks.filter((x) => x !== j) : [...a.picks, j];
              else a.pick = j;
              if (oneTap) sendAnswer();
              else rerender();
            };
            return h('button', { type: 'button', class: `btn hq-opt${on ? ' on' : ''}`, disabled: sent, 'aria-pressed': String(on), onclick: pick }, h('span', { class: 'hq-n' }, String(j + 1)), h('span', { class: 'hq-l' }, c, qq.descriptions?.[j] ? h('span', { class: 'hq-d' }, qq.descriptions[j]) : null));
          }),
          h(
            'button',
            {
              type: 'button',
              class: `btn hq-opt other${(qq.multi ? a.other : a.pick === 'other') ? ' on' : ''}`,
              disabled: sent,
              onclick: () => {
                if (qq.multi) a.other = !a.other;
                else a.pick = 'other';
                rerender();
                // focus right in the tap (iOS opens the keyboard only for a focus inside the user's gesture – the
                // old setTimeout often left the field without one); the field of this question (data-q), not the i-th
                const f = root()?.querySelector(`.hq-text[data-q="${i}"]`);
                if (f && !f.disabled) f.focus();
                else setTimeout(() => root()?.querySelector(`.hq-text[data-q="${i}"]`)?.focus(), 0); // drawn later (the Inbox while typing)
              },
            },
            h('span', { class: 'hq-n' }, '…'),
            h('span', { class: 'hq-l' }, 'Other'),
          ),
        )
      : null;
    const wantsText = !qq.choices || (qq.multi ? a.other : a.pick === 'other');
    return h('div', { class: 'hq-item' }, h('div', { class: 'hq-q' }, qq.question), qq.multi ? h('div', { class: 'dim small' }, 'Pick one or more') : null, opts, wantsText ? field(a, qq.choices ? 'Your answer' : 'Type your answer', i) : null);
  });
  const send = !oneTap || ans[0].pick === 'other' ? h('div', { class: 'approval-btns' }, h('button', { type: 'button', class: 'btn primary', disabled: sent, onclick: sendAnswer }, sent ? 'Sent' : 'Send answer')) : null;
  return h(
    'div',
    { class: 'approval hq', role: 'group', 'aria-label': `${who} needs your input` },
    h('div', { class: 'approval-head' }, h('b', {}, `${who} needs your input`), q.questions.length > 1 ? ` · ${q.questions.length} questions` : ''),
    blocks,
    send,
    h('div', { class: 'approval-note' }, sent ? `Answer sent – waiting for ${who}.` : note || 'Or answer in the terminal.'),
  );
}
/**
 * Antigravity's picker from its terminal (a permission like "Run this command?" or a choice): its header, the
 * reason, the command as code, the options as in the terminal (one tap = that option: arrows + Enter in its terminal)
 * and Cancel (Esc). No "Other" – its picker has no free answer.
 */
function agyQuestionCard(q, ans, { sent, onSend, who, note }) {
  const g = q.agy || {};
  const a = ans[0];
  const go = (pick) => {
    if (sent) return;
    a.pick = pick;
    onSend();
  };
  const head = g.command || /command/i.test(g.header || '') ? `${who} wants to run a command` : g.header ? `${who} asks: ${g.header}` : `${who} needs your input`;
  return h(
    'div',
    { class: 'approval hq agy-q', role: 'group', 'aria-label': head },
    h('div', { class: 'approval-head' }, h('b', {}, head)),
    g.reason ? h('div', { class: 'agy-reason' }, g.reason) : null,
    g.command ? h('pre', { class: 'approval-cmd agy-cmd' }, h('code', {}, g.command)) : null,
    g.text ? h('div', { class: 'hq-q agy-text' }, g.text) : null,
    h('div', { class: 'hq-q' }, g.title || q.questions?.[0]?.question || ''),
    h(
      'div',
      { class: 'hq-opts', role: 'radiogroup' },
      (g.options || q.questions?.[0]?.choices || []).map((c, j) =>
        h('button', { type: 'button', class: `btn hq-opt${a.pick === j ? ' on' : ''}${/^no\b|cancel|deny|reject/i.test(c) ? ' agy-no' : ''}`, disabled: sent, 'aria-pressed': String(a.pick === j), 'data-agy-opt': String(j), onclick: () => go(j) }, h('span', { class: 'hq-n' }, String(j + 1)), h('span', { class: 'hq-l' }, c)),
      ),
    ),
    h('div', { class: 'approval-btns' }, h('button', { type: 'button', class: `btn ghost agy-cancel${a.pick === 'cancel' ? ' on' : ''}`, disabled: sent, title: 'Esc in its terminal', onclick: () => go('cancel') }, 'Cancel (Esc)')),
    h('div', { class: 'approval-note' }, sent ? `Answer sent – waiting for ${who}.` : note || 'Or answer in the terminal.'),
  );
}
export function growTermInput() {
  const el = $('termInput');
  el.style.height = 'auto';
  el.style.height = `${Math.min(el.scrollHeight + 2, ctx.inputCap(120, 160))}px`;
}
export async function termMsgsPoll() {
  clearTimeout(ctx.term.mTimer);
  if (ctx.term.mode !== 'messages' || $('term').classList.contains('hidden')) return;
  if (ctx.term.msgs === 'text') renderTermText();
  else if (ctx.term.id) {
    const id = ctx.term.id;
    let r = null;
    try {
      loadOuts(ctx.term);
      const mine = ctx.term.mOut.filter((o) => o.state !== 'queued').map((o) => o.id);
      r = await window.ccs.ptyMessages(id, ctx.term.mNext, mine.length ? mine : undefined);
    } catch {}
    if (id !== ctx.term.id || ctx.term.mode !== 'messages') return;
    // Hermes's conversation cannot be read (yet) – the terminal's own text instead, asked again next time
    ctx.term.mText = !!(r?.ok && r.source === 'text');
    if (r?.ok) ctx.term.mTrust = !!r.trust; // 223 (Codex, Antigravity: asked before there is a conversation to read)
    if (r?.ok) ctx.term.mCtx = r.context || null; // 211: ctx % in the head (paintTermState)
    if (ctx.term.mText) {
      ctx.term.mNext = 0;
      ctx.term.mEntries = [];
      ctx.term.mQ = null;
      renderTermText();
    } else if (r?.ok && ctx.agentInfoList.some((a) => a.messagesSource === r.source)) {
      // Antigravity's permission / choice on its screen comes the same way (question.agy)
      if (r.source !== 'claude') {
        ctx.term.mQ = r.question?.id && Array.isArray(r.question.questions) && r.question.questions.length ? r.question : null;
        if (!ctx.term.mQ) ctx.term.mQSent = null;
      }
      // 179: another conversation order (/clear, /resume in its terminal) – what was kept may no longer match
      const convMoved = typeof r.conv === 'string' && ctx.term.mConvId === ctx.term.id && ctx.term.mConv !== r.conv && r.from > 0;
      if (typeof r.conv === 'string') Object.assign(ctx.term, { mConv: r.conv, mConvId: ctx.term.id });
      if (r.from > ctx.term.mEntries.length || convMoved) ctx.term.mNext = 0; // out of step – everything again next time
      else {
        ctx.term.mEntries = ctx.term.mEntries.slice(0, r.from).concat(r.entries);
        ctx.term.mNext = r.next;
        ctx.term.mFound = r.found;
        ctx.term.mWorking = !!r.working;
        // 146: a message sent from here leaves its bubble once the conversation has its text (never before)
        // 153: a reply kept on this device (offline) says nothing about what arrived – the bubbles stay
        if (!r.cached) {
          const open = ctx.term.mOut.length;
          ctx.term.mOut = window.zbMsgOut.settle(ctx.term.mOut, ctx.term.mEntries, { states: r.out, working: ctx.term.mWorking });
          if (open) saveOuts(ctx.term);
          if (ctx.term.mOut.some((o) => o.state === 'queued')) termFlushQueued();
        }
        if (r.model !== ctx.term.mModel) {
          ctx.term.mModel = r.model || null;
          ctx.paintTermState();
        } // Antigravity's model in the head
        // background tasks (sub-agents 047, commands 133) – `bg`, or an older server's cards
        ctx.term.mBg = Array.isArray(r.bg) ? r.bg : Array.isArray(r.subagents) || Array.isArray(r.shells) ? ctx.legacyBg(r.subagents, r.shells) : null;
        // permission questions of this claude (its hook waits for an answer from here or the terminal)
        const all = Array.isArray(r.approvals) ? r.approvals : [];
        ctx.term.mAsks = all.filter((a) => a.kind !== 'question');
        ctx.term.mKey = r.approvalKey || null;
        // its question with options (AskUserQuestion) – the same card as Hermes's clarify, answered via its hook
        if (r.source === 'claude') {
          const cq = all.find((a) => a.kind === 'question' && Array.isArray(a.questions) && a.questions.length);
          ctx.term.mQ = cq ? { id: cq.id, questions: cq.questions, claude: true } : null;
          if (!ctx.term.mQ) ctx.term.mQSent = null;
        }
        for (const d of ctx.term.mDeciding) if (!ctx.term.mAsks.some((a) => a.id === d)) ctx.term.mDeciding.delete(d);
        // the sent text is in the transcript (or the answer is): the optimistic dots are no longer needed
        if (ctx.term.mSentAt && (r.working || ctx.term.mEntries.length > ctx.term.mSentLen || Date.now() - ctx.term.mSentAt > 8000)) ctx.term.mSentAt = 0;
      }
    }
    if (!ctx.term.mText) renderTermMsgs();
    ctx.paintTermState();
  }
  if (!ctx.term.ended && !document.hidden) ctx.term.mTimer = setTimeout(termMsgsPoll, 1500);
}
const TERM_LOST_MS = 8000;
// one short line, and only when it helps – a message went out and nothing came back for a while (the agent
// may wait in a menu only the terminal shows); it was a permanent two-line footnote under every conversation
const TERM_MSG_HINT = 'No reply yet – Claude may be waiting in a menu only Terminal shows (trust this folder, log in, a choice).';
// (per agent, by adapter id: what each one may wait for in its own terminal; the stop key interrupt() sends)
const TERM_MSG_HINTS = { get hermes() { return TERM_MSG_HINT_HERMES; }, get antigravity() { return TERM_MSG_HINT_AGY; }, get codex() { return TERM_MSG_HINT_CODEX; } };
const STOP_KEY_NAME = { hermes: 'Ctrl+C' };
const NO_TRUST_PROMPT = { hermes: true }; // no folder-trust / sign-in screen at its start
const TERM_MSG_HINT_HERMES = 'No reply yet – Hermes may be waiting in a prompt only Terminal shows (command approval, model picker).';
// agy asks its permission questions in its own terminal UI – Messages cannot answer them
const TERM_MSG_HINT_AGY = 'No reply yet – Antigravity may be waiting in a prompt only Terminal shows (a permission, sign-in, a choice).';
// Codex asks its approvals (a command, an edit) in its own terminal UI – Messages cannot answer them
const TERM_MSG_HINT_CODEX = 'No reply yet – Codex may be waiting in a prompt only Terminal shows (an approval, sign-in, trust this folder).';
const TERM_HINT_MS = 10_000;
/** Messages: a message went out ≥ 10 s ago and nothing new came back, and nothing visible waits for an answer. */
const termNoReply = (asks, q) => !ctx.term.ended && !asks.length && !q && !!ctx.term.mLastSent && !ctx.term.mWorking && ctx.term.mEntries.length <= ctx.term.mSentLen && Date.now() - ctx.term.mLastSent > TERM_HINT_MS;
/** Approve / Deny / Always on a permission question of the live claude – the terminal's question goes away. */
async function termDecideNow(requestId, decision) {
  const key = ctx.term.mKey;
  if (!key || ctx.term.mDeciding.has(requestId)) return;
  ctx.term.mDeciding.add(requestId);
  renderTermMsgs();
  let r;
  try {
    r = await window.ccs.termDecide(key, requestId, decision);
  } catch (e) {
    r = { ok: false, error: e.message };
  }
  if (!r?.ok) {
    ctx.term.mDeciding.delete(requestId);
    toast(`✗ ${r?.error || 'not sent'}`, 'err');
  }
  ctx.refresh(); // the Inbox count
  clearTimeout(ctx.term.mTimer);
  ctx.term.mTimer = setTimeout(termMsgsPoll, 400);
}
export function renderTermMsgs() {
  const log = $('termMsgs');
  const asks = ctx.term.ended ? [] : ctx.term.mAsks || [];
  // a message went out a while ago and claude still has no transcript – it is not saving this conversation
  // (e.g. started with a parent Claude Code session's variables): say so instead of dots that never end
  const trust = !ctx.term.ended && !!ctx.term.mTrust; // claude's folder-trust question is open: only the terminal answers it
  const lost = !ctx.term.ended && !trust && !asks.length && !ctx.term.mFound && !!ctx.term.mLastSent && Date.now() - ctx.term.mLastSent > TERM_LOST_MS;
  const stopped = termStopped();
  const working = !ctx.term.ended && !lost && !stopped && (ctx.term.mWorking || !!ctx.term.mSentAt);
  const who = termWho();
  // Hermes's clarify question (its panel in the terminal waits for digits / text + Enter)
  const q = ctx.term.ended || stopped ? null : ctx.term.mQ;
  $('term').classList.toggle('working', working);
  $('term').classList.toggle('asking', asks.length > 0 || !!q);
  // sub-agent cards + the running ones' bar (states with every poll)
  const states = ctx.bgMap({ bg: ctx.term.mBg || [] });
  const sub = ctx.term.id && !ctx.term.ended ? { states, working: !!working, open: (s) => ctx.openSub({ kind: 'pty', id: ctx.term.id, dir: ctx.term.dir }, s, sub.states), linked: { kind: 'pty', id: ctx.term.id, dir: ctx.term.dir || null } } : { states, open: null };
  const noReply = !lost && !trust && termNoReply(asks, q);
  const sig = JSON.stringify([ctx.term.mEntries, ctx.term.mFound, ctx.term.ended, working, asks, [...ctx.term.mDeciding], lost, trust, q, termQSent(q), noReply, ctx.term.mBg, (ctx.term.mOut || []).map((o) => [o.text, o.state, o.error, o.unsure, o.sentAt && Date.now() - o.sentAt > 60_000])]);
  if (sig === ctx.term.mSig) return;
  if (ctx.hasSelectionIn(log)) {
    ctx.deferredRender.add(() => renderTermMsgs());
    return;
  }
  ctx.term.mSig = sig;
  const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 80;
  log.classList.remove('as-text');
  const nodes = ctx.entryNodes(ctx.term.mEntries,ctx.term.mOpenTools, ctx.term.dir, sub);
  nodes.push(termOutNodes()); // 146: sent from here, not in the conversation yet (or not sent – Retry)
  // just sent: the text is not in the transcript yet – dots right away, the step once a tool call shows up
  const wait = asks.length || q ? null : ctx.workingNode(ctx.term.mSentAt && !ctx.term.mWorking ? [...ctx.term.mEntries, { role: 'user' }] : ctx.term.mEntries, working, who);
  if (asks.length) {
    for (const a of asks) nodes.push(ctx.approvalNode(a, 'Claude', { busy: ctx.term.mDeciding.has(a.id), onDecide: termDecideNow, scope: 'session' }));
    nodes.push(ctx.waitRow('Waiting for your approval – here or in the terminal'));
  }
  if (q) nodes.push(hermesQuestionNode(q));
  // Stop = Esc to the live claude (what interrupts a turn in its terminal); 043: Ctrl+C to Hermes;
  // 063 G: next to Send, like the chat's (it was a row under the last message)
  const stopTitle = `Interrupt ${who} (${STOP_KEY_NAME[ctx.term.agent] || 'Esc'} in its terminal)`;
  if (wait) nodes.push(wait);
  ctx.convStop($('termStopBtn'), !ctx.term.ended && !!(wait || asks.length || q), stopTitle);
  if (trust) nodes.push(h('div', { class: 'banner warn term-trust' }, mark('warning', `${ctx.agentInfo(ctx.term.agent).label} asks whether you trust ${ctx.isAsstTerm() ? 'the Assistant’s own folder (once)' : 'this folder'}. Answer it in Terminal first – until then nothing is sent.`), h('div', {}, h('button', { type: 'button', class: 'btn primary small', onclick: () => setTermMode('terminal', true) }, 'Open Terminal'))));
  else if (lost) nodes.push(h('div', { class: 'banner info term-lost' }, mark('info', `${who} isn’t saving this conversation, so Messages can’t show it – see Terminal.`), h('div', {}, h('button', { type: 'button', class: 'btn ghost small', onclick: () => setTermMode('terminal', true) }, 'Open Terminal'))));
  else if (!ctx.term.mEntries.length && !noReply && !ctx.term.mOut?.length && ctx.isAsstTerm()) nodes.push(h('div', { class: 'chat-empty dim asst-empty' }, h('b', {}, 'Ask about any project'), h('br'), 'What is going on in my sessions? · What did we decide about the login last week? · Tell the session in api to run the tests. – Messages to sessions come back here as drafts: you send, edit or cancel them.'));
  else if (!ctx.term.mEntries.length && !noReply && !ctx.term.mOut?.length) nodes.push(h('div', { class: 'chat-empty dim' }, `No messages yet. What you type goes to the session in the terminal; its replies show up here.${ctx.term.mFound ? '' : ` A new session may first ask something only Terminal shows${NO_TRUST_PROMPT[ctx.term.agent] ? '' : ' (trust this folder, log in)'}.`}`));
  if (!ctx.term.ended) nodes.push(ctx.subsBar(sub));
  if (ctx.term.ended) nodes.push(ctx.convEnd('Session ended'));
  else if (noReply) nodes.push(h('div', { class: 'term-hint dim small no-reply' }, TERM_MSG_HINTS[ctx.term.agent] || TERM_MSG_HINT, ' ', h('button', { type: 'button', class: 'linkish', onclick: () => setTermMode('terminal', true) }, 'Open Terminal')));
  fillKeeping(log, nodes, q ? ctx.term.mQCard?.node : null);
  if (atBottom || ctx.term.mJust) log.scrollTop = log.scrollHeight;
  ctx.term.mJust = false;
  termInputHint();
}
/**
 * fill(), but `keep` (already in el and among nodes) is never taken out: replaceChildren would detach it for a moment –
 * a focused field in it loses focus (and the phone's keyboard), a tap on it is lost (061).
 */
function fillKeeping(el, nodes, keep) {
  const list = [nodes].flat(Infinity).filter((k) => k != null && k !== false);
  const i = keep ? list.indexOf(keep) : -1;
  if (i < 0 || keep.parentNode !== el) return fill(el, list);
  for (const c of [...el.childNodes]) if (c !== keep) c.remove();
  keep.before(...list.slice(0, i));
  keep.after(...list.slice(i + 1));
}
/**
 * Hermes whose conversation cannot be read (no sqlite3, its session not found yet, an older server): the terminal's own
 * text, frames and colours removed (src: term-kit.js).
 */
export function renderTermText() {
  const log = $('termMsgs');
  $('termStopBtn').classList.add('hidden'); // nothing to stop from a plain text view (063 G)
  log.classList.add('as-text'); // the terminal's own lines: the full width, not the conversation column
  const b = ctx.term.t?.buffer.active;
  const lines = [];
  for (let i = 0; b && i < b.length; i++) {
    const l = b.getLine(i);
    if (l) lines.push({ text: l.translateToString(true), wrapped: l.isWrapped });
  }
  const text = kit.cleanTerminalText(lines);
  if (text === ctx.term.mSig) return;
  ctx.term.mSig = text;
  const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 80;
  fill(log, h('div', { class: 'term-hint dim small' }, 'Hermes’s conversation can’t be read yet – this is the terminal’s text. Prompts and menus work only in Terminal.'), h('pre', { class: 'term-text' }, text || '(nothing yet)'));
  if (atBottom || ctx.term.mJust) log.scrollTop = log.scrollHeight;
  ctx.term.mJust = false;
}
/**
 * Touch scrolling of the terminal: a drag moves xterm's scrollback line by line, a flick keeps going (momentum).
 * In the alternate screen (full-screen TUIs) there is no scrollback: the wheel goes to the app only when it asked
 * for mouse reports; otherwise nothing – arrows or PageUp would land in the app's prompt.
 * Listeners in the capture phase: xterm's own touch handling never sees the gesture, and a tap never focuses it.
 */
(function touchScroll() {
  const el = $('termBody');
  let lastY = null;
  let lastT = 0;
  let vel = 0;
  let rest = 0;
  let raf = 0;
  let moved = false;
  const cell = () => {
    const s = ctx.term.el?.querySelector('.xterm-screen');
    return s && ctx.term.t?.rows ? s.clientHeight / ctx.term.t.rows : 16;
  };
  const scrollBy = (lines) => {
    const t = ctx.term.t;
    if (!lines || !t) return;
    if (t.buffer.active.type === 'normal') t.scrollLines(lines);
    else if (t.modes.mouseTrackingMode !== 'none') {
      const s = ctx.term.el?.querySelector('.xterm-screen');
      if (!s) return;
      const box = s.getBoundingClientRect();
      for (let i = 0; i < Math.abs(lines); i++) {
        s.dispatchEvent(new WheelEvent('wheel', { deltaY: Math.sign(lines) * cell(), deltaMode: 0, clientX: box.left + box.width / 2, clientY: box.top + box.height / 2, bubbles: true, cancelable: true }));
      }
    }
  };
  el.addEventListener(
    'touchstart',
    (e) => {
      if (!touchUI() || e.touches.length !== 1) return;
      cancelAnimationFrame(raf);
      lastY = e.touches[0].clientY;
      lastT = e.timeStamp;
      vel = 0;
      rest = 0;
      moved = false;
      e.stopPropagation();
    },
    { capture: true, passive: true },
  );
  el.addEventListener(
    'touchmove',
    (e) => {
      if (lastY == null || e.touches.length !== 1) return;
      e.preventDefault();
      e.stopPropagation();
      const y = e.touches[0].clientY;
      const dy = lastY - y; // finger up → newer lines
      const dt = Math.max(1, e.timeStamp - lastT);
      vel = 0.7 * (dy / dt) + 0.3 * vel;
      lastY = y;
      lastT = e.timeStamp;
      if (Math.abs(dy) > 1) moved = true;
      const [n, r] = kit.dragLines(rest + dy, cell());
      rest = r;
      scrollBy(n);
    },
    { capture: true, passive: false },
  );
  const end = (e) => {
    if (lastY == null) return;
    lastY = null;
    e.preventDefault(); // no click → xterm never focuses its textarea (the keyboard stays down)
    e.stopPropagation();
    if (!moved || Math.abs(vel) < 0.05) return;
    let v = vel * 16; // px per frame
    const step = () => {
      if (Math.abs(v) < 0.6) return;
      const [n, r] = kit.dragLines(rest + v, cell());
      rest = r;
      scrollBy(n);
      v *= 0.94;
      raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
  };
  el.addEventListener('touchend', end, { capture: true, passive: false });
  el.addEventListener('touchcancel', end, { capture: true, passive: false });
})();
$('termModes').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-mode]');
  if (b && !b.disabled) setTermMode(b.dataset.mode, true);
});
/** Ctrl+` (all platforms – free in browsers, and what VS Code uses for its terminal) switches Terminal ⇄ Messages. */
export function modeKeyLabel() {
  return /Mac|iPhone|iPad/.test(navigator.platform) ? '⌃`' : 'Ctrl+`'; // hoisted: IS_MAC is declared further down
}
export function isModeKey(e) {
  return e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && (e.code === 'Backquote' || e.key === '`');
}
/** Switches the open session window to the other view – nothing while a dialog is open or Messages is not available. */
export function toggleTermMode() {
  if ($('term').classList.contains('hidden') || ctx.modalOpen() || !ctx.term?.id) return false;
  const next = ctx.term.mode === 'messages' ? 'terminal' : 'messages';
  const b = $('termModes').querySelector(`button[data-mode="${next}"]`);
  if (!b || b.disabled) return false;
  setTermMode(next, true);
  return true;
}
document.addEventListener('keydown', (e) => {
  if (isModeKey(e) && !e.defaultPrevented && toggleTermMode()) e.preventDefault();
});
$('termBar').addEventListener('submit', (e) => (e.preventDefault(), termSendNow()));
// key buttons and Send must not take the focus from the text field (the keyboard would close)
$('termBar').addEventListener('mousedown', (e) => e.target.closest('button') && e.preventDefault());
let termCtrlSticky = false;
function setTermCtrlSticky(on) {
  termCtrlSticky = !!on;
  const btn = $('termCtrlMod');
  if (btn) {
    btn.classList.toggle('on', termCtrlSticky);
    btn.setAttribute('aria-pressed', termCtrlSticky ? 'true' : 'false');
  }
}
$('termBar').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-key]');
  if (!b || !ctx.term.id || ctx.term.ended) return;
  if (b.dataset.key === 'ctrl-mod') return setTermCtrlSticky(!termCtrlSticky);
  const seq = kit.keySeq(b.dataset.key, !!ctx.term.t?.modes?.applicationCursorKeysMode);
  if (seq) window.ccs.ptyWrite(ctx.term.id, seq, startDirect(ctx.term));
  if (ctx.term.mode === 'terminal') ctx.term.t?.scrollToBottom();
});
$('termInput').addEventListener('input', () => {
  if (termCtrlSticky && ctx.term.id && !ctx.term.ended) {
    const v = $('termInput').value;
    const ch = v.slice(-1);
    const ctrl = kit.ctrlChar(ch);
    if (ctrl) {
      $('termInput').value = v.slice(0, -1);
      window.ccs.ptyWrite(ctx.term.id, ctrl);
      setTermCtrlSticky(false);
    }
  }
  growTermInput();
  if (ctx.term.id) ctx.draftStore.set(`term:${ctx.term.id}`, $('termInput').value);
  startEdited();
  ctx.mentionCheck($('termInput'), () => ctx.term.dir || ctx.state.dir);
});
$('termInput').addEventListener('keydown', (e) => {
  if (ctx.mentionKey(e, $('termInput'))) return;
  if (termCtrlSticky && e.key.length === 1 && ctx.term.id && !ctx.term.ended) {
    const ctrl = kit.ctrlChar(e.key);
    if (ctrl) {
      e.preventDefault();
      window.ccs.ptyWrite(ctx.term.id, ctrl);
      setTermCtrlSticky(false);
      return;
    }
  }
  if (e.key === 'ArrowUp' && !e.shiftKey && $('termInput').selectionStart === 0 && $('termInput').selectionEnd === 0 && !$('termInput').value.includes('\n')) {
    const prev = ctx.promptHist.prev($('termInput').value);
    if (prev != null) {
      e.preventDefault();
      $('termInput').value = prev;
      growTermInput();
      return;
    }
  }
  if (e.key === 'ArrowDown' && !e.shiftKey && $('termInput').selectionStart === $('termInput').value.length && !$('termInput').value.includes('\n')) {
    const next = ctx.promptHist.next();
    if (next != null) {
      e.preventDefault();
      $('termInput').value = next;
      growTermInput();
      return;
    }
  }
  // Desktop: Enter sends, Shift+Enter = new line; Phones (no hardware keyboard): Return inserts newline, Send button sends
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && !ctx.coarse()) {
    e.preventDefault();
    termSendNow();
  }
});
// Drag & drop files/images onto #term (parity with #chat; in desktop Terminal mode pastes paths straight into PTY)
const termBarShown = () => !$('termBar').classList.contains('hidden');
{
  const termEl = $('term');
  let dragN = 0;
  const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
  termEl.addEventListener('dragenter', (e) => hasFiles(e) && (e.preventDefault(), ++dragN, termEl.classList.add('drop')));
  termEl.addEventListener('dragover', (e) => hasFiles(e) && (e.preventDefault(), (e.dataTransfer.dropEffect = 'copy')));
  termEl.addEventListener('dragleave', () => dragN && !--dragN && termEl.classList.remove('drop'));
  termEl.addEventListener('drop', (e) => {
    dragN = 0;
    termEl.classList.remove('drop');
    if (!hasFiles(e)) return;
    e.preventDefault();
    const files = [...e.dataTransfer.files];
    if (termBarShown()) ctx.addTermFiles(files);
    else ctx.dropTermFilesToPty(files);
  });
}
// Paste files/images in desktop Terminal mode (when #termBar is hidden and xterm has focus)
$('termBody').addEventListener('paste', (e) => {
  if (termBarShown()) return;
  const files = [...(e.clipboardData?.files || [])];
  if (!files.length) return; // text: xterm pastes as usual
  e.preventDefault();
  e.stopPropagation();
  ctx.dropTermFilesToPty(files);
}, true);
