// Apply for the global layer (src/context-global.js through src/context-apply.js) – on a temporary HOME with
// fake `claude`, `hermes` and `agy` (never the real ones): every action, the copy, Undo (HOME byte for byte as
// before), a second Apply that does nothing, confirm, refusals outside the agents' folders.
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zb-ctx-global-')));
const HOME = path.join(tmp, 'home');
fs.mkdirSync(HOME, { recursive: true });
process.env.HOME = HOME;
process.env.CCS_HOME = path.join(tmp, 'zb');
process.env.CCS_NO_DISCOVERY = '1';
process.env.CCS_NO_AUTO_DAEMON = '1';
for (const k of ['CLAUDE_CONFIG_DIR', 'HERMES_HOME', 'ZENOBLUE_HERMES_BIN', 'ZENOBLUE_AGY_BIN', 'ZENOBLUE_CLAUDE_BIN', 'ZENOBLUE_SKILLS_DIR', 'CCS_SKILLS_DIR']) delete process.env[k];
after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

// ── fake CLIs (each call logged) ──
const LOG = path.join(tmp, 'cli.log');
const bin = (name, body) => {
  const p = path.join(tmp, 'bin', name);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, `#!/usr/bin/env node\nconst fs = require('fs'); const path = require('path');\nconst a = process.argv.slice(2);\nfs.appendFileSync(${JSON.stringify(LOG)}, ${JSON.stringify(name)} + ' ' + a.join(' ') + '\\n');\n${body}\n`);
  fs.chmodSync(p, 0o755);
  return p;
};
// claude: mcp add-json <n> <json> --scope user / mcp remove <n> --scope user on ~/.claude.json; like the real one it
// also rewrites other keys of the file (numStartups)
process.env.CCS_CLAUDE_BIN = bin(
  'claude',
  `const f = path.join(process.env.HOME, '.claude.json'); let d = {}; try { d = JSON.parse(fs.readFileSync(f, 'utf8')); } catch {}
if (a[a.length - 2] !== '--scope' || a[a.length - 1] !== 'user') process.exit(3);
d.mcpServers = d.mcpServers || {};
if (a[0] === 'mcp' && a[1] === 'add-json' && process.env.FAKE_CLAUDE_FAIL_ADD && a[3].includes(process.env.FAKE_CLAUDE_FAIL_ADD)) { console.error('boom'); process.exit(1); }
if (a[0] === 'mcp' && a[1] === 'add-json') { if (d.mcpServers[a[2]]) { console.error('already exists'); process.exit(1); } d.mcpServers[a[2]] = { ...JSON.parse(a[3]), env: {} }; }
else if (a[0] === 'mcp' && a[1] === 'remove') { if (!d.mcpServers[a[2]]) process.exit(1); delete d.mcpServers[a[2]]; }
else process.exit(2);
d.numStartups = (d.numStartups || 0) + 1; fs.writeFileSync(f, JSON.stringify(d, null, 2));`,
);
// hermes: config set skills.external_dirs <json list> (FAKE_HERMES_BAD: stores it as a string) and mcp add; keeps the
// other top-level blocks of config.yaml
process.env.CCS_HERMES_BIN = bin(
  'hermes',
  `const f = path.join(process.env.HOME, '.hermes', 'config.yaml');
const t = fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '';
const blocks = []; for (const l of t.split('\\n')) { if (!l) continue; if (!/^\\s/.test(l)) blocks.push([l]); else if (blocks.length) blocks[blocks.length - 1].push(l); }
const get = (k) => blocks.find((b) => b[0].startsWith(k + ':'));
const set = (k, lines) => { const i = blocks.findIndex((b) => b[0].startsWith(k + ':')); if (i < 0) blocks.push(lines); else blocks[i] = lines; };
const save = () => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, blocks.map((b) => b.join('\\n')).join('\\n') + '\\n'); };
if (a[0] === 'config' && a[1] === 'set' && a[2] === 'skills.external_dirs') {
  const old = get('skills') || ['skills:']; const keep = []; let skip = false;
  for (const l of old.slice(1)) { if (/^  external_dirs:/.test(l)) { skip = true; continue; } if (skip && /^    -/.test(l)) continue; skip = false; keep.push(l); }
  if (process.env.FAKE_HERMES_BAD) set('skills', ['skills:', ...keep, "  external_dirs: '" + a[3] + "'"]);
  else set('skills', ['skills:', ...keep, '  external_dirs:', ...JSON.parse(a[3]).map((x) => '    - ' + x)]);
  save();
} else if (a[0] === 'mcp' && a[1] === 'add') {
  const name = a[2]; const cmd = a[a.indexOf('--command') + 1]; const ai = a.indexOf('--args'); const args = ai < 0 ? [] : a.slice(ai + 1);
  const old = get('mcp_servers') || ['mcp_servers:']; const keep = []; let skip = false;
  for (const l of old.slice(1)) { if (/^  \\S/.test(l)) skip = l.trim() === name + ':'; if (!skip) keep.push(l); }
  set('mcp_servers', ['mcp_servers:', ...keep, '  ' + name + ':', '    command: ' + cmd, ...(args.length ? ['    args:', ...args.map((x) => '      - ' + x)] : [])]);
  save();
} else process.exit(2);`,
);
process.env.CCS_AGY_BIN = bin(
  'agy',
  `if (a[0] === 'mcp' && a[1] === 'add') { const f = path.join(process.env.HOME, '.gemini', 'config', 'mcp_config.json'); fs.mkdirSync(path.dirname(f), { recursive: true }); let d = {}; try { d = JSON.parse(fs.readFileSync(f, 'utf8')); } catch {} d.mcpServers = d.mcpServers || {}; const k = a.indexOf('--'); d.mcpServers[a[2]] = { command: a[k + 1], args: a.slice(k + 2) }; fs.writeFileSync(f, JSON.stringify(d, null, 2)); } else process.exit(2);`,
);

