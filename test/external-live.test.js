// 219: Claude Code sessions open in a terminal outside domek.sh (src/sessions/external-live.js) – from Claude Code's
// own <config>/sessions/<pid>.json and a made-up process list. No claude is started; the live pids are `sleep`s.
import './_agy-home.js';
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-extlive-')));
Object.assign(process.env, { CCS_HOME: path.join(tmp, 'home'), CCS_NO_DISCOVERY: '1', CCS_NO_PTY: '1', CLAUDE_CONFIG_DIR: path.join(tmp, 'claude'), HERMES_HOME: path.join(tmp, 'hermes') });

const live = await import('../src/sessions/external-live.js');
const ext = await import('../src/sessions/external.js');
const data = await import('../src/appdata.js');
const { journalTimeline } = await import('../src/sessions/journal.js');
const { saveConfig } = await import('../src/core/config.js');
const { saveRun } = await import('../src/core/store.js');

const keep = setInterval(() => {}, 1000);
const kids = [];
const hosts = [];
after(() => {
  clearInterval(keep);
  for (const h of hosts) h.stop();
  for (const k of kids) k.kill('SIGKILL');
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const REG = live.claudeRegistryDir();
const HOUR = 3600e3;
const yesterday = Date.now() - 26 * HOUR;
/** A live process to stand for a claude (its pid only). */
function sleeper() {
  const k = spawn('sleep', ['600'], { stdio: 'ignore' });
  kids.push(k);
  return k;
}
function project() {
  const dir = fs.mkdtempSync(path.join(tmp, 'p-'));
  saveConfig(dir, { schedules: [] });
  return dir;
}
/** A conversation of the folder, last touched at mtime. */
function conversation(dir, { prompt = 'fix the login', mtime = yesterday, open = false, id = randomUUID() } = {}) {
  const folder = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', ext.encodeClaudeDir(dir));
  fs.mkdirSync(folder, { recursive: true });
  const at = new Date(mtime).toISOString();
  const lines = [{ type: 'user', cwd: dir, timestamp: at, isSidechain: false, entrypoint: 'cli', message: { role: 'user', content: prompt } }];
  if (!open) lines.push({ type: 'assistant', cwd: dir, timestamp: at, isSidechain: false, message: { role: 'assistant', model: 'claude-x', content: [{ type: 'text', text: 'Done.' }] } });
  const file = path.join(folder, `${id}.jsonl`);
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  fs.utimesSync(file, mtime / 1000, mtime / 1000);
  return id;
}
/** What Claude Code writes about itself. */
function register(pid, sessionId, extra = {}) {
  fs.mkdirSync(REG, { recursive: true });
  fs.writeFileSync(path.join(REG, `${pid}.json`), JSON.stringify({ pid, sessionId, cwd: '/x', startedAt: yesterday, kind: 'interactive', entrypoint: 'cli', status: 'idle', ...extra }));
}
const proc = (over = {}) => ({ ppid: 50, start: yesterday - 1000, tty: 'ttys004', cmd: 'claude', ...over });
const SHELLS = [[50, { ppid: 40, start: 0, tty: 'ttys004', cmd: '-zsh' }], [40, { ppid: 1, start: 0, tty: '??', cmd: '/Applications/iTerm.app/Contents/MacOS/iTerm2' }]];
const psOf = (procs) => async () => new Map([...SHELLS, ...procs]);
async function look(procs, opts = {}) {
  const h = live.startExternalLive({ everyMs: 1e6, ps: typeof procs === 'function' ? procs : psOf(procs), ...opts });
  hosts.push(h);
  await h.check();
  ext.clearExternalCache();
  return h;
}
const hubOf = (...dirs) => ({ dirs: () => dirs, engines: new Map(dirs.map((d) => [d, { projectDir: d, schedules: [] }])), isPending: () => false, pending: new Set() });
const active = (...dirs) => data.activeView(hubOf(...dirs), [], new Date());

beforeEach(() => {
  for (const h of hosts.splice(0)) h.stop();
  fs.rmSync(REG, { recursive: true, force: true });
});

test('idle since yesterday but open: live in the list, the view, Active’s external list – and not "working"', async () => {
  const dir = project();
  const id = conversation(dir);
  const ended = conversation(dir, { prompt: 'an ended one' });
  const k = sleeper();
  register(k.pid, id);
  await look([[k.pid, proc()]]);

  const rows = ext.listClaudeExternal(dir);
  const row = rows.find((x) => x.sessionId === id);
  assert.deepEqual([row.active, row.open, row.working], [true, true, false]);
  assert.equal(rows.find((x) => x.sessionId === ended).active, false, 'a closed conversation stays ended');
  const hist = data.withExternal ? data.withExternal(dir, [], new Date()) : null;
  if (hist) assert.deepEqual([hist.find((r) => r.sessionId === id)].map((r) => [r.active, r.open, r.working, r.status]), [[true, true, false, 'success']]);
  const v = ext.externalSession(dir, 'claude', id);
  assert.deepEqual([v.active, v.working], [true, false], 'taking it over still warns (active)');

  const a = active(dir);
  assert.deepEqual(a.external.map((x) => [x.type, x.dir, x.runId, x.sessionId, x.state, x.title]), [['ext', dir, `ext-claude-${id}`, id, 'idle', 'fix the login']]);
  assert.equal(a.external[0].startedAt, new Date(yesterday).toISOString());
  assert.deepEqual([a.active.length, a.inbox], [0, 0], 'never in Active itself (tabs, notch, notifications) nor the Inbox');
});

test('a turn cut off yesterday is not "working"; a busy one is', async () => {
  const dir = project();
  const id = conversation(dir, { open: true }); // the last message is the user's
  const k = sleeper();
  register(k.pid, id);
  const h = await look([[k.pid, proc()]]);
  assert.equal(ext.externalSession(dir, 'claude', id).working, false);
  register(k.pid, id, { status: 'busy' });
  await h.check();
  assert.equal(ext.externalSession(dir, 'claude', id).working, true);
  assert.equal(active(dir).external[0].state, 'working');
});

test('two in one folder, one closed one: exactly the conversations the files name – also after /clear', async () => {
  const dir = project();
  const [a, b] = [conversation(dir, { prompt: 'first' }), conversation(dir, { prompt: 'second' })];
  const newest = conversation(dir, { prompt: 'closed, but the newest file', mtime: Date.now() - HOUR });
  const [ka, kb] = [sleeper(), sleeper()];
  register(ka.pid, a);
  register(kb.pid, b);
  // the command line still names the conversation it was started with – it must not count
  const h = await look([[ka.pid, proc({ cmd: `claude --resume ${newest}` })], [kb.pid, proc()]]);
  const openIds = () => (ext.clearExternalCache(), ext.listClaudeExternal(dir).filter((x) => x.active).map((x) => x.sessionId).sort());
  assert.deepEqual(openIds(), [a, b].sort());
  const c = conversation(dir, { prompt: 'after /clear' });
  register(ka.pid, c);
  await h.check();
  assert.deepEqual(openIds(), [b, c].sort(), 'the cleared conversation is over');
  register(ka.pid, randomUUID()); // cleared again, nothing written yet: no conversation to show
  await h.check();
  assert.deepEqual(openIds(), [b]);
  assert.deepEqual((ext.clearExternalCache(), active(dir).external.map((x) => x.sessionId)), [b]);
});

test('closed: gone at once, without waiting for the next look; a crash’s leftover file and a reused pid count for nothing', async () => {
  const dir = project();
  const id = conversation(dir);
  const k = sleeper();
  register(k.pid, id);
  await look([[k.pid, proc()]]);
  assert.equal(live.openOutside().length, 1);
  const gone = new Promise((ok) => k.once('exit', ok));
  k.kill('SIGKILL');
  await gone;
  assert.equal(live.openOutside().length, 0);
  assert.equal(ext.externalSession(dir, 'claude', id).active, false);

  const other = sleeper(); // the pid lives, but this process started long after the file was written
  register(other.pid, id);
  await look([[other.pid, proc({ start: Date.now() - 60_000, cmd: 'claude' })]]);
  assert.equal(live.openOutside().length, 0);
  assert.ok(fs.existsSync(path.join(REG, `${k.pid}.json`)), 'Claude Code’s files are never removed');
});

test('left out: domek.sh’s own PTYs, app, TUI and orphans, claude -p, other apps, no terminal', async () => {
  const entry = { pid: 100, startedAt: yesterday };
  const under = (cmd, over = {}) => live.isOutside(entry, new Map([...SHELLS, [100, proc({ ppid: 60, ...over })], [60, { ppid: 1, start: 0, tty: '??', cmd }]]));
  assert.equal(under('-zsh'), true);
  assert.equal(under('tmux new -s work -c /Users/a/cc-scheduler'), true, 'a folder with our name is not us');
  for (const cmd of [
    '/usr/local/bin/node /Users/a/.domek/app/bin/domek.js serve --quiet --port 7790',
    'node /opt/homebrew/bin/domek serve',
    'domek',
    'node /Users/a/x/bin/zenoblue.js daemon',
    '/Users/a/.domek/desktop-app/domek.sh.app/Contents/MacOS/domek.sh /Users/a/.domek/app/desktop',
    '/x/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron /Users/a/code/desktop',
  ]) assert.equal(under(cmd), false, cmd);
  assert.equal(live.isOutside(entry, new Map([[100, proc({ ppid: 60 })], [60, { ppid: 1, cmd: 'node' }]]), 60), false, 'this very process');
  assert.equal(under('-zsh', { cmd: 'claude --resume x --settings /Users/a/.domek/approvals/t-1/settings.json' }), false, 'its host was killed');
  assert.equal(under('-zsh', { tty: '??' }), false);
  assert.equal(under('-zsh', { tty: '?' }), false);
  assert.equal(under('-zsh', { cmd: 'vim notes' }), false);

  const dir = project();
  const ks = [sleeper(), sleeper(), sleeper()];
  register(ks[0].pid, conversation(dir), { entrypoint: 'sdk-cli' });
  register(ks[1].pid, conversation(dir), { entrypoint: 'claude-vscode' });
  register(ks[2].pid, conversation(dir), { kind: 'bg' });
  await look(ks.map((k) => [k.pid, proc()]));
  assert.equal(live.openOutside().length, 0);
});

test('a conversation domek.sh has in its history (taken over) is not listed twice', async () => {
  const dir = project();
  const id = conversation(dir);
  const k = sleeper();
  register(k.pid, id);
  await look([[k.pid, proc()]]);
  assert.equal(active(dir).external.length, 1);
  saveRun(dir, { id: '20261201-100000-chat', kind: 'session', mode: 'chat', agent: 'claude', name: 'x', prompt: 'x', sessionId: id, resumedFrom: id, startedAt: new Date().toISOString(), status: 'success', chat: { open: true } });
  assert.equal(active(dir).external.length, 0);
});

test('no ps, a ps that fails or hangs, Windows: as before – only the two minutes count', async () => {
  const dir = project();
  const id = conversation(dir);
  const fresh = conversation(dir, { mtime: Date.now() });
  const k = sleeper();
  register(k.pid, id);
  const act = () => (ext.clearExternalCache(), Object.fromEntries(ext.listClaudeExternal(dir).map((x) => [x.sessionId, x.active])));
  let calls = 0;
  const h = await look(async () => (calls++, null));
  assert.deepEqual(act(), { [id]: false, [fresh]: true });
  await h.check();
  assert.equal(calls, 1, 'a failed ps is not asked again at once');
  h.stop();

  assert.equal(await live.psList({ bin: path.join(tmp, 'no-such-ps') }), null);
  const slow = path.join(tmp, 'slow-ps');
  fs.writeFileSync(slow, '#!/bin/sh\nexec sleep 30\n');
  fs.chmodSync(slow, 0o755);
  const t = Date.now();
  let ticks = 0;
  const beat = setInterval(() => ticks++, 10);
  assert.equal(await live.psList({ bin: slow, timeout: 300 }), null);
  clearInterval(beat);
  assert.ok(Date.now() - t < 5000);
  assert.ok(ticks > 5, 'the event loop runs on while ps works');

  await look([[k.pid, proc()]], { platform: 'win32' });
  assert.deepEqual(act(), { [id]: false, [fresh]: true });
});

test('ps is asked once for the same processes; onChange only when something moved', async () => {
  const dir = project();
  const id = conversation(dir);
  const k = sleeper();
  register(k.pid, id);
  let calls = 0;
  let changes = 0;
  const h = await look(async () => (calls++, psOf([[k.pid, proc()]])()), { onChange: () => changes++ });
  await h.check();
  await h.check();
  assert.deepEqual([calls, changes], [1, 1]);
  fs.writeFileSync(path.join(REG, `${k.pid}.json`), '{"pid":'); // read in the middle of a write
  await h.check();
  assert.deepEqual([live.openOutside().length, changes], [1, 1]);
  register(k.pid, id, { status: 'busy' });
  await h.check();
  assert.deepEqual([calls, changes], [1, 2]);
});

test('a temporary domek home without its own Claude folder never looks at the real ~/.claude', async () => {
  const was = process.env.CLAUDE_CONFIG_DIR;
  delete process.env.CLAUDE_CONFIG_DIR;
  try {
    let changes = 0;
    const h = live.startExternalLive({ everyMs: 1e6, onChange: () => changes++ });
    await h.check();
    assert.deepEqual([live.openOutside().length, changes], [0, 0]);
    h.stop();
  } finally {
    process.env.CLAUDE_CONFIG_DIR = was;
  }
});

test('parsePs: macOS and Linux lines; the real ps of this machine answers', async () => {
  const m = live.parsePs('  44959 44748 Tue Dec 15 08:37:08 2026     ttys001  claude --resume x\n      1     0 Wed Dec  2 00:00:01 2026 ?        /sbin/init splash\n');
  assert.deepEqual(m.get(44959), { ppid: 44748, start: Date.UTC(2026, 11, 15, 8, 37, 8), tty: 'ttys001', cmd: 'claude --resume x' });
  assert.deepEqual([m.get(1).tty, m.get(1).cmd], ['?', '/sbin/init splash']);
  const rows = await live.psList();
  const me = rows?.get(process.pid);
  assert.ok(me, 'this process is in the list');
  assert.ok(Math.abs(me.start - (Date.now() - process.uptime() * 1000)) < 5000, 'its start in UTC');
});

test('Timeline: the live flag of an open session – in "Now" and in an entry written yesterday – follows at once', async () => {
  const dir = project();
  const id = conversation(dir);
  const k = sleeper();
  register(k.pid, id);
  const h = await look([[k.pid, proc()]]);
  const flag = (d) => d.sessions.find((s) => s.sessionId === id)?.live;
  assert.equal(flag(journalTimeline(dir).now.detail), true);
  fs.rmSync(path.join(REG, `${k.pid}.json`));
  await h.check();
  assert.equal(flag(journalTimeline(dir).now.detail), false, 'not kept for the minute "Now" is cached');

  fs.mkdirSync(path.join(dir, '.domek'), { recursive: true });
  fs.appendFileSync(path.join(dir, '.domek', 'journal.jsonl'), JSON.stringify({ id: 'e1', at: new Date(yesterday + HOUR).toISOString(), from: new Date(yesterday - HOUR).toISOString(), to: new Date(yesterday + HOUR).toISOString(), title: 'Login', summary: 's', points: [], sources: { sessions: [{ ref: `ext-claude-${id}`, kind: 'external', agent: 'claude', sessionId: id, title: 'fix the login' }], runs: [], commits: [] } }) + '\n');
  assert.equal(flag(journalTimeline(dir).entries[0].detail), false);
  register(k.pid, id);
  await h.check();
  assert.equal(flag(journalTimeline(dir).entries[0].detail), true);
});
