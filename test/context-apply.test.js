// Apply in a project (src/context-apply.js) – every action on a temporary HOME and temporary projects, with
// fake `hermes` and `agy` (never the real ones): the preview, the copy, Undo (the tree byte for byte as before), a
// second Apply that does nothing, refusals for paths outside the project, git files that are not lost.
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zb-ctx-apply-')));
const HOME = path.join(tmp, 'home');
fs.mkdirSync(HOME, { recursive: true });
process.env.HOME = HOME;
process.env.CCS_HOME = path.join(tmp, 'zb');
process.env.CCS_NO_DISCOVERY = '1';
process.env.CCS_NO_AUTO_DAEMON = '1';
process.env.CCS_CLAUDE_BIN = path.join(tmp, 'no-claude');
for (const k of ['CLAUDE_CONFIG_DIR', 'HERMES_HOME', 'ZENOBLUE_HERMES_BIN', 'ZENOBLUE_AGY_BIN']) delete process.env[k];
after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

// fake CLIs: `hermes skills trust <dir>` writes skills.trusted_project_dirs; `agy mcp add <n> -- <cmd> <args…>`
// writes ~/.gemini/config/mcp_config.json. Each call is logged.
const LOG = path.join(tmp, 'cli.log');
const bin = (name, body) => {
  const p = path.join(tmp, 'bin', name);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, `#!/usr/bin/env node\nconst fs = require('fs'); const path = require('path');\nconst a = process.argv.slice(2);\nfs.appendFileSync(${JSON.stringify(LOG)}, ${JSON.stringify(name)} + ' ' + a.join(' ') + '\\n');\n${body}\n`);
  fs.chmodSync(p, 0o755);
  return p;
};
process.env.CCS_HERMES_BIN = bin(
  'hermes',
  `if (a[0] === 'skills' && a[1] === 'trust') { const f = path.join(process.env.HOME, '.hermes', 'config.yaml'); fs.mkdirSync(path.dirname(f), { recursive: true }); let t = fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : ''; t += 'skills:\\n  trusted_project_dirs:\\n    - ' + a[2] + '\\n'; fs.writeFileSync(f, t); console.log('trusted'); } else process.exit(2);`,
);
process.env.CCS_AGY_BIN = bin(
  'agy',
  `if (a[0] === 'mcp' && a[1] === 'add') { const f = path.join(process.env.HOME, '.gemini', 'config', 'mcp_config.json'); fs.mkdirSync(path.dirname(f), { recursive: true }); let d = {}; try { d = JSON.parse(fs.readFileSync(f, 'utf8')); } catch {} d.mcpServers = d.mcpServers || {}; const k = a.indexOf('--'); d.mcpServers[a[2]] = { command: a[k + 1], args: a.slice(k + 2) }; fs.writeFileSync(f, JSON.stringify(d, null, 2)); } else process.exit(2);`,
);

const ca = await import('../src/guards/context-apply.js');
const { scanContext } = await import('../src/guards/context.js');

const w = (p, t = '') => (fs.mkdirSync(path.dirname(p), { recursive: true }), fs.writeFileSync(p, t));
let n = 0;
const project = (files = {}, { git = true } = {}) => {
  const d = path.join(HOME, 'code', `p${++n}`);
  fs.mkdirSync(d, { recursive: true });
  if (git) fs.mkdirSync(path.join(d, '.git'));
  for (const [k, v] of Object.entries(files)) w(path.join(d, k), v);
  return d;
};
/** The tree (without .domek / .git): path → kind, mode and content or link target. */
const snap = (d) => {
  const out = {};
  const walk = (p, r) => {
    for (const x of fs.readdirSync(p).sort()) {
      if (!r && (x === '.domek' || x === '.git')) continue;
      const q = path.join(p, x);
      const k = path.join(r, x);
      const st = fs.lstatSync(q);
      if (st.isSymbolicLink()) out[k] = `link ${fs.readlinkSync(q)}`;
      else if (st.isDirectory()) {
        out[k] = `dir ${(st.mode & 0o777).toString(8)}`;
        walk(q, k);
      } else out[k] = `file ${(st.mode & 0o777).toString(8)} ${crypto.createHash('sha1').update(fs.readFileSync(q)).digest('hex')}`;
    }
  };
  walk(d, '');
  return out;
};
const codes = (d) => scanContext({ projectDir: d }).proposals.filter((p) => !p.global).map((p) => `${p.code}${p.item ? `:${p.item}` : ''}`);
const read = (p) => fs.readFileSync(p, 'utf8');

