// Interactive terminal sessions, helper sessions, chat actions, external sessions, and approval decisions.
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { listRuns } from '../core/store.js';
import { MODEL_ALIASES, AGENTS, AGENT_LABELS } from '../core/config.js';
import { adapterOf, isAgentId } from '../agents/index.js';
import { commandExists } from '../core/registry.js';
import { agentState } from '../agents/agents.js';
import { commandParts, resumeArgv, noSessionReason, decideDeferred } from '../sessions/runner.js';
import { sessionPlan, branchPlan, newSessionId, defaultSessionAgent, continuePlan } from '../sessions/session.js';
import * as chat from '../sessions/chat.js';
import { assistantRaw } from '../sessions/assistant-env.js';
import { decide, readTerminalMeta } from '../guards/approve.js';
import * as external from '../sessions/external.js';
import { installSkill, addWithClaudePrompt, improveWithClaudePrompt, ADD_WITH_CLAUDE_ARGS } from '../guards/skill.js';
import { isKnown, isAssistantDir, isPending, engineOf, homeEngine, validRunId, findRun, oneLineTitle, eachProjectRuns } from './guards.js';
import { focusRunText } from './runs.js';
import { beginMessage, newMessageId, validMessageId } from '../sessions/message-log.js';
import { readRun } from '../core/store-runs.js';

/**
 * What to run in the terminal panel – the same argv as the TUI builds:
 *  resume  → <command> --resume <sessionId> in the run's folder (domek resume / o)
 *  add     → <command> --disallowedTools=AskUserQuestion "<add prompt>" (new task → with Claude)
 *  improve → same with the improve prompt and the verifier's notes (i)
 * add/improve install the domek skill first and expect DOMEK_RETURN_FILE (Claude touches it when done).
 */
export function sessionSpec(hub, dir, kind, ref) {
  if (!isKnown(hub, dir)) throw new Error('unknown project – add the folder first');
  if (isPending(hub, dir)) throw new Error('this project waits for approval – approve it first');
  if (kind === 'resume') {
    const r = findRun(dir, ref);
    if (!r) throw new Error('this run has no session');
    if (noSessionReason(r)) throw new Error(noSessionReason(r));
    // sessionId/agent stay on the server (per PTY) – the Messages view reads that session's transcript
    // a name the user gave the entry goes to Claude Code too (--name)
    const a = adapterOf(r);
    return { kind, cwd: r.cwd || dir, argv: [...resumeArgv(r), ...a.nameArgs(r)], title: r.name, returnFile: false, sessionId: r.sessionId, agent: a.id };
  }
  if (kind === 'add' || kind === 'improve') {
    const p = helperSessionPlan(hub, dir, kind, ref);
    return { kind, cwd: p.cwd, argv: p.argv, title: p.title, returnFile: true, sessionId: p.run.sessionId, agent: 'claude', run: p.run, helper: p.helper };
  }
  throw new Error(`unknown session kind "${kind}"`);
}

/**
 * "New automation → With Claude" (add) and "Improve with Claude" (improve) as OUR live session – a plan like
 * "New session" (customSessionPlan): a history entry (kind session, fixed name, run.helper), the shared PTY of the
 * terminal host (Messages and Terminal on the Mac and the phone), DOMEK_RETURN_FILE for the skill's hand-back.
 * Without the entry the session was listed as one "started outside domek.sh" – the phone could not write to it.
 * argv: <command> --disallowedTools=AskUserQuestion "<prompt>" --session-id <uuid> (the TUI's argv + the id).
 */
