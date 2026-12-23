// 242: ONE generator of the summaries "what happened / what waits" – the catch-up's "What's going on" (071), the
// Assistant's pings (210) and the sessions left alone (228) all go through here; the project journal (048) shares the
// prompt, the redaction, the result and the ledger – only its call is its own (journal.js: a detached process that
// outlives the app, --json-schema or Hermes), so it takes no slot and no cache here. One place for:
//   · the prompt: SUMMARY_SYSTEM (common rules + one JSON shape) and a TASK line per kind at the top of the input;
//   · the input: conversationText (the end of a conversation, tools folded) and redactInput – secrets are taken out of
//     EVERY line right before the call (the catch-up and a ping's last message went unredacted before);
//   · the call: cheapModelJson (`claude -p`, no tools, no session saved, a cost cap per call, a time limit) with the
//     kind's model / cap / limit – the same as before the merge (PROFILES), no new costs;
//   · at most MAX_PARALLEL calls at once in a process (each kind its own lower cap; a click on Summarize goes first);
//   · one daily ledger (summaries-budget.json in the Assistant's data folder): calls and their cost per kind and day; a
//     kind with dailyMax (stale: 20) gets no call over it. The old stale/budget.json ({day, count}) is read and kept
//     written, so an older host running next to this one counts the same day;
//   · a cache: the same input (by its signature) is never asked twice in a process (per caller function – tests);
//   · one result: normalizeSummary → { by: 'model', text, summary, did, stopped, asks, recommendation, why, reply,
//     replies } (a plain-text answer is its text; + title, points when the answer has them – the journal). No Claude
//     Code / an error / the limit → the caller's fallback from the facts (its own builder), the error says why (code
//     'daily-limit' for the limit).
// A leaf module: no appdata / catchup imports (stale.js and pings.js are imported by hosts that catchup.js imports).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { dataPath } from '../core/store-io.js';
import { privateDir } from '../core/registry.js';
import { assistantRaw } from '../sessions/assistant-env.js';
import { cheapModelJson } from '../sessions/assistant-model.js';
import { envVar } from '../core/brand.js';
import { redact } from './ntfy.js';

export const KINDS = ['catchup', 'ping', 'stale', 'journal'];
/** Each kind's call – as before 242 (model null: the global journalModel, haiku by default). */
export const PROFILES = Object.freeze({
  // a click (Summarize): its own two slots, never behind background summaries; a plain-text answer is its summary
  catchup: Object.freeze({ model: 'haiku', budgetUsd: 0.05, parallel: 2, ownSlots: true, allowText: true, dailyMax: null, timeoutEnv: 'CATCHUP_TIMEOUT_MS', env: { DOMEK_CATCHUP: '1' }, priority: 0 }),
  ping: Object.freeze({ model: null, budgetUsd: 0.05, parallel: 2, dailyMax: null, priority: 1 }),
  stale: Object.freeze({ model: 'sonnet', budgetUsd: 0.3, parallel: 1, dailyMax: 20, priority: 2 }),
  // the journal's own detached call (journal.js journalArgs reads these) – only counted in the ledger here
  journal: Object.freeze({ model: 'haiku', budgetUsd: 0.1, parallel: 1, dailyMax: null, priority: 3 }),
});
export const MAX_PARALLEL = 2; // background summaries (pings, stale) at once in one process; the catch-up has its own
const CACHE_MAX = 300;
const DAYS_KEPT = 14;

const oneLine = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const dayOf = (t) => new Date(t).toISOString().slice(0, 10);

// ---------- the prompt ----------

