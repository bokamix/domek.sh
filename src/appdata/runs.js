// Run summaries, run detail views, history actions, and run lifecycle helpers.
import path from 'node:path';
import { outcome } from '../core/hub.js';
import { listRuns, readStream, deleteRun, markStopRequested, takeStopMark, saveRun, loadAcceptedNotes, saveAcceptedNotes, isAcceptedNote } from '../core/store.js';
import { adapterOf, isAgentId } from '../agents/index.js';
import { missingAgentMessage, findBin, AGENT_SETUP } from '../agents/agents.js';
import { transcriptLines } from '../sessions/transcript.js';
import { resumeCommand, noSessionReason, stopRun as stopProcess } from '../sessions/runner.js';
import { sessionTitleOf, finishSession as finishSessionEntry, hostState } from '../sessions/session.js';
import * as chat from '../sessions/chat.js';
import * as external from '../sessions/external.js';
import { externalNames } from '../core/names.js';
import { renameSession } from '../files/rename.js';
import { runIOInfo } from '../mcp/io.js';
import { runFacts, similarNotes, runVerdict } from '../core/autostate.js';
import { isKnown, isAssistantDir, isPending, findRun, pidBelongsToRun, when, oneLineTitle, liveSessionPrompt } from './guards.js';

/**
 * Where a history entry comes from (the marker in the list): a run of a task – "schedule" (also catch-up), "manual",
 * "webhook" – or a session – "chat", "terminal" (built-in terminal), "external" (started outside domek).
 */
export function runSource(r) {
  if (r.kind === 'session') return r.mode === 'chat' ? (r.external ? 'chat-external' : 'chat') : r.agent === 'shell' ? 'shell' : 'terminal';
  if (r.trigger === 'manual') return 'manual';
  if (r.trigger === 'webhook') return 'webhook';
  return 'schedule';
}

/** An external session (external.js) as a history row – same fields as runSummary, kind "external". */
function externalSummary(x, now, names = null, schedules = null) {
  const named = names && Object.prototype.hasOwnProperty.call(names, x.sessionId) ? names[x.sessionId] : null;
  return {
    id: `ext-${x.agent}-${x.sessionId}`,
    kind: 'external',
    mode: null,
    chatOpen: null,
    source: 'external',
    scheduleId: null,
    // a name the user gave it (names.js, .domek/names.json) wins over the first prompt
    name: named || x.title,
    nameLocked: !!named,
    // open in a terminal but idle (219): live, not running
    outcome: x.active && x.working !== false ? 'running' : 'done',
    status: x.active && x.working !== false ? 'running' : 'success',
    trigger: 'external',
    startedAt: x.startedAt,
    finishedAt: x.lastAt,
    lastAt: x.lastAt,
    when: when(x.lastAt, now),
    agent: x.agent,
    costUsd: null,
    summary: x.summary || '',
    sessionId: x.sessionId,
    active: !!x.active,
    ...(x.open ? { open: true, working: !!x.working } : {}),
    messages: x.messages ?? null,
    hermesSource: x.hermesSource || null,
    // Started by a script / cron / another scheduler (claude -p): "Run from elsewhere", grouped by job; dupOf =
    // the automation of this project with the same prompt. helper: domek.sh's own "With Claude" session (add / improve).
    headless: !!x.headless,
    group: x.group || null,
    dupOf: x.headless && schedules ? external.sameJobAs(x.prompt, schedules) : null,
    helper: x.helper || null,
  };
}

/** Runs (newest start first) + external sessions placed by their last activity. */
export function withExternal(dir, runs, now, fold = null, schedules = null) {
  let ext = [];
  try {
    ext = external.listExternal(dir, { known: external.knownSessionIds(runs), now: now.getTime() });
  } catch {}
  // A missed record caught up by a catch-up run is that run's part, not a row of its own
  const rows = runs.filter((r) => !fold?.hidden.has(r.id)).map((r) => runSummary(r, now, fold));
  if (!ext.length) return rows;
  const names = externalNames(dir);
  const out = [];
  let i = 0;
  for (const x of ext) {
    while (i < rows.length && (rows[i].startedAt || '') >= (x.lastAt || '')) out.push(rows[i++]);
    out.push(externalSummary(x, now, names, schedules));
  }
  return out.concat(rows.slice(i));
}

/**
 * One history row. Automation run facts (null on sessions): state, delivered, note, reason, error,
 * resultLine, catchUp, missedCount, sleptMin, durationMs – see autostate.runFacts. fold: foldMissed(runs) (missedCount of
 * a catch-up that absorbed its missed record).
 */
