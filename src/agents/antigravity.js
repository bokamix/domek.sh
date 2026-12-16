// the Google Antigravity (`agy`) adapter (registry: ./index.js, contract: test/agent-adapters.test.js).
// agy creates its conversation with the first message and names it in its log: a session runs with
// `--log-file runs/<id>.agylog` (075: the path always from the entry's id, never from its content) and the id is read
// from there (src/antigravity-live.js). What agy keeps on disk: see antigravity-live.js.
import fs from 'node:fs';
import { defaultAntigravityCommand, validSessionId } from './meta.js';
import { runFile } from '../core/store-io.js';
import { chatEntries } from '../sessions/chat-entries.js';
import { titlePrompt } from '../sessions/transcript-utils.js';
import { antigravityRunArgs } from '../sessions/run-args.js';
import { conversationFromLog, readAntigravityConversation, antigravitySessionMessages, agyPromptsIn, agyConversationsIn, antigravityFirstPrompt, agyModelLabel, transcriptPathOf, isConversationId, agySessionBg, agyBgView, antigravitySubagentView } from './antigravity-live.js';
import { BG_ADAPTERS } from '../bg/index.js';
import { antigravityAssistant } from './assistant-launch.js';

export const ACTIVE_MS = 2 * 60 * 1000;
const LIST_TTL = 3000;
const listCache = new Map(); // dir → { at, rows }
const conversationsIn = (dir, now) => {
  let c = listCache.get(dir);
  if (!c || now - c.at >= LIST_TTL) {
    c = { at: now, rows: agyConversationsIn(dir) };
    if (listCache.size > 200) listCache.clear();
    listCache.set(dir, c);
  }
  return c.rows;
};
const oneLine = (s, n) => {
  const t = String(s || '').replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n - 1) + '…' : t;
};

/** where a live agy session writes its log (the conversation id is read from it; removed when it ends). */
export const agyLogFile = (dir, runId) => runFile(dir, runId, 'agylog');

