// The Assistant (168): one global chat over every project – its folder and the domek-control entry of its chat.
// Kept apart from src/assistant.js (which starts the chat) so src/chat.js can ask "is this the Assistant?" without an
// import cycle. "This is the Assistant" is decided by the folder only (computed here, never read from a run file).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { homeDir, privateDir } from './registry.js';
import { envVar } from './brand.js';

export const ASSISTANT_FOLDER = 'assistant';
/** The domek-control server name in the Assistant's chat (src/control-mcp.js CONTROL_SERVER – not imported: cycle). */
export const ASSISTANT_CONTROL_SERVER = 'domek-control';
/** The bin the MCP entry runs (`domek mcp --all`). */
export const DOMEK_BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'domek.js');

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
