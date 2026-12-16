// The Assistant (168): domek-control's history tools (search_sessions over several projects and a session started
// outside domek.sh, session_summary, project_timeline), the Assistant's chat (its folder, tools and MCP entry) and its
// drafts: send_message / answer / start_session only save a draft; Send runs the tool (marked "from the Assistant"),
// Cancel sends nothing, Edit changes the text; outside the Assistant send_message acts at once.
// Fake `claude` only (CCS_CLAUDE_BIN), temporary CCS_HOME, no discovery, no domek serve (sessions are chats).
import './_agy-home.js';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zb-assistant-')));
const claudeDir = path.join(tmp, 'claude-config');
const fake = path.join(tmp, 'fake-claude.mjs');
fs.writeFileSync(
  fake,
  `#!/usr/bin/env node
import fs from 'node:fs';
const a = process.argv.slice(2);
const at = (f) => (a.includes(f) ? a[a.indexOf(f) + 1] : null);
if (process.env.ARGV_LOG) fs.appendFileSync(process.env.ARGV_LOG, JSON.stringify(a) + '\\n');
let input = '';
process.stdin.on('data', (d) => (input += d));
process.stdin.on('end', () => {
  const out = (o) => console.log(JSON.stringify(o));
  input = input.replace(/\\n\\n\\[domek\\.sh\\][\\s\\S]*$/, '');
  const sid = at('--session-id') || at('--resume');
  out({ type: 'system', subtype: 'init', session_id: sid });
  out({ type: 'assistant', message: { content: [{ type: 'text', text: 'chat: ' + input }] } });
  out({ type: 'result', subtype: 'success', is_error: false, result: 'chat: ' + input, session_id: sid });
});
`,
  { mode: 0o755 },
);
const argvLog = path.join(tmp, 'argv.log');
Object.assign(process.env, {
  CCS_CLAUDE_BIN: fake,
  CLAUDE_CONFIG_DIR: claudeDir,
  HERMES_HOME: path.join(tmp, 'no-hermes'),
  CCS_HOME: path.join(tmp, 'home'),
  CCS_NO_DISCOVERY: '1',
  CCS_NO_AUTO_DAEMON: '1',
  CCS_SKILLS_DIR: path.join(tmp, 'skills'),
  ARGV_LOG: argvLog,
});
for (const k of ['CCS_MCP_DEPTH', 'DOMEK_MCP_DEPTH', 'ZENOBLUE_MCP_DEPTH', 'DOMEK_ASSISTANT', 'CCS_ASSISTANT', 'ZENOBLUE_ASSISTANT', 'ZENOBOT_ASSISTANT']) delete process.env[k];

const { saveConfig } = await import('../src/core/config.js');
const { registerProject } = await import('../src/core/registry.js');
const { createControl } = await import('../src/mcp/control-mcp.js');
const { saveRun, runFile, dataDir, readRun } = await import('../src/core/store.js');
const ext = await import('../src/sessions/external.js');
const A = await import('../src/sessions/assistant.js');
const { approvalDir } = await import('../src/guards/approve.js');
const { isAssistantDir } = await import('../src/sessions/assistant-env.js');
const data = await import('../src/appdata.js');

const keep = setInterval(() => {}, 1000);
const closers = [];
after(async () => {
  clearInterval(keep);
  for (const c of closers.reverse()) await c();
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});
const wait = (ms) => new Promise((ok) => setTimeout(ok, ms));
async function until(fn, ms = 30000, what = 'condition') {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await wait(50);
  }
}
function project(name) {
  const dir = fs.mkdtempSync(path.join(tmp, `${name}-`));
  saveConfig(dir, { schedules: [] });
  registerProject(dir, { approve: true });
  return dir;
}
function control(opts = {}) {
  const c = createControl({ all: true, pollMs: 50, parent: null, assistant: false, ...opts });
  closers.push(async () => c.close());
  c.tool = async (name, args = {}) => {
    const r = await c.call(name, args, { client: 'test-agent' });
    const text = r.content[0].text;
    let parsed = null;
    try {
      parsed = JSON.parse(text);
    } catch {}
    return { isError: !!r.isError, text, data: parsed };
  };
  return c;
}

