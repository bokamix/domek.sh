#!/usr/bin/env node
// the hook of an automation run of Claude Code (`claude -p`) – deferred approval, see src/run-settings.js.
//   defer-hook.js --run <runId>   PreToolUse / PermissionRequest / PermissionDenied (hook_event_name on stdin)
// Always exits 0 and prints nothing when unsure: a hook error must never block or change a run – except the night
// guards, which fail closed (a call they could not check is refused).
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { callHash, noteAsked, preToolDecision, noteGuardBlock } from './run-settings.js';
import { guardToolCall } from './guard-commands.js';
import { homeDir } from '../core/registry.js';

const RUN_ID_RE = /^[\w-][\w.-]*$/;
export const AGAIN = 'domek.sh: this action needs the user’s approval. To queue it for approval, call the same tool again right now with exactly the same input (and no other tool call in that message). The run pauses there and continues once the user decides.';

function readStdin(max = 4 * 1024 * 1024) {
  return new Promise((ok) => {
    let s = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (d) => {
      if (s.length < max) s += d;
    });
    process.stdin.on('end', () => ok(s));
    process.stdin.on('error', () => ok(s));
  });
}
const writeOut = (s) => new Promise((ok) => process.stdout.write(s, () => ok()));

/** the night guards' answer to a blocked call – Claude sees it as the tool's error. */
export const guardReason = (label) =>
  `domek.sh night guard: blocked ${label}. This is not allowed in unattended automation runs. Do not try to get around it (another command, a script, another tool); finish the task without it and say in your answer what was blocked and why it was needed.`;

/** the answer when the guards themselves failed on a call – refused (fail closed), with a plain reason. */
export const guardErrorReason = () =>
  'domek.sh night guard: refused this call because the guard could not check it (an internal error in the guard, not a judgement of the call). Unattended automation runs only allow calls the guard has checked. Try a simpler form of the same step (one plain command, no unusual quoting); if it keeps failing, finish without it and say in your answer what was refused.';

/**
 * One hook event → the JSON to print (null: nothing). guard (095): { roots, agentFiles } from the hook's command line
 * (written by domek.sh) – the night guards run first, before deferred approval.
 */
export function hookOutput(runId, ev, now = new Date(), guard = null) {
  if (!ev || typeof ev !== 'object') return null;
  const name = String(ev.hook_event_name || '');
  const tool = String(ev.tool_name || '');
  if (!tool) return null;
  if (name === 'PreToolUse' && guard) {
    let g;
    try {
      g = guardToolCall(tool, ev.tool_input, { cwd: typeof ev.cwd === 'string' ? ev.cwd : null, roots: guard.roots, agentFiles: guard.agentFiles, zenoHome: homeDir(), ownOutbox: guard.outbox || null });
    } catch (e) {
      // fail closed: a call the guards could not check is refused, never let through unchecked
      g = { label: 'a call the night guard could not check', detail: `guard error: ${String(e?.message || e).slice(0, 200)}`, error: true };
    }
    if (g) {
      try {
        noteGuardBlock(runId, { tool, label: g.label, detail: String(tool === 'Bash' ? ev.tool_input?.command || '' : g.detail || '').slice(0, 300) }, now);
      } catch {}
      const reason = g.error ? guardErrorReason() : guardReason(g.label);
      return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } };
    }
  }
  if (name === 'PreToolUse') {
    const d = preToolDecision(runId, ev, now);
    return d ? { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: d.decision, permissionDecisionReason: d.reason } } : null;
  }
  if (name === 'PermissionRequest') {
    if (!noteAsked(runId, callHash(tool, ev.tool_input), now)) return null;
    return { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'deny', message: AGAIN } } };
  }
  if (name === 'PermissionDenied') {
    if (!noteAsked(runId, callHash(tool, ev.tool_input), now)) return null;
    return { hookSpecificOutput: { hookEventName: 'PermissionDenied', retry: true } };
  }
  return null;
}

export async function runHook(argv = process.argv.slice(2), { stdin = readStdin, write = writeOut } = {}) {
  const i = argv.indexOf('--run');
  const runId = i >= 0 ? argv[i + 1] : null;
  const raw = await stdin();
  if (!runId || !RUN_ID_RE.test(runId)) return;
  let ev;
  try {
    ev = JSON.parse(raw);
  } catch {
    return;
  }
  const roots = [];
  argv.forEach((a, k) => {
    if (a === '--root' && argv[k + 1]) roots.push(argv[k + 1]);
  });
  const o = argv.indexOf('--outbox'); // the run's own outbox outside ~/.domek (written by domek.sh)
  const guard = roots.length ? { roots, agentFiles: argv.includes('--agent-files'), outbox: o >= 0 ? argv[o + 1] || null : null } : null;
  const out = hookOutput(runId, ev, new Date(), guard);
  if (out) await write(JSON.stringify(out));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runHook()
    .catch(() => {})
    .finally(() => process.exit(0));
}
