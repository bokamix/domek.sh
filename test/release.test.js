// release machinery without publishing – export allowlist + scan (an injected token aborts), version bump on a
// temp copy, install.sh's npm path with an offline tarball. Nothing is pushed, tagged or published; no registry.
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zb-release-')));
const { allowed, exportRelease, scanTree, privateTerms } = await import('../scripts/export-release.mjs');
const { nextVersion, plan } = await import('../scripts/bump-version.mjs');
const script = path.join(root, 'scripts', 'export-release.mjs');
const git = (cwd, ...a) => spawnSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...a], { cwd, encoding: 'utf8' });

/** A tiny git repo with the given files committed. */
function repo(name, files) {
  const dir = path.join(tmp, name);
  for (const [f, t] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), t);
  }
  git(dir, 'init', '-q');
  git(dir, 'add', '-A');
  assert.equal(git(dir, 'commit', '-q', '-m', 'x').status, 0);
  return dir;
}

test('allowlist: code, docs for users and CI go out; dev notes, agent files, data and config never', () => {
  for (const f of ['bin/zenoblue.js', 'src/server/serve.js', 'desktop/renderer/app.js', 'skill/SKILL.md', 'test/cli.test.js', '.github/workflows/test.yml', 'package.json', 'README.md', 'LICENSE', 'CHANGELOG.md', 'SECURITY.md', 'CONTRIBUTING.md', 'install.sh', 'docs/configuration.md', 'docs/img/app.png', 'recipes/README.md', 'recipes/nightly-tests.json']) assert.equal(allowed(f), true, f);
  for (const f of ['topics/board.md', 'CLAUDE.md', 'ROADMAP.md', '.claude/agents/dev.md', 'drafts/a.md', 'marketing/brand.md', 'example/domek.json', 'domek.json', 'src/.domek/x', 'example/zenoblue.json', 'src/.zenoblue/x', 'docs/migrating-from-cc-scheduler.md', 'test/manual/102-landing-check.mjs', 'test/manual/130-learn.mjs', 'desktop/node_modules/a.js', 'src/server/serve.js.#', 'scripts/release-terms.txt', 'test-123/a', '.env']) assert.equal(allowed(f), false, f);
});

// needs the git repo – skipped in a release export (no .git), where the export is checked by the release itself
test('export of this repo (HEAD): only allowed files, scan clean', { skip: !fs.existsSync(path.join(root, '.git')) && 'no git repo (a release export)' }, () => {
  const r = exportRelease({ repo: root, ref: 'HEAD', out: path.join(tmp, 'self') });
  assert.equal(r.ok, true, JSON.stringify(r.findings.slice(0, 5)));
  assert.ok(r.files.includes('src/server/update.js') && r.files.includes('package.json'));
  assert.equal(r.files.some((f) => /^(topics|marketing|\.claude)\/|^CLAUDE\.md$|^ROADMAP\.md$|^test\/manual\/|release-terms/.test(f)), false);
});

test('an injected token, home path, e-mail or private name aborts the export (exit 1, secret not echoed)', () => {
  const token = 'ghp_' + 'A1b2C3d4'.repeat(5); // built at run time – this file is exported too
  const dir = repo('leaky', {
    'package.json': '{"name":"zenobot","version":"0.0.1"}',
    'src/a.js': `export const t = '${token}';\n`,
    'src/b.js': `// see /Users/${'jdoe'}/notes and ${'jdoe'}@${'corp'}.io\n`,
    'src/c.js': `// from the ${'acme'}-internal repo\n`,
    'scripts/release-terms.txt': `# private\n${'acme'}-internal\n`,
    'topics/secret.md': `${token}\n`, // not on the allowlist – never exported, never scanned
  });
  const r = spawnSync(process.execPath, [script, '--repo', dir, '--ref', 'HEAD', '--out', path.join(tmp, 'leaky-out')], { encoding: 'utf8', env: { ...process.env, CI: '1' } });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stderr, /export ABORTED: 4 finding/);
  assert.match(r.stderr, /src\/a\.js:1 \[github-token\]/);
  assert.match(r.stderr, /src\/b\.js:1 \[home-path\]/);
  assert.match(r.stderr, /src\/b\.js:1 \[email\]/);
  assert.match(r.stderr, /src\/c\.js:1 \[private-term\]/);
  assert.doesNotMatch(r.stdout + r.stderr, new RegExp(token));
  assert.equal(fs.existsSync(path.join(tmp, 'leaky-out', 'topics')), false);
  assert.equal(fs.existsSync(path.join(tmp, 'leaky-out', 'scripts', 'release-terms.txt')), false);
});

