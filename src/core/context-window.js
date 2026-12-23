// 211: how full a conversation's context window is ("ctx 22%" in the head of every chat).
//
// What is in the context = the input of the model's newest answer: input_tokens + cache_read_input_tokens +
// cache_creation_input_tokens of its usage (the output becomes input only on the next call). A compaction (077)
// starts it again: until the next answer there is no number. Sub-agents (sidechain / parent_tool_use_id) and
// Claude Code's synthetic answers (model "<synthetic>", all zeros) never count.
//
// The window, in this order (256: nothing is guessed – an unknown window gives no indicator):
//   1. the window Claude itself reports – result.modelUsage[model].contextWindow of a `claude -p` chat; every one
//      seen is remembered per exact model name (<home>/context-windows.json; "x[1m]" never teaches "x"), so a
//      terminal session of the same model knows it (marked `learned` – reported for the model, not for this session)
//   2. a "[1m]" model (opus[1m], claude-…[1m]) → 1M
//   3. more used than 200k → the window must be 1M
//   4. the window Claude Code's documentation gives the model (documentedWindow, marked `documented`)
//   5. otherwise unknown → null
// A terminal session says its window nowhere we can read: not in the transcript, not in ~/.claude/sessions. Claude Code
// gives it (context_window.context_window_size) only to the user's own statusline command. The percentage is of the whole
// window, not of the smaller auto-compact window (that is what the statusline's used_percentage means since 2.1.336).
// Hermes / Codex: no indicator (their usage is summed per turn, not the input of the newest call). Antigravity gives
// input_tokens per step, but nothing says its model's window – no indicator rather than a guessed window.
import fs from 'node:fs';
import path from 'node:path';
import { homeDir } from './registry.js';

export const CTX_200K = 200_000;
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

/** An id that contains claude-<family>-<major>[-<minor>] (also a provider's: us.anthropic.claude-…); a date is no minor. */
const MODEL_RE = /claude-(fable|mythos|opus|sonnet|haiku)-(\d{1,2})(?!\d)(?:-(\d{1,2})(?!\d))?/i;
const versionOf = (model) => {
  const m = MODEL_RE.exec(String(model || ''));
  return m ? { family: m[1].toLowerCase(), v: Number(m[2]) * 100 + Number(m[3] || 0) } : null;
};
/** Opus / Sonnet 4.6 run at 200k or, as [1m], at 1M – and a transcript names both the same. */
const isTwoWindow = (model) => {
  const m = versionOf(model);
  return !!m && (m.family === 'opus' || m.family === 'sonnet') && m.v === 406 && !/\[1m\]$/i.test(String(model));
};

/**
 * The window Claude Code gives a model by default | null (not documented, or it depends on the session).
 * Checked 2026-12-23: https://code.claude.com/docs/en/model-config ("Extended context": Fable, Sonnet 5 and later,
 * Haiku 5.5, Opus 4.7 and later run at 1M without [1m]) and https://platform.claude.com/docs/en/models/overview
 * (Mythos 1M; 4.5 and older 200k). CLAUDE_CODE_DISABLE_1M_CONTEXT holds the 1M models at 200k – seen only when it is
 * in our own environment.
 */
export function documentedWindow(model) {
  const m = versionOf(model);
  if (!m || isTwoWindow(model)) return null;
  const { family, v } = m;
  const big = family === 'fable' || family === 'mythos' || (family === 'sonnet' && v >= 500) || (family === 'opus' && v >= 407) || (family === 'haiku' && v === 505);
  if (big) return /^(1|true|yes|on)$/i.test(process.env.CLAUDE_CODE_DISABLE_1M_CONTEXT || '') ? CTX_200K : CTX_1M;
  return v <= 405 ? CTX_200K : null;
}

/** model (+ the tokens used, + a window Claude reported) → { window, learned?, documented? } | null = unknown. */
export function contextWindowOf(model, used = 0, reported = null) {
  if (num(reported) >= 1000) return { window: num(reported) };
  const known = num(learnedMap()[String(model || '').trim()]);
  if (known >= 1000 && known >= used && !isTwoWindow(model)) return { window: known, learned: true };
  if (/\[1m\]$/i.test(String(model || ''))) return { window: CTX_1M };
  if (used > CTX_200K) return { window: CTX_1M };
  const window = documentedWindow(model);
  return window ? { window, documented: true } : null;
}

/** raw { used, model, window? } (the parsers' record) → { used, window, pct, model, learned?, documented? } | null – for the page. */
export function contextView(raw, model = null) {
  const used = num(raw?.used);
  if (!used) return null;
  const m = raw.model || model || null;
  // a model chosen with [1m] (the chat's run.model) says more than the transcript's plain name
  const pick = model && /\[1m\]$/i.test(model) && baseModel(model) === baseModel(m) ? model : m;
  const w = contextWindowOf(pick, used, raw.window);
  if (!w) return null; // unknown window: no number rather than a wrong one
  return { used, ...w, pct: Math.min(100, Math.round((used / w.window) * 100)), model: m };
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