/** preview → apply (with its hash) → the proposal is gone → second apply unchanged → undo → tree as before. */
function roundTrip(d, code, item, opts = {}, internal = {}) {
  const before = snap(d);
  const pl = ca.contextPlan(d, code, item, opts);
  assert.equal(pl.ok, true, JSON.stringify(pl));
  assert.ok(pl.plan, `a plan for ${code}: ${JSON.stringify(pl)}`);
  assert.equal(pl.plan.blocked, null, pl.plan.blocked);
  assert.equal(JSON.stringify(snap(d)), JSON.stringify(before), 'the preview changes nothing');
  const r = ca.contextApply(d, code, item, { ...opts, expect: pl.plan.hash }, internal);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.state, 'applied');
  assert.ok(fs.existsSync(path.join(ca.projectBackupDir(fs.realpathSync(d)), r.id, 'manifest.json')), 'a record of the change in ~/.domek (075 e2)');
  assert.ok(!fs.existsSync(path.join(d, '.domek', 'backup')), 'nothing in the project');
  assert.ok(!codes(d).includes(`${code}${item ? `:${item}` : ''}`), `${code} is not proposed any more: ${codes(d)}`);
  assert.deepEqual(ca.contextApply(d, code, item, opts), { ok: true, state: 'unchanged' }, 'a second Apply does nothing');
  assert.equal(ca.lastChange(d)?.id, r.id);
  const afterSnap = snap(d);
  return {
    r,
    pl: pl.plan,
    afterSnap,
    undo() {
      const u = ca.contextUndo(d, r.id);
      assert.equal(u.ok, true, JSON.stringify(u));
      assert.deepEqual(snap(d), before, 'Undo puts the tree back byte for byte');
      assert.equal(ca.lastChange(d), null);
      assert.equal(ca.contextUndo(d).ok, false, 'nothing more to undo');
    },
  };
}

test('lineDiff: added, removed and unchanged lines with context', () => {
  assert.equal(ca.lineDiff(null, 'a\nb\n'), '+ a\n+ b');
  const d = ca.lineDiff('1\n2\n3\n4\n5\n6\n7\n', '1\n2\n3\nX\n5\n6\n7\n');
  assert.match(d, /- 4\n\+ X/);
  assert.match(d, /^…/);
});

test('move-claude-to-agents: content to AGENTS.md, @AGENTS.md + claude-only in CLAUDE.md, imports expanded inside', () => {
  const d = project({
    'CLAUDE.md': '# Rules\n\nUse tabs.\n\n@docs/style.md\n@~/private.md\n\n<!-- claude-only -->\nUse the Claude todo tool.\n<!-- /claude-only -->\n\n```\n@not-an-import.md\n```\n',
    'docs/style.md': 'Style: short lines.\n',
  });
  assert.ok(codes(d).includes('move-claude-to-agents:AGENTS.md'));
  const t = roundTrip(d, 'move-claude-to-agents', 'AGENTS.md');
  assert.deepEqual(
    t.pl.files.map((f) => [f.display, f.kind]),
    [
      ['AGENTS.md', 'create'],
      ['CLAUDE.md', 'modify'],
    ],
  );
  assert.match(t.pl.files[0].diff, /\+ Use tabs\./);
  const agents = read(path.join(d, 'AGENTS.md'));
  assert.match(agents, /Use tabs\./);
  assert.match(agents, /Style: short lines\./, 'an import inside the project is expanded');
  assert.match(agents, /@not-an-import\.md/, 'a fenced line is text');
  assert.doesNotMatch(agents, /todo tool|private\.md/);
  const claude = read(path.join(d, 'CLAUDE.md'));
  assert.match(claude, /^@AGENTS\.md\n/);
  assert.match(claude, /Use the Claude todo tool\./);
  assert.match(claude, /@~\/private\.md/, 'an import outside the project stays in CLAUDE.md');
  assert.doesNotMatch(claude, /Use tabs/);
  assert.ok(t.pl.warnings.some((x) => /docs\/style\.md/.test(x)));
  const copy = path.join(ca.projectBackupDir(fs.realpathSync(d)), t.r.id, 'files');
  assert.ok(fs.readdirSync(copy).some((f) => f.endsWith('CLAUDE.md')), 'a copy of CLAUDE.md before the write');
  t.undo();
});