test('documented exceptions suppress a finding; placeholders and generic paths are fine', () => {
  const d = path.join(tmp, 'scan');
  fs.mkdirSync(path.join(d, 'src'), { recursive: true });
  fs.writeFileSync(path.join(d, 'src', 'a.js'), `// mail me: ops@${'corp'}.io\nconst TOKEN = 'test-token-1234567890abcdef1234567890';\n// /Users/you/code, /home/ubuntu, git@github.com:you/zenobot.git, a@example.com, '\\n@AGENTS.md'\n`);
  assert.deepEqual(scanTree(d).findings.map((f) => f.rule), ['email']);
  // a real-looking value after "token" is flagged (the keyword alone does not make it a placeholder)
  fs.writeFileSync(path.join(d, 'src', 'b.js'), `const serveToken = '${'9f3a'.repeat(8)}';\n`);
  assert.deepEqual(scanTree(d).findings.map((f) => `${f.file}:${f.rule}`), ['src/a.js:email', 'src/b.js:assigned-secret']);
  fs.rmSync(path.join(d, 'src', 'b.js'));
  const r = scanTree(d, { exceptions: [{ path: 'src/a.js', rule: 'email', reason: 'support address' }] });
  assert.equal(r.findings.length, 0);
  assert.equal(r.exceptionsUsed.length, 1);
});

test('publishing flags are refused', () => {
  for (const f of ['--push', '--tag', '--publish']) {
    const r = spawnSync(process.execPath, [script, f], { encoding: 'utf8' });
    assert.equal(r.status, 2);
    assert.match(r.stderr, /not part of this script/);
  }
});

test('bump-version: semver steps and CHANGELOG release on a temp copy (dry run writes nothing)', () => {
  assert.equal(nextVersion('0.2.0', 'patch'), '0.2.1');
  assert.equal(nextVersion('0.2.0', 'minor'), '0.3.0');
  assert.equal(nextVersion('0.2.0', 'major'), '1.0.0');
  assert.equal(nextVersion('0.2.0', 'beta'), '0.3.0-beta.1');
  assert.equal(nextVersion('0.3.0-beta.1', 'beta'), '0.3.0-beta.2');
  assert.equal(nextVersion('0.3.0-beta.2', 'minor'), '0.3.0');
  const d = path.join(tmp, 'bump');
  fs.mkdirSync(path.join(d, 'desktop'), { recursive: true });
  for (const f of ['package.json', 'package-lock.json', 'desktop/package.json', 'desktop/package-lock.json']) fs.copyFileSync(path.join(root, f), path.join(d, f));
  // a CHANGELOG of its own: the repo's may have nothing unreleased right after a release
  fs.writeFileSync(path.join(d, 'CHANGELOG.md'), '# Changelog\n\n## [Unreleased]\n\n### Added\n- the first release\n');
  const before = fs.readFileSync(path.join(d, 'package.json'), 'utf8');
  const bump = path.join(root, 'scripts', 'bump-version.mjs');
  const dry = spawnSync(process.execPath, [bump, 'minor', '--dir', d, '--date', '2026-12-20'], { encoding: 'utf8' });
  assert.equal(dry.status, 0, dry.stderr);
  assert.equal(fs.readFileSync(path.join(d, 'package.json'), 'utf8'), before);
  const cur = JSON.parse(before).version;
  const p = plan({ dir: d, kind: 'minor', date: '2026-12-20' });
  const w = spawnSync(process.execPath, [bump, 'minor', '--dir', d, '--date', '2026-12-20', '--write'], { encoding: 'utf8' });
  assert.equal(w.status, 0, w.stderr);
  for (const f of ['package.json', 'desktop/package.json']) assert.equal(JSON.parse(fs.readFileSync(path.join(d, f), 'utf8')).version, p.version);
  const lock = JSON.parse(fs.readFileSync(path.join(d, 'package-lock.json'), 'utf8'));
  assert.equal(lock.version, p.version);
  assert.equal(lock.packages[''].version, p.version);
  const cl = fs.readFileSync(path.join(d, 'CHANGELOG.md'), 'utf8');
  assert.match(cl, new RegExp(`## \\[Unreleased\\]\\n\\n## \\[${p.version.replace(/\./g, '\\.')}\\] - 2026-12-20\\n\\n### Added`));
  // the first release in the file links its release page; a later one compares with the previous version
  assert.match(cl, new RegExp(`\\[${p.version.replace(/\./g, '\\.')}\\]: .*releases/tag/v${p.version.replace(/\./g, '\\.')}`));
  assert.ok(cur);
  const second = spawnSync(process.execPath, [bump, 'patch', '--dir', d, '--date', '2026-12-21', '--write'], { encoding: 'utf8', input: '' });
  assert.equal(second.status, 1); // nothing new yet
  fs.writeFileSync(path.join(d, 'CHANGELOG.md'), cl.replace('## [Unreleased]\n', '## [Unreleased]\n\n### Fixes\n- x\n'));
  const third = spawnSync(process.execPath, [bump, 'patch', '--dir', d, '--date', '2026-12-21', '--write'], { encoding: 'utf8' });
  assert.equal(third.status, 0, third.stderr);
  assert.match(fs.readFileSync(path.join(d, 'CHANGELOG.md'), 'utf8'), new RegExp(`compare/v${p.version.replace(/\./g, '\\.')}\\.\\.\\.v`));
  fs.writeFileSync(path.join(d, 'CHANGELOG.md'), cl);
  // nothing new → refuses
  const again = spawnSync(process.execPath, [bump, 'patch', '--dir', d], { encoding: 'utf8' });
  assert.equal(again.status, 1);
  assert.match(again.stderr, /Unreleased section of CHANGELOG\.md is empty/);
});

