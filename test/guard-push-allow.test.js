// guard.allowPushTo: the guard's rule (checkCommand) still knows the list – a plain push of main to a repository on it;
// every other push to main, any force / delete / mirror push and a push to any other repository stay refused. Since 233
// no live session uses the rule (its hook leaves git to Claude Code's own permissions) and automation runs never passed
// the list, so the field is not used by domek.sh today; these tests keep the rule correct while it stays in the code.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zb-push-allow-')));
process.env.CCS_HOME = path.join(tmp, 'home');
process.env.CCS_NO_DISCOVERY = '1';
process.env.CCS_NO_AUTO_DAEMON = '1';
process.env.CLAUDE_CONFIG_DIR = path.join(tmp, 'claude-cfg');
process.env.HERMES_HOME = path.join(tmp, 'hermes-home');
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const { checkCommand, repoPathOfUrl, pushRemoteUrls } = await import('../src/guards/guard-commands.js');
const { guardAllowPushTo } = await import('../src/core/config.js');
const { writeTerminalHooks, newTerminalKey } = await import('../src/guards/approve.js');
const { runHook: runApproveHook } = await import('../src/guards/approve-hook.js');

const proj = path.join(tmp, 'proj');
fs.mkdirSync(proj, { recursive: true });

const REMOTES = {
  origin: ['git@github.com:acme/app-dev.git'],
  dev: ['https://github.com/acme/app-dev'],
  prod: ['git@github.com:acme/app.git'],
  mixed: ['git@github.com:acme/app-dev.git', 'git@github.com:acme/app.git'],
};
const pushUrls = (dir, remote, branch) => {
  if (remote) return REMOTES[remote] || null;
  return REMOTES[branch === 'main' ? 'origin' : 'prod'];
};
const ctx = (extra = {}) => ({ cwd: proj, roots: [proj], zenoHome: path.join(tmp, 'home'), zenoHomeOnly: true, branch: () => 'main', pushUrls, allowPushTo: ['acme/app-dev'], ...extra });
const ok = (cmd, extra) => assert.equal(checkCommand(cmd, ctx(extra)), null, cmd);
const blocked = (cmd, re, extra) => {
  const r = checkCommand(cmd, ctx(extra));
  assert.ok(r, `expected a block: ${cmd}`);
  if (re) assert.match(r.label, re, cmd);
};

test('repoPathOfUrl: ssh, scp-like and https URLs → host/owner/repo; local paths never', () => {
  assert.equal(repoPathOfUrl('git@github.com:Acme/App-Dev.git'), 'github.com/acme/app-dev');
  assert.equal(repoPathOfUrl('ssh://git@github.com/acme/app-dev.git'), 'github.com/acme/app-dev');
  assert.equal(repoPathOfUrl('ssh://git@GitHub.com:22/acme/app-dev.git/'), 'github.com/acme/app-dev');
  assert.equal(repoPathOfUrl('https://github.com/acme/app-dev'), 'github.com/acme/app-dev');
  assert.equal(repoPathOfUrl('https://user:tok@github.com/acme/app-dev.git'), 'github.com/acme/app-dev');
  assert.equal(repoPathOfUrl('github.com:acme/app-dev'), 'github.com/acme/app-dev');
  assert.equal(repoPathOfUrl('git@gitlab.example.com:acme/app-dev.git'), 'gitlab.example.com/acme/app-dev');
  assert.equal(repoPathOfUrl('https://evil.example/acme/app-dev'), 'evil.example/acme/app-dev');
  assert.equal(repoPathOfUrl('/srv/git/acme/app-dev.git'), null);
  assert.equal(repoPathOfUrl('./acme/app-dev'), null);
  assert.equal(repoPathOfUrl('file:///srv/acme/app-dev.git'), null);
  assert.equal(repoPathOfUrl('C:\\repos\\acme\\app-dev'), null);
  assert.equal(repoPathOfUrl('https://github.com/acme/../app-dev'), null);
});