const ca = await import('../src/guards/context-apply.js');
const cg = await import('../src/guards/context-global.js');
const { scanContext } = await import('../src/guards/context.js');

const w = (p, t = '') => (fs.mkdirSync(path.dirname(p), { recursive: true }), fs.writeFileSync(p, t));
const read = (p) => fs.readFileSync(p, 'utf8');
const H = (...x) => path.join(HOME, ...x);
const skill = (dir, name, body = 'Do it.') => w(path.join(dir, name, 'SKILL.md'), `---\nname: ${name}\ndescription: ${name} skill\n---\n${body}\n`);
/** HOME: path → kind and content (links: target). */
const snap = () => {
  const out = {};
  const walk = (p, r) => {
    for (const x of fs.readdirSync(p).sort()) {
      const q = path.join(p, x);
      const k = path.join(r, x);
      const st = fs.lstatSync(q);
      if (st.isSymbolicLink()) out[k] = `link ${fs.readlinkSync(q)}`;
      else if (st.isDirectory()) {
        out[k] = 'dir';
        walk(q, k);
      } else out[k] = `file ${crypto.createHash('sha1').update(fs.readFileSync(q)).digest('hex')}`;
    }
  };
  walk(HOME, '');
  return out;
};
const reset = () => {
  for (const x of fs.readdirSync(HOME)) fs.rmSync(path.join(HOME, x), { recursive: true, force: true });
  fs.rmSync(LOG, { force: true });
};
const gcodes = () => scanContext({ global: true }).proposals.filter((p) => p.global).map((p) => `${p.code}${p.item ? `:${p.item}` : ''}`);
const cli = () => (fs.existsSync(LOG) ? read(LOG) : '');

