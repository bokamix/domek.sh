// Built-in terminal: Claude Code sessions in a PTY (node-pty), shown with xterm.js – used by the desktop window and
// by `domek serve` (over a WebSocket). node-pty is optional: loadPty() returns null when it is missing, so `npm test`
// and the CLI never need it.
//
// A PTY does not belong to a page: it lives on when the page goes away (reload, closed tab, a phone that locked its
// screen) and any page of the same app/server can attach to it again – it gets the last ~200 KB of the output
// (replayed into its xterm) and the live stream after that. A PTY with no input and no output for
// terminalIdleMinutes (~/.domek/config.json, 071: default 0 = never) is stopped: SIGHUP, SIGKILL a few s later.
// a session kept in the history only sleeps then – the same id, its screen and its viewers stay; opening it, a
// keystroke, a reply or send_message wakes it (--resume …) and what was sent is typed once it is up. `domek serve`
// (persist) saves its sessions asleep when it stops and adopts them when it starts; sessionExpireDays asleep = the end
// (071: default 0 = never – a session ends only when a person ends it).
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import * as data from '../appdata.js';
import { registerProject, canon, defaultCommand } from '../core/registry.js';
import { configPath, saveConfig, emptyConfig, terminalApprovals, sessionExpireDays } from '../core/config.js';
import { newTerminalKey, writeTerminalHooks, setTerminalMeta, pendingRequests, cancelPending, removeApprovals, readTurn, readPrompt, readTerminalMeta } from '../guards/approve.js';
import vm from 'node:vm';
import { createMessageTracker, settleOrphans } from './message-track.js';
import { newMessageId, validMessageId, readMessage } from './message-log.js';
import { writeKeySeen, writeKeyAdd, writeKeysDrop } from './write-keys.js';
import { waitingState, replyWrites, inboxPollMs, askMaxAgeMs } from '../notify/inbox-wait.js';
import { bgBusy } from '../bg/index.js';
import { asksUser } from '../mcp/asks.js';
import { createAsksModel, createBootGate } from '../notify/asks-model.js';
import { hermesSessionMessages, liveHermesSession } from '../agents/hermes-live.js';
import { envVar } from '../core/brand.js';
import { cleanAgentEnv } from '../agents/agent-env.js';
import { cliSessionTitle, launchEnv, noteSessionId, noteSessionChain, claudeTranscriptPath } from './session.js';

/**
 * 185 e2: what Messages of a Claude branch needs (chat.js branchSegment) – from its history entry. at = when it was
 * forked: now while the branch has no transcript of its own (a start / wake forks the parent's present state again),
 * else its first start.
 */
export function branchInfo(run, sessionId, agent = 'claude') {
  if (agent !== 'claude' || !run?.parentSessionId || !sessionId) return null;
  const at = claudeTranscriptPath(sessionId) ? run.firstStartedAt || run.startedAt || null : new Date().toISOString();
  return { sessionId, parentSessionId: run.parentSessionId, parentName: run.parentName || '', at };
}
import { ROOT, START_GRACE_MS, terminalIdleMs } from './pty-support.js';
import { syncLiveSession } from './live-session.js';
import { createPrReview } from './pr-review.js';
import { ASSISTANT_KINDS, assistantHost, assistantPlan } from './assistant-term.js';
import { assistantRaw, isAssistantDir } from './assistant-env.js';
import { trustQuestionOpen, trustWaits } from '../agents/trust-screen.js';
import { isAlive as isPidAlive, runFile, readJson, readRun, saveRun as saveRunJson } from '../core/store.js';
import { logError } from '../server/diag.js';
import { liveAgyConversation, antigravityLiveTurn, AGY_WAITING_NOTE } from '../agents/antigravity-live.js';
import { liveCodexThread, codexLiveTurn } from '../agents/codex-live.js';
import { agyQuestion, agyQuestionView, agyAnswerKeys } from '../agents/agy-screen.js';
import { liveTerminalFor, busyChatFor, TERMINAL_BUSY, CHAT_BUSY } from './session-guard.js';
import { setupPlan, forgetVersions, SETUP_KINDS } from '../agents/agents.js';
import { adapterOf, isAgentId, idList, sessionAgentOk, ADAPTER_IDS } from '../agents/index.js';

export { packageDir, loadPty, ptyUnavailableReason, IDLE_DEFAULT_MINUTES, START_GRACE_MS, idleMinutes, sessionSettings, setSessionSettings, terminalIdleMs } from './pty-support.js';

// ---------- PTY sessions ----------