const alpha = project('alpha');
const beta = project('beta');
const plain = control();
const asst = control({ assistant: true });
let chatId; // a chat session in alpha, idle

test('setup: a chat session in alpha (no serve → a chat)', async () => {
  const s = await plain.tool('start_session', { project: alpha, prompt: 'deploy the payments service' });
  assert.equal(s.isError, false, s.text);
  chatId = s.data.session_id;
  const w = await plain.tool('wait_reply', { session_id: chatId, timeoutSec: 30 });
  assert.equal(w.data.reply, 'chat: deploy the payments service');
});

let extId;
test('search_sessions: across projects, domek history + a session started outside domek.sh; session_summary of each', async () => {
  // beta: an automation run with a summary-less stream, and an external Claude Code session
  const runId = '20261211-100000-nightly-ab12';
  saveRun(beta, { id: runId, scheduleId: 'nightly', name: 'Nightly check', kind: 'run', status: 'success', prompt: 'check the payments queue', result: 'Payments queue is empty.', startedAt: new Date().toISOString(), finishedAt: new Date().toISOString() });
  fs.writeFileSync(runFile(beta, runId, 'jsonl'), JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'Payments queue is empty.' }] } }) + '\n');
  // a recapped session in beta
  const recapId = '20261211-090000-sess-cd34';
  saveRun(beta, { id: recapId, kind: 'session', trigger: 'custom', agent: 'claude', name: 'Custom session', prompt: 'refactor invoices', status: 'success', startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(), recap: { state: 'done', summary: 'Refactored the invoices module.', steps: ['split files'], files: ['inv.js'], todo: [] } });
  extId = randomUUID();
  const folder = path.join(claudeDir, 'projects', ext.encodeClaudeDir(beta));
  fs.mkdirSync(folder, { recursive: true });
  const now = Date.now();
  const line = (o, k) => JSON.stringify({ cwd: beta, sessionId: extId, timestamp: new Date(now - 60000 + k * 1000).toISOString(), ...o });
  fs.writeFileSync(
    path.join(folder, `${extId}.jsonl`),
    [line({ type: 'user', message: { role: 'user', content: 'why does the payments webhook fail?' } }, 0), line({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'The webhook secret was rotated.' }] } }, 1)].join('\n') + '\n',
  );
  ext.clearExternalCache();

  const r = await plain.tool('search_sessions', { query: 'payments' });
  assert.equal(r.isError, false, r.text);
  const ids = r.data.results.map((x) => x.session_id);
  assert.ok(ids.includes(chatId), 'chat in alpha');
  assert.ok(ids.includes(runId), 'automation run in beta');
  assert.ok(ids.includes(extId), 'external session in beta');
  assert.ok(!ids.includes(recapId), 'no hit there');
  const e = r.data.results.find((x) => x.session_id === extId);
  assert.equal(e.source, 'external');
  assert.equal(e.project, beta);
  assert.match(e.snippet, /payments webhook/i);
  assert.equal(r.data.results.find((x) => x.session_id === chatId).project, alpha);

  // all words must occur; one project only; a summary is searched too
  assert.deepEqual((await plain.tool('search_sessions', { query: 'payments webhook' })).data.results.map((x) => x.session_id), [extId]);
  assert.ok((await plain.tool('search_sessions', { query: 'payments', project: path.basename(alpha) })).data.results.every((x) => x.project === alpha));
  assert.deepEqual((await plain.tool('search_sessions', { query: 'invoices module' })).data.results.map((x) => x.session_id), [recapId]);
  assert.equal((await plain.tool('search_sessions', { query: '  ' })).isError, true);
  assert.equal((await plain.tool('search_sessions', { query: 'payments', limit: 1 })).data.results.length, 1);

  // session_summary: transcript / summary / external
  const s1 = await plain.tool('session_summary', { session_id: chatId });
  assert.equal(s1.data.from, 'transcript');
  assert.deepEqual(s1.data.messages.map((m) => m.text), ['deploy the payments service', 'chat: deploy the payments service']);
  const s2 = await plain.tool('session_summary', { session_id: recapId });
  assert.equal(s2.data.from, 'summary');
  assert.equal(s2.data.summary, 'Refactored the invoices module.');
  const s3 = await plain.tool('session_summary', { session_id: extId });
  assert.equal(s3.data.source, 'external');
  assert.deepEqual(s3.data.messages.map((m) => m.text), ['why does the payments webhook fail?', 'The webhook secret was rotated.']);
  const s4 = await plain.tool('session_summary', { session_id: runId });
  assert.equal(s4.data.kind, 'run');
  assert.equal(s4.data.messages[0].text, 'check the payments queue');
  assert.equal((await plain.tool('session_summary', { session_id: 'nope' })).isError, true);

  // a one-project server searches its own project only
  const one = createControl({ projectDir: alpha, pollMs: 50, parent: null, assistant: false });
  closers.push(async () => one.close());
  const o = JSON.parse((await one.call('search_sessions', { query: 'payments' }, {})).content[0].text);
  assert.ok(o.results.length && o.results.every((x) => x.project === alpha));
});

