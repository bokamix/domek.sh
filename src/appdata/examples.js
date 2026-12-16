// Ready examples of an automation for a project / the Inbox that has none yet (217): the Automations card shows them as
// buttons, a click opens the New automation form filled in – nothing is saved or started here. Where a recipe
// (recipes/*.json) fits, its name, schedule, prompt, outputs and check are used as they are.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gitRootOf } from '../guards/context.js';
import { commandExists } from '../core/registry.js';
import { describeSchedule, parseSchedule } from '../core/schedule.js';

const RECIPES = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'recipes');
const MAX = 4;
/** The prefix of the id that asks taskForm for an example (an automation's own id never has a colon). */
export const EXAMPLE_PREFIX = 'example:';

const summaryOut = (description) => [{ name: 'summary', type: 'text', description }];

/**
 * needs: 'github' – a repository with a github.com remote and the gh command · 'git' – a repository · none – any
 * folder; any: only outside a repository (where the ones above do not fit). In the order they are offered.
 */
const PROJECT = [
  { id: 'pr-review', needs: 'github', label: 'Review open pull requests', recipe: 'morning-pr-review.json' },
  {
    id: 'daily-changes',
    needs: 'git',
    label: 'Summarize the day’s changes',
    values: {
      name: 'Daily summary of changes',
      schedule: 'weekdays 17:00',
      prompt:
        'Summarize what changed in this repository today. Use `git log --all --since=midnight --stat` and look at the diffs of the bigger commits; also check `git status` for work that is not committed yet. Write at most 10 short lines in plain words: what was added, fixed or removed and why it matters, then anything that looks unfinished or risky (file:line). If nothing changed today, say so in one line. Do not edit any files, do not commit and do not push. Submit the text as the output "summary".',
      outputs: summaryOut('what changed today, in plain words'),
      check: 'the summary matches the commits of today in git log (or says that nothing changed); no files were changed',
    },
  },
  { id: 'nightly-tests', needs: 'git', label: 'Run the tests every night', recipe: 'nightly-tests.json' },
  { id: 'dependency-audit', needs: 'git', label: 'Check dependencies', recipe: 'weekly-dependency-audit.json' },
  {
    id: 'folder-changes',
    any: true,
    label: 'Summarize changed files',
    values: {
      name: 'Daily summary of changed files',
      schedule: 'weekdays 17:00',
      prompt:
        'Find the files in this folder that were added or changed in the last 24 hours (skip hidden folders and caches) and read the ones that are text or documents. Write at most 10 short lines: what is new, what changed and anything that looks unfinished. If nothing changed, say so in one line. Do not edit, move or delete any files. Submit the text as the output "summary".',
      outputs: summaryOut('what changed in the folder in the last 24 hours'),
      check: 'the summary names files that really changed in the last 24 hours (or says that nothing changed); no files were changed',
    },
  },
  {
    id: 'open-todos',
    any: true,
    label: 'List what is left to do',
    values: {
      name: 'Weekly to-do list',
      schedule: 'mon 8:30',
      prompt:
        'Go through the notes and documents in this folder and collect everything that is still to be done: open to-do items, unanswered questions, dates that are close or already past. Write one list, most urgent first, each item with the file it comes from. End with the 3 things to start with this week. If there is nothing open, say so in one line. Do not edit any files. Submit the text as the output "summary".',
      outputs: summaryOut('open items, most urgent first'),
      check: 'every item on the list comes from a file in this folder; no files were changed',
    },
  },
  {
    id: 'proofread',
    any: true,
    label: 'Proofread new documents',
    values: {
      name: 'Proofread new documents',
      schedule: 'fri 15:00',
      prompt:
        'Find the text documents in this folder that were added or changed in the last 7 days and proofread them in their own language: typos, grammar, unclear sentences, numbers or dates that contradict each other. Do not edit the documents. List the corrections per file – the original fragment and what you suggest – with the most important ones first. If there is nothing to correct, say so in one line. Submit the text as the output "summary".',
      outputs: summaryOut('suggested corrections per file'),
      check: 'the corrections quote text that is really in the documents; no files were changed',
    },
  },
];

