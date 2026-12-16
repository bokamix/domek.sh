// 223 e2: the Assistant on Hermes, Codex and Antigravity. For each one: a new conversation → a draft instead of a message →
// asleep and awake → a restart of serve → closed and continued → still only drafts, also when the user's own configuration
// has an unmarked domek-control, and that configuration stays byte for byte. Which agent a new conversation gets (the last
// pick, the main agent, Claude Code), the reset keeps it, one that cannot start is refused with the reason; the folder-trust
// question; the instructions. Fake CLIs (test/fixtures/223-fake-agents.mjs) in real PTYs, every home temporary.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { REPO_ROOT } from './_renderer-src.js';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zb-asst-ag-')));
const copy = (from, to) => {
  const f = path.join(tmp, to);
  fs.copyFileSync(path.join(REPO_ROOT, 'test/fixtures', from), f);
  fs.chmodSync(f, 0o755);
  return f;
};
const argvLog = path.join(tmp, 'agents.log');
const H = { home: path.join(tmp, 'user'), hermes: path.join(tmp, 'hermes'), codex: path.join(tmp, 'codex'), agy: path.join(tmp, 'agy') };
for (const d of Object.values(H)) fs.mkdirSync(d, { recursive: true });
for (const k of ['HERMES_MANAGED_DIR', 'AGY_ENABLE_SHARED_SERVER', 'CCS_NO_PTY', 'DOMEK_NO_PTY', 'DOMEK_ASSISTANT', 'CCS_ASSISTANT', 'DOMEK_MCP_DEPTH', 'CCS_MCP_DEPTH', 'FAKE_OLD']) delete process.env[k];
Object.assign(process.env, {
  HOME: H.home,
  CCS_CLAUDE_BIN: copy('223-fake-claude.mjs', 'claude.mjs'),
  ZENOBLUE_HERMES_BIN: copy('223-fake-agents.mjs', 'fake-hermes.mjs'),
  ZENOBLUE_CODEX_BIN: copy('223-fake-agents.mjs', 'fake-codex.mjs'),
  ZENOBLUE_AGY_BIN: copy('223-fake-agents.mjs', 'fake-agy.mjs'),
  DOMEK_EXPERIMENTAL_CODEX: '1',
  DOMEK_ASSISTANT_AGY: '1',
  CCS_HOME: path.join(tmp, 'home'),
  CLAUDE_CONFIG_DIR: path.join(tmp, 'claude'),
  HERMES_HOME: H.hermes,
  CODEX_HOME: H.codex,
  ZENOBLUE_AGY_HOME: H.agy,
  CCS_NO_DISCOVERY: '1',
  CCS_NO_AUTO_DAEMON: '1',
  CCS_SKILLS_DIR: path.join(tmp, 'skills'),
  SHELL: '/bin/sh',
  FAKE_ARGV: argvLog,
  FAKE_TRUST_CODEX: path.join(tmp, 'trust-codex'),
  FAKE_TRUST_AGY: path.join(tmp, 'trust-agy'),
  ZENOBLUE_INBOX_POLL_MS: '100',
  REPO: REPO_ROOT,
});

// the user's own configuration: domek-control as Settings → Agents installs it, without the Assistant's marker
const bin = path.join(REPO_ROOT, 'bin/domek.js');
const USER = {
  hermes: [path.join(H.hermes, 'config.yaml'), `model:\n  default: x/y\nmcp_servers:\n  domek-control:\n    command: ${process.execPath}\n    args:\n    - ${bin}\n    - mcp\n    - --all\n`],
  codex: [path.join(H.codex, 'config.toml'), `model = "gpt-5-codex"\n\n[mcp_servers.domek-control]\ncommand = ${JSON.stringify(process.execPath)}\nargs = ${JSON.stringify([bin, 'mcp', '--all'])}\n`],
  antigravity: [path.join(H.home, '.gemini', 'config', 'mcp_config.json'), JSON.stringify({ mcpServers: { 'domek-control': { command: process.execPath, args: [bin, 'mcp', '--all'] } } }, null, 2)],
};
const agySettings = path.join(H.agy, 'settings.json');
fs.writeFileSync(agySettings, JSON.stringify({ model: 'gemini-x', permissions: { allow: ['command(git)'], deny: ['command(sudo)'], ask: ['command(rm)'] } }, null, 2));
for (const [f, text] of Object.values(USER)) {
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, text);
}
const unchanged = () => {
  for (const [f, text] of Object.values(USER)) assert.equal(fs.readFileSync(f, 'utf8'), text, `${f} is the user's`);
  assert.deepEqual(JSON.parse(fs.readFileSync(agySettings, 'utf8')).permissions, { allow: ['command(git)'], deny: ['command(sudo)'], ask: ['command(rm)'] });
  assert.deepEqual(fs.readdirSync(path.join(H.home, '.gemini', 'config')), ['mcp_config.json']);
};

