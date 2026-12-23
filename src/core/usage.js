// 184: tokens and cost – the line at the bottom of the left column and its sheet (today / 7 days / 30 days, by
// project and by agent). One server-side summary shared by the desktop app (ccs:usage) and `domek serve` (api.usage).
//
// Source: the global copy of every entry, ~/.domek/history/<runId>.json (store.saveRun – deleted entries leave it too).
// What each entry knows:
//   - automations / one-shot runs: costUsd (Claude's total_cost_usd, Hermes' estimated_cost_usd), tokens (Claude's
//     result.usage from 184 on – older Claude runs are read once from the end of their stream, <runId>.jsonl; Hermes /
//     Antigravity / Codex from their result), billing (Claude from its stream, Codex from its sign-in – src/billing.js)
//   - chats: costUsd summed over the turns, tokens + billing from their stream (184)
//   - terminal sessions: tokens from the transcript when the session ends (src/session.js), cost only for Hermes;
//     a Claude terminal session has no cost here – it is shown as "no cost data", never priced from a table
//   - verifier / summary calls of a run (verify.costUsd, recap.costUsd): added to the run's own cost. An entry with only
//     such a cost (a summarised Claude terminal session) still has no cost data of its own: ownCost false, in noCost
// Nothing is guessed: a missing number stays missing (counted in noCost / noTokens), never 0.
//
// Who pays (cost buckets, never summed into one amount):
//   plan    – Claude on a subscription: total_cost_usd is only what the API would charge ("API equivalent");
//             Codex signed in with ChatGPT (no amount – tokens only)
//   api     – billed: an API key / Console login / extra usage / a cloud provider / a token, Hermes' provider cost
//   unknown – a Claude entry from before the billing record (or without the init line)
//
// Windows: whole local days of the server, today included – "today", "7d" and "30d" start at the local midnight 0, 6
// and 29 days ago (246 e3b: the same days the bars of Stats show); an entry counts at finishedAt (when its cost was
// known), a running entry at startedAt. Cache: a small record per file keyed by mtime/size (a file older than 61 days
// is not read at all), the whole summary memoised for CACHE_MS.
import fs from 'node:fs';
import path from 'node:path';
import { homeDir } from './registry.js';
import { runFile } from './store-io.js';
import { isAssistantDir } from '../sessions/assistant-env.js';
import { runOutcome } from './autostate.js';

export const CACHE_MS = 30_000;
const DAY = 24 * 3600e3;
const KEEP_MS = 61 * DAY; // 246 e3: two 30-day windows – Stats compares the last one with the one before
const AGENT_LABEL = { claude: 'Claude Code', hermes: 'Hermes Agent', antigravity: 'Google Antigravity', codex: 'OpenAI Codex' };
export const agentLabel = (a) => AGENT_LABEL[a] || a || 'Agent';
const num = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);

/**
 * Any agent's token record → { input, output, cacheRead } (input = every input token, cache included) | null.
 * Shapes: ours { input, output, cacheRead? } (Claude transcript, Hermes) · Claude's result.usage { input_tokens,
 * output_tokens, cache_read_input_tokens, cache_creation_input_tokens } · Antigravity { input_tokens, output_tokens,
 * thinking_tokens, cache_read_tokens, total_tokens } (thinking counts as output, cache_read is part of input).
 */
export function normalizeTokens(t) {
  if (!t || typeof t !== 'object') return null;
  let input = null;
  let output = null;
  let cacheRead = null;
  if (t.input_tokens != null || t.output_tokens != null) {
    const it = num(t.input_tokens) ?? 0;
    if (t.cache_read_input_tokens != null || t.cache_creation_input_tokens != null) {
      cacheRead = num(t.cache_read_input_tokens) ?? 0;
      input = it + cacheRead + (num(t.cache_creation_input_tokens) ?? 0);
    } else {
      input = it;
      if (num(t.cache_read_tokens) != null) cacheRead = Math.min(num(t.cache_read_tokens), it);
    }
    output = (num(t.output_tokens) ?? 0) + (num(t.thinking_tokens) ?? 0);
  } else if (t.input != null || t.output != null) {
    input = num(t.input) ?? 0;
    output = num(t.output) ?? 0;
    cacheRead = num(t.cacheRead) ?? num(t.cache_read) ?? num(t.cache_read_tokens);
  } else return null;
  if (!input && !output) return null;
  return { input, output, cacheRead };
}

/** Claude's result.usage → the record kept on the entry (run.tokens): { input, output, cacheRead }. */
export const claudeTokens = (usage) => normalizeTokens(usage && typeof usage === 'object' && (usage.input_tokens != null || usage.output_tokens != null) ? usage : null);

