// 246: Stats – tokens and cost (src/core/usage.js) plus four numbers about how the work goes ("work hygiene"), for all
// projects and for one. Everything is counted here from files domek.sh already writes – no model is ever called.
//
// Sources:
//   history  ~/.domek/history/<runId>.json through usage.js' per-file cache (readRecords – the same records as Usage)
//   pings    <assistant data>/pings/<id>.json (src/notify/pings.js) – every decision that waited for you: an approval,
//            a question, a request, a session whose last message asks something. Read as files: pings.list() is not
//            used (its host watches the Inbox); the folder keeps the newest 100 closed pings (KEEP_CLOSED there).
//   stale    <assistant data>/stale/<id>.json (src/notify/stale.js) – sessions left alone: kind "abandoned" = finished
//            its turn, asks nothing, open for more than 2 days. Read as files: stale.list() may scan and summarise.
//
// The four measures:
//   waits      how long a decision waited for you: from the moment it appeared (since, else createdAt) to closedAt –
//              median and longest of the decisions closed in the last 30 days, and how many lay > 1 h / > 24 h.
//              Limits: a ping is "answered elsewhere" up to 3 min after its item left the Inbox (or its session ended),
//              a reopened ping loses its closedAt, only the newest 100 closed ones are on disk.
//   abandoned  sessions open, idle for more than 2 days (stale items of kind abandoned, open or snoozed) – now.
//   runs       automation runs of the last 30 days by their one-word state (autostate.runOutcome): done / warning /
//              error; the automation with the most errors. Missed runs are counted apart (nothing ran).
//   hours      agent working time per day, the last 7 days: automation runs (startedAt → finishedAt) and the turns of
//              sessions and chats – from your message to the agent's answer, read from the agents' own conversation
//              files (src/sessions/work-time.js: what counts, what does not). Sessions working at the same time add up;
//              cut at local midnights. How long the sessions were open is kept apart as context (openMs: from the last
//              start to the end, or to now), never as work; "unread" = sessions whose times cannot be read.
// e3 adds, from the same files:
//   trend      tokens and cost per local day, the last 30 days, and the change against the 30 days before. The total is
//              the sum of the bars. Today is not over yet, so the earlier period ends at the same time of day, 30 days
//              ago – two periods of the same length. Who pays stays apart, as everywhere. No change is given when the
//              earlier period has nothing, is not recorded from its first day on, or either one lacks the tokens / the
//              cost of the work itself (a summary's or verifier's cost is not that) / the billing record.
//   rhythm     the local hour at which your decisions were closed (30 days) and how many a day (7 days). Left out: a
//              ping closed "elsewhere" that no host was watching at that moment – its closedAt is when domek.sh came
//              back, not when you answered. With 100 closed pings on disk older ones are gone: "from" says since when.
//   export     statsView({ format: 'csv' | 'json' }) – one row per project, 30 days, numbers and project names only.
//              What is counted only in part says so in the row: decisions_since, sessions_without_times.
// "30 days" is one window everywhere here: the last 30 local days, today included (windowStart).
// Nothing is guessed: no data → null (the page says "No … yet"), never a 0 that looks like a measurement.
import fs from 'node:fs';
import path from 'node:path';
import { homeDir } from './registry.js';
import { dataPath } from './store-io.js';
import { assistantRaw } from '../sessions/assistant-env.js';
import { workSpans } from '../sessions/work-time.js';
import { readRecords, aggregate, summarize, startOfDay, projectLabel, CACHE_MS } from './usage.js';

const H = 3600e3;
const DAY = 24 * H;
export const HOURS_DAYS = 7;
export const TOP_N = 5;
export const TREND_DAYS = 30; // waits, runs, the trend, the top sessions and the export look this far back
export const RHYTHM_MIN = 5; // fewer decisions say nothing about a rhythm
const PINGS_KEPT = 100; // KEEP_CLOSED in src/notify/pings.js
const UNWATCHED_MS = 5 * 60e3; // pings.js writes lastSeenAt at least once a minute and closes after 3 min unseen
const COST_GAP = 0.05; // the cost of a period is known when at most this share of its work has none

/** The first moment of the 30-day window: the local midnight 29 days ago. */
export const windowStart = (now) => startOfDay(now, TREND_DAYS - 1);

const same = (a, b) => !!a && !!b && path.resolve(a) === path.resolve(b);
const ms = (v) => {
  const t = Date.parse(v || '');
  return Number.isFinite(t) ? t : null;
};

