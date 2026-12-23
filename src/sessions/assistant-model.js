// 210: one call of a small model for the Assistant's panel – a ping's 1–2 sentence summary (+ suggested replies) and
// the points to remember before a reset. Called like the journal (048) / catch-up: `claude -p`, haiku (journalModel),
// no tools, no session saved, a small budget, killed after a time limit. A leaf module (no appdata imports – no cycle).
// No Claude Code found (tests: CCS_CLAUDE_BIN pointing nowhere) → rejects, and the callers keep their fallback.
import { spawn } from 'node:child_process';
import { commandParts } from '../agents/meta.js';
import { commandExists, defaultCommand } from '../core/registry.js';
import { journalModel } from '../core/config.js';
import { cleanAgentEnv } from '../agents/agent-env.js';
import { envVar } from '../core/brand.js';

export const MODEL_TIMEOUT_MS = 90_000;
const timeoutMs = () => {
  const v = Number(envVar('ASSISTANT_MODEL_TIMEOUT_MS'));
  return Number.isFinite(v) && v > 0 ? v : MODEL_TIMEOUT_MS;
};

/** The first JSON object in a model's answer (it may wrap it in a code fence or a sentence). → object | null */
export function jsonOf(text) {
  const s = String(text || '');
  const a = s.indexOf('{');
  const b = s.lastIndexOf('}');
  if (a < 0 || b <= a) return null;
  try {
    const o = JSON.parse(s.slice(a, b + 1));
    return o && typeof o === 'object' && !Array.isArray(o) ? o : null;
  } catch {
    return null;
  }
}

/**
 * input (text on stdin) + system prompt → the JSON object of the answer. opts: command (the global claude command),
 * model (journalModel – haiku by default), cwd, budgetUsd, onResult (the parsed `claude -p` envelope, e.g. its cost),
 * timeoutMs (default MODEL_TIMEOUT_MS / its env), allowText (242: an answer without JSON resolves as { text } – the
 * summaries' module reads a plain-text summary too), env (extra variables of the child, e.g. who started it).
 */
export function cheapModelJson(
  input,
  { system, command = defaultCommand(), model = journalModel(), cwd = process.cwd(), budgetUsd = 0.05, onResult = null, timeoutMs: limitMs = null, allowText = false, env = null } = {},
) {
  return new Promise((resolve, reject) => {
    if (!command || !commandExists(command)) return reject(new Error('Claude Code was not found – no summary by a model'));
    const [bin, ...pre] = commandParts(command);
    const args = [
      ...pre,
      '-p',
      '--output-format',
      'json',
      '--no-session-persistence',
      '--safe-mode',
      '--strict-mcp-config',
      '--max-budget-usd',
      String(budgetUsd),
      '--model',
      model,
      '--system-prompt',
      system,
      '--tools',
      '',
    ];
    let child;
    try {
      child = spawn(bin, args, { cwd, stdio: ['pipe', 'pipe', 'pipe'], env: cleanAgentEnv(process.env, env || { DOMEK_ASSISTANT_PANEL: '1' }) });
    } catch (e) {
      return reject(e);
    }
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {}
      reject(new Error('the model did not answer in time'));
    }, Number(limitMs) > 0 ? Number(limitMs) : timeoutMs());
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      let res = null;
      try {
        res = JSON.parse(out.trim().split('\n').filter(Boolean).at(-1) || 'null');
      } catch {}
      // 237: the caller may want the envelope (total_cost_usd for Diagnostics) – never the reason to fail
      try {
        if (res && typeof onResult === 'function') onResult(res);
      } catch {}
      const obj = code === 0 && res && !res.is_error && typeof res.result === 'string' ? jsonOf(res.result) : null;
      if (obj) return resolve(obj);
      if (allowText && code === 0 && res && !res.is_error && typeof res.result === 'string' && res.result.trim()) return resolve({ text: res.result.trim() });
      reject(new Error(String(res?.result || err || `the model exited with code ${code}`).slice(0, 300)));
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}