test('fill-agents-md and import-agents-in-claude', () => {
  const d = project({ 'CLAUDE.md': '# Rules\nbe brief\n', 'AGENTS.md': '' });
  assert.ok(codes(d).some((c) => c.startsWith('fill-agents-md')), codes(d).join());
  const t = roundTrip(d, 'fill-agents-md', 'AGENTS.md');
  assert.equal(read(path.join(d, 'AGENTS.md')), '# Rules\nbe brief\n');
  t.undo();

  const e = project({ 'CLAUDE.md': '# Claude\nclaude things\n', 'AGENTS.md': '# All\nshared\n' });
  assert.ok(codes(e).includes('import-agents-in-claude:CLAUDE.md'));
  const u = roundTrip(e, 'import-agents-in-claude', 'CLAUDE.md');
  assert.equal(read(path.join(e, 'CLAUDE.md')), '@AGENTS.md\n\n# Claude\nclaude things\n');
  u.undo();
});

test('move-skill-to-agents: moved with a relative symlink; git sees every file; Undo leaves git clean', () => {
  const d = project({}, { git: false });
  const git = (...a) => spawnSync('git', a, { cwd: d, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } });
  assert.equal(git('init', '-q').status, 0);
  w(path.join(d, '.claude', 'skills', 'deploy', 'SKILL.md'), '---\nname: deploy\ndescription: Deploys\n---\nsteps\n');
  w(path.join(d, '.claude', 'skills', 'deploy', 'scripts', 'run.sh'), '#!/bin/sh\necho hi\n');
  fs.chmodSync(path.join(d, '.claude', 'skills', 'deploy', 'scripts', 'run.sh'), 0o755);
  w(path.join(d, '.claude', 'skills', 'deploy', '.hidden'), 'x');
  w(path.join(d, '.gitignore'), '.domek/\n');
  git('add', '-A');
  assert.equal(git('commit', '-qm', 'init').status, 0);
  assert.ok(codes(d).includes('move-skill-to-agents:deploy'), codes(d).join());
  const t = roundTrip(d, 'move-skill-to-agents', 'deploy');
  const link = path.join(d, '.claude', 'skills', 'deploy');
  assert.equal(fs.readlinkSync(link), path.join('..', '..', '.agents', 'skills', 'deploy'));
  assert.equal(read(path.join(link, 'SKILL.md')), '---\nname: deploy\ndescription: Deploys\n---\nsteps\n');
  assert.equal(fs.statSync(path.join(d, '.agents', 'skills', 'deploy', 'scripts', 'run.sh')).mode & 0o777, 0o755);
  assert.ok(fs.existsSync(path.join(d, '.agents', 'skills', 'deploy', '.hidden')));
  const st = git('status', '--porcelain', '-uall').stdout;
  assert.match(st, /\.agents\/skills\/deploy\/scripts\/run\.sh/, 'git sees the moved files');
  assert.ok(t.pl.files[0].list.includes('SKILL.md'));
  t.undo();
  assert.equal(git('status', '--porcelain', '-uall').stdout, '', 'after Undo git has nothing to report');
  assert.ok(!fs.existsSync(path.join(d, '.agents')), 'folders made by Apply are removed');
});

test('move-skill-to-agents refuses when .agents/skills/<n> exists (even a broken link)', () => {
  const d = project({ '.claude/skills/a/SKILL.md': '---\nname: a\ndescription: x\n---\n' });
  fs.mkdirSync(path.join(d, '.agents', 'skills'), { recursive: true });
  fs.symlinkSync('nowhere', path.join(d, '.agents', 'skills', 'a'));
  const p = ca.contextPlan(d, 'move-skill-to-agents', 'a');
  if (p.plan) assert.match(p.plan.blocked, /already exists/);
  else assert.equal(p.state, 'unchanged');
  assert.equal(ca.contextApply(d, 'move-skill-to-agents', 'a').ok !== true || ca.contextApply(d, 'move-skill-to-agents', 'a').state === 'unchanged', true);
  assert.ok(fs.lstatSync(path.join(d, '.claude', 'skills', 'a')).isDirectory());
});