test('project_timeline: journal entries newest first, since and limit', async () => {
  const d = dataDir(alpha);
  const entry = (to, title) => JSON.stringify({ id: `j-${to}`, at: to, from: null, to, title, summary: `${title} – summary`, points: ['p1'] });
  fs.writeFileSync(path.join(d, 'journal.jsonl'), [entry('2026-12-01T10:00:00.000Z', 'first'), entry('2026-12-05T10:00:00.000Z', 'second'), entry('2026-12-09T10:00:00.000Z', 'third')].join('\n') + '\n');
  const t = await plain.tool('project_timeline', { project: path.basename(alpha) });
  assert.deepEqual(t.data.entries.map((e) => e.title), ['third', 'second', 'first']);
  assert.deepEqual(t.data.entries[0].points, ['p1']);
  const t2 = await plain.tool('project_timeline', { project: alpha, since: '2026-12-04', limit: 1 });
  assert.deepEqual(t2.data.entries.map((e) => e.title), ['third']);
  assert.equal(t2.data.more, 1);
  assert.match((await plain.tool('project_timeline', { project: beta })).data.note, /no journal entries/);
});

const userTexts = async (id) => (await plain.tool('read_messages', { session_id: id })).data.messages.filter((m) => m.role === 'user');

test('Assistant: send_message makes a draft; Send runs it, marked from the Assistant; status follows', async () => {
  const before = (await userTexts(chatId)).length;
  const d = await asst.tool('send_message', { session_id: chatId, text: 'please also run the tests' });
  assert.equal(d.isError, false, d.text);
  assert.equal(d.data.state, 'pending');
  assert.match(d.data.note, /approval/);
  await wait(300);
  assert.equal((await userTexts(chatId)).length, before, 'nothing sent yet');
  const st = await asst.tool('draft_status', { draft_id: d.data.draft_id });
  assert.equal(st.data.state, 'pending');
  const list = data.assistantDraftsFor();
  assert.equal(list.pending, 1);
  assert.equal(list.drafts[0].text, 'please also run the tests');
  assert.equal(list.drafts[0].project, alpha);

  const r = await A.approveDraft(d.data.draft_id);
  assert.equal(r.ok, true, r.error);
  assert.equal(r.draft.state, 'sent');
  const w = await plain.tool('wait_reply', { session_id: chatId, timeoutSec: 30 });
  assert.equal(w.data.reply, 'chat: please also run the tests');
  const users = await userTexts(chatId);
  assert.equal(users.at(-1).text, 'please also run the tests');
  assert.equal(users.at(-1).from, 'assistant');
  assert.equal(users[0].from, undefined, 'the first one was the user’s own');
  assert.equal((await asst.tool('draft_status', { draft_id: d.data.draft_id })).data.state, 'sent');
  assert.equal((await A.approveDraft(d.data.draft_id)).ok, false, 'never twice');
});

