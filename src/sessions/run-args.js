// Per-agent CLI argument builders for automation runs and read-only project reviews.
// Extracted below src/agents/* so adapters do not import src/runner.js or src/review.js.
import fs from 'node:fs';
import path from 'node:path';
import { runFile } from '../core/store-io.js';
import { dataInProject } from '../core/migrate.js';
import { uploadsDir } from '../files/uploads.js';
import { inputsDir, IO_TOOLS, ASSISTANT_RUN_TOOLS, ASSISTANT_RUN_DENIED } from '../mcp/io.js';
import { taskFilesDir } from '../files/taskfiles.js';
import { runSettingsEnabled, deferEnabled, writeRunSettings } from '../guards/run-settings.js';
import { READ_ONLY_BASH_PREFIXES } from '../guards/read-only.js';

const CLAUDE_ONLY_MODELS = new Set(['haiku', 'sonnet', 'opus', 'fable', 'opusplan', 'default']);

export function hermesArgs(schedule) {
  const args = ['chat', '--query-file', '-', '--oneshot', '--format', 'stream-json'];
  if (schedule.model && !CLAUDE_ONLY_MODELS.has(schedule.model)) args.push('-m', schedule.model);
  if (schedule.effort) args.push('--reasoning', schedule.effort);
  if (schedule.permissionMode === 'bypassPermissions') args.push('--yolo');
  return args;
}

/** 234: a "readOnly" automation's built-in tools (--tools) and the only Bash commands it may run (--allowedTools). */
export const READ_ONLY_TOOLS = ['Read', 'Grep', 'Glob', 'Bash'];
// (what these may not do – git log --output=, find -delete, sort -o, > file … – the run's read-only hook refuses)
export const READ_ONLY_BASH = READ_ONLY_BASH_PREFIXES.map((c) => `Bash(${c}:*)`);
export const AGY_MODES ={ auto: 'auto', acceptEdits: 'accept-edits', plan: 'plan' };

export function antigravityArgs(run, { prompt, resume = false, addDirs = [] } = {}) {
  const args = ['--output-format', 'stream-json'];
  if (resume && run.sessionId) args.push('--conversation', run.sessionId);
  if (run.permissionMode === 'bypassPermissions') args.push('--dangerously-skip-permissions');
  else if (AGY_MODES[run.permissionMode]) args.push('--mode', AGY_MODES[run.permissionMode]);
  if (run.model && !CLAUDE_ONLY_MODELS.has(run.model) && !/^claude-/.test(run.model)) args.push('--model', run.model);
  if (run.effort) args.push('--effort', run.effort);
  for (const d of addDirs) args.push('--add-dir', d);
  args.push('-p', String(prompt ?? ''));
  return args;
}

export const codexEffort = (e) => (e === 'max' ? 'xhigh' : e);
/** Codex's own permission flags of a permissionMode: only bypassPermissions has one (else Codex's config decides). */
export const codexPermissionArgs = (mode) => (mode === 'bypassPermissions' ? ['--dangerously-bypass-approvals-and-sandbox'] : []);

export function codexArgs(run, { resume = false, addDirs = [] } = {}) {
  const args = ['exec', '--json', '--skip-git-repo-check', ...codexPermissionArgs(run.permissionMode)];
  if (run.model && !CLAUDE_ONLY_MODELS.has(run.model) && !/^claude-/.test(run.model)) args.push('-m', run.model);
  if (run.effort) args.push('-c', `model_reasoning_effort="${codexEffort(run.effort)}"`);
  for (const d of addDirs) args.push('--add-dir', d);
  if (resume && run.sessionId) args.push('resume', run.sessionId);
  args.push('-');
  return args;
}

/**
 * The run's folders in a data folder outside the project (existing ones, outside the run's cwd): its outbox,
 * its uploads, its inputs/<run>/ (webhook request + answer files) and the task's pinned copies.
 */
export function outsideDataDirs(projectDir, run, io) {
  if (dataInProject(projectDir)) return [];
  const cwd = path.resolve(run.cwd || projectDir);
  const list = [io?.outbox, uploadsDir(projectDir, run.id), inputsDir(projectDir, run.id), run.scheduleId ? taskFilesDir(projectDir, run.scheduleId) : null];
  return list.filter((d) => d && fs.existsSync(d) && d !== cwd && !d.startsWith(cwd + path.sep)).map((d) => path.resolve(d));
}

/** Google Antigravity's argv of a run (adapter src/agents/antigravity.js). */
export function antigravityRunArgs({ projectDir, run, resume, io, prompt, pre }) {
  const cwd = path.resolve(run.cwd || projectDir);
  const outbox = io?.outbox ? path.resolve(io.outbox) : null;
  const addDirs = outbox && outbox !== cwd && !outbox.startsWith(cwd + path.sep) ? [outbox] : [];
  for (const d of outsideDataDirs(projectDir, run, null)) if (!addDirs.includes(d)) addDirs.push(d);
  return [...pre, ...antigravityArgs(run, { prompt, resume, addDirs })];
}

