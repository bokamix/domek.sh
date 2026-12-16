// Project journal, timeline, main agent selection, and check domek review actions.
import fs from 'node:fs';
import path from 'node:path';
import { projectStats } from '../core/hub.js';
import { dataPath } from '../core/store.js';
import { loadConfig, AGENTS, defaultHermesCommand, journalEnabled, journalHours, journalModel, mainAgentOf, globalMainAgent, setMainAgent, reviewAgentFor } from '../core/config.js';
import { journalView, requestJournal, requestBackfill, sourceGroups, sourceTitle, journalTimeline, journalTimelineAll, journalWriter } from '../sessions/journal.js';
import { reviewView, startReview, reviewAct } from '../sessions/review.js';
import { assistantRaw } from '../sessions/assistant-env.js';
import { isKnown, isPending, engineOf } from './guards.js';

export function projectJournal(e, dir, runs = []) {
  try {
    const v = journalView(dir, { enabled: journalEnabled(e.lastGood?.config) && journalHours() > 0 });
    // the sources grouped for the view (automation ×N, readable session titles) – the stored entry stays as it is
    const byId = new Map(runs.map((r) => [r.id, r]));
    return { ...v, entries: v.entries.map((en) => ({ ...en, groups: sourceGroups(en.sources, byId) })), intervalHours: journalHours() };
  } catch (err) {
    return { enabled: false, entries: [], running: false, lastError: { message: err.message }, intervalHours: journalHours() };
  }
}

const readJournalError = (dir) => journalView(dir, { limit: 0 }).lastError?.message || null;

/**
 * "Update now": the lock owner (this process) writes the entry right away; otherwise the request is left for the
 * process that runs the project's schedules (its next tick, ≤ 10 s). → { ok, action: 'started' | 'nothing' | 'running' |
 * 'queued' | … } · { ok:false, error }
 */
export function journalUpdateNow(hub, dir) {
  let e;
  try {
    e = engineOf(hub, dir);
  } catch (err) {
    return { ok: false, error: err.message };
  }
  if (!journalEnabled(e.lastGood?.config)) return { ok: false, error: 'the journal is off for this project ("journal": false in domek.json)' };
  if (e.isOwner) {
    const r = e.journalStep(new Date(), { force: true });
    hub.onChange?.();
    if (r.action === 'error' || r.action === 'failed') return { ok: false, error: readJournalError(dir) || r.error || 'could not start' };
    return { ok: true, action: r.action };
  }
  try {
    requestJournal(dir);
  } catch (err) {
    return { ok: false, error: err.message };
  }
  return { ok: true, action: 'queued' };
}

/**
 * "Build history": entries for the past days (opts: { action: 'start' | 'stop', days, budgetUsd }). The request
 * goes through journal.backfill like "Update now"; the lock owner (this process or the daemon) picks it up.
 * → { ok, action, backfill } · { ok:false, error }
 */