export const SUMMARY_SYSTEM = `You help a developer who runs many coding-agent sessions (Claude Code, Hermes Agent, Antigravity) at once and loses track of them. You get facts about one session and, when there is one, the end of its real conversation – or what happened in a whole project in a period. The first line (TASK) says what this summary is for and which fields to fill.
Read it carefully and be exact: name the real files, features, commands, numbers and decisions. Never invent anything that is not in the material; if something is unclear, say so.
Answer with ONE JSON object and nothing else:
{"summary": "1–3 short sentences for a quick look", "did": "1–2 sentences: what was being worked on and what got done", "stopped": "1 sentence: where it stopped – the last thing the agent did or said", "asks": "what exactly the agent asks or waits for, with the options it gave; \\"\\" if nothing", "recommendation": "reply" | "close" | "leave" | "", "why": "one sentence: why", "reply": "only for reply: an answer the user could send as it is (short, concrete); otherwise \\"\\"", "replies": ["…"], "title": "a headline", "points": ["…"]}
Fill only the fields the TASK asks for; leave the others "" (replies, points: []).
recommendation: reply – the agent needs an answer or a decision to go on; close – the work is done (or given up) and nothing is pending, closing loses nothing; leave – something still matters (unfinished, not verified) but no answer is needed now.
Write in the language the user used in the conversation (e.g. Polish); if unsure, the language of the agent's message, else English. Plain text, no markdown, no greeting. Use no tools.`;

/** The TASK line of each kind (the first line of its input). */
export const TASKS = Object.freeze({
  catchup: 'TASK: the user lost track of this session. "summary": 2–3 short sentences – what the agent is working on, what it did or found last, and whether it now waits for the user and for what. Concrete (files, commands, results), no lists.',
  ping: (wantReplies) =>
    `TASK: an agent is waiting for the user. "summary": 1–2 short sentences that tell the user what it wants (who, what, why it matters). ${wantReplies ? '"replies": up to 3 short, different answers the user might send (each under 80 characters, a real answer to the question, e.g. a decision).' : '"replies": [] (none).'}`,
  stale: 'TASK: this session has been left alone for a long time – the agent waits for the user, or it finished and the session just stays open. Fill "did", "stopped", "asks", "recommendation", "why", "reply" (only for reply) and "summary" (one sentence).',
  journal:
    'TASK: write the next entry of a software project\'s journal – what happened in this period, from conversations with coding agents (their summaries or shortened excerpts), runs of scheduled automations and git commits. Fill only "title", "summary" and "points". "title": a headline of at most 10 words – the main thing of the period. "summary": 1–3 sentences – what was worked on and what came out of it (results, decisions, problems). "points": 0–6 short items – concrete things done, decided, broken or left open; no item that only repeats the title. Write about the project, not about the agents ("Added the login form", not "Claude added the login form"). Do not repeat what the previous entry already says. If the language of the user is unclear, use the language of the previous entry.',
});

// ---------- the input ----------

// a file path (a/b/242-some-file.md): ntfy.js's rule for long tokens with a digit would eat it whole – a path whose
// every word (between / - _ .) is shorter than such a token is kept as it is (a secret has long random runs)
const PATH_RE = /(?:[\w.-]+\/)+[\w.-]+/g;
const keepPath = (p) => p.split(/[/._-]/).every((s) => s.length < 24);

/** Secrets out of every line (ntfy.js redact works on one line – the lines are kept; file paths are kept). */
export function redactInput(text) {
  return String(text ?? '')
    .split('\n')
    .map((l) => {
      if (!l.trim()) return '';
      const kept = [];
      const masked = l.replace(PATH_RE, (p) => (keepPath(p) ? `\u0001${kept.push(p) - 1}\u0001` : p));
      return redact(masked).replace(/\u0001(\d+)\u0001/g, (_, i) => kept[Number(i)] ?? '');
    })
    .join('\n');
}
/** One line of text without secrets (redact's one-line form, file paths kept). */
export const redactLine = (text) => redactInput(oneLine(text));

/**
 * The end of a conversation for the model: user and agent texts (the tail of a long answer – the question is at its
 * end), runs of tool calls folded, failed turns, secrets redacted, at most maxInput characters (the oldest cut).
 * opts: maxEntries 30, maxInput 16000, userMax 1500, agentMax 2000, lastAgentMax 5000, toolsShown 2.
 */