/** Sums Claude result events' usage (a chat: one result per turn) → { input, output, cacheRead } | null. */
export function sumResultTokens(events) {
  let s = null;
  for (const e of events || []) {
    if (e?.type !== 'result') continue;
    const t = claudeTokens(e.usage);
    if (!t) continue;
    s = s || { input: 0, output: 0, cacheRead: 0 };
    s.input += t.input;
    s.output += t.output;
    s.cacheRead += t.cacheRead || 0;
  }
  return s;
}

/** The billing record (src/billing.js) → plan | api | unknown. */
export function billingClass(run) {
  const agent = run?.agent || 'claude';
  if (agent === 'hermes') return 'api'; // Hermes' cost is its provider's bill (OpenRouter, an API key …)
  // Codex (187): its billing record from its sign-in at the start of the run (src/billing.js codexBilling) – ChatGPT
  // plan or an API key; its runs report tokens only, so the bucket says who pays even without an amount
  if (agent !== 'claude' && agent !== 'codex') return 'unknown';
  const b = run.billing;
  if (!b || typeof b !== 'object') return 'unknown';
  if (b.overage || b.paid || b.kind === 'api-key' || b.kind === 'cloud' || b.kind === 'token') return 'api';
  if (b.kind === 'subscription') return 'plan';
  return 'unknown';
}

/** An older Claude run without run.tokens: the usage of the last result event in its stream (read once). */
function streamTokens(run) {
  if (!run.project || typeof run.id !== 'string') return null;
  let fd;
  try {
    const p = runFile(run.project, run.id, 'jsonl');
    fd = fs.openSync(p, 'r');
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, 256 * 1024);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    const lines = buf.toString('utf8').split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i].includes('"result"')) continue;
      try {
        const ev = JSON.parse(lines[i]);
        if (ev.type === 'result') return claudeTokens(ev.usage);
      } catch {}
    }
  } catch {
  } finally {
    if (fd != null) fs.closeSync(fd);
  }
  return null;
}

/**
 * One history entry → its usage record | null (nothing to count: a shell, an empty entry).
 * { at, project, agent, kind, tokens, cost, ownCost, billing, open } – ownCost: the work itself reported a cost (cost may
 * be the summary's or the verifier's alone)
 */
export function runUsage(run, { readStreams = true } = {}) {
  if (!run || typeof run !== 'object') return null;
  const agent = run.agent || 'claude';
  if (agent === 'shell') return null;
  const kind = run.kind === 'session' ? (run.mode === 'chat' ? 'chat' : 'session') : 'task';
  let tokens = normalizeTokens(run.tokens);
  if (!tokens && readStreams && agent === 'claude' && kind === 'task' && run.finishedAt) tokens = streamTokens(run);
  const parts = [run.costUsd, run.verify?.costUsd, run.recap?.costUsd].map(num).filter((v) => v != null);
  const cost = parts.length ? parts.reduce((a, b) => a + b, 0) : null;
  const open = run.status === 'running' && !run.finishedAt;
  const at = Date.parse(run.finishedAt || run.startedAt || '');
  if (!Number.isFinite(at)) return null;
  // 246: the facts Stats needs (src/core/stats.js) – kept in the same per-file cache
  const start = Date.parse(run.startedAt || '');
  const end = Date.parse(run.finishedAt || '');
  return {
    at,
    project: typeof run.project === 'string' ? run.project : null,
    agent,
    kind,
    tokens,
    cost,
    ownCost: num(run.costUsd) != null,
    billing: billingClass(run),
    open,
    id: typeof run.id === 'string' ? run.id : null,
    name: typeof run.name === 'string' ? run.name.slice(0, 120) : null,
    scheduleId: typeof run.scheduleId === 'string' ? run.scheduleId : null,
    outcome: kind === 'task' ? runOutcome(run) : null,
    start: Number.isFinite(start) ? start : null,
    end: Number.isFinite(end) ? end : null,
    // its conversations (the ones before a /clear too) – where Stats finds the working time (src/sessions/work-time.js)
    sessions: [...new Set([...(Array.isArray(run.sessionIds) ? run.sessionIds : []), run.sessionId])].filter((x) => typeof x === 'string' && x),
  };
}

const emptyCost = () => ({ plan: 0, api: 0, unknown: 0 });
const emptyGroup = (key, label) => ({ key, label, entries: 0, tokens: { input: 0, output: 0, cacheRead: 0 }, cost: emptyCost(), noCost: 0, noTokens: 0 });
export const projectLabel = (dir) => (!dir ? 'Unknown project' : isAssistantDir(dir) ? 'Inbox' : path.basename(dir) || dir);
const round = (v) => Math.round(v * 1e6) / 1e6;