/** preview (nothing changes, no CLI) → refused without confirm → apply → gone from the scan → unchanged → (undo). */
function roundTrip(code, item, opts = {}) {
  const before = snap();
  const pl = ca.contextPlan(null, code, item, opts);
  assert.equal(pl.ok, true, JSON.stringify(pl));
  assert.ok(pl.plan, `a plan for ${code}: ${JSON.stringify(pl)}`);
  assert.equal(pl.plan.blocked, null, pl.plan.blocked);
  assert.equal(pl.plan.needsConfirm, true, 'every global change needs confirm');
  assert.deepEqual(snap(), before, 'the preview changes nothing');
  const calls = cli();
  const no = ca.contextApply(null, code, item, { ...opts, expect: pl.plan.hash });
  assert.equal(no.ok, false);
  assert.equal(no.needsConfirm, true);
  assert.deepEqual(snap(), before, 'nothing without confirm');
  assert.equal(cli(), calls, 'no CLI without confirm');
  const r = ca.contextApply(null, code, item, { ...opts, expect: pl.plan.hash, confirm: true });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.state, 'applied');
  assert.ok(fs.existsSync(path.join(process.env.CCS_HOME, 'backup', r.id, 'manifest.json')), 'the record in ~/.domek/backup');
  assert.ok(!gcodes().includes(`${code}${item ? `:${item}` : ''}`), `${code} is not proposed any more: ${gcodes()}`);
  assert.deepEqual(ca.contextApply(null, code, item, { ...opts, confirm: true }), { ok: true, state: 'unchanged' }, 'a second Apply does nothing');
  assert.equal(ca.lastChange(null)?.id, r.id);
  assert.equal(ca.lastChange(null).code, code);
  return {
    r,
    pl: pl.plan,
    undo() {
      const u = ca.contextUndo(null, r.id);
      assert.equal(u.ok, true, JSON.stringify(u));
      assert.deepEqual(snap(), before, 'Undo puts HOME back byte for byte');
      assert.equal(ca.lastChange(null), null);
      assert.equal(ca.contextUndo(null).ok, false, 'nothing more to undo');
    },
  };
}

test('the global space: only the agents\' folders, never through a symlink leading out', () => {
  reset();
  const sp = cg.globalSpace();
  assert.equal(sp.guard(H('.agents', 'AGENTS.md')), H('.agents', 'AGENTS.md'), '~/.agents may be created');
  assert.ok(sp.guard(H('.claude', 'rules', 'x.md')));
  assert.ok(sp.guard(H('.gemini', 'config', 'skills.json')));
  assert.ok(sp.guard('.hermes/config.yaml'), 'relative to the home folder (manifest paths)');
  for (const p of [H('Documents', 'x'), H('.claude.json'), H('.domek', 'x'), '/etc/passwd', H('.agents', '..', 'x')]) assert.throws(() => sp.guard(p), /outside/, p);
  fs.mkdirSync(path.join(tmp, 'elsewhere'), { recursive: true });
  fs.mkdirSync(H('.claude'), { recursive: true });
  fs.symlinkSync(path.join(tmp, 'elsewhere'), H('.claude', 'rules'));
  assert.throws(() => sp.guard(H('.claude', 'rules', 'x.md')), /through a symlink/);
  // a project folder is not the global layer: undefined is not null
  assert.equal(ca.contextPlan(undefined, 'add-mcp', 'x').ok, false);
  assert.equal(ca.contextUndo(undefined).ok, false);
});

test('shared-global-instructions: ~/.claude/CLAUDE.md → ~/.agents/AGENTS.md, an import left in CLAUDE.md, a link for agy', () => {
  reset();
  w(H('.claude', 'CLAUDE.md'), '# Me\n\nAlways answer in Polish.\n@~/notes.md\n<!-- claude-only -->\nUse the Read tool.\n<!-- /claude-only -->\n');
  assert.ok(gcodes().includes('shared-global-instructions'), gcodes().join());
  const t = roundTrip('shared-global-instructions', null);
  assert.equal(read(H('.agents', 'AGENTS.md')), '# Me\n\nAlways answer in Polish.\n');
  assert.equal(read(H('.claude', 'CLAUDE.md')), '@~/.agents/AGENTS.md\n\n@~/notes.md\nUse the Read tool.\n');
  assert.equal(fs.readlinkSync(H('.gemini', 'AGENTS.md')), H('.agents', 'AGENTS.md'));
  const g = scanContext({ global: true });
  assert.deepEqual(g.instructions.shared.linked, { claude: true, antigravity: true });
  assert.equal(g.instructions.agents.antigravity.state, 'sees');
  assert.equal(g.instructions.agents.hermes.state, 'na', 'Hermes: no place – left alone');
  assert.match(t.pl.summary, /SOUL\.md/);
  t.undo();
});

