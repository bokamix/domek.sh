// 263: typing before the terminal is there. While a session's program starts (its login shell alone may take 10 s) the
// window is a plain terminal with a field: what is typed stays here, editable, and goes to the program once – when the
// server says that it reads its input ("pty:ready", src/sessions/start-gate.js). Enter = "Sends when ready", Undo or an
// edit takes it back. With the text bar (a phone, Messages) the field is the bar's own; this module only holds its Send.
//
// inst.start (S) lives from the first frame until the hand-over. S.state: starting · asks (a question on its screen: the
// terminal is shown, the text waits) · unsure (it may never say so: shown too) · ready · failed · ended.
import { ctx } from './ctx.js';
import { $, h, toast } from './helpers.js';

const kit = window.ccsTermKit;
const SHOW_MS = 4000; // from then on "Show terminal" is offered
const ENTER_GAP_MS = 120; // Enter as a write of its own, else a TUI takes it as a part of the paste
const owned = new Set(); // drafts of starts that have no terminal id yet – a second window does not take them

const store = (key, text) => (text ? ctx.draftStore.set(key, text) : ctx.draftStore.del(key));
// "Sends when ready" is kept beside the draft: it holds for a reload or a window opened again while the program still
// starts – never later (the text then waits without its Enter)
const sendKey = (key) => `${key}:send`;
const forget = (key) => (ctx.draftStore.del(key), ctx.draftStore.del(sendKey(key)));
export const startArmed = (id) => !!ctx.draftStore.get(sendKey(idKey(id)));
export const startKeyOf = (kind, ref, dir) => `start:${kind}:${ref ?? ''}:${dir || ''}`;
const idKey = (id) => `start:${id}`;
/** The text a start of this kind left behind (it failed, the page was reloaded) – unless another window has it. */
export const startDraft = (key) => (owned.has(key) ? '' : ctx.draftStore.get(key));

const barOf = (inst) => ctx.touchUI() || inst.mode === 'messages';
const whoOf = (S) => (S.inst.agent === 'shell' ? 'The shell' : ctx.TERM_AGENT[S.inst.agent] || 'The agent');
const onScreen = (S) => S.inst === ctx.term;
const textOf = (S) => (!S.bar ? S.ta.value : onScreen(S) ? $('termInput').value : S.inst.draft || '');
function setText(S, text) {
  if (!S.bar) S.ta.value = text;
  else if (onScreen(S)) ($('termInput').value = text), ctx.growTermInput();
  else S.inst.draft = text;
}
function keep(S, text = textOf(S)) {
  if (S.bar && S.inst.id) ctx.draftStore.set(`term:${S.inst.id}`, text), ctx.draftStore.del(S.key);
  else store(S.key, text);
  store(sendKey(S.key), S.armed && text ? '1' : '');
}

/** Text → one write: control characters out (nothing may end the paste early); lines and tabs only inside a paste. */
export function startWrite(text, paste) {
  const s = String(text)
    .replace(/\r\n?/g, '\n')
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '');
  if (paste && /[\n\t]/.test(s)) return `\x1b[200~${s.replace(/\n/g, '\r')}\x1b[201~`;
  return kit.composeText(s.replace(/\t/g, ' '), false);
}

// ---------- the layer ----------
/**
 * The field over a terminal whose program starts. o: { label, text, armed, key (its draft), docked (under a screen worth
 * reading: a session that wakes), req: { kind, ref } (Try again) }
 */