test('move-skill-to-agents outside git: the scan still proposes it, a second Apply is unchanged', () => {
  const d = project({ '.claude/skills/b/SKILL.md': '---\nname: b\ndescription: x\n---\n' }, { git: false });
  assert.equal(ca.contextApply(d, 'move-skill-to-agents', 'b').state, 'applied');
  assert.deepEqual(ca.contextApply(d, 'move-skill-to-agents', 'b'), { ok: true, state: 'unchanged' });
  assert.equal(ca.contextUndo(d).ok, true);
});

test('link-skill-for-claude: a symlink; without symlinks a copy with a warning', () => {
  const d = project({ '.agents/skills/lint/SKILL.md': '---\nname: lint\ndescription: Lints\n---\n' });
  assert.ok(codes(d).includes('link-skill-for-claude:lint'), codes(d).join());
  const t = roundTrip(d, 'link-skill-for-claude', 'lint');
  assert.equal(fs.readlinkSync(path.join(d, '.claude', 'skills', 'lint')), path.join('..', '..', '.agents', 'skills', 'lint'));
  t.undo();
  const noLinks = {
    symlink: () => {
      throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
    },
  };
  const c = roundTrip(d, 'link-skill-for-claude', 'lint', {}, noLinks);
  assert.ok(fs.lstatSync(path.join(d, '.claude', 'skills', 'lint')).isDirectory());
  assert.ok(c.r.warnings.some((x) => /COPY/.test(x)));
  // an edit inside the copy: Undo refuses (it would be lost), then works once the edit is gone
  const edited = path.join(d, '.claude', 'skills', 'lint', 'notes.md');
  fs.writeFileSync(edited, 'mine');
  assert.match(ca.contextUndo(d).error, /changed since the Apply/);
  assert.ok(fs.existsSync(edited));
  fs.rmSync(edited);
  c.undo();
});

test('fix-skill-front-matter: no front matter, and a name that is not the folder', () => {
  const d = project({ '.agents/skills/build/SKILL.md': '# Build the app\n\nRun make.\n', '.agents/skills/test/SKILL.md': '---\nname: tests\ndescription: Runs the tests\nother: 1\n---\nbody\n' });
  assert.ok(codes(d).includes('fix-skill-front-matter:build'), codes(d).join());
  const t = roundTrip(d, 'fix-skill-front-matter', 'build');
  assert.equal(read(path.join(d, '.agents/skills/build/SKILL.md')), '---\nname: build\ndescription: Build the app\n---\n\n# Build the app\n\nRun make.\n');
  t.undo();
  const u = roundTrip(d, 'fix-skill-front-matter', 'test');
  assert.equal(read(path.join(d, '.agents/skills/test/SKILL.md')), '---\nname: test\ndescription: Runs the tests\nother: 1\n---\nbody\n');
  u.undo();
  assert.equal(ca.fixFrontMatter('---\nname: x\ndescription:\n---\n# Hello: world\n', 'x'), '---\nname: x\ndescription: "Hello: world"\n---\n# Hello: world\n');
});

