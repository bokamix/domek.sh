// Stdio MCP server "domek-control": lets an agent (Claude Code, Hermes, Claude Desktop …) list the
// automations of a project, start a run ("run now" – the same Engine.runNow path as the CLI and the app) and read its
// result; and (e3, src/session-mcp.js) start agent sessions in projects, write to them and answer their questions.
// Automations are not created or changed over MCP – the user does that. `domek mcp [--all] [--project dir] [--max-depth N]`; `domek mcp install [--global] [--all]`.
// No lock is taken (like `domek run`): the daemon keeps owning the schedule; runs are read back from the store.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { Engine } from '../core/engine.js';
import os from 'node:os';
import { loadConfig, projectConfigExists, mcpRunsPerHour, AGENTS } from '../core/config.js';
import { listRuns, runFile, validRunId } from '../core/store.js';
import { listProjects, canon, commandExists, defaultCommand, splitCommand, projectApproval, agentSignature, repinAgentFiles } from '../core/registry.js';
import { describeSchedule } from '../core/schedule.js';
import { envVar, CMD } from '../core/brand.js';
import { serveStdio } from './mcp-stdio.js';
import { needsVerify } from '../sessions/verify.js';
import { sessionTools, createSessions } from './session-mcp.js';
import { backupFile } from '../guards/skill.js';
import { searchSessions, sessionSummary, projectTimeline } from '../sessions/history-search.js';
import { assistantFromEnv, assistantRaw, isAssistantDir } from '../sessions/assistant-env.js';
import { DRAFT_TOOLS, createDraft, draftView, waitDraft, readDraft } from '../sessions/assistant.js';
import { readRun } from '../core/store.js';
import { sessionTitleOf } from '../sessions/session.js';

/** Not "domek": that name belongs to the run's own tools (io-mcp) and the chat approvals (approve-mcp). */
export const CONTROL_SERVER = 'domek-control';
/** The same server under an older name: recognized in configs, replaced by CONTROL_SERVER on the next install. */
export const LEGACY_CONTROL_SERVERS = ['zenobot-control'];
export const MAX_DEPTH_DEFAULT = 2;
export const WAIT_MAX_SEC = 300;
export const WAIT_DEFAULT_SEC = 120;
export const RESULT_MAX = 4000;

const int = (v) => {
  const n = Number.parseInt(String(v ?? ''), 10);
  return Number.isFinite(n) && n >= 0 ? n : null;
};
/** Depth of the agent this server serves: 0 = started by a person's agent, 1 = inside a run started over MCP … */
export const currentDepth = () => int(envVar('MCP_DEPTH')) ?? 0;
/** Limit: --max-depth > $DOMEK_MCP_MAX_DEPTH > 2. A run is refused when its depth (current + 1) would exceed it. */
export const maxDepth = (flag) => int(flag) ?? int(envVar('MCP_MAX_DEPTH')) ?? MAX_DEPTH_DEFAULT;

const projectProp = { project: { type: 'string', description: 'Project folder path or name (from list_projects). Optional when only one project has the task.' } };

export function controlTools({ all = false, assistant = false } = {}) {
  const p = all ? projectProp : {};
  const obj = (properties, required = []) => ({ type: 'object', properties: { ...properties, ...p }, ...(required.length ? { required } : {}) });
  return [
    {
      name: 'list_projects',
      description: all ? 'Lists all domek.sh projects (folders with domek.json) with their number of tasks.' : 'Shows the domek.sh project this server works on (one folder with domek.json).',
      inputSchema: { type: 'object', properties: {} },
    },
    {
      name: 'list_tasks',
      description: 'Lists the domek.sh automations (tasks) of a project: name, schedule, enabled, last run and its status.',
      inputSchema: obj({}),
    },
    {
      name: 'task_status',
      description: 'Details of one task: schedule, enabled, whether a run is in progress, and its last run.',
      inputSchema: obj({ name: { type: 'string', description: 'Task id or name' } }, ['name']),
    },
    {
      name: 'get_result',
      description: 'Result of a run: status, result text (truncated if long), cost, verifier verdict, path to the full log. Pass run_id, or a task name for its latest run.',
      inputSchema: obj({ run_id: { type: 'string' }, name: { type: 'string', description: 'Task id or name (latest run)' } }),
    },
    {
      name: 'run_task',
      description: 'Starts a run of an existing task now (like "run now" in domek.sh) and returns its run_id at once. Then call wait_run(run_id) to get the result.',
      inputSchema: obj({ name: { type: 'string', description: 'Task id or name' } }, ['name']),
    },
    {
      name: 'wait_run',
      description: `Waits for a run to finish (at most ${WAIT_MAX_SEC} s) and returns its result, or {"status":"running"} – then call it again.`,
      inputSchema: obj({ run_id: { type: 'string' }, timeoutSec: { type: 'number', description: `Seconds to wait, default ${WAIT_DEFAULT_SEC}, max ${WAIT_MAX_SEC}; 0 = just check once` } }, ['run_id']),
    },
    ...sessionTools(p).map((t) => (assistant && DRAFT_TOOLS.has(t.name) ? { ...t, description: `${t.description} In the domek.sh Assistant this only saves a draft: the user approves, edits or cancels it in domek.sh (see draft_status).` } : t)),
    ...historyTools(all).filter((t) => assistant || t.name !== 'draft_status'),
  ];
}

