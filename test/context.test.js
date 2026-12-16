// the context scanner (src/context.js) – read only – on a temporary HOME with projects in different layouts.
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ctx = await import('../src/guards/context.js');
const BIN = fileURLToPath(new URL('../bin/domek.js', import.meta.url));
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zb-context-')));
const HOME = path.join(tmp, 'home');
const ENV = {}; // no HERMES_HOME / CLAUDE_CONFIG_DIR
const SECRET = 'sekret-token-123';

const w = (p, text = '') => {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, text);
};
const proj = (name, files = {}, { git = true } = {}) => {
  const d = path.join(HOME, 'code', name);
  fs.mkdirSync(d, { recursive: true });
  if (git) fs.mkdirSync(path.join(d, '.git'), { recursive: true });
  for (const [f, t] of Object.entries(files)) w(path.join(d, f), t);
  return d;
};
const skill = (dir, folder, { name = folder, description = 'does things' } = {}) => w(path.join(dir, folder, 'SKILL.md'), `---\nname: ${name}\n${description ? `description: ${description}\n` : ''}---\nbody of ${folder}\n`);
const scan = (dir, o = {}) => ctx.scanContext({ projectDir: dir, home: HOME, env: ENV, ...o });
const codes = (r) => r.divergences.map((d) => d.code);
const readsOf = (r, id) => r.instructions.agents[id].reads.map((x) => path.basename(x.path));

// global layer: Claude user file + skill, Hermes config (MCP, trust), an EMPTY agy MCP file, shared ~/.agents
w(path.join(HOME, '.claude', 'CLAUDE.md'), '# my global rules\n');
skill(path.join(HOME, '.claude', 'skills'), 'domek');
w(path.join(HOME, '.claude.json'), JSON.stringify({ mcpServers: { 'only-claude': { command: '/usr/bin/foo', args: ['--x'], env: { API_KEY: SECRET } } } }));
w(path.join(HOME, '.gemini', 'config', 'mcp_config.json'), ''); // empty – like the user's real one
w(path.join(HOME, '.gemini', 'config', 'rules', 'no-front.md'), 'rule without front matter\n');
w(path.join(HOME, '.agents', 'AGENTS.md'), 'shared global\n');
skill(path.join(HOME, '.hermes', 'skills', 'research'), 'arxiv');
w(path.join(HOME, '.hermes', 'skills', '.bundled_manifest'), 'arxiv:abc\n');
skill(path.join(HOME, '.hermes', 'skills', 'claude-code-imports'), 'deploy');

const onlyClaude = proj('only-claude', { 'CLAUDE.md': '# rules for claude\n' });
const onlyAgents = proj('only-agents', { 'AGENTS.md': '# shared rules\n' });
const both = proj('both', { 'CLAUDE.md': '# claude\n', 'AGENTS.md': '# agents\n' });
const imported = proj('imported', { 'CLAUDE.md': '@AGENTS.md\n\nclaude only\n', 'AGENTS.md': '# agents\n' });
const emptyAgents = proj('empty-agents', { 'CLAUDE.md': '# claude\n', 'AGENTS.md': '  \n' });
const big = proj('big', { 'AGENTS.md': 'x'.repeat(25 * 1024) });
const noGit = proj('no-git', { 'AGENTS.md': '# a\n' }, { git: false });
const skills = proj('skills', {
  'AGENTS.md': '# a\n',
  '.mcp.json': JSON.stringify({ mcpServers: { github: { command: 'npx', args: ['gh-mcp'], env: { GITHUB_TOKEN: SECRET } }, docs: { url: `https://docs.example.com/mcp?key=${SECRET}`, headers: { Authorization: SECRET } } } }),
  '.agents/mcp_config.json': JSON.stringify({ mcpServers: { github: { command: 'npx', args: ['gh-mcp'] } } }),
});
skill(path.join(skills, '.claude', 'skills'), 'alpha');
skill(path.join(skills, '.agents', 'skills'), 'beta');
skill(path.join(skills, '.agents', 'skills'), 'gamma', { name: 'other-name' });
skill(path.join(skills, '.agents', 'skills'), 'delta', { description: '' });
fs.symlinkSync('../../.agents/skills/beta', path.join(skills, '.claude', 'skills', 'beta'));
fs.symlinkSync('../../nowhere', path.join(skills, '.claude', 'skills', 'dead'));
fs.symlinkSync('loop', path.join(skills, '.agents', 'skills', 'loop'));
const broken = proj('broken', { 'AGENTS.md': '# a\n', '.mcp.json': '{ not json', '.agents/mcp_config.json': '' });
fs.symlinkSync('CLAUDE.md', path.join(broken, 'CLAUDE.md.loop'));
// Hermes: servers in 3 entry shapes, a commented-out external_dirs, the skills project trusted
w(
  path.join(HOME, '.hermes', 'config.yaml'),
  `skills:
  creation_nudge_interval: 15
  # external_dirs:
  #   - ~/.agents/skills
  trusted_project_dirs:
    - ${skills}
mcp_servers:
  github:
    command: npx
    args:
      - gh-mcp-other
  justpipe:
    url: http://localhost:3000/api/mcp
  off:
    command: x
    enabled: false
other: 1
`,
);

