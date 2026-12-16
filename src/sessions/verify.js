// Post-run verification: a small agent (haiku by default, read-only) checks whether
// the task was actually done and returns done | warning | error.
import fs from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { runFile, readStream, loadAcceptedNotes } from '../core/store-io.js';
import { saveRun } from '../core/store-runs.js';
import { transcriptLines } from './transcript.js';
import { cleanAgentEnv } from '../agents/agent-env.js';
import { commandParts } from '../agents/meta.js';
import { commandExists, defaultCommand } from '../core/registry.js';
import { ownRun, NOT_OWN } from '../core/runmeta.js';

export const VERDICTS = ['done', 'warning', 'error'];

const SCHEMA = JSON.stringify({
  type: 'object',
  properties: {
    status: { type: 'string', enum: VERDICTS },
    summary: { type: 'string' },
    steps: { type: 'array', items: { type: 'string' }, maxItems: 8 },
    suggestions: { type: 'array', items: { type: 'string' }, maxItems: 3 },
  },
  required: ['status', 'summary', 'steps', 'suggestions'],
});

const SYSTEM = `You verify tasks that a Claude Code agent ran automatically.
Your only job is to judge whether the described task was ACTUALLY done.
- If the task was supposed to change something (files, a commit, a report in a file), confirm it with your read-only tools (Read, Glob, Grep) and the GIT STATE section of the input (git status, commits and changed files, collected for you). Do not trust the agent's own claims.
- If the task was an answer/analysis, judge whether the final answer actually accomplishes it.
- The transcript lists only the agent's own tool calls: work of sub-agents it delegated to is not in it, and a long one is shortened. Judge the result, not the number of calls you can see.
- Do not change anything. Do not judge things unrelated to the task. Use at most a few tool calls.
Statuses:
- done – the task's result is there and matches the task (the files / commit / answer it asked for). Details you cannot check from here (you have no web access, the transcript is shortened, a source cannot be opened), a process that differed from the prompt while the result is right, and small nitpicks are NOT a reason for a warning: say them in the summary or the suggestions and keep "done".
- warning – the user has to look at it: a required part of the result is missing or wrong, the result is only partly delivered, or a permission denial blocked part of the task, or domek.sh's night guard blocked a command / put back an agent file the run changed (always at least a warning – name it in the summary),
- error – not done, failed, or the answer is off-topic.
A warning is shown to the user as something to fix – use it only when there is something to fix.
summary: 1–3 sentences in English, stating concretely what you confirmed or what is missing; for a warning, start with the problem.
steps: 3–8 short bullet-style items (English) describing what the agent actually did, in order, based on the transcript (e.g. "read git log for the last 24 h", "wrote reports/2026-11-29.md").
suggestions: 0–3 concrete improvements for next time – to the automation's prompt, permission mode, model or schedule (e.g. "name the exact output path", "the agent spent 5 turns finding the repo root – state it", "needs Bash(gh:*) which auto mode denied"). Empty array if the run was clean.`;

const cut = (s, n) => {
  s = String(s ?? '');
  return s.length > n ? s.slice(0, n) + `… [truncated ${s.length - n} chars]` : s;
};

/**
 * Read-only git facts for the verifier, collected here instead of giving it a shell: the verifier gets no Bash
 * at all (even "git diff --output=<file>" can write). argv only, no shell; repo-configured helpers that could
 * run code (fsmonitor, external diff, textconv, pager) are switched off.
 */
export function gitFacts(cwd, since) {
  const git = (args) => {
    const r = spawnSync('git', ['-c', 'core.fsmonitor=false', '-c', 'core.pager=cat', '-c', 'diff.external=', '--no-pager', ...args], {
      cwd,
      encoding: 'utf8',
      timeout: 5000,
      maxBuffer: 1024 * 1024,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' },
    });
    return r.status === 0 ? (r.stdout || '').trim() : null;
  };
  if (git(['rev-parse', '--is-inside-work-tree']) !== 'true') return '(not a git repository)';
  const parts = [
    ['git status --short', git(['status', '--short', '--untracked-files=normal'])],
    [`commits since the run started (${since})`, git(['log', `--since=${since}`, '--no-ext-diff', '--no-textconv', '--stat', '--format=%h %ad %s', '--date=iso', '-n', '20'])],
    ['uncommitted changes (diff --stat)', git(['diff', '--no-ext-diff', '--no-textconv', '--stat'])],
  ];
  return parts.map(([k, v]) => `$ ${k}\n${v ? cut(v, 3000) : '(nothing)'}`).join('\n\n');
}