export default {
  id: 'antigravity',
  label: 'Google Antigravity',
  short: 'Antigravity',
  bin: 'agy',
  defaultCommand: () => defaultAntigravityCommand(),
  newSessionCommand: () => defaultAntigravityCommand(),
  sessionCommand: (run) => run.command || defaultAntigravityCommand(),
  /** runs/<id>.agylog – agy's log of a live session (the entry keeps its path while it runs). */
  logFile: 'agylog',
  // `--resume <id>` among the user's own arguments (108 e2: Continue on a conversation started outside domek.sh): that id
  startArgs({ parts, extra, logPath }) {
    const i = extra.indexOf('--resume');
    const own = i >= 0 && isConversationId(extra[i + 1]) ? extra[i + 1] : null;
    return { argv: [...parts, '--log-file', logPath, ...extra], sessionId: own };
  },
  continueArgs: ({ parts, run }) => [...parts, '--resume', run.sessionId],
  wakeArgs: ({ parts, run, logPath }) => [...parts, '--log-file', logPath, ...(run.sessionId ? ['--resume', run.sessionId] : [])],
  noSessionIdMessage: 'no Antigravity conversation id was found for this entry – it cannot be continued',
  nameArgs: () => [],
  /**
   * The conversation its log named (a /new inside agy: the last one), else the one it was resumed with. → { t,
   * sessionId } · { t: null, note } (kept with a note) · { t: null } (really empty: dropped). The log is removed.
   */
  async readTranscript({ dir, run, finishedAt }) {
    const log = agyLogFile(dir, run.id);
    const logged = fs.existsSync(log);
    const fromLog = conversationFromLog(log);
    const id = validSessionId(fromLog) ? fromLog : run.sessionId || null;
    // its model errors (a quota, 209) are only in this log – read into the history before it is removed
    const a = id ? readAntigravityConversation(id, undefined, { logFile: logged ? log : null }) : null;
    let note = null;
    if (!a) {
      if (!logged && !id) note = 'no transcript – Antigravity did not write its log, so its conversation could not be found';
      else if (id) note = 'no transcript – the Antigravity conversation could not be read';
      else {
        // its log names no conversation – agy creates one with the first message. Empty (dropped) only when agy's
        // own prompt history shows nothing was asked in this folder while it ran; unknown / asked → kept with a note
        const from = Date.parse(run.firstStartedAt || run.startedAt) - 60_000;
        const asked = agyPromptsIn([run.cwd, dir], Number.isFinite(from) ? from : 0, Date.parse(finishedAt) + 60_000);
        if (asked === null) note = 'no transcript – Antigravity named no conversation in its log and its prompt history could not be read, so this session is kept in case it holds work';
        // (the history does not say which agy sent it – it may be another agy in this folder at the same time)
        else if (asked.length) note = `no transcript – Antigravity's prompt history has ${asked.length === 1 ? 'a message' : `${asked.length} messages`} from this folder while this session was open, but its log named no conversation`;
      }
    }
    try {
      fs.rmSync(log, { force: true });
    } catch {}
    return { t: a || null, sessionId: id, ...(note ? { note } : {}) };
  },
  transcriptFile: (sessionId) => transcriptPathOf(sessionId),
  storedEvents: (sessionId) => readAntigravityConversation(sessionId)?.events || [],
  liveFirstPrompt: (sessionId) => (sessionId ? antigravityFirstPrompt(sessionId) : ''),
  modelLabel: (model) => agyModelLabel(model),
  external: {
    idOk: (id) => isConversationId(id),
    /** agy conversations of the folder (its metadata cache + prompt history) that domek.sh does not know. */
    list(dir, { known = new Set(), limit = 200, now = Date.now() } = {}) {
      const out = [];
      for (const c of conversationsIn(dir, now)) {
        if (out.length >= limit) break;
        if (known.has(c.id)) continue;
        out.push({
          agent: 'antigravity',
          sessionId: c.id,
          title: oneLine(c.title, 120) || '(untitled Antigravity conversation)',
          summary: '',
          startedAt: c.startedAt || c.lastAt,
          lastAt: c.lastAt,
          active: now - c.lastMs < ACTIVE_MS,
          messages: null,
          model: null,
        });
      }
      return out;
    },
    /** One conversation – only when agy lists it for this folder (an id of another folder is refused). */
    view(dir, id, now = Date.now()) {
      if (!isConversationId(id)) return { ok: false, error: 'invalid session id' };
      const c = conversationsIn(dir, now).find((x) => x.id === id);
      const a = c ? readAntigravityConversation(id) : null;
      if (!a) return { ok: false, error: 'no such Antigravity conversation in this folder' };
      const active = now - c.lastMs < ACTIVE_MS;
      // task-N commands and sub-agents (src/bg/antigravity.js) – the same builder as a live terminal (D16)
      const bg = agySessionBg(a.bgSignals, { sessionId: id, live: active, now });
      return { entries: chatEntries(a.events), title: oneLine(c.title || titlePrompt(a.prompts), 120), startedAt: c.startedAt || c.lastAt, lastAt: c.lastAt, active, model: a.model ? agyModelLabel(a.model) || a.model : null, subagents: [], bg };
    },
    /**
     * one background task of a conversation of this folder (its `view`: "shell:<call id>" or a sub-agent's id),
     * read-only; null when the conversation is not agy's here (external.js then answers as for another agent).
     */
    subagent(dir, id, ref, now = Date.now()) {
      if (!isConversationId(id)) return null;
      const c = conversationsIn(dir, now).find((x) => x.id === id);
      const a = c ? readAntigravityConversation(id) : null;
      if (!a) return null;
      return agyBgView(a.bgSignals, ref, { sessionId: id, live: now - c.lastMs < ACTIVE_MS, now });
    },
    importEvents: (dir, id) => readAntigravityConversation(id)?.events || [],
    // agy has no chat mode in domek.sh (chat.js CHAT_AGENTS) – it is continued in a terminal (agy --resume)
    continueAsChat: false,
  },
  tag: 'agy',
  freeModel: true, // its own slugs (`agy models`)
  modelPlaceholder: 'Antigravity default · a slug from `agy models`',
  bypassOnly: false,
  noCostNote: 'n/a (Antigravity reports tokens only)',
  run: {
    args: (o) => antigravityRunArgs(o),
    io: true, // the outbox only (--add-dir), no MCP
    promptOnStdin: false, // in argv (-p, runner.js antigravityArgs)
    stderrPerLeg: true,
    noSessionReason: (run) => (run.status === 'running' ? 'Antigravity reports its conversation id when the run ends – try again then' : 'Antigravity did not report a conversation id for this run – nothing to resume'),
  },
  // no read-only mode verified to block writes and shell in print mode – Claude Code reviews its projects
  review: null,
  branch: null, // 185: no fork of a conversation in agy (none in its CLI) – Branch is hidden for it
  chat: null, // live sessions only (a terminal: agy --resume)
  assistant: antigravityAssistant, // 223
  live: {
    messagesSource: 'antigravity',
    needsSessionId: false,
    messages: (info, since) => antigravitySessionMessages(info, since),
    // a task-N command's log or an invoke_subagent's thread (src/antigravity-live.js agyBgView)
    subagentThread: (info, ref) => antigravitySubagentView(info, ref),
    // agy runs a first prompt and stays interactive with --prompt-interactive (one argv item: never a flag)
    firstPromptArgs: (prompt) => [`--prompt-interactive=${prompt}`],
    typeFirstMessage: false,
    idWhileRunning: false,
    screenQuestions: true, // 080
  },
  /**
   * its background work (src/bg/antigravity.js) – task-N commands and invoke_subagent of one conversation's
   * signals (opts.signals: fromAntigravitySteps(…).bgSignals) → { bg, subagents: [], shells: [] }; tasks: the model.
   */
  bg: {
    // a chat domek.sh started (chat.js chatBg passes no signals) – the signals of its conversation, read here
    session: (entries, opts = {}) => BG_ADAPTERS.antigravity.session(entries, opts.signals || !opts.chat ? opts : { ...opts, ...chatSignals(opts.sessionId) }),
    tasks: (entries, opts) => BG_ADAPTERS.antigravity.tasks(entries, opts),
    // one task of such a chat (its `view`), read-only – only a task of that conversation's signals is served
    chatView: (dir, sessionId, ref) => {
      const s = chatSignals(sessionId);
      return s.sessionId ? agyBgView(s.signals, ref, { sessionId: s.sessionId, live: false }) : { ok: false, error: 'no such Antigravity conversation' };
    },
    // 135 e3b (D15): a history entry that has ended – its conversation's task-N commands and sub-agents; never live
    history: (run) => {
      const s = chatSignals(run?.sessionId);
      return s.sessionId ? agySessionBg(s.signals, { sessionId: s.sessionId, live: false }) : [];
    },
  },
};

/** the background signals of one conversation (the last id of a chat's list) → { sessionId, signals } ({} = none). */
function chatSignals(sid) {
  const id = [].concat(sid ?? []).map(String).filter(isConversationId).at(-1);
  const a = id ? readAntigravityConversation(id) : null;
  return a ? { sessionId: id, signals: a.bgSignals || [] } : { signals: [] };
}

/** For tests: forget the folder listings. */
export const clearAgyExternalCache = () => listCache.clear();
