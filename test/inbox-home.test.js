// 174: the Inbox's automations (the Assistant's folder, hub.assistant) are part of "Needs you" and Active like a
// project's: a request_input of their run is an Inbox item (labelled "Inbox · Assistant"), the answer continues the
// run, a deferred call is approved through runDecideFor, the run shows in activeView – and the folder still is no
// project (hub.dirs(), the snapshot's projects). Fake `claude` only.
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zb-inbox-home-')));
const fakeIo = path.join(here, 'fixtures', 'fake-claude-io.mjs');
const fakeDefer = path.join(here, 'fixtures', 'fake-claude-defer.mjs');
fs.chmodSync(fakeIo, 0o755);
fs.chmodSync(fakeDefer, 0o755);
process.env.CCS_CLAUDE_BIN = fakeIo;
process.env.CCS_HOME = path.join(tmp, 'home');
process.env.CCS_NO_DISCOVERY = '1';
process.env.CCS_NO_AUTO_DAEMON = '1';
process.env.CCS_NO_PTY = '1';
process.env.CLAUDE_CONFIG_DIR = path.join(tmp, 'claude-config');
process.env.HERMES_HOME = path.join(tmp, 'hermes');
process.env.CCS_SKILLS_DIR = path.join(tmp, 'skills');
process.env.FAKE_DEFER_LOG = path.join(tmp, 'defer.log');
delete process.env.ZENOBLUE_INPUT_WAIT_MS;

const { listRuns } = await import('../src/core/store.js');
const { Hub } = await import('../src/core/hub.js');
const { registerProject } = await import('../src/core/registry.js');
const { assistantRaw } = await import('../src/sessions/assistant-env.js');
const data = await import('../src/appdata.js');
const ioApi = await import('../src/mcp/io-api.js');
const { saveRun } = await import('../src/core/store.js');
const approve = await import('../src/guards/approve.js');

