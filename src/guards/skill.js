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
import { projectConfigPath } from '../core/migrate.js';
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

/** Extra CLI args for the "add with Claude" session: no multiple-choice dialogs, plain chat only. */
export const ADD_WITH_CLAUDE_ARGS = ['--disallowedTools=AskUserQuestion']; // single token: the flag is variadic

/** First message for a session that improves an existing automation using the verifier's notes from recent runs. */
export function improveWithClaudePrompt(dir, schedule, runs, focus = null) {
  const notes = runs
    .filter((r) => r.verify?.state === 'done')
    .slice(0, 5)
    .map((r) => {
      const v = r.verify;
      const lines = [`- run ${r.startedAt} – ${v.status.toUpperCase()}: ${v.summary || r.error || ''}`];
      if (v.steps?.length) lines.push(`  steps: ${v.steps.join(' → ')}`);
      if (v.suggestions?.length) lines.push(`  suggestions: ${v.suggestions.join(' | ')}`);
      return lines.join('\n');
    })
    .join('\n');
  // 063 E: "Fix with Claude" on a failed run – the errors of the recent failed runs, also those without a verdict
  const errors = runs
    .filter((r) => (r.status === 'error' || r.status === 'interrupted') && r.verify?.state !== 'done' && r.error)
    .slice(0, 3)
    .map((r) => `- run ${r.startedAt} – ${String(r.status).toUpperCase()}: ${String(r.error).slice(0, 500)}`)
    .join('\n');
  return `/${SKILL_NAME} Improve the automation "${schedule.name}" (id: ${schedule.id}) in ${projectConfigPath(dir)}, based on what happened in its recent runs (verifier notes below). Propose the concrete changes (prompt, check, permission mode, model, schedule) in one plain message, apply them after I agree, keep the id, validate with domek list, then run \`touch "$DOMEK_RETURN_FILE"\` to take me back to the dashboard.${focus ? `\n\nStart from this run – I opened this session from it:\n${String(focus).slice(0, 6000)}` : ''}\n\nRecent runs:\n${notes || '(no verified runs yet – review the prompt itself)'}${errors ? `\n\nRecent failed runs:\n${errors}` : ''}`;
}

/**
 * First message for an interactive Claude session that adds an automation. 081: Claude does not open with a
 * questionnaire – it looks at the project first and its first answer is 2–4 concrete proposals with a schedule
 * (the user picks a number or writes their own). helperKind (external.js) recognises the session by
 * "I want to add a new scheduled automation" + DOMEK_RETURN_FILE – keep both (external.js helperKind also knows the older spellings of the variable).
 */
export function addWithClaudePrompt(dir, draft = '') {
  const d = String(draft || '').trim().slice(0, 6000);
  // 217: "With Claude" in the New automation form – the idea is there already, so no list of proposals first
  if (d) return `/${SKILL_NAME} I want to add a new scheduled automation for this folder (${dir}). I started filling in the form – the draft is at the end. Look around the project quickly (README, the existing automations: \`domek list --dir .\`) and make your FIRST message a short plain message: the automation as you would set it up here (name, when it runs, what the agent does, where the result ends up), what you would change in my draft and why, and at most 2 questions if something is really unclear. Plain chat only – no question dialogs. After my OK, follow the skill: add the entry to this project's config file – the one at \`domek location --path --dir .\` (it is usually outside this folder, in ~/.domek; never create a domek.json here on your own) – then validate it. This session was opened from the domek dashboard: once the entry is saved and validated, give me a short summary and then run \`touch "$DOMEK_RETURN_FILE"\` – that closes this session and takes me back to the dashboard.\n\nMy draft:\n${d}`;
  return `/${SKILL_NAME} I want to add a new scheduled automation for this folder (${dir}). Don't ask me what it should do yet – first look around quickly (README, ROADMAP / topics/ / TODO files if there are any, \`git log --oneline -20\`, the existing automations: \`domek list --dir .\`) and make your FIRST message a numbered list of 2–4 concrete automations that would really help in this project – none that duplicates an existing one. For each: a short name, what the agent does and where the result ends up, and when it runs (e.g. "weekdays 9:00"). End with one line: reply with a number (you can adjust it, e.g. "2, but at 8:00") or describe your own. Plain chat only – no question dialogs. After I choose, follow the skill: show the entry and, after my OK, add it to this project's config file – the one at \`domek location --path --dir .\` (it is usually outside this folder, in ~/.domek; never create a domek.json here on your own) – then validate it. This session was opened from the domek dashboard: once the entry is saved and validated, give me a short summary and then run \`touch "$DOMEK_RETURN_FILE"\` – that closes this session and takes me back to the dashboard.`;
}