/** 168: reading the history across projects (src/history-search.js) and the Assistant's drafts. */
function historyTools(all) {
  const p = all ? { project: { type: 'string', description: 'Project folder path or name (from list_projects). Optional: all projects.' } } : {};
  return [
    {
      name: 'search_sessions',
      description: `Full-text search in the history of agent sessions, chats and automation runs${all ? ' of every project (or one)' : ''} – also sessions started outside domek.sh. Returns session_id, project, title, time and a snippet around the hit, newest first. Then session_summary(session_id).`,
      inputSchema: { type: 'object', properties: { query: { type: 'string', description: 'Words to look for (all of them must occur)' }, ...p, days: { type: 'number', description: 'Only the last N days (default 30; 0 = all)' }, limit: { type: 'number', description: 'Results, default 10, max 30' } }, required: ['query'] },
    },
    {
      name: 'session_summary',
      description: 'What one session (or run) was about: its summary when it has one, otherwise its newest messages (shortened). session_id from search_sessions or list_sessions.',
      inputSchema: { type: 'object', properties: { session_id: { type: 'string' }, ...p }, required: ['session_id'] },
    },
    {
      name: 'project_timeline',
      description: "The project's journal: what happened in it, entry by entry (summaries of conversations, runs and changes), newest first.",
      inputSchema: { type: 'object', properties: { ...(all ? { project: { type: 'string', description: 'Project folder path or name (from list_projects)' } } : {}), since: { type: 'string', description: 'A date (2026-12-01) or a number of days' }, limit: { type: 'number', description: 'Entries, default 10, max 50' } }, ...(all ? { required: ['project'] } : {}) },
    },
    {
      name: 'draft_status',
      description: 'The domek.sh Assistant only: the state of a draft made by send_message / answer / start_session – pending (waits for the user), sent (with session_id), rejected. timeoutSec: wait while it is pending (max 300).',
      inputSchema: { type: 'object', properties: { draft_id: { type: 'string' }, timeoutSec: { type: 'number' } }, required: ['draft_id'] },
    },
  ];
}

/** Parent → child pids of every process (one `ps`) → the ancestors of `pid`, nearest first. */
export function ancestorPids(pid = process.pid) {
  const r = spawnSync('ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8' });
  if (r.error || r.status !== 0) return [];
  const parent = new Map();
  for (const line of String(r.stdout).split('\n')) {
    const m = line.trim().match(/^(\d+)\s+(\d+)$/);
    if (m) parent.set(Number(m[1]), Number(m[2]));
  }
  const out = [];
  for (let cur = parent.get(pid); cur && cur > 1 && out.length < 40 && !out.includes(cur); cur = parent.get(cur)) out.push(cur);
  return out;
}

/**
 * The domek.sh run this server serves (its agent is one of our ancestors), or null. Second carrier of the depth next to
 * DOMEK_MCP_DEPTH: Hermes starts stdio MCP servers with a filtered env (PATH, HOME … only), so the variable is lost.
 */
export function findParentRun(projects, pids = ancestorPids()) {
  if (!pids.length) return null;
  for (const d of projects) {
    let runs = [];
    try {
      runs = listRuns(d);
    } catch {}
    // a run / terminal session: its agent's pid; a chat session (040 e3): the pid of the turn in flight
    const r = runs.find((x) => x.status === 'running' && ((x.pid && pids.includes(x.pid)) || (x.turn?.pid && pids.includes(x.turn.pid))));
    if (r) return { dir: d, run: r };
  }
  return null;
}

const json = (v) => ({ content: [{ type: 'text', text: JSON.stringify(v, null, 2) }] });
const errText = (t) => ({ content: [{ type: 'text', text: t }], isError: true });
class UserError extends Error {}

const isTaskRun = (r) => r && r.kind !== 'session' && r.scheduleId;
const isRealRun = (r) => isTaskRun(r) && r.status !== 'missed' && r.status !== 'skipped' && r.status !== 'blocked_config' && r.status !== 'waiting_limit';

/** A finished run whose verification is due but not started (no r.verify yet). */
export const verifyPending = (r) => r.status !== 'running' && !!r.verifyCfg?.enabled && needsVerify(r);
/** wait_run keeps waiting for the verifier this long after the run ended (it may never start: its process is gone). */
export const VERIFY_GRACE_MS = 15_000;

