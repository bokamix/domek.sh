// Sub-agents of a Claude Code session in Messages (047): the cards' state and the read-only view of one sub-agent.
//
// Where Claude Code keeps them (checked on real transcripts, Claude Code 2.1.x):
//   <projects>/<encoded cwd>/<session id>.jsonl                       – the session (the Agent / Task tool_use, id toolu_…)
//   <projects>/<encoded cwd>/<session id>/subagents/agent-<agentId>.jsonl  – the sub-agent's own lines (isSidechain,
//                                                                       agentId; its first "user" line is the prompt)
//   <projects>/<encoded cwd>/<session id>/subagents/agent-<agentId>.meta.json – { agentType, description, toolUseId,
//                                                                       requestShape, finished?, parentAgentId? … }
// meta.toolUseId = the id of the tool_use that started it – written at the start, so a card is linked while it runs.
// Nested sub-agents (parentAgentId) are in the same folder. A foreground call ends with its tool_result; a background
// one answers "async_launched" at once and ends with a <task-notification> (status completed / failed / killed /
// stopped). meta.finished is set when it finishes normally – a killed one never gets it.
//
// Only reading: paths are built here from a transcript path the server found itself and an agent id checked by AGENT_ID_RE.

import fs from 'node:fs';
import path from 'node:path';
import { fromClaudeTranscript } from '../sessions/transcript-utils.js';
import { chatEntries } from '../sessions/chat-entries.js';
import { claudeSessionBg } from '../bg/index.js';
import { claudeSubagentTasks, subagentCard, looseSubagentCard, mergeSignals, subagentsDir, AGENT_ID_RE } from '../bg/claude.js';

// the state of the cards comes from the background-work module (src/bg/claude.js – the rules of 047/109/133/136
// and the resume of D3 live there once); this file keeps the shape the pages know and the sub-agent's read-only view.
export { AGENT_ID_RE, STALE_MS, STALE_LIVE_MS, subagentsDir } from '../bg/claude.js';
const VIEW_MAX = 30 * 1024 * 1024;

// ---------- notices (109, 134, 135) ----------
// The transcript parser (session.js fromClaudeTranscript) keeps every background signal in order (bgSignals) – the
// only source of notices (135 e3b: the older maps noticeInfo / taskNotices are gone). Callers without signals: read
// from noticeFile here.

export { isInterimNotice, isDeliveredNotice, lastNotice } from '../sessions/transcript-utils.js';

const fileNoticeCache = new Map(); // file → { key, signals }
function fileNotices(file, sidechain) {
  if (!file) return null;
  try {
    const st = fs.statSync(file);
    const key = `${st.size}:${st.mtimeMs}`;
    let c = fileNoticeCache.get(file);
    if (!c || c.key !== key) {
      const t = fromClaudeTranscript(fs.readFileSync(file, 'utf8'), { sidechain });
      c = { key, signals: t.bgSignals || [] };
      if (fileNoticeCache.size > 50) fileNoticeCache.clear();
      fileNoticeCache.set(file, c);
    }
    return c;
  } catch {
    return null;
  }
}

// ---------- state of the cards ----------

/**
 * The state of every sub-agent call among `entries` (chatEntries of the session or of a sub-agent):
 * [{ id (tool_use id), agentId|null, type, description, state: 'running'|'done'|'error'|'stopped', background,
 *    startedAt, endedAt, steps }] – in the order of the calls.
 * transcriptPath: the parent's file (its subagents folder); signals: fromClaudeTranscript(…).bgSignals of the file the
 * calls are in (none: read from noticeFile; [] = no notices at all);
 * live: the parent session is running right now (a live terminal, a chat turn, an active external session).
 * noticeFile: the file the notices came from (default transcriptPath; a sub-agent's own file for its nested calls).
 * waiting: true (with state 'running') – its last notice is an interim one: it waits on its own background work (109).
 */
export function subagentStates(entries, { transcriptPath = null, signals = null, live = false, now = Date.now(), noticeFile = transcriptPath } = {}) {
  if (!(entries || []).some((e) => e?.type === 'tool' && e.agent?.id)) return [];
  if (!signals) signals = (noticeFile ? fileNotices(noticeFile, noticeFile !== transcriptPath)?.signals : null) || [];
  return claudeSubagentTasks(entries, { transcriptPath, signals, live, now }).map(subagentCard);
}