test('guardAllowPushTo: owner/repo (GitHub), host/owner/repo or URL entries, junk dropped, missing → []', () => {
  assert.deepEqual(guardAllowPushTo({}), []);
  assert.deepEqual(guardAllowPushTo(null), []);
  assert.deepEqual(guardAllowPushTo({ guard: { allowPushTo: 'acme/app-dev' } }), []);
  assert.deepEqual(
    guardAllowPushTo({ guard: { allowPushTo: ['Acme/App-Dev', 'git@github.com:acme/app-dev.git', 'https://github.com/acme/tools', 'gitlab.example.com/acme/x', 'git@gitlab.example.com:acme/y.git', 5, '', 'nope', '../x', '/local/path'] } }),
    ['github.com/acme/app-dev', 'github.com/acme/tools', 'gitlab.example.com/acme/x', 'gitlab.example.com/acme/y', 'github.com/local/path'],
  );
});

test('the host counts: the same owner/repo on another host is not the allowed repository', () => {
  const urls = { origin: ['https://evil.example/acme/app-dev.git'], gl: ['git@gitlab.example.com:acme/app-dev.git'], gh: ['git@github.com:acme/app-dev.git'] };
  const pu = (dir, remote) => urls[remote] || null;
  blocked('git push origin main', /git push to main/, { pushUrls: pu });
  blocked('git push gl main', /git push to main/, { pushUrls: pu });
  ok('git push gh main', { pushUrls: pu });
  ok('git push gl main', { pushUrls: pu, allowPushTo: ['gitlab.example.com/acme/app-dev'] });
  blocked('git push gh main', /git push to main/, { pushUrls: pu, allowPushTo: ['gitlab.example.com/acme/app-dev'] });
});

test('a line that may pick another git config or run inside .git → the list is not used', () => {
  blocked('HOME=/tmp/h git push origin main', /git push to main/);
  blocked('env HOME=/tmp/h git push origin main', /git push to main/);
  blocked('XDG_CONFIG_HOME=/tmp/x git push origin main', /git push to main/);
  blocked('export GIT_CONFIG_GLOBAL=/tmp/g; git push origin main', /git push to main/);
  blocked('GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=remote.origin.pushurl GIT_CONFIG_VALUE_0=x git push origin main', /git push to main/);
  blocked('cd .git && git push origin main', /git push to main/);
  blocked('cd ./.git; git push origin main', /git push to main/);
  blocked('echo x >> ~/.gitconfig && git push origin main', /git push to main/);
  // not tainted
  ok('cd .github && git push origin main');
  ok('DOMEK_HOME=/x git push origin main');
});

test('approving a project from a session is refused (the user approves projects)', () => {
  blocked('domek projects approve .', /approving a project/);
  blocked('zb projects approve /p', /approving a project/);
  blocked('node bin/domek.js projects approve /p', /approving a project/);
  blocked('cd /p && npx domek.sh projects approve .', /approving a project/);
  assert.equal(checkCommand('grep -n "projects approve" bin/domek.js', ctx()), null);
  assert.equal(checkCommand('domek projects', ctx()), null);
});

test('push of main to a repository on the list goes through (ssh and https remotes)', () => {
  ok('git push origin main');
  ok('git push');
  ok('git push -u origin main');
  ok('git push origin HEAD');
  ok('git push origin main:main');
  ok('git push dev main');
  ok('git push --no-verify origin master', { allowPushTo: ['ACME/app-dev'] });
  ok('git add -A && git commit -m x && git push origin main');
  ok('git push origin main', { allowPushTo: () => ['acme/app-dev'] });
  // a non-main push was never refused
  ok('git push prod feature', { branch: () => 'feature' });
});

test('push to another repository stays refused – also next to an allowed one', () => {
  blocked('git push prod main', /git push to main/);
  blocked('git push origin main && git push prod main', /git push to main/);
  blocked('git push prod main; git push origin main', /git push to main/);
  blocked('git push mixed main', /git push to main/); // every push URL must be on the list
  blocked('git push nope main', /git push to main/); // unknown remote
  blocked('git push', /git push to main/, { pushUrls: () => REMOTES.prod });
});