/** What an agent sees of a run. */
export function runView(dir, r, { full = true } = {}) {
  const v = {
    run_id: r.id,
    project: dir,
    task: r.scheduleId,
    name: r.name,
    status: r.status,
    trigger: r.trigger || null,
    startedAt: r.startedAt || null,
    finishedAt: r.finishedAt || null,
    ...(r.origin ? { origin: r.origin } : {}),
  };
  if (!full) return v;
  const text = r.status === 'success' ? r.result || '' : r.error || r.result || '';
  if (text) {
    v.result = text.length > RESULT_MAX ? text.slice(0, RESULT_MAX) : text;
    if (text.length > RESULT_MAX) v.truncated = `${text.length - RESULT_MAX} more characters – see the full log`;
  }
  if (r.costUsd != null) v.costUsd = r.costUsd;
  if (r.verify) v.verify = { state: r.verify.state, ...(r.verify.status ? { verdict: r.verify.status } : {}), ...(r.verify.summary ? { summary: r.verify.summary } : {}) };
  else if (verifyPending(r)) {
    // finished, but the verifier has not started yet (it starts right after the run, from the process that ran it)
    v.verify = { state: 'pending' };
    v.note = 'the result has no verifier verdict yet – call get_result / wait_run again in a moment for it';
  }
  if (r.status === 'waiting_input') v.waitingFor = r.waitingFor || [];
  if (r.status === 'waiting_approval') v.note = `the run waits for the user's approval of ${r.deferred?.name || 'an action'} (domek.sh Inbox) – it continues after Approve / Deny`; // 089
  if (r.missingOutputs?.length) v.missingOutputs = r.missingOutputs;
  if (r.sessionId) v.sessionId = r.sessionId;
  v.log = runFile(dir, r.id, 'jsonl');
  return v;
}

/**
 * The tools over a scope: one project (projectDir) or all registered ones (all). Returns { tools, call }.
 * depth / limit: the recursion guard (see currentDepth / maxDepth).
 */