// ---------- one sub-agent's thread ----------

const threadCache = new Map(); // file → { key, entries, notices }
/**
 * The read-only view of one sub-agent: its prompt, messages and tools (chatEntries shape), its own sub-agents' cards.
 * transcriptPath: the parent session's file (found by the server); parentEntries/notices/live: its parse, for the
 * state of this sub-agent's card. → { ok, agentId, type, description, state, startedAt, endedAt, steps, entries,
 * subagents } · { ok:false, error }
 */
export function subagentThread(transcriptPath, agentId, { parentEntries = [], signals = null, live = false, now = Date.now() } = {}) {
  if (!AGENT_ID_RE.test(String(agentId || ''))) return { ok: false, error: 'invalid sub-agent id' };
  const dir = subagentsDir(transcriptPath);
  if (!dir) return { ok: false, error: 'no transcript for this session' };
  const file = path.join(dir, `agent-${agentId}.jsonl`);
  let st;
  try {
    st = fs.statSync(file);
  } catch {
    return { ok: false, error: 'no transcript for this sub-agent (yet)' };
  }
  if (!st.isFile()) return { ok: false, error: 'no transcript for this sub-agent' };
  if (st.size > VIEW_MAX) return { ok: false, error: 'this sub-agent is too big to show here' };
  const key = `${st.size}:${st.mtimeMs}`;
  let c = threadCache.get(file);
  if (!c || c.key !== key) {
    const t = fromClaudeTranscript(fs.readFileSync(file, 'utf8'), { sidechain: true });
    c = { key, entries: chatEntries(t.events), signals: t.bgSignals };
    if (threadCache.size > 20) threadCache.clear();
    threadCache.set(file, c);
  }
  let meta = null;
  try {
    meta = JSON.parse(fs.readFileSync(path.join(dir, `agent-${agentId}.meta.json`), 'utf8'));
  } catch {}
  // its card: among the parent's calls, or (nested) among those of the sub-agent that started it
  let card = subagentStates(parentEntries, { transcriptPath, signals, live, now }).find((s) => s.agentId === agentId);
  if (!card && meta?.parentAgentId && AGENT_ID_RE.test(String(meta.parentAgentId)) && meta.parentAgentId !== agentId) {
    const up = threadCache.get(path.join(dir, `agent-${meta.parentAgentId}.jsonl`)) || subagentThreadParse(path.join(dir, `agent-${meta.parentAgentId}.jsonl`));
    if (up) card = subagentStates(up.entries, { transcriptPath, signals: up.signals, live, now, noticeFile: path.join(dir, `agent-${meta.parentAgentId}.jsonl`) }).find((s) => s.agentId === agentId);
  }
  if (!card) card = looseSubagentCard(dir, agentId, meta, { live, now });
  const running = card.state === 'running';
  // the notices of its own background work may come to the main session's queue – its task ids too
  const parentSignals = signals || fileNotices(transcriptPath, false)?.signals || [];
  const nested = { signals: mergeSignals(parentSignals, c.signals) };
  return {
    ok: true,
    agentId,
    id: card.id || meta?.toolUseId || null,
    type: card.type,
    description: card.description,
    state: card.state,
    waiting: !!card.waiting,
    background: !!card.background,
    startedAt: card.startedAt,
    endedAt: card.endedAt,
    steps: card.steps,
    entries: c.entries,
    working: running,
    ...ownBg(claudeSessionBg(c.entries, { transcriptPath, ...nested, live: running, now })),
  };
}
/**
 * a sub-agent's own background tasks (bg + the older subagents / shells): its commands get no output view –
 * only the main session's do (133).
 */
function ownBg({ bg, subagents, shells }) {
  return { bg: bg.map((t) => (t.kind === 'shell' || t.kind === 'monitor' ? { ...t, view: null } : t)), subagents, shells: shells.map((s) => ({ ...s, agentId: null })) };
}

function subagentThreadParse(file) {
  try {
    const st = fs.statSync(file);
    if (st.size > VIEW_MAX) return null;
    const t = fromClaudeTranscript(fs.readFileSync(file, 'utf8'), { sidechain: true });
    return { entries: chatEntries(t.events), signals: t.bgSignals };
  } catch {
    return null;
  }
}
