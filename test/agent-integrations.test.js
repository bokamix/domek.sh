// The domek skill and the control MCP server for every agent (Claude Code, Hermes, Antigravity), on a
// temporary HOME with fake `claude`, `hermes` and `agy` that record their calls and behave like the real CLIs
// (Hermes: interactive prompts, always exit 0, saves only on "yes"; agy: "add or update").
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const am = await import('../src/agents/agent-mcp.js');
const BIN = fileURLToPath(new URL('../bin/domek.js', import.meta.url));
const SKILL = fs.readFileSync(fileURLToPath(new URL('../skill/SKILL.md', import.meta.url)), 'utf8');
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zb-integr-')));
const HOME = path.join(tmp, 'home');
const ZHOME = path.join(tmp, 'zhome');
const LOG = path.join(tmp, 'calls.log');
fs.mkdirSync(HOME, { recursive: true });

const fake = (name, body) => {
  const f = path.join(tmp, `fake-${name}.mjs`);
  fs.writeFileSync(f, `#!/usr/bin/env node\nimport fs from 'node:fs';\nimport path from 'node:path';\nfs.appendFileSync(${JSON.stringify(LOG)}, JSON.stringify([${JSON.stringify(name)}, ...process.argv.slice(2)]) + '\\n');\n${body}`);
  fs.chmodSync(f, 0o755);
  return f;
};
const CLAUDE = fake('claude', `process.exit(0);`);
// hermes mcp add <name> --command C --args …: "Overwrite?" for an existing name, then "Enable all tools?"; EOF = no
const HERMES = fake(
  'hermes',
  `const a = process.argv.slice(2);
if (a[0] !== 'mcp' || a[1] !== 'add') process.exit(0);
const name = a[2], command = a[a.indexOf('--command') + 1], args = a.slice(a.indexOf('--args') + 1);
const file = path.join(process.env.HERMES_HOME || path.join(process.env.HOME, '.hermes'), 'config.yaml');
let text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
let input = ''; try { input = fs.readFileSync(0, 'utf8'); } catch {}
const answers = input.split('\\n');
const exists = new RegExp('^  ' + name + ':', 'm').test(text);
if (exists && answers.shift() !== 'y') { console.log('Cancelled.'); process.exit(0); }
const tools = answers.shift();
if (tools === undefined || tools === '' && answers.length === 0 || tools === 'n') { console.log('Cancelled.'); process.exit(0); }
const lines = text.split('\\n');
const out = []; let skip = false;
for (const l of lines) {
  if (l === '  ' + name + ':') { skip = true; continue; }
  if (skip && /^ {4}/.test(l)) continue;
  skip = false; out.push(l);
}
let t = out.join('\\n');
const block = '  ' + name + ':\\n    command: ' + command + '\\n    args:\\n' + args.map((x) => "      - '" + x + "'").join('\\n') + '\\n    enabled: true';
if (/^mcp_servers:/m.test(t)) t = t.replace(/^mcp_servers:\\n/m, 'mcp_servers:\\n' + block + '\\n'); else t = (t && !t.endsWith('\\n') ? t + '\\n' : t) + 'mcp_servers:\\n' + block + '\\n';
fs.mkdirSync(path.dirname(file), { recursive: true });
fs.writeFileSync(file, t);
console.log('Saved');`,
);
// agy mcp add <name> -- cmd args…: add or update ~/.gemini/config/mcp_config.json (a broken file is replaced)
const AGY = fake(
  'agy',
  `const a = process.argv.slice(2);
if (a[0] !== 'mcp' || a[1] !== 'add') process.exit(0);
const name = a[2]; const rest = a.slice(a[3] === '--' ? 4 : 3);
const file = path.join(process.env.HOME, '.gemini', 'config', 'mcp_config.json');
let data = {}; try { data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
data.mcpServers = { ...(data.mcpServers || {}), [name]: { command: rest[0], args: rest.slice(1) } };
fs.mkdirSync(path.dirname(file), { recursive: true });
fs.writeFileSync(file, JSON.stringify(data, null, 2));`,
);

