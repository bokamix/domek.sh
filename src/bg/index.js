// background work of agent sessions – the module's entry. One model of a task (src/bg/core.js) and one adapter per
// harness turning what it writes into events. e2: Claude Code (sub-agents, background commands); Hermes and Antigravity
// follow (e4, e5). e3: one `bg` field (Task[] in the public shape below) in every response that has cards – the chat
// view, a live terminal's Messages and an external session – built by one function per harness, so the three paths
// differ only in `live`.

import { claudeSubagentTasks, claudeShellTasks, claudeCronTasks, subagentCard, shellCard, sessionIdOf } from './claude.js';
import { hermesTasks, delegationCard } from './hermes.js';
import { agyTasks } from './antigravity.js';

export { STATES, END_STATES, reduce, fold, settle } from './core.js';

/**
 * A task as the page gets it – no paths (the output file stays on the server), no clock-dependent fields (the page's
 * render signature must not change on every poll while nothing happened).
 * { key, harness, kind, taskId, anchor, aliases, parentKey, type, description, command, state, background, endless,
 *   startedAt, endedAt, steps, exitCode, view }
 * state: running | waiting | done | error | stopped | unknown | scheduled. view: the ref the page passes back to the
 * preview channel (subagentThread / pty:subagent) – a sub-agent's id or "shell:<tool_use id>"; null = nothing to show.
 */
export function bgPublic(t, { harness = t.harness || 'claude' } = {}) {
  const kind = t.kind || 'task';
  // a Monitor's output goes through the command view (shells.js shellView – "shell:<tool_use id>"); a cron job: none
  const view = kind === 'cron' ? null : kind === 'shell' || (kind === 'monitor' && harness === 'claude') ? (t.anchor ? `shell:${t.anchor}` : null) : t.view !== undefined ? t.view : t.agentId || null;
  return {
    key: t.key,
    harness,
    kind,
    taskId: t.taskId ?? null,
    anchor: t.anchor || null,
    aliases: Array.isArray(t.aliases) ? t.aliases.slice(0, 20) : [],
    parentKey: t.parentKey || null,
    type: kind === 'shell' ? 'shell' : t.type || null,
    description: t.description || '',
    command: t.command ? String(t.command).slice(0, 600) : '',
    state: t.state || 'unknown',
    background: !!t.background,
    endless: !!t.endless,
    startedAt: t.startedAt || null,
    endedAt: t.endedAt || null,
    steps: Number.isFinite(t.steps) ? t.steps : null,
    exitCode: Number.isFinite(t.exitCode) ? t.exitCode : null,
    view,
    // a Monitor's limit (fixed at its start – no clock in the signature), a cron job's schedule and fires
    ...(kind === 'monitor' ? { expiresAt: t.expiresAt || null } : {}),
    ...(kind === 'cron' ? { schedule: t.schedule ? String(t.schedule).slice(0, 120) : '', fires: Number.isFinite(t.fires) ? t.fires : 0, lastFireAt: t.lastFireAt || null } : {}),
  };
}

/**
 * Claude Code: every background task of one session's entries (chatEntries) → { bg, subagents, shells } – `bg` for the
 * pages, the older `subagents` / `shells` (047 / 133 shapes) from the same tasks for a page of an older build.
 * opts: { transcriptPath, signals (fromClaudeTranscript(…).bgSignals), live, now, sessionId (default: of the path),
 *         shellEntries (the entries whose background commands count – the chat passes its trusted ones) }. No signals: no
 *         notices (e3b: the older maps noticeInfo / taskNotices are gone).
 */
