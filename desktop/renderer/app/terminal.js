// Built-in xterm.js terminal management, themes, link provider, instance lifecycle, head rendering, and PTY attach/open.
import { ctx } from './ctx.js';
import { $, I, IS_MAC, OFFLINE_TEXT, fill, h, offline, paintCtx, tilde, toast } from './helpers.js';
import { oscLinks, registerTermLinks } from './term-links.js';
import { startArmed, startDirect, startDispose, startDraft, startFailed, startFocus, startInput, startInsert, startKeyOf, startKeydown, startLeft, startLook, startMoved, startOpened, startReady, startShown, startTake } from './start-input.js';

const kit = window.ccsTermKit;

// ---------- built-in terminal (xterm.js ⇄ node-pty in the main process) ----------
export let term = blankTerm(); // the terminal on screen (see newTermInst)
export function setTerm(v) {
  term = v;
}
const XTERM_THEME = {
  background: '#0b0d10',
  foreground: '#e6e8eb',
  cursor: '#3b82ff',
  cursorAccent: '#0b0d10',
  selectionBackground: 'rgba(59,130,255,0.32)',
  black: '#1c2027',
  red: '#f0605a',
  green: '#3fb950',
  yellow: '#e3b341',
  blue: '#5b8def',
  magenta: '#c678dd',
  cyan: '#4fb8c9',
  white: '#d0d4da',
  brightBlack: '#5d636e',
  brightRed: '#ff7b72',
  brightGreen: '#56d364',
  brightYellow: '#f0c75e',
  brightBlue: '#79a6ff',
  brightMagenta: '#d896ec',
  brightCyan: '#6fd3e2',
  brightWhite: '#ffffff',
  // a quiet thumb (xterm's default is the foreground at 20–50 %, a light bar on the dark terminal)
  scrollbarSliderBackground: 'rgba(255,255,255,0.13)',
  scrollbarSliderHoverBackground: 'rgba(255,255,255,0.26)',
  scrollbarSliderActiveBackground: 'rgba(255,255,255,0.34)',
};
const XTERM_THEME_LIGHT = {
  background: '#f8f9fb',
  foreground: '#17181c',
  cursor: '#2563eb',
  cursorAccent: '#ffffff',
  selectionBackground: 'rgba(37,99,235,0.22)',
  black: '#1f2328',
  red: '#cf222e',
  green: '#1a7f37',
  yellow: '#9a6700',
  blue: '#0969da',
  magenta: '#8250df',
  cyan: '#1b7c83',
  white: '#6e7781',
  brightBlack: '#57606a',
  brightRed: '#a40e26',
  brightGreen: '#116329',
  brightYellow: '#7d4e00',
  brightBlue: '#0550ae',
  brightMagenta: '#6639ba',
  brightCyan: '#0e606b',
  brightWhite: '#24292f',
  scrollbarSliderBackground: 'rgba(0,0,0,0.16)',
  scrollbarSliderHoverBackground: 'rgba(0,0,0,0.3)',
  scrollbarSliderActiveBackground: 'rgba(0,0,0,0.38)',
};
// 250: the terminal of a colour preset (styles/13-palettes.css) – background = its --term-bg; the ANSI hues stay, only
// the dim ones are lifted where the preset asks for it
const XTERM_PRESETS = {
  crimson: { ...XTERM_THEME, background: '#0b0304', foreground: '#f4e8e6', cursor: '#ff6166', cursorAccent: '#0b0304', selectionBackground: 'rgba(230,60,75,0.38)', black: '#2a1115', brightBlack: '#a08482' },
  contrast: { ...XTERM_THEME, background: '#000000', foreground: '#ffffff', cursor: '#ffffff', cursorAccent: '#000000', selectionBackground: 'rgba(120,170,255,0.5)', red: '#ff8f8a', green: '#6fe08c', yellow: '#f5cc5c', blue: '#8fb8ff', magenta: '#e0a6f2', cyan: '#7adbe8', white: '#e6e6e6', brightBlack: '#b0b0b0', brightRed: '#ffa8a3', brightGreen: '#8df0a4', brightYellow: '#ffdf85', brightBlue: '#adcaff', brightMagenta: '#edc2fa', brightCyan: '#9deaf4', scrollbarSliderBackground: 'rgba(255,255,255,0.35)', scrollbarSliderHoverBackground: 'rgba(255,255,255,0.5)', scrollbarSliderActiveBackground: 'rgba(255,255,255,0.6)' },
  slate: { ...XTERM_THEME, background: '#14171c', foreground: '#e9ecf1', cursorAccent: '#14171c', black: '#303540', brightBlack: '#8c95a4' },
};
function currentTermTheme() {
  const preset = XTERM_PRESETS[window.zbTheme?.get?.()];
  if (preset) return preset;
  return ctx.ux.getPref?.('termLight') && window.zbTheme?.effective?.() === 'light' ? XTERM_THEME_LIGHT : XTERM_THEME;
}
export function applyAllTermAppearance() {
  const fs = ctx.ux.getPref?.('termFontSize') || 12.5;
  const th = currentTermTheme();
  for (const inst of terms.values()) {
    if (!inst.t) continue;
    inst.t.options.fontSize = fs;
    inst.t.options.theme = th;
    startLook(inst);
    if (inst === term) fitInst(inst);
  }
}
function bumpTermFont(delta) {
  const cur = ctx.ux.getPref?.('termFontSize') || 12.5;
  const next = delta === 0 ? 12.5 : Math.max(10, Math.min(20, Math.round((cur + delta) * 2) / 2));
  ctx.ux.setPref?.('termFontSize', next);
  applyAllTermAppearance();
  toast(`Terminal font: ${next}px`, 'info', { ms: 1600 });
}
// One xterm per terminal window (021): every terminal tab has its own instance in #termBody (stacked; only the
// shown one is visible – the others keep their size, scrollback and stream). `term` points at the shown one (or at
// a blank one); the head, Terminal | Messages and the input bar are shared and redrawn from it on a switch.
export const terms = new Map(); // pty id -> instance
function blankTerm() {
  return { t: null, fit: null, el: null, id: null, ended: true, kind: null, runId: null, dir: null, agent: 'claude', head: null, stateText: '', stateTip: '', resumed: false, mode: 'terminal', msgs: null, mEntries: [], mNext: 0, mTimer: null, mSig: '', mFound: false, mOpenTools: new Set(), mWorking: false, mSentAt: 0, mSentLen: 0, mLastSent: 0, mAsks: [], mKey: null, mDeciding: new Set(), mText: false, mQ: null, mQAns: null, mQSent: null, mStopAt: 0, mOut: [] };
}
function newTermInst() {
  const inst = blankTerm();
  inst.ended = false;
  const el = h('div', { class: 'term-inst' });
  $('termBody').append(el);
  const t = new window.Terminal({ fontFamily: "ui-monospace, 'SF Mono', SFMono-Regular, Menlo, monospace", fontSize: ctx.ux.getPref?.('termFontSize') || 12.5, lineHeight: 1.15, cursorBlink: true, scrollback: 5000, theme: currentTermTheme(), macOptionIsMeta: true, linkHandler: oscLinks(inst, el) });
  const fit = new window.FitAddon.FitAddon();
  t.loadAddon(fit);
  // laid out before xterm measures its cells (a display:none parent gives it no size – a refit and a jump later)
  $('term').classList.remove('hidden');
  t.open(el);
  registerTermLinks(t, inst, el);
  // Right-click menu on terminal (Copy, Paste, Clear, Find, Font zoom)
  el.addEventListener('contextmenu', (ev) => {
    const sel = t.getSelection?.() || '';
    ctx.ctxMenu(ev, [
      ...(sel ? [[ctx.menuItem('Copy selection'), () => ctx.copyStr(sel)]] : []),
      [ctx.menuItem('Paste'), async () => {
        try {
          const txt = await navigator.clipboard.readText();
          if (txt && inst.id && !inst.ended) window.ccs.ptyWrite(inst.id, kit.pasteText(txt, !!t.modes?.bracketedPasteMode) || txt, startDirect(inst));
        } catch {
          toast('Paste with ⌘V / Ctrl+V', 'info');
        }
      }],
      [ctx.menuItem('Find in terminal', null, IS_MAC ? '⌘F' : 'Ctrl+F'), () => ctx.openFindBar('term')],
      [ctx.menuItem('Clear screen'), () => t.clear()],
      [ctx.menuItem('Zoom in', null, IS_MAC ? '⌘+' : 'Ctrl++'), () => bumpTermFont(1)],
      [ctx.menuItem('Zoom out', null, IS_MAC ? '⌘−' : 'Ctrl+-'), () => bumpTermFont(-1)],
      [ctx.menuItem('Reset font size', null, IS_MAC ? '⌘0' : 'Ctrl+0'), () => bumpTermFont(0)],
    ]);
  });
  // touch screens: a tap must not open the system keyboard over the terminal – typing goes through the bar
  if (ctx.touchUI()) el.querySelector('.xterm-helper-textarea')?.setAttribute('inputmode', 'none');
  // 263: keys typed while a start's text is going in (or the attach is on its way) wait for it – in order
  t.onData((d) => {
    if (inst.replaying) return;
    if (inst.holdKeys) return void inst.holdKeys.push(d);
    if (inst.id && !inst.ended) window.ccs.ptyWrite(inst.id, d, startDirect(inst));
  });
  el.addEventListener('keydown', (e) => startKeydown(inst, e), true);
  t.onResize(({ cols, rows }) => inst.id && !inst.ended && window.ccs.ptyResize(inst.id, cols, rows));
  // the window shortcuts (Cmd/Ctrl+1..9, Cmd+W, Cmd+K/P/F/,/+/−/0, Ctrl+Shift+C/V) are the app's, not the program's
  t.attachCustomKeyEventHandler((e) => {
    if (ctx.termDict && window.zbDictation.isShortcut(e)) {
      if (e.type === 'keydown' && inst === term && inst.id && !inst.ended) {
        e.preventDefault();
        window.zbDictation.toggle(ctx.termDict);
      }
      return false;
    }
    // Ctrl+` – Terminal ⇄ Messages (the app's, not the program's)
    if (ctx.isModeKey(e)) {
      if (e.type === 'keydown' && inst === term) (e.preventDefault(), ctx.toggleTermMode());
      return false;
    }
    const mod = IS_MAC ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
    if (e.type === 'keydown' && mod && !e.altKey) {
      const k = e.key.toLowerCase();
      if (k === 'k' || k === 'p' || k === ',' || k === 'f') return false; // let global handler open Palette / Quick Open / Settings / Find
      if (k === 'j' && IS_MAC) return false; // 210 e2: ⌘J – the Assistant's panel (Ctrl+J stays the terminal's newline elsewhere) // let global handler open Palette / Quick Open / Settings / Find
      if (e.shiftKey && (k === 't' || k === '[' || k === ']')) return false;
      if (k === '=' || k === '+') return (e.preventDefault(), bumpTermFont(1), false);
      if (k === '-') return (e.preventDefault(), bumpTermFont(-1), false);
      if (k === '0') return (e.preventDefault(), bumpTermFont(0), false);
    }
    // Linux / Windows browsers: Ctrl+Shift+C copy, Ctrl+Shift+V paste
    if (!IS_MAC && e.type === 'keydown' && e.ctrlKey && e.shiftKey && !e.altKey) {
      const k = e.key.toLowerCase();
      if (k === 'c' && t.hasSelection?.()) {
        e.preventDefault();
        ctx.copyStr(t.getSelection());
        return false;
      }
      if (k === 'v') return false;
    }
    return !ctx.tabShortcut(e) && !ctx.projShortcut(e) && !ctx.decisionsShortcut(e); // 229: Option/Alt+1..9 – a project (palette.js catches it first); 230: ⌘D (decisions.js)
  });
  // fit only while shown: a hidden window would resize its PTY to nothing; debounced – one fit after a keyboard /
  // window animation, not one per frame (each is a resize of the program's screen)
  // A column being dragged: no fit until it is released (dragGrip fits once then)
  new ResizeObserver(() => !ctx.layoutDragging && termFitSoon(inst)).observe(el);
  Object.assign(inst, { t, fit, el });
  return inst;
}
export function termFitSoon(inst) {
  if (!inst) return;
  clearTimeout(inst.fitT);
  inst.fitT = setTimeout(() => inst === term && !ctx.layoutDragging && fitInst(inst), 60);
}
export function fitInst(inst) {
  if (!inst?.fit || $('term').classList.contains('hidden') || !inst.el.offsetWidth) return;
  const b = inst.t.buffer.active;
  const atBottom = b.viewportY >= b.baseY; // the bottom stays the bottom after the resize
  try {
    inst.fit.fit();
  } catch {}
  if (atBottom) inst.t.scrollToBottom();
}
export function disposeTerm(pty, { kill = false } = {}) {
  const inst = terms.get(pty);
  if (!inst) return;
  terms.delete(pty);
  clearTimeout(inst.mTimer);
  startDispose(inst, { over: kill || !!ctx.userEndingPtys?.has(pty) || (inst.ended && !inst.lost) });
  if (inst === term && ctx.termDict) window.zbDictation.cancelFor(ctx.termDict); // nothing left to paste into
  if (!inst.ended && inst.id) {
    if (kill) window.ccs.ptyKill(inst.id);
    else window.ccs.ptyDetach?.(inst.id); // detach only – ending a session goes through endPtySession
  }
  try {
    inst.t.dispose();
  } catch {}
  inst.el.remove();
  if (term === inst) term = blankTerm();
}
/** Puts an instance on screen: the head, the mode and the bar follow it. */
function useTerm(inst) {
  // the field and its images belong to one terminal (a path uploaded for one session is not for another)
  if (term !== inst) {
    // the head and its Listening… bar are shared – another terminal on screen ends this one's dictation
    if (ctx.termDict && window.zbDictation.phaseOf(ctx.termDict)) {
      window.zbDictation.cancelFor(ctx.termDict);
      toast('Dictation cancelled – another terminal is on screen', 'info');
    }
    if (term.id || term.start || term.startKey) term.draft = $('termInput').value;
    $('termInput').value = inst.draft || ''; // its height: updateTermBar, once the bar is laid out
  }
  term = inst;
  ctx.renderTermAtt();
  for (const c of $('termBody').children) c.classList.toggle('on', c === inst.el);
  $('term').classList.remove('hidden');
  $('term').classList.toggle('ended', !!inst.ended);
  ctx.syncSessionOpen();
  paintTermHead();
  fitInst(inst);
  startShown(inst);
}
export function paintTermHead() {
  const hd = term.head;
  // the session's own title first (the same as its tab – "Shell · 14:32" tells two shells apart), the agent
  // after it when the title does not say it; the folder only in the tooltip (it pushed the title out)
  const who = TERM_AGENT[term.agent] || 'Claude Code';
  // started by an agent over MCP – the same label as in Active
  const origin = term.runId ? (ctx.state.act?.active || []).find((a) => a.runId === term.runId && a.dir === term.dir)?.origin : null;
  // the title without the technical "(continued)" – a continued session gets a small mark with a tooltip instead
  const title = ctx.plainTitle(hd?.title);
  // 063 G: the agent as the avatar in front (like the chat's head) instead of " · Claude Code" after the title
  if (hd) ctx.convTitle($('termTitle'), term.agent in ctx.AGENT_FULL ? term.agent : 'claude', title || who, [term.resumed ? h('span', { class: 'tt-resumed', title: 'Continued from the history – the same session' }, I('refresh', 12)) : null, ctx.originTag(origin, 'small')]);
  else fill($('termTitle'), 'Terminal');
  if (hd && ctx.isAsstTerm()) {
    // 223: the Assistant, with its ✨ – as in its tab
    ctx.convTitle($('termTitle'), term.agent in ctx.AGENT_FULL ? term.agent : 'claude', 'Assistant', [ctx.asstAgentTag(term.agent)]);
    $('termTitle').querySelector('.agent-tag')?.replaceChildren(I('sparkle', 13));
  }
  $('termTitle').title = hd ? `${title || who}\n${who} · ${tilde(hd.cwd)}${term.stateTip ? `\n${term.stateTip}` : ''}` : '';
  paintTermState();
  $('termMore').classList.toggle('hidden', !termMenuItems().length);
}
/** the head's state in plain words – a transient text (starting…, ended…) first, else the live state from Active. */
export function paintTermState() {
  const row = term.id ? ctx.liveRow({ type: 'term', pty: term.id }) : null;
  // from the same tasks as the cards (endless ones – cron, a persistent Monitor – are not "running")
  const actTasks = (term.mBg || []).filter((s) => ctx.bgActive(s) && !s.endless);
  const runShells = actTasks.filter(ctx.isShell).length; // 133
  const runSubs = actTasks.length - runShells;
  const subTxt = `${runSubs ? ` · ${runSubs} subagent${runSubs === 1 ? '' : 's'}` : ''}${runShells ? ` · ${runShells} in background` : ''}`;
  $('termState').textContent = term.stateText || (term.ended || !row || term.start ? '' : `${ctx.HEAD_STATE[row.state] || ctx.STATE_TXT[row.state] || ''}${term.mModel ? ` · ${term.mModel}` : ''}${subTxt}`);
  $('termState').title = !term.stateText && row?.state === 'sleeping' ? ctx.SLEEP_TIP : term.stateTip || '';
  paintCtx($('termCtx'), term.id && term.mode === 'messages' && !term.ended && !term.mText ? term.mCtx : null); // 211
}
export function setTermState(text, inst = term) {
  inst.stateText = text;
  if (inst === term) paintTermState();
}
/** the head's "⋯" menu – Find, Clear, Rename and End session. */
export function termMenuItems() {
  if (!term.id || term.ended) return [];
  const items = [
    [menuLabel('search', 'Find…'), () => ctx.openFindBar('term')],
    ...(term.mode === 'terminal' && term.t ? [[menuLabel('trash', 'Clear screen'), () => term.t?.clear()]] : []),
  ];
  const markItem = ctx.markUnreadItem({ type: 'term', pty: term.id, dir: term.dir, runId: term.runId }, menuLabel); // 183
  if (markItem) items.push(markItem);
  const br = ctx.branchItem({ type: 'term', pty: term.id, dir: term.dir, runId: term.runId }, menuLabel); // 185
  if (br) items.push(br);
  if (ctx.isAsstTerm()) items.push([menuLabel('plus', 'New conversation'), () => ctx.openAssistant({ fresh: true })], [menuLabel('sparkle', 'New conversation with…'), () => window.zbAssistant.pick()], [menuLabel('close', 'End session'), endTerm]); // 223: no name of its own
  else if (term.runId) {
    const tg = { dir: term.dir, ref: term.runId, title: ctx.plainTitle(term.head?.title) };
    items.push([menuLabel('edit', 'Rename'), () => ctx.renameDlg(tg)]);
    items.push([menuLabel('close', term.agent === 'shell' ? 'End shell' : 'End session'), endTerm]);
  }
  return items;
}
export const menuLabel = (icon, text) => h('span', { class: 'mi-title' }, I(icon, 14), text);
export function hideTerm() {
  if (ctx.subV.src?.kind === 'pty') ctx.closeSub();
  clearTimeout(term.mTimer);
  if (term.id || term.start) term.draft = $('termInput').value;
  if (term.id) ctx.draftStore.set(`term:${term.id}`, term.draft);
  $('termWake')?.classList.add('hidden');
  term = blankTerm();
  ctx.syncAssistantTerm(); // 223
  $('term').classList.add('hidden');
  ctx.syncSessionOpen();
}
const liveTerm = () => !!term.id && !term.ended;
/** Kept output into xterm – its answers to queries in that output (cursor position…) must not reach the PTY. */
function replayTerm(inst, text, done = null) {
  if (!text) return done?.();
  inst.replaying = true;
  inst.t.write(text, () => {
    inst.replaying = false;
    done?.();
  });
}
export const TERM_AGENT = { claude: 'Claude Code', hermes: 'Hermes Agent', antigravity: 'Google Antigravity', codex: 'OpenAI Codex', shell: 'Shell' };
function showTermInfo(inst, r, kind) {
  Object.assign(inst, { id: r.id, ended: false, kind: r.kind, msgs: r.messages || null, runId: r.runId || null, dir: r.dir || inst.dir || ctx.state.dir, agent: r.agent || 'claude', head: { cwd: r.cwd, title: r.title } });
  const k = kind || r.kind;
  // a session's head says its live state (working / waiting for you / idle – paintTermState); what happens to it
  // when it ends goes to the tooltip.
  const shell = inst.agent === 'shell';
  inst.resumed = k === 'continue' || k === 'resume' || /\(continued\)\s*$/.test(r.title || '');
  const sess = k === 'attach' || k === 'continue' || k === 'resume' || k === 'session' || k === 'branch' || k === 'pr-review';
  inst.stateText = ''; // 243: "saves → returns here automatically" was the With Claude sessions' line – they are gone
  inst.stateTip = !sess ? '' : shell ? (k === 'continue' ? 'Continued – a new shell under the saved output. Kept in the history, not summarized.' : 'Kept in the history, not summarized.') : 'Summarized in the history when it ends – can be continued later.';
  if (inst === term) paintTermHead();
}
/** A new terminal (New session, Continue, Open session, add / improve with Claude) – in a new window (tab). */
const termOpening = new Set(); // kind:ref of terminals being opened – a double click (Continue, o) opens one
export async function openTerm(kind, ref, { again = false, armed = false } = {}) {
  const setup = kind === 'agent-install' || kind === 'agent-login' || kind === 'agent-connect'; // no project needed
  // 223: a conversation of the Assistant resumes through the Inbox (its folder is not the selected project)
  if ((kind === 'continue' || kind === 'takeover') && window.zbAssistant?.isDir(ctx.curTab()?.dir)) return ctx.openAssistant({ chatId: ref });
  if (!ctx.state.dir && !setup) return;
  if (offline()) return toast(OFFLINE_TEXT, 'warn');
  const once = `${kind}:${ref ?? ''}:${ctx.state.dir || ''}`;
  if (termOpening.has(once) && !again) return;
  termOpening.add(once);
  setTimeout(() => termOpening.delete(once), 1500);
  if (!window.Terminal) return toast('✗ the terminal is not available here (xterm.js is not installed on the server)', 'err');
  const dir = ctx.state.dir || '';
  const back = ctx.curTab();
  ctx.leaveWindow(back);
  $('main').classList.add('hidden'); // the terminal takes the whole window before its size goes to the PTY
  // the window is there at once (entrance + "Starting Claude Code…"); the bar and the mode are settled before
  // the size is measured, so the PTY starts with its final size (no resize right after the start, no jump)
  const inst = newTermInst();
  inst.dir = dir;
  // (108 e2: "external" – ext-<agent>-<id>, a conversation started outside domek.sh continued in Terminal)
  inst.agent = kind === 'session' ? ref : kind === 'external' ? ctx.agentOrShell(String(ref).split('-')[1]) : setup ? 'shell' : 'claude';
  if (setup) (inst.setup = ref), (inst.setupKind = kind);
  inst.justOpened = true;
  const startKey = startKeyOf(kind, ref, dir);
  const left = setup ? '' : startDraft(startKey); // 263: typed in a start of the same kind that failed
  if (left && ctx.touchUI()) inst.draft = left;
  useTerm(inst);
  ctx.setTermMode('terminal');
  fitInst(inst);
  ctx.enterAnim($('term'));
  const label = startLabel(kind, ref);
  if (setup) termLoading(inst, label);
  else startInput(inst, { label, key: startKey, text: left, armed, req: { kind, ref } }), startFocus(inst); // typed in from the first frame
  setTermState('starting…', inst);
  let r;
  try {
    r = await window.ccs.ptyOpen(dir, kind, ref, { cols: inst.t.cols, rows: inst.t.rows });
  } catch (e) {
    r = { ok: false, error: e.message };
  }
  if (!r?.ok) return termFail(inst, label, r?.error || 'could not start', { retry: (o) => openTerm(kind, ref, { again: true, ...o }), back, missing: r?.missing });
  // that session is open already (one engine per session) and this page shows it – its window, not a copy
  if (r.reused && terms.has(r.id)) {
    termLoaded(inst, true);
    const typed = startTake(inst);
    try {
      inst.t.dispose();
    } catch {}
    inst.el.remove();
    const tab = attachTerm(r.id);
    startMoved(inst, typed.text, typed.armed, terms.get(r.id), r.start);
    return tab;
  }
  // the skeleton stays until the program's first output (onPtyData) – a kept buffer counts as output
  replayTerm(inst, r.buffer, () => termHasText(inst) && termLoaded(inst));
  terms.set(r.id, inst);
  showTermInfo(inst, r, kind);
  startOpened(inst, r.start);
  // the start view – the one picked last, else the phone Messages, the Mac Terminal
  if (term === inst && (kind === 'session' || kind === 'branch' || kind === 'pr-review')) ctx.setTermMode(ctx.pickTermMode());
  // a program that prints nothing for a while: its (empty) screen rather than a skeleton forever
  if (inst.load) inst.loadT = setTimeout(() => termLoaded(inst), 4000);
  ctx.openTab({ type: 'term', pty: r.id, dir: dir || null, runId: inst.runId, agent: inst.agent, title: r.title });
  if (kind === 'session' || kind === 'branch' || kind === 'pr-review' || kind === 'continue' || kind === 'external') ctx.refresh();
}
const START_LABEL = { claude: 'Starting Claude Code', hermes: 'Starting Hermes', antigravity: 'Starting Antigravity', codex: 'Starting Codex', shell: 'Opening shell' };
function startLabel(kind, ref) {
  if (kind === 'agent-install') return `Starting the ${ctx.AGENT_NAMES[ref] || ref} installer`;
  if (kind === 'agent-login') return `Opening ${ctx.AGENT_NAMES[ref] || ref} sign-in`;
  if (kind === 'agent-connect') return `Connecting domek.sh tools to ${ctx.AGENT_NAMES[ref] || ref}`;
  if (kind === 'session') return START_LABEL[ref] || 'Starting the session';
  if (kind === 'continue' || kind === 'resume' || kind === 'external') return 'Resuming the session';
  if (kind === 'branch') return 'Branching the session';
  if (kind === 'pr-review') return `Starting the review of #${ref}`; // 220
  if (kind === 'takeover') return 'Taking over the session';
  return 'Starting Claude Code'; // add / improve an automation with Claude
}
/** Over a terminal whose program has not printed yet: skeleton lines and the label with the waiting dots. */
function termLoading(inst, label) {
  termLoaded(inst, true);
  inst.load = h(
    'div',
    { class: 'term-load', role: 'status', 'aria-label': `${label}…` },
    h('div', { class: 'term-load-lbl' }, h('span', { class: 'dots' }, h('i'), h('i'), h('i')), `${label}…`),
    [1, 2, 3, 4, 5].map((n) => h('div', { class: `sk w${n}` })),
  );
  inst.el.append(inst.load);
}
/** Something readable on the terminal's screen (not only cursor / mode sequences). */
export function termHasText(inst) {
  const b = inst.t?.buffer.active;
  if (!b) return false;
  for (let i = 0; i < b.length; i++) if (b.getLine(i)?.translateToString(true).trim()) return true;
  return false;
}
/** The first output is on screen (or the wait is over): the skeleton fades away. */
export function termLoaded(inst, now = false) {
  clearTimeout(inst.loadT);
  const el = inst.load;
  if (!el) return;
  inst.load = null;
  if (now || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return el.remove();
  el.classList.add('out');
  setTimeout(() => el.remove(), 220);
}
/** A start that failed: a card in the window – Try again (same request) or Close (back to where it came from). */
function termFail(inst, label, error, { retry, back, missing = null }) {
  inst.ended = true;
  termLoaded(inst, true);
  const armed = !!inst.start?.armed;
  const kept = startFailed(inst); // 263
  setTermState('did not start', inst);
  const drop = () => {
    inst.failed = null;
    try {
      inst.t.dispose();
    } catch {}
    inst.el.remove();
    if (term === inst) hideTerm();
  };
  const close = () => {
    drop();
    if (ctx.tabs.active === back?.key) ctx.showWindow(back);
  };
  inst.failed = { drop, close };
  const who = label.replace(/^(Starting|Opening|Resuming) /, '');
  // another window was opened meanwhile: nothing on screen to put the card in
  if (term !== inst) return drop(), toast(`✗ could not start ${who}: ${error}${kept ? ' – your text is kept for the next start' : ''}`, 'err');
  const again = h('button', { class: 'btn primary term-retry', onclick: () => (drop(), retry({ armed })) }, 'Try again');
  inst.el.append(
    h(
      'div',
      { class: 'term-fail', role: 'alert' },
      h(
        'div',
        { class: 'term-fail-box' },
        h('b', {}, I('error'), `Could not start ${who.startsWith('the ') ? who : who.replace(/^shell$/, 'the shell')}`),
        h('pre', { class: 'term-fail-msg' }, String(error)),
        kept ? h('div', { class: 'term-fail-kept' }, 'Your text is kept – Try again brings it back.') : null,
        h('div', { class: 'term-fail-acts' }, h('button', { class: 'btn term-fail-close', onclick: close }, 'Close'), missing ? h('button', { class: 'btn primary term-install', onclick: () => ctx.agentsDlg() }, I('download', 14), `Install ${ctx.AGENT_NAMES[missing] || missing}…`) : null, again),
      ),
    ),
  );
  if (term === inst) {
    $('term').classList.add('ended');
    ctx.updateTermBar();
    if (!ctx.touchUI()) again.focus();
  }
}
/** Back to a live terminal (by its PTY id): its window when it is open, else a new window attached to it. */
export function attachTerm(id, extra = {}) {
  if (!id || !window.ccs.ptyAttach) return;
  const row = ctx.state.act?.active?.find((a) => a.type === 'term' && a.pty === id);
  return ctx.openTab({ type: 'term', pty: id, dir: row?.dir || ctx.state.dir, runId: row?.runId || null, agent: row?.agent, title: row?.title, ...extra });
}
/** The terminal tab goes on screen: its instance, or – after a reload / from the history – a new one attached. */
export async function showTerm(t) {
  if (ctx.subV.src?.kind === 'pty' && ctx.subV.src.id !== t.pty) ctx.closeSub(); // another terminal's subagent
  // 166: a window whose connection to the terminal was lost (a restart of serve) is attached again – the session
  // usually lives on there (adopted under the same id); kept as it was, it stayed dead and End session went nowhere
  if (terms.get(t.pty)?.lost) disposeTerm(t.pty);
  const have = terms.get(t.pty);
  const anim = (t.enter || ctx.isPhone()) && !have?.justOpened;
  t.enter = false;
  if (have) {
    have.justOpened = false;
    // back on screen – a sleeping session wakes with visible feedback
    const isSleeping = !have.ended && ctx.liveRow({ type: 'term', pty: t.pty })?.state === 'sleeping';
    if (isSleeping) {
      window.ccs.ptyWatch?.(t.pty);
      setTermState('Waking up…', have);
      $('termWake')?.classList.remove('hidden');
      clearTimeout(have.wakeT);
      have.wakeT = setTimeout(() => {
        if (have.stateText === 'Waking up…') setTermState('', have);
        if (term === have) $('termWake')?.classList.add('hidden');
      }, 4500);
    }
    useTerm(have);
    if (!have.start && have.startSt && have.startSt.state !== 'ready') startReady(have, have.startSt);
    // 221: attached while another window was on screen – its view was never picked
    ctx.setTermMode(t.mode || (have.modeDue ? ctx.pickTermMode() : have.mode) || 'terminal');
    have.modeDue = false;
    if (anim) ctx.enterAnim($('term'));
    return ctx.focusTerm();
  }
  if (!window.Terminal) {
    toast('✗ the terminal is not available here', 'err');
    return ctx.detachTab(t.key, { record: false });
  }
  const inst = newTermInst();
  inst.id = t.pty;
  inst.dir = t.dir;
  inst.agent = t.agent || 'claude';
  // live output that comes while the attach is on its way waits until the kept buffer is on screen (no double lines)
  inst.pend = [];
  inst.holdKeys = [];
  if (ctx.restoredDrafts.has(t.key)) {
    inst.draft = ctx.restoredDrafts.get(t.key); // back from a reload – useTerm puts it in the field
    ctx.restoredDrafts.delete(t.key);
  }
  inst.draft ||= ctx.draftStore.get(t.key);
  terms.set(t.pty, inst);
  useTerm(inst);
  // 253: whose session this is, before the server answers
  const row = ctx.liveRow({ type: 'term', pty: t.pty });
  const name = ctx.isAsstTerm() ? 'Assistant' : ctx.plainTitle(t.title || row?.title);
  if (name) ctx.convTitle($('termTitle'), ctx.agentOrShell(t.agent || row?.agent), name);
  ctx.setTermMode('terminal');
  fitInst(inst);
  if (anim) ctx.enterAnim($('term'));
  termLoading(inst, 'Connecting');
  setTermState('connecting…', inst);
  let r;
  try {
    r = await window.ccs.ptyAttach(t.pty, { cols: inst.t.cols, rows: inst.t.rows });
  } catch (e) {
    r = { ok: false, error: e.message };
  }
  const pend = inst.pend || [];
  const keys = inst.holdKeys || [];
  inst.pend = null;
  inst.holdKeys = null;
  if (!r?.ok) {
    inst.ended = true;
    if (offline()) {
      inst.lost = true;
      setTermState('offline – reconnects when back', inst);
      if (term === inst) {
        $('term').classList.add('ended');
        ctx.paintTermHead();
        ctx.updateTermBar();
      }
      return;
    }
    // ended meanwhile: drop the dead tab cleanly (no ghost tab or unsolicited run tab)
    ctx.detachTab(t.key, { record: false });
    ctx.refresh();
    return;
  }
  replayTerm(inst, (r.buffer || '') + pend.join(''), () => termLoaded(inst));
  showTermInfo(inst, r, 'attach');
  // 263: it still starts (or wakes), or a text typed in its start was left here by a reload
  const left = startLeft(t.pty);
  const starts = r.start ? r.start.state !== 'ready' : !!r.sleeping;
  inst.startSt = r.start || null;
  if (left || (starts && term === inst && ctx.pickTermMode() === 'terminal')) {
    const name = r.sleeping ? `Waking ${inst.agent === 'shell' ? 'the shell' : TERM_AGENT[inst.agent]}` : starts ? START_LABEL[inst.agent] || 'Starting the session' : 'Opening the session';
    const seen = /\S/.test(String(r.buffer || '').replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-9;?<>=]*[ -/]*[@-~]|\x1b./g, ''));
    startInput(inst, { label: name, key: `start:${t.pty}`, text: left, docked: seen, armed: starts && startArmed(t.pty) });
    startOpened(inst, r.start);
  }
  if (keys.length && !startInsert(inst, keys.filter((k) => !/[\x00-\x1f\x7f]/.test(k)).join(''))) for (const k of keys) window.ccs.ptyWrite(inst.id, k);
  ctx.retitleTab(t, r.title, r.agent);
  if (!t.runId && r.runId) t.runId = r.runId;
  if (term === inst) {
    ctx.setTermMode(ctx.pickTermMode());
    ctx.focusTerm();
  } else inst.modeDue = true;
}
function endTerm() {
  if (!term.id) return;
  if (!liveTerm() && !term.lost) return;
  ctx.endSessionTarget(
    { type: 'term', pty: term.id, dir: term.dir, runId: term.runId, agent: term.agent, title: term.head?.title },
    { ask: true },
  );
}
