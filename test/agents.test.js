// agents – installed / signed in (fake binaries, fake config files in a temporary HOME), the official install and
// sign-in commands handed to a fake PTY (never run), readable "not installed" errors, missing agents in the pickers,
// `domek agents`. Never starts a real installer, claude or hermes.
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readRendererApp } from './_renderer-src.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zb-agents-')));
const home = path.join(tmp, 'home');
const bin = path.join(tmp, 'bin');
fs.mkdirSync(home, { recursive: true });
fs.mkdirSync(bin);
const realHome = os.homedir();
process.env.HOME = home;
process.env.CCS_HOME = path.join(tmp, 'zb');
process.env.CCS_NO_DISCOVERY = '1';
process.env.CCS_NO_AUTO_DAEMON = '1';
process.env.ZENOBLUE_NO_KEYCHAIN = '1';
process.env.PATH = bin;
for (const k of ['CCS_CLAUDE_BIN', 'ZENOBLUE_CLAUDE_BIN', 'CCS_HERMES_BIN', 'ZENOBLUE_HERMES_BIN', 'CLAUDE_CONFIG_DIR', 'HERMES_HOME']) delete process.env[k];
after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

const ag = await import('../src/agents/agents.js');
const env = {}; // no API keys in the environment of these checks

const fake = (file, version) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "${version}"; exit 0; fi\necho "fake agent must not run: $*" >&2\nexit 3\n`);
  fs.chmodSync(file, 0o755);
};

test('nothing installed: both missing, with the official install commands', () => {
  assert.ok(os.homedir() === home && os.homedir() !== realHome);
  for (const id of ['claude', 'hermes']) {
    const s = ag.agentState(id, { env });
    assert.equal(s.state, 'missing', id);
    assert.equal(s.installed, false);
  }
  assert.equal(ag.agentState('claude', { env }).install.command, 'curl -fsSL https://claude.ai/install.sh | bash');
  assert.equal(ag.agentState('hermes', { env }).install.command, 'curl -fsSL https://hermes-agent.nousresearch.com/install.sh | bash');
  assert.equal(ag.agentState('hermes', { env }).signIn.command, 'hermes setup');
  assert.equal(ag.agentState('nope'), null);
  const msg = ag.missingAgentMessage('hermes', 'hermes');
  assert.match(msg, /^Hermes Agent \("hermes"\) was not found in PATH/); // the old phrase stays (callers match it)
  assert.match(msg, /domek agents install hermes/);
  assert.match(msg, /hermes-agent\.nousresearch\.com\/install\.sh/);
});

test('Claude Code: on PATH, signed out → signed in by ~/.claude.json, credentials file, env', async () => {
  fake(path.join(bin, 'claude'), '2.1.300 (Claude Code)');
  let s = ag.agentState('claude', { env });
  assert.equal(s.state, 'signed-out');
  assert.equal(s.path, path.join(bin, 'claude'));
  assert.equal(s.signIn.command, 'claude auth login');
  // 181: the app's dialog gets its own words (no "press c" of the terminal); the terminal keeps the CLI's keys
  assert.match(s.signIn.appHint, /^Opens Claude Code’s sign-in in your browser/);
  assert.doesNotMatch(s.signIn.appHint, /press c/);
  assert.match(s.signIn.hint, /press c to copy the link/);
  assert.doesNotMatch(s.signIn.hint, /signs in in/i); // the old typo
  for (const id of ag.AGENT_IDS()) assert.ok(ag.agentState(id, { env }).signIn.appHint, id);
  fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'a@b.c' } }));
  s = ag.agentState('claude', { env });
  assert.equal(s.state, 'ready');
  assert.match(s.signInHow, /a@b\.c/);
  fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ numStartups: 3 }));
  assert.equal(ag.agentState('claude', { env }).state, 'signed-out');
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', '.credentials.json'), '{}');
  assert.equal(ag.agentState('claude', { env }).state, 'ready');
  fs.rmSync(path.join(home, '.claude', '.credentials.json'));
  assert.equal(ag.agentState('claude', { env: { ANTHROPIC_API_KEY: 'x' } }).state, 'ready');
  // the env block of ~/.claude/settings.json counts like the environment
  fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({ env: { CLAUDE_CODE_USE_BEDROCK: '1' } }));
  assert.match(ag.agentState('claude', { env }).signInHow, /CLAUDE_CODE_USE_BEDROCK in/);
  fs.rmSync(path.join(home, '.claude', 'settings.json'));
  // CLAUDE_CONFIG_DIR moves .claude.json
  const cfg = path.join(tmp, 'cc');
  fs.mkdirSync(cfg);
  fs.writeFileSync(path.join(cfg, '.claude.json'), JSON.stringify({ oauthAccount: {} }));
  assert.equal(ag.claudeSignIn({ CLAUDE_CONFIG_DIR: cfg }).signedIn, true);
  // the version (only for the Agents screen): `claude --version`
  const all = await ag.agentsStatus({ env });
  const c = all.find((a) => a.id === 'claude');
  assert.equal(c.version, '2.1.300 (Claude Code)');
  assert.equal(c.state, 'signed-out');
});

test('Hermes Agent: found only in ~/.local/bin → joins PATH; configured by .env / auth.json / config.yaml', () => {
  const local = path.join(home, '.local', 'bin', 'hermes');
  fake(local, 'Hermes Agent v1.2.3');
  const s = ag.agentState('hermes', { env });
  assert.equal(s.installed, true);
  assert.equal(s.pathAdded, true);
  assert.equal(s.path, local);
  assert.ok(process.env.PATH.split(path.delimiter).includes(path.dirname(local)), 'its folder joined PATH');
  assert.equal(s.state, 'signed-out');
  const hh = path.join(home, '.hermes');
  fs.mkdirSync(hh, { recursive: true });
  fs.writeFileSync(path.join(hh, '.env'), '# keys\nOPENAI_API_KEY=\nTERMINAL_TIMEOUT=60\n');
  assert.equal(ag.hermesSignIn(env).signedIn, false, 'an empty key does not count');
  fs.writeFileSync(path.join(hh, '.env'), 'export OPENROUTER_API_KEY="sk-1"\n');
  assert.equal(ag.hermesSignIn(env).signedIn, true);
  fs.rmSync(path.join(hh, '.env'));
  fs.writeFileSync(path.join(hh, 'auth.json'), JSON.stringify({ version: 1, providers: { nous: { token: 'x' } } }));
  assert.match(ag.hermesSignIn(env).how, /nous/);
  fs.writeFileSync(path.join(hh, 'auth.json'), JSON.stringify({ version: 1, providers: {} }));
  assert.equal(ag.hermesSignIn(env).signedIn, false);
  fs.writeFileSync(path.join(hh, 'config.yaml'), 'model:\n  # comment\n  default: "x"\n  provider: "auto"\nother: 1\n');
  assert.equal(ag.hermesSignIn(env).signedIn, false, 'provider auto alone is not set up');
  fs.writeFileSync(path.join(hh, 'config.yaml'), 'model:\n  default: "x"\n  provider: "custom"\n  base_url: "https://e.example/v1"\n');
  assert.equal(ag.agentState('hermes', { env }).state, 'ready');
  // HERMES_HOME moves it
  assert.equal(ag.hermesSignIn({ HERMES_HOME: path.join(tmp, 'nowhere') }).signedIn, false);
  assert.equal(ag.hermesSignIn({ NOUS_API_KEY: 'k' }).signedIn, true);
});

test('setupPlan: the official command in bash -lc, the sign-in of the binary found; unknown agent / action refused', () => {
  const p = ag.setupPlan('install', 'claude');
  assert.equal(p.kind, 'agent-install');
  assert.equal(p.agent, 'shell');
  assert.equal(p.cwd, home);
  assert.equal(p.exec.args[0], '-lc');
  assert.ok(p.exec.args[1].split('\n').includes('curl -fsSL https://claude.ai/install.sh | bash'), p.exec.args[1]);
  const h = ag.setupPlan('install', 'hermes');
  assert.ok(h.exec.args[1].split('\n').includes('curl -fsSL https://hermes-agent.nousresearch.com/install.sh | bash'));
  const l = ag.setupPlan('login', 'hermes');
  assert.equal(l.kind, 'agent-login');
  assert.match(l.exec.args[1], new RegExp(`exec ${path.join(home, '.local', 'bin', 'hermes').replace(/[.]/g, '\\.')} setup$`));
  // 181: Connect domek.sh tools – this domek.sh's own bin/domek.js (the command may not be on PATH), shown as `domek …`
  const c = ag.setupPlan('connect', 'claude');
  assert.equal(c.kind, 'agent-connect');
  assert.equal(c.command, 'domek skill install --agent claude && domek mcp install --agent claude --global');
  assert.match(c.exec.args[1], /ELECTRON_RUN_AS_NODE=1 .*bin\/domek\.js'? skill install --agent claude && .*mcp install --agent claude --global/);
  assert.deepEqual(ag.SETUP_KINDS, { 'agent-install': 'install', 'agent-login': 'login', 'agent-connect': 'connect' });
  assert.throws(() => ag.setupPlan('install', 'rm -rf'), /unknown agent/);
  assert.throws(() => ag.setupPlan('uninstall', 'claude'), /unknown action/);
});

test('terminal host: Install opens the installer in a PTY without a project; nothing else is accepted from the page', async () => {
  const { createTermHost } = await import('../src/sessions/terminal.js');
  const spawned = [];
  const pty = {
    spawn(file, args, opts) {
      spawned.push({ file, args, opts });
      return { pid: 1, onData() {}, onExit() {}, write() {}, resize() {}, kill() {} };
    },
  };
  const hub = { dirs: () => [], engines: new Map(), onChange() {} };
  const host = createTermHost(pty, hub);
  const sent = [];
  const r = host.open('v1', (...a) => sent.push(a), '', 'agent-install', 'claude', { cols: 80, rows: 24 });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.setup.agent, 'claude');
  assert.equal(spawned.length, 1);
  assert.match(spawned[0].file, /bash$/);
  assert.equal(spawned[0].args[0], '-lc');
  assert.ok(spawned[0].args[1].includes('curl -fsSL https://claude.ai/install.sh | bash'));
  assert.equal(spawned[0].opts.cwd, home);
  // a page reconnects to it (no project behind it), it is not listed among the sessions
  assert.equal(host.attach('v2', () => {}, r.id, null).ok, true);
  assert.equal(host.list().length, 0);
  const bad = host.open('v1', () => {}, '', 'agent-install', '$(touch /tmp/x)', null);
  assert.equal(bad.ok, false);
  assert.match(bad.error, /unknown agent/);
  // a normal session kind still needs a known project
  assert.equal(host.open('v1', () => {}, '', 'session', 'claude', null).ok, false);
  host.killAll();
});

test('a missing agent: session start error with instructions + missingAgent; pickers get its state; a run hint', async () => {
  const { sessionPlan } = await import('../src/sessions/session.js');
  const proj = path.join(tmp, 'proj');
  fs.mkdirSync(proj);
  // installed in ~/.local/bin but not on PATH (a fresh daemon / app): the session still starts
  process.env.PATH = bin;
  assert.equal(sessionPlan(proj, 'hermes').agent, 'hermes');
  assert.ok(process.env.PATH.split(path.delimiter).includes(path.join(home, '.local', 'bin')));
  fs.rmSync(path.join(home, '.local', 'bin', 'hermes'));
  assert.throws(
    () => sessionPlan(proj, 'hermes'),
    (e) => e.missingAgent === 'hermes' && /was not found in PATH – it is not installed here/.test(e.message) && /domek agents install hermes/.test(e.message),
  );
  const data = await import('../src/appdata.js');
  const hub = { dirs: () => [], engines: new Map() };
  const info = data.sessionAgentInfo(hub, proj);
  assert.deepEqual(
    info.agents.map((a) => [a.id, a.found, a.state]),
    [
      ['claude', true, 'signed-out'],
      ['hermes', false, 'missing'],
      ['antigravity', false, 'missing'],
    ],
  );
  const h = data.missingRunHint({ agent: 'hermes', error: 'failed to start "hermes": spawn hermes ENOENT' });
  assert.equal(h.agent, 'hermes');
  assert.match(h.text, /domek agents install hermes/);
  assert.equal(data.missingRunHint({ error: 'timed out after 60 min – stopped' }), null);
});

test('the pickers grey a missing agent and lead to Agents (app.js)', () => {
  const app = readRendererApp(root);
  assert.match(app, /choice-\$\{it\.a\.id\}\$\{it\.a\.found \? '' : ' missing'\}/);
  assert.match(app, /it\.a\.found \? it\.go\(\) : (?:ctx\.)?agentsDlg\(\)/);
  assert.match(app, /o\.disabled = miss && o\.value !== agent\.value/); // the automation form keeps a task's own agent
  assert.match(app, /agentMissing\(id\) && !\(m\.own && m\.agent === id\)/); // "⋯" → Main agent
  assert.match(app, /(?:ctx\.)?openTerm\(install \? 'agent-install' : 'agent-login', a\.id\)/);
});

test('zenobot agents: the state; install shows the official command and does not run it without a yes', () => {
  const cli = path.join(root, 'bin', 'domek.js');
  const e = { ...process.env, PATH: path.join(tmp, 'empty'), HOME: path.join(tmp, 'home2') };
  fs.mkdirSync(e.HOME, { recursive: true });
  const st = spawnSync(process.execPath, [cli, 'agents'], { env: e, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  assert.equal(st.status, 0, st.stderr);
  assert.match(st.stdout, /○ Claude Code \(claude\) – not installed/);
  assert.match(st.stdout, /domek agents install hermes/);
  assert.match(st.stdout, /No agent is ready/);
  const inst = spawnSync(process.execPath, [cli, 'agents', 'install', 'claude'], { env: e, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  assert.equal(inst.status, 1);
  assert.match(inst.stdout, /curl -fsSL https:\/\/claude\.ai\/install\.sh \| bash/);
  assert.match(inst.stderr, /not run/);
  const bad = spawnSync(process.execPath, [cli, 'agents', 'install', 'nope'], { env: e, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /unknown agent "nope"/);
});

test('a scheduled run whose agent is missing: the real spawn error gets the install hint', async () => {
  const { saveConfig, loadConfig } = await import('../src/core/config.js');
  const { startRun } = await import('../src/sessions/runner.js');
  const data = await import('../src/appdata.js');
  const proj = path.join(tmp, 'proj-run');
  fs.mkdirSync(proj);
  saveConfig(proj, { version: 1, command: 'zb-no-such-agent-x', schedules: [{ id: 'r', name: 'R', schedule: 'daily 9:00', prompt: 'p', verify: false, command: 'zb-no-such-agent-x' }] });
  const s = loadConfig(proj).config.schedules.find((x) => x.id === 'r');
  const keep = setInterval(() => {}, 50);
  try {
    const { run, done } = startRun(proj, s, { trigger: 'manual' });
    const fin = await done;
    assert.equal(fin.status, 'error');
    assert.match(fin.error, /^failed to start "zb-no-such-agent-x": .*ENOENT/);
    const v = data.runView(proj, run.id);
    assert.equal(v.missingAgent, 'claude');
    assert.match(v.hint, /Claude Code \("zb-no-such-agent-x"\) was not found in PATH – it is not installed here/);
  } finally {
    clearInterval(keep);
  }
});