/** How much of a session's output is kept for a page that attaches (and saved for a shell session). */
export const BUFFER_MAX = 200 * 1024;
/** the agent of a PTY: a registry id (claude, hermes, antigravity, codex) or "shell"; anything else is Claude's. */
const ptyAgent = (a) => (a === 'shell' || isAgentId(a) ? a : 'claude');
const WAKE_DELAY_MS = 250; // attach → wake after this (an End right after the attach cancels it)
const WATCH_GAP_MS = 10_000; // watch beats (every ~4 s) closer than this = the session is on screen
// 197: what the app shows as a session's activity (lastAt → "working" for 5 s, then "unread") is not every byte:
// - input made only of xterm's focus reports (\x1b[I / \x1b[O – sent when a tab is shown / hidden / closed and the
//   agent turned them on with \x1b[?1004h) is not the user doing anything;
// - output right after a resize of a calm session is the agent redrawing its screen (SIGWINCH – a tab attached,
//   shown, the window resized), not a turn. REDRAW_MS: a TUI answers SIGWINCH with one render, normally well under
//   a second (not measured on the real agents – the live check used a fake claude that redraws at once); 1.5 s
//   leaves room for a busy machine and xterm's follow-up fits (each resize opens it again) and stays well under the
//   5 s of "working". A session that was working at the resize keeps counting its output; input typed in closes the
//   window (its answer counts).
// …and xterm's answers to the agent's own queries that may ride along with a focus report: DA1/DA2 (\x1b[?…c /
// \x1b[>…c) and OSC 10/11/12 colours (\x1b]11;rgb:…BEL or ST). Not CPR (\x1b[r;cR): F3 with a modifier is
// \x1b[1;2R – a key. (A replayed buffer's answers never get here – the page drops them, replayTerm.)
const REPORTS_ONLY = /^(?:\x1b\[[IO]|\x1b\[[?>][\d;]*c|\x1b\]1[0-2];[^\x07\x1b]*(?:\x07|\x1b\\))+$/;
const REDRAW_MS = 1500;
const ACTIVE_MS = 5000; // = WORKING_MS of live-watch / appdata: output closer than this reads "working"
// 212: a claude turn silent this long is over (its spinner always prints) – only a backstop for a lost Stop in a quiet
// TUI; one that keeps redrawing relies on idle_prompt (Notification) and Esc / Ctrl+C to end a turn without Stop
const BUSY_SILENT_MS = 60_000;
// 237: how often a quiet claude's transcript is looked at for background work (the session list polls every few s)
const BG_LOOK_MS = 3000;
const KILL_AFTER_MS = 4000; // SIGHUP first; SIGKILL when it is still there after this

/** Keeps the last `max` characters, cut after a line end when one is near (never in the middle of a line). */
export function trimOutput(s, max = BUFFER_MAX) {
  s = String(s || '');
  if (s.length <= max) return s;
  let cut = s.length - max;
  const nl = s.indexOf('\n', cut);
  if (nl >= 0 && nl - cut < 8192) cut = nl + 1;
  return s.slice(cut);
}

/**
 * A set of PTY sessions on top of a node-pty module. Each session has viewers (attach/detach): every viewer gets
 * its output and exit; any of them may write (the size = the last one that resized).
 * spec.exec = { file, args } runs that directly (the shell); otherwise argv goes through the user's login shell.
 */
export const DEFAULT_MAX_PTYS = 24;
export const DEFAULT_MAX_TRACKED_PTYS = 64;

export function createTerminals(pty, { track = null, idleMs = terminalIdleMs, startGraceMs = START_GRACE_MS, hermesLook = (info) => hermesSessionMessages(info, 0), bgLook = (info) => adapterOf('claude').live.bg?.(info) ?? null, bgLookMs = BG_LOOK_MS, pollMs = inboxPollMs, maxSessions = null, redrawMs = REDRAW_MS, asksModel = undefined } = {}) {
  const sessions = new Map(); // id -> session
  // 237 e1b: the small model behind the heuristic (false = none; tests inject their own)
  const asksM = asksModel === false ? null : asksModel || createAsksModel();
  const envLimit = Number(envVar('MAX_PTYS'));
  const maxActive = Number.isInteger(maxSessions) && maxSessions > 0 ? maxSessions : Number.isInteger(envLimit) && envLimit > 0 ? envLimit : DEFAULT_MAX_PTYS;
  const maxTracked = Math.max(maxActive, DEFAULT_MAX_TRACKED_PTYS);

  // Hermes has no hooks – while a Hermes PTY lives, its state.db says when a turn ended and when it asks (clarify)
  async function lookHermes(s) {
    let r = null;
    try {
      r = await hermesLook(s.info);
    } catch {}
    if (s.ended || !r?.ok || r.source !== 'hermes') return; // (the reader's source value: 'text' = state.db unreadable)
    const q = r.question && Array.isArray(r.question.questions) && r.question.questions.length ? { id: String(r.question.id), questions: r.question.questions } : null;
    // just answered from the Inbox: Hermes needs a moment to write the result – not the same card again meanwhile
    // its own time in state.db when known: the same question found again after a restart is no new one (248)
    if (q) q.since = s.question?.id === q.id ? s.question.since : new Date(r.question.at || Date.now()).toISOString();
    s.question = q && !(q.id === s.answeredQ && Date.now() - s.answeredAt < 15_000) ? q : null;
    const all = Array.isArray(r.entries) ? r.entries : [];
    const said = all.filter((e) => e.role === 'user' || e.role === 'assistant');
    const last = said.at(-1);
    const done = r.moved && !r.working && !s.question && last?.role === 'assistant';
    if (!done) s.hermesTurn = null;
    else if (!s.hermesTurn || s.hermesTurn.sig !== r.total) s.hermesTurn = { at: Date.now(), text: last.text, sig: r.total };
  }
  /**
   * 179: a live claude with hooks went on in another conversation (/clear, /resume) – its info follows it
   * (src/live-session.js) and its host hears the chain once (onSessions → the history entry). The callback returns
   * null when it cannot keep it yet (no entry) – asked again next time.
   */
  function syncClaude(s) {
    if (s.info?.agent !== 'claude' || !s.info.approvals) return;
    syncLiveSession(s.info);
    const ids = s.info.sessionIds?.length ? s.info.sessionIds : s.info.sessionId ? [s.info.sessionId] : [];
    const sig = `${s.info.sessionId}|${ids.join(',')}|${JSON.stringify(s.info.sessionSources || {})}`;
    if (sig === s.sessSig || !s.onSessions) return;
    let r = null;
    try {
      r = s.onSessions({ ids, sources: s.info.sessionSources || null });
    } catch {}
    if (r !== null) s.sessSig = sig;
  }
  /** The last ended turn of a session: Claude – its Stop hook's file; a watched agent – what its poll saw. */
  const turnOf = (s) => (s.info.agent === 'claude' && s.info.approvals ? modelAsks(s, claudeTurn(s.info.approvals)) : watcherOf(s)?.turn(s) || null);
  /**
   * The last ended turn of a live claude – none while a newer one runs. 237: a turn that started without a prompt (a
   * background agent's result, 212 – no UserPromptSubmit, so turn.json stays) shows only in prompt.json (its tool
   * calls); its old question is not open any more – it is not "waiting for you" while the agent works.
   */
  const claudeTurn = (key) => {
    const t = toTurn(readTurn(key));
    if (!t) return null;
    const p = Date.parse(readPrompt(key)?.at || '');
    return p && p > t.at ? null : t;
  };
  const toTurn = (t) => (t && Date.parse(t.at) ? { at: Date.parse(t.at), text: t.text } : null);
  /**
   * 237 e1b: a Claude turn the heuristic reads as "asks nothing" – the small model's answer (src/notify/asks-model.js,
   * cached per text, one call per turn) may say it asks. Not for an answered turn or one of the Assistant's own
   * terminals. Unknown yet → the heuristic decides (asks stays unset).
   * 239: a turn older than askMaxAgeMs never goes to the model, and of the turns that ended before this host adopted
   * their sessions (a restart) only the BOOT_CALLS newest do – the others use an answer cached before, if any.
   */
  const bootGate = createBootGate(() => [...sessions.values()].filter((x) => x.bootAt && !x.ended && x.info?.agent === 'claude' && x.info.approvals).map((x) => ({ id: x.id, bootAt: x.bootAt, turn: toTurn(readTurn(x.info.approvals)) })));
  const modelAsks = (s, turn, now = Date.now()) => {
    if (!turn || !asksM || !turn.text || (s.repliedAt || 0) >= turn.at || asksUser(turn.text)) return turn;
    try {
      if (isAssistantDir(s.meta?.cwd || '')) return turn;
    } catch {}
    const cachedOnly = now - turn.at >= askMaxAgeMs() || (s.bootAt > turn.at && !bootGate.allow(s.id, turn.at, now));
    const m = asksM.lookup(turn.text, { cachedOnly });
    return m?.asks ? { ...turn, asks: true, question: m.question || '' } : turn;
  };
  /**
   * 212: whether a live claude runs a turn – from its hooks (prompt.json: UserPromptSubmit → Stop / idle_prompt), not
   * from its output: an idle claude keeps redrawing (its status line), which read as "working" for every session.
   * A prompt from before the process started or before an Esc / Ctrl+C (an interrupt skips Stop) is over; a turn
   * always prints (its spinner), so one silent for BUSY_SILENT_MS is over too. null = not a claude with hooks.
   */
  const claudeBusy = (s, now = Date.now()) => {
    if (s.info?.agent !== 'claude' || !s.info.approvals || !s.proc || s.sleeping) return null;
    const at = Date.parse(readPrompt(s.info.approvals)?.at || '');
    if (!!at && at >= (s.claudeQuietAt || 0) && now - s.last < BUSY_SILENT_MS) return true;
    return claudeBgBusy(s, now);
  };
  /**
   * 237: a live claude whose background sub-agent / command still runs is working – its Stop hook fired when the main
   * agent ended its turn ("Waiting for 1 background agent to finish"), so prompt.json is gone and turn.json written.
   * No silence backstop here: the agent's terminal is quiet while it waits; a hung task ends by src/bg's own staleness.
   * Looked up at most every BG_LOOK_MS (its transcript is cached); the moment it ended (bgEndAt) restarts the Inbox clock.
   */
  const claudeBgBusy = (s, now = Date.now()) => {
    if (s.info?.agent !== 'claude' || !s.info.approvals || !s.proc || s.sleeping || s.ended) return false;
    if (s.bgLookAt && now - s.bgLookAt < bgLookMs) return !!s.bgBusy;
    s.bgLookAt = now;
    let busy = false;
    try {
      busy = bgBusy(bgLook(s.info));
    } catch {}
    if (s.bgBusy && !busy) s.bgEndAt = now;
    s.bgBusy = busy;
    return busy;
  };
  // a viewer from the local socket (`domek claude` / `domek attach` – a terminal window of the Mac) has no tabs to report:
  // while it is attached, the session counts as watched
  const localViewer = (s) => [...s.viewers.keys()].some((v) => v && typeof v === 'object' && v.local === true);
  const waitingOf = (s, now = Date.now()) => {
    if (s.ended) return null;
    if (localViewer(s)) s.watchedAt = now;
    let turn = turnOf(s);
    if (turn && s.info.agent === 'claude' && s.info.approvals) {
      // 237: work in the background – the user is not asked yet; once it ended, the clock counts from that moment
      // (a notice starts a new turn whose own Stop writes turn.json again)
      // …nor while a turn runs: the turn of a notice may come without UserPromptSubmit (turn.json still the old one) –
      // its first tool call (PreToolUse) writes prompt.json
      if (claudeBusy(s, now)) return null;
      // 239: not for a turn from before an adoption – its process (and its background work) ended with the old host
      if (s.bgEndAt > turn.at && !(s.bootAt && turn.at < s.bootAt)) turn = { ...turn, at: s.bgEndAt };
    }
    return waitingState(turn, { watchedAt: s.watchedAt, repliedAt: s.repliedAt, now, bootAt: s.bootAt || 0 });
  };

  function broadcast(s, ch, ...args) {
    for (const send of [...s.viewers.values()]) {
      try {
        send(ch, ...args);
      } catch {}
    }
  }
  function push(s, d) {
    s.buf += d;
    s.total += d.length;
    if (s.buf.length > BUFFER_MAX + 32 * 1024) s.buf = trimOutput(s.buf); // trimmed in steps, not per chunk
  }

  // a live agy names its conversation in its log only after the first message; 066: while an agy PTY lives,
  // its transcript says whether a turn runs (Active: working / idle) and when one ended (waiting for you, the Inbox)
  function lookAgy(s, now = Date.now()) {
    let r = null;
    try {
      r = antigravityLiveTurn(s.info, { now });
    } catch {}
    if (s.ended || !s.proc) return;
    agyAsk(s, r?.turn?.command || null);
    s.agyBusy = s.question ? false : r ? r.busy : null; // a permission / choice on its screen waits for the user
    const st = r?.turn?.state;
    // 'error': a model error in its log (a quota, 209) ended the turn – the Inbox shows its text
    const ended = !!r && r.moved && (st === 'done' || st === 'waiting' || st === 'error');
    if (!ended) s.agyTurn = null;
    else if (!s.agyTurn || s.agyTurn.sig !== r.sig) {
      // a permission / choice in its terminal asks the user by itself
      s.agyTurn = st === 'waiting' ? { at: now, text: AGY_WAITING_NOTE, asks: true, sig: r.sig } : { at: now, text: r.turn.text, sig: r.sig };
    }
  }
  /**
   * agy asks for a permission / a choice on its screen only (its transcript shows the tool call as if it ran):
   * the open picker of its PTY's output → s.question (the session list, Inbox and Messages show it as a card).
   * Parsed again only when the output grew; an answer just sent hides that question for a moment (agy redraws).
   */
  function agyAsk(s, command = s.agyCmd || null) {
    if (!liveOf(s)?.screenQuestions) return null;
    if (command) s.agyCmd = command;
    if (s.agyScreenAt !== s.total) {
      s.agyScreenAt = s.total;
      let q = null;
      try {
        q = trustOpen(s) ? null : agyQuestion(s.buf); // (trust is answered in Terminal)
      } catch {}
      s.agyQ = q;
      // the answered picker left the screen: the same question asked again later is a new one
      if (!q || q.id !== s.answeredQ) s.answeredQ = null;
    }
    const q = s.agyQ;
    const fresh = q && !(q.id === s.answeredQ && Date.now() - s.answeredAt < 15_000);
    if (!fresh) {
      if (s.question?.agy) s.question = null;
      return null;
    }
    // built again when the transcript's command comes after the first look (the card shows the exact one)
    // 248: kept – on the screen of a session that slept (a restart of serve) and nobody typed in since: the question from
    // before, not one asked now. Its id is a hash of the text, so only this tells the two apart (src/notify/pings.js)
    if (s.question?.id !== q.id || s.question.agyCmd !== s.agyCmd) {
      const same = s.question?.id === q.id;
      const kept = same ? s.question.kept : !!s.sleptAt && Math.max(s.inAt || 0, s.repliedAt || 0, s.answeredAt || 0) < s.sleptAt;
      s.question = { ...agyQuestionView(q, { command: s.agyCmd, since: same ? s.question.since : null }), agyCmd: s.agyCmd, ...(kept ? { kept: true } : {}) };
    }
    return s.question;
  }

  /*
   * the agents a live PTY is watched for, by adapter id – their state lives outside the terminal (Hermes: its
   * state.db, 045; Antigravity: its log and transcript, 052 e2 / 066). These watchers keep per-session state (s.*), so
   * they stay here rather than in src/agents/; an agent without one (Claude: hooks) is not polled.
   *  look(s): one poll · every(): the poll interval · turn(s): the last ended turn it saw · reset(s): a new process
   *  · catchId(info): its session id before it sleeps / ends · ready(info): its TUI is up (wake: flush typed input)
   */
  const WATCHERS = {
    hermes: {
      look: lookHermes,
      every: () => Math.max(50, Number(pollMs()) || 3000),
      turn: (s) => s.hermesTurn,
      reset: () => {},
      catchId(info) {
        if (!info.sessionId) info.sessionId = liveHermesSession(info)?.id || info.sessionId || null;
      },
      ready: (info) => !!liveHermesSession(info),
    },
    antigravity: {
      look: (s) => lookAgy(s), // (it reads the conversation id from the log first)
      every: () => Math.max(50, Math.min(2000, Number(pollMs()) || 2000)),
      turn: (s) => s.agyTurn,
      reset(s) {
        // the conversation it resumes (its transcript so far is not "new"); the parsed state starts over
        Object.assign(s.info, { agyResumeId: s.info.sessionId || null, agyCache: null });
        Object.assign(s, { agyTurn: null, agyBusy: null });
      },
      catchId: (info) => liveAgyConversation(info),
      ready: () => false,
    },
    // 187 e2: Codex – its thread is found in its own session files (src/codex-live.js); working / idle and the
    // last ended turn from its task_started / task_complete events (kept in the agy fields: busy, turn)
    codex: {
      look(s) {
        let r = null;
        try {
          r = codexLiveTurn(s.info);
        } catch {}
        if (s.ended || !s.proc) return;
        s.agyBusy = r ? r.busy : null;
        const ended = !!r && r.moved && r.turn.state === 'done';
        if (!ended) s.agyTurn = null;
        else if (!s.agyTurn || s.agyTurn.sig !== r.sig) s.agyTurn = { at: Date.now(), text: r.turn.text, sig: r.sig };
      },
      every: () => Math.max(50, Math.min(2000, Number(pollMs()) || 2000)),
      turn: (s) => s.agyTurn,
      reset(s, spec) {
        // a new process: threads of its folder from now on are its own; the one it resumes is not "new"
        Object.assign(s.info, { codexSince: Date.now(), codexResumeId: s.info.sessionId || null, codexCache: null, codexLookAt: 0, codexUnused: !spec.argv?.some((a) => a === '--' || a === 'fork') }); // (a fork has its thread at once)
        Object.assign(s, { agyTurn: null, agyBusy: null });
      },
      catchId: (info) => liveCodexThread(info),
      ready: () => false,
    },
  };
  const watcherOf = (s) => (Object.prototype.hasOwnProperty.call(WATCHERS, s.info.agent) ? WATCHERS[s.info.agent] : null);
  /** The adapter's live part of a session (null for a shell). */
  const liveOf = (s) => (isAgentId(s.info.agent) ? adapterOf(s.info.agent).live : null);
  const polls = new Map(); // agent id → its poll (one per agent while a PTY of it lives)
  function watchPolling(agent) {
    const w = Object.prototype.hasOwnProperty.call(WATCHERS, agent) ? WATCHERS[agent] : null;
    if (!w) return;
    const live = () => [...sessions.values()].filter((s) => !s.ended && s.proc && s.info.agent === agent);
    if (live().length && !polls.has(agent)) {
      let busy = false;
      const t = setInterval(async () => {
        if (busy) return;
        busy = true;
        try {
          const all = live();
          for (const s of all) await w.look(s);
          if (!all.length && polls.get(agent) === t) {
            clearInterval(t);
            polls.delete(agent);
          }
        } finally {
          busy = false;
        }
      }, w.every());
      t.unref?.();
      polls.set(agent, t);
    } else if (!live().length && polls.has(agent)) {
      clearInterval(polls.get(agent));
      polls.delete(agent);
    }
  }
  const pollAll = () => Object.keys(WATCHERS).forEach(watchPolling);

  // the line a woken session's screen gets between the saved output and the new process (modes of the old TUI
  // off first: alternate screen (1047, not 1049 – that one restores an old cursor position), hidden cursor, bracketed paste, mouse)
  const resumedLine = (at = new Date()) => `\x1b[?1047l\x1b[?25h\x1b[?2004l\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[0m\r\n\x1b[2m──── resumed · ${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')} ────\x1b[0m\r\n`;

  /** A process for session s (a new session, or a sleeping one that wakes): output, exit and the idle limit. */
  function spawnProc(s, spec, { cols = s.cols, rows = s.rows } = {}) {
    const env = cleanAgentEnv(process.env, { TERM: 'xterm-256color', COLORTERM: 'truecolor' });
    delete env.ELECTRON_RUN_AS_NODE;
    Object.assign(env, launchEnv(s.meta?.dir, s.info.agent)); // 223
    const { file, args } = spec.exec || data.shellLaunch(spec.argv);
    let proc;
    try {
      proc = pty.spawn(file, args, { name: 'xterm-256color', cols, rows, cwd: spec.cwd, env });
    } catch (e) {
      logError('pty', e, { agent: spec.agent, kind: spec.kind, project: spec.cwd }); // 055
      throw e;
    }
    Object.assign(s, { proc, last: Date.now(), actAt: Date.now(), claudeQuietAt: Date.now(), started: false, idled: false, killTimer: null, sleeping: false, unanswered: false, redrawUntil: 0, procFrom: s.total, trustDone: false, trustAt: -1, saidAt: 0 });
    Object.assign(s.info, { tty: ptsName(proc), pid: proc.pid ?? null, startedAt: Date.now() });
    if (spec.logPath) s.info.logPath = spec.logPath; // the adapter's own log of a live session (agy: --log-file)
    watcherOf(s)?.reset(s, spec);
    proc.onData((d) => {
      if (s.proc !== proc) return;
      s.last = Date.now();
      if (!(s.last < s.redrawUntil)) s.actAt = s.last; // 197: a redraw after a resize is not activity
      s.started = true;
      s.outAt = Date.now();
      s.unanswered = false; // it answered the input (a flag, not times – both can fall in the same ms)
      push(s, d);
      broadcast(s, 'pty:data', s.id, d);
    });
    proc.onExit(({ exitCode, signal }) => {
      if (s.proc !== proc || s.closed) return;
      clearInterval(s.idleTimer);
      clearTimeout(s.killTimer);
      clearInterval(s.readyTick);
      s.proc = null;
      if (s.sleepReq && !s.endReq) return toSleep(s);
      endSession(s, { exitCode, signal, idle: s.idled });
    });
    startIdle(s);
    watchPolling(s.info.agent);
    return proc;
  }

  function startIdle(s) {
    clearInterval(s.idleTimer);
    const limit = Number(idleMs()) || 0;
    s.idleLimit = limit;
    if (!(limit > 0)) return;
    // Before the process printed anything (a slow start, a busy machine) it gets at least startGraceMs – a silent
    // start is not idleness; a process that never prints at all is still closed after that.
    const startLimit = Math.max(limit, Number(startGraceMs) || 0);
    s.idleTimer = setInterval(() => {
      if (s.holdWhileViewed && s.viewers.size) s.heldAt = Date.now(); // counts from the moment the last viewer left
      else if (s.waking || s.queue.length) s.heldAt = Date.now(); // woken for input that is not typed in yet
      // a session on screen (its tab on top, the page visible – watch beats) never sleeps: it would wake right away
      else if (s.respawn && Date.now() - (s.beatAt || 0) < WATCH_GAP_MS) s.heldAt = Date.now();
      // input the process has not answered with any output yet (a message typed in, a busy machine) is not
      // idleness either – the same grace as a silent start, so it is never put to sleep with the message unread
      else if (!s.ended && s.proc && Date.now() - Math.max(s.last, s.heldAt || 0) >= (s.started && !s.unanswered ? limit : startLimit)) {
        // 064 (ustalenie 6): a session that waits for a permission answer or asks a question is never put to sleep
        // – its card stays in the Inbox; it is looked at again on the next tick
        if (s.respawn && (s.question || (s.info.approvals && pendingRequests(s.info.approvals).length))) return;
        // 237: nor one whose sub-agent / command works in the background (sleep would kill it) – asked again next tick
        if (claudeBgBusy(s)) return;
        s.idled = true;
        clearInterval(s.idleTimer);
        if (s.respawn) sleep(s.id);
        else kill(s.id);
      }
    }, Math.max(100, Math.min(30_000, Math.floor(limit / 4))));
    s.idleTimer.unref?.();
  }

  /** A real end: the session leaves the list, its host closes the history entry, the pages hear "pty:exit". */
  function endSession(s, { exitCode = null, signal = null, idle = false } = {}) {
    if (s.ended) return;
    const why = s.endNote || (s.waking || s.sleeping ? 'the session did not wake up' : null);
    syncClaude(s); // the history entry gets every conversation before its hook files are removed (179)
    s.ended = true;
    s.sleeping = false;
    clearInterval(s.idleTimer);
    clearInterval(s.readyTick);
    clearTimeout(s.killTimer);
    clearTimeout(s.wakeTimer);
    sessions.delete(s.id);
    track?.ended(s.id, s.info, why);
    pollAll();
    try {
      s.onExit?.({ exitCode, signal, idle, output: trimOutput(s.buf) });
    } catch {}
    broadcast(s, 'pty:exit', s.id, { exitCode, signal, idle, idleMinutes: idle && s.idleLimit ? Math.round(s.idleLimit / 60_000) : null });
    s.viewers.clear();
  }

  function openSession(spec, { cols, rows, onExit, onConversation, onSessions, onSleep, onWake, respawn, seed = '', meta = {} } = {}) {
    const activeCount = [...sessions.values()].filter((s) => !s.ended && !s.sleeping).length;
    if (activeCount >= maxActive) throw new Error(`too many open terminal sessions (limit ${maxActive}) – close an unused terminal first`);
    if (sessions.size >= maxTracked) throw new Error(`too many tracked terminal sessions (limit ${maxTracked}) – close an unused terminal first`);
    cols = dim(cols, 100);
    rows = dim(rows, 30);
    const id = `t${randomBytes(8).toString('hex')}`; // never reused: a page that kept an old id cannot hit a new PTY
    // info: what the Messages view needs (never sent to the page): the agent and its session id, when known
    // (052: "antigravity" – New session / Continue / a run reopened with `agy --resume`; logPath: its --log-file)
    // (187 e2: "codex" too – before, an Open session of a Codex run was turned into a Claude PTY here)
    const agent = ptyAgent(spec.agent);
    const s = newSession(id, {
      onExit,
      // respawn() → the spec that wakes it (only sessions kept in the history): idle = asleep, not ended
      respawn: typeof respawn === 'function' ? respawn : null,
      onSleep,
      onWake,
      onSessions: typeof onSessions === 'function' ? onSessions : null,
      // 179: sessionIds / sessionSources – the conversations a Continue'd entry went through before
      info: { agent, sessionId: spec.sessionId || null, cwd: spec.cwd, approvals: spec.approvals || null, ...(Array.isArray(spec.sessionIds) && spec.sessionIds.length > 1 ? { sessionIds: [...spec.sessionIds] } : {}), ...(spec.sessionSources ? { sessionSources: { ...spec.sessionSources } } : {}), ...(spec.branch ? { branch: { ...spec.branch } } : {}), ...(typeof onConversation === 'function' ? { onConversation } : {}) },
      meta: { title: spec.title, cwd: spec.cwd, kind: spec.kind, command: spec.argv?.[0] || spec.exec?.file, messages: messagesSource(spec), agent, ...meta },
      cols,
      rows,
      // `domek claude` (036): while a viewer is attached the session is not "idle" – like a plain terminal window
      holdWhileViewed: !!spec.holdWhileViewed,
    });
    if (seed) push(s, seed);
    sessions.set(id, s);
    try {
      spawnProc(s, spec, { cols, rows });
    } catch (e) {
      sessions.delete(id);
      throw e;
    }
    if (spec.holdInput) whenReady(s);
    return { id, pid: s.proc.pid };
  }

  function newSession(id, o) {
    return {
      id,
      proc: null,
      viewers: new Map(),
      sizes: new Map(), // viewer -> { cols, rows } it asked for (the last viewer that types gets its size back)
      cols: 100,
      rows: 30,
      holdWhileViewed: false,
      buf: '',
      total: 0,
      last: Date.now(), // the last output or input (the idle limit, sleep, expiry)
      actAt: Date.now(), // 197: the last activity the app shows (lastAt) – without focus reports and redraws
      redrawUntil: 0, // 197: output before this (a resize of a calm session) is a redraw
      startedAt: Date.now(),
      started: false, // the first output (or input) seen: only from then on the idle limit counts
      idled: false,
      ended: false,
      idleTimer: null,
      killTimer: null,
      // when a page last showed it / a reply went to it; Hermes: its last ended turn and open clarify question
      watchedAt: 0,
      repliedAt: 0,
      hermesTurn: null,
      // Antigravity – its last ended turn and whether a turn runs (from its transcript; null: not known)
      agyTurn: null,
      agyBusy: null,
      question: null,
      // asleep (no process) · waking (a process again, not ready for input yet) · input kept until it is
      sleeping: false,
      waking: false,
      queue: [],
      typed: false,
      ...o,
    };
  }

  /**
   * a sleeping session another host left (restart of `domek serve`): its saved screen, the same id; no process
   * until something wakes it. rec = { id, buf, total, info, meta, last, startedAt, respawn, onSleep, onWake, onExit }
   */
  function adopt(rec) {
    if (!rec?.id || sessions.has(rec.id)) return null;
    const agent = ptyAgent(rec.info?.agent);
    const s = newSession(rec.id, {
      respawn: rec.respawn,
      onSleep: rec.onSleep,
      onWake: rec.onWake,
      onExit: rec.onExit,
      onSessions: typeof rec.onSessions === 'function' ? rec.onSessions : null,
      info: { ...rec.info, agent },
      meta: { ...rec.meta, agent },
      sleeping: true,
      sleptAt: Date.now(),
      bootAt: Date.now(), // 239: seen / answered lived in the old host's memory – older turns do not wait (waitingState)
      last: Number(rec.last) || Date.now(),
      actAt: Number(rec.last) || Date.now(),
      startedAt: Number(rec.startedAt) || Date.now(),
    });
    s.buf = String(rec.buf || '');
    s.total = Math.max(s.buf.length, Number(rec.total) || 0);
    sessions.set(s.id, s);
    expiryCheck();
    return s.id;
  }

  /**
   * idle → asleep. Hermes / Antigravity name their session first (it is what wakes them); a Hermes session that
   * was written in but whose id cannot be found ends instead (a fresh start would lose its conversation).
   */
  function sleep(id) {
    const s = sessions.get(id);
    if (!s || s.ended || !s.proc || s.sleepReq || !s.respawn) return;
    try {
      watcherOf(s)?.catchId(s.info);
    } catch {}
    // its id shows up only while it runs (Hermes): typed into and still without one – nothing to resume, so it ends
    if (liveOf(s)?.idWhileRunning && !s.info.sessionId && s.typed) return kill(id);
    s.sleepReq = true;
    stopProc(s);
  }

  function stopProc(s) {
    const proc = s.proc;
    try {
      proc.kill('SIGHUP');
    } catch {}
    s.killTimer = setTimeout(() => {
      try {
        proc.kill('SIGKILL');
      } catch {}
    }, KILL_AFTER_MS);
    s.killTimer.unref?.();
  }

  function toSleep(s) {
    s.sleepReq = false;
    s.sleeping = true;
    s.waking = false;
    s.sleptAt = Date.now();
    s.question = null;
    s.agyTurn = null;
    s.agyBusy = null;
    pollAll();
    syncClaude(s); // wakes in the conversation it was in (179)
    try {
      s.onSleep?.({ output: trimOutput(s.buf), total: s.total, sessionId: s.info.sessionId || null, last: s.last });
    } catch {}
    expiryCheck();
    track?.slept(s.id, s.info);
    if (s.queue.length) wake(s.id); // something came while it was going to sleep
  }

  /** a sleeping session runs again in the same terminal: separator, the agent resumed, queued input once ready. */
  function wake(id) {
    const s = sessions.get(id);
    if (!s || s.ended) return false;
    clearTimeout(s.wakeTimer);
    s.wakeTimer = null;
    if (!s.sleeping || s.waking) return !!s.proc;
    let spec;
    try {
      spec = s.respawn();
    } catch (e) {
      const msg = `\r\n\x1b[2m[could not resume: ${String(e.message || e).replace(/[\x00-\x1f]/g, ' ')}]\x1b[0m\r\n`;
      push(s, msg);
      broadcast(s, 'pty:data', id, msg);
      s.endNote = `the session could not be resumed: ${String(e.message || e).replace(/[\x00-\x1f]/g, ' ').slice(0, 200)}`;
      s.queue = [];
      endSession(s, { exitCode: null, signal: null });
      return false;
    }
    const line = resumedLine();
    push(s, line);
    broadcast(s, 'pty:data', id, line);
    s.waking = true;
    s.outAt = 0;
    // 185 e2: a branch still without its own transcript is forked again now – from the parent as it is now
    if (s.info?.branch && s.info.branch.sessionId === s.info.sessionId && !claudeTranscriptPath(s.info.branch.sessionId)) {
      s.info.branch = { ...s.info.branch, at: new Date().toISOString() };
      if (s.info.branchCache) s.info.branchCache.key = '';
    }
    try {
      spawnProc(s, { ...spec, kind: s.meta.kind });
    } catch (e) {
      s.endNote = 'the session could not be started again';
      s.waking = false;
      s.queue = [];
      endSession(s, { exitCode: null, signal: null });
      return false;
    }
    let ok = true;
    try {
      ok = s.onWake?.(s.proc.pid) !== false;
    } catch {}
    if (!ok) {
      // its history entry ended meanwhile (another process closed it): this terminal ends too
      s.endReq = true;
      s.endNote = 'the session did not wake up – it has ended in another window';
      stopProc(s);
      return false;
    }
    whenReady(s);
    return true;
  }

  /** 223: the agent's folder-trust question is on its screen (asked once per folder, before it reads any input). */
  function trustOpen(s) {
    if (!s.proc || s.trustDone || !isAgentId(s.info?.agent)) return false;
    if (s.trustAt !== s.total) {
      const out = s.total - s.procFrom;
      const asks = out > 0 && trustQuestionOpen(s.buf.slice(-out), s.info.agent);
      // a prompt went in already: it is the conversation that talks about trusting a folder
      const done = out > 100_000 || (asks && (s.saidAt > 0 || Date.parse(readPrompt(s.info.approvals)?.at || '') >= s.info.startedAt));
      Object.assign(s, { trustAt: s.total, trust: asks && !done, trustDone: done });
    }
    return !!s.trust;
  }

  /** A started process is not ready for input yet: what comes is kept (s.waking) and typed in once it went quiet. */
  function whenReady(s) {
    s.waking = true;
    const t0 = Date.now();
    const quietMs = s.info.agent === 'shell' ? 300 : 1200;
    clearInterval(s.readyTick);
    s.readyTick = setInterval(() => {
      if (s.ended || !s.proc) return clearInterval(s.readyTick);
      let up = false;
      try {
        up = !!watcherOf(s)?.ready(s.info);
      } catch {}
      const quiet = s.outAt ? Date.now() - s.outAt : 0;
      if (trustOpen(s)) return; // a kept message's Enter would answer it
      if ((s.outAt && quiet >= (up ? 500 : quietMs)) || Date.now() - t0 > 20_000) {
        clearInterval(s.readyTick);
        s.waking = false;
        flush(s);
      }
    }, 150);
    s.readyTick.unref?.();
  }

  /** 223: input went in with no trust question open – text about trust on the screen from now on is the conversation. */
  const took = (s) => {
    if (s.info.agent !== 'claude' && s.outAt) s.saidAt = Date.now(); // (claude: its prompt hook says it)
    s.info.codexUnused = false;
  };
  /** The input kept while it slept / woke: Enter and pastes stay writes of their own (TUIs take text + \r as a paste). */
  function flush(s) {
    const keys = [];
    for (const k of s.queue.splice(0)) {
      const alone = (x) => x === '\r' || x.startsWith('\x1b[200~') || x.startsWith('\x1b');
      if (keys.length && !alone(k) && !alone(keys.at(-1))) keys[keys.length - 1] += k;
      else keys.push(k);
    }
    if (keys.length) sendKeys(s, keys, 120), took(s);
    track?.flushed(s.id);
  }

  /** Input for a session: written now, or kept until it is awake (and it is woken). false: it ended instead of waking. */
  function input(s, keys) {
    s.typed = true;
    s.inAt = Date.now(); // 212: a message sent in – real activity
    if (s.sleeping || s.waking || s.sleepReq) {
      s.queue.push(...keys);
      s.last = s.actAt = Date.now();
      s.redrawUntil = 0;
      if (!s.sleepReq) wake(s.id); // going to sleep: toSleep() wakes it for this
      return s.ended ? false : 'queued';
    }
    sendKeys(s, keys, 120);
    took(s);
    return true;
  }

  // asleep for sessionExpireDays → a real end (summary; Continue from the history still works)
  let expiryTimer = null;
  function expiryCheck() {
    if (expiryTimer || ![...sessions.values()].some((s) => s.sleeping)) return;
    const every = Math.max(200, Math.min(60_000, Math.floor((sessionExpireDays() * 86_400_000) / 4) || 60_000));
    expiryTimer = setInterval(() => {
      const days = sessionExpireDays();
      const asleep = [...sessions.values()].filter((s) => s.sleeping && !s.ended);
      if (!asleep.length) {
        clearInterval(expiryTimer);
        expiryTimer = null;
        return;
      }
      if (days > 0) for (const s of asleep) if (Date.now() - Math.max(s.sleptAt || 0, s.last || 0) > days * 86_400_000) endSession(s, { idle: true });
    }, every);
    expiryTimer.unref?.();
  }

  /**
   * A viewer (a page) attaches: its send() gets the stream from now on. Returns the kept output – from `from` (the
   * count of characters this viewer already has) when that is still in the buffer, else all of it with reset: true.
   */
  function attach(id, viewer, send, { from = null, wake: wakeIt = true } = {}) {
    const s = sessions.get(id);
    if (!s || s.ended) return null;
    s.viewers.set(viewer, send);
    const start = s.total - s.buf.length;
    const f = Number(from);
    const partial = from != null && Number.isInteger(f) && f >= start && f <= s.total;
    // opening a sleeping session wakes it – a moment later, so "End session" right after an attach never starts it
    // a page that reconnects (from = what it has) re-attaches every tab it keeps – only the one on screen wakes (watch)
    if (s.sleeping && wakeIt && from == null && !s.wakeTimer) {
      s.wakeTimer = setTimeout(() => wake(id), WAKE_DELAY_MS);
      s.wakeTimer.unref?.();
    }
    return { buffer: partial ? s.buf.slice(f - start) : s.buf, reset: !partial, total: s.total, ...s.meta, ...(s.sleeping ? { sleeping: true } : {}), id };
  }

  /** The viewer goes away (page closed, hidden panel): the PTY keeps running. Without id: from every session. */
  function detach(viewer, id = null) {
    const gone = (s) => {
      s.viewers.delete(viewer);
      s.sizes.delete(viewer);
    };
    if (id != null) return void (sessions.get(id) && gone(sessions.get(id)));
    for (const s of sessions.values()) gone(s);
  }

  const attached = (id, viewer) => !!sessions.get(id)?.viewers.has(viewer);

  // Several viewers of one PTY (036: a Mac terminal and a phone): the size is the one of the viewer that typed last
  // (or resized last) – who is typing sees a correct screen; the other one sees it re-wrapped until it types.
  function write(id, d, viewer = null) {
    const s = sessions.get(id);
    if (!s || s.ended) return false; // 146: a confirmed write (Messages) hears it went nowhere
    // 197: xterm's focus reports (a tab shown / hidden / closed) go to the agent and nothing else: no activity, no
    // "typed", no unanswered input – and a sleeping session is not woken for them (dropped: nothing has focus there)
    if (REPORTS_ONLY.test(String(d))) {
      if (!s.proc || s.sleeping || s.sleepReq) return;
      redrawWindow(s); // what a TUI prints for a focus change (a cursor, a status line) is a redraw too
      // the viewer that got focus gets its size back (036) – a resize of a calm session opens the window itself
      const want = viewer != null ? s.sizes.get(viewer) : null;
      if (want && (want.cols !== s.cols || want.rows !== s.rows)) setSize(s, want.cols, want.rows);
      s.proc.write(d);
      return;
    }
    s.last = s.actAt = Date.now();
    s.inAt = s.last; // 212: typed in – real activity (lastAt of an idle claude)
    if (String(d) === '\x1b' || String(d) === '\x03') s.claudeQuietAt = s.last; // 212: Esc / Ctrl+C interrupts claude's turn (no Stop hook)
    s.redrawUntil = 0; // typed in: what it prints now answers the input
    s.started = true;
    if (viewer != null) s.watchedAt = Date.now(); // typing in it = the user is there
    const want = viewer != null ? s.sizes.get(viewer) : null;
    if (want && (want.cols !== s.cols || want.rows !== s.rows)) setSize(s, want.cols, want.rows);
    s.typed = true;
    // asleep / waking – kept and written once the agent is up again
    const str = String(d);
    const trust = trustOpen(s);
    if (trust && /[\r\n]/.test(str)) s.procFrom = s.total; // 223: answered – only what comes now says it is asked again
    if (s.proc && s.waking && !s.sleepReq && ((str.startsWith('\x1b') && !str.startsWith('\x1b[200~')) || trust)) return void s.proc.write(str);
    if (!s.proc || s.sleeping || s.waking || s.sleepReq) {
      s.queue.push(str);
      if (!s.sleepReq) wake(id);
      return s.ended || s.endReq ? false : 'queued'; // it could not be woken: refused, not "ok"
    }
    s.proc.write(d);
    if (!trust && /[\r\n]/.test(str)) took(s);
    s.unanswered = true;
  }

  /** 197: the output of the next redrawMs is a redraw – only for a calm session (a working one keeps counting). */
  function redrawWindow(s) {
    const now = Date.now();
    if (now < s.redrawUntil || now - s.actAt >= ACTIVE_MS) s.redrawUntil = now + (Number(redrawMs) || 0);
  }

  function setSize(s, cols, rows) {
    try {
      // 197: a new size makes the agent redraw – of a calm session that output is not a turn (REDRAW_MS above)
      if (s.proc && (cols !== s.cols || rows !== s.rows)) redrawWindow(s);
      s.proc?.resize(cols, rows);
      s.cols = cols;
      s.rows = rows;
    } catch {}
  }

  function resize(id, cols, rows, viewer = null) {
    const s = sessions.get(id);
    const c = dim(cols, 0);
    const r = dim(rows, 0);
    if (!s || !c || !r) return;
    if (viewer != null) s.sizes.set(viewer, { cols: c, rows: r });
    setSize(s, c, r);
  }

  /** SIGHUP (what closing a terminal window sends), then SIGKILL if it is still there a few seconds later. */
  function kill(id) {
    const s = sessions.get(id);
    if (!s || s.ended) return;
    clearTimeout(s.wakeTimer);
    s.wakeTimer = null;
    s.endReq = true; // a real end – also when it was on its way to sleep
    if (s.queue.length) s.endNote ||= 'the session was ended before it woke up';
    s.queue = [];
    // asleep: nothing to stop – it ends at once (its host closes the entry from the saved screen)
    if (!s.proc) return endSession(s, { idle: s.idled && !s.sleeping ? true : false });
    if (s.killTimer && !s.sleepReq) return;
    clearTimeout(s.killTimer);
    stopProc(s);
  }

  /** The app / server stops: every process ends (a sleeping session has none) – without telling the hosts. */
  function killAll() {
    clearInterval(expiryTimer);
    for (const s of [...sessions.values()]) {
      clearInterval(s.idleTimer);
      clearInterval(s.readyTick);
      clearTimeout(s.wakeTimer);
      try {
        s.proc?.kill('SIGHUP');
      } catch {}
    }
  }

  /**
   * `domek serve` stops: a session that can sleep is put to sleep at once (its entry and screen saved now – the
   * next serve adopts it), the others end as before. Nothing is reported afterwards (closed).
   */
  function sleepAll() {
    clearInterval(expiryTimer);
    for (const s of [...sessions.values()]) {
      if (s.ended) continue;
      clearInterval(s.idleTimer);
      clearInterval(s.readyTick);
      clearTimeout(s.wakeTimer);
      if (s.respawn && s.proc && !s.endReq) {
        try {
          watcherOf(s)?.catchId(s.info);
        } catch {}
      }
      if (s.respawn && !s.endReq && !(liveOf(s)?.idWhileRunning && !s.info.sessionId && s.typed)) {
        if (s.proc) {
          syncClaude(s);
          try {
            s.onSleep?.({ output: trimOutput(s.buf), total: s.total, sessionId: s.info.sessionId || null, last: s.last });
          } catch {}
        }
        s.closed = true;
      }
      try {
        s.proc?.kill('SIGHUP');
      } catch {}
    }
  }

  // lastAt: the last output or input (the app's Active list: working vs idle)
  // waiting = { since, text } when it finished a turn nobody has seen for inboxWaitMs; question = Hermes's open clarify
  const list = () => {
    const now = Date.now();
    for (const s of sessions.values()) if (!s.ended && s.proc) syncClaude(s); // 179: /clear, /resume
    // busy – Antigravity's / Codex's working / idle from its transcript, Claude's from its hooks (212) – the PTY's
    // output says nothing: their screens redraw
    const busyOf = (s) => (!s.proc ? null : typeof s.agyBusy === 'boolean' ? s.agyBusy : claudeBusy(s, now));
    // 212: an idle claude's redraws are no activity – its lastAt is what really happened (typed in, a turn began / ended)
    const lastOf = (s, busy) => {
      if (busy !== false || s.info?.agent !== 'claude' || !s.info.approvals) return s.actAt;
      const ms = (t) => Date.parse(t?.at || '') || 0;
      return Math.max(s.inAt || 0, s.startedAt || 0, ms(readTurn(s.info.approvals)), ms(readPrompt(s.info.approvals)), s.bgEndAt || 0) || s.actAt;
    };
    return [...sessions.values()]
      .filter((s) => !s.ended)
      .map((s) => {
        const busy = busyOf(s);
        return { id: s.id, ...s.meta, startedAt: s.startedAt, lastAt: lastOf(s, busy), viewers: s.viewers.size, waiting: waitingOf(s, now), question: s.question, ...(trustOpen(s) ? { trust: true } : {}), ...(typeof busy === 'boolean' ? { busy } : {}), ...(s.sleeping ? { sleeping: true } : {}), ...(s.waking ? { waking: true } : {}) };
      });
  };

  // the live PTY of a Claude session id (039 e1: one engine per session), or null
  const bySession = (sid) => (sid ? [...sessions.values()].find((s) => !s.ended && s.info?.sessionId === sid)?.id || null : null);

  /** a page shows this terminal now (its tab on top, the page visible) – sent every few seconds. */
  function watch(id) {
    const s = sessions.get(id);
    if (!s || s.ended) return;
    // on screen = awake (a watched session does not go to sleep, a sleeping one wakes when its tab comes back)
    s.beatAt = Date.now();
    s.watchedAt = Date.now();
    if (s.sleeping) wake(id);
  }

  /**
   * 248: Mark as read – a finished turn that asks nothing counts as looked at, without opening it (a sleeping session
   * stays asleep). A turn that asks waits for an answer, not for a look: nothing changes. → true when it did.
   */
  function markSeen(id) {
    const s = sessions.get(id);
    const w = s && waitingOf(s);
    if (!w || w.asks) return false;
    s.watchedAt = Date.now();
    return true;
  }

  /**
   * a reply from the Inbox → the session, like Send in Messages (no attached page needed). Refused while its
   * claude waits for a permission answer or Hermes asks a question – Enter would answer that instead.
   */
  function reply(id, text) {
    const s = sessions.get(id);
    if (!s || s.ended) return { ok: false, gone: true, error: 'this session has ended' };
    if (!isAgentId(s.info.agent)) return { ok: false, error: 'not an agent session' };
    const t = String(text ?? '');
    if (!t.trim()) return { ok: false, error: 'empty message' };
    if (t.length > 50_000) return { ok: false, error: 'the message is too long' };
    const asks = s.info.approvals ? pendingRequests(s.info.approvals) : [];
    // a question of AskUserQuestion is answered on its card – typed text would go into its menu
    if (asks.some((a) => a.kind === 'question')) return { ok: false, error: 'Claude asks a question – answer it first' };
    if (asks.length) return { ok: false, error: 'Claude waits for your approval – answer it first' };
    if (trustOpen(s)) return { ok: false, error: trustWaits(s.info.agent) };
    if (liveOf(s)?.screenQuestions) agyAsk(s);
    if (s.question) return { ok: false, error: s.question.agy ? 'Antigravity waits for your answer to its question – answer it first' : 'Hermes asks a question – answer it first' };
    const went = input(s, replyWrites(t)); // asleep → woken, sent once it is up
    if (!went || s.endReq) return { ok: false, gone: true, error: s.endNote || 'this session has ended' };
    s.repliedAt = Date.now();
    return { ok: true, ...(s.waking || went === 'queued' ? { woken: true } : {}) };
  }

  /** keys to a session one write at a time, `gap` ms apart (Enter separate: TUIs take text + \r as a paste). */
  function sendKeys(s, keys, gap) {
    s.last = s.actAt = Date.now();
    s.redrawUntil = 0; // input closes a redraw window: its answer is activity
    s.started = true;
    keys.forEach((k, i) => {
      const go = () => {
        if (s.ended) return;
        try {
          s.proc?.write(k);
          s.unanswered = true; // written – idle counts again once the process answers
        } catch {}
      };
      if (!i) go();
      else setTimeout(go, gap * i);
    });
  }

  /** the answer to Hermes's clarify question (from the Inbox): clarify keys (term-kit) for its open question. */
  function answer(id, qid, answers) {
    const s = sessions.get(id);
    if (!s || s.ended) return { ok: false, gone: true, error: 'this session has ended' };
    if (liveOf(s)?.screenQuestions) return answerAgy(s, qid, answers);
    if (!s.question || s.question.id !== String(qid)) return { ok: false, error: 'this question is no longer open' };
    const keys = termKit().clarifyKeys(s.question.questions, Array.isArray(answers) ? answers : []);
    if (!keys) return { ok: false, error: 'pick an answer for every question first' };
    sendKeys(s, keys, 120);
    s.answeredQ = s.question.id;
    s.answeredAt = Date.now();
    s.question = null;
    s.repliedAt = Date.now();
    return { ok: true };
  }

  /**
   * the answer to agy's picker – checked against its screen right now (the same question still open, else
   * refused: a card clicked after the screen moved on must never approve something else), then arrows from the
   * highlighted option to the picked one + Enter (each a write of its own), or Esc for { pick: 'cancel' }.
   * answers: [{ pick: index | 'cancel' }] (the card's), [index], ['cancel'] or [label].
   */
  function answerAgy(s, qid, answers) {
    s.agyScreenAt = -1; // parse the screen as it is now
    const q = agyAsk(s);
    if (!q || q.id !== String(qid) || !s.agyQ) return { ok: false, error: 'this question is no longer open' };
    if (s.sleeping || !s.proc) return { ok: false, error: 'this session is not running' };
    const a = Array.isArray(answers) ? answers[0] : answers;
    let pick = a && typeof a === 'object' ? a.pick : a;
    if (typeof pick === 'string' && pick !== 'cancel') pick = s.agyQ.options.indexOf(pick);
    const keys = agyAnswerKeys(s.agyQ, pick);
    if (!keys) return { ok: false, error: 'pick one of the options first' };
    sendKeys(s, keys, 120);
    s.answeredQ = q.id;
    s.answeredAt = Date.now();
    s.question = null;
    s.repliedAt = Date.now();
    return { ok: true };
  }

  /** the open question on a live agy's screen (as s.question), looked at now – or null. */
  const agyQuestionOf = (id) => {
    const s = sessions.get(id);
    return s && !s.ended && s.proc && liveOf(s)?.screenQuestions ? agyAsk(s) : null;
  };

  return { openSession, adopt, wake, sleep, sleepAll, attach, detach, attached, write, resize, kill, killAll, list, bySession, watch, markSeen, reply, answer, agyQuestionOf, trustOf: (id) => sessions.has(id) && trustOpen(sessions.get(id)), has: (id) => sessions.has(id), info: (id) => sessions.get(id)?.info || null, meta: (id) => sessions.get(id)?.meta || null, tail: (id, max = 16384) => (sessions.has(id) ? sessions.get(id).buf.slice(-max) : null) }; // 071 tail: the raw end of its output (catch-up)
}

let kitCache = null;
/** The page's pure terminal helpers (desktop/renderer/term-kit.js – a classic script with module.exports). */
function termKit() {
  if (!kitCache) {
    const ctx = { globalThis: null };
    ctx.globalThis = ctx;
    vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'desktop', 'renderer', 'term-kit.js'), 'utf8'), ctx);
    kitCache = ctx.ccsTermKit;
  }
  return kitCache;
}

