// the Claude Code adapter – everything a session of Claude Code needs from domek.sh, in one place (the registry:
// ./index.js; the contract every adapter keeps: test/agent-adapters.test.js).
//
// Module top level stays free of calls into the modules it imports (session.js / external.js import the registry
// back – the cycle is fine while nothing is used before every module has loaded).
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { defaultCommand } from '../core/registry.js';
import { CHAT_PERMISSION_MODES, CHAT_DEFAULT_MODE, UUID_RE } from './meta.js';
import { claudeSessionArg, claudeTranscriptPath, fromClaudeTranscript, titlePrompt } from '../sessions/transcript-utils.js';
import { claudeNameArgs } from '../core/names.js';
import { listClaudeExternal, claudeExternalView, claudeImportEvents } from '../sessions/external-readers.js';
import { claudeRunArgs, claudeReviewArgs } from '../sessions/run-args.js';
import { claudeSessionMessages, claudeSessionSubagentThread, claudeLiveBg } from './claude-live.js';
import { chatEntries } from '../sessions/chat-entries.js';
import { BG_ADAPTERS } from '../bg/index.js';

const livePrompts = new Map(); // sessionId → { key, prompt, path }

/** 185: a branch whose own transcript is not written yet (its parent's still is) – it is forked again, not resumed. */
const unwrittenBranch = (run) => !!(run?.parentSessionId && UUID_RE.test(String(run.parentSessionId)) && !claudeTranscriptPath(run.sessionId) && claudeTranscriptPath(run.parentSessionId));
const branchArgv = (run) => ['--resume', run.parentSessionId, '--fork-session', '--session-id', run.sessionId];