test('hermes-trust: only with confirm; the fake hermes runs; Undo restores ~/.hermes/config.yaml', () => {
  const cfg = path.join(HOME, '.hermes', 'config.yaml');
  w(cfg, 'model: x\n');
  const d = project({ '.agents/skills/a/SKILL.md': '---\nname: a\ndescription: x\n---\n' });
  assert.ok(codes(d).some((c) => c.startsWith('hermes-trust')), codes(d).join());
  fs.rmSync(LOG, { force: true });
  const p = ca.contextPlan(d, 'hermes-trust', null);
  assert.equal(p.plan.needsConfirm, true);
  assert.match(p.plan.commands[0], /skills trust /);
  assert.ok(!fs.existsSync(LOG), 'no CLI in a preview');
  const no = ca.contextApply(d, 'hermes-trust', null, { expect: p.plan.hash });
  assert.equal(no.ok, false);
  assert.equal(no.needsConfirm, true);
  assert.ok(!fs.existsSync(LOG), 'no CLI without confirm');
  const before = read(cfg);
  const r = ca.contextApply(d, 'hermes-trust', null, { expect: p.plan.hash, confirm: true });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.match(read(LOG), new RegExp(`hermes skills trust ${d}`));
  assert.equal(scanContext({ projectDir: d }).hermes.trusted, true);
  assert.deepEqual(ca.contextApply(d, 'hermes-trust', null, { confirm: true }), { ok: true, state: 'unchanged' });
  assert.ok(fs.readdirSync(path.join(process.env.CCS_HOME, 'backup')).some((x) => x.startsWith('hermes-config-')), 'a copy in ~/.domek/backup (as M0)');
  assert.equal(ca.contextUndo(d).ok, true);
  assert.equal(read(cfg), before);
  fs.rmSync(cfg);
});

test('add-mcp for agy: "agy mcp add" (global) for a plain command; env servers stay text, no secret anywhere', () => {
  const SECRET = 'sekret-apply-77';
  const d = project({ '.mcp.json': JSON.stringify({ mcpServers: { docs: { command: 'npx', args: ['-y', 'docs-mcp'] }, keyed: { command: 'srv', env: { TOKEN: SECRET } } } }) });
  assert.ok(codes(d).includes('add-mcp:docs'), codes(d).join());
  const agyFile = path.join(HOME, '.gemini', 'config', 'mcp_config.json');
  const p = ca.contextPlan(d, 'add-mcp', 'docs');
  assert.equal(p.plan.needsConfirm, true);
  assert.match(p.plan.warnings.join(' '), /GLOBAL/);
  const r = ca.contextApply(d, 'add-mcp', 'docs', { expect: p.plan.hash, confirm: true });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(JSON.parse(read(agyFile)).mcpServers.docs, { command: 'npx', args: ['-y', 'docs-mcp'] });
  assert.ok(!codes(d).includes('add-mcp:docs'));
  assert.equal(ca.contextUndo(d).ok, true);
  assert.ok(!fs.existsSync(agyFile), 'agy had no file before – Undo removes it');
  const k = ca.contextPlan(d, 'add-mcp', 'keyed');
  assert.ok(k.plan.blocked, 'an env server is not added through argv');
  assert.ok(!JSON.stringify(k).includes(SECRET));
  assert.equal(ca.contextApply(d, 'add-mcp', 'keyed', { confirm: true }).ok, false);
});

test('compare-mcp: choices without secrets, the chosen entry is copied to the other project file', () => {
  const SECRET = 'sekret-cmp-31';
  const d = project({
    '.mcp.json': JSON.stringify({ mcpServers: { gh: { command: 'gh-mcp', args: ['--v2'], env: { GH: SECRET } } } }),
    '.agents/mcp_config.json': JSON.stringify({ mcpServers: { gh: { command: 'gh-mcp', args: ['--v1'] } } }),
  });
  assert.ok(codes(d).includes('compare-mcp:gh'), codes(d).join());
  const p = ca.contextPlan(d, 'compare-mcp', 'gh');
  assert.match(p.plan.blocked, /Pick/);
  assert.deepEqual(
    p.plan.choices.map((c) => c.id),
    ['claude:.mcp.json', 'antigravity:.agents/mcp_config.json'],
  );
  assert.ok(!JSON.stringify(p).includes(SECRET));
  const t = roundTrip(d, 'compare-mcp', 'gh', { choice: 'claude:.mcp.json' });
  assert.ok(!JSON.stringify(t.pl).includes(SECRET), 'the diff masks env values');
  assert.deepEqual(JSON.parse(read(path.join(d, '.agents', 'mcp_config.json'))).mcpServers.gh, { command: 'gh-mcp', args: ['--v2'], env: { GH: SECRET } });
  t.undo();
});

