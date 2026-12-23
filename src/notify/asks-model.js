// 237 e1b: the second line of "does the last message of a turn ask the user something?" – a small model (Claude
// haiku, `claude -p`, cheapModelJson) for a live Claude Code session whose last message the heuristic (src/mcp/asks.js)
// reads as "asks nothing". Hermes / Antigravity: only the heuristic.
//   - the text: the end of the message (last TAIL_CHARS characters); the cache key is its hash – one call per turn,
//     never again for the same text (also after a restart: the cache is on disk)
//   - a failed call (no Claude Code, a timeout, an answer that is not JSON) counts as "asks nothing" and is cached too –
//     never retried every poll; the heuristic's "no" stands
//   - at most MAX_PARALLEL calls at a time; a turn that finds no free slot is asked on a later poll
//   - 239: never for a turn older than a day (askMaxAgeMs) and, after a restart, for at most BOOT_CALLS turns that
//     ended before it (src/sessions/terminal.js) – the rest use only answers cached before
//   - off: ~/.domek/config.json "asksModel": false or DOMEK_NO_ASKS_MODEL=1; under `node --test` off unless
//     DOMEK_ASKS_MODEL=1 (a test never reaches a real claude by accident)
// File: ~/.domek/asks-model.json – { v, entries: { <hash>: { asks, question?, error?, at } }, stats } (no message
// text in it). stats: calls, errors and cost (USD) – today and in total – for Settings → Diagnostics.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { homeDir } from '../core/registry.js';
import { asksModelSetting } from '../core/config.js';
import { envVar } from '../core/brand.js';
import { cheapModelJson } from '../sessions/assistant-model.js';
import { asksUser } from '../mcp/asks.js';
import { askMaxAgeMs } from './inbox-wait.js';

export const TAIL_CHARS = 1500;
export const MAX_PARALLEL = 2;
export const MAX_ENTRIES = 400;
export const BUDGET_USD = 0.05;
/** 239: new calls a host makes for turns that ended before it took their sessions over (a restart). */
export const BOOT_CALLS = 3;
/** Always haiku (task 237: cheap and quick) – not journalModel, which a user may set to a big model. */
export const ASKS_MODEL = 'haiku';

export const ASKS_MODEL_SYSTEM = [
  'You read the end of a message an AI coding agent wrote to its user at the end of its turn.',
  'Decide whether the agent now WAITS for the user: a decision, a confirmation, a choice between options or data it needs before it goes on.',
  'A report, a summary, a plan it will carry out anyway, a rhetorical question, or a polite offer that needs no answer ("let me know if you need anything") is NOT waiting.',
  'When in doubt: not waiting.',
  'Answer with JSON only: {"asks": true|false, "kind": "decision"|"question"|"none", "question": "<one short sentence, in the language of the message, saying what the agent asks the user; empty when asks is false>"}',
].join('\n');

/** The model is allowed: the global switch, the env switch, and never by accident in a test. */
export function asksModelEnabled(env = process.env) {
  if (envVar('NO_ASKS_MODEL', env) === '1') return false;
  const on = envVar('ASKS_MODEL', env);
  if (on === '0') return false;
  if (env.NODE_TEST_CONTEXT && on !== '1') return false;
  return asksModelSetting();
}

export const asksModelFile = () => path.join(homeDir(), 'asks-model.json');
export const tailOf = (text) => String(text || '').trim().slice(-TAIL_CHARS);
export const hashOf = (text) => crypto.createHash('sha256').update(tailOf(text)).digest('hex').slice(0, 32);
const today = (t = Date.now()) => new Date(t).toISOString().slice(0, 10);

function readFile(file) {
  try {
    const o = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (o && typeof o === 'object' && o.entries && typeof o.entries === 'object') return o;
  } catch {}
  return { v: 1, entries: {}, stats: {} };
}
function writeFile(file, obj) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(obj), { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch {}
}

/** The classifier's numbers for Diagnostics: { enabled, today: { calls, errors, costUsd }, total: {…}, cached }. */
export function asksModelStats({ file = asksModelFile(), now = Date.now() } = {}) {
  const o = readFile(file);
  const s = o.stats || {};
  const zero = { calls: 0, errors: 0, costUsd: 0 };
  return { enabled: asksModelEnabled(), today: s.day === today(now) ? { ...zero, ...s.today } : zero, total: { ...zero, ...s.total }, cached: Object.keys(o.entries).length };
}

/** One call: text → { asks, question, costUsd }. Rejects on any failure. */
export async function classifyWithModel(text, { model = ASKS_MODEL } = {}) {
  let costUsd = 0;
  let obj;
  try {
    obj = await cheapModelJson(`End of the agent's message:\n"""\n${tailOf(text)}\n"""`, {
      system: ASKS_MODEL_SYSTEM,
      budgetUsd: BUDGET_USD,
      model,
      onResult: (res) => {
        const c = Number(res?.total_cost_usd ?? res?.cost_usd);
        if (Number.isFinite(c) && c >= 0) costUsd = c;
      },
    });
  } catch (e) {
    throw Object.assign(e instanceof Error ? e : new Error(String(e)), { costUsd }); // a failed call may still cost
  }
  if (typeof obj.asks !== 'boolean') throw Object.assign(new Error('the model answered without "asks"'), { costUsd });
  const question = obj.asks && typeof obj.question === 'string' ? obj.question.replace(/\s+/g, ' ').trim().slice(0, 300) : '';
  return { asks: obj.asks, question, costUsd };
}