test('install.sh npm path (ZENOBLUE_NPM_SPEC = a local tarball, offline): prefix ~/.zenoblue/npm, commands, uninstall', () => {
  const text = fs.readFileSync(path.join(root, 'install.sh'), 'utf8');
  assert.match(text, /^NPM_READY=0 /m, 'auto stays on git until the package is published');
  // a dependency-free stand-in package – npm installs it without the registry
  const pkg = path.join(tmp, 'fakepkg');
  fs.mkdirSync(path.join(pkg, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: 'zenoblue', version: '9.9.9', type: 'module', bin: { zenoblue: 'bin/zenoblue.js', ccs: 'bin/ccs.js' } }));
  fs.writeFileSync(path.join(pkg, 'bin', 'zenoblue.js'), '#!/usr/bin/env node\nconsole.log("9.9.9");\n', { mode: 0o755 });
  fs.writeFileSync(path.join(pkg, 'bin', 'ccs.js'), '#!/usr/bin/env node\n', { mode: 0o755 });
  const pk = spawnSync('npm', ['pack', '--pack-destination', tmp, '--loglevel=error'], { cwd: pkg, encoding: 'utf8' });
  assert.equal(pk.status, 0, pk.stderr);
  const tgz = path.join(tmp, pk.stdout.trim().split('\n').pop());
  // install.sh copied out of the checkout (next to package.json it would install the checkout itself)
  const inst = path.join(tmp, 'inst', 'install.sh');
  fs.mkdirSync(path.dirname(inst));
  fs.copyFileSync(path.join(root, 'install.sh'), inst);
  const h = path.join(tmp, 'h');
  fs.mkdirSync(h);
  const env = {
    PATH: process.env.PATH,
    HOME: h,
    npm_config_cache: path.join(h, '.npm'),
    ZENOBLUE_HOME: path.join(h, '.zenoblue'),
    ZENOBLUE_BIN_DIR: path.join(h, 'bin'),
    ZENOBLUE_SKILLS_DIR: path.join(h, 'skills'),
    ZENOBLUE_LAUNCH_AGENTS_DIR: path.join(h, 'LaunchAgents'),
    ZENOBLUE_SYSTEMD_DIR: path.join(h, 'systemd'),
    ZENOBLUE_APPS_DIR: path.join(h, 'Applications'),
    ZENOBLUE_NO_CLAUDE: '1',
    ZENOBLUE_NO_SKILL: '1',
    ZENOBLUE_NO_LAUNCHCTL: '1',
    ZENOBLUE_NO_SYSTEMCTL: '1',
    ZENOBLUE_NPM_SPEC: tgz,
  };
  const r = spawnSync('bash', [inst], { env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const app = path.join(h, '.zenoblue', 'npm', 'lib', 'node_modules', 'zenoblue');
  assert.match(r.stdout, /\(npm\)/);
  assert.equal(fs.realpathSync(path.join(h, 'bin', 'zenoblue')), fs.realpathSync(path.join(app, 'bin', 'zenoblue.js')));
  assert.equal(spawnSync(path.join(h, 'bin', 'zenoblue'), [], { env, encoding: 'utf8' }).stdout.trim(), '9.9.9');
  const u = spawnSync('bash', [inst, '--uninstall'], { env, encoding: 'utf8' });
  assert.equal(u.status, 0, u.stderr);
  assert.equal(fs.existsSync(path.join(h, '.zenoblue', 'npm')), false);
  assert.equal(fs.existsSync(path.join(h, 'bin', 'zenobot')), false);
});