const snapshot = () => {
  const out = [];
  const walk = (d) => {
    for (const n of fs.readdirSync(d).sort()) {
      const p = path.join(d, n);
      const st = fs.lstatSync(p);
      out.push(`${p} ${st.mtimeMs} ${st.size}`);
      if (st.isDirectory() && !st.isSymbolicLink()) walk(p);
    }
  };
  walk(tmp);
  return out.join('\n');
};

test('yamlList ignores comments; hermesMcpNames lists servers', () => {
  const text = fs.readFileSync(path.join(HOME, '.hermes', 'config.yaml'), 'utf8');
  assert.deepEqual(ctx.yamlList(text, 'skills', 'external_dirs'), []);
  assert.deepEqual(ctx.yamlList(text, 'skills', 'trusted_project_dirs'), [skills]);
  assert.deepEqual(ctx.yamlList('skills:\n  external_dirs: [~/a, "~/b"]\n', 'skills', 'external_dirs'), ['~/a', '~/b']);
  assert.deepEqual(ctx.hermesMcpNames(text), ['github', 'justpipe', 'off']);
  assert.deepEqual(ctx.hermesMcpNames('mcp_servers: [\n\t garbage :::\n'), []);
  assert.equal(ctx.importsAgentsMd('```\n@AGENTS.md\n```\n'), false);
  assert.equal(ctx.importsAgentsMd('see @./AGENTS.md\n'), true);
});

test('only CLAUDE.md: Claude and Hermes read it, agy sees nothing → proposal to move it to AGENTS.md', () => {
  const r = scan(onlyClaude);
  assert.equal(r.schema, 1);
  assert.equal(r.scope, 'project');
  assert.equal(r.gitRoot, onlyClaude);
  assert.deepEqual(readsOf(r, 'claude'), ['CLAUDE.md']); // not ~/.claude/CLAUDE.md – that is the global layer
  assert.equal(r.instructions.agents.hermes.type, 'CLAUDE.md');
  assert.equal(r.instructions.agents.antigravity.state, 'no');
  assert.match(r.instructions.agents.antigravity.reason, /CLAUDE\.md/);
  assert.ok(codes(r).includes('instructions-missing'));
  assert.ok(r.proposals.some((p) => p.code === 'move-claude-to-agents' && p.divergence === 'instructions-missing'));
  assert.equal(r.instructions.global.agents.claude.state, 'sees');
  assert.equal(r.instructions.global.agents.hermes.state, 'na');
});

test('only AGENTS.md: all three agents read it, no instruction divergence', () => {
  const r = scan(onlyAgents);
  for (const id of ctx.CONTEXT_AGENTS) assert.equal(r.instructions.agents[id].state, 'sees', id);
  assert.deepEqual(readsOf(r, 'claude'), ['AGENTS.md']);
  assert.ok(!codes(r).some((c) => c.startsWith('instructions') || c === 'agents-md-empty'));
});

