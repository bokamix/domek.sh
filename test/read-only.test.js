// 234 e3: the read-only check of a "readOnly" automation run (src/guards/read-only.js) and its hook wiring.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'ro-home-'));
process.env.CCS_HOME = HOME;
process.env.CCS_NO_DISCOVERY = '1';

const { readOnlyCommand, readOnlyToolCall } = await import('../src/guards/read-only.js');
const { hookOutput, runHook } = await import('../src/guards/defer-hook.js');
const { runSettings } = await import('../src/guards/run-settings.js');
const { claudeRunArgs } = await import('../src/sessions/run-args.js');

const ALLOWED = [
  'git log --oneline -20',
  'git -C /tmp/x log --since="2 days ago" --stat',
  'git --no-pager diff HEAD~1 -- src',
  'git show HEAD:README.md',
  'git status --short',
  'git branch -a',
  'git branch --show-current',
  'git branch --list "feat/*"',
  'git rev-parse HEAD',
  'git stash list',
  'git remote -v',
  'git reflog',
  'git tag',
  'git tag --list "v*"',
  'ls -la src',
  'cat README.md | head -50',
  'tail -n 20 log.txt',
  'grep -rn "TODO" src | wc -l',
  'rg -n foo src',
  'find . -name "*.js" -not -path "./node_modules/*"',
  'sort -u list.txt | uniq -c',
  'jq .version package.json',
  'date +%F',
  'date -d "7 days ago" +%F',
  'date -u -Iseconds',
  'pwd',
  'stat package.json',
  'wc -l $(git ls-files)',
  'git log 2>/dev/null || echo none',
  'grep foo file 2>&1',
  'cd src && ls',
  'cat <<EOF\nhello\nEOF',
  'diff <(git show HEAD:a.js) a.js',
];

const REFUSED = [
  'git log --output=/tmp/x',
  'git log -1 --output /tmp/x',
  'git diff --ext-diff',
  'git -c core.pager=evil log',
  'git -c diff.external=sh diff',
  'git grep -Ovim foo',
  'git commit -m x',
  'git push',
  'git checkout main',
  'git reset --hard',
  'git branch newbranch',
  'git branch -D old',
  'git branch -m a b',
  'git tag v1',
  'git tag -a v1 -m x',
  'git stash',
  'git stash pop',
  'git remote add x y',
  'git reflog expire --all',
  'echo hi > out.txt',
  'echo hi >> out.txt',
  'ls &> listing.txt',
  'cat a | tee b',
  'ls; rm -rf x',
  'ls && touch x',
  'ls || mv a b',
  'echo $(rm -rf x)',
  'echo `touch y`',
  'cat <(touch z)',
  'ls > >(cat)',
  'sh -c "ls"',
  'bash -c "git log"',
  'eval ls',
  'env ls',
  'xargs rm < list',
  'find . | xargs rm',
  'sudo ls',
  'GIT_EXTERNAL_DIFF=evil git diff',
  'X=1',
  'find . -delete',
  'find . -name x -exec rm {} \\;',
  'find . -fprint out.txt',
  'sort -o out.txt in.txt',
  'sort --output=out.txt in.txt',
  'uniq in.txt out.txt',
  'rg --pre ./evil foo',
  'date -s "2020-01-01"',
  'date 0101010120',
  'tree -o out.txt',
  'file -C -m magic',
  'sed -i s/a/b/ f',
  'awk \'{print > "x"}\' f',
  'python3 -c "open(\'x\',\'w\')"',
  'node -e "1"',
  'npm test',
  'curl -o x http://example.com',
  'cp a b',
  'mkdir x',
  './script.sh',
  '/bin/rm x',
  '$CMD foo',
  'cat <<EOF > out\nx\nEOF',
  'for f in *; do rm $f; done',
  '',
  // abbreviated long options and short clusters
  'git grep -lOrm TODO',
  'git grep --open-files=rm TODO',
  'git diff --ext-d',
  'git log --outp=/tmp/x',
  'git branch --del old',
  'git branch -vd old',
  'git tag -fa v1',
  'sort --outp=x f',
  'sort --compress-prog=sh f',
  'sort -nro x f',
  'tree -ao x',
  'file --comp -m magic',
  'rg --hostname-bin ./x foo',
  'ls\nrm x',
  'ls\n\ntouch y',
];

test('allowed short clusters and look-alike long options still pass', () => {
  for (const c of ['git log --oneline --output-indicator-new=+', 'git grep -n -i todo', 'git branch -av', 'git branch --sort=-committerdate --format="%(refname)"', 'git tag -n -l', 'sort -k2 -n -r f', 'tree -a -L 2', 'rg --pre-glob "*.gz" foo', 'file -b x']) assert.equal(readOnlyCommand(c), null, c);
});

test('the Inbox control server: reading tools pass, actions are refused', () => {
  assert.equal(readOnlyToolCall('mcp__domek-control__list_tasks', {}), null);
  assert.equal(readOnlyToolCall('mcp__domek-control__get_result', {}), null);
  for (const t of ['start_session', 'send_message', 'answer', 'run_task']) assert.ok(readOnlyToolCall(`mcp__domek-control__${t}`, {}), t);
});

