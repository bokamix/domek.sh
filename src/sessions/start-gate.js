// 263: when does a program that was just started (a new session, or a sleeping one that wakes) read its input? Until then
// terminal.js keeps everything typed for it (s.queue); here is the one place that decides, and that lets the queue go.
//
// The agent starts under the user's login shell (shellLaunch), which may take 10 s and more and may print something on
// the way, so neither "it printed and went quiet" nor a time limit says that the agent is there. What does:
//   · it turned bracketed paste on (\x1b[?2004h) – Claude Code, Codex, agy, Hermes, zsh, bash ≥ 5.1 at their prompt;
//   · its terminal is in raw mode (stty) and the process is not the login shell any more (ps) – any other TUI, bash 3.2;
//   · its own sign of life: Hermes's session (its watcher's ready()), a hook of claude's turn.
// A question on the screen at the start (trust this folder, a sign-in, a permission) holds the queue however long it is
// open: a kept Enter would answer it.
import { execFile } from 'node:child_process';
import path from 'node:path';
import { pendingRequests } from '../guards/approve.js';

export const START_TIMES = {
  tickMs: 150,
  probeMs: 600, // how often stty / ps are asked, only while bracketed paste is not on
  quietMs: 1200, // it reads input and its screen settled for this long
  shellQuietMs: 300,
  upQuietMs: 500, // its own sign of life
  silentQuietMs: 3000, // it reads input and has printed nothing at all
  busyMs: 6000, // it reads input but never stops drawing (a spinner, a clock)
  plainMs: 3000, // a program that reads whole lines (never raw), after its last output
  rcMs: 20_000, // the login shell printed something and is quiet since: it may ask something itself
  silentMs: 30_000, // nothing printed at all
  maxMs: 120_000,
};