function addTo(g, r) {
  g.entries++;
  if (r.tokens) {
    g.tokens.input += r.tokens.input;
    g.tokens.output += r.tokens.output;
    g.tokens.cacheRead += r.tokens.cacheRead || 0;
  } else g.noTokens++;
  if (r.cost != null) g.cost[r.billing] += r.cost;
  if (!r.ownCost) g.noCost++;
}
function finish(g) {
  for (const k of Object.keys(g.cost)) g.cost[k] = round(g.cost[k]);
  return g;
}
const weight = (g) => g.cost.plan + g.cost.api + g.cost.unknown + (g.tokens.input + g.tokens.output) / 1e9;

/** Usage records → one window's totals with the split by project and by agent. */
export function aggregate(records, since) {
  const all = emptyGroup('all', 'All');
  const byProject = new Map();
  const byAgent = new Map();
  let open = 0;
  for (const r of records) {
    if (!r || r.at < since) continue;
    // a session still open has no tokens / cost yet – counted once it ends (not as "no data")
    if (r.open && !r.tokens && r.cost == null) {
      open++;
      continue;
    }
    addTo(all, r);
    const pk = r.project || '';
    if (!byProject.has(pk)) byProject.set(pk, emptyGroup(pk, projectLabel(r.project)));
    addTo(byProject.get(pk), r);
    if (!byAgent.has(r.agent)) byAgent.set(r.agent, emptyGroup(r.agent, agentLabel(r.agent)));
    addTo(byAgent.get(r.agent), r);
  }
  const sorted = (m) => [...m.values()].map(finish).sort((a, b) => weight(b) - weight(a) || a.label.localeCompare(b.label));
  return { ...finish(all), open, byProject: sorted(byProject), byAgent: sorted(byAgent) };
}

/** Local midnight of the day `back` days before `now` (the server's time zone; 0 = today). */
export function startOfDay(now, back = 0) {
  const d = new Date(now);
  d.setDate(d.getDate() - back);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/** Usage records → { today, d7, d30 }. */
export function summarize(records, now = new Date()) {
  return { today: aggregate(records, startOfDay(now)), d7: aggregate(records, startOfDay(now, 6)), d30: aggregate(records, startOfDay(now, 29)) };
}

// ---------- reading ~/.domek/history with a per-file cache ----------
const files = new Map(); // path → { mtimeMs, size, rec }
let memo = null; // { home, at, value }

/** Every usage record of the last 61 days. info.olderAt = the last write of the oldest file left out as older (ms). */
export function readRecords(now, info = {}) {
  const dir = path.join(homeDir(), 'history');
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
  } catch {
    return [];
  }
  const seen = new Set();
  const out = [];
  const oldest = now - KEEP_MS;
  for (const f of names) {
    const p = path.join(dir, f);
    seen.add(p);
    let st;
    try {
      st = fs.statSync(p);
    } catch {
      continue;
    }
    // the file is written whenever the entry changes – one untouched for 61 days cannot fall in any window
    if (st.mtimeMs < oldest) {
      files.delete(p);
      info.olderAt = Math.min(info.olderAt ?? Infinity, st.mtimeMs);
      continue;
    }
    let c = files.get(p);
    if (!c || c.mtimeMs !== st.mtimeMs || c.size !== st.size) {
      let run = null;
      try {
        run = JSON.parse(fs.readFileSync(p, 'utf8'));
      } catch {}
      if (run && typeof run === 'object') run.id = path.basename(f, '.json');
      c = { mtimeMs: st.mtimeMs, size: st.size, rec: runUsage(run) };
      files.set(p, c);
    }
    if (c.rec) out.push(c.rec);
  }
  for (const p of files.keys()) if (!seen.has(p)) files.delete(p);
  return out;
}

/**
 * The summary the page shows: { ok, generatedAt, timeZone, today, d7, d30 }. Memoised for CACHE_MS (fresh: true
 * reads again – the sheet's Refresh); a change of the home folder (tests) starts over.
 */
export function usageView({ now = new Date(), fresh = false } = {}) {
  const home = homeDir();
  const t = now.getTime();
  if (!fresh && memo && memo.home === home && t - memo.at < CACHE_MS && t >= memo.at) return memo.value;
  const records = readRecords(t);
  const value = { ok: true, generatedAt: now.toISOString(), timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || null, ...summarize(records, now) };
  memo = { home, at: t, value };
  return value;
}

/** For tests: forget the caches. */
export function _resetUsageCache() {
  files.clear();
  memo = null;
}