export function createControl({ projectDir, all = false, depth = currentDepth(), limit = maxDepth(), pollMs = 500, parent: parentOpt, sessionOpts = {}, assistant = assistantFromEnv(), origin: originOpt = null } = {}) {
  const dirs = () => (all ? listProjects().filter((d) => projectConfigExists(d)) : [canon(projectDir)]);
  const everyDir = () => [...new Set([...dirs(), ...listProjects()])];

  // the run whose agent started this server (found once, by process ancestry) – its depth and the origin of new work;
  // 168: the Assistant's folder is searched too (a domek-control from the user's own config, without the env marker)
  let parentFound;
  const parent = () => {
    if (parentFound === undefined) parentFound = parentOpt !== undefined ? parentOpt : findParentRun([...everyDir(), ...(fs.existsSync(assistantRaw()) ? [assistantRaw()] : [])]);
    return parentFound;
  };
  /** 168: in the Assistant, send_message / answer / start_session only save a draft for the user. */
  const draftMode = () => assistant || isAssistantDir(parent()?.dir);
  const myDepth = () => Math.max(depth, parent()?.run.mcpDepth || 0);
  const originOf = (client, extra = {}) => {
    if (originOpt) return { ...originOpt, ...(client ? { client } : {}), ...extra }; // 168: an approved draft of the Assistant
    const p = parent();
    return { by: 'mcp', ...(client ? { client } : {}), ...(p ? { run: p.run.id, task: p.run.scheduleId || null, ...(p.dir !== canon(projectDir || '') ? { project: p.dir } : {}) } : {}), ...extra };
  };
  /** Runs started over MCP in the last hour, all projects together. */
  const mcpRunsLastHour = (now = Date.now()) => {
    let n = 0;
    for (const d of everyDir()) {
      let runs = [];
      try {
        runs = listRuns(d);
      } catch {}
      n += runs.filter((r) => r.via === 'mcp' && now - Date.parse(r.startedAt || 0) < 3600e3).length;
    }
    return n;
  };

  /** Why new work (a run, a session) is refused now – the recursion guard and the hourly limit – or null. */
  function guard(what = 'runs') {
    const d = myDepth();
    if (d + 1 > limit) {
      return (
        `Refused: this agent already runs ${d} level(s) deep in domek.sh ${what} started over MCP; the limit is ${limit} (protection against agents starting agents without end). ` +
        'Do the work yourself, or ask the user. The limit can be changed with DOMEK_MCP_MAX_DEPTH or domek mcp --max-depth N.'
      );
    }
    const perHour = mcpRunsPerHour();
    if (perHour > 0) {
      const n = mcpRunsLastHour();
      if (n >= perHour) {
        return (
          `Refused: ${n} run(s) / session(s) were started over MCP in the last hour, the limit is ${perHour} per hour (all projects together). ` +
          'Wait, or ask the user. The limit is "mcpRunsPerHour" in ~/.domek/config.json (0 = no limit).'
        );
      }
    }
    return null;
  }

  function pickProject(arg, taskName = null) {
    const list = dirs();
    if (!all) {
      if (!projectConfigExists(list[0])) throw new UserError(`${list[0]} is not a domek.sh project (no domek.json) – start the server in a project folder or pass --project <dir>`);
      return list[0];
    }
    if (typeof arg === 'string' && arg) {
      const abs = canon(arg);
      const hits = list.filter((d) => d === abs || path.basename(d) === arg);
      if (hits.length === 1) return hits[0];
      if (hits.length > 1) throw new UserError(`project name "${arg}" is ambiguous – pass the path: ${hits.join(', ')}`);
      throw new UserError(`no project "${arg}". Projects: ${list.map((d) => path.basename(d)).join(', ') || '(none)'}`);
    }
    if (taskName) {
      const hits = list.filter((d) => findTask(d, taskName, false));
      if (hits.length === 1) return hits[0];
      if (hits.length > 1) throw new UserError(`task "${taskName}" exists in several projects – pass "project": ${hits.join(', ')}`);
      throw new UserError(`no task "${taskName}" in any project`);
    }
    if (list.length === 1) return list[0];
    throw new UserError('pass "project" (see list_projects)');
  }

  function findTask(dir, name, strict = true) {
    const { schedules, error } = loadConfig(dir);
    const s = schedules.find((x) => x.id === name) || schedules.find((x) => x.name === name); // id first
    if (!s && strict) throw new UserError(`no task "${name}"${error ? ` (${error})` : ''}. Tasks: ${schedules.map((x) => x.id).join(', ') || '(none)'}`);
    return s || null;
  }

  function taskView(dir, s, runs) {
    const mine = runs.filter((r) => r.scheduleId === s.id);
    const last = mine.find(isRealRun) || null;
    return {
      name: s.id,
      title: s.name,
      agent: s.agent,
      schedule: s.parsed ? describeSchedule(s.parsed) : String(s.schedule || '') || null,
      webhook: !!s.webhook,
      enabled: s.enabled,
      ...(s.error ? { error: s.error } : {}),
      running: mine.filter((r) => r.status === 'running').map((r) => r.id),
      lastRun: last ? runView(dir, last, { full: false }) : null,
    };
  }

  function findRun(runId, projectArg) {
    if (!validRunId(runId)) throw new UserError('invalid run_id');
    const list = all && projectArg ? [pickProject(projectArg)] : all ? dirs() : [pickProject()];
    for (const d of list) {
      const r = listRuns(d).find((x) => x.id === runId && isTaskRun(x));
      if (r) return { dir: d, run: r };
    }
    throw new UserError(`no run "${runId}"${all ? '' : ' in this project'}`);
  }

  // finished = no verdict will come any more: the run ended and the verifier is done / not wanted / not started in time
  const finished = (r) => r.status !== 'running' && r.verify?.state !== 'checking' && !(verifyPending(r) && Date.now() - Date.parse(r.finishedAt || 0) < VERIFY_GRACE_MS);

  /** 168: send_message / answer / start_session in the Assistant → a draft (checked now, run when the user approves). */
  function makeDraft(name, a) {
    let args, target;
    if (name === 'start_session') {
      const prompt = typeof a.prompt === 'string' ? a.prompt.trim() : '';
      if (!prompt) throw new UserError('Pass "prompt" (the first message).');
      if (prompt.length > 50_000) throw new UserError('the prompt is too long (max 50000 characters)');
      if (a.agent != null && !AGENTS.includes(a.agent)) throw new UserError(`agent must be ${AGENTS.map((x) => `"${x}"`).join(', ').replace(/, ([^,]*)$/, ' or $1')}`);
      const dir = pickProject(a.project);
      args = { prompt, project: dir, ...(a.agent ? { agent: a.agent } : {}) };
      target = { project: dir, title: 'New session' };
    } else {
      if (typeof a.session_id !== 'string' || !validRunId(a.session_id)) throw new UserError('invalid session_id');
      const list = all && a.project ? [pickProject(a.project)] : all ? dirs() : [pickProject()];
      let found = null;
      for (const d of list) {
        const r = readRun(d, a.session_id);
        if (r) {
          found = { dir: d, run: r };
          break;
        }
      }
      if (!found || found.run.kind !== 'session') throw new UserError(`no session "${a.session_id}" (list_sessions / search_sessions; a session started outside domek.sh cannot be written to)`);
      if (parent() && parent().run.id === a.session_id) throw new UserError('this is your own session');
      target = { project: found.dir, session_id: a.session_id, title: sessionTitleOf(found.run) };
      if (name === 'send_message') {
        const text = typeof a.text === 'string' ? a.text.trim() : '';
        if (!text) throw new UserError('Pass "text".');
        if (text.length > 50_000) throw new UserError('the message is too long (max 50000 characters)');
        args = { session_id: a.session_id, project: found.dir, text };
      } else {
        if (a.decision != null) throw new UserError('Refused: permission questions of sessions are answered by the user in domek.sh, not by the Assistant.');
        if (!Array.isArray(a.answers) || !a.answers.length) throw new UserError('Pass "answers" (one per question).');
        args = { session_id: a.session_id, project: found.dir, answers: a.answers.map((x) => (Array.isArray(x) ? x.map(String) : String(x ?? ''))) };
      }
    }
    const p = parent();
    const d = createDraft({ kind: name, args, target, chatId: p && isAssistantDir(p.dir) ? p.run.id : null });
    return {
      draft_id: d.id,
      state: 'pending',
      kind: name,
      project: d.project,
      ...(d.session_id ? { session_id: d.session_id } : {}),
      note: 'Nothing was sent yet: the draft waits for the user’s approval in domek.sh (they may edit or cancel it). Tell the user, then check draft_status(draft_id).',
    };
  }

  async function call(name, a, { isClosed = () => false, client = null } = {}) {
    try {
      if (name === 'list_projects') {
        return json(
          dirs().map((d) => {
            const { schedules, error, config } = loadConfig(d);
            const appr = config ? projectApproval(d, config) : { approved: true };
            return { name: path.basename(d), path: d, tasks: schedules.length, ...(appr.approved ? {} : { waitingForApproval: true }), ...(error ? { error } : {}) };
          }),
        );
      }
      if (name === 'list_tasks') {
        const dir = pickProject(a.project);
        const { schedules, error } = loadConfig(dir);
        const runs = listRuns(dir);
        return json({ project: dir, ...(error ? { error } : {}), tasks: schedules.map((s) => taskView(dir, s, runs)) });
      }
      if (name === 'task_status') {
        if (typeof a.name !== 'string' || !a.name) return errText('Pass "name" (task id or name).');
        const dir = pickProject(a.project, a.name);
        const s = findTask(dir, a.name);
        const runs = listRuns(dir);
        const v = taskView(dir, s, runs);
        const last = runs.find((r) => r.scheduleId === s.id && isRealRun(r));
        return json({ project: dir, ...v, lastRun: last ? runView(dir, last) : null });
      }
      if (name === 'get_result') {
        if (typeof a.run_id === 'string' && a.run_id) {
          const { dir, run } = findRun(a.run_id, a.project);
          return json(runView(dir, run));
        }
        if (typeof a.name !== 'string' || !a.name) return errText('Pass "run_id" or "name" (task id or name).');
        const dir = pickProject(a.project, a.name);
        const s = findTask(dir, a.name);
        const last = listRuns(dir).find((r) => r.scheduleId === s.id && isRealRun(r));
        if (!last) return json({ project: dir, task: s.id, status: 'never_run' });
        return json(runView(dir, last));
      }
      if (name === 'run_task') {
        if (typeof a.name !== 'string' || !a.name) return errText('Pass "name" (task id or name).');
        const depth = myDepth();
        const refused = guard('runs');
        if (refused) return errText(refused);
        const dir = pickProject(a.project, a.name);
        const engine = new Engine(dir, { mode: 'mcp' }); // not "cli": a project waiting for approval stays blocked
        if (engine.configError) return errText(`${dir}: ${engine.configError}`);
        const s = engine.schedules.find((x) => x.id === a.name) || engine.schedules.find((x) => x.name === a.name);
        if (!s) throw new UserError(`no task "${a.name}". Tasks: ${engine.schedules.map((x) => x.id).join(', ') || '(none)'}`);
        const cmd = s.command || engine.command; // (normalize gives a non-Claude task its agent's command)
        if (cmd && !commandExists(cmd)) return errText(`command "${splitCommand(cmd)[0]}" of task "${s.id}" not found in PATH`);
        // parallel: a run may start its own task again (a chain) – the depth limit and the hourly limit guard that path
        const { run, done } = engine.runNow(s.id, { extra: { via: 'mcp', mcpDepth: depth + 1, origin: originOf(client) }, parallel: true });
        done.catch(() => {});
        return json({
          run_id: run.id,
          project: dir,
          task: s.id,
          status: run.status,
          ...(run.status === 'waiting_input' ? { waitingFor: run.waitingFor || [], note: 'the task asks the user for input first (domek.sh Inbox)' } : {}),
          next: 'call wait_run with this run_id',
        });
      }
      if (name === 'wait_run') {
        if (typeof a.run_id !== 'string' || !a.run_id) return errText('Pass "run_id".');
        // 0 = check once (was: 0 → the default); missing / not a number → the default
        const asked = a.timeoutSec == null || a.timeoutSec === '' ? NaN : Number(a.timeoutSec);
        const sec = Math.min(Math.max(Number.isFinite(asked) ? asked : WAIT_DEFAULT_SEC, 0), WAIT_MAX_SEC);
        const deadline = Date.now() + sec * 1000;
        let { dir, run } = findRun(a.run_id, a.project);
        while (!finished(run) && Date.now() < deadline && !isClosed()) {
          await new Promise((ok) => setTimeout(ok, Math.min(pollMs, Math.max(deadline - Date.now(), 0))));
          run = listRuns(dir).find((x) => x.id === run.id) || run;
        }
        if (run.status === 'running') return json({ run_id: run.id, project: dir, status: 'running', startedAt: run.startedAt, next: 'call wait_run again' });
        return json(runView(dir, run));
      }
      // 168: the history across projects
      const scope = () => (all && a.project ? [pickProject(a.project)] : all ? dirs() : [pickProject()]);
      if (name === 'search_sessions') {
        const r = await searchSessions(scope(), { query: a.query, days: a.days ?? undefined, limit: a.limit });
        return r.error ? errText(r.error) : json(r);
      }
      if (name === 'session_summary') {
        const r = await sessionSummary(scope(), a.session_id);
        return r.error ? errText(r.error) : json(r);
      }
      if (name === 'project_timeline') {
        const r = projectTimeline(pickProject(a.project), { since: a.since, limit: a.limit });
        return r.error ? errText(r.error) : json(r);
      }
      if (name === 'draft_status') {
        if (!readDraft(a.draft_id)) return errText(`no draft "${a.draft_id ?? ''}"`);
        const d = await waitDraft(a.draft_id, { timeoutSec: a.timeoutSec, pollMs, isClosed });
        const v = draftView(d);
        const next = d.state === 'sent' ? (d.session_id ? 'call wait_reply with this session_id' : 'done') : d.state === 'pending' ? 'still waiting for the user – check again later' : null;
        return json({ draft_id: v.id, state: v.state, kind: v.kind, project: v.project, ...(v.session_id ? { session_id: v.session_id } : {}), text: v.text, ...(v.edited ? { edited: true } : {}), ...(v.lastError ? { lastError: v.lastError } : {}), ...(next ? { next } : {}) });
      }
      if (DRAFT_TOOLS.has(name) && draftMode()) return json(makeDraft(name, a));
      if (sessions.names.has(name)) {
        const r = await sessions.call(name, a, { isClosed, client });
        return r?.error ? errText(r.error) : json(r);
      }
      return errText(`unknown tool ${name}`);
    } catch (e) {
      if (e instanceof UserError) return errText(e.message);
      throw e;
    }
  }

  const sessions = createSessions({ pickProject, dirs, guard: () => guard('runs or sessions'), originOf, depth: myDepth, parent }, { pollMs, ...sessionOpts });
  return { tools: controlTools({ all, assistant }), call, close: () => sessions.close() };
}

