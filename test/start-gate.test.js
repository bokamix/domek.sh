// 263: what is typed while a session starts – kept by the server until the program really reads its input, then typed in
// once, in order; never into a question (trust this folder, a permission, a list with "Enter to confirm"). The decision
// itself with injected times (longer than the old limit of 20 s without waiting for it), a fake PTY, and a real one with a
// slow login shell in front of a fake `claude`. Never a real agent, a temporary HOME.
import './_agy-home.js';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zb-start-')));
const fake = path.join(tmp, 'fake-claude.mjs');
fs.writeFileSync(
  fake,
  `#!/usr/bin/env node
import fs from 'node:fs';
const cfg = JSON.parse(fs.readFileSync(process.env.FAKE_CFG, 'utf8'));
const say = (t) => process.stdout.write(t);
let got = '';
const wait = (ms) => new Promise((ok) => setTimeout(ok, ms));
say('loading\\r\\n');
await wait(cfg.boot || 0);
if (cfg.exit != null) process.exit(cfg.exit);
let trust = !!cfg.trust;
process.stdin.setRawMode(true);
say('\\x1b[?2004h');
const ask = () => say('Do you trust the files in this folder?\\r\\n\\u276f 1. Yes, proceed\\r\\n  2. No, exit\\r\\nEnter to confirm \\u00b7 Esc to exit\\r\\n');
const prompt = () => say('Welcome ' + 'x'.repeat(420) + '\\r\\n> ');
trust ? ask() : prompt();
process.stdin.on('data', (b) => {
  const s = String(b);
  fs.appendFileSync(cfg.log, JSON.stringify([trust ? 'trust' : 'prompt', s]) + '\\n');
  if (trust && s.includes('\\r')) (trust = false), prompt();
});
`,
);
fs.chmodSync(fake, 0o755);
const sh = path.join(tmp, 'slowsh', 'bash'); // a login shell that prints something and then takes its time (nvm in ~/.zshrc)
fs.mkdirSync(path.dirname(sh));
fs.writeFileSync(sh, '#!/bin/bash\necho "Restored session"\n/bin/sleep 2.2\nwhile [ "$1" != "-c" ]; do shift; done\nshift 3\nexec "$@"\n');
fs.chmodSync(sh, 0o755);
const cfgFile = path.join(tmp, 'cfg.json');
Object.assign(process.env, { FAKE_CFG: cfgFile, CCS_CLAUDE_BIN: fake, CLAUDE_CONFIG_DIR: path.join(tmp, 'claude'), HERMES_HOME: path.join(tmp, 'hermes'), CCS_HOME: path.join(tmp, 'home'), HOME: tmp, CCS_NO_DISCOVERY: '1', CCS_SKILLS_DIR: path.join(tmp, 'skills'), SHELL: sh, PS1: '$ ' });

const { createTerminals, createTermHost, loadPty } = await import('../src/sessions/terminal.js');
const { judgeStart, pasteModeAfter, startQuestionOpen } = await import('../src/sessions/start-gate.js');
const { saveConfig } = await import('../src/core/config.js');
const { Hub } = await import('../src/core/hub.js');
const { registerProject } = await import('../src/core/registry.js');

const keep = setInterval(() => {}, 1000);
const closers = [];
after(async () => {
  for (const c of closers) await c();
  clearInterval(keep);
  await wait(300);
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});
const skip = loadPty() ? false : 'node-pty not available';
const wait = (ms) => new Promise((ok) => setTimeout(ok, ms));
async function until(fn, what, ms = 20000) {
  for (const end = Date.now() + ms; ; await wait(25)) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
  }
}

test('the decision: only a program that reads its input is ready, however long its start takes', () => {
  const at = (o) => judgeStart({ now: 60_000, t0: 0, outAt: 0, reads: false, readsAt: 0, up: false, shell: false, lineEdit: false, probe: { raw: false, own: false, ownAt: 0 }, ...o });
  // the login shell printed something and is quiet: before 263 that was "ready"
  assert.equal(at({ now: 15_000, outAt: 1000 }), 'wait');
  assert.equal(at({ now: 25_000, outAt: 1000 }), 'unsure', 'it may ask something itself: the terminal is shown, nothing goes in');
  assert.equal(at({ now: 25_000 }), 'wait', 'silent for longer than the old limit of 20 s');
  assert.equal(at({ now: 31_000 }), 'unsure', 'nothing printed at all: the terminal, not a cover for ever');
  assert.equal(at({ now: 121_000 }), 'late');
  // it reads: settled, or drawing without a pause
  assert.equal(at({ reads: true, readsAt: 59_000, outAt: 59_000 }), 'wait');
  assert.equal(at({ reads: true, readsAt: 58_000, outAt: 58_700 }), 'ready');
  assert.equal(at({ reads: true, readsAt: 53_000, outAt: 59_990 }), 'ready');
  assert.equal(at({ reads: true, readsAt: 56_000 }), 'ready', 'it reads and prints nothing');
  // a program that reads whole lines
  const own = { raw: false, own: true, ownAt: 50_000 };
  assert.equal(at({ probe: own, outAt: 54_000 }), 'plain');
  assert.equal(at({ probe: own, outAt: 58_000 }), 'wait');
  assert.equal(at({ probe: own, shell: true, lineEdit: true, outAt: 54_000 }), 'wait', 'zsh in its rc files');
  assert.equal(at({ probe: 'none', outAt: 58_000 }), 'ready', 'nothing to ask (Windows): quiet, as before');
  assert.equal(at({ probe: null, outAt: 58_000 }), 'wait', 'not asked yet');
});

