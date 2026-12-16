// 223: the Assistant's conversation as a live terminal session – how it starts (tools and marker of this session only),
// drafts at every start and after /clear, sleep and a restart of serve, What next?, the panel's chat calls, the reset, the
// list under the Inbox, the folder-trust question, old chats, a server without a terminal, and that the folder stays out
// of the projects. A fake claude in a real PTY (test/fixtures/223-fake-claude.mjs), temporary CCS_HOME. Skipped without node-pty.
import './_agy-home.js';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { REPO_ROOT } from './_renderer-src.js';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zb-asst-term-')));
const fake = path.join(tmp, 'claude.mjs');
fs.copyFileSync(path.join(REPO_ROOT, 'test/fixtures/223-fake-claude.mjs'), fake);
fs.chmodSync(fake, 0o755);
const argvLog = path.join(tmp, 'argv.log');
const trustFile = path.join(tmp, 'ask-trust');
Object.assign(process.env, { CCS_CLAUDE_BIN: fake, CCS_HOME: path.join(tmp, 'home'), CLAUDE_CONFIG_DIR: path.join(tmp, 'claude'), HERMES_HOME: path.join(tmp, 'hermes'), CCS_NO_DISCOVERY: '1', CCS_NO_AUTO_DAEMON: '1', CCS_SKILLS_DIR: path.join(tmp, 'skills'), SHELL: '/bin/sh', FAKE_ARGV: argvLog, FAKE_TRUST: trustFile });
for (const k of ['CCS_NO_PTY', 'DOMEK_NO_PTY', 'DOMEK_ASSISTANT', 'CCS_ASSISTANT', 'DOMEK_MCP_DEPTH', 'CCS_MCP_DEPTH']) delete process.env[k];

const { saveConfig } = await import('../src/core/config.js');
const { registerProject, listProjects } = await import('../src/core/registry.js');
const { Hub } = await import('../src/core/hub.js');
const { listRuns, readRun } = await import('../src/core/store.js');
const { createTermHost, loadPty } = await import('../src/sessions/terminal.js');
const { createControl, findParentRun } = await import('../src/mcp/control-mcp.js');
const { assistantRaw, ASSISTANT_TOOLS } = await import('../src/sessions/assistant-env.js');
const { trustQuestionOpen } = await import('../src/agents/trust-screen.js');
const A = await import('../src/sessions/assistant.js');
const R = await import('../src/sessions/assistant-reset.js');
const { adapterOf } = await import('../src/agents/index.js');
const data = await import('../src/appdata.js');
const skip = loadPty() ? false : 'node-pty not available';

const alive = setInterval(() => {}, 1000);
const closers = [];
after(async () => {
  clearInterval(alive);
  for (const c of closers.reverse()) await c();
  await new Promise((ok) => setTimeout(ok, 300));
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});
async function until(fn, what, ms = 30000) {
  for (const end = Date.now() + ms; ; ) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((ok) => setTimeout(ok, 60));
  }
}
const dir = path.join(tmp, 'webshop');
fs.mkdirSync(dir);
saveConfig(dir, { schedules: [] });
registerProject(dir, { approve: true });
const hub = new Hub({ mode: 'serve' }).start();
closers.push(() => hub.stop());
const { chatStart } = await import('../src/sessions/chat.js');
const target = chatStart(dir, {}).chatId; // a session of the project the Assistant writes to