/** OpenAI Codex's argv of a run (adapter src/agents/codex.js). */
export function codexRunArgs({ projectDir, run, resume, io, pre }) {
  const cwd = path.resolve(run.cwd || projectDir);
  const outbox = io?.outbox ? path.resolve(io.outbox) : null;
  const addDirs = outbox && outbox !== cwd && !outbox.startsWith(cwd + path.sep) ? [outbox] : [];
  for (const d of outsideDataDirs(projectDir, run, null)) if (!addDirs.includes(d)) addDirs.push(d);
  return [...pre, ...codexArgs(run, { resume, addDirs })];
}

/** Hermes Agent's argv of a run (adapter src/agents/hermes.js). */
export function hermesRunArgs({ projectDir, run, resume, pre }) {
  const args = [...pre, '--usage-file', runFile(projectDir, run.id, 'usage'), ...hermesArgs({ model: resume ? null : run.model, effort: run.effort, permissionMode: run.permissionMode })];
  if (resume) args.push('--resume', run.sessionId);
  return args;
}

/** Claude Code's argv of a run (adapter src/agents/claude.js). */
export function claudeRunArgs({ projectDir, run, resume, io, pre }) {
  const args = [...pre, '-p', '--output-format', 'stream-json', '--verbose'];
  if (resume) args.push('--resume', run.sessionId);
  else args.push('--session-id', run.sessionId, '--name', `⏰ ${run.name}`);
  // 234: "only reading" – the built-in tools are cut to READ_ONLY_TOOLS and nothing is asked (dontAsk); the run's
  // PreToolUse hook (src/guards/read-only.js) refuses every call that is not reading – over any allow rule of the user's
  // own Claude Code settings. Without that hook (the task's own --settings / --bare) the run is not started.
  const ro = run.readOnly === true;
  if (ro && !runSettingsEnabled(run, pre)) throw new Error('this automation may only read, but its command has its own --settings or --bare, so domek.sh cannot enforce that – remove them from "command"');
  if (ro) args.push('--tools', READ_ONLY_TOOLS.join(','));
  const allowed = [...(io ? [...IO_TOOLS, ...(io.assistant ? ASSISTANT_RUN_TOOLS : [])] : []), ...(ro ? ['Read', 'Grep', 'Glob', ...READ_ONLY_BASH] : [])];
  if (io) args.push('--mcp-config', io.mcpConfig);
  if (allowed.length) args.push('--allowedTools', allowed.join(','));
  if (io?.assistant) args.push('--disallowedTools', ASSISTANT_RUN_DENIED.join(','));
  for (const d of outsideDataDirs(projectDir, run, io)) args.push('--add-dir', d);
  args.push('--permission-mode', ro ? 'dontAsk' : run.permissionMode || 'auto');
  if (runSettingsEnabled(run, pre)) {
    try {
      args.push('--settings', writeRunSettings(run, { projectDir, defer: deferEnabled(run, pre) }));
    } catch (e) {
      if (ro) throw new Error(`this automation may only read, but its read-only settings could not be written: ${e.message}`);
    }
  }
  if (run.model) args.push('--model', run.model);
  if (run.effort) args.push('--effort', run.effort);
  return args;
}

// ---- project review (check domek) schemas & argv builders ----

export const CATEGORIES = ['instructions', 'automation', 'permissions', 'skill', 'recurring-error', 'other'];
export const CHANGE_KINDS = ['file-edit', 'automation-prompt', 'new-automation', 'allowed-tools', 'other'];

export const PROPOSALS_SCHEMA = {
  type: 'object',
  properties: {
    summary: { type: 'string' },
    proposals: {
      type: 'array',
      maxItems: 10,
      items: {
        type: 'object',
        properties: {
          category: { type: 'string', enum: CATEGORIES },
          title: { type: 'string' },
          why: { type: 'string' },
          evidence: { type: 'array', items: { type: 'string' } },
          change: {
            type: 'object',
            properties: {
              kind: { type: 'string', enum: CHANGE_KINDS },
              file: { type: 'string' },
              diff: { type: 'string' },
              scheduleId: { type: 'string' },
              name: { type: 'string' },
              schedule: { type: 'string' },
              prompt: { type: 'string' },
              rule: { type: 'string' },
              text: { type: 'string' },
            },
            required: ['kind'],
          },
        },
        required: ['category', 'title', 'why', 'evidence', 'change'],
      },
    },
  },
  required: ['summary', 'proposals'],
};

/** Hermes Agent's review argv (adapter src/agents/hermes.js): one shot, only the todo toolset. */
export function hermesReviewArgs(run, usageFile, pre) {
  const args = [...pre, '--usage-file', usageFile, 'chat', '--query-file', '-', '--oneshot', '--format', 'stream-json', '-t', 'todo'];
  if (run.model) args.push('-m', run.model);
  return args;
}

/** Claude Code's review argv (adapter src/agents/claude.js). */
export function claudeReviewArgs(run, usageFile, pre) {
  const args = [
    ...pre,
    '-p',
    '--output-format', 'stream-json',
    '--verbose',
    '--session-id', run.sessionId,
    '--name', '🔍 check domek',
    '--safe-mode',
    '--strict-mcp-config',
    '--permission-mode', 'dontAsk',
    '--tools', 'Read,Grep,Glob',
    '--allowedTools', 'Read Grep Glob',
    '--json-schema', JSON.stringify(PROPOSALS_SCHEMA),
  ];
  if (run.model) args.push('--model', run.model);
  return args;
}