export function startInput(inst, { label, text = '', armed = false, key, docked = false, req = null }) {
  if (inst.start) return inst.start;
  const S = { inst, label, key, armed: false, docked, req, bar: barOf(inst), state: 'starting', sure: true, paste: false, direct: false, note: '', t0: Date.now() };
  inst.start = S;
  if (!inst.id) owned.add(key), (inst.startKey = key);
  S.lbl = h('span', { class: 'ts-lbl' });
  S.acts = h('span', { class: 'ts-acts' });
  S.mirror = h('div', { class: 'ts-mirror', 'aria-hidden': 'true' });
  S.ta = h('textarea', { class: 'ts-in', rows: '1', spellcheck: 'false', autocomplete: 'off', autocapitalize: 'off', 'aria-label': 'Type while it starts' });
  S.hint = h('span', { class: 'ts-hint' });
  S.el = h(
    'div',
    { class: 'term-start' },
    h('div', { class: 'ts-top' }, h('span', { class: 'dots', 'aria-hidden': 'true' }, h('i'), h('i'), h('i')), h('span', { role: 'status' }, S.lbl), S.acts),
    h('div', { class: 'ts-line' }, h('span', { class: 'ts-ps1', 'aria-hidden': 'true' }, '❯'), h('div', { class: 'ts-edit' }, S.mirror, S.ta)),
    h('div', { class: 'ts-foot' }, S.hint),
  );
  S.ta.addEventListener('input', () => edited(S));
  S.ta.addEventListener('keydown', (e) => key_(S, e));
  for (const ev of ['keyup', 'pointerup', 'focus', 'blur', 'select']) S.ta.addEventListener(ev, () => mirror(S));
  S.ta.addEventListener('compositionstart', () => (S.composing = true));
  S.ta.addEventListener('compositionend', () => {
    S.composing = false;
    if (S.due) setTimeout(() => go(S), 0); // after the input event of the composed text
  });
  // a click beside the text (the empty part of the layer) is a click into the field, as in a terminal
  S.el.addEventListener('mousedown', (e) => {
    if (S.bar || e.target === S.ta || e.target.closest('button')) return;
    e.preventDefault();
    S.ta.focus();
  });
  if (text) setText(S, text);
  S.armed = armed && !!textOf(S).trim();
  startLook(inst);
  inst.el.append(S.el);
  S.showT = setTimeout(() => paint(S), SHOW_MS);
  $('termWake')?.classList.add('hidden');
  paint(S);
  if (onScreen(S)) ctx.updateTermBar(); // Send works from the first frame
  return S;
}

/** Colours and font of the terminal it stands for. */
export function startLook(inst) {
  const S = inst.start;
  const o = inst.t?.options;
  if (!S || !o) return;
  const th = o.theme || {};
  Object.assign(S.el.style, { background: th.background, color: th.foreground, fontFamily: o.fontFamily, fontSize: `${o.fontSize}px` });
  S.el.style.setProperty('--ts-cur', th.cursor);
  S.el.style.setProperty('--ts-cur-txt', th.cursorAccent || th.background);
  S.el.style.setProperty('--ts-sel', th.selectionBackground);
}

function mirror(S) {
  const v = S.ta.value;
  const at = S.ta.selectionStart === S.ta.selectionEnd ? S.ta.selectionStart : -1;
  const focused = document.activeElement === S.ta;
  if (at < 0) return void S.mirror.replaceChildren(`${v}\u200b`);
  const ch = v.slice(at, at + (v.codePointAt(at) > 0xffff ? 2 : 1));
  const flat = !ch || ch === '\n';
  S.mirror.replaceChildren(v.slice(0, at), h('span', { class: `ts-cur${focused ? '' : ' off'}` }, flat ? ' ' : ch), `${v.slice(at + (ch === '\n' ? 0 : ch.length))}\u200b`);
}

