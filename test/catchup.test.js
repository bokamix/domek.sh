// "What's going on?" – the catch-up of every active session (src/catchup.js) and the end of automatic session
// endings. A fake `claude` (CCS_CLAUDE_BIN) is the model: it logs each call, answers "Summary of MARKn", fails on
// FAILME and hangs on SLOWME – no real calls, no PTY (the terminal rows and their details are given by the test).
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zb-071-')));
const calls = path.join(tmp, 'calls.log');
const fake = path.join(tmp, 'fake-claude.mjs');
fs.writeFileSync(
  fake,
  `#!/usr/bin/env node
import fs from 'node:fs';
const a = process.argv.slice(2);
let input = '';
process.stdin.on('data', (d) => (input += d));
process.stdin.on('end', () => {
  if (!a.includes('--no-session-persistence') || a[a.indexOf('--tools') + 1] !== '' || a[a.indexOf('--model') + 1] !== 'haiku') process.exit(3);
  fs.appendFileSync(${JSON.stringify(calls)}, (input.match(/MARK\\d+/g) || ['none']).join(',') + '\\n');
  if (input.includes('SLOWME')) return setTimeout(() => {}, 60000);
  if (input.includes('FAILME')) {
    console.error('model overloaded');
    process.exit(1);
  }
  const marks = [...new Set(input.match(/MARK\\d+/g) || [])].join(',');
  console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'Summary of ' + marks + '.', total_cost_usd: 0.001 }));
});
`,
);
fs.chmodSync(fake, 0o755);
process.env.CCS_CLAUDE_BIN = fake;
process.env.CCS_HOME = path.join(tmp, 'home');
process.env.CCS_NO_DISCOVERY = '1';
process.env.CCS_NO_AUTO_DAEMON = '1';
process.env.CCS_NO_PTY = '1';
process.env.CLAUDE_CONFIG_DIR = path.join(tmp, 'claude');
process.env.HERMES_HOME = path.join(tmp, 'hermes');
process.env.CCS_SKILLS_DIR = path.join(tmp, 'skills');
process.env.CCS_CATCHUP_TIMEOUT_MS = '1500';
delete process.env.CCS_TERMINAL_IDLE_MS;
delete process.env.CCS_SESSION_EXPIRE_MS;

const c = await import('../src/sessions/catchup.js');
const { saveConfig, sessionExpireDays, chatAutoEndHours, turnOffAutoEndOnce } = await import('../src/core/config.js');
const { terminalIdleMs, sessionSettings, setSessionSettings } = await import('../src/sessions/terminal.js');
const { sleepExpired } = await import('../src/sessions/session.js');
const { saveRun, runFile, dataDir } = await import('../src/core/store.js');
const registry = await import('../src/core/registry.js');

