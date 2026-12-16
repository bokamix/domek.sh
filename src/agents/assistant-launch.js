// 223 e2: how each agent gets the Assistant's MCP server for ONE session – the `assistant` part of its adapter. Never a
// change of the user's own configuration (~/.hermes, ~/.codex, ~/.gemini), never a mode that skips approvals.
//
// { server?      – the name of the server in this agent (default: domek-control)
//   blocked?()   – why it cannot be the Assistant on this computer right now (one sentence), or null; cheap, at every start
//   minVersion?  – { at: [numbers], of(text) → [numbers] | null, text } – an older CLI has no such option
//   args({ entry, tools, dir }) – argv of every start (new, continued, woken, taken over); may write files in dir (the
//                  Assistant's data folder) or in its working folder
//   env?({ dir }) – environment of every start }
//
// The marker DOMEK_ASSISTANT is in the server's own env here: send_message / answer / start_session only make drafts. The
// user may have a domek-control of their own (Settings → Agents installs one) without it: each agent below makes sure the
// session's entry wins over it, and the server itself also looks whose process it belongs to (control-mcp.js draftMode).
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { CONTROL_SERVER, LEGACY_CONTROL_SERVERS, hermesConfigFile, hermesMcpEntry } from './agent-mcp.js';
import { agyHome } from './antigravity-live.js';
import { envVar } from '../core/brand.js';

/** Tools that write to sessions – in the Assistant they only make drafts. */
const DRAFTING = ['send_message', 'answer', 'start_session'];
/** The server's name where the user's own entry cannot be overridden by name. */
export const OWN_SERVER = 'domek-assistant';
const TOOL_TIMEOUT_SEC = 330; // wait_run / wait_reply wait up to 300 s

