// Run persistence (saveRun, readRun, deleteRun) and per-agent result finalization.
// Extracted from src/store.js so runner/session/chat/verify do not import store.js (which settles via session/chat).
import fs from 'node:fs';
import path from 'node:path';
import { homeDir, privateDir } from './registry.js';
import { projectOutboxPath } from './migrate.js';
import { dataPath, dataDir, validRunId, runFile, writeJsonAtomic, readJson } from './store-io.js';
import { recordLaunch, forgetLaunch, trustRun, trustContext } from './runmeta.js';
import { claudeTokens } from './usage.js';
import { budgetHint } from '../agents/hermes-config.js';
import { removeIO } from '../mcp/io.js';

/**
 * Writes an entry. launch:true – the code that CREATES the entry (chatStart, startSession, startRun, review, …) – also
 * writes the trusted copy of its launch fields to ~/.domek/runmeta (src/runmeta.js), from the values in memory.
 */
export function saveRun(projectDir, run, { launch = false } = {}) {
  if (!validRunId(run.id)) throw new Error(`invalid run id "${run.id}"`);
  dataDir(projectDir);
  const file = runFile(projectDir, run.id, 'json');
  if (launch) recordLaunch(projectDir, run);
  // a name given by hand (names.js: nameRev grows with every rename) is never undone by an older writer
  const disk = readJson(file);
  if (disk && (disk.nameRev || 0) > (run.nameRev || 0)) {
    for (const k of ['name', 'nameLocked', 'autoName', 'nameRev']) {
      if (disk[k] === undefined) delete run[k];
      else run[k] = disk[k];
    }
  }
  writeJsonAtomic(runFile(projectDir, run.id, 'json'), run);
  // global copy of the metadata (~/.domek/history) – one place to read the history of all projects
  try {
    const dir = privateDir(path.join(homeDir(), 'history'));
    writeJsonAtomic(path.join(dir, `${run.id}.json`), { ...run, project: projectDir });
  } catch {}
}

/**
 * One entry as domek.sh may use it: launch fields from ~/.domek/runmeta, never from the file (src/runmeta.js).
 * Every read of an entry that may start something goes through here or listRuns. → run | null
 */
export function readRun(projectDir, runId, ctx = null) {
  if (!validRunId(runId)) return null;
  const run = readJson(runFile(projectDir, runId, 'json'));
  if (!run || typeof run !== 'object' || Array.isArray(run)) return null;
  run.id = runId;
  return trustRun(projectDir, run, ctx || trustContext(projectDir));
}

/** Fills run metadata from the "result" event. */
export function applyResult(run, result, exitCode) {
  run.finishedAt = run.finishedAt || new Date().toISOString();
  if (exitCode !== undefined) run.exitCode = exitCode;
  if (result) {
    run.result = typeof result.result === 'string' ? result.result : null;
    run.costUsd = result.total_cost_usd ?? null;
    run.numTurns = result.num_turns ?? null;
    run.durationMs = result.duration_ms ?? null;
    run.permissionDenials = (result.permission_denials || []).map((d) => d.tool_name || JSON.stringify(d));
    run.status = result.is_error || result.subtype !== 'success' ? 'error' : 'success';
    const other = !!result.agent && result.agent !== 'claude';
    if (run.status === 'error' && !run.error) run.error = (other && result.error) || result.subtype || result.api_error_status || 'error';
    if (result.stopped && run.status === 'error') run.status = 'interrupted';
    if (!run.sessionId && result.session_id) run.sessionId = result.session_id;
    if (other && result.usage) run.tokens = result.usage;
    else if (!other && result.usage) {
      const tk = claudeTokens(result.usage);
      if (tk) run.tokens = tk;
    }
    delete run.deferred;
    if (result.stop_reason === 'tool_deferred' && result.deferred_tool_use && typeof result.deferred_tool_use === 'object') {
      const d = result.deferred_tool_use;
      run.status = 'waiting_approval';
      delete run.error;
      run.deferred = { id: typeof d.id === 'string' ? d.id.slice(0, 120) : null, name: String(d.name || 'tool').slice(0, 200), input: String(JSON.stringify(d.input ?? {})).slice(0, 2000), at: run.finishedAt };
    } else if (result.stop_reason === 'tool_deferred_unavailable') {
      run.status = 'error';
      run.error = `the approved action could not run: ${String(result.deferred_tool_use?.name || 'its tool')} is not available any more`;
    }
  } else {
    run.status = 'error';
    if (!run.error) {
      let err = '';
      try {
        err = fs.readFileSync(run._errPath, 'utf8').trim();
      } catch {}
      run.error = err.split('\n').slice(-3).join(' ') || `process exited without a result (code ${run.exitCode ?? '?'})`;
    }
  }
  delete run._errPath;
  return run;
}

/**
 * Hermes extras after a run: cost from its usage report and the session id from the leg when the run stopped early.
 */
export function finishHermes(projectDir, run, events) {
  if (run.agent !== 'hermes') return run;
  let errBuf = Buffer.alloc(0);
  try {
    errBuf = fs.readFileSync(runFile(projectDir, run.id, 'err'));
  } catch {}
  const errText = errBuf.toString('utf8');
  const legStart = events.findLastIndex((e) => e.type === 'user' && e.zenobotContinue);
  const leg = events.slice(legStart + 1);
  const legErr = errBuf.subarray(run.errAt || 0).toString('utf8');
  const errIds = [...legErr.matchAll(/^session_id:\s*([\w.:-]+)\s*$/gm)].map((m) => m[1]);
  const legId =
    leg.findLast((e) => e.type === 'result' && e.session_id)?.session_id ||
    errIds.at(-1) ||
    leg.find((e) => e.type === 'system' && e.subtype === 'init' && e.session_id)?.session_id ||
    null;
  if (legId) run.sessionId = legId;
  else if (!run.sessionId) run.sessionId = null;
  const usage = readJson(runFile(projectDir, run.id, 'usage'));
  if (usage && typeof usage.estimated_cost_usd === 'number') run.costUsd = usage.estimated_cost_usd;
  const hint = budgetHint(events, errText);
  if (hint) {
    run.hint = hint;
    if (run.status === 'error' && !String(run.error || '').includes(hint)) run.error = run.error ? `${run.error} · ${hint}` : hint;
  }
  return run;
}