const keep = setInterval(() => {}, 1000);
after(() => {
  clearInterval(keep);
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const H = 3_600_000;
const ago = (ms) => Date.now() - ms;
function project() {
  const dir = fs.mkdtempSync(path.join(tmp, 'p-'));
  saveConfig(dir, { schedules: [] });
  dataDir(dir);
  return dir;
}
const hubOf = (...dirs) => ({ dirs: () => dirs, engines: new Map(dirs.map((d) => [d, { schedules: [], command: 'claude', projectDir: d }])) });
async function until(fn, ms = 15000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timeout');
    await new Promise((ok) => setTimeout(ok, 50));
  }
}
const callLines = () => (fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').trim().split('\n').filter(Boolean) : []);
/** An open chat with its stream: [user, answer] pairs. */
function chatWith(dir, id, pairs, { lastAt = Date.now() } = {}) {
  saveRun(dir, { id, kind: 'session', mode: 'chat', agent: 'claude', name: `chat ${id}`, nameLocked: true, status: 'success', prompt: pairs[0][0], startedAt: new Date(lastAt - 60_000).toISOString(), chat: { open: true } });
  const lines = [];
  for (const [u, a] of pairs) {
    lines.push({ type: 'user', ccsPrompt: true, message: { content: [{ type: 'text', text: u }] } });
    if (a) lines.push({ type: 'assistant', message: { content: [{ type: 'text', text: a }] } }, { type: 'result', subtype: 'success', is_error: false, result: a });
  }
  fs.writeFileSync(runFile(dir, id, 'jsonl'), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  const t = new Date(lastAt);
  fs.utimesSync(runFile(dir, id, 'jsonl'), t, t);
}

test('071: sessions never end on their own by default; a value set by hand still works', () => {
  assert.equal(terminalIdleMs(), 0);
  assert.equal(sessionExpireDays(), 0);
  assert.equal(chatAutoEndHours(), 0);
  assert.deepEqual([sessionSettings().idleMinutes, sessionSettings().expireDays], [0, 0]);
  assert.equal(sleepExpired({ asleep: { at: new Date(ago(400 * 24 * H)).toISOString() } }), false);
  // a value set by hand works
  registry.updateGlobalConfig((cfg) => Object.assign(cfg, { autoEndOff: '071', terminalIdleMinutes: 20, sessionExpireDays: 3 }));
  assert.equal(terminalIdleMs(), 20 * 60_000);
  assert.equal(sessionExpireDays(), 3);
  assert.equal(sleepExpired({ asleep: { at: new Date(ago(4 * 24 * H)).toISOString() } }), true);
});

test('071: values written before the change are turned off once; set again afterwards they stay', () => {
  registry.updateGlobalConfig((cfg) => {
    for (const k of Object.keys(cfg)) delete cfg[k];
    return Object.assign(cfg, { terminalIdleMinutes: 15, sessionExpireDays: 7, chatAutoEndHours: 12, command: 'x-claude' });
  });
  assert.equal(turnOffAutoEndOnce(), true);
  let g = registry.globalConfig();
  assert.deepEqual([g.terminalIdleMinutes, g.sessionExpireDays, g.chatAutoEndHours, g.command, g.autoEndOff], [0, 0, 0, 'x-claude', '071']);
  assert.equal(setSessionSettings({ idleMinutes: 30, expireDays: 5 }).ok, true);
  assert.equal(turnOffAutoEndOnce(), false);
  g = registry.globalConfig();
  assert.deepEqual([g.terminalIdleMinutes, g.sessionExpireDays], [30, 5]);
  // Settings on a home without the mark: the user's value is kept too
  registry.updateGlobalConfig((cfg) => {
    for (const k of Object.keys(cfg)) delete cfg[k];
    return cfg;
  });
  setSessionSettings({ idleMinutes: 10 });
  assert.equal(turnOffAutoEndOnce(), false);
  assert.equal(registry.globalConfig().terminalIdleMinutes, 10);
  registry.updateGlobalConfig((cfg) => {
    for (const k of Object.keys(cfg)) delete cfg[k];
    return cfg;
  });
});

test('screenLines: escape sequences out, \\r keeps the last write, the last non-empty lines', () => {
  const raw = '\x1b]0;title\x07\x1b[1;32muser@mac\x1b[0m $ ls\r\nfile-a  file-b\r\n\r\n\x1b[2Kprogress 10%\rprogress 100%\r\n$ npm tes\x08\x08est\r\n\x1b[?2004h$ ';
  assert.deepEqual(c.screenLines(raw, 8), ['user@mac $ ls', 'file-a  file-b', 'progress 100%', '$ npm test', '$']);
  assert.deepEqual(c.screenLines(raw, 2), ['$ npm test', '$']);
  assert.deepEqual(c.screenLines('', 3), []);
});

test('digest: last user message, first line of the last answer, last tool, does it ask', () => {
  const g = c.digest([
    { role: 'user', text: 'Fix the login form' },
    { type: 'tool', name: 'Edit', summary: 'src/login.js', ok: true },
    { role: 'assistant', text: '## Done\nThe form validates now.\n\nShould I also add a test?' },
  ]);
  assert.equal(g.lastUser, 'Fix the login form');
  assert.equal(g.lastAgent, 'Done');
  assert.deepEqual(g.lastTool, { name: 'Edit', summary: 'src/login.js', ok: true });
  assert.equal(g.lastAgentAsks, true);
  // an answer older than the last user message does not ask now
  assert.equal(c.digest([{ role: 'assistant', text: 'Should I?' }, { role: 'user', text: 'yes' }]).lastAgentAsks, false);
  assert.equal(c.digest([]).lastUser, null);
});

test('catchup: Claude / Hermes / Antigravity / shell terminals and a chat – state, since, waiting for what, the line', async () => {
  c._resetCatchup();
  const dir = project();
  const other = project();
  chatWith(other, 'chat-1', [['MARK7 rename the API', 'Renamed `getUser` to `fetchUser` in 4 files.']], { lastAt: ago(10 * 60_000) });
  const now = Date.now();
  const asked30 = new Date(ago(30 * 60_000)).toISOString();
  const liveTerms = [
    { id: 'p-claude', dir, agent: 'claude', title: 'Login work', startedAt: ago(H), lastAt: now },
    { id: 'p-hermes', dir, agent: 'hermes', title: 'Hermes', startedAt: ago(2 * H), lastAt: ago(10 * 60_000), question: { id: 'q1', since: asked30, questions: [{ question: 'Which database?' }] } },
    { id: 'p-agy', dir, agent: 'antigravity', title: 'Agy', startedAt: ago(5 * H), lastAt: ago(3 * 24 * H), sleeping: true },
    { id: 'p-shell', dir, agent: 'shell', title: 'Shell', startedAt: ago(4 * H), lastAt: ago(2 * H) },
    { id: 'p-work', dir, agent: 'claude', title: 'Busy', startedAt: ago(6 * H), lastAt: now },
    { id: 'p-done', dir, agent: 'claude', title: 'Done', startedAt: ago(7 * H), lastAt: ago(5 * 60_000), waiting: { since: new Date(ago(4 * 60_000)).toISOString(), text: 'All 12 tests pass.', asks: false } },
    { id: 'p-gone', dir: '/not/a/project', agent: 'claude', title: 'x', startedAt: now, lastAt: now },
  ];
  const asked = [];
  const detail = async (ids) => {
    asked.push(...ids);
    return [
      { ok: true, id: 'p-claude', agent: 'claude', source: 'claude', entries: [{ role: 'user', text: 'MARK1 fix login' }, { role: 'assistant', text: 'Looking at the form.' }, { type: 'tool', name: 'Edit', summary: 'src/login.js', ok: null }], approvals: [{ id: 'r1', tool: 'Bash', title: 'Bash', detail: 'git push', at: new Date(ago(60_000)).toISOString() }], approvalKey: 'k1' },
      { ok: true, id: 'p-hermes', agent: 'hermes', source: 'hermes', entries: [{ role: 'user', text: 'MARK2 set up the db' }], question: { id: 'q1', questions: [{ question: 'Which database?' }] } },
      { ok: true, id: 'p-agy', agent: 'antigravity', source: 'antigravity', entries: [{ role: 'user', text: 'MARK3 build' }, { role: 'assistant', text: 'Built it.\nShould I deploy it now?' }] },
      { ok: true, id: 'p-shell', agent: 'shell', source: 'screen', screen: ['$ npm test', '# pass 12', '$'] },
      { ok: true, id: 'p-work', agent: 'claude', source: 'claude', entries: [{ role: 'user', text: 'MARK4 refactor' }, { type: 'tool', name: 'Bash', summary: 'npm test', ok: null }] },
      { ok: true, id: 'p-done', agent: 'claude', source: 'claude', entries: [{ role: 'user', text: 'MARK5 run tests' }, { role: 'assistant', text: 'All 12 tests pass.' }] },
    ];
  };
  const v = await c.catchupView({ hub: hubOf(dir, other), liveTerms, detail });
  assert.equal(v.ok, true);
  assert.deepEqual(asked.sort(), ['p-agy', 'p-claude', 'p-done', 'p-hermes', 'p-shell', 'p-work']);
  const by = Object.fromEntries(v.items.map((i) => [i.id, i]));
  assert.equal(by['p-gone'], undefined); // not a project – not in Active either

  // Claude: waits for an approval (with what e2 needs for Answer)
  assert.equal(by['p-claude'].state, 'waiting');
  assert.equal(by['p-claude'].stateText, 'waits for you');
  assert.deepEqual(by['p-claude'].waitingFor, { kind: 'approval', text: 'Bash: git push', count: 1, approvalKey: 'k1', requests: ['r1'] });
  assert.equal(by['p-claude'].lastUser, 'MARK1 fix login');
  assert.equal(by['p-claude'].lastAgent, 'Looking at the form.');
  assert.equal(by['p-claude'].lastTool.name, 'Edit');
  assert.match(by['p-claude'].brief, /Waits for your approval: Bash: git push/);
  assert.equal(by['p-claude'].ai.state, 'none');

  // Hermes asks a question (clarify)
  assert.equal(by['p-hermes'].state, 'waiting');
  assert.deepEqual(by['p-hermes'].waitingFor, { kind: 'question', text: 'Which database?' });
  assert.equal(by['p-hermes'].since, asked30, '248: since the question, not the last output');

  // Antigravity asleep for 3 days, its last answer asks → reply; End? is offered, nothing ends
  assert.equal(by['p-agy'].state, 'sleeping');
  assert.equal(by['p-agy'].stateText, 'asleep');
  assert.equal(by['p-agy'].waitingFor.kind, 'reply');
  assert.equal(by['p-agy'].lastAgent, 'Built it.');
  assert.equal(by['p-agy'].suggestEnd, true);
  assert.ok(Math.abs(Date.parse(by['p-agy'].since) - ago(3 * 24 * H)) < 5000);

  // shell: the screen, never a model
  assert.equal(by['p-shell'].state, 'idle');
  assert.deepEqual(by['p-shell'].screen, ['$ npm test', '# pass 12', '$']);
  assert.equal(by['p-shell'].ai.state, 'none');
  assert.match(by['p-shell'].brief, /Screen: \$/);
  assert.equal(by['p-shell'].suggestEnd, undefined);

  // the chat of the other project (read from its stream): no detail call needed
  const ch = by['chat:chat-1'];
  assert.equal(ch.type, 'chat');
  assert.equal(ch.lastUser, 'MARK7 rename the API');
  assert.equal(ch.lastAgent, 'Renamed `getUser` to `fetchUser` in 4 files.');
  assert.equal(ch.waitingFor, null);

  // the order: waiting first, then working, idle, asleep; the line
  // working, first look: nobody knows since when (no made-up time); the tool it runs now
  assert.equal(by['p-work'].state, 'working');
  assert.equal(by['p-work'].since, null);
  assert.match(by['p-work'].brief, /Now: Bash npm test/);
  // a finished turn nobody has seen (065, Active: waiting) that asks nothing
  assert.equal(by['p-done'].state, 'waiting');
  assert.deepEqual(by['p-done'].waitingFor, { kind: 'unseen', text: 'All 12 tests pass.' });
  assert.equal(by['p-done'].stateText, 'finished – not seen yet');
  assert.ok(Math.abs(Date.parse(by['p-done'].since) - ago(4 * 60_000)) < 5000);

  assert.deepEqual(v.items.map((i) => i.state), ['waiting', 'waiting', 'waiting', 'working', 'idle', 'idle', 'sleeping']);
  assert.match(v.line, /^1 working, 3 wait for you, 2 idle, 1 asleep$/);
  assert.deepEqual(v.counts, { working: 1, waiting: 3, idle: 2, sleeping: 1 });
  // seen again after a state change: since = when this process saw it change
  const v3 = await c.catchupView({ hub: hubOf(dir, other), liveTerms: liveTerms.map((x) => (x.id === 'p-work' ? { ...x, lastAt: ago(10 * 60_000) } : x)), detail });
  assert.equal(v3.items.find((i) => i.id === 'p-work').state, 'idle');
  assert.ok(Math.abs(Date.parse(v3.items.find((i) => i.id === 'p-work').since) - ago(10 * 60_000)) < 5000);
  assert.equal(c.catchupLine([]), 'No active sessions');
  assert.equal(c.catchupLine([{ state: 'idle', since: new Date(ago(2 * H)).toISOString() }, { state: 'working' }]), '1 working, 1 idle since 2 h');

  // a detail that fails / is missing (an older serve): the plain Active row, no crash
  const v2 = await c.catchupView({ hub: hubOf(dir), liveTerms, detail: async () => null });
  assert.equal(v2.items.find((i) => i.id === 'p-claude').state, 'working');
  assert.equal(v2.items.find((i) => i.id === 'p-claude').lastUser, null);
});

test('catchupAi: summary on request, cached by the transcript, again only after a change; a failure keeps the digest', async () => {
  c._resetCatchup();
  fs.rmSync(calls, { force: true });
  const dir = project();
  chatWith(dir, 'chat-a', [['MARK11 add search', 'Added the search box.']]);
  chatWith(dir, 'chat-b', [['MARK12 FAILME', 'It broke.']]);
  chatWith(dir, 'chat-c', [['MARK13 SLOWME', 'Thinking.']]);
  const deps = { hub: hubOf(dir), liveTerms: [] };
  let changed = 0;
  const go = async (ids) => c.startCatchupAi(await c.buildCatchup(deps), ids, { onDone: () => changed++ });
  // the answering calls get a generous limit: the fake model is a node process, which on a loaded machine (several
  // test files at once) can take longer than the short limit just to start – it would be killed as "not in time"
  process.env.CCS_CATCHUP_TIMEOUT_MS = '30000';
  const r = await go(['chat:chat-a', 'chat:chat-b', 'chat:nope', 42]);
  assert.equal(r.ok, true);
  assert.equal(r.ai['chat:chat-a'].state, 'running');
  assert.equal(r.ai['chat:nope'].state, 'none');
  assert.equal(Object.keys(r.ai).length, 3);

  const item = async (id) => (await c.catchupView(deps)).items.find((i) => i.id === id);
  const a = await until(async () => {
    const x = await item('chat:chat-a');
    return x.ai.state === 'ready' && x;
  });
  assert.equal(a.ai.text, 'Summary of MARK11.');
  const b = await until(async () => {
    const x = await item('chat:chat-b');
    return x.ai.state === 'failed' && x;
  });
  assert.match(b.ai.error, /model overloaded/);
  assert.equal(b.lastAgent, 'It broke.'); // the digest stays
  assert.ok(b.brief);
  // the slow one (hangs) is killed after its time limit – a short one, read when the call starts
  process.env.CCS_CATCHUP_TIMEOUT_MS = '1500';
  assert.equal((await go(['chat:chat-c'])).ai['chat:chat-c'].state, 'running');
  const s = await until(async () => {
    const x = await item('chat:chat-c');
    return x.ai.state === 'failed' && x;
  });
  assert.match(s.ai.error, /in time/);
  assert.ok(changed >= 3);

  // cached: asked again with nothing new → no new call
  const n = callLines().length;
  assert.equal(n, 3);
  assert.equal((await go(['chat:chat-a'])).ai['chat:chat-a'].state, 'ready');
  await new Promise((ok) => setTimeout(ok, 300));
  assert.equal(callLines().length, n);

  // the transcript moved on → stale (the old text kept), then a new call
  chatWith(dir, 'chat-a', [['MARK11 add search', 'Added the search box.'], ['MARK14 and filters', 'Filters added.']]);
  const st = await item('chat:chat-a');
  assert.equal(st.ai.state, 'stale');
  assert.equal(st.ai.text, 'Summary of MARK11.');
  process.env.CCS_CATCHUP_TIMEOUT_MS = '30000';
  await go(['chat:chat-a']);
  const a2 = await until(async () => {
    const x = await item('chat:chat-a');
    return x.ai.state === 'ready' && x;
  });
  assert.equal(a2.ai.text, 'Summary of MARK11,MARK14.');
  assert.equal(callLines().length, n + 1);
  process.env.CCS_CATCHUP_TIMEOUT_MS = '1500';
});

test('catchupAi: at most two model calls at once', async () => {
  c._resetCatchup();
  fs.rmSync(calls, { force: true });
  const dir = project();
  const ids = [];
  for (let i = 0; i < 4; i++) {
    chatWith(dir, `slow-${i}`, [[`MARK2${i} SLOWME`, 'x']]);
    ids.push(`chat:slow-${i}`);
  }
  process.env.CCS_CATCHUP_TIMEOUT_MS = '4000'; // the first two hang until then – the queued two cannot start before
  await c.startCatchupAi(await c.buildCatchup({ hub: hubOf(dir), liveTerms: [] }), ids);
  await until(() => callLines().length >= 2, 3500);
  await new Promise((ok) => setTimeout(ok, 400));
  assert.equal(callLines().length, 2); // two running (until their time limit), two queued
  process.env.CCS_CATCHUP_TIMEOUT_MS = '1500';
  await until(() => callLines().length === 4, 15000);
});

test('API: catchup / catchupAi over HTTP need the token and a same Origin like the rest', async () => {
  c._resetCatchup();
  const { startServer } = await import('../src/server/serve.js');
  const { Hub } = await import('../src/core/hub.js');
  const dir = project();
  registry.registerProject(dir, { approve: true });
  chatWith(dir, 'chat-web', [['MARK31 hello', 'Hello there.']]);
  const srv = await startServer({ hub: new Hub({ mode: 'serve', only: dir }), host: '127.0.0.1', port: 0, token: 'tok-071-abcdefghijkl' });
  try {
    const u = `http://127.0.0.1:${srv.port}`;
    const call = (name, args, headers = { Authorization: 'Bearer tok-071-abcdefghijkl' }) => fetch(`${u}/api/${name}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(args) }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));
    assert.equal((await call('catchup', [], {})).status, 401);
    assert.equal((await call('catchup', [], { Authorization: 'Bearer tok-071-abcdefghijkl', Origin: 'https://evil.example' })).status, 403);
    const v = (await call('catchup', [])).body.result;
    assert.equal(v.ok, true);
    const it = v.items.find((i) => i.id === 'chat:chat-web');
    assert.equal(it.lastAgent, 'Hello there.');
    const r = (await call('catchupAi', [['chat:chat-web']])).body.result;
    assert.equal(r.ai['chat:chat-web'].state, 'running');
    const done = await until(async () => {
      const x = (await call('catchup', [])).body.result.items.find((i) => i.id === 'chat:chat-web');
      return x.ai.state === 'ready' && x;
    });
    assert.equal(done.ai.text, 'Summary of MARK31.');
  } finally {
    await srv.close();
  }
});

test('termDetail: read from the host without attaching – messages, approvals, the screen of a shell, an agent with no transcript', async () => {
  const metas = { a: { agent: 'claude', dir: '/d' }, s: { agent: 'shell', dir: '/d' }, h: { agent: 'hermes', dir: '/d' } };
  const touched = [];
  const host = {
    terms: {
      meta: (id) => metas[id] || null,
      info: (id) => (metas[id] ? { agent: metas[id].agent } : null),
      tail: (id) => (id === 's' ? '$ make\r\nok\r\n$ ' : 'hermes tui \x1b[1mscreen\x1b[0m\r\n'),
      attach: () => touched.push('attach'),
      watch: () => touched.push('watch'),
    },
    messagesOf: async (id) => (id === 'a' ? { ok: true, source: 'claude', entries: [{ role: 'user', text: 'hi' }], approvalKey: 'k', approvals: [{ id: 'r', tool: 'Bash' }] } : { ok: true, source: 'text', reason: 'no state.db' }),
  };
  const [a, sh, h, gone] = await c.termDetails(host, ['a', 's', 'h', 'zz']);
  assert.deepEqual([a.source, a.entries.length, a.approvalKey, a.approvals[0].id, a.screen], ['claude', 1, 'k', 'r', undefined]);
  assert.deepEqual(sh.screen, ['$ make', 'ok', '$']);
  assert.equal(sh.entries, undefined);
  assert.deepEqual(h.screen, ['hermes tui screen']);
  assert.equal(gone.ok, false);
  assert.deepEqual(touched, []);
});
