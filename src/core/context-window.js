// 211: how full a conversation's context window is ("ctx 22%" in the head of every chat).
//
// What is in the context = the input of the model's newest answer: input_tokens + cache_read_input_tokens +
// cache_creation_input_tokens of its usage (the output becomes input only on the next call). A compaction (077)
// starts it again: until the next answer there is no number. Sub-agents (sidechain / parent_tool_use_id) and
// Claude Code's synthetic answers (model "<synthetic>", all zeros) never count.
//
// The window, in this order (nothing priced from a table; an assumption is marked as one):
//   1. the window Claude itself reports – result.modelUsage[model].contextWindow of a `claude -p` chat; every one
//      seen is remembered per exact model name (<home>/context-windows.json; "x[1m]" never teaches "x"), so a
//      terminal session of the same model knows it (marked `learned` – reported for the model, not for this session)
//   2. a "[1m]" model (opus[1m], claude-…[1m]) → 1M
//   3. more used than 200k → the window must be 1M
//   4. otherwise 200k, marked `assumed`
// Hermes / Codex: no indicator (their usage is summed per turn, not the input of the newest call). Antigravity gives
// input_tokens per step, but nothing says its model's window – no indicator rather than a guessed window.
import fs from 'node:fs';
import path from 'node:path';
import { homeDir } from './registry.js';

export const CTX_DEFAULT = 200_000;
export const CTX_1M = 1_000_000;
const num = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0);
const baseModel = (m) => String(m || '').replace(/\[1m\]$/i, '').trim();

const learned = { file: null, map: {} };
function learnedMap() {
  const file = path.join(homeDir(), 'context-windows.json');
  if (learned.file !== file) {
    learned.file = file;
    try {
      const m = JSON.parse(fs.readFileSync(file, 'utf8'));
      learned.map = m && typeof m === 'object' && !Array.isArray(m) ? m : {};
    } catch {
      learned.map = {};
    }
  }
  return learned.map;
}

/** Remembers the window Claude reported for a model (result.modelUsage) – written only when it changes. */
export function learnContextWindow(model, window) {
  const m = String(model || '').trim();
  const w = num(window);
  if (!m || m === '<synthetic>' || w < 1000 || m.length > 120) return;
  const map = learnedMap();
  if (map[m] === w) return;
  map[m] = w;
  try {
    fs.writeFileSync(learned.file, JSON.stringify(map, null, 2));
  } catch {}
}

/** The input of one answer (its usage) → tokens in the context | 0. */
export const usedOf = (u) => (u && typeof u === 'object' ? num(u.input_tokens) + num(u.cache_read_input_tokens) + num(u.cache_creation_input_tokens) : 0);

/** model (+ the tokens used, + a window Claude reported) → { window, assumed, learned? }. */
export function contextWindowOf(model, used = 0, reported = null) {
  if (num(reported) >= 1000) return { window: num(reported), assumed: false };
  const known = num(learnedMap()[String(model || '').trim()]);
  if (known >= 1000 && known >= used) return { window: known, assumed: false, learned: true };
  if (/\[1m\]$/i.test(String(model || ''))) return { window: CTX_1M, assumed: false };
  if (used > CTX_DEFAULT) return { window: CTX_1M, assumed: false };
  return { window: CTX_DEFAULT, assumed: true };
}

/** raw { used, model, window? } (the parsers' record) → { used, window, pct, model, assumed } | null – for the page. */
export function contextView(raw, model = null) {
  const used = num(raw?.used);
  if (!used) return null;
  const m = raw.model || model || null;
  // a model chosen with [1m] (the chat's run.model) says more than the transcript's plain name
  const pick = model && /\[1m\]$/i.test(model) && baseModel(model) === baseModel(m) ? model : m;
  const { window, assumed, learned = false } = contextWindowOf(pick, used, raw.window);
  return { used, window, pct: Math.min(100, Math.round((used / window) * 100)), model: m, assumed, ...(learned ? { learned } : {}) };
}

/**
 * A `claude -p` chat's stream (src/sessions/chat.js readStream events) → raw { used, model, window? } | null.
 * Only top-level answers (parent_tool_use_id null); a compact_boundary resets it; result.modelUsage gives the window
 * (and teaches it – learnContextWindow).
 */
export function contextOfStream(events) {
  let raw = null;
  let window = null;
  for (const e of events || []) {
    if (!e || typeof e !== 'object') continue;
    if (e.type === 'assistant' && !e.parent_tool_use_id && e.message?.usage) {
      const m = e.message.model;
      const used = usedOf(e.message.usage);
      if (m === '<synthetic>' || !used) continue;
      raw = { used, model: m || null };
    } else if (e.type === 'system' && e.subtype === 'compact_boundary') raw = null;
    else if (e.type === 'result' && e.modelUsage && typeof e.modelUsage === 'object') {
      for (const [m, u] of Object.entries(e.modelUsage)) {
        const w = num(u?.contextWindow);
        if (w < 1000) continue;
        learnContextWindow(m, w);
        if (raw?.model && baseModel(m) === baseModel(raw.model)) window = w;
      }
    }
  }
  if (raw && window) raw.window = window;
  return raw;
}