export function serveControl({ input = process.stdin, output = process.stdout, version = '0', ...opts } = {}) {
  const { tools, call, close } = createControl(opts);
  // the connection to domek serve (sessions) would keep the process alive after the client went away
  return serveStdio({ serverName: CONTROL_SERVER, tools, call, input, output, version }).finally(close);
}

/**
 * The server entry for a client's config. Project (.mcp.json, may travel with the repo to another Mac): `domek` from
 * PATH. Global (this Mac's user config): absolute node + bin, so it works without PATH.
 */
export function serverEntry({ binPath, all = false, global = false, execPath = process.execPath }) {
  const args = ['mcp', ...(all ? ['--all'] : [])];
  return global ? { type: 'stdio', command: execPath, args: [binPath, ...args] } : { type: 'stdio', command: CMD, args };
}

/** The user-scope entry Claude Code has now under name (~/.claude.json, read only), or null. */
export function currentGlobalEntry(name = CONTROL_SERVER) {
  try {
    const data = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.claude.json'), 'utf8'));
    const e = data?.mcpServers?.[name];
    return e && typeof e === 'object' ? e : null;
  } catch {
    return null;
  }
}

/** The older names Claude Code's user scope still has. */
export const legacyGlobalNames = () => LEGACY_CONTROL_SERVERS.filter((n) => currentGlobalEntry(n));