const read = (f) => {
  try {
    return fs.readFileSync(f, 'utf8');
  } catch {
    return null;
  }
};
function writePrivate(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${randomBytes(3).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

// ---------- OpenAI Codex ----------
// `-c key=value` (repeatable, TOML values) is laid over config.toml for this process only, also with `resume` / `fork`
// (codex-rs/cli/src/main.rs prepend_config_flags). An override of mcp_servers also keeps Codex off its shared background
// server (codex-rs/tui/src/daemon_startup.rs config_exclusion), so the MCP server is a child of this very process.
// A JSON string is a TOML basic string.
export const codexAssistant = {
  args({ entry, tools }) {
    const k = `mcp_servers.${CONTROL_SERVER}`;
    const t = (v) => JSON.stringify(v);
    const set = [
      [`${k}.command`, t(entry.command)],
      [`${k}.args`, t(entry.args)],
      ...Object.entries(entry.env).map(([n, v]) => [`${k}.env.${n}`, t(String(v))]),
      [`${k}.enabled`, 'true'],
      [`${k}.tool_timeout_sec`, String(TOOL_TIMEOUT_SEC)],
      ...tools.map((n) => [`${k}.tools.${n}.approval_mode`, t('approve')]), // run_task still asks
    ];
    return set.flatMap(([key, v]) => ['-c', `${key}=${v}`]);
  },
};

// ---------- Hermes Agent ----------
// Hermes lays a "managed scope" over the user's config.yaml, leaf by leaf: $HERMES_MANAGED_DIR/config.yaml (its
// website/docs/user-guide/managed-scope.md) – read by this process only, never saved into the user's file. Its home (sign-in,
// history, skills, memory) stays the user's. A computer that has a managed scope already keeps it: no Assistant there.
// --cli: the classic interface – the TUI may join a session in another running Hermes, which has no such layer.
const MANAGED = 'hermes-managed';
export const hermesAssistant = {
  minVersion: {
    at: [2026, 6, 19],
    of: (text) => /\((\d{4})\.(\d+)\.(\d+)/.exec(String(text || ''))?.slice(1).map(Number) || null,
    text: 'This Hermes is too old to get tools for one session only – update it (hermes update).',
  },
  blocked({ env = process.env, system = '/etc/hermes' } = {}) {
    if (String(env.HERMES_MANAGED_DIR || '').trim() || fs.existsSync(system)) return 'Hermes on this computer has settings managed by an administrator, and the Assistant’s tools cannot be added next to them.';
    const own = read(hermesConfigFile(env));
    if ([CONTROL_SERVER, ...LEGACY_CONTROL_SERVERS].some((n) => hermesMcpEntry(own, n)?.url)) return `Hermes has a remote ${CONTROL_SERVER} server of its own, which the Assistant cannot replace for one session.`;
    return null;
  },
  args({ entry, tools, dir }) {
    const own = read(hermesConfigFile());
    const servers = { [CONTROL_SERVER]: { command: entry.command, args: entry.args, env: entry.env, enabled: true, timeout: TOOL_TIMEOUT_SEC, tools: { include: tools } } };
    for (const n of LEGACY_CONTROL_SERVERS) if (hermesMcpEntry(own, n)) servers[n] = { enabled: false };
    writePrivate(path.join(dir, MANAGED, 'config.yaml'), { mcp_servers: servers }); // JSON is YAML
    return ['--cli'];
  },
  env: ({ dir }) => ({ HERMES_MANAGED_DIR: path.join(dir, MANAGED) }),
};

// ---------- Google Antigravity ----------
// agy reads MCP servers of one folder from <folder>/.agents/mcp_config.json (antigravity.google/docs/mcp; after the folder is
// trusted) – the Assistant's folder is ours. Which of two servers with one name wins is not documented, so this one has a
// name of its own, and `--settings` (this session only, never saved) denies the writing tools of the user's entry:
// deny wins over everything. The permission lists of --settings may stand in for the user's: theirs go along.
const agySettings = () => path.join(agyHome(), 'settings.json');
export const antigravityAssistant = {
  server: OWN_SERVER,
  minVersion: {
    at: [1, 5, 24],
    of: (text) => /(\d+)\.(\d+)\.(\d+)/.exec(String(text || ''))?.slice(1).map(Number) || null,
    text: 'This Antigravity CLI is too old to get permissions for one session only – update it (agy update).',
  },
  // off until a run with the real agy confirms what its documentation says (the folder's MCP config, the deny rules, the
  // process tree): without that nobody knows that a message is always a draft. DOMEK_ASSISTANT_AGY=1 turns it on.
  blocked({ env = process.env } = {}) {
    if (String(env.AGY_ENABLE_SHARED_SERVER || '').trim()) return 'Antigravity runs with its shared server here (AGY_ENABLE_SHARED_SERVER), which does not get the settings of one session.';
    return envVar('ASSISTANT_AGY', env) === '1' ? null : 'Not available yet: it is not confirmed that Antigravity always asks for your OK before a message goes out.';
  },
  args({ entry, tools, dir, cwd }) {
    const text = read(agySettings());
    let own = {};
    try {
      own = JSON.parse((text || '{}').replace(/^﻿/, '')).permissions || {};
    } catch {
      throw new Error(`Antigravity's settings could not be read (${agySettings()}) – fix the file first, your permission rules have to stay in force`);
    }
    writePrivate(path.join(cwd, '.agents', 'mcp_config.json'), { mcpServers: { [OWN_SERVER]: { command: entry.command, args: entry.args, env: entry.env } } });
    const list = (k) => (Array.isArray(own[k]) ? own[k].filter((x) => typeof x === 'string') : []);
    const permissions = {
      ...own,
      allow: [...new Set([...list('allow'), ...tools.map((t) => `mcp(${OWN_SERVER}/${t})`)])],
      deny: [...new Set([...list('deny'), ...[CONTROL_SERVER, ...LEGACY_CONTROL_SERVERS].flatMap((s) => DRAFTING.map((t) => `mcp(${s}/${t})`))])],
    };
    const file = path.join(dir, 'assistant-agy-settings.json');
    writePrivate(file, { permissions });
    return ['--settings', file];
  },
};

/** Is this version (of its `--version`) below minVersion? Unknown = no: the CLI then says itself what it does not know. */
export function tooOld(part, text) {
  const v = part?.minVersion?.of(text);
  if (!v) return false;
  const at = part.minVersion.at;
  for (let i = 0; i < at.length; i++) if (v[i] !== at[i]) return v[i] < at[i];
  return false;
}