test('bracketed paste and the questions of a start, read from the output', () => {
  assert.equal(pasteModeAfter(false, 'a\x1b[?1004h\x1b[?2004hb'), true);
  assert.equal(pasteModeAfter(true, '\x1b[?2004l'), false);
  assert.equal(pasteModeAfter(true, 'text'), true);
  for (const q of ['Do it?\n❯ 1. Yes\n  2. No\n\nEnter to confirm · Esc to cancel', 'New MCP server\n❯ [✔] files\nEnter to confirm', 'Login successful. Press Enter to continue…', 'update? [Y/n] ']) assert.equal(startQuestionOpen(q), true, q);
  for (const t of ['> fix 1. this 2. that\n? for shortcuts', 'press enter to continue the tour\nWelcome back\n>', 'Try "edit <file>"\n❯ ', `❯ 1. Yes\nEnter to confirm\n${'then the conversation went on '.repeat(8)}`]) assert.equal(startQuestionOpen(t), false, t);
});

/** createTerminals over a fake PTY: out(text) = the program prints; writes = what reached it. */
function fakeTerm(o = {}) {
  const writes = [];
  let on = () => {};
  let exit = () => {};
  const pty = { spawn: () => ({ pid: 1, write: (d) => writes.push(d), resize() {}, kill: () => exit({ exitCode: 0 }), onData: (f) => (on = f), onExit: (f) => (exit = f) }) };
  const terms = createTerminals(pty, { idleMs: () => 0, startTimes: { tickMs: 10, quietMs: 60, silentMs: 200, maxMs: 60_000, ...o.times } });
  const seen = [];
  const { id } = terms.openSession({ agent: 'claude', cwd: tmp, argv: ['claude'], kind: 'session', title: 't', holdInput: true }, {});
  const first = terms.attach(id, 'page', (ch, ...a) => ch === 'pty:ready' && seen.push(a[1]));
  closers.push(() => terms.killAll());
  return { terms, id, writes, seen, first, out: (t) => on(t), exit: (r) => exit(r) };
}
const last = (a) => a.at(-1);

test('kept while it starts, typed in once and in order; a key in the middle of it goes after the Enter', async () => {
  const f = fakeTerm();
  assert.equal(f.first.start.state, 'starting');
  assert.equal(f.terms.write(f.id, 'ab', 'page'), 'queued');
  f.terms.write(f.id, 'c', 'page');
  f.terms.write(f.id, '\r', 'page');
  await wait(100);
  assert.deepEqual(f.writes, []);
  f.out('\x1b[?2004h> ');
  await until(() => f.writes.length, 'the text');
  assert.equal(f.terms.write(f.id, 'x', 'page'), 'queued', 'typed between the text and its Enter');
  await until(() => last(f.seen)?.state === 'ready', 'ready');
  assert.deepEqual(f.writes, ['abc', '\r', 'x']);
  assert.deepEqual(last(f.seen), { state: 'ready', sure: true, paste: true });
  assert.equal(f.terms.attach(f.id, 'two', () => {}).start.state, 'ready', 'a page that comes later hears it from attach');
  f.terms.write(f.id, 'y', 'page');
  assert.equal(last(f.writes), 'y');
});

test('the terminal’s own answers and what is typed in it on purpose are not kept; the kept text still waits', async () => {
  const f = fakeTerm();
  f.terms.write(f.id, 'later', 'page');
  f.terms.write(f.id, '\x1b[?1;2c', 'page');
  f.terms.write(f.id, 'y', 'page', { now: true });
  assert.deepEqual(f.writes, ['\x1b[?1;2c', 'y']);
});

test('a silent program: the page hears "unsure" (the terminal shows), nothing goes in until it reads', async () => {
  const f = fakeTerm();
  f.terms.write(f.id, 'hello', 'page');
  await until(() => last(f.seen)?.state === 'unsure', 'unsure');
  assert.deepEqual(f.writes, []);
  f.out('\x1b[?2004h> ');
  await until(() => last(f.seen)?.state === 'ready', 'ready');
  assert.deepEqual(f.writes, ['hello']);
});

test('at the last limit the text goes in without its Enter', async () => {
  const f = fakeTerm({ times: { maxMs: 150 } });
  f.terms.write(f.id, 'hello', 'page');
  f.terms.write(f.id, '\r', 'page');
  await until(() => last(f.seen)?.state === 'ready', 'ready');
  assert.deepEqual(f.writes, ['hello']);
  assert.equal(last(f.seen).sure, false);
});

