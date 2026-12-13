// the OpenAI Codex CLI (`codex`) adapter (registry: ./index.js, contract: test/agent-adapters.test.js). 187 e1:
// automations only – `codex exec --json` (flags and stream: src/runner.js codexArgs, store.js fromCodex). Live sessions
// (a terminal, Messages from Codex's own session files), external sessions, the main agent and the Agents screen
// (install / sign-in) are e2: until then the session parts below are inert and `taskOnly` keeps codex out of them.
import { defaultCodexCommand } from '../config.js';
import { codexRunArgs } from '../runner.js';

const NOT_YET = 'Codex live sessions are not supported yet – Codex runs automations only';

export default {
  id: 'codex',
  label: 'OpenAI Codex',
  short: 'Codex',
  bin: 'codex',
  /** 187 e1: automations only (config.js TASK_AGENTS, not AGENTS) – no live sessions, no main agent, no setup entry. */
  taskOnly: true,
  defaultCommand: () => defaultCodexCommand(),
  newSessionCommand: () => defaultCodexCommand(),
  sessionCommand: (run) => run.command || defaultCodexCommand(),
  logFile: null,
  startArgs: ({ parts, extra }) => ({ argv: [...parts, ...extra], sessionId: null }),
  // interactive Codex resumes with a subcommand, not a flag: `codex resume <id>`
  continueArgs: ({ parts, run }) => [...parts, 'resume', run.sessionId],
  wakeArgs: ({ parts, run }) => [...parts, ...(run.sessionId ? ['resume', run.sessionId] : [])],
  /** runner.js resumeArgv ("Open session" / `domek resume` of a run): `codex resume <thread id>` in the run's folder. */
  resumeArgv: (parts, sessionId) => [...parts, 'resume', sessionId],
  noSessionIdMessage: 'no Codex thread id was found for this entry – it cannot be continued',
  nameArgs: () => [],
  readTranscript: async () => ({ t: null, note: `no transcript – ${NOT_YET}` }),
  transcriptFile: () => null, // e2: ~/.codex/sessions/YYYY/MM/DD/rollout-…-<id>.jsonl
  storedEvents: () => [],
  liveFirstPrompt: () => '',
  modelLabel: (model) => model || null,
  external: {
    idOk: () => false, // e2: Codex threads started outside domek.sh (its session files)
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
  chat: null,
  branch: null, // 185: no live sessions yet (e2) – whether a Codex fork (`/fork` in its TUI) fits Branch: check in e2

  live: {
    messagesSource: 'codex',
    needsSessionId: false,
    messages: () => ({ ok: false, error: NOT_YET }),
    subagentThread: () => ({ ok: false, error: NOT_YET }),
    firstPromptArgs: (prompt) => ['--', String(prompt ?? '')], // e2: `codex -- <prompt>` starts interactive with it (unverified)
    typeFirstMessage: false,
    idWhileRunning: false,
    screenQuestions: false,
  },
  bg: null,
};