test('Assistant: Cancel sends nothing; Edit changes the text before sending; two clicks send once', async () => {
  const before = (await userTexts(chatId)).length;
  const d1 = await asst.tool('send_message', { session_id: chatId, text: 'drop the database' });
  const rj = A.rejectDraft(d1.data.draft_id);
  assert.equal(rj.ok, true);
  assert.equal((await A.approveDraft(d1.data.draft_id)).ok, false);
  assert.equal((await asst.tool('draft_status', { draft_id: d1.data.draft_id })).data.state, 'rejected');
  await wait(300);
  assert.equal((await userTexts(chatId)).length, before);

  const d2 = await asst.tool('send_message', { session_id: chatId, text: 'v1' });
  assert.equal(A.editDraft(d2.data.draft_id, { text: 'v2 edited' }).ok, true);
  const [x, y] = await Promise.all([A.approveDraft(d2.data.draft_id), A.approveDraft(d2.data.draft_id)]);
  assert.equal([x, y].filter((r) => r.ok).length, 1, JSON.stringify([x, y]));
  const w = await plain.tool('wait_reply', { session_id: chatId, timeoutSec: 30 });
  assert.equal(w.data.reply, 'chat: v2 edited');
  assert.equal((await userTexts(chatId)).length, before + 1);
});

test('Assistant: a failed Send keeps the draft pending with the error; answer drafts never decide permissions', async () => {
  const d = await asst.tool('send_message', { session_id: chatId, text: 'one' });
  // a tool error (here a stub: the agent is busy) → still pending, with the error
  const failing = { call: async () => ({ isError: true, content: [{ type: 'text', text: 'the agent is still working' }] }) };
  const f1 = await A.approveDraft(d.data.draft_id, null, { control: failing });
  assert.equal(f1.ok, false);
  assert.equal(f1.draft.state, 'pending');
  assert.equal(f1.draft.lastError, 'the agent is still working');
  assert.equal((await asst.tool('draft_status', { draft_id: d.data.draft_id })).data.lastError, 'the agent is still working');
  // the session is busy: send something directly first, then approve while it works
  const busy = await plain.tool('send_message', { session_id: chatId, text: 'busy now' });
  assert.equal(busy.isError, false, busy.text);
  const r = await A.approveDraft(d.data.draft_id);
  if (!r.ok) {
    assert.equal(r.draft.state, 'pending');
    assert.ok(r.draft.lastError);
  }
  await plain.tool('wait_reply', { session_id: chatId, timeoutSec: 30 });
  if (!r.ok) assert.equal((await A.approveDraft(d.data.draft_id)).ok, true, 'retried later');
  await plain.tool('wait_reply', { session_id: chatId, timeoutSec: 30 });
  assert.equal((await asst.tool('answer', { session_id: chatId, decision: 'allow' })).isError, true);
  assert.equal((await asst.tool('send_message', { session_id: 'no-such', text: 'x' })).isError, true);
  assert.equal((await asst.tool('send_message', { session_id: chatId, text: '  ' })).isError, true);
});

test('Assistant: start_session draft → Send starts it; draft_status gives the session_id', async () => {
  const d = await asst.tool('start_session', { project: path.basename(beta), prompt: 'look at the logs' });
  assert.equal(d.isError, false, d.text);
  assert.equal(d.data.project, beta);
  const r = await A.approveDraft(d.data.draft_id);
  assert.equal(r.ok, true, r.error);
  const st = await asst.tool('draft_status', { draft_id: d.data.draft_id });
  assert.equal(st.data.state, 'sent');
  assert.ok(st.data.session_id);
  const run = readRun(beta, st.data.session_id);
  assert.equal(run.origin.by, 'assistant');
  assert.equal(run.origin.draft, d.data.draft_id);
  const w = await plain.tool('wait_reply', { session_id: st.data.session_id, timeoutSec: 30 });
  assert.equal(w.data.reply, 'chat: look at the logs');
  assert.equal((await userTexts(st.data.session_id))[0].from, 'assistant');
});

test('Assistant detected by its parent run (a domek-control without the env marker) → drafts too', async () => {
  const dir = A.assistantDir();
  const c = control({ parent: { dir, run: { id: 'x-chat' } } });
  const d = await c.tool('send_message', { session_id: chatId, text: 'via parent' });
  assert.equal(d.data.state, 'pending', d.text);
  assert.equal(A.rejectDraft(d.data.draft_id).ok, true);
  assert.ok(!c.tools.some((t) => t.name === 'draft_status'), 'listed only with the env marker');
  assert.ok(asst.tools.some((t) => t.name === 'draft_status'));
});

