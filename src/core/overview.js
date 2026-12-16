// "All projects" overview: next runs of every project, one shared history, per-project stats and the
// counters of the app's left column (Active · Inbox). One read of every project's history per ~2 s, shared by all
// callers (desktop, domek serve, CLI); no scan of sessions started outside domek (that is per shown project only).
import fs from 'node:fs';
import path from 'node:path';
import { outcome } from './hub.js';
import { listRuns } from './store.js';
import { lastJournalEntry } from '../sessions/journal.js';
import { describeSchedule, formatWhen, nextRun, runsBetween } from './schedule.js';
import { runSummary, snapshotPending, activeView, HOME_LABEL } from '../appdata.js';
import { foldMissed } from './autostate.js';
import { limitsView } from './limits.js';

export const OVERVIEW_FILTERS = ['all', 'scheduled', 'sessions'];
export const CACHE_MS = 2000;
const DAY = 24 * 3600e3;

/** Options from a client (API / IPC / CLI) → safe values: days 1–14, historyLimit 1–200, known filter, valid before. */
export function overviewOptions(raw) {
  const o = raw && typeof raw === 'object' ? raw : {};
  const int = (v, lo, hi, def) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.floor(n))) : def;
  };
  let before = null;
  if ((typeof o.before === 'string' && o.before) || (typeof o.before === 'number' && Number.isFinite(o.before))) {
    const t = new Date(o.before);
    if (Number.isFinite(t.getTime())) before = t.toISOString();
  }
  return {
    days: int(o.days, 1, 14, 2),
    historyLimit: int(o.historyLimit, 1, 200, 50),
    upcomingLimit: int(o.upcomingLimit, 1, 500, 100),
    filter: OVERVIEW_FILTERS.includes(o.filter) ? o.filter : 'all',
    before,
  };
}

const isSessionRow = (r) => r.kind === 'session';
// 069 H: "stopped" (the user's Stop) is its own bucket – never counted as an error
const isFolder = (d) => {
  try {
    return fs.statSync(d).isDirectory();
  } catch {
    return false;
  }
};
const emptyBucket = () => ({ total: 0, success: 0, warning: 0, error: 0, waiting: 0, missed: 0, running: 0, stopped: 0 });
const BUCKET = { done: 'success', warning: 'warning', error: 'error', waiting: 'waiting', missed: 'missed', running: 'running', checking: 'running', stopped: 'stopped' };
const enabledSchedules = (e) => (e && !e.pending ? e.schedules.filter((s) => s.enabled && s.parsed && !s.error) : []);

/** Everything that does not depend on the filter / page / day window: read once per CACHE_MS. */
function collect(hub, liveTerms, now, openChats = []) {
  const pend = new Set(snapshotPending(hub));
  const t = now.getTime();
  const rows = [];
  const stats = [];
  for (const dir of hub.dirs()) {
    const e = hub.engines.get(dir);
    const name = path.basename(dir);
    const pending = pend.has(dir) || !!e?.pending;
    const st = {
      dir,
      name,
      // every existing folder has an engine (a config file is optional); before the first hub.sync a folder without
      // one yet is not "missing" – asked the disk
      exists: !!e || isFolder(dir),
      pending,
      configError: e?.configError || null,
      automations: { enabled: e ? e.schedules.filter((s) => s.enabled && !s.error).length : 0, total: e ? e.schedules.length : 0 },
      runs24h: emptyBucket(),
      runs7d: emptyBucket(),
      cost7d: 0,
      last: null,
      next: null,
      nextLabel: null,
    };
    stats.push(st);
    if (!e || pending) continue; // nothing of a project waiting for approval is trusted yet
    // the headline of the newest journal entry (one line on the card)
    if (e.lastGood?.config?.journal !== false) {
      try {
        const j = lastJournalEntry(dir);
        if (j) st.journal = { title: j.title, summary: j.summary, at: j.at, to: j.to };
      } catch {}
    }
    let runs = [];
    try {
      runs = listRuns(dir);
    } catch {}
    const fold = foldMissed(runs); // 069 H: missed + its catch-up = one entry
    for (const r of runs) {
      if (fold.hidden.has(r.id)) continue;
      const started = Date.parse(r.startedAt);
      const age = Number.isFinite(started) ? t - started : Infinity;
      if (age <= 7 * DAY && typeof r.costUsd === 'number') st.cost7d += r.costUsd; // sessions cost money too
      rows.push({ ...runSummary(r, now, fold), dir, project: name });
      if (isSessionRow(r)) continue; // sessions never count towards the automations' results
      const b = BUCKET[outcome(r)] || 'error';
      for (const [w, ms] of [['runs24h', DAY], ['runs7d', 7 * DAY]]) {
        if (age > ms) continue;
        st[w].total++;
        st[w][b]++;
      }
      if (!st.last && outcome(r) !== 'missed') st.last = runSummary(r, now, fold);
    }
    st.cost7d = Math.round(st.cost7d * 1e6) / 1e6;
    for (const s of enabledSchedules(e)) {
      const n = nextRun(s.parsed, now);
      if (n && (!st.next || n < st.next)) st.next = n;
    }
    st.nextLabel = st.next ? formatWhen(st.next, now) : null;
    st.next = st.next ? st.next.toISOString() : null;
  }
  // newest first; equal start times in a fixed order (by id), so pages never shuffle
  rows.sort((a, b) => String(b.startedAt || '').localeCompare(String(a.startedAt || '')) || String(b.id).localeCompare(String(a.id)));
  // chats open in a tab of the asking client count as Active there (031) – the same numbers as its left column
  const av = activeView(hub, liveTerms, now, { openChats });
  return { rows, stats, counts: { active: av.active.length, inbox: av.inbox, newOutputs: av.newOutputs || 0 } };
}