/** Hint for a run that failed because Antigravity is not signed in (headless uses cached credentials only). */
export const AGY_LOGIN_HINT = 'Antigravity is not signed in – run `agy` once in a terminal and sign in with Google, then run the task again';

/** Antigravity extras after a run. */
export function finishAntigravity(projectDir, run, events) {
  if (run.agent !== 'antigravity') return run;
  const legStart = events.findLastIndex((e) => e.type === 'user' && e.zenobotContinue);
  const leg = events.slice(legStart + 1);
  const legId = leg.findLast((e) => e.type === 'result' && e.session_id)?.session_id || leg.find((e) => e.type === 'system' && e.subtype === 'init' && e.session_id)?.session_id || null;
  if (legId) run.sessionId = legId;
  else if (!run.sessionId) run.sessionId = null;
  let legErr = '';
  try {
    legErr = fs.readFileSync(runFile(projectDir, run.id, 'err')).subarray(run.errAt || 0).toString('utf8').trim();
  } catch {}
  const res = leg.findLast((e) => e.type === 'result');
  if (run.status !== 'success' && /auth(entication|orization)? required|not (signed|logged) in|please (sign|log) in|\blogin required/i.test(`${res?.error || ''}\n${legErr}`)) {
    run.hint = AGY_LOGIN_HINT;
    if (run.status === 'error' && !String(run.error || '').includes(AGY_LOGIN_HINT)) run.error = run.error ? `${run.error} · ${AGY_LOGIN_HINT}` : AGY_LOGIN_HINT;
  } else if (legErr && run.status === 'success') {
    const tail = legErr.split('\n').filter((l) => l.trim()).slice(-3).join(' · ');
    run.hint = `Antigravity notes (stderr): ${tail.length > 400 ? `${tail.slice(0, 400)}…` : tail} – headless runs skip actions that need approval; see the Permissions field`;
  }
  return run;
}

/** Hint for a run that failed because Codex is not signed in. */
export const CODEX_LOGIN_HINT = 'Codex is not signed in – run `codex login` once in a terminal (ChatGPT account or an API key), then run the task again';

/** Codex extras after a run. */
export function finishCodex(projectDir, run, events) {
  if (run.agent !== 'codex') return run;
  const legStart = events.findLastIndex((e) => e.type === 'user' && e.zenobotContinue);
  const leg = events.slice(legStart + 1);
  const legId = leg.findLast((e) => e.type === 'result' && e.session_id)?.session_id || leg.find((e) => e.type === 'system' && e.subtype === 'init' && e.session_id)?.session_id || null;
  if (legId) run.sessionId = legId;
  else if (!run.sessionId) run.sessionId = null;
  let legErr = '';
  try {
    legErr = fs.readFileSync(runFile(projectDir, run.id, 'err')).subarray(run.errAt || 0).toString('utf8').trim();
  } catch {}
  const res = leg.findLast((e) => e.type === 'result');
  const lastErr = res ? null : leg.findLast((e) => e.type === 'system' && e.subtype === 'agent_error')?.message;
  if (lastErr && run.status === 'error' && !run.timedOut && !String(run.error || '').startsWith('failed to start')) run.error = String(lastErr).slice(0, 1000);
  if (run.status !== 'success' && /not (signed|logged) in|please (sign|log) ?in|\bcodex login\b|401 Unauthorized|missing (bearer|api key)|no (api key|credentials)/i.test(`${res?.error || lastErr || ''}\n${legErr.slice(-4000)}`)) {
    run.hint = CODEX_LOGIN_HINT;
    if (run.status === 'error' && !String(run.error || '').includes(CODEX_LOGIN_HINT)) run.error = run.error ? `${run.error} · ${CODEX_LOGIN_HINT}` : CODEX_LOGIN_HINT;
  }
  return run;
}

/** Agent-specific extras after a run (Hermes, Antigravity, Codex); nothing for Claude Code. */
export function finishAgent(projectDir, run, events) {
  finishHermes(projectDir, run, events);
  finishCodex(projectDir, run, events);
  return finishAntigravity(projectDir, run, events);
}

export function deleteRun(projectDir, runId) {
  if (!validRunId(runId)) return;
  try {
    fs.unlinkSync(path.join(homeDir(), 'history', `${runId}.json`));
  } catch {}
  forgetLaunch(projectDir, runId);
  for (const ext of ['json', 'jsonl', 'err', 'verify.json', 'verify.err', 'usage', 'recap', 'recap.err', 'term', 'stop']) {
    try {
      fs.unlinkSync(runFile(projectDir, runId, ext));
    } catch {}
  }
  try {
    fs.unlinkSync(path.join(dataPath(projectDir), 'inputs', `${runId}.json`));
  } catch {}
  try {
    fs.rmSync(path.join(homeDir(), 'approvals', runId), { recursive: true, force: true });
  } catch {}
  removeIO(runId);
  for (const sub of ['outbox', 'inputs', 'uploads']) {
    try {
      fs.rmSync(path.join(sub === 'outbox' ? projectOutboxPath(projectDir) : path.join(dataPath(projectDir), sub), runId), { recursive: true, force: true });
    } catch {}
  }
}