export function helperSessionPlan(hub, dir, kind, ref) {
  if (!isKnown(hub, dir)) throw new Error('unknown project – add the folder first');
  if (isPending(hub, dir)) throw new Error('this project waits for approval – approve it first');
  const e = engineOf(hub, dir);
  let prompt;
  let name;
  let task = null;
  if (kind === 'add') {
    prompt = addWithClaudePrompt(e.projectDir, typeof ref === 'string' ? ref : ''); // 217: ref – what the form had filled in
    name = 'New automation · with Claude';
  } else if (kind === 'improve') {
    // "<task id>\n<run id>" – Fix with Claude from one run: that run (its error / remark) goes first
    const [taskId, focusId] = String(ref ?? '').split('\n');
    const s = e.schedules.find((x) => x.id === ref) || e.schedules.find((x) => x.id === taskId);
    if (!s) throw new Error(`no task "${taskId}"`);
    const runs = listRuns(e.projectDir).filter((r) => r.scheduleId === s.id);
    const focus = focusId && validRunId(focusId) ? runs.find((r) => r.id === focusId) || null : null;
    if (focusId && !focus) throw new Error('this run is not a run of the automation');
    prompt = improveWithClaudePrompt(e.projectDir, s, runs, focus ? focusRunText(e.projectDir, focus) : null);
    name = `Improve “${oneLineTitle(s.name)}” · with Claude`;
    task = s.id;
  } else throw new Error(`unknown session kind "${kind}"`);
  installSkill();
  const sessionId = randomUUID(); // given up front (as for New session), so Messages can find the transcript
  const run = {
    id: newSessionId(),
    kind: 'session',
    trigger: 'custom',
    name,
    nameLocked: true, // the history title stays this – not the long /domek instruction it starts with
    helper: kind,
    ...(task ? { helperTask: task } : {}),
    prompt: '',
    cwd: e.projectDir,
    agent: 'claude',
    command: e.command,
    claudeCommand: e.command,
    sessionId,
    startedAt: null,
    finishedAt: null,
    status: 'running',
    pid: null,
    hostPid: process.pid,
  };
  return { agent: 'claude', argv: [...commandParts(e.command), ...ADD_WITH_CLAUDE_ARGS, prompt, '--session-id', sessionId], cwd: e.projectDir, run, title: name, returnFile: true, helper: { kind, task } };
}

/**
 * "New session" in the desktop app: an interactive Claude Code / Hermes Agent session in the project folder that
 * is kept in the history (session.js). Only the desktop window hosts these – it closes the entry when the PTY ends.
 * Also for a project without automations; not for one waiting for approval (its command is not trusted yet).
 */
export function customSessionPlan(hub, dir, agent, extraArgs = []) {
  if (!isKnown(hub, dir)) throw new Error('unknown project – add the folder first');
  if (isPending(hub, dir)) throw new Error('this project waits for approval – approve it first');
  return sessionPlan(dir, agent, extraArgs);
}

/**
 * "Continue" on a session started outside domek.sh in a terminal (an agent without a chat – Antigravity): a new
 * terminal session that resumes it (<bin> --resume <id>). ref = "ext-<agent>-<session id>" (the history row's id); the
 * id must be the agent's and listed for this folder – the argv comes from here, never from the page.
 */
export function externalSessionPlan(hub, dir, ref) {
  const m = /^ext-([a-z]+)-(.+)$/.exec(String(ref || ''));
  if (!m || !isAgentId(m[1])) throw new Error('no such session');
  const a = adapterOf(m[1]);
  const id = m[2];
  if (!a.external.idOk(id)) throw new Error('invalid session id');
  const v = a.external.view(dir, id, Date.now());
  if (!v || v.ok === false) throw new Error(v?.error || 'no such session in this folder');
  return customSessionPlan(hub, dir, a.id, ['--resume', id]);
}

/** Branch on a terminal session – a new live session that starts as a copy of its conversation (session.js branchPlan). */
export function branchSessionPlan(hub, dir, runId) {
  if (!isKnown(hub, dir)) throw new Error('unknown project – add the folder first');
  if (isPending(hub, dir)) throw new Error('this project waits for approval – approve it first');
  if (!validRunId(runId)) throw new Error('this session cannot be branched');
  return branchPlan(dir, runId);
}

/** "Continue" on a closed terminal session of the history (session.js continuePlan) – the same entry runs again. */
export function continueSessionPlan(hub, dir, runId) {
  if (!isKnown(hub, dir)) throw new Error('unknown project – add the folder first');
  if (isPending(hub, dir)) throw new Error('this project waits for approval – approve it first');
  if (!validRunId(runId)) throw new Error('this entry is not a terminal session');
  return continuePlan(dir, runId);
}

/** The agent picker of "New session": the project's default agent and which CLIs are installed. */
export function sessionAgentInfo(hub, dir) {
  const known = isKnown(hub, dir);
  return {
    agent: known ? defaultSessionAgent(dir) : 'claude',
    // state = ready | signed-out | missing (agents.js: cheap file checks; an agent only in ~/.local/bin joins PATH first)
    agents: AGENTS.map((id) => {
      const st = agentState(id);
      const found = commandExists(adapterOf(id).newSessionCommand(known ? hub.engines.get(dir)?.command : null)) || !!st?.installed;
      return { id, label: AGENT_LABELS[id], found, state: !found ? 'missing' : st?.state === 'signed-out' ? 'signed-out' : 'ready' };
    }),
  };
}

