// The Assistant (168): one global chat over every project – its folder and the domek-control entry of its chat.
// Kept apart from src/assistant.js (which starts the chat) so src/chat.js can ask "is this the Assistant?" without an
// import cycle. "This is the Assistant" is decided by the folder only (computed here, never read from a run file).
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { homeDir, privateDir } from '../core/registry.js';
import { envVar } from '../core/brand.js';
import { dataDir } from '../core/store-io.js';

export const ASSISTANT_FOLDER = 'assistant';
/** The domek-control server name in the Assistant's chat (src/control-mcp.js CONTROL_SERVER – not imported: cycle). */
export const ASSISTANT_CONTROL_SERVER = 'domek-control';
/** domek-control tools the Assistant uses without a permission question (run_task still asks: it starts a run). */
export const ASSISTANT_TOOL_NAMES = ['list_projects', 'list_tasks', 'task_status', 'get_result', 'wait_run', 'list_sessions', 'read_messages', 'wait_reply', 'search_sessions', 'session_summary', 'project_timeline', 'draft_status', 'send_message', 'answer', 'start_session'];
export const ASSISTANT_TOOLS = ASSISTANT_TOOL_NAMES.map((n) => `mcp__${ASSISTANT_CONTROL_SERVER}__${n}`);
/** The bin the MCP entry runs (`domek mcp --all`). */
export const DOMEK_BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'bin', 'domek.js');

const real = (p) => {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return path.resolve(p);
  }
};

/** ~/.domek/assistant – the Assistant chat's working folder (created). */
export const assistantDir = () => privateDir(assistantRaw());
/** The same path, not created (and not resolved – the spelling the chat's data folder is keyed by). */
export const assistantRaw = () => path.join(homeDir(), ASSISTANT_FOLDER);
/** The path without creating anything. */
export const assistantPath = () => real(path.join(homeDir(), ASSISTANT_FOLDER));
export const isAssistantDir = (dir) => typeof dir === 'string' && !!dir && real(dir) === assistantPath();

/** $DOMEK_ASSISTANT=1: this domek-control serves the Assistant (set in the entry below). */
export const assistantFromEnv = (env = process.env) => envVar('ASSISTANT', env) === '1';

/** The domek-control entry of the Assistant's chat (--mcp-config): all projects, the Assistant marker in its env. */
export function assistantMcpServers({ execPath = process.execPath } = {}) {
  const env = { ELECTRON_RUN_AS_NODE: '1', DOMEK_ASSISTANT: '1', DOMEK_HOME: envVar('HOME') || homeDir() };
  return { [ASSISTANT_CONTROL_SERVER]: { type: 'stdio', command: execPath, args: [DOMEK_BIN, 'mcp', '--all'], env } };
}

/**
 * 223: what a terminal session of the Assistant is started with – for the `assistant` part of the agent's adapter:
 * { entry: the MCP server (command, args, env with the marker), tools: their names, dir: the Assistant's data folder, cwd:
 * its working folder, mcpConfig: a file with the server for --mcp-config, allowed: the tools in Claude Code's names }. The
 * file is written again before every start (this server's node, nothing a session could have changed).
 */
export function assistantLaunch() {
  const dir = dataDir(assistantRaw());
  const servers = assistantMcpServers();
  const file = path.join(dir, 'assistant-mcp.json');
  const tmp = `${file}.${process.pid}.${randomBytes(3).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ mcpServers: servers }), { mode: 0o600 });
  fs.renameSync(tmp, file);
  return { mcpConfig: file, allowed: ASSISTANT_TOOLS, tools: ASSISTANT_TOOL_NAMES, entry: servers[ASSISTANT_CONTROL_SERVER], dir, cwd: assistantRaw() };
}