/** Next runs of every approved project from now until the end of day `days` (1 = today, 2 = today + tomorrow). */
function upcomingRuns(hub, now, days, limit) {
  const pend = new Set(snapshotPending(hub));
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const end = new Date(now.getFullYear(), now.getMonth(), now.getDate() + days);
  const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  const dayKey = (d) => {
    if (d < tomorrow) return 'today';
    if (d < new Date(now.getFullYear(), now.getMonth(), now.getDate() + 2)) return 'tomorrow';
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  };
  const out = [];
  // 173 e2: + the Inbox's automations (the Assistant's folder – its own engine, never a project)
  const home = hub.assistant || null;
  const sources = [...hub.dirs().filter((d) => !pend.has(d)).map((d) => [d, hub.engines.get(d), path.basename(d)]), ...(home ? [[home.projectDir, home, HOME_LABEL]] : [])];
  for (const [dir, e, project] of sources) {
    for (const s of enabledSchedules(e)) {
      // per task up to the global limit – after merging and sorting that still gives the true first `limit`
      for (const at of runsBetween(s.parsed, now, new Date(end.getTime() - 1), limit)) {
        out.push({ at: at.toISOString(), when: formatWhen(at, now), day: dayKey(at), dir, project, ...(e === home ? { home: true } : {}), scheduleId: s.id, name: s.name, agent: s.agent || 'claude', scheduleLabel: describeSchedule(s.parsed), repeating: repeatsInDay(s.parsed), enabled: true, conflict: false, conflictWith: [] });
      }
    }
  }
  markConflicts(out);
  out.sort((a, b) => a.at.localeCompare(b.at) || a.project.localeCompare(b.project) || String(a.name).localeCompare(String(b.name)));
  return { from: start.toISOString(), to: end.toISOString(), items: out.slice(0, limit), more: out.length > limit, groups: groupUpcoming(out) };
}

/** A schedule that repeats within a day ("every 15 min", "hourly", "every 2 h"): its minute or hour field has a "*". */
export function repeatsInDay(parsed) {
  if (parsed?.type !== 'cron') return false;
  const [mi, ho] = String(parsed.cron?.expr || '').split(' ');
  return /\*/.test(mi || '') || /\*/.test(ho || '');
}

/**
 * Same-minute conflicts (063 F, P2-7): two automations of one project on the same agent starting in the same minute run
 * side by side. Other projects or another agent do not compete, and an automation that repeats within the day
 * ("every 15 min") would collide with everything – it never counts. Sets conflict, conflictWith (other ids) and
 * conflictAt on the items in place.
 */
export function markConflicts(items) {
  const byMinute = new Map();
  for (const x of items || []) {
    if (x.repeating) continue;
    const k = `${x.dir}\n${x.agent || 'claude'}\n${x.at.slice(0, 16)}`;
    if (!byMinute.has(k)) byMinute.set(k, []);
    byMinute.get(k).push(x);
  }
  for (const group of byMinute.values()) {
    const ids = [...new Set(group.map((x) => x.scheduleId))];
    if (ids.length < 2) continue;
    for (const x of group) {
      x.conflict = true;
      x.conflictWith = ids.filter((id) => id !== x.scheduleId);
      x.conflictAt = x.at;
    }
  }
  return items;
}

