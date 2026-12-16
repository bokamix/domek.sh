// Run history and scheduler state: <project>/.domek/
//   runs/<runId>.json   – run metadata
//   runs/<runId>.jsonl  – raw stream-json stream
//   runs/<runId>.err    – stderr
//   state.json          – last fired times, heartbeat
//   lock                – which process runs the schedule
//
// Low-level I/O lives in src/store-io.js and single-run CRUD/finalization in src/store-runs.js;
// this module adds listRuns/finalizeVerify (which settle sessions, chats, IO, and verifications)
// and re-exports the full storage surface for backwards compatibility.
import fs from 'node:fs';
import path from 'node:path';
import { awaitingApproval } from './registry.js';
import { trustRun, trustContext } from './runmeta.js';
import {
  addEarlierCost,
  dataPath,
  dataDir,
  RUN_ID_RE,
  validRunId,
  runsDir,
  runFile,
  markStopRequested,
  takeStopMark,
  applyStopMark,
  readJson,
  readRunCached,
  listGlobalRuns,
  isAlive,
  processStart,
  processCommand,
  sameProcess,
  runProcessAlive,
  readStream,
  codexTokens,
  statePath,
  loadState,
  saveState,
  acceptedNotesPath,
  loadAcceptedNotes,
  saveAcceptedNotes,
  isAcceptedNote,
  LOCK_STALE_MS,
  lockPath,
  readLock,
  acquireLock,
  releaseLock,
} from './store-io.js';
import {
  saveRun,
  readRun,
  deleteRun,
  applyResult,
  finishHermes,
  AGY_LOGIN_HINT,
  finishAntigravity,
  CODEX_LOGIN_HINT,
  finishCodex,
  finishAgent,
} from './store-runs.js';
import { settleOrphanSession, finalizeRecap } from '../sessions/session.js';
import { settleChat } from '../sessions/chat.js';
import { settleIO, foldMissing } from '../mcp/io.js';
import { guardAfter } from '../guards/guard-files.js';

export {
  addEarlierCost,
  dataPath,
  dataDir,
  RUN_ID_RE,
  validRunId,
  runsDir,
  runFile,
  markStopRequested,
  takeStopMark,
  applyStopMark,
  readJson,
  saveRun,
  listGlobalRuns,
  isAlive,
  processStart,
  processCommand,
  sameProcess,
  runProcessAlive,
  readStream,
  codexTokens,
  applyResult,
  finishHermes,
  AGY_LOGIN_HINT,
  finishAntigravity,
  CODEX_LOGIN_HINT,
  finishCodex,
  finishAgent,
  readRun,
  deleteRun,
  statePath,
  loadState,
  saveState,
  acceptedNotesPath,
  loadAcceptedNotes,
  saveAcceptedNotes,
  isAcceptedNote,
  LOCK_STALE_MS,
  lockPath,
  readLock,
  acquireLock,
  releaseLock,
};

/**
 * List of runs, newest first. Closes "orphaned" runs (process dead, no finishedAt).
 * A project waiting for approval is only read: nothing is closed, summarized, verified or deleted.
 */
export function listRuns(projectDir) {
  const dir = runsDir(projectDir);
  let files = [];
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith('.json') && !f.endsWith('.verify.json'));
  } catch {
    return [];
  }
  const readOnly = awaitingApproval(projectDir);
  const ctx = trustContext(projectDir);
  const runs = [];
  for (const f of files) {
    // the id comes from the file name, never from the (editable) file content
    const id = path.basename(f, '.json');
    if (!validRunId(id)) continue;
    let run = readRunCached(path.join(dir, f));
    if (!run || typeof run !== 'object' || Array.isArray(run)) continue;
    run.id = id;
    trustRun(projectDir, run, ctx);
    if (readOnly) {
      if (run.kind === 'session' && run.mode === 'chat' && !run.prompt && !run.parentRunId && run.status !== 'running') continue;
      runs.push(run);
      continue;
    }
    if (run.kind === 'session') {
      if (run.mode === 'chat') {
        if (!run.prompt && !run.parentRunId && run.status !== 'running') {
          if (Date.now() - Date.parse(run.startedAt) > 24 * 3600e3) deleteRun(projectDir, run.id);
          continue;
        }
        run = settleChat(projectDir, run, runProcessAlive);
      } else settleOrphanSession(projectDir, run, runProcessAlive);
      if (run.recap?.state === 'checking' && finalizeRecap(projectDir, run, runProcessAlive)) {
        try {
          saveRun(projectDir, run);
        } catch {}
      }
      runs.push(run);
      continue;
    }
    if (run.status === 'running') {
      const { result, events } = readStream(projectDir, run.id);
      if (!result && runProcessAlive(run.pid, run.startedAt)) {
        runs.push(run);
        continue;
      }
      run._errPath = runFile(projectDir, run.id, 'err');
      applyResult(run, result);
      finishAgent(projectDir, run, events);
      if (!result) run.status = 'interrupted';
      try {
        guardAfter(projectDir, run);
      } catch {}
      applyStopMark(run, takeStopMark(projectDir, run.id));
      addEarlierCost(run);
      try {
        settleIO(projectDir, run);
      } catch {}
      try {
        saveRun(projectDir, run);
      } catch {}
    }
    if (run.verify?.state === 'checking' && finalizeVerify(projectDir, run)) {
      try {
        saveRun(projectDir, run);
      } catch {}
    }
    runs.push(run);
  }
  runs.sort((a, b) => (b.startedAt || '').localeCompare(a.startedAt || ''));
  return runs;
}

/** Finalizes verification from <runId>.verify.json. Returns true if run.verify was changed. */
export function finalizeVerify(projectDir, run) {
  let text = '';
  try {
    text = fs.readFileSync(runFile(projectDir, run.id, 'verify.json'), 'utf8').trim();
  } catch {}
  let res = null;
  try {
    res = text ? JSON.parse(text.split('\n').filter(Boolean).pop()) : null;
  } catch {}
  if (!res && runProcessAlive(run.verify.pid, run.verify.startedAt)) return false;
  const base = { model: run.verify.model, checkedAt: new Date().toISOString() };
  const so = res?.structured_output;
  if (so && ['done', 'warning', 'error'].includes(so.status)) {
    const strs = (a) => (Array.isArray(a) ? a.map(String).filter(Boolean) : []);
    run.verify = { ...base, state: 'done', status: so.status, summary: String(so.summary || ''), steps: strs(so.steps), suggestions: strs(so.suggestions), costUsd: res.total_cost_usd ?? null };
    if (so.status === 'warning' && isAcceptedNote(projectDir, run.scheduleId, run.verify.summary)) run.verify.accepted = true;
  } else {
    let err = '';
    try {
      err = fs.readFileSync(runFile(projectDir, run.id, 'verify.err'), 'utf8').trim().split('\n').slice(-2).join(' ');
    } catch {}
    run.verify = {
      ...base,
      state: 'done',
      status: 'warning',
      summary: `could not verify: ${res?.subtype || res?.result || err || 'verifier exited without a result'}`.slice(0, 300),
      costUsd: res?.total_cost_usd ?? null,
    };
  }
  foldMissing(run);
  return true;
}
