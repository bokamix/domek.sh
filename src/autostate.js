// 069 H: the state of an automation as the user should read it – no UI here, the app / TUI / API render it.
//
// The dots used to show the verifier's verdict only, so a run that did its job with a small remark looked like a
// problem, the user's own Stop looked like a failure, a missed run and its catch-up were two entries and two catch-ups
// that died while the Mac slept were two unrelated red dots. Here every run gets two separate answers – did it deliver
// (✓ / ✗) and does the verifier have a note (⚠ is a note, not a failure) – and an automation gets one status line,
// its last result in words and the trends worth a sentence ("3× in a row: …", "2 of 3 catch-ups failed …").
import { formatWhen } from './schedule.js';

export const BAR_LENGTH = 14; // entries of the history bar (paczka I)
export const NOTE_TREND = 3; // the same verifier note this many times in a row → a trend

const oneLine = (s, n = 200) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

/**
 * The first line of an agent's answer worth showing ("Reviewed 11 + 10 sessions. Suggestions: 6"): skips empty lines,
 * rules, code fences and table rules; drops markdown heading / quote / bold markers. null when there is nothing.
 */
export function firstLine(text, max = 200) {
  let fence = false;
  for (const raw of String(text ?? '').split('\n')) {
    const l = raw.trim();
    if (/^(```|~~~)/.test(l)) {
      fence = !fence;
      continue;
    }
    if (fence || !l) continue;
    if (/^([-*_=]\s*){3,}$/.test(l) || /^\|?[\s:|-]+\|?$/.test(l)) continue; // --- / === / | --- | --- |
    const t = l
      .replace(/^#{1,6}\s+/, '')
      .replace(/^>\s*/, '')
      .replace(/^\*\*(.+?)\*\*:?$/, '$1')
      .replace(/^__(.+?)__:?$/, '$1')
      .replace(/^(.{1,80}?):$/, '$1') // "Summary:" as a label
      .trim();
    if (!t || !/[\p{L}\p{N}]/u.test(t)) continue;
    return oneLine(t, max);
  }
  return null;
}

/** Why a run failed: timeout | interrupted | start | verify | error. */
function failReason(r) {
  if (r.timedOut || /^timed out after/.test(r.error || '')) return 'timeout';
  if (r.status === 'interrupted') return 'interrupted';
  if (/^failed to start/.test(r.error || '')) return 'start';
  if (r.status === 'success') return 'verify';
  return 'error';
}

// failures that say nothing about the task itself – the plan's limit, the API down, no network, the agent logged
// out, a run cut off by a restart / sleep, a start that failed for a system reason. Matched on the run's own error
// (and the start of an error result – Claude puts "API Error: 529 …" / "Not logged in" there, with subtype "success").
// Status codes only next to "API Error" / "status" – a task's own "expected 200, got 401" is a real failure.
// Real Claude Code texts: "You've hit your 5-hour limit · resets 2:20am (…)", "Not logged in · Please run /login",
// "API Error: Can't reach the API server — check your internet or DNS (ENOTFOUND)", "API Error: Your computer went to
// sleep mid-response.", older "Claude AI usage limit reached|<epoch>".
const TRANSIENT = [
  ['logged-out', /not logged in|please run \/login|invalid api key|authentication_error|oauth token (?:has )?expired|(?:api error|status)[:\s]*401\b/i],
  ['limit', /hit your [\w -]{0,20}limit|usage limit|limit (?:·|will) reset|rate_limit_error|rate limited|too many requests|(?:api error|status)[:\s]*429\b/i],
  ['api', /overloaded|(?:api error|status)[:\s]*5\d\d\b|internal server error|bad gateway|service unavailable|gateway time-?out/i],
  ['interrupted', /computer went to sleep/i],
  ['network', /\b(?:ENOTFOUND|EAI_AGAIN|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENETUNREACH|ENETDOWN|EHOSTUNREACH)\b|can't reach the api|api error:?\s*connection error|socket hang up|fetch failed/i],
];
// a start that failed for the system, not the setup (EAGAIN: too many processes, EMFILE: too many open files …);
// a missing or not runnable agent (ENOENT / EACCES) stays a real failure – it does not fix itself
const SYSTEM_START = /\b(?:EAGAIN|EMFILE|ENFILE|ENOMEM|EBUSY|ETXTBSY|EINTR)\b/;

/**
 * the transient class of a failed run – logged-out | limit | api | network | interrupted | start-system – or null
 * for a real failure (the task's own error, time limit, the verifier, a missing output).
 */
export function transientClass(r) {
  if (!r || r.status === 'success' || r.timedOut) return null;
  if (r.billing?.blocked) return 'paid-api'; // stopped – billed to an API key / extra usage without consent
  if (r.status === 'interrupted') return 'interrupted';
  const err = String(r.error || '');
  if (/^failed to start/.test(err)) return SYSTEM_START.test(err) ? 'start-system' : null;
  if (/^timed out after/.test(err)) return null;
  const text = `${err}\n${String(r.result || '').slice(0, 400)}`;
  for (const [cls, re] of TRANSIENT) if (re.test(text)) return cls;
  return null;
}

/**
 * THE place listing what neither counts toward the auto-pause streak nor breaks it – transient classes
 * (transientClass) and run states. Later: "waiting for approval" (089) and "waiting for the limit" (090) go here.
 */
// 'blocked' – the check before the run (src/preflight.js) did not let it start (status blocked_config)
// 'waiting-limit' – a background run held back by the plan's 5-hour window (src/limits.js), started after the reset
// 'paid-api' – a run stopped because it was billed to an API key / extra usage without the project's consent
// 'waiting-approval' – a run of Claude stopped at a deferred call, waits for Approve / Deny in the Inbox
export const NOT_COUNTED = new Set(['logged-out', 'limit', 'api', 'network', 'interrupted', 'start-system', 'blocked', 'waiting-limit', 'waiting-approval', 'paid-api']);
const notCounted = (v) => NOT_COUNTED.has(v.transient) || NOT_COUNTED.has(v.state);

/**
 * One run in two dimensions. → { state, delivered, note, reason, error }
 *  state: done | failed | stopped | missed | skipped | running | checking | waiting
 *  delivered: true (the job is done – a verifier note does not change that) | false | null (not finished / not a run)
 *  note: the verifier's remark on a delivered run (its ⚠) – null when none
 *  reason (failed only): timeout | interrupted | start | verify (the verifier found it not done) | missing-output | error
 *  error (failed only): one line, never the same text twice
 */
export function runVerdict(r) {
  const out = { state: null, delivered: null, note: null, accepted: null, reason: null, error: null };
  if (!r) return out;
  if (r.status === 'running') return { ...out, state: 'running' };
  if (r.status === 'waiting_input') return { ...out, state: 'waiting' };
  if (r.status === 'waiting_approval') return { ...out, state: 'waiting-approval', error: r.deferred?.name ? `waits for your approval: ${oneLine(r.deferred.name, 200)}` : null }; // 089
  if (r.status === 'missed' || r.status === 'skipped') return { ...out, state: r.status };
  if (r.status === 'waiting_limit') return { ...out, state: 'waiting-limit', error: oneLine(r.error, 300) || null }; // not a failure
  if (r.status === 'stopped') return { ...out, state: 'stopped' };
  // not started – the agent is signed out or an MCP server of the project is not connected (no model was called)
  if (r.status === 'blocked_config') return { ...out, state: 'blocked', reason: r.preflight === 'logged-out' ? 'logged-out' : 'config', error: oneLine(r.error || 'the check before the run failed', 300) };
  const v =r.verify?.state === 'done' ? r.verify : null;
  if (r.verify?.state === 'checking' || r.recap?.state === 'checking') return { ...out, state: 'checking' };
  if (r.status === 'success') {
    // a required output (028) is missing: the job is not delivered, whatever the verdict says
    if (r.missingOutputs?.length) return { ...out, state: 'failed', delivered: false, reason: 'missing-output', error: oneLine(`missing required output: ${r.missingOutputs.join(', ')}`, 300) };
    if (v?.status === 'error') return { ...out, state: 'failed', delivered: false, reason: 'verify', error: oneLine(v.summary || 'the verifier found the task not done', 300) };
    const note = v?.status === 'warning' ? oneLine(v.summary, 300) || 'the verifier has a remark' : null;
    // 069 J (P2-10): a remark the user marked as not a problem – no ⚠ any more (kept as accepted, shown in the details)
    return { ...out, state: 'done', delivered: true, note: v?.accepted ? null : note, accepted: v?.accepted ? note : null };
  }
  // error / interrupted: the run's own error – the verifier's automatic verdict used to copy it (shown 3×)
  const err = r.error || (v && v.summary) || 'the task did not produce a result';
  const transient = transientClass(r);
  // one readable reason instead of whatever the agent printed ("Not logged in · Please run /login", "success")
  const shown = transient === 'logged-out' ? 'the agent is logged out – log in to it again' : err;
  return { ...out, state: 'failed', delivered: false, reason: failReason(r), transient, error: oneLine(shown, 300) };
}

/**
 * 180: THE state of a run in one word, for every list (Recent activity, the phone, the timeline, the TUI, counts) –
 * built on runVerdict, so a row and an automation's status line never disagree about the same run:
 *  done | warning (done, the verifier has a remark – ⚠, never a green ✓) | error | missed | running | checking |
 *  waiting (for input / approval) | stopped.
 * The run's own failure always wins over the verifier: an error run stays an error whatever the verdict says (the
 * verdict is at most a note in the details); a remark the user accepted ("Not a problem") is plain done.
 */
const OUTCOME_OF = { running: 'running', checking: 'checking', waiting: 'waiting', 'waiting-approval': 'waiting', missed: 'missed', skipped: 'missed', 'waiting-limit': 'missed', blocked: 'missed', stopped: 'stopped', failed: 'error' };
export function runOutcome(r) {
  const v = runVerdict(r);
  if (v.state === 'done') return v.note ? 'warning' : 'done';
  return OUTCOME_OF[v.state] || 'error';
}

/**
 * Missed + catch-up = one entry (P1-5). A "missed" record whose last missed time is the time a catch-up run caught up
 * (same task, same scheduledFor) is folded into that run. In: runs (any order). → { hidden: Set(id of folded missed
 * records), folded: Map(catch-up run id → { missedCount, missedId }) }
 */
export function foldMissed(runs) {
  const hidden = new Set();
  const folded = new Map();
  const missed = new Map();
  for (const r of runs || []) if (r.status === 'missed' && r.scheduleId && r.scheduledFor) missed.set(`${r.scheduleId}\n${r.scheduledFor}`, r);
  if (!missed.size) return { hidden, folded };
  for (const r of runs || []) {
    if (r.trigger !== 'catch-up' || !r.scheduleId || !r.scheduledFor) continue;
    const m = missed.get(`${r.scheduleId}\n${r.scheduledFor}`);
    if (!m || hidden.has(m.id)) continue;
    hidden.add(m.id);
    folded.set(r.id, { missedCount: m.missedCount || r.missedCount || 1, missedId: m.id });
  }
  return { hidden, folded };
}

/** Run fields every client can show (the history row / the bar): the verdict plus catch-up and sleep facts. */
export function runFacts(r, fold = null) {
  const v = runVerdict(r);
  const f = fold?.folded?.get(r.id);
  const missedCount = f?.missedCount ?? (r.trigger === 'catch-up' ? r.missedCount ?? null : null);
  return {
    state: v.state,
    delivered: v.delivered,
    note: v.note,
    accepted: v.accepted,
    reason: v.reason,
    transient: v.transient ?? null,
    error: v.error,
    resultLine: v.delivered ? firstLine(r.result) : null,
    catchUp: r.trigger === 'catch-up',
    missedCount: missedCount ?? null,
    sleptMin: r.sleptMs >= 60_000 ? Math.round(r.sleptMs / 60_000) : null,
    durationMs: r.startedAt && r.finishedAt ? Math.max(0, Date.parse(r.finishedAt) - Date.parse(r.startedAt)) || null : null,
  };
}

// ---- "the same verifier note" ----
const STOP = new Set('that this with from have were they there their which when what into than then also only some more most other such about after before because while would could should agent task verifier warning run'.split(' '));
/** Words of a note for comparing (paths as one token by folder, numbers and short words dropped). */
export function noteTokens(text) {
  const out = new Set();
  let s = String(text || '').toLowerCase();
  s = s.replace(/[~.\w-]*\/[\w./~-]+/g, (p) => {
    const dir = p.replace(/\/[^/]*$/, '');
    out.add(`path:${dir || p}`);
    return ' ';
  });
  for (const w of s.split(/[^\p{L}]+/u)) if (w.length >= 4 && !STOP.has(w)) out.add(w.replace(/(ing|ed|es|s)$/, ''));
  return out;
}
/** Two notes say the same thing: a shared path folder, or most words of the shorter one in the other. */
export function similarNotes(a, b) {
  const A = noteTokens(a);
  const B = noteTokens(b);
  if (!A.size || !B.size) return false;
  let common = 0;
  for (const t of A) {
    if (!B.has(t)) continue;
    if (t.startsWith('path:')) return true;
    common++;
  }
  return common / Math.min(A.size, B.size) >= 0.5;
}

const reasonText = (reason, error) => (reason === 'timeout' ? oneLine(error, 120) || 'time limit' : oneLine(error, 120));

/**
 * Trends over a task's entries (newest first, each { id, at, facts }) – rules, not statistics:
 *  - error-streak: ≥ 2 failures in a row (the user's Stop, missed and skipped neither count nor break it)
 *  - catch-up-failing: ≥ 2 of the last 5 catch-ups ended by the limit or interrupted (the computer was asleep)
 *  - same-note: the same verifier note ≥ NOTE_TREND times in a row on delivered runs
 * → [{ kind, count, of?, text, runIds }]
 */
export function trendsOf(entries) {
  const out = [];
  const finished = entries.filter((e) => e.facts.delivered != null);
  // N× in a row
  const streak = [];
  for (const e of finished) {
    if (e.facts.delivered) break;
    streak.push(e);
  }
  if (streak.length >= 2) {
    const same = streak.every((e) => e.facts.reason === streak[0].facts.reason && (e.facts.reason === 'timeout' || e.facts.error === streak[0].facts.error));
    const what = same ? reasonText(streak[0].facts.reason, streak[0].facts.error) : `last: ${reasonText(streak[0].facts.reason, streak[0].facts.error)}`;
    out.push({ kind: 'error-streak', count: streak.length, reason: same ? streak[0].facts.reason : null, text: `${streak.length}× in a row: ${what}`, runIds: streak.map((e) => e.id) });
  }
  // catch-ups that die while the computer sleeps
  const cu = finished.filter((e) => e.facts.catchUp).slice(0, 5);
  const dead = cu.filter((e) => !e.facts.delivered && (e.facts.reason === 'timeout' || e.facts.reason === 'interrupted'));
  if (dead.length >= 2) {
    const slept = dead.some((e) => e.facts.sleptMin);
    out.push({
      kind: 'catch-up-failing',
      count: dead.length,
      of: cu.length,
      text: `${dead.length} of ${cu.length} catch-ups failed (${dead.every((e) => e.facts.reason === 'timeout') ? 'time limit' : 'stopped midway'}) – ${slept ? 'the computer slept during the run' : 'the computer was probably asleep'}`,
      runIds: dead.map((e) => e.id),
    });
  }
  // the same ⚠ again and again
  const notes = [];
  for (const e of finished) {
    if (!e.facts.delivered || !e.facts.note) break;
    if (notes.length && !similarNotes(notes[0].facts.note, e.facts.note)) break;
    notes.push(e);
  }
  if (notes.length >= NOTE_TREND) out.push({ kind: 'same-note', count: notes.length, text: `The same remark ${notes.length}× in a row: ${oneLine(notes[0].facts.note, 140)}`, runIds: notes.map((e) => e.id) });
  return out;
}

/**
 * Consecutive failures of a task, newest first, for the auto-pause (only runs started after `since`). Runs still
 * running, being checked or waiting for input → null (not settled yet). The user's Stop, missed and skipped are skipped.
 * → { count, last } | null
 */
export function failureStreak(runs, scheduleId, since = null) {
  let count = 0;
  let last = null;
  for (const r of runs) {
    if (r.scheduleId !== scheduleId || r.kind === 'session') continue;
    if (since && String(r.startedAt || '') <= since) break;
    const v = runVerdict(r);
    if (v.state === 'running' || v.state === 'checking' || v.state === 'waiting') return null;
    if (v.delivered == null || notCounted(v)) continue; // transient failures neither count nor break the streak
    if (v.delivered) break;
    count++;
    last = last || { id: r.id, error: v.error, reason: v.reason };
  }
  return { count, last };
}

/**
 * The state of one automation. s: the normalized schedule; runs: the project's runs newest first; fold: foldMissed(runs);
 * sched: its entry of .domek/state.json (paused, pendingCatchUp). Shape: see the 069 H report / README "Automation state".
 */
export function taskState(s, runs, { now = new Date(), fold = null, sched = null } = {}) {
  fold = fold || foldMissed(runs);
  const entries = [];
  for (const r of runs || []) {
    if (r.scheduleId !== s.id || r.kind === 'session' || fold.hidden.has(r.id)) continue;
    entries.push({ id: r.id, at: r.startedAt || null, trigger: r.trigger || null, run: r, facts: runFacts(r, fold) });
  }
  const finished = entries.filter((e) => e.facts.delivered != null);
  // the status line follows the newest run that says something about the automation – a Stop only when there is no other
  const lastE = entries.find((e) => !['missed', 'skipped', 'stopped', 'waiting-limit'].includes(e.facts.state)) || entries.find((e) => e.facts.state === 'stopped') || null;
  const lastDone = finished.find((e) => e.facts.delivered) || null;
  const trend = trendsOf(entries);
  const counts = { done: 0, notes: 0, failed: 0, stopped: 0, missed: 0 };
  for (const e of entries) {
    const st = e.facts.state;
    if (st === 'done') e.facts.note ? counts.notes++ : counts.done++;
    else if (st === 'failed') counts.failed++;
    else if (st === 'stopped') counts.stopped++;
    else if (st === 'missed' || st === 'skipped') counts.missed++;
  }
  // 069 J: the automation's view – how long a run that did its job usually takes (the user's Stop and failures aside)
  const took = finished.filter((e) => e.facts.delivered && e.facts.durationMs).map((e) => e.facts.durationMs);
  const avgMs = took.length ? Math.round(took.reduce((a, b) => a + b, 0) / took.length) : null;
  const at = (e) => (e?.at ? formatWhen(new Date(e.at), now) : '');
  const summaryOf = (e) =>
    e && {
      id: e.id,
      at: e.at,
      when: at(e) || null,
      trigger: e.trigger,
      ...e.facts,
    };
  const paused = !s.enabled && sched?.paused ? { ...sched.paused } : null;
  const pending = s.enabled && sched?.pendingCatchUp ? { ...sched.pendingCatchUp } : null;
  const limitWait = s.enabled && sched?.pendingLimit ? { ...sched.pendingLimit } : null; // 090
  const streak = trend.find((t) => t.kind === 'error-streak') || null;
  let status;
  let line;
  const lf = lastE?.facts;
  if (s.error) [status, line] = ['invalid', 'The automation cannot run – fix its settings'];
  else if (paused) [status, line] = ['paused', `Paused after ${paused.errors} failures in a row${paused.error ? `: ${oneLine(paused.error, 120)}` : ''}`];
  else if (!s.enabled) [status, line] = ['disabled', 'Turned off'];
  else if (lf?.state === 'waiting') [status, line] = ['waiting', 'Waiting for you'];
  else if (lf?.state === 'waiting-approval') [status, line] = ['waiting', 'Waiting for your approval (Inbox)']; // 089
  else if (lf?.state === 'running' || lf?.state === 'checking') [status, line] = ['running', lf.state === 'checking' ? 'Checking the result' : `Running since ${at(lastE)}`];
  else if (limitWait) [status, line] = ['waiting-limit', `Waits for the plan limit – starts after the reset at ${new Date(limitWait.resetsAt).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}`];
  else if (pending) [status, line] = ['catch-up-pending', 'Catch-up waits until the computer is fully awake'];
  else if (lf?.state === 'blocked') [status, line] = ['blocked', `Not started ${at(lastE)}: ${oneLine(lf.error, 140)}`];
  else if (streak) [status, line] = ['failing', streak.text];
  else if (lf?.state === 'failed') [status, line] = ['failed', `Failed ${at(lastE)}: ${reasonText(lf.reason, lf.error)}`];
  else if (lf?.state === 'done') [status, line] = [lf.note ? 'notes' : 'ok', `Done ${at(lastE)}${lf.note ? ' – check this' : ''}${lf.resultLine ? ` · ${oneLine(lf.resultLine, 100)}` : ''}`]; // 180: a remark = ⚠ "check this"
  else if (lf?.state === 'stopped') [status, line] = ['stopped', `Stopped by you ${at(lastE)}`];
  else [status, line] = ['never', 'Never run'];
  return {
    status,
    line,
    last: summaryOf(lastE),
    lastResult: lastDone ? { id: lastDone.id, at: lastDone.at, when: at(lastDone) || null, text: lastDone.facts.resultLine } : null,
    streak: streak ? { count: streak.count, reason: streak.reason, text: streak.text } : null,
    trend,
    runCount: entries.length,
    counts,
    // 069 J: the stats line of the automation's view – done (with or without a remark), remarks, failed, average time
    stats: { done: counts.done + counts.notes, notes: counts.notes, failed: counts.failed, stopped: counts.stopped, missed: counts.missed, avgMs },
    // oldest → newest, the newest BAR_LENGTH entries
    history: entries
      .slice(0, BAR_LENGTH)
      .reverse()
      .map((e) => ({ id: e.id, at: e.at, when: at(e) || null, trigger: e.trigger, state: e.facts.state, delivered: e.facts.delivered, notes: !!e.facts.note, catchUp: e.facts.catchUp, missedCount: e.facts.missedCount, reason: e.facts.reason })),
    paused,
    catchUpPending: pending,
    limitWait,
    pauseAfterErrors: s.pauseAfterErrors ?? null,
  };
}
