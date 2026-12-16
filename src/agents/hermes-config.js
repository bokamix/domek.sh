// Hermes Agent settings that domek.sh shows and changes – only through `hermes config get/set` (never by editing
// ~/.hermes/config.yaml by hand). Today: the subagent budget of a one-shot run.
//
// Hermes' one-shot mode (`hermes chat --oneshot`, used by Hermes tasks and chats) charges every delegate_task call
// against delegation.oneshot_max_children (tools/delegate_tool.py, _oneshot_spawn_budget; default 2, 0 = no limit).
// The whole call is refused when its children don't fit ("Delegation budget for this one-shot run is exhausted …").
// The value is global for Hermes – there is no per-run flag or environment variable.
import { execFile } from 'node:child_process';
import { cleanAgentEnv } from './agent-env.js';
import { defaultHermesCommand } from './meta.js';
import { splitCommand, commandExists } from '../core/registry.js';

export const SUBAGENT_KEY = 'delegation.oneshot_max_children';
export const SUBAGENT_DEFAULT = 2; // Hermes' own default (tools/delegate_tool_config.py)
export const SUBAGENT_MAX = 50;
const TIMEOUT_MS = 15_000;

function hermes(args) {
  const command = defaultHermesCommand();
  const [bin, ...pre] = splitCommand(command);
  if (!commandExists(command)) return Promise.resolve({ ok: false, missing: true, error: `Hermes Agent ("${bin}") was not found in PATH` });
  return new Promise((resolve) => {
    execFile(bin, [...pre, ...args], { timeout: TIMEOUT_MS, maxBuffer: 1024 * 1024, env: cleanAgentEnv(process.env, { NO_COLOR: '1' }) }, (err, stdout, stderr) => {
      const out = String(stdout || '').trim();
      const errText = String(stderr || '').trim();
      if (!err) return resolve({ ok: true, out, err: errText });
      const why = err.killed || err.signal ? `timed out after ${TIMEOUT_MS / 1000} s` : err.code === 'ENOENT' ? 'not found' : `exit code ${err.code}`;
      resolve({ ok: false, code: err.code, out, err: errText, error: `hermes ${args.slice(0, 2).join(' ')} failed (${why})${errText || out ? `: ${(errText || out).split('\n').slice(-2).join(' ').slice(0, 300)}` : ''}` });
    });
  });
}

/**
 * The current limit: `hermes config get delegation.oneshot_max_children`.
 * → { ok:true, limit, default:boolean, unlimited:boolean } · { ok:false, error } (no hermes, timeout).
 * A key that is not set (Hermes exits with "Config key not set") or a value that is not a whole number = Hermes'
 * default 2, with default:true.
 */
export async function getSubagentLimit() {
  const r = await hermes(['config', 'get', SUBAGENT_KEY]);
  if (r.missing) return { ok: false, error: r.error };
  let n = null;
  if (r.ok) {
    const v = r.out.split('\n').pop().trim();
    if (/^\d+$/.test(v)) n = Number(v);
  } else if (!(typeof r.code === 'number' && /not set/i.test(`${r.err}\n${r.out}`))) {
    return { ok: false, error: r.error };
  }
  if (n == null) return { ok: true, limit: SUBAGENT_DEFAULT, default: true, unlimited: false };
  return { ok: true, limit: n, default: false, unlimited: n === 0 };
}

/** Validates a limit from a form / the CLI: a whole number 0–50 (0 = no limit). → { ok, value } · { ok:false, error } */
export function parseSubagentLimit(v) {
  const s = typeof v === 'number' ? String(v) : typeof v === 'string' ? v.trim() : '';
  if (!/^\d+$/.test(s) || Number(s) > SUBAGENT_MAX) return { ok: false, error: `the subagent limit must be a whole number 0–${SUBAGENT_MAX} (0 = no limit)` };
  return { ok: true, value: Number(s) };
}

/** Sets the limit: `hermes config set delegation.oneshot_max_children <n>` (argv, no shell). → { ok, limit } · { ok:false, error } */
export async function setSubagentLimit(v) {
  const p = parseSubagentLimit(v);
  if (!p.ok) return p;
  const r = await hermes(['config', 'set', SUBAGENT_KEY, String(p.value)]);
  if (!r.ok) return { ok: false, error: r.error };
  return { ok: true, limit: p.value, unlimited: p.value === 0 };
}

// ---------- "budget exhausted" in a run / chat ----------

const BUDGET_RE = /Delegation budget for this one-shot run is exhausted(?:\s*\((\d+)\s*\/\s*(\d+) subagents used)?/;

/** The readable hint for a text that has Hermes' budget message; null when it has none. */
export function budgetHintFor(text) {
  const m = BUDGET_RE.exec(String(text || ''));
  if (!m) return null;
  const cap = m[2] != null ? Number(m[2]) : null;
  return `Hermes subagent limit reached${cap != null ? ` (${cap})` : ''} – raise it: domek hermes subagents <N>`;
}

function eventTexts(ev) {
  const out = [];
  if (!ev || typeof ev !== 'object') return out;
  if (ev.type === 'result') out.push(ev.error, ev.result, ev.text);
  const content = ev.message?.content;
  if (Array.isArray(content)) {
    for (const c of content) {
      if (c?.type === 'tool_result') out.push(Array.isArray(c.content) ? c.content.map((x) => x?.text || '').join(' ') : c.content);
      else if (c?.type === 'text') out.push(c.text);
    }
  }
  if (ev.type === 'tool_result') out.push(ev.output, ev.content, ev.error); // a raw Hermes event
  if (ev.type === 'zenobot') out.push(ev.text);
  return out.filter((x) => typeof x === 'string' && x);
}

/** Hint for a run: Hermes' budget message in its events (tool results, result) or its stderr text. */
export function budgetHint(events = [], errText = '') {
  for (const ev of events) {
    for (const t of eventTexts(ev)) {
      const h = budgetHintFor(t);
      if (h) return h;
    }
  }
  return budgetHintFor(errText);
}