export function claudeSessionBg(entries, { shellEntries = entries, ...opts } = {}) {
  const sessionId = opts.sessionId || sessionIdOf(opts.transcriptPath);
  const subs = (entries || []).some((e) => e?.type === 'tool' && e.agent?.id) ? claudeSubagentTasks(entries, { ...opts, sessionId }) : [];
  const shells = claudeShellTasks(shellEntries, { ...opts, sessionId });
  const crons = claudeCronTasks(entries, { ...opts, sessionId });
  // the older `shells` (133) of a page before e3b: commands only (a Monitor would read as a command there)
  return { bg: [...subs, ...shells, ...crons].map((t) => bgPublic(t)), subagents: subs.map(subagentCard), shells: shells.filter((t) => t.kind !== 'monitor').map(shellCard) };
}

/**
 * 237: does a live Claude session still work in the background (`bg` = claudeSessionBg(…, { live: true }).bg)? Its Stop
 * hook fires when the main agent ends its turn, while a background sub-agent or command may run on (the screen says
 * "Waiting for 1 background agent to finish") – the session is working, not done / waiting for the user. Counts:
 *   – a background sub-agent running or waiting on its own background work (109), with its file (steps known – without
 *     one nothing would ever make it stale: settle keeps a live sign-less task running);
 *   – a background command running, with a known start or output file (the same reason).
 * Not: a Monitor or cron job (they watch / wait by design – a persistent one would keep the session "working" for good),
 * an endless task, and every ended / unknown / stopped one. Staleness is the module's own (STALE_LIVE_MS,
 * WAIT_STALE_LIVE_MS, a quiet command → unknown): a hung or killed sub-agent stops counting by those rules.
 */
export function bgBusy(bg) {
  return (Array.isArray(bg) ? bg : []).some((t) => {
    if (!t || t.endless || (t.state !== 'running' && t.state !== 'waiting')) return false;
    if (t.kind === 'subagent') return !!t.background && t.steps != null;
    // a command with neither a start time nor an output file has no sign of life that could ever go stale either
    return t.kind === 'shell' && t.state === 'running' && t.startedAt != null;
  });
}

/**
 * e4 Hermes Agent: every background task of one session (delegate_task sub-agents, `terminal` background processes) →
 * { bg, subagents } – `subagents` (047 e2 cards) from the same tasks for a page of an older build.
 * opts: { data (rows of hermes.js bgQueries, null = none read), live, now, sessionId, alive (Set of live proc ids) }
 */
export function hermesSessionBg(entries, { data = null, ...opts } = {}) {
  const tasks = hermesTasks(entries, data, opts);
  return { bg: tasks.map((t) => bgPublic(t, { harness: 'hermes' })), subagents: tasks.filter((t) => t.kind === 'subagent').map(delegationCard) };
}

/**
 * harness → { tasks(entries, opts) → Task[] (the model, with diagnostics: why…), session(entries, opts) → { bg,
 * subagents, shells } (what a response carries) } – the adapters' `bg` in src/agents/<harness>.js.
 */
export const BG_ADAPTERS = {
  claude: {
    tasks: (entries, opts = {}) => {
      const sessionId = opts.sessionId || sessionIdOf(opts.transcriptPath);
      return [...claudeSubagentTasks(entries, { ...opts, sessionId }), ...claudeShellTasks(entries, { ...opts, sessionId }), ...claudeCronTasks(entries, { ...opts, sessionId })];
    },
    session: claudeSessionBg,
  },
  hermes: { tasks: (entries, opts = {}) => hermesTasks(entries, opts.data || null, opts), session: hermesSessionBg },
  // agy's task-N commands (kind shell, view "shell:<tool call id>") and invoke_subagent (view: its conversation id)
  antigravity: {
    tasks: (entries, opts = {}) => agyTasks(opts.signals, opts),
    session: (entries, opts = {}) => ({ bg: agyTasks(opts.signals, opts).map((t) => bgPublic(t, { harness: 'antigravity' })), subagents: [], shells: [] }),
  },
};

/** The background tasks of one session of `harness` (the model; [] for a harness without an adapter yet). */
export function bgTasks(harness, entries, opts = {}) {
  const a = BG_ADAPTERS[harness];
  return a ? a.tasks(entries, opts) : [];
}