const btn = (label, fn, cls = '') => h('button', { type: 'button', class: `ts-btn ${cls}`, onmousedown: (e) => e.preventDefault(), onclick: fn }, label);
function paint(S) {
  if (S.inst.start !== S) return;
  const text = textOf(S);
  const who = whoOf(S);
  const shown = S.docked || S.direct;
  const waits = S.state === 'starting' || S.state === 'asks';
  S.el.classList.toggle('docked', shown);
  S.el.classList.toggle('bar', S.bar);
  S.el.classList.toggle('armed', S.armed);
  S.el.classList.toggle('still', !waits);
  S.el.classList.toggle('hidden', S.state === 'unsure' && !text && !S.typed);
  S.lbl.textContent = {
    starting: `${S.label}…`,
    asks: `${who} asks something first – answer it in the terminal`,
    unsure: `${who} has not said it is ready – your text is kept`,
    lines: 'Several lines – here each one would run by itself',
    failed: `Not sent – ${S.note}`,
    ended: `${who} ended before it was ready – your text is kept`,
    lost: 'No connection – your text is kept',
  }[S.state];
  S.hint.replaceChildren(...(S.bar ? (waits && !shown ? ['Type below – Send waits until it is ready'] : []) : S.armed && (waits || (S.state === 'unsure' && !S.final)) ? ['Sends when ready', btn('Undo', () => disarm(S), 'ts-undo')] : S.state === 'unsure' && S.final && text ? ['Enter – send now'] : (waits || S.state === 'unsure') && text ? ['Enter – send when ready'] : waits && !shown ? ['Type now – it goes in when ready'] : []));
  const acts = [];
  if (S.state === 'asks' && !S.bar) acts.push(btn('Answer', () => S.inst.t.focus()));
  else if (S.state === 'unsure' || S.state === 'lines') !S.bar && text && acts.push(btn('Paste now', () => force(S), 'ts-paste'));
  else if (S.state === 'failed') acts.push(btn('Try again', () => go(S), 'ts-again'));
  else if (S.state === 'ended') acts.push(btn('Try again', () => again(S), 'ts-again'));
  else if (S.state === 'starting' && !shown && S.inst.id && Date.now() - S.t0 >= SHOW_MS - 50) acts.push(btn('Show terminal', () => ((S.direct = true), paint(S), !S.bar && S.inst.t.focus()), 'ts-show'));
  S.acts.replaceChildren(...acts);
  mirror(S);
  lift(S);
  if (onScreen(S)) startBar();
}
/** Docked, it lies over the last lines: the terminal moves up when its cursor (a question) would be under it. */
function lift(S) {
  const { el, t } = S.inst;
  const x = el.querySelector('.xterm');
  if (!x || !t) return;
  let by = 0;
  if (S.docked || S.direct) {
    const box = el.querySelector('.xterm-screen')?.getBoundingClientRect();
    const b = t.buffer.active;
    let row = b.cursorY;
    for (let i = t.rows - 1; i > row; i--) if (b.getLine(b.viewportY + i)?.translateToString(true).trim()) row = i;
    if (box?.height) by = Math.max(0, Math.ceil(((row + 1) * box.height) / t.rows - (el.clientHeight - S.el.offsetHeight)));
  }
  x.style.transform = by ? `translateY(-${by}px)` : '';
}

/** With the text bar: what its Send waits for, in a line above the field. */
export function startBar() {
  const S = ctx.term.start;
  let el = $('termHold');
  const on = S?.bar && (S.armed || S.state === 'ended');
  if (!on) return void el?.remove();
  if (!el) $('termBar').prepend((el = h('div', { id: 'termHold', class: 'term-hold', role: 'status' })));
  el.replaceChildren(...(S.state === 'ended' ? [S.lbl.textContent, btn('Try again', () => again(S), 'ts-again')] : ['Sends when ready', btn('Undo', () => disarm(S), 'ts-undo')]));
}