/** Median of numbers (null when none). */
export function median(xs) {
  const a = xs.filter((x) => Number.isFinite(x)).sort((p, q) => p - q);
  if (!a.length) return null;
  const m = a.length >> 1;
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
}

/** Pings → { closed, medianMs, maxMs, over1h, over24h, open, longestOpenMs } | null (no decision at all). */
export function decisionWaits(pings, now, since = windowStart(now)) {
  const waits = [];
  let open = 0;
  let longestOpenMs = null;
  for (const p of pings || []) {
    if (!p || typeof p !== 'object') continue;
    const from = ms(p.since) ?? ms(p.createdAt);
    if (from == null) continue;
    if (p.state === 'open') {
      open++;
      const w = Math.max(0, now - from);
      if (longestOpenMs == null || w > longestOpenMs) longestOpenMs = w;
      continue;
    }
    const to = ms(p.closedAt);
    if (to == null || to < since || to > now + 60e3) continue;
    waits.push(Math.max(0, to - from));
  }
  if (!waits.length && !open) return null;
  return {
    closed: waits.length,
    medianMs: median(waits),
    maxMs: waits.length ? Math.max(...waits) : null,
    over1h: waits.filter((w) => w > H).length,
    over24h: waits.filter((w) => w > DAY).length,
    open,
    longestOpenMs,
  };
}

/** Stale items → { count, items: [{ title, project, dir, agent, since }] } (sessions left alone right now). */
export function abandonedSessions(items) {
  const out = [];
  for (const x of items || []) {
    if (!x || x.kind !== 'abandoned' || (x.state !== 'open' && x.state !== 'snoozed')) continue;
    out.push({ title: x.title || 'Session', project: x.project || (x.dir ? path.basename(x.dir) : null), dir: x.dir || null, agent: x.agent || 'claude', since: x.since || x.createdAt || null });
  }
  out.sort((a, b) => String(a.since || '').localeCompare(String(b.since || '')));
  return { count: out.length, items: out };
}

/** Usage records → automation health of the window | null (no automation run in it). */
export function runHealth(records, since) {
  const c = { done: 0, warning: 0, error: 0, missed: 0 };
  const byTask = new Map();
  for (const r of records || []) {
    if (!r || r.kind !== 'task' || r.at < since) continue;
    const o = r.outcome;
    if (o === 'missed') c.missed++;
    if (o !== 'done' && o !== 'warning' && o !== 'error') continue;
    c[o]++;
    const k = `${r.project || ''}\n${r.scheduleId || r.name || '?'}`;
    if (!byTask.has(k)) byTask.set(k, { name: r.name || 'Automation', project: r.project, label: projectLabel(r.project), runs: 0, errors: 0 });
    const t = byTask.get(k);
    t.runs++;
    if (o === 'error') t.errors++;
  }
  const total = c.done + c.warning + c.error;
  if (!total && !c.missed) return null;
  const failing = [...byTask.values()].filter((t) => t.errors > 0).sort((a, b) => b.errors - a.errors || b.errors / b.runs - a.errors / a.runs || a.name.localeCompare(b.name));
  const pct = (n) => (total ? Math.round((n / total) * 1000) / 10 : null);
  return { total, ...c, donePct: pct(c.done), warningPct: pct(c.warning), errorPct: pct(c.error), topFailing: failing[0] || null };
}