test('the hook prints a refusal when it fails itself (readOnly)', async () => {
  const { readOnlyCrashOutput } = await import('../src/guards/defer-hook.js');
  assert.equal(readOnlyCrashOutput().hookSpecificOutput.permissionDecision, 'deny');
  const { ASSISTANT_CONTROL_SERVER } = await import('../src/sessions/assistant-env.js');
  assert.equal(ASSISTANT_CONTROL_SERVER, 'domek-control'); // read-only.js names it
});

test('read-only commands are allowed', () => {
  for (const c of ALLOWED) assert.equal(readOnlyCommand(c), null, `should allow: ${c}`);
});

test('everything that may write or run a program is refused', () => {
  for (const c of REFUSED) assert.ok(readOnlyCommand(c), `should refuse: ${JSON.stringify(c)}`);
});

test('tools: reading and the own output tools pass, writing tools and other MCP servers are refused', () => {
  for (const t of ['Read', 'Grep', 'Glob', 'LS', 'TodoWrite', 'ToolSearch', 'mcp__domek__submit_output', 'mcp__domek__get_inputs']) assert.equal(readOnlyToolCall(t, {}), null, t);
  for (const t of ['Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'WebFetch', 'Task', 'mcp__github__create_issue', 'mcp__domekx__a', '']) assert.ok(readOnlyToolCall(t, {}), t);
  assert.ok(readOnlyToolCall('Bash', { command: 'git log --output=/tmp/x' }));
  assert.equal(readOnlyToolCall('Bash', { command: 'git log -3' }), null);
});

test('hook: --read-only denies before anything else, even with no roots', () => {
  const ev = (tool, input) => ({ hook_event_name: 'PreToolUse', tool_name: tool, tool_input: input });
  const deny = hookOutput('ro-run-1', ev('Bash', { command: 'git log --output=/tmp/x' }), new Date(), { roots: [], readOnly: true });
  assert.equal(deny?.hookSpecificOutput?.permissionDecision, 'deny');
  assert.match(deny.hookSpecificOutput.permissionDecisionReason, /may only read/);
  assert.equal(hookOutput('ro-run-1', ev('Write', { file_path: '/tmp/a', content: 'x' }), new Date(), { roots: [], readOnly: true })?.hookSpecificOutput?.permissionDecision, 'deny');
  // a read passes the read-only check (no output: Claude's own flow decides)
  assert.equal(hookOutput('ro-run-1', ev('Bash', { command: 'git log -1' }), new Date(), { roots: [], readOnly: true }), null);
  // not readOnly: the same write is not refused by this check
  assert.notEqual(hookOutput('ro-run-2', ev('Bash', { command: 'git log --output=/tmp/x' }), new Date(), null)?.hookSpecificOutput?.permissionDecision, 'deny');
});

test('hook process: --read-only flag from argv, unreadable input fails closed', async () => {
  let out = '';
  await runHook(['--run', 'ro-run-3', '--read-only'], { stdin: async () => JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'echo x > y' } }), write: async (s) => (out = s) });
  assert.equal(JSON.parse(out).hookSpecificOutput.permissionDecision, 'deny');
  out = '';
  await runHook(['--run', 'ro-run-3', '--read-only'], { stdin: async () => '{"hook_event_name":"PreToolUse", broken', write: async (s) => (out = s) });
  assert.equal(JSON.parse(out).hookSpecificOutput.permissionDecision, 'deny');
  out = '';
  await runHook(['--run', 'ro-run-3'], { stdin: async () => '{"hook_event_name":"PreToolUse", broken', write: async (s) => (out = s) });
  assert.equal(out, '');
});

test('settings of a readOnly run: hook with --read-only and deny rules for the writing tools', () => {
  const s = runSettings({ id: 'r1', agent: 'claude', readOnly: true, permissionMode: 'dontAsk' }, { projectDir: '/tmp/p' });
  assert.match(s.hooks.PreToolUse[0].hooks[0].command, /--read-only/);
  for (const t of ['Write', 'Edit', 'MultiEdit', 'NotebookEdit']) assert.ok(s.permissions.deny.includes(t), t);
  const n = runSettings({ id: 'r2', agent: 'claude', permissionMode: 'auto' }, { projectDir: '/tmp/p' });
  assert.doesNotMatch(n.hooks.PreToolUse[0].hooks[0].command, /--read-only/);
  assert.ok(!n.permissions.deny.includes('Write'));
});

test('a readOnly run is never started without its hook (own --settings in the command)', () => {
  const run = { id: 'r3', agent: 'claude', readOnly: true, sessionId: 's', name: 'n', cwd: os.tmpdir() };
  assert.throws(() => claudeRunArgs({ projectDir: os.tmpdir(), run, resume: false, io: null, pre: ['--settings', '/x.json'] }), /may only read/);
  const args = claudeRunArgs({ projectDir: os.tmpdir(), run, resume: false, io: null, pre: [] });
  assert.ok(args.includes('--settings'));
  assert.equal(args[args.indexOf('--permission-mode') + 1], 'dontAsk');
});