export function journalBackfillFor(hub, dir, opts = {}) {
  let e;
  try {
    e = engineOf(hub, dir);
  } catch (err) {
    return { ok: false, error: err.message };
  }
  const o = opts && typeof opts === 'object' ? opts : {};
  if (o.action !== 'stop' && !(journalEnabled(e.lastGood?.config) && journalHours() > 0)) return { ok: false, error: 'the journal is off for this project' };
  try {
    requestBackfill(dir, { action: o.action === 'stop' ? 'stop' : 'start', days: o.days, budgetUsd: o.budgetUsd });
    let action = 'queued';
    if (e.isOwner) action = e.journalStep(new Date()).action;
    hub.onChange?.();
    return { ok: true, action, backfill: journalView(dir, { limit: 0 }).backfill };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

/**
 * The Timeline view – a page of entries with their sources spelled out, the activity not written up yet ("Now", on
 * the first page) and who writes the next entry. opts: { before, limit } (src/journal.js journalTimeline).
 */
export function journalTimelineFor(hub, dir, opts = {}) {
  let e;
  try {
    e = engineOf(hub, dir);
  } catch (err) {
    return { ok: false, error: err.message };
  }
  const config = e.lastGood?.config;
  const enabled = journalEnabled(config) && journalHours() > 0;
  try {
    const writer = journalWriter({ agent: mainAgentOf(config), command: e.command, model: journalModel() });
    const o = opts && typeof opts === 'object' ? opts : {};
    return { ok: true, ...journalTimeline(dir, { before: typeof o.before === 'string' ? o.before : null, limit: o.limit, enabled, writer }), intervalHours: journalHours() };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

/**
 * The sources of the Inbox's timeline – every registered project (its newest activity from projectStats, the
 * journal on / off) + the Assistant's folder when it has a journal or conversations (never created here).
 */
export function timelineSources(hub, now = new Date()) {
  const hours = journalHours() > 0;
  const out = hub.dirs().map((dir) => {
    const e = hub.engines.get(dir);
    let lastActivity = null;
    try {
      lastActivity = projectStats(dir, e, now).lastActivity || null;
    } catch {}
    return { dir, name: path.basename(dir), enabled: hours && journalEnabled(e?.lastGood?.config), lastActivity };
  });
  const a = assistantRaw();
  if (fs.existsSync(dataPath(a))) out.push({ dir: a, name: 'Assistant', assistant: true, enabled: hours });
  return out;
}

/** The timeline of all projects (+ the Assistant's conversations), page by page. opts: { before, limit, project }. */
export function journalTimelineAllFor(hub, opts = {}) {
  const o = opts && typeof opts === 'object' ? opts : {};
  try {
    const sources = timelineSources(hub);
    // a filter is one of the sources – never a path the page made up
    const project = typeof o.project === 'string' && o.project ? o.project : null;
    if (project && !sources.some((s) => s.dir === project)) return { ok: false, error: 'not a known project' };
    return { ok: true, ...journalTimelineAll(sources, { before: typeof o.before === 'string' ? o.before : null, limit: o.limit, project }), intervalHours: journalHours() };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

// ---------- main agent + check domek ----------

/** { agent, own } – own = set in this project's domek.json (else the global default); read fresh from the file. */
export function projectMainAgent(dir) {
  let config = null;
  try {
    config = loadConfig(dir).config;
  } catch {}
  const own = !!config && AGENTS.includes(config.mainAgent);
  const agent = mainAgentOf(config);
  // Antigravity as the main agent – its review and Apply / Discuss run on Claude Code (reviewAgentFor)
  return { agent, own, globalDefault: globalMainAgent(), reviewAgent: reviewAgentFor(agent) };
}

export function projectReview(dir, runs, now) {
  try {
    const v = reviewView(dir, { runs, now });
    // evidence titles like the history's (no "Custom session: …" of the stored ones)
    const byId = new Map(runs.map((r) => [r.id, r]));
    const fix = (p) => (Array.isArray(p?.evidence) ? { ...p, evidence: p.evidence.map((x) => (x?.kind === 'run' ? x : { ...x, title: sourceTitle(x, byId.get(x?.ref)) })) } : p);
    return { ...v, proposals: (v.proposals || []).map(fix), dismissed: v.dismissed || [] };
  } catch (err) {
    return { running: false, last: null, lastDone: null, proposals: [], dismissed: [], error: err.message };
  }
}

/** Sets the project's main agent ("claude" | "hermes" | "antigravity"; null / "default" = the global default). */
export function setMainAgentFor(hub, dir, agent) {
  if (!isKnown(hub, dir)) return { ok: false, error: 'unknown project – add the folder first' };
  if (isPending(hub, dir)) return { ok: false, error: 'this project waits for approval – approve it first' };
  try {
    setMainAgent(dir, agent === 'default' || agent == null || agent === '' ? null : agent);
    hub.engines.get(dir)?.reload?.();
    hub.onChange?.();
    return { ok: true, ...projectMainAgent(dir) };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

/** "Check domek" in the project view: a read-only run of the project's main agent → { ok, reviewId, runId }. */
export function reviewStartFor(hub, dir) {
  let e;
  try {
    e = engineOf(hub, dir);
  } catch (err) {
    return { ok: false, error: err.message };
  }
  try {
    const r = startReview(dir, { agent: projectMainAgent(dir).reviewAgent, command: e.command, hermesCommand: defaultHermesCommand(), onDone: () => hub.onChange?.() });
    hub.onChange?.();
    return r;
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

/** Apply / Discuss (a new chat session of the main agent) / Dismiss / Restore a proposal. */
export function reviewActFor(hub, dir, proposalId, action) {
  if (!isKnown(hub, dir)) return { ok: false, error: 'unknown project – add the folder first' };
  if (isPending(hub, dir)) return { ok: false, error: 'this project waits for approval – approve it first' };
  try {
    const r = reviewAct(dir, proposalId, action, { agent: projectMainAgent(dir).reviewAgent, onChange: () => hub.onChange?.() });
    hub.onChange?.();
    return r;
  } catch (err) {
    return { ok: false, error: err.message };
  }
}