/** The tty of a node-pty process ("/dev/ttys036"), or null (Windows, a fake pty). */
function ptsName(proc) {
  try {
    const n = proc?.ptsName ?? proc?._pty;
    return typeof n === 'string' && n.startsWith('/dev/') ? n : null;
  } catch {
    return null;
  }
}

/**
 * What the Messages view of a terminal session can show: 'claude' (its transcript) · 'hermes' (its rows in
 * ~/.hermes/state.db, 043 – the terminal's text when they cannot be read) · null (shell).
 */
export const messagesSource = (spec) => {
  if (spec?.agent === 'shell') return null;
  // an agent that finds its own session (no id up front) has its source at once; Claude's needs the session id
  const live = adapterOf(spec).live;
  return !live.needsSessionId || spec?.sessionId ? live.messagesSource : null;
};

/**
 * The terminal part of the desktop window and of `domek serve`, in one place: opening a PTY for a registered project
 * (New session, Continue from the history, open a run's session, add/improve with Claude), the history entry of a
 * session (saved when it starts, closed with its summary when it ends – also after the idle timeout), attach /
 * detach of pages, and which history entries have a live terminal.
 * viewer = any key of a page (a WebSocket, a webContents id); send(channel, ...args) delivers to that page.
 */
export function createTermHost(pty, hub, opts = {}) {
  // every message from a send field, the Inbox, … followed until the conversation shows it (the message log)
  const track = createMessageTracker({ read: (info) => data.sessionMessages(info, 0), onChange: () => hub.onChange?.() });
  const terms = createTerminals(pty, { ...opts, track });
  const notKnown = { ok: false, error: 'unknown project' };
  const known = (dir) => data.isKnown(hub, dir);
  // 223: the folders this host keeps terminals of: the projects, and the Assistant's (only the kinds of ASSISTANT_KINDS)
  const hosted = (dir) => known(dir) || (typeof dir === 'string' && dir === assistantRaw());
  // who hosts a sleeping entry ({ pid, host }) – a host of this process that is still open, or another live process
  const hostRef = { pid: process.pid, host: randomBytes(6).toString('hex') };
  LIVE_HOSTS.add(hostRef.host);

  /**
   * what a session kept in the history needs to sleep and wake: respawn() → the spec of its agent again (Claude
   * --resume …, the same permission hook), onSleep → the entry marked asleep with the screen, onWake → running again.
   */
  function sleepHooks(dir, runId, ptyId, { approvals = null, settings = null, via = null } = {}) {
    return {
      respawn: () => {
        const w = data.wakePlan(dir, runId);
        const argv = [...w.argv];
        if (approvals && settings && fs.existsSync(settings)) {
          argv.push('--settings', settings);
          try {
            setTerminalMeta(approvals, { pty: ptyId(), hostPid: process.pid });
          } catch {}
        }
        return { cwd: w.cwd, argv, exec: w.exec || null, agent: w.agent, ...(w.logPath ? { logPath: w.logPath } : {}) };
      },
      onSleep: ({ output, sessionId, last }) => {
        data.sleepSession(dir, runId, { pty: ptyId(), host: hostRef, approvals, settings, output, title: terms.meta(ptyId())?.title || null, via, sessionId, last });
        hub.onChange?.();
      },
      onWake: (pid) => {
        const ok = !!data.wakeSession(dir, runId, pid);
        hub.onChange?.();
        return ok;
      },
    };
  }

  /** the sleeping sessions a host before this one left (a restart of serve) come back – asleep, the same ids. */
  function adoptSleeping() {
    let found = [];
    try {
      found = data.sleepingEntries(hub);
    } catch {}
    for (const { dir, run } of found) {
      const a = run.asleep || {};
      const owner = a.host || {};
      const ownerAlive = owner.pid === process.pid ? LIVE_HOSTS.has(owner.host) : !!owner.pid && isPidAlive(owner.pid);
      if (ownerAlive || !/^t[0-9a-f]{16}$/.test(String(a.pty || '')) || terms.has(a.pty) || data.sleepExpired(run)) continue;
      let buf = '';
      try {
        buf = fs.readFileSync(runFile(dir, run.id, 'term'), 'utf8');
      } catch {}
      const id = a.pty;
      const agent = ptyAgent(run.agent);
      // the permission hook only when its key (checked by the reader, settings path derived from it) was made for
      // this very entry – never a --settings file named by the entry
      const approvals = a.approvals && readTerminalMeta(a.approvals)?.runId === run.id ? a.approvals : null;
      const hooks = sleepHooks(dir, run.id, () => id, { approvals, settings: approvals ? a.settings || null : null, via: a.via || null });
      const onExit = ({ exitCode, signal, idle, output }) => {
        if (approvals) {
          cancelPending(approvals);
          removeApprovals(approvals);
        }
        data
          .finishSession(dir, run.id, { exitCode, signal, idle, output })
          .catch(() => {})
          .finally(() => hub.onChange?.());
      };
      const spec = { agent, sessionId: run.sessionId || null };
      const ok = terms.adopt({
        id,
        buf,
        info: { agent, sessionId: run.sessionId || null, cwd: run.cwd || dir, approvals, ...(Array.isArray(run.sessionIds) && run.sessionIds.length > 1 ? { sessionIds: [...run.sessionIds] } : {}), ...(run.sessionSources ? { sessionSources: { ...run.sessionSources } } : {}), ...(branchInfo(run, run.sessionId, agent) ? { branch: branchInfo(run, run.sessionId, agent) } : {}) },
        onSessions: ({ ids, sources }) => (noteSessionChain(dir, run.id, ids, sources) && hub.onChange?.(), true),
        meta: { title: a.title || run.name, cwd: run.cwd || dir, kind: 'session', command: run.command || null, messages: messagesSource(spec), dir, runId: run.id, ...(a.via ? { via: a.via } : {}) },
        last: Date.parse(a.lastAt || a.at) || Date.now(), // its last activity (catch-up: idle since)
        startedAt: Date.parse(run.startedAt) || Date.now(),
        onExit,
        ...hooks,
      });
      if (!ok) continue;
      try {
        const cur = readRun(dir, run.id);
        if (cur?.asleep) {
          cur.asleep.host = hostRef;
          saveRunJson(dir, cur);
        }
      } catch {}
    }
  }
  if (opts.persist) adoptSleeping();
  setTimeout(() => settleOrphans().catch(() => {}), 1500).unref?.(); // messages a serve before this one left on their way

  // this process speaks for its own pid – an entry it hosts has a terminal here (or is being taken over)
  const takingOver = new Set();
  const unregisterHost = data.registerPtyHost((dir, run, pid) => {
    if (pid !== process.pid) return undefined;
    if (takingOver.has(run.id)) return true;
    if (run.asleep?.pty && terms.has(run.asleep.pty)) return true;
    return terms.list().some((t) => t.dir === dir && t.runId === run.id); // mine, and no terminal of it here
  });

  /**
   * Take over a detached session (running, its host gone): its agent process is stopped – only when it is
   * provably that entry's process – and the session resumes in a new terminal here, in the same entry. An asleep one
   * with no host is adopted and woken; an entry that has ended meanwhile is continued. → a Promise of open()'s result.
   */
  async function takeOver(viewer, send, dir, runId, size) {
    if (!hosted(dir)) return notKnown;
    const liveTerm = () => terms.list().find((t) => t.dir === dir && t.runId === runId);
    const attachLive = () => {
      const t = liveTerm();
      const a = t ? terms.attach(t.id, viewer, send) : null;
      return a ? { ok: true, ...a, runId, reused: true } : null;
    };
    const here = attachLive();
    if (here) return here;
    const run = data.findRun(dir, runId);
    if (!run || run.kind !== 'session' || run.mode === 'chat') return { ok: false, error: 'this entry is not a terminal session' };
    if (run.status !== 'running') return open(viewer, send, dir, 'continue', runId, size);
    if (run.detached === 'asleep') {
      adoptSleeping();
      return attachLive() || { ok: false, error: 'this session could not be taken over – try again in a moment' };
    }
    if (run.detached !== 'process') return { ok: false, error: 'this session is open in a terminal of another domek.sh window – open it there' };
    if (takingOver.has(runId)) return { ok: false, error: 'this session is being taken over already' };
    takingOver.add(runId);
    try {
      // claimed first: from now on this process hosts it, so nobody closes the entry when its old process ends
      const cur = readRun(dir, runId);
      if (!cur || cur.status !== 'running') return { ok: false, error: 'this session has ended meanwhile' };
      const prevHost = cur.hostPid;
      cur.hostPid = process.pid;
      saveRunJson(dir, cur);
      const stopped = await data.stopOrphan(cur);
      if (!stopped.ok) {
        const back = readRun(dir, runId);
        if (back && back.hostPid === process.pid) {
          back.hostPid = prevHost;
          saveRunJson(dir, back);
        }
        return stopped;
      }
      return open(viewer, send, dir, 'takeover', runId, size, { claimed: true });
    } finally {
      takingOver.delete(runId);
      hub.onChange?.();
    }
  }

  const openPrReview = createPrReview(hub, { open, attach, typeWhenReady });
  function open(viewer, send, dir, kind, ref, size, extra = {}) {
    const asst = !known(dir) && isAssistantDir(dir) && ASSISTANT_KINDS.has(kind); // 223
    if (asst) dir = assistantRaw(); // one spelling
    if (kind === 'takeover' && !extra.claimed) return takeOver(viewer, send, dir, ref, size);
    if (Object.hasOwn(SETUP_KINDS, kind)) return openSetup(viewer, send, dir, kind, ref, size);
    if (!asst && !known(dir)) return notKnown;
    if (kind === 'pr-review') return openPrReview(viewer, send, dir, ref, size); // 220
    if (kind === 'continue') {
      const live = terms.list().find((t) => t.dir === dir && t.runId === ref);
      const a = live ? terms.attach(live.id, viewer, send) : null;
      if (a) return { ok: true, ...a, runId: ref, reused: true };
    }
    try {
      // "New session" → Terminal (claude | hermes | shell) and "Continue" from the history keep a history entry – our
      // live session, writable from Messages on the phone; resuming a run's session does not
      const own = asst && kind !== 'takeover' ? assistantPlan(kind, ref) : null;
      if (own?.first) extra = { ...extra, first: own.first };
      const plan = own ? own.plan : kind === 'takeover' ? data.takeOverPlan(dir, ref) : kind === 'session' ? data.customSessionPlan(hub, dir, ref, extra.args || []) : kind === 'continue' ? data.continueSessionPlan(hub, dir, ref) : kind === 'external' ? data.externalSessionPlan(hub, dir, ref) : kind === 'branch' ? data.branchSessionPlan(hub, dir, ref) : null;
      if (plan && extra.cwd) plan.cwd = plan.run.cwd = extra.cwd; // domek claude in a subfolder of the project
      // `domek claude` / `domek hermes` – "Terminal · <folder> · 14:32", not "Custom session · Claude Code"
      if (plan && kind === 'session' && extra.via === 'cli' && plan.agent !== 'shell') plan.title = cliSessionTitle(plan.cwd);
      // a session that starts with a prompt (over MCP, "Review" of a pull request); run: what its entry gets besides.
      // Claude gets it as the last argument (after --session-id; "--" first when it starts with "-"), agy as
      // --prompt-interactive=…, Hermes has it typed in once its TUI is up (typeWhenReady)
      if (plan && extra.first) {
        Object.assign(plan.run, extra.first.run, { prompt: extra.first.prompt });
        if (extra.first.title) plan.title = extra.first.title;
        if (isAgentId(plan.agent)) plan.argv.push(...adapterOf(plan.agent).live.firstPromptArgs(extra.first.prompt));
      }
      const spec = plan ? { kind, cwd: plan.cwd, argv: plan.argv, exec: plan.exec || null, title: plan.title, sessionId: plan.run.sessionId, sessionIds: plan.run.sessionIds || null, sessionSources: plan.run.sessionSources || null, branch: branchInfo(plan.run, plan.run.sessionId, plan.agent), agent: plan.agent, holdWhileViewed: !!extra.hold, logPath: plan.logPath || null, holdInput: asst && !extra.first } : data.sessionSpec(hub, dir, kind, ref);
      const runId = plan ? plan.run.id : kind === 'resume' ? ref : null;
      // one engine per session – the same session open here already: that terminal, not a second claude;
      // live in a terminal of another process, or a chat answering on it: refused
      if (spec.sessionId) {
        const live = terms.bySession(spec.sessionId);
        if (live) {
          const a = terms.attach(live, viewer, send);
          if (a) return { ok: true, ...a, runId: a.runId || null, reused: true };
        }
        if (liveTerminalFor(dir, spec.sessionId)) return { ok: false, error: TERMINAL_BUSY };
        if (busyChatFor(dir, spec.sessionId)) return { ok: false, error: CHAT_BUSY };
      }
      // a live claude asks its permission questions also on the page (Messages, Inbox) – a PermissionRequest
      // hook given with --settings (src/approve.js); the user's own --settings / --bare win (then: terminal only)
      const approvals = spec.agent === 'claude' && terminalApprovals() && !spec.argv.some((a) => /^--(settings|bare)(=|$)/.test(String(a))) ? newTerminalKey() : null;
      if (approvals) {
        try {
          const file = writeTerminalHooks(approvals, { dir, runId, title: spec.title || null, kind, agent: 'claude', sessionId: spec.sessionId || null, hostPid: process.pid }, { execPath: opts.hookExecPath || process.execPath });
          spec.argv = [...spec.argv, '--settings', file];
          spec.approvals = approvals;
        } catch {}
      }
      const endApprovals = () => {
        if (!spec.approvals) return;
        cancelPending(spec.approvals);
        removeApprovals(spec.approvals);
      };
      let entry = null;
      const onExit = ({ exitCode, signal, idle, output }) => {
        endApprovals();
        if (!plan || !entry) return;
        const id = entry.id;
        entry = null;
        data
          .finishSession(dir, id, { exitCode, signal, idle, output })
          .catch(() => {})
          .finally(() => hub.onChange?.());
      };
      const sz = size && typeof size === 'object' ? size : {};
      let opened;
      try {
        // the conversation a live agy learned → its history entry (the live title, one engine per session)
        const onConversation = plan ? (sid) => entry && noteSessionId(dir, entry.id, sid) && hub.onChange?.() : null;
        // 179: claude went on in another conversation (/clear, /resume) – the entry follows (null: no entry yet)
        const onSessions = plan ? ({ ids, sources }) => (entry ? (noteSessionChain(dir, entry.id, ids, sources) && hub.onChange?.(), true) : null) : null;
        // a session kept in the history sleeps after terminalIdleMinutes instead of ending (opts.sleep: false = ends)
        const hooks = plan && opts.sleep !== false ? sleepHooks(dir, plan.run.id, () => opened?.id, { approvals: spec.approvals || null, settings: spec.approvals ? spec.argv[spec.argv.indexOf('--settings') + 1] : null, via: extra.via || null }) : {};
        opened = terms.openSession(spec, { cols: sz.cols, rows: sz.rows, onExit, onConversation, onSessions, seed: plan?.seed || '', meta: { dir, runId, ...(extra.via ? { via: extra.via } : {}) }, ...hooks });
      } catch (e) {
        endApprovals();
        throw e;
      }
      const { id, pid } = opened;
      if (spec.approvals) setTerminalMeta(spec.approvals, { pty: id, runId: plan ? plan.run.id : runId });
      if (plan) {
        entry = kind === 'continue' ? data.continueSession(dir, plan, pid) : kind === 'takeover' ? data.wakeSession(dir, plan.run.id, pid) : data.startSession(dir, plan, pid);
        hub.onChange?.();
      }
      if (own?.first && adapterOf(plan.agent).live.typeFirstMessage) typeWhenReady(id, own.first.prompt);
      if (!viewer) return { ok: true, id, pid, runId: entry?.id || runId }; // nobody watches it yet
      const a = terms.attach(id, viewer, send);
      if (sz.cols && sz.rows) terms.resize(id, sz.cols, sz.rows, viewer); // remembered for "the last one who types"
      return { ok: true, ...a, runId: entry?.id || runId };
    } catch (err) {
      return { ok: false, error: err.message, ...(err.missingAgent ? { missing: err.missingAgent } : {}) };
    }
  }

  /**
   * "Install" / "Sign in" of an agent (Settings → Agents): its official installer or sign-in in a visible
   * terminal in the home folder – not bound to a project (the first start may have none), no history entry, nothing
   * summarized. The page names only the agent and the action; the command comes from src/agents.js.
   */
  function openSetup(viewer, send, dir, kind, ref, size) {
    try {
      const spec = setupPlan(SETUP_KINDS[kind], String(ref ?? ''));
      const sz = size && typeof size === 'object' ? size : {};
      const { id } = terms.openSession(spec, { cols: sz.cols, rows: sz.rows, onExit: () => forgetVersions(), meta: { dir: known(dir) ? dir : null, setup: spec.agentId } });
      const a = terms.attach(id, viewer, send);
      return { ok: true, ...a, runId: null, setup: { agent: spec.agentId, action: kind, command: spec.command } };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  }

  /**
   * `domek claude [args]` / `domek hermes` / `domek shell` (036, local socket only): a session in any folder – a folder that
   * is not a project yet is added to the list first (the user ran it there on purpose) – kept in the history like
   * New session, so the phone shows it in Active (● live) and can attach to it.
   */
  function start(viewer, send, { cwd, agent, args, cols, rows } = {}) {
    const size = { cols, rows };
    if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) return { ok: false, error: 'cwd must be an absolute path' };
    let dir;
    try {
      if (!fs.statSync(cwd).isDirectory()) return { ok: false, error: `not a folder: ${cwd}` };
      dir = canon(cwd);
    } catch {
      return { ok: false, error: `no such folder: ${cwd}` };
    }
    if (!['claude', 'hermes', 'shell'].includes(agent)) return { ok: false, error: `unknown agent "${agent}"` };
    if (isAssistantDir(dir)) return { ok: false, error: 'this is the Assistant\'s folder – open the Assistant in the Inbox' }; // 223: never a project
    let added = false;
    // a subfolder of a project (domek claude in my-app/src): the session belongs to that project, it runs in the subfolder
    let workDir = null;
    for (let up = path.dirname(dir); !known(dir) && up !== path.dirname(up); up = path.dirname(up)) {
      if (known(up)) {
        workDir = dir;
        dir = up;
      }
    }
    if (!known(dir)) {
      // a folder with its own domek.json (a cloned repo…) may name any command and tasks: never trusted silently –
      // it is listed for approval (like a folder found on disk) and the user approves it first
      if (fs.existsSync(configPath(dir))) {
        try {
          registerProject(dir, { explicit: false });
          hub.onChange?.();
        } catch {}
        return { ok: false, error: `this folder has its own ${path.basename(configPath(dir))} that you have not approved yet – approve it in the app (Projects) or: domek projects approve "${dir}", then run this again` };
      }
      try {
        // like "Add folder" in the app: an empty domek.json when there is none (a project without one is an error card)
        saveConfig(dir, emptyConfig(defaultCommand()));
        registerProject(dir);
        added = true;
        try {
          hub.get?.(dir);
        } catch {}
        hub.onChange?.();
      } catch (e) {
        return { ok: false, error: `could not add the folder: ${e.message}` };
      }
      if (!known(dir)) return { ok: false, error: 'this server only serves one project (domek serve --dir) – the folder is not part of it' };
    }
    const r = open(viewer, send, dir, 'session', agent, size, { args: Array.isArray(args) ? args.map(String) : [], hold: true, via: 'cli', cwd: workDir });
    return r.ok ? { ...r, dir, added } : r;
  }

  /**
   * 040 e3 (local socket only – the domek-control MCP server): a Claude / Hermes session of a registered project with
   * a first prompt, started by an agent. No folder registration, no arguments from the caller, no viewer attached – it
   * shows in Active / Messages like any session and the user can open it. → { ok, id (PTY), runId (history entry) }
   */
  function startMcp({ dir, agent, prompt, origin = null, depth = 1 } = {}) {
    if (typeof dir !== 'string' || !known(dir)) return notKnown;
    // (187 e1: an automations-only agent – Codex – has no live session yet)
    if (!sessionAgentOk(agent)) return { ok: false, error: `unknown agent "${String(agent).slice(0, 20)}" (allowed: ${idList(ADAPTER_IDS.filter(sessionAgentOk))})` };
    const text = String(prompt ?? '').trim();
    if (!text) return { ok: false, error: 'empty prompt' };
    if (text.length > 50_000) return { ok: false, error: 'the prompt is too long' };
    const o = origin && typeof origin === 'object' && !Array.isArray(origin) ? { ...origin, by: 'mcp' } : { by: 'mcp' };
    const r = open(null, null, dir, 'session', agent, {}, { via: 'mcp', first: { prompt: text, run: { via: 'mcp', origin: o, mcpDepth: Number.isInteger(depth) && depth > 0 ? depth : 1 } } });
    if (r.ok && adapterOf(agent).live.typeFirstMessage) typeWhenReady(r.id, text);
    return r;
  }

  /**
   * Hermes takes no first prompt as an argument that keeps it interactive: the prompt is typed in like Send in Messages
   * once its TUI is up – its session is known (breadcrumb, 043) or it printed something and went quiet for a moment.
   */
  function typeWhenReady(id, text, { quietMs = 1500, maxMs = 30_000 } = {}) {
    const t0 = Date.now();
    let seen = 0;
    let quietSince = 0;
    const tick = setInterval(() => {
      const info = terms.info(id);
      const m = terms.list().find((x) => x.id === id);
      if (!info || !m) return clearInterval(tick);
      const out = m.lastAt || 0;
      if (out !== seen) {
        seen = out;
        quietSince = Date.now();
      }
      let up = false;
      try {
        up = !!liveHermesSession(info);
      } catch {}
      const quietFor = quietSince && m.lastAt > m.startedAt ? Date.now() - quietSince : 0;
      if ((up && quietFor >= 500) || quietFor >= quietMs || Date.now() - t0 > maxMs) {
        clearInterval(tick);
        terms.reply(id, text);
      }
    }, 250);
    tick.unref?.();
  }

  /** Messages of a live session for the local socket (the MCP server) – no attached viewer needed. */
  async function messagesOf(id, since) {
    const m = typeof id === 'string' ? terms.meta(id) : null;
    if (!m) return { ok: false, gone: true, error: 'this session has ended' };
    if (!hosted(m.dir)) return notKnown;
    const info = terms.info(id);
    const r = await data.sessionMessages(info, since);
    const aq = info && isAgentId(info.agent) && adapterOf(info.agent).live.screenQuestions ? terms.agyQuestionOf(id) : null;
    const row = terms.list().find((x) => x.id === id);
    return r?.ok ? withAgyQuestion({ ...r, ...(info?.approvals ? { approvalKey: info.approvals, approvals: pendingRequests(info.approvals) } : {}), ...(terms.trustOf(id) ? { trust: true } : {}), question: row?.question || null }, aq) : r;
  }
  /** agy's open question on its screen → the Messages answer: the card, not "working" dots. */
  const withAgyQuestion = (r, q) => (q && r?.ok ? { ...r, question: q, working: false, waiting: true } : r);

  /** A page comes back to a live PTY (by its id): only a terminal of a registered project. */
  function attach(viewer, send, id, size, from) {
    const m = typeof id === 'string' ? terms.meta(id) : null;
    if (!m) return { ok: false, gone: true, error: 'this terminal has ended' };
    if (!m.setup && !hosted(m.dir)) return notKnown;
    const a = terms.attach(id, viewer, send, { from: from ?? null });
    if (!a) return { ok: false, gone: true, error: 'this terminal has ended' };
    if (size && typeof size === 'object') terms.resize(id, size.cols, size.rows, viewer);
    return { ok: true, ...a };
  }

  /**
   * `domek attach` without an id: the live terminals of registered projects (newest first). 166: sleeping / waking go
   * along – the desktop app's Active (remote-terms list) showed a sleeping session of the serve as working / idle.
   */
  const list = () =>
    terms
      .list()
      .filter((t) => hosted(t.dir))
      .sort((a, b) => b.startedAt - a.startedAt)
      .map((t) => ({ id: t.id, dir: t.dir, runId: t.runId || null, title: t.title, agent: t.agent, kind: t.kind, messages: t.messages ?? null, via: t.via || null, startedAt: t.startedAt, lastAt: t.lastAt, ...(typeof t.busy === 'boolean' ? { busy: t.busy } : {}), viewers: t.viewers, waiting: t.waiting || null, question: t.question || null, approvalKey: terms.info(t.id)?.approvals || null, ...(t.trust ? { trust: true } : {}), ...(t.sleeping ? { sleeping: true } : {}), ...(t.waking ? { waking: true } : {}) }));

  /** Inbox actions on a live terminal of a registered project – no attached page needed (the Inbox is not one). */
  const ofKnown = (id, fn) => {
    const m = typeof id === 'string' ? terms.meta(id) : null;
    if (!m) return { ok: false, gone: true, error: 'this session has ended' };
    return hosted(m.dir) ? fn() : notKnown;
  };

  /**
   * One write of a page, confirmed: { ok } · { ok, duplicate } (a Retry of what was typed already) · { ok: false, error }.
   * msg (a message from the send field: { id, i, of, text, sent, via }) goes to the message log – agents' sessions only,
   * never what is typed into a shell. { again }: the process that had its first pieces is gone (slept, serve restarted) –
   * an Enter alone would be "delivered" without the text; { done }: the conversation has it already. A Promise then.
   */
  function writeMsg(viewer, id, d, { key = null, msg = null } = {}) {
    if (typeof id !== 'string' || !terms.attached(id, viewer)) return { ok: false, error: 'this window is not connected to the session – try again' };
    const m = msg && typeof msg === 'object' && validMessageId(msg.id) && isAgentId(terms.info(id)?.agent) ? msg : null;
    const i = Number(m?.i) || 0;
    const seen = writeKeySeen(id, key);
    const go = () => {
      if (m && typeof m.text === 'string') track.begin(id, { id: m.id, text: m.text, sent: typeof m.sent === 'string' ? m.sent : null, at: m.at, via: m.via }, terms.meta(id), terms.info(id));
      if (m && terms.trustOf(id)) return track.refused(id, m.id, trustWaits(terms.info(id)?.agent)), { ok: false, error: trustWaits(terms.info(id)?.agent) }; // its Enter would say "Yes"
      const r = terms.write(id, String(d ?? ''), viewer);
      if (r === false) return { ok: false, gone: true, error: (m && track.reasonOf(m.id)) || 'the session has ended' };
      writeKeyAdd(id, key);
      if (m) track.piece(id, m.id, { kept: r === 'queued', last: i >= (Number(m.of) || 1) - 1 && !m.more });
      return { ok: true };
    };
    // the Inbox sent it again meanwhile (reply): on its way – this Retry of the whole message types nothing
    if (m && !seen && !i && typeof m.text === 'string' && track.has(id, m.id)) return { ok: true, duplicate: true, done: true };
    if (m && !track.has(id, m.id) && (seen || readMessage(m.id))) {
      return track.verdict(m.id).then((e) => {
        if (e?.state === 'arrived') return { ok: true, duplicate: true, done: true };
        if (seen && e?.state === 'unconfirmed' && e.sent) return { ok: true, duplicate: true }; // a command: not run twice
        writeKeysDrop(id, `${m.id}.`);
        return i > 0 ? { ok: false, again: true, error: 'the session restarted meanwhile – send it again' } : terms.attached(id, viewer) ? go() : { ok: false, gone: true, error: 'the session has ended' };
      });
    }
    return seen ? { ok: true, duplicate: true } : go();
  }
  /**
   * A reply without an attached page (Inbox, notifications, an agent over MCP) – logged like the others. o: { mid, via }.
   * { again: true }: a message of the log that did not arrive (mid) goes out once more – a Promise then (track.again).
   */
  function reply(id, text, o, sent = null) {
    return ofKnown(id, () => {
      const mid = validMessageId(o?.mid) ? o.mid : newMessageId();
      if (o?.again) return track.again(id, mid, terms.meta(id)).then((r) => r.answer || (track.has(id, mid) ? { ok: true, duplicate: true } : (writeKeysDrop(id, mid), reply(id, r.sent || r.text, { mid, via: o.via }, r))));
      if (writeKeySeen(id, mid)) return { ok: true, duplicate: true };
      const t = String(text ?? '');
      if (t.trim() && isAgentId(terms.info(id)?.agent)) track.begin(id, { id: mid, text: sent?.text || t.trim(), sent: sent?.sent, via: typeof o?.via === 'string' ? o.via : 'inbox' }, terms.meta(id), terms.info(id));
      const r = terms.reply(id, t);
      if (!r.ok) track.refused(id, mid, r.error);
      else {
        writeKeyAdd(id, mid);
        track.piece(id, mid, { kept: !!r.woken, last: true });
      }
      return r;
    });
  }

  /** history rows / the run detail of a project: live = the id of the PTY that hosts that entry right now. */
  function liveRuns(dir) {
    const out = new Map();
    for (const t of terms.list()) if (t.dir === dir && t.runId) out.set(t.runId, t.id);
    return out;
  }
  function annotateProject(view) {
    if (!view || !Array.isArray(view.runs)) return view;
    const live = liveRuns(view.dir);
    if (!live.size) return view;
    return { ...view, runs: view.runs.map((r) => (live.has(r.id) ? { ...r, live: live.get(r.id) } : r)) };
  }
  function annotateRun(dir, view) {
    if (!view) return view;
    const live = liveRuns(dir).get(view.id);
    return live ? { ...view, live } : view;
  }

  /** Stop on a session entry this host keeps a terminal of (awake or asleep) = End session there. */
  function stopRun(dir, runId) {
    const t = terms.list().find((x) => x.dir === dir && x.runId === runId);
    if (t && terms.kill(t.id) !== false) return { ok: true, ended: true };
    return data.stopRunning(dir, runId);
  }

  return {
    terms,
    open,
    assistant: assistantHost({ terms, open, messagesOf, reply }), // 223
    stopRun,
    start,
    startMcp,
    messagesOf,
    list,
    attach,
    detach: (viewer, id) => terms.detach(viewer, id ?? null),
    attached: (viewer, id) => typeof id === 'string' && terms.attached(id, viewer),
    writeMsg,
    write: (viewer, id, d) => terms.attached(id, viewer) && terms.write(id, String(d ?? ''), viewer) !== false,
    resize: (viewer, id, cols, rows) => terms.attached(id, viewer) && terms.resize(id, Number(cols), Number(rows), viewer),
    kill: (viewer, id) => terms.attached(id, viewer) && terms.kill(id),
    // a page that shows this terminal says so (attached pages only); the Inbox's reply / answer to a question
    watch: (viewer, id) => terms.attached(id, viewer) && terms.watch(id),
    // 248: Mark as read by the session's mark key (183: "<dir>\n<runId>" or "term:<pty>") – its finished turn is seen
    markRead: (key) => list().filter((t) => key === `term:${t.id}` || (t.runId && key === `${t.dir}\n${t.runId}`)).some((t) => terms.markSeen(t.id)),
    reply,
    answer: (id, qid, answers) => ofKnown(id, () => terms.answer(id, qid, answers)),
    // only a session this page is attached to; an ended or foreign one answers like a missing one
    // with the questions of its claude waiting for an answer (approvals: key + the requests of src/approve.js)
    // a Promise for Hermes (043: its state.db is read by a child process) – callers await it
    // sent: the ids of the page's own messages not settled yet → out: what the message log knows about them
    messages: async (viewer, id, since, sent = null) => {
      const info = typeof id === 'string' && terms.attached(id, viewer) ? terms.info(id) : null;
      const r0 = await data.sessionMessages(info, since);
      const r = r0?.ok ? { ...r0, ...(Array.isArray(sent) && sent.length ? { out: track.statesOf(sent) } : {}), ...(terms.trustOf(id) ? { trust: true } : {}) } : r0;
      if (info && isAgentId(info.agent) && adapterOf(info.agent).live.screenQuestions) return withAgyQuestion(r, terms.agyQuestionOf(id));
      return r?.ok && info?.approvals ? { ...r, approvalKey: info.approvals, approvals: pendingRequests(info.approvals) } : r;
    },
    // one sub-agent of a session this page is attached to (read-only)
    subagent: (viewer, id, agentId) => data.sessionSubagent(typeof id === 'string' && terms.attached(id, viewer) ? terms.info(id) : null, String(agentId ?? '')),
    liveRuns,
    annotateProject,
    annotateRun,
    renameSession,
    // serve stops – sessions that can sleep are saved asleep (the next serve adopts them); the desktop app's own
    // terminals (no persist) end as before
    killAll: () => {
      LIVE_HOSTS.delete(hostRef.host);
      unregisterHost();
      track.stop();
      if (opts.persist) terms.sleepAll();
      else terms.killAll();
    },
    adoptSleeping,
  };

  /** ✎ (030): the history entry gets the name (appdata) and a live terminal of that entry shows it in its head. */
  function renameSession(dir, ref, name) {
    const r = data.renameSessionFor(hub, dir, ref, name);
    if (!r.ok || r.kind !== 'run') return r;
    for (const t of terms.list()) {
      if (t.dir !== dir || t.runId !== r.id) continue;
      const m = terms.meta(t.id);
      if (!m) continue;
      if (r.locked) {
        if (m.autoTitle === undefined) m.autoTitle = m.title;
        m.title = r.name;
      } else if (m.autoTitle !== undefined) {
        m.title = m.autoTitle;
        delete m.autoTitle;
      }
    }
    return r;
  }
}

/** the terminal hosts of this process that are open (a sleeping entry of one of them is not adopted). */
const LIVE_HOSTS = new Set();

/** A terminal size from the page: a whole number 1–1000, else the fallback. */
function dim(v, fallback) {
  const n = Math.floor(Number(v));
  return Number.isFinite(n) && n >= 1 && n <= 1000 ? n : fallback;
}