/** Local midnights of the last `days` days (oldest first), today included. */
export function dayStarts(now, days = HOURS_DAYS) {
  const out = [];
  for (let i = days - 1; i >= 0; i--) out.push(startOfDay(now, i));
  return out;
}
const dayKey = (t) => {
  const d = new Date(t);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

/**
 * Usage records + their working time (work: Map record id → [[from, to]…] | null, workSpans) → agent working time per
 * day: { days: [{ day, autoMs, workMs, openMs }], autoMs, workMs, openMs, open, unread } | null (nothing in the window).
 */
export function agentHours(records, now, { work = new Map(), days = HOURS_DAYS } = {}) {
  const starts = dayStarts(now, days);
  const ends = starts.map((s, i) => (i + 1 < starts.length ? starts[i + 1] : Math.max(now, s)));
  const rows = starts.map((s) => ({ day: dayKey(s), autoMs: 0, workMs: 0, openMs: 0 }));
  const add = (key, from, to) => {
    let hit = false;
    for (let i = 0; i < starts.length; i++) {
      const ms = Math.min(to, ends[i]) - Math.max(from, starts[i]);
      if (ms > 0) {
        rows[i][key] += ms;
        hit = true;
      }
    }
    return hit;
  };
  let open = 0;
  let unread = 0;
  let any = false;
  for (const r of records || []) {
    if (!r) continue;
    if (r.kind === 'task') {
      if (r.start != null && r.end != null && add('autoMs', r.start, r.end)) any = true;
      continue;
    }
    const isOpen = r.open && r.start != null && r.start < now;
    if (isOpen) open++;
    const wasOpen = r.start != null && (r.end != null || isOpen) && add('openMs', r.start, r.end ?? now);
    const spans = work.get(r.id);
    let worked = false;
    for (const [a, b] of spans || []) if (add('workMs', a, b)) worked = true;
    if (!spans && wasOpen) unread++;
    if (wasOpen || worked) any = true;
  }
  if (!any && !open) return null;
  const sum = (k) => rows.reduce((s, x) => s + x[k], 0);
  return { days: rows, autoMs: sum('autoMs'), workMs: sum('workMs'), openMs: sum('openMs'), open, unread };
}

/** Change in whole percent | null (nothing to compare with – never a division by zero). */
export const change = (cur, prev) => (Number.isFinite(cur) && Number.isFinite(prev) && prev > 0 ? Math.round(((cur - prev) / prev) * 100) : null);

/**
 * Is the cost of these records known? Entries without their own (Claude in a terminal, Codex on a plan …; what their
 * summary or verifier cost says nothing about the work) are weighed by their tokens – a few long sessions can be most of
 * the work; those without tokens too, by their number. A missed run did nothing, so it lacks nothing.
 */
function costKnown(records) {
  const all = { n: 0, tokens: 0 };
  const gap = { n: 0, tokens: 0 };
  for (const r of records) {
    if (r.outcome === 'missed' || (r.open && !r.tokens && r.cost == null)) continue;
    const tokens = r.tokens ? r.tokens.input + r.tokens.output : 0;
    all.n++;
    all.tokens += tokens;
    if (r.ownCost) continue;
    if (tokens) gap.tokens += tokens;
    else gap.n++;
  }
  return gap.tokens <= all.tokens * COST_GAP && gap.n <= all.n * COST_GAP;
}

/**
 * Usage records → { days: [{ day, tokens, cost }], now, before, partial, costGap, change: { tokens, api, plan } } | null
 * (nothing in the last 30 days). costGap = no cost comparison, because entries of either period have no cost. earliest =
 * the first moment the whole history knows about (all projects): later than the earlier period's first day, that period is
 * not "less used", it is not recorded in full (partial).
 */
export function usageTrend(records, now, { days = TREND_DAYS, earliest = null } = {}) {
  const starts = dayStarts(now, days);
  const from = starts[0];
  const start = startOfDay(now, 2 * days - 1); // the earlier period's first day
  const list = (records || []).filter((r) => r && r.at >= start);
  const recent = list.filter((r) => r.at >= from);
  const total = (g) => ({ entries: g.entries, tokens: g.tokens.input + g.tokens.output, cost: g.cost, noCost: g.noCost, noTokens: g.noTokens });
  const cur = total(aggregate(recent, from));
  if (!cur.entries) return null;
  const rows = starts.map((s) => ({ day: dayKey(s), tokens: 0, cost: { plan: 0, api: 0, unknown: 0 } }));
  const byDay = new Map(rows.map((r) => [r.day, r]));
  for (const r of recent) {
    const row = byDay.get(dayKey(r.at)) || rows.at(-1); // later than today: a clock that was set back
    if (r.tokens) row.tokens += r.tokens.input + r.tokens.output;
    if (r.cost != null) row.cost[r.billing] += r.cost;
  }
  const until = new Date(now); // the same time of day, 30 days ago
  until.setDate(until.getDate() - days);
  const earlier = list.filter((r) => r.at < from && r.at <= until.getTime());
  const old = total(aggregate(earlier, start));
  const partial = old.entries > 0 && earliest != null && earliest >= startOfDay(now, 2 * days - 2);
  const before = old.entries && !partial ? old : null;
  // runs from before domek.sh kept tokens / who pays would make the later window look like growth
  const known = (g) => g.noTokens <= g.entries / 2;
  const billed = (g) => g.cost.unknown <= (g.cost.plan + g.cost.api + g.cost.unknown) / 10;
  const costGap = !!before && !(costKnown(recent) && costKnown(earlier));
  const pays = before && !costGap && billed(cur) && billed(before);
  return {
    days: rows,
    now: cur,
    before,
    partial,
    costGap,
    change: {
      tokens: before && known(cur) && known(before) ? change(cur.tokens, before.tokens) : null,
      api: pays ? change(cur.cost.api, before.cost.api) : null,
      plan: pays ? change(cur.cost.plan, before.cost.plan) : null,
    },
  };
}

/** All pings → since when the closed ones are complete (ms) | null (all are still there). */
export function pingsKeptFrom(pings) {
  const closed = (pings || []).filter((p) => p && p.state !== 'open').map((p) => ms(p.closedAt)).filter((t) => t != null);
  return closed.length >= PINGS_KEPT ? Math.min(...closed) : null;
}

/**
 * Pings → when you answer: { total, enough, hours: [24 counts by local hour], days: [{ day, n }] (7 days; n null = no
 * longer known), from } | null (no decision closed in 30 days). keptFrom: pingsKeptFrom of all pings.
 */
export function answerRhythm(pings, now, { since = windowStart(now), keptFrom = null } = {}) {
  const hours = new Array(24).fill(0);
  const starts = dayStarts(now, HOURS_DAYS);
  const days = starts.map((s) => ({ day: dayKey(s), n: 0 }));
  const byDay = new Map(days.map((d) => [d.day, d]));
  let total = 0;
  for (const p of pings || []) {
    if (!p || typeof p !== 'object' || p.state === 'open') continue;
    const at = ms(p.closedAt);
    if (at == null || at < since || at > now + 60e3) continue;
    if (p.closedBy === 'elsewhere' && Number.isFinite(p.lastSeenAt) && at - p.lastSeenAt > UNWATCHED_MS) continue;
    total++;
    hours[new Date(at).getHours()]++;
    const d = byDay.get(dayKey(at));
    if (d) d.n++;
  }
  if (!total) return null;
  const cut = keptFrom != null && keptFrom > since ? keptFrom : null;
  if (cut != null) starts.forEach((s, i) => !days[i].n && s < cut && (days[i].n = null));
  return { total, enough: total >= RHYTHM_MIN, hours, days, from: cut != null ? new Date(cut).toISOString() : null };
}

/** Usage records → the most expensive entries of the window (by cost, then tokens; nothing without either). */
export function topEntries(records, since, n = TOP_N) {
  const tok = (r) => (r.tokens ? r.tokens.input + r.tokens.output : 0);
  return (records || [])
    .filter((r) => r && r.at >= since && (r.cost > 0 || tok(r) > 0))
    .sort((a, b) => (b.cost || 0) - (a.cost || 0) || tok(b) - tok(a))
    .slice(0, n)
    .map((r) => ({ id: r.id, name: r.name, project: r.project, label: projectLabel(r.project), agent: r.agent, kind: r.kind, at: new Date(r.at).toISOString(), cost: r.cost, billing: r.billing, tokens: r.tokens }));
}

const earliestOf = (records) => (records || []).reduce((a, r) => (r && (a == null || r.at < a) ? r.at : a), null);

/**
 * One view (all projects, or one when `project` is given) from plain arrays – no files read here (tests).
 * → { project, usage: { today, d7, d30 }, trend, top, waits, rhythm, abandoned, runs, hours, projects? }
 */
export function statsOf({ records = [], pings = [], stale = [], work = new Map(), now = new Date(), project = null, earliest = earliestOf(records), keptFrom = pingsKeptFrom(pings) } = {}) {
  const t = now.getTime();
  const since = windowStart(t);
  const recs = project ? records.filter((r) => r && same(r.project, project)) : records;
  const pg = project ? pings.filter((p) => p && same(p.dir, project)) : pings;
  const st = project ? stale.filter((x) => x && same(x.dir, project)) : stale;
  const out = {
    project: project || null,
    label: project ? projectLabel(project) : 'All projects',
    usage: summarize(recs, now),
    trend: usageTrend(recs, t, { earliest }),
    top: topEntries(recs, since),
    waits: decisionWaits(pg, t, since),
    rhythm: answerRhythm(pg, t, { since, keptFrom }),
    abandoned: abandonedSessions(st),
    runs: runHealth(recs, since),
    hours: agentHours(recs, t, { work }),
  };
  if (!project) {
    // one row per project with something in the last 30 days (usage, a decision or a session left alone)
    const dirs = new Map();
    const add = (d) => d && !dirs.has(path.resolve(d)) && dirs.set(path.resolve(d), d);
    for (const r of records) if (r && r.at >= since) add(r.project);
    for (const p of pings) if (p && (ms(p.closedAt) ?? ms(p.createdAt) ?? 0) >= since) add(p.dir);
    for (const s of out.abandoned.items) add(s.dir);
    out.projects = [...dirs.values()]
      .map((d) => {
        const v = statsOf({ records, pings, stale, work, now, project: d, earliest, keptFrom });
        const u = v.usage.d30;
        return {
          dir: d,
          label: v.label,
          tokens: u.tokens.input + u.tokens.output,
          cost: u.cost,
          entries: u.entries,
          noCost: u.noCost,
          waitMedianMs: v.waits?.medianMs ?? null,
          waitsOpen: v.waits?.open || 0,
          abandoned: v.abandoned.count,
          errorPct: v.runs?.errorPct ?? null,
          runs: v.runs?.total || 0,
          hoursMs: v.hours ? v.hours.autoMs + v.hours.workMs : null,
        };
      })
      .sort((a, b) => b.cost.api + b.cost.plan + b.cost.unknown - (a.cost.api + a.cost.plan + a.cost.unknown) || b.tokens - a.tokens || a.label.localeCompare(b.label));
  }
  return out;
}

// ---------- export ----------
const EXPORT_COLUMNS = ['project', 'tokens_input', 'tokens_output', 'tokens_cache_read', 'cost_billed_usd', 'cost_plan_equivalent_usd', 'cost_billing_unknown_usd', 'decisions', 'decisions_since', 'automation_runs', 'automation_errors', 'agent_hours', 'sessions_without_times'];

/** All pings → the moment decisions are counted from in the 30-day window (ms) | null (no decision on disk at all). */
function decisionsFrom(pings, since) {
  if (!(pings || []).some((p) => p && typeof p === 'object')) return null;
  return Math.max(since, pingsKeptFrom(pings) ?? since);
}

/**
 * The export's rows, one per project, the last 30 days (work: the working time of those 30 days). Only names and
 * numbers – never a path, a title or a text. null = not known (an empty cell), never a 0 that looks measured.
 * decisions_since: the local day decisions are counted from – later than the window's first day when older ones are no
 * longer on disk (then no decision = not known); sessions_without_times: sessions missing from agent_hours.
 */
export function exportRows(input = {}) {
  const { records = [], pings = [], work = new Map(), now = new Date(), project = null } = input;
  const t = now.getTime();
  const since = windowStart(t);
  const from = decisionsFrom(pings, since);
  const names = new Map();
  return (project ? [project] : statsOf(input).projects.map((p) => p.dir)).map((dir) => {
    const recs = records.filter((r) => r && same(r.project, dir));
    const u = aggregate(recs, since);
    const runs = runHealth(recs, since);
    const hr = agentHours(recs, t, { work, days: TREND_DAYS });
    const worked = hr ? hr.autoMs + hr.workMs : null;
    const label = projectLabel(dir);
    const n = (names.get(label) || 0) + 1; // two folders of the same name stay two rows one can tell apart
    names.set(label, n);
    const tok = u.entries > u.noTokens;
    const cost = u.entries > u.noCost || u.cost.api + u.cost.plan + u.cost.unknown > 0; // the sum may be a summary's cost alone
    const decisions = decisionWaits(pings.filter((p) => p && same(p.dir, dir)), t, since)?.closed || 0;
    return {
      project: n > 1 ? `${label} (${n})` : label,
      tokens_input: tok ? Math.round(u.tokens.input) : null,
      tokens_output: tok ? Math.round(u.tokens.output) : null,
      tokens_cache_read: tok ? Math.round(u.tokens.cacheRead) : null,
      cost_billed_usd: cost ? u.cost.api : null,
      cost_plan_equivalent_usd: cost ? u.cost.plan : null,
      cost_billing_unknown_usd: cost ? u.cost.unknown : null,
      decisions: decisions || (from === since ? 0 : null),
      decisions_since: from == null ? null : dayKey(from),
      automation_runs: runs?.total || 0,
      automation_errors: runs?.error || 0,
      agent_hours: worked || (hr && !hr.unread) ? Math.round((worked / H) * 100) / 100 : null,
      sessions_without_times: hr?.unread || 0,
    };
  });
}

/** One CSV cell: quoted when needed; a text a spreadsheet would run as a formula gets a leading '. */
export function csvCell(v) {
  if (v == null) return '';
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : '';
  let s = String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",;\r\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
}
/** Rows → CSV (RFC 4180; a BOM, so Excel reads the names as UTF-8). */
export const toCsv = (rows, columns = EXPORT_COLUMNS) => `\ufeff${[columns, ...rows.map((r) => columns.map((c) => r[c]))].map((l) => l.map(csvCell).join(',')).join('\r\n')}\r\n`;

/** A project's name as a part of a file name (letters and digits of any script, . _ -). */
// 60 UTF-16 units (at most 180 bytes, a file name holds 255), without the half of a character the cut may leave
const fileLabel = (s) => String(s).normalize('NFC').replace(/[^\p{L}\p{N}\p{M}._-]+/gu, '-').replace(/^[-.]+/, '').slice(0, 60).replace(/[\ud800-\udbff]$/, '').replace(/[-.]+$/, '') || 'project';

/** → { name, type, text }: the file the page saves. */
export function exportFile(input, format) {
  const now = input.now || new Date();
  const rows = exportRows(input);
  const name = `domek-stats-${input.project ? `${fileLabel(projectLabel(input.project))}-` : ''}${dayKey(now.getTime())}.${format}`;
  if (format === 'csv') return { name, type: 'text/csv;charset=utf-8', text: toCsv(rows) };
  const from = decisionsFrom(input.pings, windowStart(now.getTime()));
  const decisionsSince = from == null ? null : new Date(from).toISOString();
  return { name, type: 'application/json', text: `${JSON.stringify({ generatedAt: now.toISOString(), timeZone: zone(), days: TREND_DAYS, decisionsSince, projects: rows }, null, 2)}\n` };
}
const zone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || null;

// ---------- reading the files ----------
function readFolder(dir, re) {
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((n) => re.test(n));
  } catch {
    return [];
  }
  const out = [];
  for (const n of names) {
    try {
      const v = JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8'));
      if (v && typeof v === 'object' && !Array.isArray(v)) out.push(v);
    } catch {}
  }
  return out;
}
const assistantData = () => dataPath(assistantRaw());
export const readPings = () => readFolder(path.join(assistantData(), 'pings'), /^p-[0-9a-f]{16}\.json$/);
export const readStale = () => readFolder(path.join(assistantData(), 'stale'), /^s-[0-9a-f]{16}\.json$/);