const env = { ...process.env, HOME, CCS_HOME: ZHOME, ZENOBLUE_HOME: ZHOME, CCS_CLAUDE_BIN: CLAUDE, CCS_HERMES_BIN: HERMES, CCS_AGY_BIN: AGY, CCS_NO_DISCOVERY: '1', CCS_NO_AUTO_DAEMON: '1' };
for (const k of ['CLAUDE_CONFIG_DIR', 'HERMES_HOME', 'CCS_SKILLS_DIR', 'ZENOBLUE_SKILLS_DIR', 'CCS_AGY_HOME', 'ZENOBLUE_AGY_HOME', 'ZENOBLUE_CLAUDE_BIN', 'ZENOBLUE_HERMES_BIN', 'ZENOBLUE_AGY_BIN']) delete env[k];
const zb = (args, extra = {}, cwd = tmp) => spawnSync(process.execPath, [BIN, ...args], { cwd, encoding: 'utf8', env: { ...env, ...extra } });
const calls = () => (fs.existsSync(LOG) ? fs.readFileSync(LOG, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []).filter((c) => c[1] === 'mcp');
const backups = () => (fs.existsSync(path.join(ZHOME, 'backup')) ? fs.readdirSync(path.join(ZHOME, 'backup')) : []);
const SKILLS = { claude: path.join(HOME, '.claude', 'skills', 'domek', 'SKILL.md'), hermes: path.join(HOME, '.hermes', 'skills', 'domek', 'SKILL.md'), antigravity: path.join(HOME, '.gemini', 'config', 'skills', 'domek', 'SKILL.md') };

test('skill install --agent all: each agent’s own folder, idempotent; a changed copy is backed up first', () => {
  const r = zb(['skill', 'install', '--agent', 'all']);
  assert.equal(r.status, 0, r.stderr);
  for (const f of Object.values(SKILLS)) assert.equal(fs.readFileSync(f, 'utf8'), SKILL, f);
  assert.match(SKILL, /^---\nname: domek\n/, 'name = folder name (agy drops a skill otherwise)');
  const r2 = zb(['skill', 'install', '--agent', 'all']);
  assert.equal((r2.stdout.match(/already up to date/g) || []).length, 3, r2.stdout);
  assert.deepEqual(backups(), []);
  fs.writeFileSync(SKILLS.hermes, 'my own edits');
  const r3 = zb(['skill', 'install', '--agent', 'hermes']);
  assert.equal(r3.status, 0, r3.stderr);
  assert.match(r3.stdout, /copied to/);
  const b = backups().find((d) => d.startsWith('skill-hermes-'));
  assert.ok(b, backups().join(','));
  assert.equal(fs.readFileSync(path.join(ZHOME, 'backup', b, 'SKILL.md'), 'utf8'), 'my own edits');
  assert.equal(fs.readFileSync(SKILLS.hermes, 'utf8'), SKILL);
  const st = zb(['skill', 'status']);
  assert.equal((st.stdout.match(/● /g) || []).length, 3, st.stdout);
  assert.equal(zb(['skill', 'install', '--agent', 'nope']).status, 1);
  zb(['skill', 'uninstall', '--agent', 'agy']);
  assert.ok(!fs.existsSync(SKILLS.antigravity));
  assert.ok(fs.existsSync(SKILLS.claude));
});

test('mcp install --agent hermes: answers the prompts, reads config.yaml back, idempotent, backup before a change', () => {
  const cfg = path.join(HOME, '.hermes', 'config.yaml');
  fs.writeFileSync(cfg, 'model:\n  default: x\nmcp_servers:\n  other:\n    command: npx\n    args:\n      - \'@x/y\'\n');
  fs.rmSync(LOG, { force: true });
  const r = zb(['mcp', 'install', '--agent', 'hermes']);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /added to Hermes Agent/);
  assert.deepEqual(calls(), [['hermes', 'mcp', 'add', 'domek-control', '--command', process.execPath, '--args', BIN, 'mcp']]);
  const text = fs.readFileSync(cfg, 'utf8');
  assert.match(text, /other:/);
  assert.ok(backups().some((d) => d.startsWith('hermes-config-')));
  // again: nothing is run
  fs.rmSync(LOG, { force: true });
  const r2 = zb(['mcp', 'install', '--agent', 'hermes']);
  assert.equal(r2.status, 0);
  assert.match(r2.stdout, /already in Hermes/);
  assert.deepEqual(calls(), []);
  // --all: a different entry → "Overwrite? y" → updated
  const r3 = zb(['mcp', 'install', '--agent', 'hermes', '--all']);
  assert.equal(r3.status, 0, r3.stderr);
  assert.match(r3.stdout, /updated in Hermes/);
  assert.match(fs.readFileSync(cfg, 'utf8'), /- 'mcp'\n {6}- '--all'/);
  assert.deepEqual(am.hermesMcpEntry(fs.readFileSync(cfg, 'utf8')), { command: process.execPath, args: [BIN, 'mcp', '--all'], url: null, enabled: true });
});