export function runSummary(r, now, fold = null) {
  const v = r.verify?.state === 'done' ? r.verify : null;
  const recap = r.recap?.state === 'done' ? r.recap.summary : null;
  const facts = r.kind === 'session' ? null : runFacts(r, fold);
  return {
    ...(facts ? { facts } : {}),
    id: r.id,
    kind: r.kind === 'session' ? 'session' : 'run',
    mode: r.mode === 'chat' ? 'chat' : null,
    chatOpen: r.mode === 'chat' ? !!r.chat?.open : null,
    source: runSource(r),
    scheduleId: r.scheduleId,
    name: r.name,
    nameLocked: !!r.nameLocked,
    outcome: outcome(r),
    status: r.status,
    trigger: r.trigger || null,
    // who started it – an agent over MCP ({ by: "mcp", client, run, task }); null = the user / schedule / webhook
    origin: r.origin?.by === 'mcp' ? r.origin : r.via === 'mcp' ? { by: 'mcp' } : null,
    startedAt: r.startedAt || null,
    finishedAt: r.finishedAt || null,
    when: when(r.startedAt, now),
    agent: r.agent || 'claude',
    costUsd: r.costUsd ?? null,
    // who paid for the run – subscription / API key (…) / extra usage (src/billing.js)
    ...(r.billing?.label ? { billing: { label: r.billing.label, kind: r.billing.kind || null, overage: !!r.billing.overage, blocked: !!r.billing.blocked } } : {}),
    summary: recap ?? (v && v.status !== 'done' && v.summary ? v.summary : r.status === 'success' ? r.result || '' : r.error || r.result || ''),
    // a session's title for the page's last fallback – a live terminal's first prompt, else "Claude · 14:32"
    ...(r.kind === 'session' ? { title: r.status === 'running' && !r.nameLocked && !r.prompt && r.sessionId ? oneLineTitle(liveSessionPrompt(r.sessionId, r.agent)) || sessionTitleOf(r) : sessionTitleOf(r) } : {}),
  };
}

/** A run that could not start its agent ("failed to start \"claude\": spawn claude ENOENT") → { agent, text }. */
export function missingRunHint(r) {
  const m = /^failed to start "([^"]+)": .*ENOENT/.exec(String(r?.error || ''));
  if (!m) return null;
  // An agent of the registry without a setup entry yet (Codex) – never Claude's install hint
  if (isAgentId(r.agent) && !AGENT_SETUP[r.agent]) return { agent: null, text: `${adapterOf(r.agent).label} ("${m[1]}") was not found on PATH – install it${r.agent === 'codex' ? ' (npm i -g @openai/codex), sign in once with `codex login`,' : ''} and restart domek.sh (the daemon / domek serve) if it was installed meanwhile.` };
  const agent = AGENT_SETUP[r.agent] ? r.agent : 'claude';
  // installed by now (or only off the PATH of the process that ran it): say so instead of "install it"
  const found = findBin(m[1], AGENT_SETUP[agent].bins());
  if (found) return { agent: null, text: `${AGENT_SETUP[agent].label} is installed at ${found.path}, but the process that started this run did not find "${m[1]}" on its PATH – restart domek.sh (the daemon / domek serve), or add ${path.dirname(found.path)} to PATH.` };
  return { agent, text: missingAgentMessage(agent, m[1]) };
}

/** The background tasks of a history entry that has ended ([] while it runs, for a shell, on an error). */
function historyBg(r, events) {
  if (!r || r.status === 'running' || r.agent === 'shell') return [];
  try {
    const out = adapterOf(r).bg?.history?.(r, events);
    return Array.isArray(out) ? out : [];
  } catch {
    return [];
  }
}

