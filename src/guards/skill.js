// The domek skill (skill/SKILL.md, Agent Skills format): lets an agent create/edit automations. 070 M0: not only
// Claude Code – the same SKILL.md is copied into each agent's own global skills folder:
// - claude:      ~/.claude/skills/domek/ (or $CLAUDE_CONFIG_DIR/skills, or $DOMEK_SKILLS_DIR)
// - hermes:      $HERMES_HOME/skills/domek/ (~/.hermes/skills; Hermes finds SKILL.md files recursively there)
// - antigravity: ~/.gemini/config/skills/domek/ (agy's global customization root; name = folder name, or agy drops it)
// A file that is there and differs from ours is copied to ~/.domek/backup/ before it is replaced.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { envVar, SKILL_NAME, LEGACY_SKILL_NAMES } from '../core/brand.js';
import { homeDir } from '../core/registry.js';

export { SKILL_NAME };
const SOURCE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'skill', 'SKILL.md');

/** The agents the skill can be installed for (ids of src/agents.js). */
export const SKILL_AGENTS = ['claude', 'hermes', 'antigravity'];

const nonEmpty = (v) => typeof v === 'string' && v.trim() !== '';
export const hermesHomeDir = (env = process.env) => (nonEmpty(env.HERMES_HOME) ? env.HERMES_HOME : path.join(os.homedir(), '.hermes'));
/** agy's global customization root (skills/, mcp_config.json). */
export const agyConfigDir = () => path.join(os.homedir(), '.gemini', 'config');

/** Claude Code's skills folder (kept as the no-argument form: older callers and tests use it). */
export function skillsDir(agent = 'claude') {
  // (108: each agent's own skills folder in its own home – files of that agent, not adapter behaviour)
  if (agent === 'hermes') return path.join(hermesHomeDir(), 'skills');
  if (agent === 'antigravity') return path.join(agyConfigDir(), 'skills');
  return envVar('SKILLS_DIR') || path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'skills');
}

export const skillPath = (agent = 'claude') => path.join(skillsDir(agent), SKILL_NAME, 'SKILL.md');

/** 'current' | 'outdated' | 'missing' */
export function skillStatus(agent = 'claude') {
  try {
    return fs.readFileSync(skillPath(agent), 'utf8') === fs.readFileSync(SOURCE, 'utf8') ? 'current' : 'outdated';
  } catch {
    return 'missing';
  }
}

const stamp = () => new Date().toISOString().replace(/[:.]/g, '-');
/**
 * Copies `file` (if it exists) to ~/.domek/backup/<label>-<time>/<name> before domek.sh changes it (070: nothing is
 * overwritten without a copy). → the copy's path, or null when there was nothing to copy.
 */
export function backupFile(file, label) {
  if (!fs.existsSync(file)) return null;
  const dir = path.join(homeDir(), 'backup', `${label}-${stamp()}`);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const out = path.join(dir, path.basename(file));
  fs.copyFileSync(file, out);
  try {
    fs.chmodSync(out, 0o600);
  } catch {}
  return out;
}

/**
 * Installs or updates the skill for one agent (default Claude Code – update.js, the TUI and the app call it bare).
 * Idempotent: nothing is written when the copy is current. Returns the status before installing; the backup of a
 * replaced file (if any) is in installSkill.lastBackup.
 */
export function installSkill(agent = 'claude') {
  const before = skillStatus(agent);
  installSkill.lastBackup = null;
  // the skill was called zenobot (all agents) and cc-scheduler (Claude) before the renames – two skills for the same
  // thing would confuse the agent
  removeLegacySkills(agent);
  if (before !== 'current') {
    if (before === 'outdated') installSkill.lastBackup = backupFile(skillPath(agent), `skill-${agent}`);
    fs.mkdirSync(path.dirname(skillPath(agent)), { recursive: true });
    fs.copyFileSync(SOURCE, skillPath(agent));
  }
  return before;
}

export function uninstallSkill(agent = 'claude') {
  fs.rmSync(path.join(skillsDir(agent), SKILL_NAME), { recursive: true, force: true });
  removeLegacySkills(agent);
}

function removeLegacySkills(agent) {
  for (const n of LEGACY_SKILL_NAMES) fs.rmSync(path.join(skillsDir(agent), n), { recursive: true, force: true });
}
