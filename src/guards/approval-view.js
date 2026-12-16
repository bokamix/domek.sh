// what a project waiting for approval would run – one view for the app/web (pendingInfo), the CLI
// (domek in a folder, add, init, --dir) and the TUI. Taken from the RAW domek.json (the same object the approval
// signature is computed from), so nothing that would run is left out of the window. Every value comes from a file
// someone else may have written: the CLI/TUI strip control characters (an escape sequence must not erase a line),
// the renderer escapes HTML.
import fs from 'node:fs';
import path from 'node:path';
import { fileConfig, shownSignature, agentChanges, defaultCommand, canon } from '../core/registry.js';

const str = (v) => (v == null ? null : typeof v === 'string' ? v : JSON.stringify(v));
const BIDI_CTRL_RE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g;
/** Strips control characters and Bidi/RTL overrides for safe display in both CLI and web/Electron approval cards. */
export const cleanDisplay = (v) => (v == null ? null : String(v).replace(BIDI_CTRL_RE, '·'));
/** Text from the file, safe for a terminal: no control characters / escape sequences / Bidi overrides, bounded. */
export const plain = (v, max = 400) => {
  const s = String(v ?? '').replace(BIDI_CTRL_RE, '·');
  return s.length > max ? `${s.slice(0, max)}…` : s;
};

const inside = (p, root) => p === root || p.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
/** cwd of a task outside the project (realpath of the nearest existing folder). */
export function cwdOutside(dir, cwd) {
  if (cwd == null || cwd === '') return false;
  if (typeof cwd !== 'string') return true;
  const root = canon(dir);
  let cur = path.resolve(root, cwd);
  while (!fs.existsSync(cur) && path.dirname(cur) !== cur) cur = path.dirname(cur);
  return !inside(canon(cur), root);
}

/**
 * → { exists, error, sig, command, commandOwn, defaults, mainAgent, extra: [keys], schedules: [{ id, name, schedule,
 * webhook, enabled, agent, permissionMode, model, prompt, check, cwd, command, other: {key: value}, danger: [text] }] }
 */
export function approvalView(dir) {
  const fc = fileConfig(dir);
  const c = fc.config || {};
  const defaults = c.defaults && typeof c.defaults === 'object' ? c.defaults : {};
  const known = new Set(['id', 'name', 'schedule', 'webhook', 'enabled', 'agent', 'permissionMode', 'model', 'prompt', 'check', 'cwd', 'command', 'description', '$comment']);
  const topCommand = c.command ? str(c.command) : null;
  const commandOwn = !!topCommand && topCommand !== defaultCommand();
  const schedules = (Array.isArray(c.schedules) ? c.schedules : []).map((raw) => {
    const s = raw && typeof raw === 'object' ? raw : {};
    const permissionMode = str(s.permissionMode ?? defaults.permissionMode ?? 'auto');
    const agent = str(s.agent ?? defaults.agent ?? 'claude');
    const other = {};
    for (const [k, v] of Object.entries(s)) if (!known.has(k)) other[cleanDisplay(k)] = cleanDisplay(str(v));
    const danger = [];
    // (108: each agent's own flag name in the approval text – Hermes calls it --yolo)
    if (permissionMode === 'bypassPermissions') danger.push(agent === 'hermes' ? 'no permission checks (--yolo)' : 'no permission checks (bypassPermissions)');
    if (s.command) danger.push('its own command');
    else if (commandOwn && (agent === 'claude' || !agent)) danger.push('the project\'s own command');
    if (cwdOutside(dir, s.cwd)) danger.push('runs outside the project folder');
    if (s.webhook === true) danger.push('started by HTTP requests (webhook)');
    return {
      id: cleanDisplay(str(s.id)),
      name: cleanDisplay(str(s.name) || str(s.id) || ''),
      schedule: cleanDisplay(str(s.schedule) || ''),
      webhook: s.webhook === true,
      enabled: s.enabled !== false,
      agent: cleanDisplay(agent),
      permissionMode: cleanDisplay(permissionMode),
      model: cleanDisplay(str(s.model ?? defaults.model ?? null)),
      prompt: cleanDisplay(str(s.prompt) || ''),
      check: cleanDisplay(str(s.check)),
      cwd: cleanDisplay(str(s.cwd)),
      command: cleanDisplay(str(s.command)),
      other,
      danger,
    };
  });
  const extra = Object.keys(c)
    .filter((k) => !['$comment', 'command', 'defaults', 'schedules', 'mainAgent', 'name', 'description'].includes(k))
    .map((k) => cleanDisplay(k));
  return {
    exists: fc.exists,
    error: cleanDisplay(fc.error),
    sig: shownSignature(dir, fc.exists ? fc.config : {}),
    agent: agentView(dir, fc.exists ? fc.config : {}),
    command: cleanDisplay(topCommand || defaultCommand()),
    commandOwn,
    defaults: Object.keys(defaults).length ? Object.fromEntries(Object.entries(defaults).map(([k, v]) => [cleanDisplay(k), cleanDisplay(str(v))])) : null,
    mainAgent: c.mainAgent ? cleanDisplay(str(c.mainAgent)) : null,
    extra,
    schedules,
  };
}