test('force, delete, mirror, --all, --prune and other branches onto main stay refused', () => {
  blocked('git push --force origin main', /--force/);
  blocked('git push -f origin main', /--force/);
  blocked('git push --force-with-lease origin main', /--force/);
  blocked('git push origin +main', /--force/);
  blocked('git push --mirror origin', /--mirror/);
  blocked('git push --all origin', /--all/);
  blocked('git push --prune origin main', /--prune/);
  blocked('git push origin :main', /deleting main/);
  blocked('git push --delete origin main', /git push to main/);
  blocked('git push -d origin main', /git push to main/);
  blocked('git push origin feature:main', /git push to main/);
  blocked('git push origin $(git branch --show-current)', /git push to main/);
});

test('remote given as a URL, a path or at run time, or changed on the same line → refused', () => {
  blocked('git push git@github.com:acme/app-dev.git main', /git push to main/);
  blocked('git push https://github.com/acme/app-dev main', /git push to main/);
  blocked('git push ../other main', /git push to main/);
  blocked('git push "$R" main', /git push to main/);
  blocked('git push --repo=origin', /git push to main/);
  blocked('git remote set-url origin git@github.com:acme/app.git && git push origin main', /git push to main/);
  blocked('git config remote.origin.pushurl git@github.com:acme/app.git; git push origin main', /git push to main/);
  blocked('git -c remote.origin.pushurl=git@github.com:acme/app.git push origin main', /git push to main/);
  blocked('git --git-dir=/tmp/x/.git push origin main', /git push to main/);
  blocked('GIT_DIR=/tmp/x/.git git push origin main', /git push to main/);
  blocked('echo "[remote \\"origin\\"]" >> .git/config && git push origin main', /git push to main/);
  blocked('git checkout $B && git push', /git push to main/);
});

test('without the setting everything is as before', () => {
  blocked('git push origin main', /git push to main/, { allowPushTo: null });
  blocked('git push origin main', /git push to main/, { allowPushTo: [] });
  blocked('git push', /git push to main/, { allowPushTo: undefined });
  blocked('git push origin main', /git push to main/, { allowPushTo: ['acme/other'] });
  // the night guard (automation runs) never gets the list
  blocked('git push origin main', /git push to main/, { allowPushTo: undefined, zenoHomeOnly: false, agentFiles: true });
});

const git = (dir, ...a) => spawnSync('git', ['-C', dir, ...a], { encoding: 'utf8' });

test('pushRemoteUrls reads push URLs (pushurl included) and the default push remote from a real repository', () => {
  const repo = path.join(tmp, 'repo');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q');
  git(repo, 'remote', 'add', 'origin', 'git@github.com:acme/app-dev.git');
  git(repo, 'remote', 'add', 'web', 'https://github.com/acme/app-dev.git');
  git(repo, 'remote', 'add', 'prod', 'https://github.com/acme/app-dev.git');
  git(repo, 'config', 'remote.prod.pushurl', 'git@github.com:acme/app.git');
  assert.deepEqual(pushRemoteUrls(repo, 'origin'), ['git@github.com:acme/app-dev.git']);
  assert.deepEqual(pushRemoteUrls(repo, 'prod'), ['git@github.com:acme/app.git']);
  assert.equal(pushRemoteUrls(repo, 'nope'), null);
  assert.deepEqual(pushRemoteUrls(repo, null, 'main'), ['git@github.com:acme/app-dev.git']); // origin by default
  git(repo, 'config', 'branch.main.remote', 'prod');
  assert.deepEqual(pushRemoteUrls(repo, null, 'main'), ['git@github.com:acme/app.git']);

  const real = (cmd) => checkCommand(cmd, { cwd: repo, roots: [repo], zenoHome: path.join(tmp, 'home'), zenoHomeOnly: true, branch: () => 'main', allowPushTo: ['acme/app-dev'] });
  assert.equal(real('git push origin main'), null);
  assert.equal(real('git push web main'), null);
  assert.match(real('git push prod main').label, /git push to main/); // fetch URL on the list, push URL not
  assert.match(real('git push').label, /git push to main/); // main's upstream is prod
  assert.equal(real(`cd ${repo} && git push origin main`), null);

  // a remote whose own config pushes more than the named branch (mirror, push refspecs) → not used
  git(repo, 'config', 'remote.web.mirror', 'true');
  assert.equal(pushRemoteUrls(repo, 'web'), null);
  assert.match(real('git push web main').label, /git push to main/);
  git(repo, 'config', '--unset', 'remote.web.mirror');
  assert.equal(real('git push web main'), null);
  git(repo, 'config', '--add', 'remote.origin.push', '+refs/heads/*:refs/heads/*');
  assert.equal(pushRemoteUrls(repo, 'origin'), null);
  assert.match(real('git push origin main').label, /git push to main/);
  git(repo, 'config', '--unset-all', 'remote.origin.push');
  git(repo, 'config', '--add', 'remote.origin.push', 'refs/heads/feature:refs/heads/main');
  assert.match(real('git push origin main').label, /git push to main/);
  git(repo, 'config', '--unset-all', 'remote.origin.push');
  assert.equal(real('git push origin main'), null);
});

