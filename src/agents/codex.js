// the OpenAI Codex CLI (`codex`) adapter (registry: ./index.js, contract: test/agent-adapters.test.js).
// 187 e1: automations – `codex exec --json` (flags and stream: src/runner.js codexArgs, store.js fromCodex).
// 187 e2: live sessions – interactive `codex` in a PTY; its thread id is found in its own session files
// ($CODEX_HOME/sessions/…/rollout-…-<id>.jsonl, src/codex-live.js: the first interactive thread of the folder started
// after the terminal), Continue / wake = `codex resume <id>`, Branch = `codex fork <id>`, Messages from the rollout.
// No sandbox / approval flags from domek.sh (DECYZJE 2026-12-13): codex runs by its own config.toml.
// Sources: codex-rs/cli/src/main.rs (`codex [OPTIONS] [PROMPT]`, resume, fork), tui/src/cli.rs – github.com/openai/codex.
import { defaultCodexCommand } from './meta.js';
import { codexRunArgs } from '../sessions/run-args.js';
import { readCodexThread, findRollout, codexFirstPrompt, codexSessionMessages, codexThreadsSince, isCodexThreadId } from './codex-live.js';

/** `codex fork <parent>` – a new thread with the parent's history (its id is read from its session file). */
const forkArgs = (parentSessionId) => ['fork', parentSessionId];

import { codexAssistant } from './assistant-launch.js';

export default {
  id: 'codex',
  label: 'OpenAI Codex',
  short: 'Codex',
  bin: 'codex',
  defaultCommand: () => defaultCodexCommand(),
  newSessionCommand: () => defaultCodexCommand(),
  sessionCommand: (run) => run.command || defaultCodexCommand(),
  logFile: null,
  // `resume <id>` / `fork <id>` among the user's own arguments: that thread (fork: a new one, found later)
  startArgs({ parts, extra }) {
    const own = extra[0] === 'resume' && isCodexThreadId(extra[1]) ? extra[1] : null;
    return { argv: [...parts, ...extra], sessionId: own };
  },
  // interactive Codex resumes with a subcommand, not a flag: `codex resume <id>`; a branch nobody wrote in yet (no
  // thread of its own) forks from its parent again
  continueArgs: ({ parts, run }) => [...parts, ...(run.sessionId ? ['resume', run.sessionId] : run.parentSessionId ? forkArgs(run.parentSessionId) : [])],
  wakeArgs: ({ parts, run }) => [...parts, ...(run.sessionId ? ['resume', run.sessionId] : run.parentSessionId ? forkArgs(run.parentSessionId) : [])],
  /** runner.js resumeArgv ("Open session" / `domek resume` of a run): `codex resume <thread id>` in the run's folder. */
  resumeArgv: (parts, sessionId) => [...parts, 'resume', sessionId],
  noSessionIdMessage: 'no Codex thread id was found for this entry – it cannot be continued',
  nameArgs: () => [],
  /**
   * the thread of the session (known, else the first interactive one of its folder since it started) → { t,
   * sessionId } · { t: null, note } (kept) · { t: null } (nothing there: an empty session is dropped).
   */
  async readTranscript({ dir, run }) {
    let id = isCodexThreadId(run.sessionId) ? run.sessionId : null;
    if (!id) {
      const from = Date.parse(run.firstStartedAt || run.startedAt);
      id = Number.isFinite(from) ? codexThreadsSince(run.cwd || dir, from)[0]?.id || null : null;
    }
    if (!id) return { t: null };
    const t = readCodexThread(id);
    if (!t) return { t: null, sessionId: id, note: 'no transcript – the Codex session file could not be read' };
    return { t: { events: t.events, prompts: t.prompts, model: t.model, tokens: t.tokens }, sessionId: id };
  },
  transcriptFile: (sessionId) => findRollout(sessionId),
  storedEvents: (sessionId) => readCodexThread(sessionId)?.events || [],
  liveFirstPrompt: (sessionId) => (sessionId ? codexFirstPrompt(sessionId) : ''),
  modelLabel: (model) => model || null,
  external: {
    idOk: () => false, // Codex threads started outside domek.sh are not listed (yet)
    list: () => [],
    view: () => ({ ok: false, error: 'Codex sessions started outside domek.sh are not listed yet' }),
    importEvents: () => [],
    continueAsChat: false,
  },
  tag: 'codex',
  freeModel: true, // OpenAI model names (Codex's /model list) – Claude names are skipped
  modelPlaceholder: 'Codex default · an OpenAI model name (Codex /model)',
  bypassOnly: false,
  noCostNote: 'n/a (Codex reports tokens only)',
  run: {
    args: (o) => codexRunArgs(o),
    io: true, // the outbox only (--add-dir), no MCP
    promptOnStdin: true, // `codex exec … -` reads it from stdin
    stderrPerLeg: true,
    noSessionReason: (run) => (run.status === 'running' ? 'Codex reports its thread id when the run starts – try again in a moment' : 'Codex did not report a thread id for this run – nothing to resume'),
  },
  // no read-only review verified yet – Claude Code reviews (and verifies) its runs
  review: null,
  chat: null, // live sessions only (a terminal: codex resume)
  // 185: Branch – `codex fork <id>` (codex-rs/cli/src/main.rs ForkCommand: a new thread, forked_from_id = the parent)
  branch: { args: forkArgs },

  assistant: codexAssistant, // 223
  live: {
    messagesSource: 'codex',
    needsSessionId: false,
    messages: (info, since) => codexSessionMessages(info, since),
    subagentThread: () => ({ ok: false, error: 'Codex sub-agents are not shown yet' }),
    // `codex [PROMPT]` starts interactive and sends it; "--" first: a prompt starting with "-" or named like a subcommand
    firstPromptArgs: (prompt) => ['--', String(prompt ?? '')],
    typeFirstMessage: false,
    idWhileRunning: false,
    screenQuestions: false,
  },
  bg: null,
};