test('refusals: a symlinked CLAUDE.md, a skills folder linking outside, a changed file, a stale preview, bad ids', () => {
  const outside = path.join(tmp, 'outside');
  w(path.join(outside, 'CLAUDE.md'), '# outside\n');
  const d = project();
  fs.symlinkSync(path.join(outside, 'CLAUDE.md'), path.join(d, 'CLAUDE.md'));
  const p = ca.contextPlan(d, 'move-claude-to-agents', 'AGENTS.md');
  if (p.plan) assert.match(p.plan.blocked, /symlink/);
  assert.equal(read(path.join(outside, 'CLAUDE.md')), '# outside\n');

  // .claude/skills is a symlink to a folder outside: the move must not happen
  const e = project();
  w(path.join(outside, 'skills', 'x', 'SKILL.md'), '---\nname: x\ndescription: d\n---\n');
  fs.mkdirSync(path.join(e, '.claude'));
  fs.symlinkSync(path.join(outside, 'skills'), path.join(e, '.claude', 'skills'));
  const m = ca.contextApply(e, 'move-skill-to-agents', 'x');
  assert.notEqual(m.state, 'applied');
  assert.ok(fs.existsSync(path.join(outside, 'skills', 'x', 'SKILL.md')), 'the outside folder is untouched');

  // a file changed after Apply: Undo refuses and changes nothing
  const f = project({ 'CLAUDE.md': '# a\n', 'AGENTS.md': '# b\n' });
  const r = ca.contextApply(f, 'import-agents-in-claude', 'CLAUDE.md');
  assert.equal(r.ok, true);
  fs.appendFileSync(path.join(f, 'CLAUDE.md'), 'mine\n');
  const u = ca.contextUndo(f);
  assert.equal(u.ok, false);
  assert.match(u.error, /changed since the Apply/);
  assert.match(read(path.join(f, 'CLAUDE.md')), /mine/);

  // a stale preview
  const g = project({ 'CLAUDE.md': '# a\n', 'AGENTS.md': '# b\n' });
  const pl = ca.contextPlan(g, 'import-agents-in-claude', 'CLAUDE.md');
  fs.appendFileSync(path.join(g, 'CLAUDE.md'), 'more\n');
  const s = ca.contextApply(g, 'import-agents-in-claude', 'CLAUDE.md', { expect: pl.plan.hash });
  assert.equal(s.ok, false);
  assert.equal(s.changed, true);
  assert.equal(read(path.join(g, 'CLAUDE.md')), '# a\nmore\n');

  // ids and a tampered record
  assert.equal(ca.contextUndo(g, '../../etc').ok, false);
  const h = project({ 'CLAUDE.md': '# a\n', 'AGENTS.md': '# b\n' });
  const a = ca.contextApply(h, 'import-agents-in-claude', 'CLAUDE.md');
  const mf = path.join(ca.projectBackupDir(fs.realpathSync(h)), a.id, 'manifest.json');
  const man = JSON.parse(read(mf));
  man.ops[0].path = '../../outside/CLAUDE.md';
  fs.writeFileSync(mf, JSON.stringify(man));
  const bad = ca.contextUndo(h);
  assert.equal(bad.ok, false);
  assert.match(bad.error, /outside the project/);
  assert.equal(read(path.join(outside, 'CLAUDE.md')), '# outside\n');

  // codes without an Apply and unknown codes
  assert.equal(ca.contextApply(h, 'no-such-code').state, 'unchanged');
});

test('contextStatusApi: the scan plus the last change for the screen', () => {
  const d = project({ 'CLAUDE.md': '# a\n', 'AGENTS.md': '# b\n' });
  const s0 = ca.contextStatusApi(d);
  assert.equal(s0.ok, true);
  assert.equal(s0.context.schema, 1);
  assert.equal(s0.apply.last, null);
  assert.ok(s0.apply.codes.includes('move-claude-to-agents'));
  assert.ok(!fs.existsSync(path.join(d, '.domek')), 'a status read writes nothing');
  const r = ca.contextApply(d, 'import-agents-in-claude', 'CLAUDE.md');
  assert.equal(ca.contextStatusApi(d).apply.last.id, r.id);
  const g = ca.contextStatusApi(null).apply;
  assert.equal(g.global, true, 'global: M4');
  assert.ok(g.codes.includes('link-global-instructions'));
  assert.ok(!g.codes.includes('move-claude-to-agents'));
});