/** Right panel: one run with its verification and the readable transcript. */
export function runView(dir, runId, now = new Date()) {
  const r = findRun(dir, runId);
  if (!r) return null;
  const { events } = readStream(dir, r.id);
  return {
    ...runSummary(r, now),
    prompt: r.prompt || '',
    result: r.result || null,
    error: r.error || null,
    // a readable hint next to the result (e.g. Hermes' subagent budget ran out – src/hermes-config.js)
    // the agent was not installed when the run started (spawn ENOENT) – how to install it, and Install… on the page
    hint: r.hint || missingRunHint(r)?.text || null,
    missingAgent: missingRunHint(r)?.agent || null,
    sessionId: r.sessionId || null,
    noSession: noSessionReason(r),
    tokens: r.tokens || null,
    cwd: r.cwd || null,
    // Antigravity's model id as a name ("Gemini 4 Neon (High)"); the entry keeps the id (it goes to --model)
    model: adapterOf(r).modelLabel(r.model) || null,
    permissionMode: r.permissionMode || null,
    numTurns: r.numTurns ?? null,
    durationMs: r.durationMs ?? (r.startedAt && r.finishedAt ? new Date(r.finishedAt) - new Date(r.startedAt) : null),
    permissionDenials: r.permissionDenials || [],
    guardWarnings: Array.isArray(r.guardWarnings) ? r.guardWarnings.map(String) : [], // night guard
    missedCount: r.missedCount || null,
    // Older automatic verdicts copied the run's error – shown once (the error), not twice
    verify: r.verify ? { ...r.verify, ...(r.verify.auto && r.verify.summary && r.verify.summary === r.error ? { summary: '' } : {}) } : null,
    facts: r.kind === 'session' ? null : runFacts(r), // delivered / note / reason / resultLine … (autostate.runFacts)
    recap: r.recap ? { ...r.recap } : null,
    endedBy: r.endedBy || null,
    resumes: r.resumes || 0,
    firstStartedAt: r.firstStartedAt || null,
    // a closed terminal session (claude / hermes with a session id, or a shell) can be continued in place
    canContinue: r.kind === 'session' && r.mode !== 'chat' && r.status !== 'running' && (r.agent === 'shell' || !!r.sessionId),
    // running, but nobody holds its terminal (its host was killed) – 'process' (the agent still runs) | 'asleep'
    detached: r.kind === 'session' && r.status === 'running' ? r.detached || null : null,
    pid: r.kind === 'session' && r.detached === 'process' ? r.pid || null : null,
    canTakeOver: !!(r.kind === 'session' && r.status === 'running' && r.detached && (r.agent === 'shell' || r.sessionId)),
    transcript: r.hint ? [...transcriptLines(events), { kind: 'error', text: r.hint }] : transcriptLines(events),
    // Background work of an entry that has ended (sub-agents, commands, Monitor, cron…) – the harness's
    // adapter reads it (never live: a running one has its own terminal / chat)
    bg: historyBg(r, events),
    // declared outputs / inputs: delivered ✓ / missing ✗, requests with answers – null for sessions / old runs
    io: r.kind === 'session' ? null : runIOInfo(r.id),
    missingOutputs: r.missingOutputs || null,
    // files of the run: pinned to the task (project-relative), attached to the webhook call, warnings about both
    taskFiles: Array.isArray(r.taskFiles) ? r.taskFiles : [],
    webhookFiles: Array.isArray(r.webhookFiles) ? r.webhookFiles : [],
    fileWarnings: Array.isArray(r.fileWarnings) ? r.fileWarnings : [],
  };
}

// ---------- history ----------

/** x in the TUI history: removes one entry (not while it is running). */
export function deleteHistoryEntry(dir, runId) {
  const r = findRun(dir, runId);
  if (!r) return { ok: false, error: 'entry not found' };
  if (r.status === 'running') return { ok: false, error: 'the run is still going – stop it first' };
  deleteRun(dir, runId);
  return { ok: true };
}

/**
 * "Not a problem" on a run's verifier remark (⚠). The remark is kept for its automation
 * (.domek/accepted-notes.json): this run and the task's other runs with the same remark become plain ✓, a later run
 * with the same remark too (store.finalizeVerify), and the verifier is told it is accepted. undo: takes it back.
 * → { ok, runIds } | { ok: false, error }
 */
export function acceptNote(hub, dir, runId, undo = false) {
  if (!isKnown(hub, dir) && !isAssistantDir(dir)) return { ok: false, error: 'unknown project' };
  const r = findRun(dir, runId);
  if (!r) return { ok: false, error: 'entry not found' };
  if (!r.scheduleId) return { ok: false, error: 'not a run of an automation' };
  const v = r.verify?.state === 'done' ? r.verify : null;
  if (v?.status !== 'warning' || !v.summary) return { ok: false, error: 'this run has no remark of the verifier' };
  const notes = loadAcceptedNotes(dir);
  const list = Array.isArray(notes[r.scheduleId]) ? notes[r.scheduleId] : [];
  const runs = listRuns(dir).filter((x) => x.scheduleId === r.scheduleId && x.verify?.state === 'done' && x.verify.status === 'warning');
  if (undo) {
    const entry = list.find((x) => x.runId === runId) || list.find((x) => similarNotes(x.note, v.summary));
    if (!entry) return { ok: true, runIds: [] };
    notes[r.scheduleId] = list.filter((x) => x !== entry);
    if (!notes[r.scheduleId].length) delete notes[r.scheduleId];
    saveAcceptedNotes(dir, notes);
    const back = new Set(entry.runIds || [entry.runId]);
    const changed = [];
    for (const x of runs) {
      if (!back.has(x.id) || !x.verify.accepted || isAcceptedNote(dir, x.scheduleId, x.verify.summary, notes)) continue;
      delete x.verify.accepted;
      saveRun(dir, x);
      changed.push(x.id);
    }
    hub.onChange?.();
    return { ok: true, runIds: changed };
  }
  const changed = [];
  for (const x of runs) {
    if (x.verify.accepted || !(x.id === runId || similarNotes(x.verify.summary, v.summary))) continue;
    x.verify.accepted = true;
    saveRun(dir, x);
    changed.push(x.id);
  }
  list.push({ note: String(v.summary).slice(0, 1000), runId, at: new Date().toISOString(), runIds: changed });
  notes[r.scheduleId] = list.slice(-20);
  saveAcceptedNotes(dir, notes);
  hub.onChange?.();
  return { ok: true, runIds: changed };
}