test('a question at the start holds it past every limit; answered in the terminal, the text goes to the prompt', async () => {
  const f = fakeTerm({ times: { maxMs: 150 } });
  f.terms.write(f.id, 'hello', 'page');
  f.terms.write(f.id, '\r', 'page');
  f.out('\x1b[?2004hUse this API key?\r\n❯ 1. Yes\r\n  2. No\r\nEnter to confirm · Esc to cancel');
  await until(() => last(f.seen)?.state === 'asks', 'asks');
  await wait(300);
  assert.deepEqual(f.writes, []);
  assert.equal(f.terms.write(f.id, 'a message', 'page', { msg: true }), 'queued', 'a message is no answer');
  f.terms.write(f.id, '\r', 'page');
  f.out('\x1b[2J> ');
  await until(() => last(f.seen)?.state === 'ready', 'ready');
  assert.deepEqual(f.writes, ['\r', 'hello', '\r', 'a message']);
});

test('it ends while it starts: the kept text goes nowhere and the page hears the exit', async () => {
  const f = fakeTerm();
  f.terms.write(f.id, 'hello', 'page');
  f.exit({ exitCode: 1 });
  await wait(150);
  assert.deepEqual(f.writes, []);
  assert.equal(f.terms.has(f.id), false);
});

/** A real PTY: the slow login shell above, then the fake claude. */
function realHost(cfg) {
  const log = path.join(tmp, `log-${Math.random().toString(36).slice(2)}.jsonl`);
  fs.writeFileSync(log, '');
  fs.writeFileSync(cfgFile, JSON.stringify({ log, ...cfg }));
  const dir = fs.mkdtempSync(path.join(tmp, 'p-'));
  saveConfig(dir, { schedules: [] });
  registerProject(dir, { approve: true });
  const hub = new Hub({ mode: 'serve' }).start();
  const host = createTermHost(loadPty(), hub, { idleMs: () => 0 });
  closers.push(() => (host.killAll(), hub.stop?.()));
  const seen = [];
  const exits = [];
  const got = () => fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const open = (kind = 'session', ref = 'claude') => host.open('page', (ch, ...a) => (ch === 'pty:ready' ? seen.push(a[1]) : ch === 'pty:exit' ? exits.push(a[1]) : 0), dir, kind, ref, { cols: 100, rows: 30 });
  return { host, open, seen, exits, got };
}

test('a login shell that prints and then takes its time: nothing goes in before claude reads; many lines and Polish letters arrive whole, once', { skip }, async () => {
  const h = realHost({ boot: 300 });
  const r = h.open();
  assert.equal(r.ok, true, r.error);
  assert.equal(r.start.state, 'starting');
  const paste = '\x1b[200~zażółć\rgęślą jaźń\x1b[201~';
  h.host.write('page', r.id, paste);
  h.host.write('page', r.id, '\r');
  await until(() => last(h.seen)?.state === 'ready', 'ready');
  await until(() => h.got().length >= 2, 'the text');
  await wait(200);
  assert.deepEqual(h.got().map((x) => x[0]), ['prompt', 'prompt']);
  assert.equal(h.got().map((x) => x[1]).join(''), `${paste}\r`);
});

test('the folder-trust question: kept text never answers it, the terminal does', { skip }, async () => {
  const h = realHost({ trust: true });
  const r = h.open();
  h.host.write('page', r.id, 'fix the readme');
  h.host.write('page', r.id, '\r');
  await until(() => last(h.seen)?.state === 'asks', 'asks');
  await wait(1500);
  assert.deepEqual(h.got(), []);
  h.host.write('page', r.id, '\r', true);
  await until(() => last(h.seen)?.state === 'ready', 'ready');
  await until(() => h.got().length >= 3, 'the text');
  assert.deepEqual(h.got(), [['trust', '\r'], ['prompt', 'fix the readme'], ['prompt', '\r']]);
});

test('claude ends while it starts: the exit comes, nothing was typed', { skip }, async () => {
  const h = realHost({ exit: 3 });
  const r = h.open();
  h.host.write('page', r.id, 'x');
  await until(() => h.exits.length, 'the exit');
  assert.equal(h.exits[0].exitCode, 3);
  assert.deepEqual(h.got(), []);
});

test('Shell: ready at its first prompt', { skip }, async () => {
  const h = realHost({});
  process.env.SHELL = '/bin/bash';
  const r = h.open('session', 'shell');
  process.env.SHELL = sh;
  assert.equal(r.ok, true, r.error);
  h.host.write('page', r.id, 'echo a$((1+1))b');
  h.host.write('page', r.id, '\r');
  await until(() => /a2b/.test(h.host.terms.tail(r.id)), 'the command ran');
  await until(() => last(h.seen)?.state === 'ready', 'ready');
});