// ---------- typing ----------
function edited(S) {
  S.typed = true;
  S.out = null; // another text than the one that did not go out
  S.armed = false;
  keep(S);
  paint(S);
}
function disarm(S) {
  S.armed = false;
  keep(S);
  paint(S);
  if (!ctx.touchUI()) startFocus(S.inst);
}
function key_(S, e) {
  if (e.isComposing || e.keyCode === 229) return;
  if (e.key === 'Escape' && S.armed) return e.preventDefault(), e.stopPropagation(), disarm(S);
  if (e.key !== 'Enter' || e.shiftKey || e.altKey || e.metaKey || e.ctrlKey) return;
  e.preventDefault();
  if (!S.ta.value.trim()) return void (S.state === 'asks' && S.inst.t.focus()); // nothing to send: over to the question
  arm(S);
}
function arm(S) {
  S.armed = true;
  if (S.state === 'ended') return again(S);
  if (S.state === 'ready' || S.state === 'lines' || S.state === 'failed' || (S.state === 'unsure' && S.final)) return go(S, true);
  keep(S);
  paint(S);
}
/** Send of the text bar while the program starts: held. → true when this took it. */
export function startSend() {
  const S = ctx.term.start;
  if (!S?.bar || S.handing) return false;
  if (S.state === 'unsure' && S.final) return done(S), false;
  if ($('termInput').value.trim()) arm(S);
  return true;
}
/** The text bar's field was typed in. */
export function startEdited() {
  const { start: S, startKey, id } = ctx.term;
  if (S?.bar) edited(S);
  else if (!id && startKey) store(startKey, $('termInput').value); // the start failed: the text is for Try again
}
/** Text from elsewhere (dictation) at the caret of the field. → true when there is one. */
export function startInsert(inst, text) {
  const S = inst.start;
  if (!S || S.bar || S.el.classList.contains('hidden')) return false;
  S.ta.setRangeText(text, S.ta.selectionStart, S.ta.selectionEnd, 'end');
  edited(S);
  return true;
}
/** Where the keys belong now: the field, or the terminal once that is what the user works in. */
export function startFocus(inst) {
  const S = inst.start;
  if (!S || S.bar) return false;
  if (S.handing || S.el.classList.contains('hidden') || (S.direct && !S.ta.value)) return inst.t.focus(), true;
  S.ta.focus({ preventScroll: true });
  return true;
}
/** What is typed in the terminal itself goes straight in (the user sees its screen), not after the kept text. */
export const startDirect = (inst) => !!inst.start && (inst.start.direct || inst.start.state === 'asks' || inst.start.state === 'unsure');
/** The keys of the text bar (Esc, arrows, Enter…) need a terminal that is shown. */
export const startShut = (inst) => !!inst.start && !startDirect(inst);
/** A key pressed on the terminal behind the docked field: it is meant for the field (xterm must not have it). */
export function startKeydown(inst, e) {
  const S = inst.start;
  if (!S || S.bar || S.handing || startDirect(inst) || e.target === S.ta || e.metaKey || e.ctrlKey || e.altKey || e.target.closest?.('.term-start')) return;
  S.ta.focus({ preventScroll: true }); // the character itself follows the focus
  e.stopPropagation();
}
/** Terminal ⇄ Messages, or the bar came: the same text in the field that is there now. */
export function startModeChanged() {
  const S = ctx.term.start;
  if (!S || S.handing || S.bar === barOf(S.inst)) return;
  const text = textOf(S);
  const had = document.activeElement === S.ta;
  if (S.bar && (S.inst.att || []).length) return; // its files belong to the bar's text
  setText(S, '');
  S.bar = !S.bar;
  const el = S.bar ? $('termInput') : S.ta;
  setText(S, S.bar && el.value && text ? `${el.value}\n${text}` : text || el.value);
  keep(S);
  paint(S);
  if (had && S.bar) el.focus();
}

// ---------- what the server says ----------
/** The terminal is there (its id is known): the draft is filed under it. start: the state in the server's answer. */
export function startOpened(inst, start) {
  const S = inst.start;
  if (!S) return;
  const text = textOf(S);
  owned.delete(S.key);
  forget(S.key);
  S.key = idKey(inst.id);
  inst.startKey = null;
  keep(S, text);
  if (start) startReady(inst, start);
  else legacy(S);
}
/** "pty:ready", or the same state in an answer of open / attach. */
export function startReady(inst, st) {
  if (!inst || !st) return;
  inst.startSt = st;
  let S = inst.start;
  // a sleeping session on screen wakes: a field under its saved screen, in Terminal only (Messages has its own way)
  if (!S && st.state !== 'ready' && inst === ctx.term && inst.mode === 'terminal' && inst.id && !inst.ended && !inst.setup && !inst.holdKeys) {
    const had = inst.el.contains(document.activeElement);
    S = startInput(inst, { label: `Waking ${inst.agent === 'shell' ? 'the shell' : ctx.TERM_AGENT[inst.agent] || 'the session'}`, key: idKey(inst.id), docked: true, text: inst.draft && ctx.touchUI() ? inst.draft : '' });
    if (had) startFocus(inst);
  }
  if (!S || S.handing || S.state === 'ended') return;
  S.paste = !!st.paste;
  S.final = st.state === 'ready';
  if (S.final) {
    S.sure = st.sure !== false;
    return go(S);
  }
  if (S.state === 'failed') return;
  S.state = st.state;
  if (S.state !== 'starting') S.docked = true;
  paint(S);
  if (S.el.classList.contains('hidden') && onScreen(S) && !ctx.touchUI() && inst.mode === 'terminal') inst.t.focus();
}
/** A server from before 263 says nothing: judged here, from the terminal's own screen – and careful with questions. */
function legacy(S) {
  const { inst } = S;
  const asksRe = /(enter|return) to (confirm|select|continue)|trust (this|the) |do you trust|press (enter|return|any key)|\[y\/n\]|\(y\/n\)/i;
  S.legacy = setInterval(() => {
    if (inst.start !== S || inst.ended || S.final) return clearInterval(S.legacy);
    const b = inst.t.buffer.active;
    let tail = '';
    for (let i = Math.max(0, b.length - inst.t.rows); i < b.length; i++) tail += `${b.getLine(i)?.translateToString(true) || ''}\n`;
    const quiet = inst.outAt ? Date.now() - inst.outAt : 0;
    const paste = !!inst.t.modes?.bracketedPasteMode;
    if (asksRe.test(tail)) return void (S.state !== 'asks' && startReady(inst, { state: 'asks', paste }));
    if (paste && quiet >= 1200) return startReady(inst, { state: 'ready', sure: true, paste });
    if (quiet >= 3000 && tail.trim()) return startReady(inst, { state: 'ready', sure: false, paste });
    if (Date.now() - S.t0 > 30_000 && !S.final && S.state === 'starting') startReady(inst, { state: 'ready', sure: false, paste });
  }, 200);
}

