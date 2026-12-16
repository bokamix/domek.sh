// sub-agents of a Hermes Agent session in Messages – the card of a delegate_task call and the SQL of the rows.
// their state (linking a card to its sub-agent session, Hermes's statuses, staleness) lives in the background
// work module (src/bg/hermes.js, one model with Hermes's background processes); this file keeps the card of a call
// (chat.js chatEntries), the row queries, and hermesSubagentStates as a thin wrapper over the module's tasks.
//
// Where Hermes keeps them (checked on a real $HERMES_HOME/state.db, Hermes v0.23.x, read-only):
//   messages (session = the parent)  – the assistant row with the `delegate_task` call: arguments { goal } or
//                                       { tasks: [{ goal, context, … }] } (one card per task); then its tool row:
//                                       foreground → { results: [{ task_index, status, … }] }, background →
//                                       { status: "dispatched", mode: "background", delegation_id } at once
//   sessions (source = 'subagent', parent_session_id = the parent) – one per task
//   resumable_subagents / async_delegations (optional) – Hermes's own records
//
// Only SQL text and pure functions here: src/hermes-live.js runs the queries with the sqlite3 CLI (a live PTY),
// src/external.js / src/chat.js with node:sqlite. A session id is always checked by HERMES_SID before it is put in SQL.
import { HERMES_SID, DELEGATE_TOOL, STALE_MS, STALE_LIVE_MS, delegateGoals, bgQueries, OPTIONAL_BG_QUERIES, delegationTasks, delegationCard } from '../bg/hermes.js';

export { HERMES_SID, DELEGATE_TOOL, STALE_MS, STALE_LIVE_MS, delegateGoals };

const oneLine = (s, n) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

/** e.agent of a delegate_task tool entry (src/chat.js chatEntries): one card, or one per task of a batch. */
export function delegateAgent(id, input) {
  const goals = delegateGoals(input);
  if (!id || !goals.length) return null;
  const n = goals.length;
  const tasks = goals.map((g, i) => ({ id: n > 1 ? `${id}#${i}` : String(id), type: n > 1 ? `task ${i + 1}/${n}` : 'task', description: oneLine(g, 160) }));
  return { id: String(id), hermes: true, type: tasks[0].type, description: tasks[0].description, ...(n > 1 ? { tasks } : {}) };
}

const lit = (sid) => {
  if (!HERMES_SID.test(String(sid || ''))) throw new Error('invalid Hermes session id');
  return `'${sid}'`;
};

/** The queries of one session's background work (sub-agents and processes – src/bg/hermes.js bgQueries). */
export const subagentQueries = (sid) => bgQueries(sid);
export const OPTIONAL_QUERIES = OPTIONAL_BG_QUERIES;

/** The message rows of one session (active ones, in order) – src/hermes-live.js hermesEntries reads them. */
export const rowsQuery = (sid) =>
  `SELECT id, role, CASE WHEN role = 'tool' THEN substr(content, 1, 2000) ELSE content END AS content, tool_call_id, tool_calls, tool_name, timestamp FROM messages WHERE session_id = ${lit(sid)} AND (active IS NULL OR active = 1) ORDER BY id;`;

/** The session row of one id (its parent, to check that a sub-agent belongs to a session). */
export const sessionRowQuery = (sid) => `SELECT id, parent_session_id, source FROM sessions WHERE id = ${lit(sid)};`;

/**
 * The state of every sub-agent card among `entries` (047 e2 shape) → [{ id, agentId, type, description, state,
 * background, startedAt, endedAt, steps }] – from src/bg/hermes.js delegationTasks. data: the rows of subagentQueries.
 */
export function hermesSubagentStates(entries, data, opts = {}) {
  return delegationTasks(entries, data, opts).map(delegationCard);
}