test('outside the Assistant send_message acts at once', async () => {
  const r = await plain.tool('send_message', { session_id: chatId, text: 'direct' });
  assert.equal(r.data.sent, true, r.text);
  const w = await plain.tool('wait_reply', { session_id: chatId, timeoutSec: 30 });
  assert.equal(w.data.reply, 'chat: direct');
});

test('the Assistant chat: its folder, instructions, tools and the domek-control entry with the marker; API', async () => {
  const hub = { onChange: () => {}, dirs: () => [alpha, beta], engines: new Map() };
  const o = data.assistantOpenFor(hub);
  assert.equal(o.ok, true, o.error);
  assert.ok(isAssistantDir(o.dir));
  assert.ok(!isAssistantDir(alpha));
  assert.equal(data.assistantOpenFor(hub).chatId, o.chatId, 'one stable thread');
  assert.match(fs.readFileSync(path.join(o.dir, 'CLAUDE.md'), 'utf8'), /draft/);
  const run = readRun(o.dir, o.chatId);
  assert.equal(run.permissionMode, 'ask');
  assert.ok(run.allowedTools.includes('mcp__domek-control__search_sessions'));
  assert.ok(!run.allowedTools.includes('mcp__domek-control__run_task'), 'starting a run still asks');
  fs.writeFileSync(argvLog, '');
  const s = data.chatSendFor(hub, o.dir, o.chatId, 'hello');
  assert.equal(s.ok, true, s.error);
  await until(() => fs.readFileSync(argvLog, 'utf8').trim(), 10000, 'claude started');
  const argv = JSON.parse(fs.readFileSync(argvLog, 'utf8').trim().split('\n')[0]);
  const cfg = JSON.parse(fs.readFileSync(argv[argv.indexOf('--mcp-config') + 1], 'utf8'));
  const entry = cfg.mcpServers['domek-control'];
  assert.ok(entry, 'domek-control in the chat');
  assert.deepEqual(entry.args.slice(1), ['mcp', '--all']);
  assert.equal(entry.env.DOMEK_ASSISTANT, '1');
  assert.ok(cfg.mcpServers.domek, 'the approve server stays');
  assert.ok(fs.existsSync(path.join(approvalDir(o.chatId), 'mcp.json')));
  // a project's chat gets no domek-control
  const pc = data.chatStartFor(hub, alpha, {});
  fs.writeFileSync(argvLog, '');
  data.chatSendFor(hub, alpha, pc.chatId, 'hi');
  await until(() => fs.readFileSync(argvLog, 'utf8').trim(), 10000, 'claude started');
  const a2 = JSON.parse(fs.readFileSync(argvLog, 'utf8').trim().split('\n')[0]);
  assert.equal(JSON.parse(fs.readFileSync(a2[a2.indexOf('--mcp-config') + 1], 'utf8')).mcpServers['domek-control'], undefined);
  // a new conversation
  const n = data.assistantOpenFor(hub, { fresh: true });
  assert.notEqual(n.chatId, o.chatId);
  assert.equal(data.assistantOpenFor(hub).chatId, n.chatId);
  await until(() => !readRun(o.dir, o.chatId).turn, 15000, 'turn settled');
  await until(() => !readRun(alpha, pc.chatId).turn, 15000, 'turn settled');
});