/** Adds (or updates) the entry in <dir>/.mcp.json, keeping every other entry. → 'added' | 'updated' | 'unchanged'. */
export function installProject(dir, entry) {
  const p = path.join(dir, '.mcp.json');
  let data = {};
  if (fs.existsSync(p)) {
    const text = fs.readFileSync(p, 'utf8');
    if (text.trim()) {
      try {
        data = JSON.parse(text);
      } catch (e) {
        throw new Error(`${p} is not valid JSON (${e.message}) – fix it first, nothing was changed`);
      }
      if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error(`${p}: expected an object – nothing was changed`);
    }
  }
  const servers = data.mcpServers && typeof data.mcpServers === 'object' && !Array.isArray(data.mcpServers) ? data.mcpServers : {};
  const old = LEGACY_CONTROL_SERVERS.filter((n) => n in servers);
  const before = servers[CONTROL_SERVER] || (old.length ? servers[old[0]] : undefined);
  if (servers[CONTROL_SERVER] && !old.length && JSON.stringify(before) === JSON.stringify(entry)) return { file: p, state: 'unchanged' };
  const rest = Object.fromEntries(Object.entries(servers).filter(([k]) => !old.includes(k))); // the old name is replaced
  data.mcpServers = { ...rest, [CONTROL_SERVER]: entry };
  const backup = before ? backupFile(p, 'project-mcp.json') : null; // a changed entry → the old file is kept
  let agentBefore = null;
  try {
    agentBefore = agentSignature(dir);
  } catch {}
  fs.writeFileSync(p, JSON.stringify(data, null, 2) + '\n');
  try {
    repinAgentFiles(dir, agentBefore); // domek.sh's own write keeps an approved project approved
  } catch {}
  return { file: p, state: before ? 'updated' : 'added', backup };
}