test('hermesMcpEntry reads what Hermes writes (block / flow lists, quotes, disabled, absent)', () => {
  const y = `mcp_servers:\n  a:\n    url: http://x\n  "domek-control":\n    command: "/p q/node"\n    args: ['/a b/domek.js', mcp]\n    enabled: false\nother:\n  k: 1\n`;
  assert.deepEqual(am.hermesMcpEntry(y), { command: '/p q/node', args: ['/a b/domek.js', 'mcp'], url: null, enabled: false });
  assert.equal(am.hermesMcpEntry('mcp_servers: {}\n'), null);
  assert.equal(am.hermesMcpEntry('model: x\ndomek-control:\n  command: y\n'), null);
  assert.deepEqual(am.hermesMcpEntry('mcp_servers:\n  domek-control:\n    command: n\n    args:\n    - \'it\'\'s\'\n    - mcp\n').args, ["it's", 'mcp']);
});

test('mcp install --agent antigravity: agy mcp add with "--", a broken mcp_config.json is backed up; idempotent', () => {
  const file = path.join(HOME, '.gemini', 'config', 'mcp_config.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, ''); // the user's real file is empty / not JSON
  fs.rmSync(LOG, { force: true });
  const r = zb(['mcp', 'install', '--agent', 'agy', '--all']);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.deepEqual(calls(), [['agy', 'mcp', 'add', 'domek-control', '--', process.execPath, BIN, 'mcp', '--all']]);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).mcpServers['domek-control'], { command: process.execPath, args: [BIN, 'mcp', '--all'] });
  assert.ok(backups().some((d) => d.startsWith('agy-mcp_config-')));
  fs.rmSync(LOG, { force: true });
  assert.match(zb(['mcp', 'install', '--agent', 'antigravity', '--all']).stdout, /already in Google Antigravity/);
  assert.deepEqual(calls(), []);
});

test('mcp install --agent all: Claude project .mcp.json + Hermes + agy; a missing agent is skipped; status; errors', () => {
  const proj = path.join(tmp, 'proj');
  fs.mkdirSync(proj, { recursive: true });
  const r = zb(['mcp', 'install', '--agent', 'all'], {}, proj);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(proj, '.mcp.json'), 'utf8')).mcpServers['domek-control'], { type: 'stdio', command: 'domek', args: ['mcp'] });
  const st = zb(['mcp', 'status'], {}, proj);
  assert.match(st.stdout, /Hermes Agent\s+● installed/);
  assert.match(st.stdout, /this project: yes/);
  const skip = zb(['mcp', 'install', '--agent', 'all'], { CCS_HERMES_BIN: path.join(tmp, 'no-such-hermes') }, proj);
  assert.equal(skip.status, 0, skip.stderr);
  assert.match(skip.stdout, /Hermes Agent: not installed – skipped/);
  const miss = zb(['mcp', 'install', '--agent', 'hermes'], { CCS_HERMES_BIN: path.join(tmp, 'no-such-hermes') }, proj);
  assert.equal(miss.status, 1);
  assert.match(miss.stderr, /not found/);
  assert.equal(zb(['mcp', 'install', '--agent', 'x'], {}, proj).status, 1);
  // Hermes answered "no" (e.g. EOF): nothing saved → reported as a failure, not success
  fs.writeFileSync(path.join(HOME, '.hermes', 'config.yaml'), 'model: x\n');
  const no = zb(['mcp', 'install', '--agent', 'hermes'], { CCS_HERMES_BIN: fake('hermes-no', 'process.exit(0);') }, proj);
  assert.equal(no.status, 1);
  assert.match(no.stderr, /could not add/);
});

test('agentsStatus: skill and MCP state per agent (file reads only)', async () => {
  const code = `const { agentsStatus } = await import(${JSON.stringify(new URL('../src/agents/agents.js', import.meta.url).href)});
const list = await agentsStatus();
console.log(JSON.stringify(list.map((a) => [a.id, a.zeno])));`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8', env, cwd: tmp });
  assert.equal(r.status, 0, r.stderr);
  const m = Object.fromEntries(JSON.parse(r.stdout.trim().split('\n').pop()));
  assert.equal(m.claude.skill, 'current');
  assert.equal(m.antigravity.skill, 'missing');
  assert.equal(m.antigravity.mcp, 'current'); // with or without --all
  assert.equal(m.claude.mcp, 'missing'); // user scope (~/.claude.json) – only the project file was written
  assert.ok(m.hermes.command.includes('--agent hermes'));
});