let host = null;
const newHost = (opts = {}) => (host = createTermHost(loadPty(), hub, { persist: true, ...opts }));
const open = (o = {}) => data.assistantOpenFor(hub, o, host.assistant);
const call = (op, id, ...a) => data.assistantCall(hub, host.assistant, op, assistantRaw(), id, ...a);
const starts = () => fs.readFileSync(argvLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((a) => !a.includes('-p'));
const row = (id) => host.terms.list().find((t) => t.runId === id);
const said = async (id, re) => (await call('events', id, 0)).entries.some((e) => re.test(e.text || ''));
const send = async (id, text) => {
  const r = await call('send', id, { text });
  assert.equal(r.ok, true, r.error);
};
const draftsOf = (text) => A.listDrafts({ all: true }).filter((d) => A.draftText(d.kind, d.args) === text);
/** The Assistant is asked to write to the session: a draft appears and nothing reaches the session. */
async function onlyDraft(id, text) {
  await send(id, `draft ${dir}|${target}|${text}`);
  await until(() => draftsOf(text).length, `the draft "${text}"`);
  assert.equal(draftsOf(text)[0].state, 'pending');
  assert.equal(draftsOf(text)[0].chatId, id, 'the draft knows its conversation');
  assert.equal(data.chatEventsFor(dir, target, 0).entries.length, 0, 'nothing was sent');
  assert.equal(await said(id, /NOT A DRAFT/), false);
}
/** Every start of the Assistant: the MCP server with the marker and the same tools as the chat, nothing more. */
function checkArgs(argv) {
  const cfg = argv.find((x) => x.startsWith('--mcp-config='));
  const s = JSON.parse(fs.readFileSync(cfg.slice('--mcp-config='.length), 'utf8')).mcpServers;
  assert.deepEqual(Object.keys(s), ['domek-control']);
  assert.equal(s['domek-control'].env.DOMEK_ASSISTANT, '1');
  assert.ok(s['domek-control'].args.includes('--all'));
  assert.equal(argv.find((x) => x.startsWith('--allowedTools=')), `--allowedTools=${ASSISTANT_TOOLS.join(',')}`);
  assert.ok(!argv.some((x) => /permission|dangerously|--disallowed|--add-dir/.test(x)), 'no permissions of its own');
}

test('a new conversation: a PTY in the Assistant’s folder; only a draft; the folder is not a project', { skip }, async () => {
  newHost();
  const [r, again] = await Promise.all([open(), open()]);
  assert.equal(r.ok, true, r.error);
  assert.deepEqual([r.dir, r.agent, r.created], [assistantRaw(), 'claude', true]);
  assert.equal(again.chatId, r.chatId, 'asked twice at once: one conversation');
  assert.equal(readRun(assistantRaw(), r.chatId).mode, undefined);
  assert.equal(A.currentAssistantChat(), r.chatId);
  await send(r.chatId, 'hello'); // at once: kept until claude is up
  await until(() => said(r.chatId, /Got it: hello/), 'the answer');
  checkArgs(starts()[0]);
  await onlyDraft(r.chatId, 'please run the tests');
  assert.deepEqual(listProjects(), [dir]);
  assert.deepEqual(hub.dirs(), [dir]);
  assert.equal(data.snapshot(hub).projects.some((p) => p.dir === assistantRaw()), false);
  assert.equal(fs.existsSync(path.join(process.env.CLAUDE_CONFIG_DIR, '.claude.json')), false, 'nothing global was written');
  const v = data.activeView(hub, host.terms.list());
  assert.equal(v.active.some((a) => a.dir === assistantRaw()), false);
  const c = v.assistant.chats.find((x) => x.runId === r.chatId);
  assert.deepEqual([c.type, c.pty, c.title, c.current, c.open], ['term', r.pty, 'hello', true, true]);
});

test('after /clear, asleep and awake, and after a restart of serve: still only drafts', { skip }, async () => {
  const id = A.currentAssistantChat();
  const first = readRun(assistantRaw(), id).sessionId;
  await send(id, '/clear');
  await until(() => (row(id), readRun(assistantRaw(), id).sessionId !== first), '/clear in the entry');
  await onlyDraft(id, 'after clear');
  // without the marker in its environment the server still knows: its claude is the process of this entry
  const pid = readRun(assistantRaw(), id).pid;
  const parent = findParentRun([assistantRaw()], [pid]);
  assert.equal(parent.run.id, id);
  const ctl = createControl({ all: true, assistant: false, parent, depth: 0 });
  const d = JSON.parse((await ctl.call('send_message', { session_id: target, project: dir, text: 'no marker' }, {})).content[0].text);
  assert.match(d.draft_id, A.DRAFT_ID_RE);
  ctl.close();
  // asleep → a message wakes it
  await until(() => !row(id).busy, 'its turn to end');
  let n = starts().length;
  host.terms.sleep(row(id).id);
  await until(() => row(id).sleeping, 'sleep');
  assert.equal(data.assistantChatsView(new Date(), {}, host.terms.list()).chats[0].state, 'sleeping');
  await onlyDraft(id, 'after sleep');
  await until(() => starts().length === n + 1, 'the new process');
  checkArgs(starts().at(-1));
  assert.ok(starts().at(-1).includes('--resume'));
  // a restart of serve
  await until(() => !row(id).busy, 'its turn to end');
  const pty = row(id).id;
  n = starts().length;
  host.killAll();
  newHost();
  const r = await open();
  assert.deepEqual([r.ok, r.chatId, r.pty], [true, id, pty], 'the same conversation in the same terminal');
  await onlyDraft(id, 'after a restart');
  assert.equal(starts().length, n + 1);
  checkArgs(starts().at(-1));
});

test('a permission question is answered in Messages and from the chat calls; the projects’ checks stay', { skip }, async () => {
  const id = A.currentAssistantChat();
  await send(id, 'ask');
  const m = await until(async () => {
    const e = await call('events', id, 0);
    return e.approvals.length ? e : null;
  }, 'the question');
  assert.equal(data.assistantChatsView(new Date(), {}, host.terms.list()).chats[0].state, 'waiting');
  assert.match((await call('send', id, { text: 'typed over it' })).error, /approval/);
  assert.equal(data.termDecideFor(hub, m.approvalKey, m.approvals[0].id, 'allow').ok, true);
  await until(() => said(id, /Allowed, thank you/), 'the answer');
  // only the kinds of the Assistant start in its folder, and its folder only
  for (const kind of ['session', 'add', 'improve', 'branch', 'external', 'resume', 'pr-review']) assert.equal((await host.open(null, null, assistantRaw(), kind, 'claude')).error, 'unknown project', kind);
  const other = path.join(tmp, 'not-a-project');
  fs.mkdirSync(other);
  for (const kind of ['assistant', 'continue', 'takeover', 'session']) assert.equal((await host.open(null, null, other, kind, {})).error, 'unknown project', kind);
  assert.equal((await host.open(null, null, dir, 'assistant', {})).ok, false);
  assert.match(host.start(null, null, { cwd: assistantRaw(), agent: 'claude' }).error, /Assistant/);
  assert.deepEqual(listProjects(), [dir]);
  // a sent draft starts / writes as the user, not as the Assistant
  const ctl = createControl({ all: true, parent: null, depth: 0, assistant: false });
  assert.equal(ctl.tools.some((t) => t.name === 'draft_status'), false);
  ctl.close();
});

test('What next?: its prompt is the first message; an agent that cannot draft is refused', { skip }, async () => {
  const before = A.currentAssistantChat();
  const r = await open({ fresh: true, preset: 'whatNext' });
  assert.deepEqual([r.ok, r.sent, r.created], [true, true, true], r.error);
  assert.notEqual(r.chatId, before);
  await until(() => said(r.chatId, /Two things need you/), 'the answer');
  assert.equal((await call('events', r.chatId, 0)).entries[0].text, A.PRESETS.whatNext);
  checkArgs(starts().at(-1));
  assert.equal((await open({ preset: 'x' })).ok, false);
  for (const agent of ['shell', 'nope']) assert.match((await open({ fresh: true, agent })).error, /cannot run on/, agent);
  for (const agent of ['hermes', 'antigravity']) assert.ok(adapterOf(agent).assistant, agent); // assistant-agents.test.js
  // the old one is still open; a pick in the left column makes it the current one
  const back = await open({ chatId: before });
  assert.deepEqual([back.chatId, back.created, A.currentAssistantChat()], [before, undefined, before]);
});

test('the reset: never in a turn; the next day a new conversation, the old one ends', { skip }, async () => {
  const id = A.currentAssistantChat();
  await open();
  const st = path.join(path.dirname(fs.realpathSync(R_file())), 'assistant-reset.json');
  const s = JSON.parse(fs.readFileSync(st, 'utf8'));
  fs.writeFileSync(st, JSON.stringify({ ...s, since: new Date(Date.now() - 48 * 3600e3).toISOString() }));
  await send(id, 'slow question');
  await until(async () => (await call('events', id, 0)).busy, 'the turn');
  assert.equal((await open()).chatId, id, 'a turn in flight is not cut');
  await until(() => said(id, /Got it: slow question/), 'its answer');
  await until(async () => !(await call('events', id, 0)).busy, 'the end of the turn');
  const r = await open();
  assert.deepEqual([r.reset, r.previousChatId, r.created], ['daily', id, true]);
  await until(() => readRun(assistantRaw(), id).status !== 'running', 'the old one to end');
  assert.equal(data.assistantChatsView(new Date(), {}, host.terms.list()).chats.some((c) => c.runId === id), false);
  // it can still be read, and opened again
  const old = await call('events', id, 0);
  assert.equal(old.ended, true);
  assert.ok(old.entries.some((e) => /slow question/.test(e.text)));
  assert.equal((await call('send', id, { text: 'x' })).ended, true);
  await until(() => said(r.chatId, /./).then(() => row(r.chatId) && !row(r.chatId).waking), 'the new one');
  const n = starts().length;
  const again = await open({ chatId: id });
  assert.equal(again.ok, true, again.error);
  await until(() => starts().length > n, 'the new process');
  checkArgs(starts().at(-1));
  assert.ok(starts().at(-1).includes('--resume'));
  // × ends it; the next open does not bring it back
  await call('end', id);
  await until(() => readRun(assistantRaw(), id).status !== 'running', 'the end');
  assert.notEqual((await open()).chatId, id);
});
function R_file() {
  const { chatId } = R.readResetState();
  assert.ok(chatId);
  return path.join(A_dataDir, 'assistant-reset.json');
}
const { dataDir } = await import('../src/core/store.js');
const A_dataDir = dataDir(assistantRaw());

test('the folder-trust question: a message never answers it, the Terminal does', { skip }, async () => {
  assert.equal(trustQuestionOpen('Do you trust the files in this folder?\r\n❯ 1. Yes, proceed\r\n  2. No, exit'), true);
  assert.equal(trustQuestionOpen(`Do you trust the files in this folder?${'the screen went on. '.repeat(60)}`), false);
  assert.equal(trustQuestionOpen('> write a blog post'), false);
  fs.writeFileSync(trustFile, '');
  const r = await open({ fresh: true });
  await until(async () => (await call('events', r.chatId, 0)).trust, 'the question');
  assert.match((await call('send', r.chatId, { text: 'hello' })).error, /trust this folder/);
  const v = {};
  host.attach(v, () => {}, r.pty, null, 0);
  const w = await host.writeMsg(v, r.pty, 'hello', { msg: { id: 'mtrust000001', i: 0, of: 2, text: 'hello', via: 'messages' } });
  assert.match(w.error, /trust this folder/);
  assert.ok(fs.existsSync(trustFile), 'not accepted');
  assert.equal(data.assistantChatsView(new Date(), {}, host.terms.list()).chats.find((c) => c.runId === r.chatId).state, 'waiting');
  host.write(v, r.pty, '\r'); // the user in the terminal
  await until(() => !fs.existsSync(trustFile), 'the answer');
  await until(async () => !(await call('events', r.chatId, 0)).trust, 'the start');
  await send(r.chatId, 'hello again');
  await until(() => said(r.chatId, /Got it: hello again/), 'the answer');
});

test('a message: arrived, or Not delivered as the Assistant’s – and sent again from there', { skip }, async () => {
  const { undelivered } = await import('../src/sessions/message-track.js');
  const { readMessage } = await import('../src/sessions/message-log.js');
  const r = await open({ fresh: true });
  const lost = () => undelivered().filter((m) => m.runId === r.chatId);
  assert.equal((await call('send', r.chatId, { text: 'one that arrives', mid: 'marrives0001' })).ok, true);
  await until(() => said(r.chatId, /Got it: one that arrives/), 'the answer');
  await until(() => readMessage('marrives0001')?.state === 'arrived', 'the log');
  assert.deepEqual(lost(), []);
  fs.writeFileSync(trustFile, '');
  await call('end', r.chatId);
  await until(() => readRun(assistantRaw(), r.chatId).status !== 'running', 'the end');
  assert.equal((await open({ chatId: r.chatId })).ok, true);
  await until(async () => (await call('events', r.chatId, 0)).trust, 'the question');
  const v = {};
  const pty = row(r.chatId).id;
  host.attach(v, () => {}, pty, null, 0);
  assert.equal((await host.writeMsg(v, pty, 'lost one', { msg: { id: 'mlost0000001', i: 0, of: 2, text: 'lost one', via: 'messages' } })).ok, false);
  assert.deepEqual(lost().map((m) => [m.id, m.kind, m.state]), [['mlost0000001', 'assistant', 'failed']]);
  assert.ok(data.inboxView(hub, host.terms.list()).items.some((i) => i.message?.id === 'mlost0000001'));
  host.write(v, pty, '\r');
  await until(async () => !fs.existsSync(trustFile) && !(await call('events', r.chatId, 0)).trust, 'the start');
  const again = await call('send', r.chatId, { text: 'lost one', mid: 'mlost0000001', via: 'inbox' });
  assert.equal(again.ok, true, again.error);
  await until(() => said(r.chatId, /Got it: lost one/), 'the answer');
  await until(() => !lost().length, 'the Inbox without it');
});

test('a conversation another host runs: never taken over by itself; the take-over command is the Assistant’s too', { skip }, async () => {
  const a = await open({ fresh: true });
  await send(a.chatId, 'hold this');
  await until(() => said(a.chatId, /Got it: hold this/), 'the answer');
  const second = createTermHost(loadPty(), hub, {});
  closers.push(() => second.killAll());
  second.terms.list().forEach((t) => second.terms.kill(t.id));
  const pid = readRun(assistantRaw(), a.chatId).pid;
  const b = await data.assistantOpenFor(hub, {}, second.assistant);
  assert.equal(b.ok, true, b.error);
  assert.notEqual(b.chatId, a.chatId);
  assert.doesNotThrow(() => process.kill(pid, 0), 'it still runs');
  // picked while that window holds it: said, not stopped
  assert.match((await data.assistantOpenFor(hub, { chatId: a.chatId }, second.assistant)).error, /another domek\.sh window/);
  assert.doesNotThrow(() => process.kill(pid, 0));
  const { takeOverPlan } = await import('../src/sessions/session.js');
  const plan = takeOverPlan(assistantRaw(), a.chatId);
  const argv = plan.args || plan.argv;
  checkArgs(argv);
  assert.ok(argv.includes('--resume'));
  second.killAll();
});

test('the desktop app next to a running serve: the conversation lives in the serve; without one in the app', { skip }, async () => {
  for (const c of listRuns(assistantRaw())) if (A.isAssistantTerm(c) && c.status === 'running') await call('end', c.id);
  host.killAll();
  const { startServer } = await import('../src/server/serve.js');
  const { createRemoteTerms } = await import('../src/sessions/remote-terms.js');
  const { hybridAssistantHost } = await import('../src/appdata/assistant-live.js');
  const app = createTermHost(loadPty(), hub, {});
  const remote = createRemoteTerms();
  const page = { key: 7, send: () => {} };
  const appHost = (viewer) => hybridAssistantHost({ host: app, remote, viewer, reply: async (id, text, o) => (app.terms.has(id) ? app.reply(id, text, o) : remote.call('pty:reply', [id, text, o])) });
  const ask = (op, id, ...a) => data.assistantCall(hub, appHost(), op, assistantRaw(), id, ...a);
  const srv = await startServer({ hub, host: '127.0.0.1', port: 0, token: 'test-token-223-abcdef' });
  let up = true;
  closers.push(() => app.killAll(), () => remote.detachAll(page.key), () => up && srv.close());
  const r = await data.assistantOpenFor(hub, { fresh: true }, appHost(page));
  assert.equal(r.ok, true, r.error);
  assert.equal(app.terms.has(r.pty), false, 'hosted by the serve');
  assert.equal((await ask('send', r.chatId, { text: 'from the app' })).ok, true);
  await until(async () => (await ask('events', r.chatId, 0)).entries?.some((e) => /Got it: from the app/.test(e.text)), 'the answer');
  assert.equal((await data.assistantOpenFor(hub, {}, appHost(page))).pty, r.pty, 'the same one again');
  assert.equal((await ask('end', r.chatId)).ok, true);
  await until(() => readRun(assistantRaw(), r.chatId).status !== 'running', 'the end');
  remote.detachAll(page.key);
  await srv.close();
  up = false;
  const own = await data.assistantOpenFor(hub, { fresh: true }, appHost(page));
  assert.equal(own.ok, true, own.error);
  assert.equal(app.terms.has(own.pty), true, 'no serve: the app hosts it');
  checkArgs(starts().at(-1));
  await ask('end', own.chatId);
  newHost();
});

test('an old chat stays a chat; without a terminal a new conversation is one too', { skip }, async () => {
  const old = A.newAssistantChat();
  const r = await open();
  assert.deepEqual([r.ok, r.chatId, r.pty], [true, old.chatId, undefined]);
  assert.equal(data.assistantCall(hub, host.assistant, 'events', assistantRaw(), old.chatId, 0), null, 'the chat answers');
  assert.equal(data.assistantCall(hub, host.assistant, 'events', dir, target, 0), null);
  const no = data.assistantOpenFor(hub, { fresh: true });
  assert.equal(no.ok, true);
  assert.equal(no.pty, undefined);
  assert.equal(readRun(no.dir, no.chatId).mode, 'chat');
  for (const c of listRuns(assistantRaw())) if (A.isAssistantTerm(c) && c.status === 'running') await call('end', c.id);
  host.killAll();
});