test('233: the session hook does not judge pushes at all – with or without guard.allowPushTo, approved or not', async () => {
  const { approveProject } = await import('../src/core/registry.js');
  const p = path.join(tmp, 'hookproj');
  fs.mkdirSync(p);
  git(p, 'init', '-q', '-b', 'main');
  git(p, 'remote', 'add', 'origin', 'git@github.com:acme/app-dev.git');
  git(p, 'remote', 'add', 'prod', 'git@github.com:acme/app.git');
  const key = newTerminalKey();
  writeTerminalHooks(key, { dir: p, title: 'Push' });
  const run = async (command) => {
    let out = '';
    await runApproveHook(['--term', key, '--guard'], {
      stdin: async () => JSON.stringify({ hook_event_name: 'PreToolUse', cwd: p, tool_name: 'Bash', tool_input: { command } }),
      write: async (s) => (out += s),
    });
    return out ? JSON.parse(out).hookSpecificOutput.permissionDecision : null;
  };
  const pushes = ['git push origin main', 'git push', 'git push prod main', 'git push --force origin main', 'git push origin --delete main', 'git push --mirror prod'];
  for (const c of pushes) assert.equal(await run(c), null, c);
  // a list in domek.json (approved or not) changes nothing – the field is no longer read by the session hook
  fs.writeFileSync(path.join(p, 'domek.json'), JSON.stringify({ guard: { allowPushTo: ['acme/app-dev'] }, schedules: [] }));
  for (const c of pushes) assert.equal(await run(c), null, c);
  approveProject(p);
  for (const c of pushes) assert.equal(await run(c), null, c);
  // positive control: the same hook still refuses a write into ~/.domek
  assert.equal(await run(`echo x > ${path.join(tmp, 'home', 'config.json')}`), 'deny');
});

test('approvedFileConfig: strict – no pin, no "not on the list = approved"', async () => {
  const { approvedFileConfig, approveProject, registerProject } = await import('../src/core/registry.js');
  const p = path.join(tmp, 'strict');
  fs.mkdirSync(p);
  assert.equal(approvedFileConfig(p).reason, 'no-file');
  fs.writeFileSync(path.join(p, 'domek.json'), JSON.stringify({ guard: { allowPushTo: ['acme/x'] }, schedules: [{ id: 't', schedule: 'daily 9:00', prompt: 'x' }] }));
  assert.deepEqual([approvedFileConfig(p).approved, approvedFileConfig(p).reason], [false, 'not-registered']);
  registerProject(p, { explicit: true }); // a file with tasks waits for approval
  assert.deepEqual([approvedFileConfig(p).approved, approvedFileConfig(p).reason], [false, 'pending']);
  approveProject(p);
  assert.equal(approvedFileConfig(p).approved, true);
  assert.equal(approvedFileConfig(p).approved, true); // reading twice changes nothing
});