let memo = null; // { home, at, busy, data: Promise<{ records, earliest, pings, stale, work }> }

async function readAll(t) {
  const info = {};
  const records = readRecords(t, info);
  // files too old to be read still prove that the history reaches back – else a few quiet days 60 days ago look like its start
  const earliest = info.olderAt ?? earliestOf(records);
  const work = await workSpans(records, { since: dayStarts(t)[0], now: t });
  return { records, earliest, pings: readPings(), stale: readStale(), work };
}

/**
 * The Stats screen's answer: { ok, generatedAt, timeZone, …statsOf }. The files are read at most every CACHE_MS
 * (fresh: true reads again – the screen's Refresh); calls that come while they are read, fresh ones too, share it. `project` = one
 * project's view. `format` ('csv' | 'json') → { ok, export: { name, type, text } } instead: the working time of 30 days is
 * read only then (the screen needs 7).
 */
export async function statsView({ project = null, now = new Date(), fresh = false, format = null } = {}) {
  const home = homeDir();
  const t = now.getTime();
  if (!memo || memo.home !== home || (!memo.busy && (fresh || t - memo.at >= CACHE_MS || t < memo.at))) {
    const m = { home, at: t, busy: true, data: readAll(t) };
    memo = m;
    m.data.then(
      () => (m.busy = false),
      () => memo === m && (memo = null), // a failed reading is not kept
    );
  }
  const input = { ...(await memo.data), now, project: typeof project === 'string' && project ? project : null };
  if (format === 'csv' || format === 'json') {
    const work = await workSpans(input.records, { since: dayStarts(t, TREND_DAYS)[0], now: t });
    return { ok: true, export: exportFile({ ...input, work }, format) };
  }
  const v = statsOf(input);
  return { ok: true, generatedAt: now.toISOString(), timeZone: zone(), ...v };
}

/** For tests: forget the files read. */
export function _resetStatsCache() {
  memo = null;
}