// ---------- the hand-over ----------
function go(S, byUser = false) {
  if (S.handing || S.inst.start !== S) return;
  const { inst } = S;
  if (S.composing) return void (S.due = true); // a letter being composed is finished first
  S.due = false;
  const text = textOf(S);
  if (S.bar) {
    // the bar's field is the program's field on a phone: the text stays in it, a held Send goes out
    if (!S.armed) return done(S);
    if (!onScreen(S)) return void (S.due = true); // sent like any message of the bar once its window is shown
    done(S);
    return ctx.termSendNow();
  }
  if (!text) return done(S);
  if (!byUser && (!S.sure || (/\n/.test(text.trimEnd()) && !S.paste && !S.armed))) {
    Object.assign(S, { state: S.sure ? 'lines' : 'unsure', docked: true, armed: false }); // from here on Enter sends now
    keep(S);
    return paint(S);
  }
  hand(S, text, S.armed);
}
/** From here on the keys go to the terminal; until the text (and its Enter) is in, they wait in inst.holdKeys. */
async function hand(S, text, enter) {
  const { inst } = S;
  S.handing = true;
  const had = document.activeElement === S.ta || (onScreen(S) && document.activeElement === document.body);
  inst.holdKeys = [];
  S.el.classList.add('out');
  if (had && onScreen(S) && !ctx.touchUI()) inst.t.focus();
  const M = window.zbMsgOut;
  const w = startWrite(text, S.paste);
  const out = (S.out ||= M.create(text.trim(), enter ? [w, '\r'] : [w], [0, ENTER_GAP_MS], inst.mEntries));
  if (enter && out.writes.length === 1) out.writes.push('\r');
  const ack = window.ccs.ptyWriteAck;
  // a message (Enter) is in the server's log like one from Messages; a text that is only pasted is not a message yet
  const log = enter && inst.agent !== 'shell';
  await M.deliver(out, {
    write: (d, key, msg) => (ack ? ack(inst.id, d, key, log ? { ...msg, via: 'terminal' } : null) : (window.ccs.ptyWrite(inst.id, d), { ok: true })),
    wait: (ms) => new Promise((ok) => setTimeout(ok, ms)),
    alive: () => !inst.ended,
  });
  const keys = inst.holdKeys || [];
  inst.holdKeys = null;
  S.handing = false;
  if (out.state === 'sent' || out.next > 0) {
    done(S);
    if (out.state !== 'sent') toast(`✗ Enter was not sent – ${out.error}`, 'err');
    if (!inst.ended) for (const k of keys) window.ccs.ptyWrite(inst.id, k);
    return;
  }
  // nothing went in: the text is back in its field, with what was typed after it
  S.el.classList.remove('out');
  const more = keys.filter((k) => !/[\x00-\x1f\x7f]/.test(k)).join('');
  if (more) (S.ta.value = text + more), (S.out = null);
  Object.assign(S, { armed: false, docked: true, state: inst.ended ? 'ended' : 'failed', note: out.error });
  keep(S);
  paint(S);
  if (had) startFocus(inst);
}
/** "Paste now": the user decides – as it is, without Enter. */
function force(S) {
  const text = S.ta.value;
  if (S.final) return (S.armed = false), hand(S, text, false);
  window.ccs.ptyWrite(S.inst.id, startWrite(text, S.paste), true);
  S.ta.value = '';
  S.typed = false;
  keep(S, '');
  paint(S);
  S.inst.t.focus();
}
function done(S) {
  const { inst } = S;
  const had = document.activeElement === S.ta;
  drop(S);
  forget(S.key);
  if ((had || document.activeElement === document.body) && onScreen(S) && !ctx.touchUI() && inst.mode === 'terminal') inst.t.focus();
}
/** The layer goes; the draft is left as it is stored. */
function drop(S, now = false) {
  const { inst, el } = S;
  clearInterval(S.legacy);
  clearTimeout(S.showT);
  if (!inst.id) owned.delete(S.key);
  inst.start = null;
  const x = inst.el.querySelector('.xterm');
  if (x) x.style.transform = '';
  if (now || window.matchMedia('(prefers-reduced-motion: reduce)').matches) el.remove();
  else el.classList.add('out'), setTimeout(() => el.remove(), 220);
  if (inst === ctx.term) startBar(), ctx.updateTermBar();
}