test('both files: Claude reads CLAUDE.md, Hermes and agy AGENTS.md → split; @AGENTS.md import fixes it', () => {
  const r = scan(both);
  assert.deepEqual(readsOf(r, 'claude'), ['CLAUDE.md']);
  assert.ok(r.instructions.agents.claude.ignored.some((x) => x.path.endsWith('AGENTS.md')));
  assert.equal(r.instructions.agents.claude.uncertain, true); // the "read both" setting is not checked
  assert.deepEqual(readsOf(r, 'hermes'), ['AGENTS.md']);
  assert.ok(r.instructions.agents.hermes.ignored.some((x) => x.path.endsWith('CLAUDE.md')));
  assert.deepEqual(readsOf(r, 'antigravity'), ['AGENTS.md']);
  assert.ok(codes(r).includes('instructions-split'));
  assert.ok(r.proposals.some((p) => p.code === 'import-agents-in-claude'));

  const i = scan(imported);
  assert.deepEqual(readsOf(i, 'claude'), ['CLAUDE.md', 'AGENTS.md']);
  assert.equal(i.instructions.agents.claude.reads[1].via, 'import');
  assert.ok(!codes(i).includes('instructions-split'));
});

test('empty AGENTS.md: Hermes 0.23.5 falls through to CLAUDE.md, agy gets nothing', () => {
  const r = scan(emptyAgents);
  assert.deepEqual(readsOf(r, 'hermes'), ['CLAUDE.md']);
  assert.equal(r.instructions.agents.antigravity.state, 'no');
  assert.ok(codes(r).includes('agents-md-empty'));
  assert.ok(codes(r).includes('instructions-missing'));
  assert.ok(r.proposals.some((p) => p.code === 'fill-agents-md'));
});

test('AGENTS.md over 24 KB: agy warn; no git repository: agy uncertain, Hermes no project skills', () => {
  const r = scan(big);
  assert.equal(r.instructions.agents.antigravity.state, 'warn');
  assert.ok(codes(r).includes('instructions-too-large'));
  const n = scan(noGit);
  assert.equal(n.gitRoot, null);
  assert.equal(n.instructions.agents.antigravity.uncertain, true);
  assert.equal(n.instructions.agents.hermes.state, 'sees');
});

test('skills: sources, links, trust, agy validation, broken links and loops', () => {
  const r = scan(skills);
  const row = (n) => r.skills.find((s) => s.name === n && s.scope === 'project');
  assert.deepEqual([row('alpha').agents.claude.state, row('alpha').agents.hermes.state, row('alpha').agents.antigravity.state], ['sees', 'no', 'no']);
  assert.ok(r.proposals.some((p) => p.code === 'move-skill-to-agents' && p.item === 'alpha'));
  const beta = row('beta');
  assert.equal(beta.agents.claude.kind, 'link');
  assert.equal(beta.agents.claude.uncertain, false);
  assert.equal(beta.agents.hermes.state, 'sees'); // trusted in config.yaml
  assert.equal(beta.agents.antigravity.state, 'sees');
  assert.equal(beta.identical, true);
  assert.equal(row('gamma').agents.antigravity.state, 'no');
  assert.ok(codes(r).includes('skill-invalid-agy'));
  assert.equal(row('delta').agents.antigravity.state, 'no');
  assert.ok(r.warnings.some((x) => x.code === 'broken-link' && x.path.endsWith('dead')));
  assert.ok(r.warnings.some((x) => x.code === 'link-loop' && x.path.endsWith('loop')));
  assert.equal(r.hermes.trusted, true);
  // the same layout untrusted: Hermes ⚠ + proposal "hermes skills trust"
  const other = proj('skills-untrusted');
  skill(path.join(other, '.agents', 'skills'), 'beta');
  const u = scan(other);
  assert.equal(u.skills.find((s) => s.name === 'beta').agents.hermes.state, 'warn');
  assert.ok(u.proposals.some((p) => p.code === 'hermes-trust'));
  assert.ok(u.proposals.some((p) => p.code === 'link-skill-for-claude'));
});