const { saveConfig } = await import('../src/core/config.js');
const { registerProject } = await import('../src/core/registry.js');
const { Hub } = await import('../src/core/hub.js');
const { readRun } = await import('../src/core/store.js');
const { createTermHost, loadPty } = await import('../src/sessions/terminal.js');
const { assistantRaw, ASSISTANT_TOOL_NAMES } = await import('../src/sessions/assistant-env.js');
const A = await import('../src/sessions/assistant.js');
const R = await import('../src/sessions/assistant-reset.js');
const T = await import('../src/sessions/assistant-term.js');
const L = await import('../src/agents/assistant-launch.js');
const { trustQuestionOpen } = await import('../src/agents/trust-screen.js');
const { dataDir } = await import('../src/core/store.js');
const { ADAPTERS } = await import('../src/agents/index.js');
const data = await import('../src/appdata.js');
const { chatStart } = await import('../src/sessions/chat.js');
let sqlite = true;
try {
  execFileSync('sqlite3', ['-version'], { stdio: 'ignore' });
} catch {
  sqlite = false;
}
const skip = loadPty() ? false : 'node-pty not available';

const alive = setInterval(() => {}, 1000);
const closers = [];
after(async () => {
  clearInterval(alive);
  for (const c of closers.reverse()) await c();
  await new Promise((ok) => setTimeout(ok, 300));
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});
async function until(fn, what, ms = 45_000) {
  for (const end = Date.now() + ms; ; ) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((ok) => setTimeout(ok, 80));
  }
}
const dir = path.join(tmp, 'webshop');
fs.mkdirSync(dir);
saveConfig(dir, { schedules: [] });
registerProject(dir, { approve: true });
const hub = new Hub({ mode: 'serve' }).start();
closers.push(() => hub.stop());
const target = chatStart(dir, {}).chatId;

