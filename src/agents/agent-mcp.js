// The control MCP server "domek-control" for Hermes Agent and Google Antigravity (agy), through their own
// CLIs – never by editing their config files by hand:
// - Hermes: `hermes mcp add domek-control --command <node> --args <bin> mcp [--all]` → mcp_servers in
//   $HERMES_HOME/config.yaml. Hermes has MCP only globally (no project scope). The command is interactive (it probes the
//   server, asks "Overwrite?" for an existing name, "Enable all N tools?") and always exits 0, so the answers go on
//   stdin and the result is read back from config.yaml.
// - agy: `agy mcp add domek-control -- <node> <bin> mcp [--all]` ("Add or update") → ~/.gemini/config/mcp_config.json.
// Both: an equal entry already there = nothing is run (idempotent); before a change the agent's config file is copied
// to ~/.domek/backup/. Claude Code's user scope stays in control-mcp.js (installGlobal). An entry under an older name
// (LEGACY_CONTROL_SERVERS) counts as "different": the next install adds the new name and removes the old one.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { commandExists, splitCommand } from '../core/registry.js';
import { defaultHermesCommand, defaultAntigravityCommand } from '../core/config.js';
import { hermesHomeDir, agyConfigDir, backupFile } from '../guards/skill.js';

export const CONTROL_SERVER = 'domek-control';
/** Names of the same server in older versions – recognized, replaced by CONTROL_SERVER on the next install. */
export const LEGACY_CONTROL_SERVERS = ['zenobot-control'];

export const hermesConfigFile = (env = process.env) => path.join(hermesHomeDir(env), 'config.yaml');
export const agyMcpFile = () => path.join(agyConfigDir(), 'mcp_config.json');

export const indentOf = (l) => l.length - l.trimStart().length;
export const blank = (l) => !l.trim() || l.trimStart().startsWith('#');
/** A YAML scalar as PyYAML writes it: plain, 'single' ('' = ') or "double" (JSON-like escapes). */
export function scalar(v) {
  v = v.trim();
  if (v.startsWith("'")) return v.slice(1, v.lastIndexOf("'") > 0 ? v.lastIndexOf("'") : undefined).replace(/''/g, "'");
  if (v.startsWith('"')) {
    try {
      return JSON.parse(v.slice(0, v.lastIndexOf('"') + 1));
    } catch {
      return v.slice(1, -1);
    }
  }
  return v.replace(/\s+#.*$/, '');
}
export function flowList(v) {
  const inner = v.trim().replace(/^\[|\]$/g, '');
  if (!inner.trim()) return [];
  const out = [];
  const re = /\s*('(?:[^']|'')*'|"(?:[^"\\]|\\.)*"|[^,]+)\s*(?:,|$)/g;
  let m;
  while ((m = re.exec(inner)) && m[0]) out.push(scalar(m[1]));
  return out;
}

/**
 * The entry `name` under `mcp_servers:` of a Hermes config.yaml (text) → { command, args, url, enabled } or null.
 * A small reader for what Hermes itself writes (block mappings, block or flow lists) – no YAML dependency.
 */