/**
 * Next runs, one row per automation (035 e2): "every 2h" gives 12 runs in two days – the page shows the first one
 * with the count and the rest in a tooltip instead of 12 identical rows. In: sorted items of upcomingRuns (all of them,
 * before the limit – a frequent automation never pushes the others out). Out: in the order of each one's first run,
 * { ...first item, count, times: [at…], last, conflict (any of its runs), conflictWith (all of them) }.
 */
export function groupUpcoming(items) {
  const by = new Map();
  for (const x of items || []) {
    const k = `${x.dir}\n${x.scheduleId}`;
    const g = by.get(k);
    if (!g) {
      by.set(k, { ...x, count: 1, times: [x.at], last: x.at, conflictWith: [...(x.conflictWith || [])], conflictAt: x.conflict ? x.conflictAt || x.at : null });
      continue;
    }
    g.count++;
    g.times.push(x.at);
    g.last = x.at;
    if (x.conflict) {
      g.conflict = true;
      g.conflictAt = g.conflictAt || x.at;
    }
    for (const id of x.conflictWith || []) if (!g.conflictWith.includes(id)) g.conflictWith.push(id);
  }
  return [...by.values()];
}

/** One page of the shared history: `limit` rows older than `before`, extended through equal start times. */
function historyPage(rows, { filter, before, historyLimit }) {
  const list = rows.filter((r) => (filter === 'all' || (filter === 'sessions') === isSessionRow(r)) && (!before || String(r.startedAt || '') < before));
  let n = Math.min(historyLimit, list.length);
  // the next page asks for startedAt < the last one's – so rows sharing that time all go on this page
  while (n > 0 && n < list.length && list[n].startedAt === list[n - 1].startedAt) n++;
  const items = list.slice(0, n);
  const more = n < list.length;
  return { filter, items, more, nextBefore: more && items.length ? items[items.length - 1].startedAt : null };
}

const caches = new WeakMap();

/** Chat ids a client has open in its tabs (opts.openChats of api.active / api.overview): strings only, at most 200. */
export function openChatList(v) {
  return Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x.length <= 200).slice(0, 200).sort() : [];
}

/**
 * The "All projects" view. opts: days, historyLimit, upcomingLimit, filter (all | scheduled | sessions), before (time
 * of the last row of the previous page); internal only (never from a client): liveTerms (terminals of the hosting
 * process, for the Active counter), now, fresh (skip the cache), cacheMs.
 */
export function overviewView(hub, opts = {}) {
  const o = overviewOptions(opts);
  const liveTerms = Array.isArray(opts.liveTerms) ? opts.liveTerms : [];
  const openChats = openChatList(opts.openChats);
  const now = opts.now instanceof Date ? opts.now : new Date();
  const ttl = Number.isFinite(opts.cacheMs) ? opts.cacheMs : CACHE_MS;
  const key = `${opts.now instanceof Date ? now.toISOString() : ''}\n${liveTerms.map((x) => `${x.id}:${x.runId || ''}:${(typeof x.busy === 'boolean' ? x.busy : x.lastAt && now.getTime() - x.lastAt < 5000) ? 1 : 0}`).join(',')}\n${openChats.join(',')}`;
  let c = caches.get(hub);
  const cached = !opts.fresh && !!c && c.key === key && Date.now() - c.at < ttl;
  if (!cached) {
    c = { at: Date.now(), key, base: collect(hub, liveTerms, now, openChats) };
    caches.set(hub, c);
  }
  return {
    now: now.toISOString(),
    cached,
    days: o.days,
    // in-memory schedules only (cheap) – always from the current time
    upcoming: upcomingRuns(hub, now, o.days, o.upcomingLimit),
    history: historyPage(c.base.rows, o),
    stats: c.base.stats,
    counts: c.base.counts,
    limits: limitsView(now), // the plan's 5-hour / 7-day windows from the last run (one small file, not cached)
  };
}

/** Forget the cached read (tests; after an action that changed the history). */
export function clearOverviewCache(hub) {
  caches.delete(hub);
}