/**
 * User scope of Claude Code: `claude mcp add-json --scope user`. Nothing is removed before an add can succeed: first a
 * plain add; only when it fails because the name is taken, remove + add – and if that add fails, the old entry (read
 * from ~/.claude.json) is put back. command: the Claude Code command with its own leading words ("npx … claude").
 */
export function installGlobal(entry, { command = defaultCommand(), current = currentGlobalEntry, legacy = legacyGlobalNames } = {}) {
  const [first, ...pre] = splitCommand(command);
  const bin = first.replace(/^~(?=\/)/, os.homedir());
  if (!commandExists(command)) return { ok: false, error: `"${first}" not found in PATH` };
  const before = current();
  const old = legacy();
  if (before && !old.length && JSON.stringify(before) === JSON.stringify(entry)) return { ok: true, state: 'unchanged' };
  const claude = (...args) => spawnSync(bin, [...pre, 'mcp', ...args], { encoding: 'utf8' });
  const msg = (r) => (r.error?.message || r.stderr || r.stdout || `exit ${r.status}`).trim();
  const add = (e) => claude('add-json', '--scope', 'user', CONTROL_SERVER, JSON.stringify(e));
  // an entry under an older name goes only after the new one was added (a failed remove leaves both – harmless)
  const dropOld = () => old.forEach((n) => claude('remove', '--scope', 'user', n));
  let r = add(entry);
  if (!r.error && r.status === 0) {
    dropOld();
    return { ok: true, state: before || old.length ? 'updated' : 'added' };
  }
  if (!before && !/already exists|exists/i.test(msg(r))) return { ok: false, error: msg(r) };
  const rm = claude('remove', '--scope', 'user', CONTROL_SERVER);
  if (rm.error || rm.status !== 0) return { ok: false, error: msg(r) };
  r = add(entry);
  if (!r.error && r.status === 0) {
    dropOld();
    return { ok: true, state: 'updated' };
  }
  if (before) add(before); // put the old entry back
  return { ok: false, error: msg(r) };
}

const USAGE = `usage: domek mcp [--all] [--project <dir>] [--max-depth N]   run the MCP server (stdio) "${CONTROL_SERVER}"
       domek mcp install [--all]       add it to .mcp.json of this project (runs "domek" from PATH; other entries stay)
       domek mcp install --global [--all]   add it to Claude Code's user config (absolute paths; claude mcp add-json --scope user)
       domek mcp install --agent claude|hermes|antigravity|all [--global] [--all]
                                         hermes / antigravity: always for the whole user (hermes mcp add, agy mcp add);
                                         all: every installed agent (Claude: this project, or --global)
       domek mcp status                which agents have "${CONTROL_SERVER}" (Claude: user scope and this project)`;

const verb = (state) => (state === 'unchanged' ? 'already in' : state === 'updated' ? 'updated in' : 'added to');

/** Claude Code: this project's .mcp.json, or with global its user scope. → exit code. */
function installForClaude({ projectDir, binPath, all, global }) {
  const entry = serverEntry({ binPath, all, global });
  if (global) {
    const r = installGlobal(entry);
    if (!r.ok) {
      console.error(`✖ could not add it with Claude Code (${r.error}). Add it by hand to your MCP client config:\n${JSON.stringify({ mcpServers: { [CONTROL_SERVER]: entry } }, null, 2)}`);
      return 1;
    }
    console.log(`✓ "${CONTROL_SERVER}" ${verb(r.state)} Claude Code (user scope)${all ? ' – all projects' : ' – the project of the folder Claude runs in'}`);
    return 0;
  }
  try {
    const r = installProject(projectDir, entry);
    console.log(`${r.state === 'unchanged' ? '✓ already there' : `✓ ${r.state}`}: "${CONTROL_SERVER}" in ${r.file}${r.backup ? ` (old file copied to ${r.backup})` : ''}`);
    if (r.state !== 'unchanged') console.log('  Claude Code asks once to allow servers from .mcp.json (or: claude mcp list).');
    if (!commandExists(CMD)) console.log('  ⚠ "domek" is not in PATH here – the entry runs "domek mcp" (npm i -g / npm link), or use --global for absolute paths.');
    return 0;
  } catch (e) {
    console.error(`✖ ${e.message}`);
    return 1;
  }
}