// The Inbox's automations run in the Assistant's folder with its read tools over every project (domek-control --all).
const READ_ONLY = 'Only read: do not prepare messages to sessions, do not start sessions or automations and do not edit any files.';
const HOME = [
  {
    id: 'morning-brief',
    label: 'Morning brief of all projects',
    values: {
      name: 'Morning brief',
      schedule: 'weekdays 8:30',
      prompt: `Prepare a short brief of all my projects. Use list_projects, then project_timeline and list_sessions for the ones with activity since yesterday morning (since Friday morning if today is Monday), and list_tasks for automations whose last run failed. Write: 1) what got done, one line per project; 2) what waits for me – sessions with a question, failed automations; 3) the 3 things to start with today and why. Skip projects without activity. ${READ_ONLY} Submit the text as the output "summary".`,
      outputs: summaryOut('the brief: done, waiting for me, what to start with'),
      check: 'the brief names real projects and has what got done, what waits and what to start with (or says that nothing happened)',
    },
  },
  {
    id: 'unfinished',
    label: 'Find unfinished sessions',
    values: {
      name: 'Unfinished sessions',
      schedule: 'mon 9:00',
      prompt: `Find work that was started and then left. Use list_projects and list_sessions, and session_summary for sessions of the last 14 days that ended or went quiet without finishing what was asked. List at most 10, most important first: the project, the session, what is missing and the next step. Leave out sessions that are done or working right now. If there are none, say so in one line. ${READ_ONLY} Submit the text as the output "summary".`,
      outputs: summaryOut('unfinished sessions and the next step of each'),
      check: 'every item names a real project and session and says what is missing (or the result says there are none)',
    },
  },
  {
    id: 'failed-runs',
    label: 'Explain failed automations',
    values: {
      name: 'Failed automations',
      schedule: 'daily 7:30',
      prompt: `Check the automations of all my projects. Use list_projects, then list_tasks for each, and get_result for every automation whose last run failed or ended with a warning. For each one write two lines: what went wrong in plain words and what I should change (the prompt, permissions, time limit or the project itself). If everything is fine, say so in one line. ${READ_ONLY} Submit the text as the output "summary".`,
      outputs: summaryOut('failed automations and how to fix them'),
      check: 'every listed automation really failed or ended with a warning in its last run (or the result says everything is fine)',
    },
  },
  {
    id: 'week-review',
    label: 'Review of the week',
    values: {
      name: 'Weekly review',
      schedule: 'fri 16:00',
      prompt: `Write a review of my week across all projects. Use list_projects and project_timeline for the last 7 days of each, and session_summary where the timeline is not enough. Write one short paragraph per active project: what was finished, what is still open. End with the projects that stood still and 3 suggestions for next week. ${READ_ONLY} Submit the text as the output "summary".`,
      outputs: summaryOut('the week per project and suggestions for the next one'),
      check: 'the review covers the projects with activity in the last 7 days and ends with suggestions',
    },
  },
];

/** The repository's git config file – also of a worktree / submodule, where .git is a file. */
function gitConfigOf(root) {
  const dot = path.join(root, '.git');
  if (fs.statSync(dot).isDirectory()) return path.join(dot, 'config');
  const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dot, 'utf8'));
  if (!m) return null;
  const gitDir = path.resolve(root, m[1].trim());
  const common = path.join(gitDir, 'commondir');
  return path.join(fs.existsSync(common) ? path.resolve(gitDir, fs.readFileSync(common, 'utf8').trim()) : gitDir, 'config');
}

/** 'github' (a github.com remote and gh on PATH) | 'git' | null – from files only, no process is started. */
export function repoKind(dir, { hasGh = () => commandExists('gh') } = {}) {
  const root = gitRootOf(dir);
  if (!root) return null;
  try {
    const file = gitConfigOf(root);
    const urls = file ? fs.readFileSync(file, 'utf8').match(/^\s*url\s*=.*$/gim) || [] : [];
    if (urls.some((u) => /[/@.=\s]github\.com[:/]/i.test(u)) && hasGh()) return 'github';
  } catch {}
  return 'git';
}

/** The form's values of an example, or null when its recipe is not there (an install without recipes/). */
function valuesOf(x) {
  if (x.values) return x.values;
  try {
    const s = JSON.parse(fs.readFileSync(path.join(RECIPES, x.recipe), 'utf8')).schedules[0];
    // the model and the agent stay the user's own defaults – a recipe's "sonnet" means nothing to another agent
    const { name, schedule, prompt, outputs, check, catchUp, timeoutMin } = s;
    return { name, schedule, prompt, outputs, check, ...(catchUp ? { catchUp } : {}), ...(timeoutMin ? { timeoutMin } : {}) };
  } catch {
    return null;
  }
}

/** The buttons of an empty Automations card: [{ id, label, when }], at most 4. */
export function exampleList(dir, { home = false, repo } = {}) {
  const kind = home ? null : repo === undefined ? repoKind(dir) : repo;
  const fits = (x) => home || (x.any ? !kind : x.needs === 'github' ? kind === 'github' : !!kind);
  return (home ? HOME : PROJECT)
    .filter(fits)
    .map((x) => ({ x, v: valuesOf(x) }))
    .filter(({ v }) => v)
    .slice(0, MAX)
    .map(({ x, v }) => ({ id: x.id, label: x.label, when: describeSchedule(parseSchedule(v.schedule)) }));
}

/** What an example puts into the New automation form, or null for an unknown one. */
export function exampleValues(id, { home = false } = {}) {
  const x = (home ? HOME : PROJECT).find((e) => e.id === id);
  return x ? valuesOf(x) : null;
}