/**
 * what Claude Code runs on its own in this folder with every automation – hooks, env, credential helpers, plugins
 * (.claude/settings*.json) and MCP servers (.mcp.json). status against the approved state: new / changed / same;
 * removed = items approved before that are gone. → { items: [{ file, key, value (text), status }], removed, compared }
 */
export function agentView(dir, config) {
  const a = agentChanges(dir, config);
  return { ...a, items: a.items.map((x) => ({ ...x, value: plain(str(x.value) ?? '', 100_000) })) }; // whole: what is signed is shown
}

/** Terminal lines for the agent part (shared by the full and the short view). */
function agentLines(a, full) {
  const out = [];
  if (!a || (!a.items.length && !a.removed.length)) return out;
  const changed = a.items.filter((x) => x.status !== 'same').length + a.removed.length;
  out.push(`  Claude Code settings of the folder (run with every task)${a.compared ? ` – ${changed ? `${changed} changed since the approval` : 'unchanged'}` : ''}:`);
  for (const x of a.items) {
    const mark = x.status === 'same' ? ' ' : '!';
    const tag = a.compared && x.status !== 'same' ? ` [${x.status}]` : '';
    out.push(`${mark}     ${plain(x.file, 80)} › ${plain(x.key, 80)}${tag}: ${full ? x.value : plain(x.value.replace(/\s+/g, ' '), 140)}`);
  }
  for (const l of a.removed) out.push(`!     ${plain(l, 160)} [removed]`);
  return out;
}

/**
 * The view as terminal lines (CLI prompt, TUI). Dangerous fields marked with "!". full = prompts and checks whole
 * (the CLI asks [y/N] under them: what is approved must have been shown).
 */
export function approvalLines(v, { full = false } = {}) {
  const out = [];
  const long = (t, max) => (full ? plain(t, 100_000).replace(/\n/g, '\n        ') : plain(t.replace(/\s+/g, ' '), max));
  out.push(`${v.commandOwn ? '! ' : '  '}command: ${plain(v.command, 200)}${v.commandOwn ? '   ← not the default' : ''}`);
  if (v.defaults) out.push(`${v.defaults.permissionMode === 'bypassPermissions' ? '! ' : '  '}defaults: ${plain(Object.entries(v.defaults).map(([k, x]) => `${k}=${x}`).join(', '), 200)}`);
  if (v.mainAgent) out.push(`  main agent: ${plain(v.mainAgent, 40)}`);
  if (v.extra.length) out.push(`  other settings: ${plain(v.extra.join(', '), 200)}`);
  if (v.error) out.push(`! the file is invalid: ${plain(v.error, 200)}`);
  out.push(`  tasks: ${v.schedules.length}`);
  for (const s of v.schedules) {
    out.push(`${s.danger.length ? '!' : ' '} ${s.enabled ? '●' : '○'} ${plain(s.name, 60)}${s.id && s.id !== s.name ? ` (${plain(s.id, 40)})` : ''} – ${plain(s.webhook ? `${s.schedule ? `${s.schedule} + ` : ''}webhook` : s.schedule, 60)}`);
    out.push(`      agent ${plain(s.agent, 20)} · mode ${plain(s.permissionMode, 30)}${s.model ? ` · model ${plain(s.model, 40)}` : ''}${s.cwd ? ` · cwd ${plain(s.cwd, 120)}` : ''}`);
    if (s.command) out.push(`      command: ${plain(s.command, 200)}`);
    out.push(`      prompt: ${long(s.prompt, 160)}`);
    if (s.check) out.push(`      check: ${long(s.check, 120)}`);
    for (const [k, x] of Object.entries(s.other)) out.push(`      ${plain(k, 30)}: ${full ? plain(x, 100_000) : plain(x, 120)}`);
    if (s.danger.length) out.push(`      ! ${s.danger.join(' · ')}`);
  }
  // before the tasks – on a small terminal the changed hooks / MCP servers are not cut off
  out.splice(out.findIndex((l) => l.startsWith('  tasks: ')), 0, ...agentLines(v.agent, full));
  return out;
}