test('MCP from .mcp.json, .agents/mcp_config.json, ~/.claude.json and Hermes config.yaml – no secrets in the result', () => {
  const r = scan(skills);
  const gh = r.mcp.find((m) => m.name === 'github' && m.scope === 'project');
  assert.equal(gh.agents.claude.state, 'sees');
  assert.equal(gh.agents.antigravity.state, 'sees');
  assert.equal(gh.agents.antigravity.uncertain, true);
  assert.equal(gh.agents.hermes.state, 'sees'); // through its global config
  assert.match(gh.agents.hermes.source, /global/);
  assert.equal(gh.identical, false); // Hermes runs other args
  assert.ok(codes(r).includes('mcp-different'));
  const docs = r.mcp.find((m) => m.name === 'docs');
  assert.equal(docs.agents.hermes.state, 'na');
  assert.equal(docs.agents.antigravity.state, 'no');
  assert.deepEqual(docs.sources[0].headerKeys, ['Authorization']);
  assert.equal(docs.sources[0].urlOrigin, 'https://docs.example.com');
  assert.ok(r.proposals.some((p) => p.code === 'add-mcp' && p.item === 'docs'));
  assert.ok(!JSON.stringify(r).includes(SECRET));
  assert.ok(r.warnings.some((x) => x.code === 'parse-error' && x.path.endsWith(path.join('config', 'mcp_config.json'))));

  const g = scan(null, { global: true });
  assert.equal(g.scope, 'global');
  const off = g.mcp.find((m) => m.name === 'off');
  assert.equal(off.agents.hermes.state, 'warn');
  assert.equal(g.mcp.find((m) => m.name === 'only-claude').agents.claude.state, 'sees');
  assert.ok(!JSON.stringify(g).includes(SECRET));
});

test('global layer: ~/.agents/AGENTS.md unread, agy rule without front matter, Hermes bundled and imported skills', () => {
  const g = scan(null, { global: true });
  assert.equal(g.dir, null);
  assert.equal(g.instructions.agents.claude.state, 'sees');
  assert.equal(g.instructions.agents.hermes.state, 'na');
  assert.equal(g.instructions.agents.antigravity.state, 'no');
  assert.ok(g.instructions.agents.antigravity.ignored.some((x) => x.path.endsWith('no-front.md')));
  assert.ok(codes(g).includes('global-shared-unread'));
  assert.ok(codes(g).includes('skill-builtin')); // arxiv
  assert.ok(codes(g).includes('skill-imported-copy')); // deploy
  assert.ok(g.proposals.some((p) => p.code === 'install-zenobot-skill'));
});

test('broken files never throw: invalid .mcp.json, empty .agents/mcp_config.json, a symlink loop, a missing folder', () => {
  const r = scan(broken);
  assert.ok(r.warnings.filter((x) => x.code === 'parse-error').length >= 2);
  assert.equal(r.mcp.filter((m) => m.scope === 'project').length, 0);
  const missing = scan(path.join(HOME, 'nope'));
  assert.equal(missing.instructions.agents.claude.state, 'no');
  // a HOME with nothing at all
  const empty = ctx.scanContext({ projectDir: tmp, home: path.join(tmp, 'empty-home'), env: ENV, global: true });
  assert.deepEqual(empty.skills, []);
  assert.deepEqual(empty.mcp, []);
});

test('no false split: CLAUDE.md linked to AGENTS.md or the same text; .claude/rules do not push AGENTS.md out', () => {
  const linked = proj('linked', { 'AGENTS.md': '# shared\n' });
  fs.symlinkSync('AGENTS.md', path.join(linked, 'CLAUDE.md'));
  assert.ok(!codes(scan(linked)).includes('instructions-split'));
  const same = proj('same', { 'AGENTS.md': '# shared\n', 'CLAUDE.md': '# shared\n\n' });
  assert.ok(!codes(scan(same)).includes('instructions-split'));
  const rules = proj('rules', { 'AGENTS.md': '# shared\n', '.claude/rules/style.md': 'style\n' });
  const r = scan(rules);
  assert.deepEqual(readsOf(r, 'claude'), ['AGENTS.md', 'style.md']);
  assert.deepEqual(r.instructions.agents.claude.ignored, []);
});

test('an instruction file linking outside the project: Hermes skips it; a folder cycle in Hermes skills', () => {
  w(path.join(HOME, 'elsewhere.md'), '# outside\n');
  const out = proj('outside');
  fs.symlinkSync(path.join(HOME, 'elsewhere.md'), path.join(out, 'AGENTS.md'));
  const r = scan(out);
  assert.equal(r.instructions.agents.hermes.state, 'no');
  assert.ok(codes(r).includes('link-outside-project'));
  assert.equal(r.instructions.agents.antigravity.state, 'sees');
  assert.equal(r.instructions.agents.antigravity.uncertain, true); // agy and a symlinked rule file
  // ~/.hermes/skills/research/back → .. (a cycle) must not hang or repeat skills
  const h2 = path.join(tmp, 'home-cycle');
  skill(path.join(h2, '.hermes', 'skills', 'cat'), 'one');
  fs.symlinkSync('..', path.join(h2, '.hermes', 'skills', 'cat', 'back'));
  fs.mkdirSync(path.join(h2, '.claude', 'rules'), { recursive: true });
  w(path.join(h2, '.claude', 'rules', 'a.md'), 'a\n');
  fs.symlinkSync('.', path.join(h2, '.claude', 'rules', 'again'));
  const g = ctx.scanContext({ home: h2, env: ENV, global: true });
  assert.deepEqual(g.skills.map((s) => s.name), ['one']);
  assert.equal(g.instructions.agents.claude.reads.length, 1);
});