/** Double click / pencil on a tab: a name that stays (rename.js); '' = back to the automatic name. */
export function renameSessionFor(hub, dir, ref, name) {
  if (!isKnown(hub, dir)) return { ok: false, error: 'unknown project' };
  if (isPending(hub, dir)) return { ok: false, error: 'this project waits for approval – approve it first' };
  try {
    const r = renameSession(dir, ref, name);
    if (r.ok) hub.onChange?.();
    return r;
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

/** "copy command" in the TUI open-session menu: cd <folder> && <command> --resume <session>. */
export function resumeCommandFor(dir, runId) {
  const r = findRun(dir, runId);
  if (!r) return { ok: false, error: 'this run has no session' };
  if (noSessionReason(r)) return { ok: false, error: noSessionReason(r) };
  return { ok: true, command: resumeCommand({ ...r, cwd: r.cwd || dir }) };
}

/** s in the TUI run detail. */
export function stopRunning(dir, runId) {
  const r = findRun(dir, runId);
  if (!r || r.status !== 'running') return { ok: false, error: 'this run is not running' };
  if (r.mode === 'chat') return chat.chatStop(dir, r.id); // its process is the message in flight (run.turn)
  // a terminal session with no process of its own to stop (asleep, never got a pid, its pid gone or reused – a
  // host killed meanwhile): Stop ends the entry (interrupted, summary, Continue) instead of an error; nothing is signalled
  if (r.kind === 'session' && (!r.pid || r.asleep || !pidBelongsToRun(r))) {
    // a sleeping session a live host keeps is ended there (End session), never closed behind its back
    if (r.asleep && hostState(dir, r, r.asleep.host?.pid) === 'hosted') return { ok: false, error: 'this session is asleep in another domek.sh – open it and use End session there' };
    finishSessionEntry(dir, r.id, { interrupted: true }).catch(() => {});
    return { ok: true, ended: true };
  }
  if (!pidBelongsToRun(r)) return { ok: false, error: `process ${r.pid} does not belong to this run any more – not stopping it` };
  markStopRequested(dir, r.id); // the run ends as "stopped" (grey), not as an error
  if (stopProcess(r)) return { ok: true };
  takeStopMark(dir, r.id);
  return { ok: false, error: 'could not stop the process' };
}

/**
 * The run "Fix with Claude" was opened from, as text for the improve prompt – what went wrong (the
 * error or the verifier's remark, once), the end of the agent's answer and the last steps of its transcript.
 */
export function focusRunText(dir, r) {
  const v = runVerdict(r);
  const tail = (s, n) => (s.length > n ? `…${s.slice(-n)}` : s);
  const lines = [`Run ${r.id} (${r.trigger || 'schedule'}, started ${r.startedAt || '?'}${r.finishedAt ? `, finished ${r.finishedAt}` : ''}), process status: ${r.status}`];
  if (v.state === 'failed') lines.push(`What went wrong: ${String(r.error || v.error || '').slice(0, 1500) || v.reason}`);
  if (r.verify?.state === 'done' && r.verify.summary && r.verify.summary !== r.error) lines.push(`The verifier (${r.verify.status}): ${String(r.verify.summary).slice(0, 1000)}`);
  if (r.verify?.suggestions?.length) lines.push(`The verifier's suggestions: ${r.verify.suggestions.join(' | ')}`);
  if (r.missingOutputs?.length) lines.push(`Missing required outputs: ${r.missingOutputs.join(', ')}`);
  if (r.result) lines.push(`The agent's final answer (end):\n${tail(String(r.result), 1500)}`);
  try {
    const steps = transcriptLines(readStream(dir, r.id).events)
      .filter((t) => t.kind !== 'info')
      .slice(-15)
      .map((t) => `${t.kind === 'tool' ? '→' : t.kind === 'error' ? '✖' : ' '} ${String(t.text).slice(0, 300)}`);
    if (steps.length) lines.push(`Its last steps:\n${steps.join('\n')}`);
  } catch {}
  return lines.join('\n');
}