export function hermesMcpEntry(text, name = CONTROL_SERVER) {
  const lines = String(text || '').split('\n');
  const start = lines.findIndex((l) => /^mcp_servers\s*:\s*(#.*)?$/.test(l));
  if (start < 0) return null;
  let i = start + 1;
  for (; i < lines.length; i++) {
    const l = lines[i];
    if (!blank(l) && indentOf(l) === 0) return null; // the next top-level key: not found
    if (blank(l)) continue;
    const m = /^(\s+)(['"]?)([^'":]+)\2\s*:\s*(.*)$/.exec(l);
    if (m && m[3].trim() === name && !m[4].trim()) break;
  }
  if (i >= lines.length) return null;
  const own = indentOf(lines[i]);
  const entry = { command: null, args: [], url: null, enabled: true };
  for (let j = i + 1; j < lines.length; j++) {
    const l = lines[j];
    if (blank(l)) continue;
    if (indentOf(l) <= own) break;
    const m = /^\s+([\w-]+)\s*:\s*(.*)$/.exec(l);
    if (!m) continue;
    const [, key, value] = m;
    if (key === 'command') entry.command = scalar(value);
    else if (key === 'url') entry.url = scalar(value);
    else if (key === 'enabled') entry.enabled = !/^(false|no|off)$/i.test(scalar(value));
    else if (key === 'args') {
      if (value.trim().startsWith('[')) entry.args = flowList(value);
      else {
        const keyIndent = indentOf(l);
        for (let k = j + 1; k < lines.length; k++) {
          const li = lines[k];
          if (blank(li)) continue;
          const item = /^(\s*)-\s+(.*)$/.exec(li);
          if (!item || item[1].length < keyIndent) break;
          entry.args.push(scalar(item[2]));
          j = k;
        }
      }
    }
  }
  return entry;
}

const readText = (f) => {
  try {
    return fs.readFileSync(f, 'utf8');
  } catch {
    return null;
  }
};
/** The entry in agy's global mcp_config.json, or null (no file, empty or broken JSON – agy's own file may be). */
export function agyMcpEntry(name = CONTROL_SERVER) {
  try {
    const e = JSON.parse(readText(agyMcpFile()) || '')?.mcpServers?.[name];
    return e && typeof e === 'object' ? { command: e.command ?? null, args: Array.isArray(e.args) ? e.args : [], url: e.url ?? e.serverUrl ?? null, enabled: e.disabled !== true } : null;
  } catch {
    return null;
  }
}

const sameEntry = (a, b) => !!a && !!b && a.command === b.command && JSON.stringify(a.args || []) === JSON.stringify(b.args || []);

/**
 * 'current' | 'different' | 'disabled' | 'missing' – the entry the agent has now vs the one domek.sh would add. With or
 * without --all both count as current; want.command null (the app runs on Electron) = the binary is not compared.
 */
export function agentMcpStatus(agent, want, { claudeEntry } = {}) {
  // (each agent keeps its MCP servers in its own config file and format)
  const have = agent === 'hermes' ? hermesMcpEntry(readText(hermesConfigFile())) : agent === 'antigravity' ? agyMcpEntry() : claudeEntry ? claudeEntry() : null;
  if (!have) {
    const old = agent === 'hermes' ? hermesLegacyName() : agent === 'antigravity' ? agyLegacyName() : null;
    return old ? 'different' : 'missing';
  }
  const args = (e) => JSON.stringify((Array.isArray(e.args) ? e.args : []).filter((a) => a !== '--all'));
  if ((want.command != null && have.command !== want.command) || args(have) !== args(want)) return 'different';
  return have.enabled === false ? 'disabled' : 'current';
}

const tail = (r) => String((r.error?.message || '') + '\n' + (r.stderr || '') + '\n' + (r.stdout || '')).replace(/\x1b\[[0-9;]*m/g, '').trim().split('\n').filter(Boolean).slice(-4).join(' | ');

function cli(command) {
  const [first, ...pre] = splitCommand(command);
  return { bin: first.replace(/^~(?=\/)/, os.homedir()), pre, first };
}

/** The older name of the server Hermes / agy still has (or null). */
export const hermesLegacyName = () => LEGACY_CONTROL_SERVERS.find((n) => hermesMcpEntry(readText(hermesConfigFile()), n)) || null;
export const agyLegacyName = () => LEGACY_CONTROL_SERVERS.find((n) => agyMcpEntry(n)) || null;

/**
 * Adds (or updates) the entry in Hermes. → { ok, state: added|updated|unchanged, backup?, warning? } or
 * { ok:false, missing?, error }.
 */
export function installHermes(entry, { command = defaultHermesCommand(), timeout = 90_000 } = {}) {
  const { bin, pre, first } = cli(command);
  if (!commandExists(command)) return { ok: false, missing: true, error: `"${first}" not found in PATH` };
  const file = hermesConfigFile();
  const before = hermesMcpEntry(readText(file));
  const old = hermesLegacyName();
  if (sameEntry(before, entry) && before.enabled !== false && !old) return { ok: true, state: 'unchanged' };
  const backup = backupFile(file, 'hermes-config');
  // y = "Overwrite?" (an existing name), then "Enable all tools?" / "Save config anyway?" – EOF would mean "no"
  const r = spawnSync(bin, [...pre, 'mcp', 'add', CONTROL_SERVER, '--command', entry.command, '--args', ...entry.args], { input: 'y\ny\ny\n', encoding: 'utf8', timeout, env: { ...process.env, NO_COLOR: '1' } });
  const after = hermesMcpEntry(readText(file));
  if (!sameEntry(after, entry)) return { ok: false, backup, error: tail(r) || `exit ${r.status}` };
  // the entry under the old name goes only after the new one is there (a failure leaves both – harmless)
  if (old) spawnSync(bin, [...pre, 'mcp', 'remove', old], { input: 'y\n', encoding: 'utf8', timeout, env: { ...process.env, NO_COLOR: '1' } });
  const state = before || old ? 'updated' : 'added';
  if (after.enabled === false) return { ok: true, state, backup, warning: `Hermes could not connect to the server and saved it disabled – check with: ${first} mcp test ${CONTROL_SERVER}` };
  return { ok: true, state, backup };
}

/** Adds (or updates) the entry in agy's global MCP config. → like installHermes. */
export function installAntigravity(entry, { command = defaultAntigravityCommand(), timeout = 60_000 } = {}) {
  const { bin, pre, first } = cli(command);
  if (!commandExists(command)) return { ok: false, missing: true, error: `"${first}" not found in PATH` };
  const before = agyMcpEntry();
  const old = agyLegacyName();
  if (sameEntry(before, entry) && before.enabled !== false && !old) return { ok: true, state: 'unchanged' };
  const backup = backupFile(agyMcpFile(), 'agy-mcp_config');
  const r = spawnSync(bin, [...pre, 'mcp', 'add', CONTROL_SERVER, '--', entry.command, ...entry.args], { encoding: 'utf8', timeout, env: { ...process.env, NO_COLOR: '1' } });
  const after = agyMcpEntry();
  if (r.error || r.status !== 0 || !sameEntry(after, entry)) return { ok: false, backup, error: tail(r) || `exit ${r.status}` };
  if (old) spawnSync(bin, [...pre, 'mcp', 'remove', old], { encoding: 'utf8', timeout, env: { ...process.env, NO_COLOR: '1' } });
  const state = before || old ? 'updated' : 'added';
  if (after.enabled === false) return { ok: true, state, backup, warning: `the entry is disabled in agy – enable it: ${first} mcp enable ${CONTROL_SERVER}` };
  return { ok: true, state, backup };
}