test('a broken config.yaml and ~/.claude.json: full scan, warnings only', () => {
  const h3 = path.join(tmp, 'home-broken');
  w(path.join(h3, '.hermes', 'config.yaml'), 'mcp_servers:\n\t- [oops\n  : :\nskills: {{{\n');
  w(path.join(h3, '.claude.json'), '{"mcpServers": ');
  w(path.join(h3, '.gemini', 'config', 'skills.json'), 'nope');
  const p = path.join(h3, 'p');
  w(path.join(p, '.git', 'HEAD'), '');
  w(path.join(p, 'AGENTS.md'), '# a\n');
  const r = ctx.scanContext({ projectDir: p, home: h3, env: ENV });
  assert.ok(r.warnings.some((x) => x.code === 'parse-error' && x.path.endsWith('.claude.json')));
  assert.ok(r.warnings.some((x) => x.code === 'parse-error' && x.path.endsWith('skills.json')));
  assert.deepEqual(r.mcp, []);
  assert.equal(r.instructions.agents.hermes.state, 'sees');
});

test('the scan writes nothing; the stable keys are always there', () => {
  const before = snapshot();
  const r = scan(skills);
  scan(null, { global: true });
  assert.equal(snapshot(), before);
  for (const k of ['schema', 'scope', 'dir', 'gitRoot', 'home', 'agents', 'hermes', 'instructions', 'skillRoots', 'skills', 'mcp', 'divergences', 'proposals', 'warnings']) assert.ok(k in r, k);
  for (const row of [...r.skills, ...r.mcp]) for (const id of ctx.CONTEXT_AGENTS) assert.deepEqual(Object.keys(row.agents[id]), ['state', 'source', 'path', 'kind', 'reason', 'uncertain', 'uncertainWhy']);
  const g = scan(null, { global: true });
  const keys = (o) => Object.keys(o).sort().join();
  assert.equal(keys(r.instructions), keys(g.instructions));
  assert.equal(keys(r), keys(g));
  for (const id of ctx.CONTEXT_AGENTS) assert.equal(keys(r.instructions.agents[id]), keys(g.instructions.agents[id]));
  const srcKeys = new Set([...r.skills, ...g.skills].flatMap((s) => s.sources).map(keys));
  assert.equal(srcKeys.size, 1, [...srcKeys].join(' | '));
  const mcpKeys = new Set([...r.mcp, ...g.mcp].flatMap((s) => s.sources).map(keys));
  assert.equal(mcpKeys.size, 1, [...mcpKeys].join(' | '));
});

test('zenobot context status (text and --json) on the temporary HOME', () => {
  const env = { ...process.env, HOME, CCS_HOME: path.join(tmp, 'zhome'), CCS_NO_AUTO_DAEMON: '1', CCS_NO_DISCOVERY: '1' };
  for (const k of ['HERMES_HOME', 'CLAUDE_CONFIG_DIR', 'ZENOBLUE_HOME', 'ZENOBLUE_SKILLS_DIR']) delete env[k];
  const text = spawnSync(process.execPath, [BIN, 'context', 'status', '--dir', onlyClaude], { env, encoding: 'utf8' });
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /Instructions/);
  assert.match(text.stdout, /Antigravity\s+✗/);
  assert.match(text.stdout, /AGENTS\.md/);
  const json = spawnSync(process.execPath, [BIN, 'context', 'status', '--json', '--global'], { env, encoding: 'utf8' });
  assert.equal(json.status, 0, json.stderr);
  const r = JSON.parse(json.stdout);
  assert.equal(r.scope, 'global');
  assert.equal(r.home, HOME);
  const bad = spawnSync(process.execPath, [BIN, 'context', 'nope'], { env, encoding: 'utf8' });
  assert.equal(bad.status, 1);
});
