// the Hermes Agent adapter (registry: ./index.js, contract: test/agent-adapters.test.js). Hermes picks its own
// session id – found after the session ends (session.js findHermesSession) or while it runs (hermes-live.js).
import { defaultHermesCommand, HERMES_CHAT_MODES, HERMES_DEFAULT_MODE, HERMES_ID_RE } from './meta.js';
import { findHermesSession, fromHermesSession } from '../sessions/transcript-utils.js';
import { dataDir } from '../core/store-io.js';
import { listHermesExternal, hermesExternalView, hermesImportEvents, hermesBgOf, externalHermesSubagent } from '../sessions/external-readers.js';
import { BG_ADAPTERS } from '../bg/index.js';
import { hermesRunArgs, hermesReviewArgs } from '../sessions/run-args.js';
import { chatEntries } from '../sessions/chat-entries.js';
import { hermesSessionMessages, hermesSubagentThread } from './hermes-live.js';
import { hermesAssistant } from './assistant-launch.js';

export default {
  id: 'hermes',
  label: 'Hermes Agent',
  short: 'Hermes',
  bin: 'hermes',
  defaultCommand: () => defaultHermesCommand(),
  newSessionCommand: () => defaultHermesCommand(),
  sessionCommand: (run) => run.command || defaultHermesCommand(),
  logFile: null,
  startArgs: ({ parts, extra }) => ({ argv: [...parts, ...extra], sessionId: null }),
  continueArgs: ({ parts, run }) => [...parts, '--resume', run.sessionId],
  /** Wake (064): --resume when the id is known, else a fresh start – nothing was said yet. */
  wakeArgs: ({ parts, run }) => [...parts, ...(run.sessionId ? ['--resume', run.sessionId] : [])],
  noSessionIdMessage: 'no Hermes session id was found for this entry – it cannot be continued',
  nameArgs: () => [],
  /** → { t, sessionId?, costUsd? } · { note } (not found) · { t: null } (Hermes says it was empty). */
  async readTranscript({ dir, run }) {
    const h = await findHermesSession(run, dataDir(dir));
    if (h.found) {
      const t = fromHermesSession(h.session);
      return { t, sessionId: t.sessionId || null, costUsd: t.costUsd ?? null };
    }
    if (!h.empty) return { t: null, note: `no transcript – ${h.reason}, so the Hermes session could not be found` };
    return { t: null };
  },
  transcriptFile: () => null, // state.db – no file of its own per session
  storedEvents: () => [],
  liveFirstPrompt: () => '', // the title comes from Hermes itself
  modelLabel: (model) => model || null,
  external: {
    idOk: (id) => typeof id === 'string' && HERMES_ID_RE.test(id),
    list: (dir, opts) => listHermesExternal(dir, opts),
    view: (dir, id, now) => hermesExternalView(dir, id, now),
    importEvents: (dir, id) => hermesImportEvents(dir, id),
    continueAsChat: true,
  },
  tag: 'hermes',
  freeModel: true, // provider model names (e.g. "anthropic/claude-sonnet-4.6")
  modelPlaceholder: 'Hermes default · e.g. anthropic/claude-sonnet-4.6',
  bypassOnly: true, // its own approval rules; bypassPermissions = --yolo
  noCostNote: 'n/a (Hermes reported no cost)',
  run: {
    args: (o) => hermesRunArgs(o),
    io: false, // no MCP: the outbox convention
    promptOnStdin: true,
    stderrPerLeg: true,
    noSessionReason: (run) => (run.status === 'running' ? 'Hermes reports its session id when the run ends – try again then' : 'Hermes did not report a session id for this run – nothing to resume'),
  },
  // no file tools in its review: the instruction files go into the prompt
  review: { args: (run, usageFile, pre) => hermesReviewArgs(run, usageFile, pre), inlineFiles: true, stderrPerLeg: true },
  branch: null, // 185: `hermes --help` has no fork of a session (--resume continues the same one) – Branch is hidden for it
  chat: {
    get modes() {
      return HERMES_CHAT_MODES;
    },
    get defaultMode() {
      return HERMES_DEFAULT_MODE;
    },
    toolLists: false,
    approvals: false,
    subagents: false,
    checkCommandAtStart: true, // how to install it, at once
  },
  assistant: hermesAssistant, // 223
  live: {
    messagesSource: 'hermes',
    needsSessionId: false,
    messages: (info, since) => hermesSessionMessages(info, since),
    subagentThread: (info, agentId) => hermesSubagentThread(info, agentId), // a Promise (state.db via sqlite3)
    firstPromptArgs: () => [],
    typeFirstMessage: true,
    idWhileRunning: true,
    screenQuestions: false,
  },
  /**
   * background work in src/bg (src/bg/hermes.js – delegate_task sub-agents, `terminal` background processes).
   * session: entries of a session + { data (its bgQueries rows) } or { sessionId } (rows read here from state.db – a chat
   * domek.sh started) → { bg, subagents }; tasks: the model; chatView: one sub-agent of a chat's session (read-only).
   */
  bg: {
    session: (entries, opts = {}) => (opts.data !== undefined ? BG_ADAPTERS.hermes.session(entries, opts) : hermesBgOf(entries, opts.sessionId, opts)),
    tasks: (entries, opts = {}) => BG_ADAPTERS.hermes.tasks(entries, opts),
    chatView: (dir, sessionId, agentId) => externalHermesSubagent(dir, String(sessionId || ''), String(agentId ?? '')),
    // 135 e3b (D15): a history entry that has ended – its stream's entries and its session's rows in state.db; never live
    history: (run, events = []) => (run?.sessionId ? hermesBgOf(chatEntries(events || []), run.sessionId, { live: false }).bg : []),
  },
};