/** Hermes / agy: always user-wide (Hermes has no project MCP; agy's project file is not confirmed – 070 report). */
async function installForAgent(id, { binPath, all }) {
  const am = await import('../agents/agent-mcp.js');
  const { agentLabel } = await import('../agents/agents.js');
  const entry = serverEntry({ binPath, all, global: true });
  // (each agent's own MCP config and CLI: ~/.hermes/config.yaml / agy's mcp_config.json – install commands differ)
  const r = id === 'hermes' ? am.installHermes(entry) : am.installAntigravity(entry);
  const label = agentLabel(id);
  if (!r.ok) {
    // (108: each agent's own CLI command to add an MCP server – shown when the automatic edit failed)
    const cmd = id === 'hermes' ? `hermes mcp add ${CONTROL_SERVER} --command ${entry.command} --args ${entry.args.join(' ')}` : `agy mcp add ${CONTROL_SERVER} -- ${entry.command} ${entry.args.join(' ')}`;
    console.error(`✖ could not add "${CONTROL_SERVER}" to ${label} (${r.error}).${r.backup ? ` Its config was copied to ${r.backup} first.` : ''} Run it yourself:\n  ${cmd}`);
    return 1;
  }
  console.log(`✓ "${CONTROL_SERVER}" ${verb(r.state)} ${label} (all its sessions${all ? ', every project' : ' – the project of the folder it runs in'})${r.backup ? ` – old config copied to ${r.backup}` : ''}`);
  if (r.warning) console.log(`  ⚠ ${r.warning}`);
  return 0;
}

/** `domek mcp status`: per agent (Claude: user scope + this project's .mcp.json). */
async function mcpStatus({ projectDir, binPath, all }) {
  const am = await import('../agents/agent-mcp.js');
  const { AGENT_IDS, agentLabel, agentState } = await import('../agents/agents.js');
  const word = { current: '● installed', different: '○ different entry (domek mcp install --agent <id> updates it)', disabled: '○ installed but disabled', missing: '○ not installed' };
  for (const id of AGENT_IDS()) {
    const st = agentState(id, { adoptPath: false });
    // an entry only under an older name → "different" (domek mcp install replaces it)
    const claudeEntry = () => currentGlobalEntry() || (legacyGlobalNames().length ? { legacy: true } : null);
    const s = am.agentMcpStatus(id, serverEntry({ binPath, all, global: true }), { claudeEntry });
    let line = `${agentLabel(id).padEnd(20)} ${word[s].replace('<id>', id)}${id === 'claude' ? ' (user scope)' : ''}`;
    if (id === 'claude') {
      let proj = null;
      try {
        const servers = JSON.parse(fs.readFileSync(path.join(projectDir, '.mcp.json'), 'utf8'))?.mcpServers;
        proj = servers?.[CONTROL_SERVER] || LEGACY_CONTROL_SERVERS.map((n) => servers?.[n]).find(Boolean) || null;
      } catch {}
      line += ` · this project: ${proj ? 'yes' : 'no'}`;
    }
    console.log(st.installed ? line : `${agentLabel(id).padEnd(20)} – agent not installed`);
  }
  return 0;
}

/** `domek mcp …` – returns the exit code. */
export async function mcpCommand({ sub, flags = {}, projectDir, binPath }) {
  if (flags.help || flags.h) {
    console.log(USAGE);
    return 0;
  }
  if (sub === 'status') return mcpStatus({ projectDir, binPath, all: !!flags.all });
  if (sub === 'install') {
    const all = !!flags.all;
    const { agentsFromFlag, agentState, agentLabel } = await import('../agents/agents.js');
    const pick = agentsFromFlag(flags.agent);
    if (pick?.error) {
      console.error(`✖ ${pick.error}`);
      return 1;
    }
    if (!pick) return installForClaude({ projectDir, binPath, all, global: !!flags.global });
    let code = 0;
    for (const id of pick.ids) {
      if (pick.all && !agentState(id, { adoptPath: false }).installed) {
        console.log(`– ${agentLabel(id)}: not installed – skipped`);
        continue;
      }
      const c = id === 'claude' ? installForClaude({ projectDir, binPath, all, global: !!flags.global }) : await installForAgent(id, { binPath, all });
      code = code || c;
    }
    return code;
  }
  if (sub) {
    console.error(USAGE);
    return 1;
  }
  if (flags['max-depth'] !== undefined && int(flags['max-depth']) == null) {
    console.error('✖ --max-depth needs a number ≥ 0');
    return 1;
  }
  // runs started by this server are one level deeper: run.mcpDepth = depth + 1 → runner.js puts it in their env
  await serveControl({ projectDir, all: !!flags.all, depth: currentDepth(), limit: maxDepth(flags['max-depth']) });
  return 0;
}