export function buildVerifyInput(projectDir, run, check) {
  const { events } = readStream(projectDir, run.id);
  const steps = transcriptLines(events)
    .filter((t) => t.kind !== 'info' && t.kind !== 'text')
    .map((t) => `${t.kind === 'tool' ? '→' : t.kind === 'error' ? '✖' : t.kind === 'result' ? '■' : '  ←'} ${t.text}`);
  // the verifier sees only the last 60 steps – it is told so (and how many tool calls ran in all), so it does
  // not take the hidden ones for calls never made (the user's "only one web_extract call" warnings came mostly from
  // sub-agents' work it cannot see and its lack of web access – see SYSTEM – the cut-off adds to that)
  const calls = steps.filter((s) => s.startsWith('→')).length;
  const shown = steps.length > 60 ? [`… (the first ${steps.length - 60} of ${steps.length} steps are not shown here – the agent made ${calls} tool calls in all; do not judge what is not shown as missing)`, ...steps.slice(-60)] : steps;
  // 069 J (P2-10): remarks the user said are not a problem – not a reason for a warning again
  const accepted = run.scheduleId ? (loadAcceptedNotes(projectDir)[run.scheduleId] || []).map((x) => x?.note).filter(Boolean).slice(-10) : [];
  return [
    `Task working directory: ${run.cwd}`,
    `Started: ${run.startedAt}, finished: ${run.finishedAt}, process status: ${run.status}${run.error ? ` (${run.error})` : ''}`,
    '',
    'TASK (prompt given to the agent):',
    cut(run.prompt, 6000),
    run.inputFile ? `(Started by a webhook: the agent also got the HTTP request body as untrusted input data, saved in ${run.inputFile}.)` : '',
    check ? `\nSUCCESS CRITERIA given by the user:\n${cut(check, 2000)}` : '',
    accepted.length ? `\nNOT A PROBLEM (the user reviewed these remarks on earlier runs and accepted them – do not raise them as a warning again):\n${accepted.map((n) => `- ${cut(n, 300)}`).join('\n')}` : '',
    '',
    'TRANSCRIPT (summary of tool calls):',
    shown.join('\n') || '(no tool calls)',
    run.permissionDenials?.length ? `\nPERMISSION DENIALS: ${run.permissionDenials.join(', ')}` : '',
    run.guardWarnings?.length ? `\nNIGHT GUARD: ${run.guardWarnings.join('; ')}` : '',
    run.outputs?.length ? `\nOUTPUTS submitted to domek.sh: ${run.outputs.map((o) => `${o.name}${o.path ? ` (${o.path})` : ''}`).join(', ')}` : '',
    run.missingOutputs?.length ? `MISSING REQUIRED OUTPUTS: ${run.missingOutputs.join(', ')}` : '',
    '',
    "AGENT'S FINAL ANSWER:",
    cut(run.result || '(none)', 6000),
    '',
    'GIT STATE (collected by domek.sh after the run):',
    gitFacts(run.cwd, run.firstStartedAt || run.startedAt), // a continued run (028): since its first leg
  ].join('\n');
}

/** Whether this run needs verification. */
export function needsVerify(run) {
  return !run.verify && ['success', 'error', 'interrupted'].includes(run.status);
}

/**
 * Starts verification (asynchronously, detached process – the result goes to <runId>.verify.json
 * and listRuns() finalizes it). Interrupted runs / runs without a result get a status right away, no agent.
 */
export function startVerify(projectDir, run, { model = 'haiku', check = null } = {}) {
  if (run.status === 'interrupted' || (run.status === 'error' && !run.result)) {
    // 069 H: the run's own error says what happened – the verdict does not repeat it (was shown 3× in the app)
    run.verify = {
      state: 'done',
      status: 'error',
      summary: run.error ? '' : 'the task did not produce a result',
      auto: true,
      checkedAt: new Date().toISOString(),
    };
    saveRun(projectDir, run);
    return run;
  }
  // only entries this domek.sh created – command, folder and settings come from the copy in ~/.domek/runmeta
  if (!ownRun(projectDir, run.id, run)) {
    run.verify = { state: 'done', status: 'warning', summary: `not verified: ${NOT_OWN}`, skipped: true, checkedAt: new Date().toISOString() };
    saveRun(projectDir, run);
    return run;
  }
  // the verifier is always Claude Code: for a Hermes / Antigravity run, the project's Claude command
  const command = run.agent && run.agent !== 'claude' ? run.verifyCommand || defaultCommand() : run.command;
  if (!commandExists(command)) {
    run.verify = {
      state: 'done',
      status: 'warning',
      summary: `verification skipped: Claude Code ("${commandParts(command)[0]}") was not found – the verifier runs on Claude Code. Install it or turn verification off for this task.`,
      skipped: true,
      checkedAt: new Date().toISOString(),
    };
    saveRun(projectDir, run);
    return run;
  }
  const outPath = runFile(projectDir, run.id, 'verify.json');
  const out = fs.openSync(outPath, 'w');
  const err = fs.openSync(runFile(projectDir, run.id, 'verify.err'), 'w');
  const [bin, ...pre] = commandParts(command);
  const args = [
    ...pre,
    '-p',
    '--output-format', 'json',
    '--no-session-persistence',
    '--safe-mode',
    '--strict-mcp-config',
    '--max-budget-usd', '0.10',
    '--model', model,
    '--system-prompt', SYSTEM,
    '--permission-mode', 'dontAsk',
    // read-only tools only – no Bash (git facts are in the input, see gitFacts)
    '--tools', 'Read,Grep,Glob',
    '--allowedTools', 'Read Grep Glob',
    '--json-schema', SCHEMA,
  ];
  let child;
  try {
    child = spawn(bin, args, { cwd: run.cwd, stdio: ['pipe', out, err], detached: true, env: cleanAgentEnv(process.env, { CC_SCHEDULER_VERIFY: run.id }) });
  } catch (e) {
    fs.closeSync(out);
    fs.closeSync(err);
    run.verify = { state: 'done', status: 'warning', summary: `failed to start verification: ${e.message}`, checkedAt: new Date().toISOString() };
    saveRun(projectDir, run);
    return run;
  }
  fs.closeSync(out);
  fs.closeSync(err);
  run.verify = { state: 'checking', pid: child.pid, model, startedAt: new Date().toISOString() };
  saveRun(projectDir, run);
  child.on('error', () => {});
  child.stdin.on('error', () => {});
  child.stdin.end(buildVerifyInput(projectDir, run, check));
  child.unref();
  return run;
}