export default {
  id: 'claude',
  label: 'Claude Code',
  short: 'Claude',
  bin: 'claude',
  /** The CLI of a new session: the project's Claude Code command (an approved domek.json), else the global one. */
  defaultCommand: () => defaultCommand(),
  newSessionCommand: (projectCommand) => projectCommand || defaultCommand(),
  /** The CLI an existing entry continues / wakes with. */
  sessionCommand: (run, projectCommand) => run.claudeCommand || run.command || projectCommand || defaultCommand(),
  /** A log file of its own next to the entry (runs/<id>.<ext>) – none for Claude. */
  logFile: null,
  /**
   * argv of a new interactive session. Claude gets its id up front (--session-id), unless the user's own arguments
   * pick the session (`domek claude --resume <id>` / `-c` / `--session-id <id>`). → { argv, sessionId }
   */
  startArgs({ parts, extra }) {
    const own = claudeSessionArg(extra);
    // 185: --resume <id> --fork-session = a copy under a new id – that id is given up front (--session-id, allowed by
    // Claude Code only together with --fork-session), so Messages and "one engine per session" know it at once
    if (own && extra.includes('--fork-session')) {
      const i = extra.indexOf('--session-id');
      if (i >= 0 && UUID_RE.test(String(extra[i + 1] || ''))) return { argv: [...parts, ...extra], sessionId: extra[i + 1] };
      const sessionId = randomUUID();
      return { argv: [...parts, ...extra, '--session-id', sessionId], sessionId };
    }
    const sessionId = own ? own.id : randomUUID();
    return { argv: [...parts, ...extra, ...(own ? [] : ['--session-id', sessionId])], sessionId };
  },
  /** Continue a closed entry: the user's name goes with it (--name, 030). */
  continueArgs: ({ parts, run }) => [...parts, ...claudeNameArgs(run), ...(unwrittenBranch(run) ? branchArgv(run) : ['--resume', run.sessionId])],
  /** Wake a sleeping entry (064): --resume when its transcript exists, else the same id again (nothing was said). */
  wakeArgs({ parts, run }) {
    if (!run.sessionId) throw new Error('this session has no id – it cannot be resumed');
    // 185: a branch nobody wrote in yet has no transcript of its own – it forks from its parent again (same new id)
    if (unwrittenBranch(run)) return [...parts, ...claudeNameArgs(run), ...branchArgv(run)];
    return [...parts, ...claudeNameArgs(run), ...(claudeTranscriptPath(run.sessionId) ? ['--resume', run.sessionId] : ['--session-id', run.sessionId])];
  },
  /** 185: Branch – `--resume <parent> --fork-session` (startArgs adds the new --session-id). */
  branch: { args: (parentSessionId) => ['--resume', parentSessionId, '--fork-session'] },
  noSessionIdMessage: 'this session has no id – it cannot be continued',
  /** Extra arguments of a resumed automation run in a terminal (the entry's name). */
  nameArgs: (run) => claudeNameArgs(run),
  /** The transcript of an ended session → { t } (t: fromClaudeTranscript shape; no transcript = an empty one). */
  async readTranscript({ run }) {
    // 179: a terminal that went through /clear or /resume – every conversation of it, a separator between them
    const ids = Array.isArray(run.sessionIds) ? run.sessionIds.filter((id) => typeof id === 'string') : [];
    if (ids.length > 1) {
      const parts = [];
      for (const id of ids) {
        const p = claudeTranscriptPath(id);
        if (!p) continue;
        try {
          parts.push({ id, t: fromClaudeTranscript(fs.readFileSync(p, 'utf8')) });
        } catch {}
      }
      if (parts.length > 1) {
        const t = { events: [], prompts: [], model: null, tokens: null, notices: {}, noticeInfo: {}, taskNotices: {}, bgSignals: [], systemNotes: 0 };
        for (const [i, { id, t: x }] of parts.entries()) {
          if (i) t.events.push({ type: 'zenobot', subtype: 'session', source: run.sessionSources?.[id] || null, text: 'New conversation' });
          t.events.push(...x.events);
          t.prompts.push(...x.prompts);
          t.model = x.model || t.model;
          if (x.tokens) t.tokens = { input: (t.tokens?.input || 0) + (x.tokens.input || 0), output: (t.tokens?.output || 0) + (x.tokens.output || 0) };
          Object.assign(t.notices, x.notices);
          Object.assign(t.noticeInfo, x.noticeInfo);
          Object.assign(t.taskNotices, x.taskNotices);
          t.bgSignals.push(...(x.bgSignals || []));
          t.systemNotes += x.systemNotes || 0;
        }
        return { t };
      }
      if (parts.length === 1) return { t: parts[0].t };
    }
    const p = claudeTranscriptPath(run.sessionId);
    if (p) {
      try {
        return { t: fromClaudeTranscript(fs.readFileSync(p, 'utf8')) };
      } catch {}
    }
    return { t: null };
  },
  /** Where its transcript is (journal: the last activity of a live session). */
  transcriptFile: (sessionId) => claudeTranscriptPath(sessionId),
  /** The stored conversation as stream-json events (journal: a session without its own copy yet). */
  storedEvents(sessionId) {
    const p = claudeTranscriptPath(sessionId);
    if (!p || fs.statSync(p).size >= 30 * 1024 * 1024) return [];
    return fromClaudeTranscript(fs.readFileSync(p, 'utf8')).events;
  },
  /** The first prompt of a live session (its title while it runs); '' when none yet. Re-read only when the file changed. */
  liveFirstPrompt(sessionId) {
    if (!sessionId) return '';
    const c = livePrompts.get(sessionId) || { key: '', prompt: '', path: null };
    if (c.prompt) return c.prompt;
    try {
      c.path ||= claudeTranscriptPath(sessionId);
      if (c.path) {
        const st = fs.statSync(c.path);
        const key = `${st.size}:${st.mtimeMs}`;
        if (key !== c.key) {
          c.key = key;
          const fd = fs.openSync(c.path, 'r');
          try {
            const buf = Buffer.alloc(Math.min(st.size, 512 * 1024)); // the first prompt is near the top
            fs.readSync(fd, buf, 0, buf.length, 0);
            c.prompt = titlePrompt(fromClaudeTranscript(buf.toString('utf8')).prompts);
          } finally {
            fs.closeSync(fd);
          }
        }
      }
    } catch {
      c.path = null;
    }
    if (livePrompts.size > 500) livePrompts.clear();
    livePrompts.set(sessionId, c);
    return c.prompt;
  },
  modelLabel: (model) => model || null,
  /** Sessions run in the folder outside domek.sh (src/external.js). */
  external: {
    idOk: (id) => typeof id === 'string' && UUID_RE.test(id),
    list: (dir, opts) => listClaudeExternal(dir, opts),
    view: (dir, id, now) => claudeExternalView(dir, id, now),
    importEvents: (dir, id) => claudeImportEvents(dir, id),
    continueAsChat: true,
  },
  /** TUI task list: the mark after a task's name (none for the default agent). */
  tag: '',
  /** Model names are free text (true) or Claude's aliases / claude-… names, checked (false). */
  freeModel: false,
  /** The task form's model field when it is free text ('' = a list of Claude's aliases). */
  modelPlaceholder: '',
  /** Only bypassPermissions maps to a flag of its own; the other permission modes are n/a (Hermes). */
  bypassOnly: false,
  /** The run details' cost line when a run reported none. */
  noCostNote: '—',
  /** Automation runs (runner.js). */
  run: {
    /** argv after the command's own words, for a fresh start or a --resume. */
    args: (o) => claudeRunArgs(o),
    io: true, // inputs / outputs: the run's MCP tools (and the outbox)
    promptOnStdin: true,
    stderrPerLeg: false, // store.finishAgent reads stderr per leg for the other agents
    noSessionReason: () => 'this run has no session',
  },
  /** check domek (review.js): read-only print mode; null = this agent cannot review (Claude Code reviews for it). */
  review: { args: (run, usageFile, pre) => claudeReviewArgs(run, usageFile, pre), inlineFiles: false, stderrPerLeg: false },
  /** A chat (chat.js: one headless run per message); null = no chat mode. Getters: chat.js imports this registry back. */
  chat: {
    get modes() {
      return CHAT_PERMISSION_MODES;
    },
    get defaultMode() {
      return CHAT_DEFAULT_MODE;
    },
    toolLists: true, // allowed / disallowed tools
    approvals: true, // mode "ask": questions on the page while a turn runs
    subagents: true,
    checkCommandAtStart: false, // the command is checked per message
  },
  /**
   * 223: the Assistant (Inbox) as a terminal session of this agent – args: what its command gets at every start, for
   * this session only: the MCP server of the Assistant and the tools it may use without a question. The "=" form: both
   * options take many values, a following prompt would be read as one more. No adapter part = cannot be the Assistant.
   * The whole contract and the other agents: ./assistant-launch.js.
   */
  assistant: { args: ({ mcpConfig, allowed }) => [`--mcp-config=${mcpConfig}`, `--allowedTools=${allowed.join(',')}`] },
  /** Live state in the built-in terminal (terminal.js, chat.js sessionMessages). */
  live: {
    messagesSource: 'claude',
    needsSessionId: true,
    messages: (info, since) => claudeSessionMessages(info, since),
    subagentThread: (info, agentId) => claudeSessionSubagentThread(info, agentId),
    /** 237: the live conversation's background tasks (Task[]) – a session with work in the background is busy. */
    bg: (info) => claudeLiveBg(info),
    /** An MCP-started session's first prompt as argv (Hermes: none – typed in once its TUI is up). */
    firstPromptArgs: (prompt) => (prompt.startsWith('-') ? ['--', prompt] : [prompt]),
    typeFirstMessage: false,
    /** Its id shows up only while it runs: a typed-in session ended before that is closed, not slept. */
    idWhileRunning: false,
    screenQuestions: false, // asks on its screen only (agy) – parsed from the PTY output
  },
  /**
   * its background work (src/bg) – sub-agents and background commands of one session's entries →
   * { bg (the pages' Task[]), subagents, shells (older shapes) }; tasks: the model itself (with why…). null = none yet.
   */
  bg: {
    session: (entries, opts) => BG_ADAPTERS.claude.session(entries, opts),
    tasks: (entries, opts) => BG_ADAPTERS.claude.tasks(entries, opts),
    /**
     * 135 e3b (D15): the background tasks of a history entry that has ended (a terminal session, a run) – read from
     * Claude Code's own transcript of its session id (else from the entry's stream, without notices); never live.
     */
    history(run, events = []) {
      const p = run?.sessionId ? claudeTranscriptPath(run.sessionId) : null;
      let c = null;
      try {
        const st = p ? fs.statSync(p) : null;
        if (st && st.size < 30 * 1024 * 1024) {
          const key = `${st.size}:${st.mtimeMs}`;
          c = historyCache.get(p);
          if (!c || c.key !== key) {
            const t = fromClaudeTranscript(fs.readFileSync(p, 'utf8'));
            c = { key, entries: chatEntries(t.events), signals: t.bgSignals };
            if (historyCache.size > 20) historyCache.clear();
            historyCache.set(p, c);
          }
        }
      } catch {
        c = null;
      }
      const entries = c ? c.entries : chatEntries(events || []);
      return BG_ADAPTERS.claude.session(entries, { transcriptPath: c ? p : null, sessionId: run?.sessionId || null, signals: c ? c.signals : [], live: false }).bg;
    },
  },
};
const historyCache = new Map(); // transcript → { key, entries, signals } (history entries' cards, e3b D15)