/** Messages view of a terminal session – info from the terminal registry (terminal.js info(id)), never the page. */
export const sessionMessages = (info, since) => chat.sessionMessages(info, since);

/** One sub-agent of a terminal session (read-only) – info from the terminal registry, never the page. */
export const sessionSubagent = (info, agentId) => chat.sessionSubagent(info, agentId);

/**
 * One sub-agent of a chat (kind 'chat', ref = chat id) or of an external Claude Code session (kind 'ext', ref =
 * session id) – read-only. The callers check that dir is a registered project; ids are validated in chat / external.
 */
export function subagentThreadFor(dir, kind, ref, agentId) {
  try {
    if (kind === 'chat') return chat.chatSubagent(dir, ref, agentId);
    if (kind === 'ext') return external.externalSubagent(dir, ref, agentId);
    return { ok: false, error: 'unknown kind' };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

/**
 * Chat sessions (chat.js) for the desktop IPC and the domek serve API – the callers check that dir is a registered
 * project (onProject); a project waiting for approval is refused (its command is not trusted yet).
 */
export function chatStartFor(hub, dir, opts) {
  if (isPending(hub, dir)) return { ok: false, error: 'this project waits for approval – approve it first' };
  try {
    // { branchOf: <chat id> } – a new chat that starts as a copy of that chat's conversation (its settings too)
    const o = opts && typeof opts === 'object' ? opts : {};
    const r = o.branchOf != null ? chat.chatBranch(dir, String(o.branchOf)) : chat.chatStart(dir, o);
    if (r.ok) hub.onChange?.();
    return r.ok ? { ok: true, chatId: r.chatId } : r;
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

/**
 * A message to a chat and what became of it → the message log. The chat writes it into its conversation before the answer
 * comes, so "ok" = arrived. Not logged: the page asking again (duplicate), a queue that waits for the turn to end (busy).
 */
function logChat(dir, chatId, msg, r, { agent = null, sessionId = null, via = 'chat' } = {}) {
  const o = msg && typeof msg === 'object' && !Array.isArray(msg) ? msg : { text: msg };
  if (r?.duplicate || (r?.busy && o.via === 'queue')) return r;
  const files = Array.isArray(o.attachments) ? o.attachments.map((p) => String(p).split(/[\\/]/).pop()) : [];
  const text = typeof o.text === 'string' && o.text.trim() ? o.text.trim() : files.length ? `[${files.join(', ')}]` : '';
  if (!text) return r;
  let run = null;
  try {
    run = readRun(dir, r?.chatId || chatId);
  } catch {}
  const home = isAssistantDir(dir);
  beginMessage(
    { id: validMessageId(o.mid) ? o.mid : newMessageId(), text, kind: home ? 'assistant' : 'chat', via: o.via || (home ? 'assistant' : via), dir, runId: r?.chatId || chatId, sessionId: run?.sessionId || sessionId, agent: run?.agent || agent, title: run?.name || null, files },
    [r?.ok ? { e: 'arrived' } : { e: 'failed', reason: r?.error || 'not sent' }],
  );
  return r;
}

export function chatSendFor(hub, dir, chatId, text) {
  return logChat(dir, chatId, text, chatSendNow(hub, dir, chatId, text));
}
function chatSendNow(hub, dir, chatId, text) {
  if (isPending(hub, dir)) return { ok: false, error: 'this project waits for approval – approve it first' };
  try {
    const r = chat.chatSend(dir, chatId, text, { onChange: () => hub.onChange?.() });
    if (!r?.busy && !r?.duplicate) hub.onChange?.(); // a queue asking "still working?" changes nothing
    return r;
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

export function chatEventsFor(dir, chatId, since) {
  try {
    return chat.chatEvents(dir, chatId, since);
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

/**
 * Approve / Deny of a deferred call of an automation run (Inbox card: runId + the call's hash as requestId) –
 * the decision is written for the run's hook and the run is resumed by its engine (here at once, else its tick).
 */
export function runDecideFor(hub, dir, runId, requestId, decision) {
  try {
    // a run of the Inbox's automations (the Assistant's folder) – its own engine, its approval as "pending"
    const home = isAssistantDir(dir) ? homeEngine(hub) : null;
    if (home) dir = home.projectDir;
    else if (!isKnown(hub, dir) || isPending(hub, dir)) return { ok: false, error: 'unknown project' };
    const r = decideDeferred(dir, runId, typeof requestId === 'string' ? requestId : null, decision);
    if (!r.ok) return r;
    let c = { ok: false };
    try {
      const engine = home || hub.engines?.get(dir);
      c = engine ? engine.continueDeferred(runId) : { ok: false, error: 'project not loaded' };
    } catch (e) {
      c = { ok: false, error: e.message };
    }
    hub.onChange?.();
    return { ok: true, continued: !!c.ok, ...(c.ok ? {} : { note: c.error }) };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

export function chatDecideFor(hub, dir, chatId, requestId, decision) {
  // the page's Inbox sends a deferred run's Approve / Deny through chatDecide too (no new channel needed)
  if (typeof requestId === 'string' && requestId.startsWith('defer:')) return runDecideFor(hub, dir, chatId, requestId.slice(6), decision);
  try {
    return chat.chatDecide(dir, chatId, requestId, decision);
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

/**
 * The answer to a permission question of a live terminal's claude (its hook waits in another process: the
 * decision is a file, so any process – the app, serve, the phone through serve – may answer). Only a terminal of a
 * registered project that is not waiting for approval.
 */
export function termDecideFor(hub, key, requestId, decision) {
  try {
    const meta = readTerminalMeta(key);
    if (!meta || !(isKnown(hub, meta.dir) || isAssistantDir(meta.dir)) || isPending(hub, meta.dir)) return { ok: false, error: 'no such question – it was answered or the terminal has ended' };
    return decide(key, requestId, decision);
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

export function chatStopFor(hub, dir, chatId) {
  try {
    return chat.chatStop(dir, chatId);
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

export async function chatEndFor(hub, dir, chatId) {
  try {
    const r = await chat.chatEnd(dir, chatId);
    hub.onChange?.();
    return r;
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

/**
 * External sessions (external.js): the transcript in the chat view, and "continue" = a domek chat with --resume.
 * The callers check that dir is a registered project; the id is validated (and its cwd checked) in external.js.
 */
export function externalSessionFor(dir, agent, id, since) {
  try {
    return external.externalSession(dir, agent, id, since);
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

export function externalContinueFor(hub, dir, agent, id, text, opts) {
  const r = externalContinueNow(hub, dir, agent, id, text, opts);
  return logChat(dir, r?.chatId || null, { text, mid: opts?.mid }, r, { agent: isAgentId(agent) ? agent : null, sessionId: String(id || '') || null, via: 'external' });
}
function externalContinueNow(hub, dir, agent, id, text, opts) {
  if (isPending(hub, dir)) return { ok: false, error: 'this project waits for approval – approve it first' };
  try {
    const o = opts && typeof opts === 'object' ? opts : {};
    const r = external.externalContinue(dir, agent, id, text, { permissionMode: o.permissionMode || null, onChange: () => hub.onChange?.() });
    hub.onChange?.();
    return r;
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

export const CHAT_OPTIONS = {
  permissionModes: chat.CHAT_PERMISSION_MODES,
  defaultMode: chat.CHAT_DEFAULT_MODE,
  models: MODEL_ALIASES,
  allowedToolsExample: 'Read, Grep, Bash(git status), Bash(npm test *)',
  // Hermes Agent chat: its own approval rules or --yolo; the model is a provider name (free text)
  hermesModes: chat.HERMES_CHAT_MODES,
  hermesDefaultMode: chat.HERMES_DEFAULT_MODE,
};

/** The sleeping terminal sessions of every approved project and of the Assistant (223) – [{ dir, run }] (a host adopts them after a restart). */
export function sleepingEntries(hub) {
  const out = [];
  const take = (dir, _p, runs) => {
    for (const r of runs) if (r.kind === 'session' && r.mode !== 'chat' && r.status === 'running' && r.asleep) out.push({ dir, run: r });
  };
  eachProjectRuns(hub, take);
  if (fs.existsSync(assistantRaw())) take(assistantRaw(), null, listRuns(assistantRaw()));
  return out;
}
