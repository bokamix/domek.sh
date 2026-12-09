// The environment for processes domek.sh starts (claude, Hermes, a shell in a terminal).
// When domek itself runs inside a Claude Code session (e.g. `domek serve` started from its Bash tool), it
// inherits that session's variables (CLAUDECODE, CLAUDE_CODE_SESSION_ID, CLAUDE_CODE_CHILD_SESSION…). A claude
// started with them takes itself for that session's child and does not write its own transcript
// (~/.claude/projects/<cwd>/<id>.jsonl) – the Messages view then stays empty (041). Kept: CLAUDE_CONFIG_DIR,
// ANTHROPIC_*, MCP_TOOL_TIMEOUT and everything else the user or domek set on purpose.

const DROP = new Set(['CLAUDECODE', 'CLAUDE_PID', 'CLAUDE_EFFORT']);

/** Whether a variable belongs to the parent Claude Code session (and must not reach a process domek starts). */
// CLAUDE_CODE_OAUTH_TOKEN (from `claude setup-token`) is the user's own sign-in for unattended runs – kept
export const parentSessionVar = (k) => DROP.has(k) || (k.startsWith('CLAUDE_CODE_') && k !== 'CLAUDE_CODE_OAUTH_TOKEN');

/** A copy of env without the parent Claude Code session's variables; extra is added after the cleaning. */
export function cleanAgentEnv(env = process.env, extra = {}) {
  const out = {};
  for (const [k, v] of Object.entries(env)) if (!parentSessionVar(k)) out[k] = v;
  return Object.assign(out, extra);
}