export function conversationText(entries = [], { maxEntries = 30, maxInput = 16_000, userMax = 1500, agentMax = 2000, lastAgentMax = 5000, toolsShown = 2 } = {}) {
  const list = (Array.isArray(entries) ? entries : []).slice(-maxEntries);
  const lastA = list.findLastIndex((e) => e?.role === 'assistant' && oneLine(e.text));
  const lines = [];
  let tools = 0;
  const flush = () => {
    if (tools > toolsShown) lines.push(`(+${tools - toolsShown} more tool calls)`);
    tools = 0;
  };
  list.forEach((e, i) => {
    if (!e) return;
    if (e.type === 'tool') {
      if (++tools <= toolsShown) lines.push(`TOOL ${e.name || 'tool'}${e.summary ? ` ${clip(redactLine(e.summary), 160)}` : ''}${e.ok === false ? ' (failed)' : ''}`);
      return;
    }
    flush();
    const text = redactLine(e.text || '');
    if (e.role === 'user' && text) lines.push(`USER: ${clip(text, userMax)}`);
    else if (e.role === 'assistant' && text) {
      const max = i === lastA ? lastAgentMax : agentMax;
      lines.push(`AGENT: ${text.length > max ? `…${text.slice(-max)}` : text}`);
    } else if (e.type === 'result' && e.ok === false) lines.push(`TURN FAILED: ${clip(redactLine(e.error || ''), 200)}`);
  });
  flush();
  const body = lines.join('\n');
  return body.length > maxInput ? `…\n${body.slice(-maxInput)}` : body;
}

/** One input: the kind's TASK, the facts (lines; null skipped), the conversation (if any). */
export function summaryInput(task, facts = [], conversation = null, { heading = 'CONVERSATION (oldest first, latest last):' } = {}) {
  const lines = [task, ...facts.filter((x) => x != null)];
  if (conversation != null) lines.push('', heading, conversation || '(the conversation could not be read)');
  return lines.join('\n');
}

export const inputSig = (kind, input) => crypto.createHash('sha1').update(`${kind}\n${input}`).digest('hex').slice(0, 16);

// ---------- the result ----------

const REC = new Set(['reply', 'close', 'leave']);
/**
 * A model's answer (JSON object, or { text } for a plain-text one) → the one shape, or null when nothing usable.
 * title and points (the journal's fields) are there only when the answer has them. summaryMax: the summary's length.
 */
export function normalizeSummary(r, { summaryMax = 900 } = {}) {
  if (!r || typeof r !== 'object') return null;
  const f = (k, n) => clip(oneLine(typeof r[k] === 'string' ? r[k] : ''), n);
  const out = {
    by: 'model',
    summary: f('summary', summaryMax) || f('text', summaryMax),
    did: f('did', 600),
    stopped: f('stopped', 400),
    asks: f('asks', 600),
    recommendation: REC.has(r.recommendation) ? r.recommendation : null,
    why: f('why', 300),
    reply: f('reply', 1000),
    replies: [],
  };
  if (out.recommendation !== 'reply') out.reply = '';
  if (Array.isArray(r.replies)) {
    const seen = new Set();
    for (const x of r.replies) {
      const s = clip(oneLine(x), 200);
      if (!s || seen.has(s.toLowerCase())) continue;
      seen.add(s.toLowerCase());
      out.replies.push(s);
    }
  }
  const title = f('title', 120);
  if (title) out.title = title;
  const points = (Array.isArray(r.points) ? r.points : []).map((p) => clip(oneLine(p), 300)).filter(Boolean).slice(0, 6);
  if (points.length) out.points = points;
  if (!out.summary && !out.did && !out.stopped && !out.asks && !title) return null;
  // the one sentence for a glance: the model's summary, else what it did and where it stopped (the stale cards' text)
  out.text = out.summary || [out.did, out.stopped].filter(Boolean).join(' ') || out.asks || title;
  return out;
}

// ---------- the daily ledger ----------