// ---------- it did not work out ----------
/** The start failed: the layer makes room for the card, the text waits for Try again. → was there any? */
export function startFailed(inst) {
  const S = inst.start;
  if (!S) return false;
  const text = textOf(S);
  keep(S, text);
  drop(S, true);
  return !!text;
}
/** That session is open already: its window gets the text. */
export function startMoved(from, text, armed, to, start) {
  if (!text || !to) return;
  const S = startInput(to, { label: 'Opening the session', key: idKey(to.id), text, armed, docked: true });
  if (S) startOpened(to, start);
}
export const startTake = (inst) => {
  const S = inst.start;
  if (!S) return { text: '', armed: false };
  const r = { text: textOf(S), armed: S.armed };
  forget(S.key);
  drop(S, true);
  return r;
};
/** The process ended (or the connection to it): → true when a text waits here, so the window must stay. */
export function startExit(inst, info) {
  const S = inst.start;
  if (!S) return false;
  const text = textOf(S);
  if (!text || S.handing) return S.handing || (drop(S, true), false);
  Object.assign(S, { state: info?.lost ? 'lost' : 'ended', armed: false, docked: true });
  keep(S);
  paint(S);
  return true;
}
function again(S) {
  const { inst } = S;
  const text = textOf(S);
  const req = S.req || (inst.runId ? { kind: 'continue', ref: inst.runId } : null);
  if (!req) return;
  const armed = S.armed;
  drop(S, true);
  forget(S.key);
  store(startKeyOf(req.kind, req.ref, inst.dir), text);
  ctx.detachTab(`term:${inst.id}`, { record: false });
  if (inst.dir && inst.dir !== ctx.state.dir) ctx.setDir(inst.dir);
  ctx.openTerm(req.kind, req.ref, { again: true, armed });
}
/** The window of a terminal goes: the text stays for the next time it is opened, unless the session itself is over. */
export function startDispose(inst, { over = false } = {}) {
  const S = inst.start;
  if (S) keep(S), drop(S, true);
  if (over && inst.id) forget(idKey(inst.id));
}
/** A terminal comes on screen: a held Send of its bar that became due meanwhile goes out. */
export function startShown(inst) {
  const S = inst.start;
  if (!S) return;
  startModeChanged();
  paint(S);
  if (S.due) setTimeout(() => S.inst === ctx.term && go(S), 0);
}
/** The draft of a start that is under way on another page load: { text } for attach. */
export const startLeft = (id) => ctx.draftStore.get(idKey(id));
/** New output while the field is docked: the terminal's cursor may have moved. */
export const startOutput = (inst) => inst.start && (inst.start.docked || inst.start.direct) && lift(inst.start);