const PASTE_MODE = /\x1b\[\?(?:\d+;)*2004(?:;\d+)*([hl])/g;
/** Bracketed paste after this output: on / off, or `was` when it does not say. */
export function pasteModeAfter(was, out) {
  let on = was;
  for (const m of String(out).matchAll(PASTE_MODE)) on = m[1] === 'h';
  return on;
}

const bare = (raw) =>
  String(raw || '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-9;?<>=]*[ -/]*[@-~]/g, '')
    .replace(/\x1b[()][0-9A-Za-z]|\x1b./g, '')
    .replace(/[\s\x00-\x1f]/g, '')
    .toLowerCase();
const PICKER = /[❯›▸](?:\d+[.)]|\[|[◯◉○●☐☑]|yes|no)/;
const PICKER_FOOT = /(?:enter|return)to(?:confirm|select|continue|choose|submit)/g;
const PLAIN_ASK = /(?:\[y\/n\]|\(y\/n\)|\(yes\/no\)|press(?:enter|return|anykey)(?:tocontinue)?)[^a-z0-9]{0,8}$/;
/** Does an agent's screen end with a question that keys would answer (a list with a pointer, [y/n], "Press Enter")? */
export function startQuestionOpen(raw) {
  const t = bare(String(raw || '').slice(-12_000));
  if (PLAIN_ASK.test(t)) return true;
  let end = -1;
  let from = 0;
  for (const m of t.matchAll(PICKER_FOOT)) (end = m.index + m[0].length), (from = m.index);
  return end >= 0 && t.length - end < 120 && PICKER.test(t.slice(Math.max(0, from - 1500), from));
}

/**
 * One look at a starting program. st: { now, t0, outAt, reads, readsAt, up, shell, lineEdit, probe } – probe: { raw, own,
 * ownAt } (own: the process is the program itself, not the login shell), 'none' = it cannot be asked here, null = not yet.
 * → 'ready' · 'wait' · 'unsure' (wait on, but show the terminal: it may never read, or the shell itself asks) ·
 *   'plain' (a program that reads whole lines) · 'late' (nothing helped: what is kept goes in without its Enter)
 */
export function judgeStart(st, T = START_TIMES) {
  const p = st.probe && st.probe !== 'none' ? st.probe : null;
  const quiet = st.outAt ? st.now - st.outAt : 0;
  const calm = st.up ? T.upQuietMs : st.shell ? T.shellQuietMs : T.quietMs;
  if (st.reads) {
    if (st.outAt ? quiet >= calm : st.now - st.readsAt >= T.silentQuietMs) return 'ready';
    return st.now - st.readsAt >= T.busyMs ? 'ready' : 'wait';
  }
  if (st.probe === 'none' && st.outAt && quiet >= calm) return 'ready'; // nothing to ask (Windows): as before 263
  if (p && st.outAt && quiet >= T.plainMs && (st.shell ? !st.lineEdit : p.own)) return 'plain';
  if (st.now - st.t0 >= T.maxMs) return p?.own ? 'plain' : 'late';
  if (st.outAt ? quiet >= T.rcMs : st.now - Math.max(st.t0, p?.ownAt || 0) >= T.silentMs) return 'unsure';
  return 'wait';
}

const run = (file, args) =>
  new Promise((ok) => {
    try {
      execFile(file, args, { timeout: 3000 }, (e, out) => ok(e ? null : String(out))).unref?.();
    } catch {
      ok(null);
    }
  });
/** The terminal of a process: raw (its input is not read line by line) and the name of the program → or null. */
export async function probeTty({ tty, pid }) {
  if (!tty || !pid || process.platform === 'win32') return null;
  const [mode, name] = await Promise.all([run('stty', [process.platform === 'darwin' ? '-f' : '-F', tty, '-a']), run('ps', ['-o', 'comm=', '-p', String(pid)])]);
  return mode == null || !name ? null : { raw: /(^|\s)-icanon\b/.test(mode), name: name.trim() };
}

const base = (p) => path.basename(String(p || '')).replace(/^-/, '');
const LINE_EDIT = /^(zsh|bash|fish|ksh)$/;

/**
 * deps: broadcast(s, ch, ...) · trustOpen(s) · up(s) · sendKeys(s, keys, gap) · took(s) · flushed(s). opts: START_TIMES
 * and `probe` (tests).
 */
export function createStartGate({ broadcast, trustOpen, up, sendKeys, took, flushed, times = {}, probe = probeTty }) {
  const T = { ...START_TIMES, ...times };

  /** What the pages know of a start: { state: 'starting' | 'asks' | 'unsure' | 'ready', sure, paste } (attach has it too). */
  const view = (s) => {
    const state = s.sleeping ? 'starting' : s.waking ? s.gate?.shown || 'starting' : 'ready';
    return { state, sure: state === 'ready' && s.gate?.sure !== false, paste: !!s.pasteMode };
  };
  const tell = (s) => broadcast(s, 'pty:ready', s.id, view(s));
  function show(s, shown) {
    if (s.gate.shown === shown) return;
    s.gate.shown = shown;
    tell(s);
  }

  /** A question at the start: looked at again only when the output grew. */
  function asks(s) {
    if (trustOpen(s)) return true;
    if (s.info.agent === 'shell') return false;
    const g = s.gate;
    if (s.info.approvals && Date.now() - (g.approvalsAt || 0) >= T.probeMs) Object.assign(g, { approvalsAt: Date.now(), approval: pendingRequests(s.info.approvals).length > 0 });
    if (g.approval) return true;
    if (g.askAt !== s.total) {
      const out = s.total - s.procFrom;
      Object.assign(g, { askAt: s.total, ask: out > 0 && startQuestionOpen(s.buf.slice(-Math.min(out, 12_000))) });
    }
    return g.ask;
  }

  async function look(s, g) {
    if (g.busy || s.pasteMode || g.probe === 'none' || Date.now() - (g.lookedAt || 0) < T.probeMs) return;
    Object.assign(g, { busy: true, lookedAt: Date.now() });
    const r = await Promise.resolve(probe({ tty: s.info.tty, pid: s.info.pid })).catch(() => null);
    g.busy = false;
    if (!r) return void (++g.misses >= 3 && !g.probe && (g.probe = 'none'));
    const own = s.info.agent === 'shell' || !g.shell || base(r.name) !== g.shell;
    g.probe = { raw: r.raw, own, ownAt: own ? g.probe?.ownAt || Date.now() : 0 };
  }

  /** From now on what comes for s is kept (s.waking) until its program reads it. fresh: a new session, not one that wakes. */
  function hold(s, { fresh = false } = {}) {
    clearInterval(s.readyTick);
    const proc = s.proc;
    // shell: the login shell in front of the agent (null: the agent is started without one)
    const g = { t0: Date.now(), shown: 'starting', misses: 0, readsAt: 0, probe: s.info.tty ? null : 'none', shell: s.viaShell ? base(s.viaShell) : null };
    const lineEdit = LINE_EDIT.test(base(s.launched)) || (base(s.launched) === 'sh' && process.platform === 'darwin');
    Object.assign(s, { waking: true, fresh, gate: g });
    s.readyTick = setInterval(() => {
      if (s.ended || !s.proc || s.proc !== proc || s.gate !== g) return clearInterval(s.readyTick);
      if (asks(s)) return show(s, 'asks');
      if (g.shown === 'asks') show(s, 'starting');
      look(s, g);
      let alive = false;
      try {
        alive = !!up(s);
      } catch {}
      const now = Date.now();
      const reads = !!(s.pasteMode || alive || (g.probe?.raw && g.probe.own));
      if (reads) g.readsAt ||= now;
      else g.readsAt = 0;
      const v = judgeStart({ now, t0: g.t0, outAt: s.outAt, reads, readsAt: g.readsAt, up: alive, shell: s.info.agent === 'shell', lineEdit, probe: g.probe }, T);
      if (v === 'wait') return;
      if (v === 'unsure') return show(s, 'unsure');
      clearInterval(s.readyTick);
      g.sure = v === 'ready';
      release(s, g, v !== 'late');
    }, T.tickMs);
    s.readyTick.unref?.();
    tell(s);
  }

  /**
   * The kept input goes in: Enter and pastes stay writes of their own (TUIs take text + \r as a paste). What comes while
   * the pieces are on their way is kept too and goes after them – typed in between, it would land before their Enter.
   */
  function release(s, g, enter) {
    const keys = [];
    const alone = (x) => x === '\r' || x.startsWith('\x1b');
    for (const k of s.queue.splice(0)) {
      if (k === '\r' && !enter) continue;
      if (keys.length && !alone(k) && !alone(keys.at(-1))) keys[keys.length - 1] += k;
      else keys.push(k);
    }
    const GAP = 120;
    if (keys.length) {
      sendKeys(s, keys, GAP);
      took(s);
      flushed(s);
      const t = setTimeout(() => !s.ended && s.proc && s.gate === g && release(s, g, enter), (keys.length - 1) * GAP + 30);
      return void t.unref?.();
    }
    Object.assign(s, { waking: false, fresh: false });
    flushed(s); // (nothing was kept: the messages of the log hear it too)
    tell(s);
  }

  return { hold, asks: (s) => !!s.gate && asks(s), view, tell };
}