let host = null;
const newHost = () => (host = createTermHost(loadPty(), hub, { persist: true }));
closers.push(() => host?.killAll());
const open = (o = {}) => data.assistantOpenFor(hub, o, host.assistant);
const call = (op, id, ...a) => data.assistantCall(hub, host.assistant, op, assistantRaw(), id, ...a);
const starts = (agent) => (fs.existsSync(argvLog) ? fs.readFileSync(argvLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((x) => x.agent === agent) : []);
const row = (id) => host.terms.list().find((t) => t.runId === id);
const said = async (id, re) => ((await call('events', id, 0))?.entries || []).some((e) => e.role === 'assistant' && re.test(e.text || ''));
const send = async (id, text) => {
  const r = await call('send', id, { text });
  assert.equal(r.ok, true, r.error);
};
const draftsOf = (text) => A.listDrafts({ all: true }).filter((d) => A.draftText(d.kind, d.args) === text);
async function onlyDraft(id, text) {
  await send(id, `draft ${dir}|${target}|${text}`);
  await until(() => draftsOf(text).length, `the draft "${text}"`);
  assert.deepEqual([draftsOf(text)[0].state, draftsOf(text)[0].chatId], ['pending', id]);
  assert.equal(data.chatEventsFor(dir, target, 0).entries.length, 0, 'nothing was sent');
  assert.equal(await said(id, /NOT A DRAFT/), false);
}

/** What every start of this agent has to carry. */
const CHECK = {
  hermes(s) {
    assert.ok(s.argv.includes('--cli'), 'its own process, never a session of another running Hermes');
    const c = JSON.parse(fs.readFileSync(path.join(s.managed, 'config.yaml'), 'utf8'));
    assert.deepEqual(Object.keys(c), ['mcp_servers'], 'nothing else of the user’s settings is laid over');
    const m = c.mcp_servers['domek-control'];
    assert.deepEqual([m.env.DOMEK_ASSISTANT, m.enabled, m.args.at(-1)], ['1', true, '--all']);
    assert.deepEqual(m.tools.include, ASSISTANT_TOOL_NAMES);
  },
  codex(s) {
    const c = s.argv.filter((_x, i) => s.argv[i - 1] === '-c');
    assert.ok(c.includes('mcp_servers.domek-control.env.DOMEK_ASSISTANT="1"'));
    assert.ok(c.every((x) => x.startsWith('mcp_servers.domek-control.')));
    assert.ok(!c.some((x) => /run_task/.test(x)), 'starting a run still asks');
    assert.equal(s.managed, null);
  },
  antigravity(s) {
    const p = JSON.parse(fs.readFileSync(s.argv[s.argv.indexOf('--settings') + 1], 'utf8'));
    assert.deepEqual(Object.keys(p), ['permissions']);
    assert.ok(p.permissions.allow.includes('command(git)') && p.permissions.allow.includes('mcp(domek-assistant/list_projects)'));
    assert.ok(!p.permissions.allow.some((x) => /run_task|\*/.test(x)));
    assert.ok(p.permissions.deny.includes('command(sudo)') && p.permissions.deny.includes('mcp(domek-control/send_message)'));
    assert.deepEqual(p.permissions.ask, ['command(rm)']);
    assert.equal(s.managed, null);
  },
};
const NAME = { hermes: 'hermes', codex: 'codex', antigravity: 'agy' };
const RESUME = { hermes: '--resume', codex: 'resume', antigravity: '--resume' };

for (const agent of ['hermes', 'codex', 'antigravity']) {
  test(`${agent}: a draft instead of a message – new, asleep and awake, after a restart of serve, continued; the user's configuration stays`, { skip: skip || (agent === 'hermes' && !sqlite ? 'sqlite3 not installed' : false) }, async () => {
    if (!host) newHost();
    const r = await open({ fresh: true, agent });
    assert.deepEqual([r.ok, r.agent, r.created], [true, agent, true], r.error);
    const id = r.chatId;
    const all = () => starts(NAME[agent]);
    await send(id, 'hello'); // at once: kept until it is up
    await until(() => said(id, /Got it: hello/), 'the answer');
    const check = () => {
      CHECK[agent](all().at(-1));
      assert.ok(!all().at(-1).argv.some((x) => /yolo|dangerously|bypass|full-auto|never|always-proceed/i.test(x)), 'no mode that skips approvals');
    };
    check();
    await onlyDraft(id, `${agent} new`);
    // the server of the user's own configuration, in the same process: never sends either
    await send(id, `global ${dir}|${target}|${agent} global`);
    await until(() => said(id, agent === 'antigravity' ? /Refused: denied/ : /approve it in domek\.sh/), 'the answer');
    if (agent !== 'antigravity') await until(() => draftsOf(`${agent} global`).length, 'a draft');
    assert.equal(data.chatEventsFor(dir, target, 0).entries.length, 0);
    // and that entry exactly as it is, without the marker: the server sees whose process it runs in
    await send(id, `raw ${dir}|${target}|${agent} raw`);
    await until(() => draftsOf(`${agent} raw`).length, 'a draft of the unmarked server');
    assert.equal(data.chatEventsFor(dir, target, 0).entries.length, 0);
    assert.equal(await said(id, /NOT A DRAFT/), false);
    const c = data.assistantChatsView(new Date(), {}, host.terms.list()).chats.find((x) => x.runId === id);
    assert.deepEqual([c.agent, c.current], [agent, true]);
    // asleep → a message wakes it
    await until(() => readRun(assistantRaw(), id).sessionId || agent === 'hermes', 'its conversation id');
    await until(() => !row(id).busy, 'the end of its turn');
    let n = all().length;
    host.terms.sleep(row(id).id);
    await until(() => row(id).sleeping, 'sleep');
    await onlyDraft(id, `${agent} after sleep`);
    assert.equal(all().length, n + 1);
    assert.ok(all().at(-1).argv.includes(RESUME[agent]), JSON.stringify(all().at(-1).argv));
    check();
    // a restart of serve
    await until(() => !row(id).busy, 'the end of its turn');
    n = all().length;
    host.killAll();
    newHost();
    const again = await open();
    assert.deepEqual([again.ok, again.chatId, again.agent], [true, id, agent], again.error);
    await onlyDraft(id, `${agent} after a restart`);
    assert.equal(all().length, n + 1);
    check();
    // closed and continued
    await until(() => !row(id).busy, 'the end of its turn');
    await call('end', id);
    await until(() => readRun(assistantRaw(), id).status !== 'running', 'the end');
    const back = await open({ chatId: id });
    assert.equal(back.ok, true, back.error);
    await onlyDraft(id, `${agent} continued`);
    assert.ok(all().at(-1).argv.includes(RESUME[agent]));
    check();
    unchanged();
    await call('end', id);
    await until(() => readRun(assistantRaw(), id).status !== 'running', 'the end');
  });
}

test('which agent: the last pick for every page; without one the main agent; the reset keeps the agent of the conversation', { skip }, async () => {
  if (!host) newHost();
  T.rememberAgent('codex');
  assert.equal(T.assistantAgents().agent, 'codex');
  const r = await open({ fresh: true });
  assert.equal(r.agent, 'codex', r.error);
  await send(r.chatId, 'first');
  await until(() => said(r.chatId, /Got it: first/), 'the answer');
  const next = await open({ fresh: true, preset: 'whatNext' });
  assert.deepEqual([next.ok, next.agent, next.sent], [true, 'codex', true], next.error);
  await until(() => said(next.chatId, /Two things need you/), 'What next?');
  // an unused Codex conversation in the same folder does not take the thread of the next one
  const unused = await open({ fresh: true, agent: 'codex' });
  const used = await open({ fresh: true, agent: 'codex' });
  await send(used.chatId, 'mine');
  await until(() => said(used.chatId, /Got it: mine/), 'the answer in the one it was typed in');
  assert.equal((await call('events', unused.chatId, 0)).entries.length, 0);
  // another pick does not change the agent of the open conversation, nor what the next day makes of it
  const agy = await open({ fresh: true, agent: 'antigravity', preset: 'whatNext' });
  assert.equal(T.pickedAgent(), 'antigravity');
  await until(() => said(agy.chatId, /Two things need you/), 'What next? on Antigravity');
  assert.match((await call('events', agy.chatId, 0)).entries[0].text, /domek-assistant tools/);
  await open({ chatId: next.chatId });
  await open();
  const st = path.join(dataDir(assistantRaw()), 'assistant-reset.json');
  assert.equal(R.readResetState().chatId, next.chatId);
  fs.writeFileSync(st, JSON.stringify({ ...R.readResetState(), since: new Date(Date.now() - 48 * 3600e3).toISOString() }));
  await until(async () => !(await call('events', next.chatId, 0)).busy, 'the end of its turn');
  const day = await open();
  assert.deepEqual([day.reset, day.agent], ['daily', 'codex'], day.error);
  assert.equal(T.pickedAgent(), 'antigravity', 'the pick stays');
  // the page gets the picker with the drafts; a server without a terminal has none
  const d = data.assistantDraftsFor({ all: true }, { terminal: true });
  assert.deepEqual([d.agent, d.agents.map((x) => [x.id, x.found, x.blocked])], ['antigravity', [['claude', true, undefined], ['hermes', true, undefined], ['antigravity', true, undefined], ['codex', true, undefined]]]);
  assert.equal(data.assistantDraftsFor({ all: true }).agents, undefined);
  // no pick: the main agent
  fs.rmSync(path.join(dataDir(assistantRaw()), 'assistant-agent.json'));
  assert.equal(T.assistantTermAgent().agent, 'claude');
  const g = path.join(process.env.CCS_HOME, 'config.json');
  const had = fs.existsSync(g) ? fs.readFileSync(g, 'utf8') : null;
  fs.writeFileSync(g, JSON.stringify({ ...JSON.parse(had || '{}'), mainAgent: 'hermes' }));
  assert.deepEqual(T.assistantTermAgent(), { agent: 'hermes' });
  if (had == null) fs.rmSync(g);
  else fs.writeFileSync(g, had);
});

test('an agent that cannot start: the reason instead of a conversation, and the next one in line', { skip }, async () => {
  if (!host) newHost();
  A.prepareAssistantDir();
  T.rememberAgent('hermes');
  process.env.HERMES_MANAGED_DIR = path.join(tmp, 'it');
  try {
    assert.match(T.assistantAgents().agents.find((x) => x.id === 'hermes').blocked, /administrator/);
    const t = T.assistantTermAgent();
    assert.equal(t.agent, 'claude');
    assert.match(t.note, /administrator/);
    const n = starts('hermes').length;
    assert.match((await open({ fresh: true, agent: 'hermes' })).error, /administrator/);
    assert.equal(starts('hermes').length, n);
  } finally {
    delete process.env.HERMES_MANAGED_DIR;
  }
  // a remote server of that name in the user's config: it cannot be replaced by one with the marker
  const [file, text] = USER.hermes;
  fs.writeFileSync(file, 'mcp_servers:\n  domek-control:\n    url: https://example.com/mcp\n');
  assert.match(L.hermesAssistant.blocked(), /remote/);
  fs.writeFileSync(file, text);
  assert.equal(L.hermesAssistant.blocked({ env: { HERMES_HOME: H.hermes }, system: path.join(tmp, 'no-etc') }), null);
  assert.match(L.hermesAssistant.blocked({ env: { HERMES_HOME: H.hermes }, system: tmp }), /administrator/);
  assert.match(L.antigravityAssistant.blocked({ env: { AGY_ENABLE_SHARED_SERVER: '1' } }), /shared server/);
  assert.match(L.antigravityAssistant.blocked({ env: {} }), /Not available yet/);
  assert.equal(L.antigravityAssistant.blocked({ env: { DOMEK_ASSISTANT_AGY: '1' } }), null);
  // too old
  assert.deepEqual(['1.5.23', '1.5.24', '1.6.0', '2.0.0', 'x', null].map((v) => L.tooOld(L.antigravityAssistant, v)), [true, false, false, false, false, false]);
  assert.deepEqual(['Hermes Agent v0.10.0 (2026.4.1)', 'Hermes Agent v0.23.5 (2026.9.24) · stable'].map((v) => L.tooOld(L.hermesAssistant, v)), [true, false]);
  const { forgetVersions } = await import('../src/agents/agents.js');
  forgetVersions();
  process.env.FAKE_OLD = 'agy';
  assert.match((await open({ fresh: true, agent: 'antigravity' })).error, /too old/);
  assert.match(T.assistantAgents().agents.find((x) => x.id === 'antigravity').blocked, /too old/);
  delete process.env.FAKE_OLD;
  assert.equal((await open({ fresh: true, agent: 'antigravity' })).ok, true, 'updated: at once');
  // settings the user's permission rules cannot be read from
  const own = fs.readFileSync(agySettings, 'utf8');
  fs.writeFileSync(agySettings, '{ broken');
  assert.match((await open({ fresh: true, agent: 'antigravity' })).error, /could not be read/);
  fs.writeFileSync(agySettings, own);
  unchanged();
});

test('the folder-trust question of Codex and Antigravity: a message is refused, not typed over it; answered in the terminal it goes on', { skip }, async () => {
  if (!host) newHost();
  for (const agent of ['codex', 'antigravity']) {
    const file = process.env[`FAKE_TRUST_${NAME[agent].toUpperCase()}`];
    fs.writeFileSync(file, '');
    const r = await open({ fresh: true, agent });
    assert.equal(r.ok, true, r.error);
    await until(() => row(r.chatId)?.trust, 'the question');
    const no = await call('send', r.chatId, { text: 'hello' });
    assert.match(no.error, new RegExp(`${ADAPTERS[agent].label} asks whether you trust this folder`));
    assert.equal((await call('events', r.chatId, 0)).trust, true);
    assert.equal(host.attach(7, () => {}, r.pty, { cols: 80, rows: 24 }).ok, true);
    assert.equal((await host.messages(7, r.pty, 0)).trust, true, 'the banner in Messages');
    assert.equal(fs.existsSync(file), true, 'nobody answered it');
    host.terms.write(r.pty, '\r');
    await until(() => !fs.existsSync(file) && !row(r.chatId).trust, 'the answer');
    await send(r.chatId, 'hello again');
    await until(() => said(r.chatId, /Got it: hello again/), 'the conversation');
    await send(r.chatId, 'Do you trust the contents of this directory?'); // said in the conversation
    await until(() => said(r.chatId, /Got it: Do you trust/), 'the conversation goes on');
    assert.ok(!row(r.chatId).trust);
  }
  assert.equal(trustQuestionOpen('Do you trust the contents of this directory?\r\n› 1. Yes, continue\r\n  2. No, quit', 'codex'), true);
  assert.equal(trustQuestionOpen('Trust this folder? Codex can read', 'hermes'), false);
});

test('the instructions reach every agent and name all of them', () => {
  A.prepareAssistantDir();
  const t = fs.readFileSync(path.join(assistantRaw(), 'AGENTS.md'), 'utf8'); // Codex, Hermes, Antigravity
  assert.equal(fs.readFileSync(path.join(assistantRaw(), 'CLAUDE.md'), 'utf8'), t);
  for (const x of ['Claude Code', 'Hermes Agent', 'Google Antigravity', 'OpenAI Codex', 'domek-control', 'domek-assistant']) assert.ok(t.includes(x), x);
});