/**
 * 239: which turns from before a restart the model may look at – the `n` newest of the adopted sessions' old turns
 * (younger than askMaxAgeMs, the heuristic says "no"), ranked again at most every `everyMs`. list() → [{ id, bootAt,
 * turn: { at, text } | null }]. allow(id, at, now) → true for a turn let in (it stays let in).
 */
export function createBootGate(list, { n = BOOT_CALLS, everyMs = 30_000 } = {}) {
  const asked = new Set();
  let rank = { at: -Infinity, keys: [] };
  const newest = (now) => {
    if (now - rank.at < everyMs) return rank.keys;
    const old = [];
    for (const x of list()) {
      const t = x?.turn;
      if (t?.text && t.at < x.bootAt && now - t.at < askMaxAgeMs() && !asksUser(t.text)) old.push({ k: `${x.id}@${t.at}`, at: t.at });
    }
    rank = { at: now, keys: old.sort((a, b) => b.at - a.at).map((o) => o.k) };
    return rank.keys;
  };
  function allow(id, at, now = Date.now()) {
    const k = `${id}@${at}`;
    if (!asked.has(k) && asked.size < n && newest(now).filter((x) => !asked.has(x)).slice(0, n - asked.size).includes(k)) asked.add(k);
    return asked.has(k);
  }
  return { allow };
}

/**
 * createAsksModel({ classify, enabled, file, maxParallel, now }) → { lookup(text), pending(), stats() }.
 * lookup(text): the cached answer – { asks, question } – or null (not known yet: a call starts when a slot is free;
 * onChange() runs when its answer is in). classify(text) → Promise<{ asks, question, costUsd }> (tests inject it).
 */
export function createAsksModel({ classify = classifyWithModel, enabled = asksModelEnabled, file = asksModelFile, maxParallel = MAX_PARALLEL, now = () => Date.now(), onChange = null } = {}) {
  const inFlight = new Set();
  const mem = new Map(); // hash → entry (what this process knows; the file is read when a hash is not here)
  const where = () => (typeof file === 'function' ? file() : file);

  function remember(hash, entry, costUsd, failed) {
    if (mem.size > MAX_ENTRIES * 2) mem.clear();
    mem.set(hash, entry);
    const f = where();
    const o = readFile(f);
    o.entries[hash] = entry;
    const keys = Object.keys(o.entries);
    if (keys.length > MAX_ENTRIES) {
      keys.sort((a, b) => (o.entries[a].at || 0) - (o.entries[b].at || 0));
      for (const k of keys.slice(0, keys.length - MAX_ENTRIES)) delete o.entries[k];
    }
    const t = now();
    const s = o.stats && typeof o.stats === 'object' ? o.stats : {};
    if (s.day !== today(t)) Object.assign(s, { day: today(t), today: { calls: 0, errors: 0, costUsd: 0 } });
    s.total = s.total || { calls: 0, errors: 0, costUsd: 0 };
    for (const b of [s.today, s.total]) {
      b.calls = (b.calls || 0) + 1;
      if (failed) b.errors = (b.errors || 0) + 1;
      b.costUsd = Math.round(((b.costUsd || 0) + (costUsd || 0)) * 1e6) / 1e6;
    }
    o.stats = s;
    writeFile(f, o);
  }

  /** cachedOnly (239): only an answer known already (memory / the file) – no new call (an old turn, a restart). */
  function lookup(text, { cachedOnly = false } = {}) {
    if (!tailOf(text)) return null;
    const hash = hashOf(text);
    const known = (e) => ({ asks: e.asks === true, question: e.question || '' });
    if (mem.has(hash)) return known(mem.get(hash));
    // called on every poll: the cheap checks first, the file only for a text this process does not know yet
    if (inFlight.has(hash)) return null;
    let on = false;
    try {
      on = enabled();
    } catch {}
    if (!on) return null;
    const e = readFile(where()).entries[hash]; // another host (the app / serve) may have asked already
    if (e) {
      mem.set(hash, e);
      return known(e);
    }
    if (cachedOnly || inFlight.size >= maxParallel) return null;
    inFlight.add(hash);
    Promise.resolve()
      .then(() => classify(text))
      .then(
        (r) => remember(hash, { asks: r?.asks === true, ...(r?.asks && r.question ? { question: String(r.question).slice(0, 300) } : {}), at: now() }, Number(r?.costUsd) || 0, false),
        (err) => remember(hash, { asks: false, error: true, at: now() }, Number(err?.costUsd) || 0, true),
      )
      .catch(() => {})
      .finally(() => {
        inFlight.delete(hash);
        try {
          onChange?.();
        } catch {}
      });
    return null;
  }
  return { lookup, pending: () => inFlight.size, stats: () => asksModelStats({ file: where(), now: now() }) };
}