test('link-global-instructions: rules link for Claude; a generated agy rule when ~/.gemini/AGENTS.md is taken; stale → again', () => {
  reset();
  w(H('.agents', 'AGENTS.md'), '# Shared\n');
  w(H('.gemini', 'AGENTS.md'), '# agy own\n');
  assert.ok(gcodes().includes('link-global-instructions'), gcodes().join());
  const t = roundTrip('link-global-instructions', null);
  assert.equal(fs.readlinkSync(H('.claude', 'rules', 'zeno-global.md')), H('.agents', 'AGENTS.md'));
  const rule = H('.gemini', 'config', 'rules', 'zeno-global.md');
  assert.match(read(rule), /^---\ntrigger: always_on\n/);
  assert.match(read(rule), /# Shared/);
  assert.equal(read(H('.gemini', 'AGENTS.md')), '# agy own\n', 'not overwritten');
  // the source changes → the copy is out of date → the same code generates it again
  fs.writeFileSync(H('.agents', 'AGENTS.md'), '# Shared v2\n');
  const g = scanContext({ global: true });
  assert.ok(g.divergences.some((d) => d.code === 'global-rule-stale'));
  const r2 = ca.contextApply(null, 'link-global-instructions', null, { confirm: true });
  assert.equal(r2.ok, true, JSON.stringify(r2));
  assert.match(read(rule), /# Shared v2/);
  assert.ok(!gcodes().includes('link-global-instructions'));
  assert.equal(ca.contextUndo(null).ok, true);
  assert.match(read(rule), /# Shared\n/);
  assert.equal(ca.contextUndo(null, t.r.id).ok, false, 'only the last change – the older one is not offered after an Undo');
});

test('share-global-skill: moved to ~/.agents/skills, link for Claude, skills.json for agy, hermes config set; failing hermes = all put back', () => {
  reset();
  skill(H('.claude', 'skills'), 'tool');
  w(H('.hermes', 'config.yaml'), 'model: x\n');
  assert.ok(gcodes().includes('share-global-skill:tool'), gcodes().join());
  // Hermes stores the list as a string: the verify fails, the moved folder and config.yaml come back
  const before = snap();
  process.env.FAKE_HERMES_BAD = '1';
  const bad = ca.contextApply(null, 'share-global-skill', 'tool', { confirm: true });
  delete process.env.FAKE_HERMES_BAD;
  assert.equal(bad.ok, false);
  assert.match(bad.error, /put back/);
  assert.deepEqual(snap(), before, 'a failed command puts back every step');
  assert.equal(ca.lastChange(null), null, 'a failed change is not offered for Undo');
  fs.rmSync(LOG, { force: true });
  const t = roundTrip('share-global-skill', 'tool');
  assert.match(t.pl.commands.join(), /hermes config set skills.external_dirs/);
  assert.ok(fs.existsSync(H('.agents', 'skills', 'tool', 'SKILL.md')));
  assert.equal(fs.readlinkSync(H('.claude', 'skills', 'tool')), H('.agents', 'skills', 'tool'));
  assert.deepEqual(JSON.parse(read(H('.gemini', 'config', 'skills.json'))), { entries: [{ path: H('.agents', 'skills') }] });
  assert.match(read(H('.hermes', 'config.yaml')), /external_dirs:\n {4}- .*\.agents\/skills/);
  assert.match(read(H('.hermes', 'config.yaml')), /^model: x/, 'the rest of config.yaml stays');
  const row = scanContext({ global: true }).skills.find((r) => r.name === 'tool');
  assert.deepEqual(Object.values(row.agents).map((c) => c.state), ['sees', 'sees', 'sees']);
  t.undo();
});

test('replace-imported-copy: the "hermes migrate" copy goes to the copy folder, Hermes reads ~/.agents/skills', () => {
  reset();
  skill(H('.claude', 'skills'), 'deploy', 'Deploy v2.');
  skill(H('.hermes', 'skills', 'claude-code-imports'), 'deploy', 'Deploy v1.');
  assert.ok(gcodes().includes('replace-imported-copy:deploy'), gcodes().join());
  const t = roundTrip('replace-imported-copy', 'deploy');
  assert.ok(t.pl.files.some((f) => f.kind === 'stash' && /- Deploy v1\.\n\+ Deploy v2\./.test(f.diff)), JSON.stringify(t.pl.files));
  assert.ok(!fs.existsSync(H('.hermes', 'skills', 'claude-code-imports', 'deploy')));
  assert.ok(fs.readdirSync(path.join(process.env.CCS_HOME, 'backup', t.r.id, 'files')).some((x) => x.endsWith('-deploy')), 'kept in the copy folder');
  assert.equal(fs.readlinkSync(H('.claude', 'skills', 'deploy')), H('.agents', 'skills', 'deploy'));
  t.undo();
});

test('compare-skill (global): pick a copy; the other folder becomes a link to it', () => {
  reset();
  skill(H('.claude', 'skills'), 'fmt', 'A');
  skill(H('.gemini', 'config', 'skills'), 'fmt', 'B');
  assert.ok(gcodes().includes('compare-skill:fmt'), gcodes().join());
  const p = ca.contextPlan(null, 'compare-skill', 'fmt');
  assert.match(p.plan.blocked, /Pick/);
  assert.deepEqual(p.plan.choices.map((c) => c.id).sort(), ['~/.claude/skills/fmt', '~/.gemini/config/skills/fmt']);
  const t = roundTrip('compare-skill', 'fmt', { choice: '~/.claude/skills/fmt' });
  assert.equal(fs.readlinkSync(H('.gemini', 'config', 'skills', 'fmt')), H('.claude', 'skills', 'fmt'));
  t.undo();
});

test('install-zenobot-skill: the agents without it get skill/SKILL.md; existing folders are not overwritten', () => {
  reset();
  w(H('.claude', 'skills', 'domek', 'SKILL.md'), read(path.join(path.dirname(fileURLToPath(import.meta.url)),'..', 'skill', 'SKILL.md')));
  const prop = scanContext({ global: true }).proposals.find((p) => p.code === 'install-zenobot-skill');
  assert.ok(prop, gcodes().join());
  const t = roundTrip('install-zenobot-skill', 'domek');
  assert.ok(fs.existsSync(H('.hermes', 'skills', 'domek', 'SKILL.md')));
  assert.ok(fs.existsSync(H('.gemini', 'config', 'skills', 'domek', 'SKILL.md')));
  t.undo();
});

test('add-mcp (global): through claude / hermes / agy CLIs; Undo of Claude runs "claude mcp remove" even after Claude rewrote ~/.claude.json', () => {
  reset();
  const SECRET = 'sekret-global-55';
  w(H('.claude.json'), JSON.stringify({ numStartups: 3, mcpServers: { docs: { type: 'stdio', command: 'npx', args: ['docs-mcp'] }, keyed: { command: 'srv', env: { TOKEN: SECRET } } } }, null, 2));
  w(H('.hermes', 'config.yaml'), 'model: x\n');
  w(H('.gemini', 'config', 'mcp_config.json'), JSON.stringify({ mcpServers: { keyed: { command: 'srv' } } }));
  assert.ok(gcodes().includes('add-mcp:docs'), gcodes().join());
  const before = snap();
  const t = roundTrip('add-mcp', 'docs');
  assert.match(cli(), /hermes mcp add docs --command npx --args docs-mcp/);
  assert.match(cli(), /agy mcp add docs -- npx docs-mcp/);
  assert.deepEqual(JSON.parse(read(H('.gemini', 'config', 'mcp_config.json'))).mcpServers.docs, { command: 'npx', args: ['docs-mcp'] });
  t.undo();
  assert.deepEqual(snap(), before);
  // a server only agy has → claude mcp add-json --scope user
  w(H('.gemini', 'config', 'mcp_config.json'), JSON.stringify({ mcpServers: { keyed: { command: 'srv' }, solo: { command: 'solo-mcp', args: ['--x'] } } }));
  const p = ca.contextPlan(null, 'add-mcp', 'solo');
  assert.ok(p.plan.commands.some((c) => /claude mcp add-json solo '\{"type":"stdio","command":"solo-mcp","args":\["--x"\]\}' --scope user/.test(c)), p.plan.commands.join('\n'));
  const r = ca.contextApply(null, 'add-mcp', 'solo', { expect: p.plan.hash, confirm: true });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(JSON.parse(read(H('.claude.json'))).mcpServers.solo.command, 'solo-mcp');
  const cj = JSON.parse(read(H('.claude.json')));
  cj.numStartups = 99; // Claude rewrote its file meanwhile
  fs.writeFileSync(H('.claude.json'), JSON.stringify(cj));
  assert.equal(ca.contextUndo(null).ok, true);
  const after1 = JSON.parse(read(H('.claude.json')));
  assert.equal(after1.mcpServers.solo, undefined, 'Undo removed only that entry');
  assert.equal(after1.mcpServers.keyed.env.TOKEN, SECRET, 'other entries untouched');
  assert.match(cli(), /claude mcp remove solo --scope user/);
  // a server with env is never passed through argv; the secret is nowhere in the plan
  const k = ca.contextPlan(null, 'add-mcp', 'keyed');
  assert.ok(!JSON.stringify(k).includes(SECRET));
  assert.ok(!cli().includes(SECRET));
});

test('a CLI that ends without reading its answers (EPIPE on stdin) is judged by its exit status; a missing one is still an error', () => {
  const unread = 'y\n'.repeat(1 << 20); // more than a pipe holds: the write always fails
  const node = (code) => ca.spawnCli([process.execPath, '-e', code], unread);
  const ok = node('process.exit(0)');
  assert.equal(ok.error, undefined);
  assert.equal(ok.status, 0);
  assert.equal(node('process.exit(3)').status, 3);
  assert.equal(ca.spawnCli([path.join(tmp, 'no-such-cli')], 'y\n').error.code, 'ENOENT');
});

test('compare-mcp (global): the chosen entry goes to the other agents; Claude through remove + add-json, Undo puts its entry back', () => {
  reset();
  w(H('.claude.json'), JSON.stringify({ mcpServers: { gh: { type: 'stdio', command: 'gh-mcp', args: ['--v1'] } } }, null, 2));
  w(H('.gemini', 'config', 'mcp_config.json'), JSON.stringify({ mcpServers: { gh: { command: 'gh-mcp', args: ['--v2'] } } }));
  w(H('.hermes', 'config.yaml'), 'mcp_servers:\n  gh:\n    command: gh-mcp\n    args:\n      - --v1\n');
  assert.ok(gcodes().includes('compare-mcp:gh'), gcodes().join());
  const p = ca.contextPlan(null, 'compare-mcp', 'gh');
  assert.deepEqual(p.plan.choices.map((c) => c.id), ['claude:user', 'hermes:config', 'antigravity:global']);
  const pl = ca.contextPlan(null, 'compare-mcp', 'gh', { choice: 'antigravity:global' });
  assert.equal(pl.plan.blocked, null, pl.plan.blocked);
  // remove works, add-json of the new entry fails: the old entry comes back (worked out from what is there now)
  const before = snap();
  process.env.FAKE_CLAUDE_FAIL_ADD = '--v2';
  const bad = ca.contextApply(null, 'compare-mcp', 'gh', { choice: 'antigravity:global', confirm: true });
  delete process.env.FAKE_CLAUDE_FAIL_ADD;
  assert.equal(bad.ok, false);
  assert.match(bad.error, /put back/, bad.error);
  assert.deepEqual(JSON.parse(read(H('.claude.json'))).mcpServers.gh.args, ['--v1']);
  assert.equal(snap()['.hermes/config.yaml'], before['.hermes/config.yaml'], 'Hermes never ran');
  const r = ca.contextApply(null, 'compare-mcp', 'gh', { choice: 'antigravity:global', expect: pl.plan.hash, confirm: true });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(JSON.parse(read(H('.claude.json'))).mcpServers.gh.args, ['--v2']);
  assert.match(read(H('.hermes', 'config.yaml')), /- --v2/);
  assert.ok(!gcodes().includes('compare-mcp:gh'));
  assert.equal(ca.contextUndo(null).ok, true);
  assert.deepEqual(JSON.parse(read(H('.claude.json'))).mcpServers.gh.args, ['--v1']);
  assert.match(read(H('.hermes', 'config.yaml')), /- --v1/);
});

test('refusals: a symlinked agent folder leading out, Undo after a hand edit, a stale preview', () => {
  reset();
  // ~/.claude/skills → a folder outside: linking a shared skill there is refused before anything is written
  fs.mkdirSync(path.join(tmp, 'elsewhere-skills'), { recursive: true });
  fs.mkdirSync(H('.claude'), { recursive: true });
  fs.symlinkSync(path.join(tmp, 'elsewhere-skills'), H('.claude', 'skills'));
  skill(H('.agents', 'skills'), 'only-shared');
  w(H('.gemini', 'config', 'skills.json'), JSON.stringify({ entries: [{ path: H('.agents', 'skills') }] }));
  const p = ca.contextPlan(null, 'share-global-skill', 'only-shared');
  assert.ok(p.plan, JSON.stringify(p) + gcodes().join());
  assert.match(p.plan.blocked || '', /Not possible: outside/);
  assert.equal(ca.contextApply(null, 'share-global-skill', 'only-shared', { confirm: true }).ok, false);
  assert.deepEqual(fs.readdirSync(path.join(tmp, 'elsewhere-skills')), [], 'nothing written outside');
  // Undo refuses when the file was edited by hand since the Apply
  reset();
  w(H('.agents', 'AGENTS.md'), '# S\n');
  w(H('.gemini', 'AGENTS.md'), '# own\n');
  const r = ca.contextApply(null, 'link-global-instructions', null, { confirm: true });
  assert.equal(r.ok, true, JSON.stringify(r));
  fs.appendFileSync(H('.gemini', 'config', 'rules', 'zeno-global.md'), 'my edit\n');
  assert.match(ca.contextUndo(null).error, /changed since the Apply/);
  // a stale preview hash
  reset();
  w(H('.agents', 'AGENTS.md'), '# S\n');
  const pl = ca.contextPlan(null, 'link-global-instructions', null);
  w(H('.gemini', 'AGENTS.md'), '# appeared\n');
  const s = ca.contextApply(null, 'link-global-instructions', null, { expect: pl.plan.hash, confirm: true });
  assert.equal(s.changed, true);
});

// ── the project leftovers of M3 ──
let n = 0;
const project = (files = {}) => {
  const d = path.join(tmp, 'code', `p${++n}`);
  fs.mkdirSync(path.join(d, '.git'), { recursive: true });
  for (const [k, v] of Object.entries(files)) w(path.join(d, k), v);
  return d;
};
const pcodes = (d) => scanContext({ projectDir: d }).proposals.filter((p) => !p.global).map((p) => `${p.code}${p.item ? `:${p.item}` : ''}`);

test('project add-agents-md: GEMINI.md renamed to AGENTS.md; no single source = refused (never an empty AGENTS.md)', () => {
  reset();
  const d = project({ 'GEMINI.md': '# Rules\n' });
  assert.ok(pcodes(d).includes('add-agents-md:AGENTS.md'), pcodes(d).join());
  const pl = ca.contextPlan(d, 'add-agents-md', 'AGENTS.md');
  assert.equal(pl.plan.blocked, null);
  const r = ca.contextApply(d, 'add-agents-md', 'AGENTS.md', { expect: pl.plan.hash });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(read(path.join(d, 'AGENTS.md')), '# Rules\n');
  assert.ok(!fs.existsSync(path.join(d, 'GEMINI.md')));
  assert.ok(!pcodes(d).includes('add-agents-md:AGENTS.md'));
  assert.equal(ca.contextUndo(d).ok, true);
  assert.equal(read(path.join(d, 'GEMINI.md')), '# Rules\n');
  assert.ok(!fs.existsSync(path.join(d, 'AGENTS.md')));
  const e = project({ '.claude/rules/a.md': '# only Claude rules\n' });
  const pe = ca.contextPlan(e, 'add-agents-md', 'AGENTS.md');
  if (pe.plan) assert.match(pe.plan.blocked, /by hand/);
  assert.ok(!fs.existsSync(path.join(e, 'AGENTS.md')));
});

test('project compare-skill: the chosen copy stays, the other folder becomes a relative link', () => {
  reset();
  const d = project({ '.claude/skills/s/SKILL.md': '---\nname: s\ndescription: A\n---\nA\n', '.agents/skills/s/SKILL.md': '---\nname: s\ndescription: B\n---\nB\n' });
  assert.ok(pcodes(d).includes('compare-skill:s'), pcodes(d).join());
  const pl = ca.contextPlan(d, 'compare-skill', 's', { choice: '.agents/skills/s' });
  assert.equal(pl.plan.blocked, null, pl.plan.blocked);
  assert.equal(pl.plan.needsConfirm, false, 'a project change needs no extra confirm');
  const r = ca.contextApply(d, 'compare-skill', 's', { choice: '.agents/skills/s', expect: pl.plan.hash });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(fs.readlinkSync(path.join(d, '.claude', 'skills', 's')), '../../.agents/skills/s');
  assert.ok(!pcodes(d).includes('compare-skill:s'));
  assert.equal(ca.contextUndo(d).ok, true);
  assert.equal(read(path.join(d, '.claude', 'skills', 's', 'SKILL.md')), '---\nname: s\ndescription: A\n---\nA\n');
});