test('an interrupted Send (state sending, no lock) is shown, counted and can be cancelled or sent again; a shell session is never read back', async () => {
  const d = await asst.tool('send_message', { session_id: chatId, text: 'half sent' });
  const cur = A.readDraft(d.data.draft_id);
  const dir = (await import('../src/core/store.js')).dataPath(A.assistantDir());
  fs.writeFileSync(path.join(dir, 'drafts', cur.id + '.json'), JSON.stringify({ ...cur, state: 'sending' }));
  const v = data.assistantDraftsFor().drafts.find((x) => x.id === cur.id);
  assert.equal(v.interrupted, true);
  assert.ok(A.pendingDraftCount() >= 1);
  assert.equal(A.rejectDraft(cur.id).ok, true);
  assert.equal(A.readDraft(cur.id).state, 'rejected');
  // a shell session: no transcript in session_summary
  const sh = '20261211-110000-shell-ee11';
  saveRun(alpha, { id: sh, kind: 'session', agent: 'shell', name: 'Shell', status: 'success', startedAt: new Date().toISOString() });
  fs.writeFileSync(runFile(alpha, sh, 'jsonl'), JSON.stringify({ type: 'user', ccsPrompt: true, message: { content: [{ type: 'text', text: 'secret shell stuff' }] } }) + '\n');
  const r = await plain.tool('session_summary', { session_id: sh });
  assert.equal(r.data.from, 'none');
  assert.ok(!r.text.includes('secret shell stuff'));
});

test('the real server: domek mcp --all with the Assistant marker lists draft_status and makes drafts; the marker does not reach its runs', async () => {
  const { spawn } = await import('node:child_process');
  const BIN = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'bin', 'domek.js');
  const child = spawn(process.execPath, [BIN, 'mcp', '--all'], { cwd: A.assistantDir(), env: { ...process.env, DOMEK_ASSISTANT: '1' }, stdio: ['pipe', 'pipe', 'pipe'] });
  closers.push(async () => child.kill());
  let buf = '';
  const waiting = new Map();
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const msg = JSON.parse(buf.slice(0, i));
      buf = buf.slice(i + 1);
      waiting.get(msg.id)?.(msg);
    }
  });
  let n = 0;
  const req = (method, params = {}) => new Promise((ok) => {
    const id = ++n;
    waiting.set(id, ok);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  await req('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '1' } });
  const names = (await req('tools/list')).result.tools.map((t) => t.name);
  assert.ok(names.includes('draft_status') && names.includes('search_sessions'));
  const m = await req('tools/call', { name: 'send_message', arguments: { session_id: chatId, text: 'from the real server' } });
  const out = JSON.parse(m.result.content[0].text);
  assert.equal(out.state, 'pending', m.result.content[0].text);
  assert.equal(A.rejectDraft(out.draft_id).ok, true);
  const { cleanAgentEnv } = await import('../src/agents/agent-env.js');
  assert.equal(cleanAgentEnv({ DOMEK_ASSISTANT: '1', CCS_ASSISTANT: '1', PATH: '/bin' }).DOMEK_ASSISTANT, undefined);
});

test('serve API: assistantOpen → the chat view reads its chat; drafts listed and cancelled; other folders stay unknown', async () => {
  const { Hub } = await import('../src/core/hub.js');
  const { startServer } = await import('../src/server/serve.js');
  const hub = new Hub({ mode: 'serve' }).start();
  const TOKEN = 'assistant-token-1234567890';
  const srv = await startServer({ hub, host: '127.0.0.1', port: 0, token: TOKEN });
  closers.push(async () => {
    await srv.close().catch(() => {});
    hub.stop();
  });
  const call = async (name, args = []) => {
    const r = await fetch(`http://127.0.0.1:${srv.port}/api/${name}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` }, body: JSON.stringify(args) });
    return (await r.json()).result;
  };
  const o = await call('assistantOpen');
  assert.equal(o.ok, true, JSON.stringify(o));
  const ev = await call('chatEvents', [o.dir, o.chatId, 0]);
  assert.equal(ev.ok, true, JSON.stringify(ev));
  const stranger = fs.mkdtempSync(path.join(tmp, 'stranger-'));
  assert.match((await call('chatEvents', [stranger, o.chatId, 0])).error, /unknown project/);
  const d = await asst.tool('send_message', { session_id: chatId, text: 'via the API' });
  const list = await call('assistantDrafts');
  assert.ok(list.drafts.some((x) => x.id === d.data.draft_id));
  assert.equal((await call('assistantDraftReject', [d.data.draft_id])).ok, true);
  assert.equal(A.readDraft(d.data.draft_id).state, 'rejected');
  assert.equal(typeof (await call('inbox')).assistantDrafts, 'number');
});