/** The ledger file (shared by the app and `domek serve`). */
export const ledgerPath = () => path.join(dataPath(assistantRaw()), 'summaries-budget.json');
const legacyStalePath = () => path.join(dataPath(assistantRaw()), 'stale', 'budget.json');
const readJsonFile = (f) => {
  try {
    const v = JSON.parse(fs.readFileSync(f, 'utf8'));
    return v && typeof v === 'object' ? v : null;
  } catch {
    return null;
  }
};
function writeJsonFile(f, v) {
  privateDir(path.dirname(f));
  const tmp = `${f}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(v), { mode: 0o600 });
  fs.renameSync(tmp, f);
}

/**
 * The ledger: { days: { 'YYYY-MM-DD': { kind: { calls, usd } } } } (DAYS_KEPT days). opts.file / opts.legacyFile:
 * tests and a stale folder of its own. The stale count of a day is at least the old stale/budget.json's.
 */
export function readLedger({ file = ledgerPath(), legacyFile = legacyStalePath() } = {}) {
  const l = readJsonFile(file) || {};
  const days = l.days && typeof l.days === 'object' ? l.days : {};
  const old = legacyFile ? readJsonFile(legacyFile) : null;
  if (old?.day && Number(old.count) > 0) {
    const d = (days[old.day] ||= {});
    const s = (d.stale ||= { calls: 0, usd: 0 });
    s.calls = Math.max(Number(s.calls) || 0, Number(old.count) || 0);
  }
  return { days };
}

/** Calls of a kind today (the limit's count). */
export function usedToday(kind, t = Date.now(), opts = {}) {
  return Number(readLedger(opts).days[dayOf(t)]?.[kind]?.calls) || 0;
}

/**
 * Count one call of a kind (before the call – a failure counts too, as the stale limit always did). max: the day's cap
 * (null: none). → false when the cap is reached (nothing written).
 */
export function takeCall(kind, t = Date.now(), { max = PROFILES[kind]?.dailyMax ?? null, ...opts } = {}) {
  const file = opts.file || ledgerPath();
  const legacyFile = opts.legacyFile === undefined ? legacyStalePath() : opts.legacyFile;
  const l = readLedger({ file, legacyFile });
  const day = dayOf(t);
  const d = (l.days[day] ||= {});
  const k = (d[kind] ||= { calls: 0, usd: 0 });
  if (max != null && (Number(k.calls) || 0) >= max) return false;
  k.calls = (Number(k.calls) || 0) + 1;
  for (const x of Object.keys(l.days).sort().slice(0, -DAYS_KEPT)) delete l.days[x];
  writeJsonFile(file, { days: l.days });
  // an older host (stale.js before 242) reads only its own file: keep it counting the same day
  if (kind === 'stale' && legacyFile) {
    try {
      writeJsonFile(legacyFile, { day, count: k.calls });
    } catch {}
  }
  return true;
}

/** Add a call's cost (USD) to the day's ledger (the cost cap when the agent did not say). Never throws. */
export function recordCost(kind, usd, t = Date.now(), opts = {}) {
  try {
    const v = Number(usd);
    if (!Number.isFinite(v) || v <= 0) return;
    const file = opts.file || ledgerPath();
    const l = readLedger({ file, legacyFile: null });
    const k = ((l.days[dayOf(t)] ||= {})[kind] ||= { calls: 0, usd: 0 });
    k.usd = Math.round(((Number(k.usd) || 0) + v) * 1e6) / 1e6;
    writeJsonFile(file, { days: l.days });
  } catch {}
}

/** The ledger for Diagnostics / statistics: [{ day, kinds: { kind: { calls, usd } }, calls, usd }] newest first. */
export function summaryUsage(opts = {}) {
  const { days } = readLedger(opts);
  return Object.keys(days)
    .sort()
    .reverse()
    .map((day) => {
      const kinds = days[day] || {};
      const calls = Object.values(kinds).reduce((a, k) => a + (Number(k?.calls) || 0), 0);
      const usd = Math.round(Object.values(kinds).reduce((a, k) => a + (Number(k?.usd) || 0), 0) * 1e6) / 1e6;
      return { day, kinds, calls, usd };
    });
}

// ---------- calls at once ----------

const waiting = []; // { kind, run, priority }
const runningBy = new Map(); // kind → count
let runningAll = 0;
function pump() {
  for (;;) {
    let best = -1;
    for (let i = 0; i < waiting.length; i++) {
      const w = waiting[i];
      const own = !!PROFILES[w.kind]?.ownSlots;
      if (!own && runningAll >= MAX_PARALLEL) continue;
      if ((runningBy.get(w.kind) || 0) >= (PROFILES[w.kind]?.parallel || 1)) continue;
      if (best < 0 || w.priority < waiting[best].priority) best = i;
    }
    if (best < 0) return;
    const [w] = waiting.splice(best, 1);
    const own = !!PROFILES[w.kind]?.ownSlots;
    if (!own) runningAll++;
    runningBy.set(w.kind, (runningBy.get(w.kind) || 0) + 1);
    Promise.resolve()
      .then(w.run)
      .finally(() => {
        if (!own) runningAll--;
        runningBy.set(w.kind, (runningBy.get(w.kind) || 0) - 1);
        pump();
      });
  }
}
/** Run fn when a slot of its kind is free. → fn's promise */
export function limited(kind, fn) {
  return new Promise((ok, no) => {
    waiting.push({ kind, priority: PROFILES[kind]?.priority ?? 9, run: () => Promise.resolve().then(fn).then(ok, no) });
    pump();
  });
}

// ---------- the cache ----------

const caches = new WeakMap(); // the caller function → Map(sig → normalized summary)
const cacheOf = (fn) => {
  let m = caches.get(fn);
  if (!m) caches.set(fn, (m = new Map()));
  return m;
};

// ---------- the call ----------

const modelOf = (kind, override) => override || PROFILES[kind]?.model || undefined;
const timeoutOf = (kind) => {
  const e = PROFILES[kind]?.timeoutEnv;
  const v = e ? Number(envVar(e)) : NaN;
  return Number.isFinite(v) && v > 0 ? v : null;
};

/**
 * Summarize one input of a kind. opts:
 *   call(input, { system, model, budgetUsd, cwd, … }) → the answer (default cheapModelJson; tests inject their own)
 *   cwd, model / command (overrides), now, dailyMax (default the kind's), ledger: { file, legacyFile } (tests)
 * → normalized summary (+ sig, cached) · throws: no model, an error, nothing usable, the daily limit (code 'daily-limit')
 */
export async function summarize(kind, input, { call = cheapModelJson, cwd = process.cwd(), model = null, command = null, now = Date.now, dailyMax, ledger = {}, shouldCall = null } = {}) {
  const p = PROFILES[kind];
  if (!p) throw new Error(`unknown summary kind: ${kind}`);
  const safe = redactInput(input);
  const sig = inputSig(kind, safe);
  const cache = cacheOf(call);
  if (cache.has(sig)) return { ...cache.get(sig), sig, cached: true };
  return limited(kind, async () => {
    if (cache.has(sig)) return { ...cache.get(sig), sig, cached: true };
    // still wanted now that its slot is free (answered / closed while queued: no call, nothing counted)
    if (shouldCall && !shouldCall()) {
      const e = new Error('no longer needed');
      e.code = 'skipped';
      throw e;
    }
    const t = now();
    if (!takeCall(kind, t, { ...ledger, max: dailyMax === undefined ? p.dailyMax : dailyMax })) {
      const e = new Error('the daily limit of summaries is reached');
      e.code = 'daily-limit';
      throw e;
    }
    let cost = null;
    const raw = await call(safe, {
      system: SUMMARY_SYSTEM,
      model: modelOf(kind, model),
      budgetUsd: p.budgetUsd,
      cwd,
      ...(p.allowText ? { allowText: true } : {}),
      ...(command ? { command } : {}),
      ...(timeoutOf(kind) ? { timeoutMs: timeoutOf(kind) } : {}),
      ...(p.env ? { env: p.env } : {}),
      onResult: (res) => (cost = res?.total_cost_usd),
    });
    recordCost(kind, Number.isFinite(cost) ? cost : call === cheapModelJson ? p.budgetUsd : 0, t, ledger);
    const s = normalizeSummary(raw);
    if (!s) throw new Error('the model gave no usable summary');
    cache.set(sig, s);
    if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
    return { ...s, sig };
  });
}

/** Tests: forget the caches of the default caller. */
export function _resetSummaries() {
  caches.delete(cheapModelJson);
}