const keep = setInterval(() => {}, 1000); // fake claude is unref'd – hold the event loop
const hub = new Hub({ mode: 'serve' }).start();
after(() => {
  hub.stop?.();
  clearInterval(keep);
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const proj = path.join(tmp, 'proj');
fs.mkdirSync(proj, { recursive: true });
registerProject(proj, { approve: true });
hub.sync();

async function until(fn, ms = 30000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((ok) => setTimeout(ok, 50));
  }
}
const HOME = assistantRaw();
const runOf = (id) => listRuns(HOME).find((r) => r.id === id);
const task = (extra) => ({ name: 'Ask', schedule: 'once 2099-01-01 09:00', verify: false, prompt: 'x', ...extra });

test('an Inbox automation runs on Claude Code only', () => {
  const r = data.saveTask(hub, HOME, null, task({ name: 'Hermes one', agent: 'hermes' }));
  assert.equal(r.ok, false);
  assert.equal(r.field, 'agent');
  assert.match(r.error, /Claude Code/);
  const ok = data.saveTask(hub, HOME, null, task({ name: 'Plain' }));
  assert.equal(ok.ok, true, ok.error);
  assert.equal(data.projectView(hub, HOME).schedules.find((s) => s.id === ok.id).agent, 'claude');
});

test('request_input of an Inbox run → "Needs you" (Inbox · Assistant), Active; the answer continues it', async () => {
  const sigBefore = data.homeSignature(hub);
  const s = data.saveTask(hub, HOME, null, task({ name: 'Ask topic', prompt: 'CMD: ask topic text - Topic?', inputWaitMinutes: 0.03 }));
  assert.equal(s.ok, true, s.error);
  const sigAfterSave = data.homeSignature(hub);
  assert.notEqual(sigAfterSave, sigBefore, 'a new automation moves the signature');
  const r = hub.engineAt(HOME).runNow(s.id);
  await until(() => runOf(r.run.id)?.status === 'waiting_input');
  assert.notEqual(data.homeSignature(hub), sigAfterSave, 'a run moves the signature');

  // the folder is still no project
  assert.ok(!hub.dirs().some((d) => data.isAssistantDir(d)));
  assert.ok(!data.snapshot(hub).projects.some((p) => data.isAssistantDir(p.dir)));
  assert.ok(hub.allDirs().includes(HOME));
  assert.ok(hub.allEngines().includes(hub.engineAt(HOME)));

  const box = data.inboxView(hub, []);
  const it = box.items.find((i) => i.type === 'input' && i.runId === r.run.id);
  assert.ok(it, JSON.stringify(box.items));
  assert.equal(it.dir, HOME);
  assert.equal(it.project, 'Inbox · Assistant');
  assert.equal(it.home, true);
  assert.ok(box.homeSig, 'the Inbox poll gets the signature of its automations');
  assert.ok(ioApi.inboxIO(hub).items.some((i) => i.runId === r.run.id));

  // an open conversation of the Assistant with a pending approval – its own list (170), not Active / Needs you rows
  const chatId = 'asst-chat-174';
  saveRun(HOME, { id: chatId, kind: 'session', mode: 'chat', agent: 'claude', status: 'running', prompt: 'hi', turn: { pid: process.pid, startedAt: new Date(Date.now() - process.uptime() * 1000).toISOString() }, chat: { open: true }, startedAt: new Date().toISOString(), name: 'Custom session: hi' });
  approve.createRequest(chatId, { tool: 'Bash', input: { command: 'ls' } });
  assert.equal(data.assistantChatsView().chats.find((c) => c.runId === chatId)?.state, 'waiting', 'the approval is pending');
  assert.ok(!data.inboxView(hub, []).items.some((i) => i.chatId === chatId || i.runId === chatId));
  const act = data.activeView(hub, []);
  assert.ok(![...act.active, ...act.recent].some((a) => a.runId === chatId), 'the Assistant chat is not an Active / Recent row');
  const row = act.active.find((a) => a.runId === r.run.id);
  assert.ok(row, JSON.stringify(act.active));
  assert.deepEqual([row.type, row.state, row.home, row.project], ['run', 'waiting', true, 'Inbox · Assistant']);
  assert.ok(act.inboxDirs.includes(HOME));
  // the Assistant's conversations are not rows of Active (they have their own list)
  assert.ok(!act.active.some((a) => a.home && a.type !== 'run'));

  const ans = ioApi.answerInput(hub, r.run.id, it.requestId, { text: 'cats' });
  assert.deepEqual(ans, { ok: true, continued: true });
  await until(() => !['running', 'waiting_input'].includes(runOf(r.run.id)?.status));
  assert.ok(!data.inboxView(hub, []).items.some((i) => i.runId === r.run.id));
});

test('a deferred call of an Inbox run → an approval in the Inbox; Approve resumes the run', async () => {
  process.env.CCS_CLAUDE_BIN = fakeDefer;
  const s = data.saveTask(hub, HOME, null, task({ name: 'Night', prompt: 'CALL make deploy', permissionMode: 'default' }));
  assert.equal(s.ok, true, s.error);
  const r = hub.engineAt(HOME).runNow(s.id);
  assert.equal((await r.done).status, 'waiting_approval');
  const it = data.inboxView(hub, []).items.find((i) => i.type === 'approval' && i.runId === r.run.id);
  assert.ok(it);
  assert.equal(it.home, true);
  assert.equal(it.project, 'Inbox · Assistant');
  assert.equal(data.activeView(hub, []).active.find((a) => a.runId === r.run.id)?.state, 'waiting');
  const d = data.runDecideFor(hub, HOME, r.run.id, it.requestId, 'allow');
  assert.equal(d.ok, true, d.error);
  assert.equal(d.continued, true, d.note);
  await until(() => {
    const x = runOf(r.run.id);
    return x && x.status !== 'running' && x.status !== 'waiting_approval';
  });
  // a folder nobody registered is still refused
  assert.equal(data.runDecideFor(hub, path.join(tmp, 'nope'), r.run.id, it.requestId, 'allow').ok, false);
});
