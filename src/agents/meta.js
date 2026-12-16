// Leaf agent metadata, CLI defaults, and shared primitive constants/validators.
// Zero imports from higher layers of src/ (only brand.js and registry.js).
import os from 'node:os';
import path from 'node:path';
import { envVar, experimentalCodex } from '../core/brand.js';
import { defaultCommand, splitCommand } from '../core/registry.js';

/**
 * Agents of live sessions and the project's main agent: Claude Code (default), Hermes Agent,
 * Google Antigravity CLI (`agy`), or OpenAI Codex CLI (`codex`, when enabled).
 */
export const AGENTS = ['claude', 'hermes', 'antigravity', ...(experimentalCodex() ? ['codex'] : [])];
/** Agents that can run a task (an automation). */
export const TASK_AGENTS = [...AGENTS];
/** Agents of a chat (chat.js: one headless run per message, files only). */
export const CHAT_AGENTS = ['claude', 'hermes'];
/** Frozen list of enabled adapter IDs in registry order. */
export const ADAPTER_IDS = Object.freeze([...AGENTS]);

export const isAgentId = (a) => typeof a === 'string' && ADAPTER_IDS.includes(a);

/** The agent check domek runs on (and its Apply / Discuss chats) for a main agent. */
export const reviewAgentFor = (main) => (CHAT_AGENTS.includes(main) ? main : 'claude');

export const AGENT_LABELS = {
  claude: 'Claude Code',
  hermes: 'Hermes Agent',
  antigravity: 'Google Antigravity',
  codex: 'OpenAI Codex',
};

/** Hermes CLI: DOMEK_HERMES_BIN (tests) or "hermes" on PATH; a task's own "command" overrides it. */
export const defaultHermesCommand = () => envVar('HERMES_BIN') || 'hermes';
/** Google Antigravity CLI: DOMEK_AGY_BIN (tests) or "agy" on PATH; a task's own "command" overrides it. */
export const defaultAntigravityCommand = () => envVar('AGY_BIN') || 'agy';
/** OpenAI Codex CLI: DOMEK_CODEX_BIN (tests) or "codex" on PATH; a task's own "command" overrides it. */
export const defaultCodexCommand = () => envVar('CODEX_BIN') || 'codex';

/** Default CLI command for any agent id (falls back to Claude). */
export function agentDefaultCommand(agent) {
  if (agent === 'hermes') return defaultHermesCommand();
  if (agent === 'antigravity') return defaultAntigravityCommand();
  if (agent === 'codex') return defaultCodexCommand();
  return defaultCommand();
}

/** Fallback CLI command for an existing entry (matches each adapter's sessionCommand). */
export function agentSessionCommand(agent, run = {}, projectCommand = null) {
  if (agent === 'hermes') return run.command || defaultHermesCommand();
  if (agent === 'antigravity') return run.command || defaultAntigravityCommand();
  if (agent === 'codex') return run.command || defaultCodexCommand();
  return run.claudeCommand || run.command || projectCommand || defaultCommand();
}

/** Whether an agent accepts arbitrary free-text model names (true for Hermes, Antigravity, Codex; false for Claude). */
export const agentFreeModel = (agent) => agent === 'hermes' || agent === 'antigravity' || agent === 'codex';

/** Codex's home (its auth.json, config.toml, sessions/): $CODEX_HOME, else ~/.codex. */
export const codexHome = (env = process.env) => (env.CODEX_HOME ? path.resolve(env.CODEX_HOME) : path.join(os.homedir(), '.codex'));

/** CLI command as [binary, ...leading-args]. */
export function commandParts(command) {
  return splitCommand(command || defaultCommand());
}

/** A session id given to --resume / --session-id / --conversation: never empty, never starting with "-". */
export const SESSION_ID_RE = /^[A-Za-z0-9][\w.-]{0,127}$/;
export const validSessionId = (id) => typeof id === 'string' && SESSION_ID_RE.test(id);

export const SESSION_NAME = 'Custom session';

export const CHAT_PERMISSION_MODES = ['ask', 'acceptEdits', 'auto', 'plan', 'dontAsk', 'bypassPermissions'];
export const CHAT_DEFAULT_MODE = 'ask';
export const HERMES_CHAT_MODES = ['rules', 'yolo'];
export const HERMES_DEFAULT_MODE = 'rules';
export const AGENT_TOOL = /^(Agent|Task)$/;

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const HERMES_ID_RE = /^[\w.-]{1,120}$/;
