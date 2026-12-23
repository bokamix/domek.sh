// Project journal (048) with a fake `claude` (CCS_CLAUDE_BIN) – no real calls. The fake writes what it got on stdin to
// a capture file and answers with the MARK… words it found, so a test sees exactly what the model was given.
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { projectDataPath as dataPathOf } from '../src/core/migrate.js'; // the data folder may be in ~/.domek/projects/

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-journal-')));
const fake = path.join(tmp, 'fake-claude.mjs');
fs.writeFileSync(
  fake,
  `#!/usr/bin/env node
import fs from 'node:fs';
let input = '';
process.stdin.on('data', (d) => (input += d));
process.stdin.on('end', () => {
  if (!process.argv.includes('--json-schema') || !process.argv.includes('--no-session-persistence')) process.exit(3);
  fs.writeFileSync(process.cwd() + '/last-input.txt', input);
  fs.writeFileSync(process.cwd() + '/last-argv.json', JSON.stringify(process.argv.slice(2)));
  if (input.includes('ODDANSWER')) {
    const given = JSON.parse(fs.readFileSync(process.cwd() + '/answer.json', 'utf8'));
    return void console.log(JSON.stringify({ type: 'result', subtype: 'success', structured_output: given }));
  }
  if (input.includes('FAILME')) {
    console.error('model overloaded');
    process.exit(1);
  }
  const marks = [...new Set((input.split('CONVERSATIONS')[1] || '').match(/MARK\\d+/g) || [])].sort();
  console.log(JSON.stringify({ type: 'result', subtype: 'success', total_cost_usd: 0.003, structured_output: { title: 'Worked on ' + marks.join(','), summary: 'marks: ' + marks.join(','), points: marks } }));
});
`,
);
fs.chmodSync(fake, 0o755);
process.env.CCS_CLAUDE_BIN = fake;
process.env.CCS_HOME = path.join(tmp, 'home');
process.env.CCS_NO_DISCOVERY = '1';
process.env.CLAUDE_CONFIG_DIR = path.join(tmp, 'claude'); // no real ~/.claude sessions
process.env.HERMES_HOME = path.join(tmp, 'hermes');

const { journalTick, readJournal, readJournalState, requestJournal, journalView, _resetJournalThrottle, lastJournalEntry } = await import('../src/sessions/journal.js');
const { saveConfig } = await import('../src/core/config.js');
const { saveRun, runFile, dataDir } = await import('../src/core/store.js');
const { Engine } = await import('../src/core/engine.js');
const { approveProject } = await import('../src/core/registry.js');

const keep = setInterval(() => {}, 1000); // the fake claude is detached (unref) – hold the event loop
after(() => clearInterval(keep));

function project(extra = {}) {
  const dir = fs.mkdtempSync(path.join(tmp, 'p-'));
  saveConfig(dir, { schedules: [], ...extra });
  dataDir(dir);
  return dir;
}
const ago = (min) => new Date(Date.now() - min * 60000).toISOString();
function session(dir, id, text, { min = 30, agent = 'claude', status = 'success' } = {}) {
  saveRun(dir, { id, kind: 'session', trigger: 'custom', agent, name: `session ${id}`, startedAt: ago(min + 5), finishedAt: status === 'running' ? undefined : ago(min), status, recap: { state: 'done', summary: text, steps: [], files: [], todo: [] } });
}
function automation(dir, id, result, min = 20) {
  saveRun(dir, { id, scheduleId: 'daily', name: 'Daily report', trigger: 'schedule', startedAt: ago(min + 2), finishedAt: ago(min), status: 'success', result });
}
const input = (dir) => fs.readFileSync(path.join(dir, 'last-input.txt'), 'utf8');

/** Ticks until the job is no longer running → the final action. */
async function settle(dir, opts = {}) {
  for (let i = 0; i < 200; i++) {
    const r = journalTick(dir, opts);
    if (r.action !== 'running') return r.action;
    await new Promise((ok) => setTimeout(ok, 25));
  }
  throw new Error('journal job never finished');
}

test('the first entry covers the history; the second only what is new since its marker', async () => {
  _resetJournalThrottle();
  const dir = project();
  session(dir, 's1', 'MARK1 fixed the login bug');
  automation(dir, 'r1', 'MARK2 report written');
  assert.equal(journalTick(dir).action, 'started');
  assert.equal(await settle(dir), 'added');
  let j = readJournal(dir);
  assert.equal(j.length, 1);
  assert.equal(j[0].summary, 'marks: MARK1,MARK2');
  assert.deepEqual(j[0].points, ['MARK1', 'MARK2']);
  assert.equal(j[0].from, null);
  assert.equal(j[0].counts.sessions, 1);
  assert.equal(j[0].counts.runs, 1);
  assert.equal(j[0].sources.runs[0].ref, 'r1');
  assert.equal(j[0].sources.sessions[0].ref, 's1');
  assert.equal(j[0].costUsd, 0.003);

  // something new after the marker
  session(dir, 's2', 'MARK3 added tests', { min: -1 }); // finished "in a minute" = after the marker
  assert.equal(journalTick(dir, { force: true, now: new Date(Date.now() + 2 * 60000) }).action, 'started');
  assert.equal(await settle(dir), 'added');
  j = readJournal(dir);
  assert.equal(j.length, 2);
  assert.equal(j[1].summary, 'marks: MARK3');
  assert.equal(j[1].from, j[0].to);
  assert.match(input(dir), /PREVIOUS JOURNAL ENTRY/);
  assert.equal(lastJournalEntry(dir).id, j[1].id);
  const v = journalView(dir);
  assert.equal(v.entries[0].id, j[1].id); // newest first
  assert.equal(v.running, false);
});

test('no entry without new content', async () => {
  _resetJournalThrottle();
  const dir = project();
  assert.equal(journalTick(dir, { force: true }).action, 'nothing');
  session(dir, 's1', 'MARK1 x');
  assert.equal(journalTick(dir, { force: true }).action, 'started');
  assert.equal(await settle(dir), 'added');
  assert.equal(journalTick(dir, { force: true, now: new Date(Date.now() + 60000) }).action, 'nothing');
  assert.equal(readJournal(dir).length, 1);
});

test('the interval: no new entry before it has passed, one after', async () => {
  _resetJournalThrottle();
  const dir = project();
  const H = 3600 * 1000;
  session(dir, 's1', 'MARK1 x');
  const t0 = Date.now();
  assert.equal(journalTick(dir, { intervalMs: 3 * H, now: new Date(t0) }).action, 'started');
  assert.equal(await settle(dir, { now: new Date(t0) }), 'added');
  session(dir, 's2', 'MARK2 y', { min: -5 });
  _resetJournalThrottle();
  assert.equal(journalTick(dir, { intervalMs: 3 * H, now: new Date(t0 + 1 * H) }).action, 'wait');
  assert.equal(journalTick(dir, { intervalMs: 3 * H, now: new Date(t0 + 2.9 * H) }).action, 'wait');
  assert.equal(journalTick(dir, { intervalMs: 0, now: new Date(t0 + 5 * H) }).action, 'off');
  assert.equal(journalTick(dir, { intervalMs: 3 * H, now: new Date(t0 + 3.1 * H) }).action, 'started');
  assert.equal(await settle(dir), 'added');
  assert.equal(readJournal(dir)[1].summary, 'marks: MARK2');
});

test('a failed model call writes no entry, keeps the marker and does not retry every tick', async () => {
  _resetJournalThrottle();
  const dir = project();
  session(dir, 's1', 'MARK1 FAILME');
  const t0 = Date.now();
  assert.equal(journalTick(dir, { now: new Date(t0) }).action, 'started');
  assert.equal(await settle(dir, { now: new Date(t0) }), 'failed');
  assert.equal(readJournal(dir).length, 0);
  const st = readJournalState(dir);
  assert.match(st.lastError.message, /could not write the entry/);
  assert.equal(st.job, null);
  _resetJournalThrottle();
  assert.equal(journalTick(dir, { now: new Date(t0 + 60000) }).action, 'wait'); // the interval counts from the attempt
  // fixed: the next attempt covers everything since the (unchanged) marker
  session(dir, 's1', 'MARK1 fine now');
  assert.equal(journalTick(dir, { force: true }).action, 'started');
  assert.equal(await settle(dir), 'added');
  assert.equal(readJournal(dir)[0].summary, 'marks: MARK1');
  assert.equal(readJournalState(dir).lastError, null);
});

test('work still going on waits for a quiet moment; an entry is never appended twice', async () => {
  _resetJournalThrottle();
  const dir = project();
  session(dir, 's1', 'MARK1 x', { min: 2 }); // ended 2 minutes ago
  const r = journalTick(dir);
  assert.equal(r.action, 'wait');
  assert.equal(r.quiet, true);
  _resetJournalThrottle();
  assert.equal(journalTick(dir, { now: new Date(Date.now() + 15 * 60000) }).action, 'started'); // quiet now
  // the same job finalized twice (e.g. the state save was lost after the append): one entry
  const st = readJournalState(dir);
  assert.equal(await settle(dir), 'added');
  fs.writeFileSync(path.join(dataPathOf(dir), 'journal-state.json'), JSON.stringify(st));
  assert.equal(journalTick(dir).action, 'added');
  assert.equal(readJournal(dir).length, 1);
});

test('shell terminals are listed but their content never reaches the model; a live session is included', async () => {
  _resetJournalThrottle();
  const dir = project();
  saveRun(dir, { id: 'sh1', kind: 'session', trigger: 'custom', agent: 'shell', name: 'zsh', startedAt: ago(10), finishedAt: ago(5), status: 'success', recap: { state: 'done', summary: 'Shell session – not summarized', skipped: true, steps: [], files: [], todo: [] } });
  fs.writeFileSync(runFile(dir, 'sh1', 'jsonl'), JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'SECRET-TOKEN' }] } }) + '\n');
  // a chat started long ago, still open, with a new message in its stream (only the stream file moved)
  saveRun(dir, { id: 'c1', kind: 'session', mode: 'chat', trigger: 'custom', agent: 'claude', name: 'long chat', startedAt: ago(60 * 24 * 3), status: 'running', chat: { open: true } });
  fs.writeFileSync(runFile(dir, 'c1', 'jsonl'), [
    { type: 'user', ccsPrompt: true, message: { content: [{ type: 'text', text: 'MARK7 please refactor' }] } },
    { type: 'assistant', message: { content: [{ type: 'text', text: 'MARK8 refactored' }] } },
  ].map((e) => JSON.stringify(e)).join('\n') + '\n');
  assert.equal(journalTick(dir, { force: true }).action, 'started');
  assert.equal(await settle(dir), 'added');
  const txt = input(dir);
  assert.doesNotMatch(txt, /SECRET-TOKEN/);
  assert.match(txt, /shell terminal – its content is not shared/);
  assert.match(txt, /USER: MARK7 please refactor/);
  assert.match(txt, /AGENT: MARK8 refactored/);
});

test('git commits since the marker are part of the material', async () => {
  _resetJournalThrottle();
  const dir = project();
  const git = (...a) => {
    const r = spawn('git', a, { cwd: dir, stdio: 'ignore', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } });
    return new Promise((ok) => r.on('exit', ok));
  };
  await git('init', '-q');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'a');
  await git('add', 'a.txt');
  await git('commit', '-q', '-m', 'MARK9 first commit');
  assert.equal(journalTick(dir, { force: true }).action, 'started');
  assert.equal(await settle(dir), 'added');
  const j = readJournal(dir);
  assert.equal(j[0].summary, 'marks: MARK9');
  assert.equal(j[0].sources.commits[0].subject, 'MARK9 first commit');
});

test('Engine: only the lock owner writes the journal; "journal": false turns it off; Update now from another process is queued', async () => {
  _resetJournalThrottle();
  const dir = project();
  approveProject(dir);
  session(dir, 's1', 'MARK1 x');
  // another live process holds the project's lock
  const other = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
  try {
    fs.writeFileSync(path.join(dataPathOf(dir), 'lock'), JSON.stringify({ pid: other.pid, mode: 'daemon', since: new Date().toISOString(), heartbeat: new Date().toISOString() }));
    const e = new Engine(dir, { mode: 'test' });
    e.tick();
    assert.equal(e.isOwner, false);
    assert.equal(readJournalState(dir).job, undefined);
    assert.equal(readJournal(dir).length, 0);
    requestJournal(dir); // "Update now" in a page of a process without the lock
    assert.equal(journalView(dir).running, true); // shown as being written
    e.tick();
    assert.equal(fs.existsSync(path.join(dataPathOf(dir), 'journal.request')), true); // still waiting for the owner
  } finally {
    other.kill();
  }
  await new Promise((ok) => other.on('exit', ok));
  const e = new Engine(dir, { mode: 'test' });
  e.tick(); // the owner now: takes the request
  assert.equal(e.isOwner, true);
  assert.equal(fs.existsSync(path.join(dataPathOf(dir), 'journal.request')), false);
  for (let i = 0; i < 200 && readJournal(dir).length === 0; i++) {
    await new Promise((ok) => setTimeout(ok, 25));
    e.journalStep();
  }
  assert.equal(readJournal(dir).length, 1);
  e.stop();

  // turned off in domek.json: nothing, even when asked
  const off = project({ journal: false });
  approveProject(off);
  session(off, 's1', 'MARK1 x');
  const e2 = new Engine(off, { mode: 'test' });
  e2.tick();
  assert.equal(e2.journalStep(new Date(), { force: true }).action, 'off');
  assert.equal(readJournal(off).length, 0);
  e2.stop();
});

// the project view groups an entry's sources – automation ×N, readable session titles (no "Custom session:")
test('sourceGroups: runs grouped by automation, session titles cleaned', async () => {
  const { sourceGroups, sourceTitle } = await import('../src/sessions/journal.js');
  const runs = Array.from({ length: 12 }, (_, i) => ({ ref: `a${i}`, name: 'npm audit', status: i === 3 ? 'error' : 'success' }));
  const g = sourceGroups(
    {
      runs: [...runs, { ref: 'b1', name: 'Daily summary', status: 'success' }, { ref: 'a12', name: 'npm audit', status: 'interrupted' }],
      sessions: [
        { ref: 's1', kind: 'session', agent: 'claude', title: 'Custom session: fix login' },
        { ref: 's2', kind: 'session', agent: 'claude', title: 'Custom session' },
        { ref: 's3', kind: 'session', agent: 'claude', title: 'Custom session: old name' },
        { ref: 'ext-hermes-x', kind: 'external', agent: 'hermes', sessionId: 'x', title: '' },
      ],
      commits: [{ hash: 'abc', subject: 'one' }],
    },
    new Map([['s3', { id: 's3', kind: 'session', name: 'Release notes', nameLocked: true }]]),
  );
  assert.deepEqual(g.runs.map((x) => [x.name, x.count, x.failed, x.ref]), [['npm audit', 13, 2, 'a0'], ['Daily summary', 1, 0, 'b1']]);
  assert.equal(g.runs[0].refs.length, 13);
  assert.equal(g.runs[0].failRef, 'a3');
  assert.equal(g.runs[1].failRef, undefined);
  assert.deepEqual(g.sessions.map((x) => x.title), ['fix login', 'Session', 'Release notes', 'Hermes session']);
  assert.equal(g.sessions[3].sessionId, 'x');
  assert.equal(g.commits.length, 1);
  assert.deepEqual(sourceGroups(null), { runs: [], sessions: [], commits: [] });
  assert.equal(sourceTitle({ title: 'Custom session: shell' }), 'shell');
});

test('242: the journal input is redacted like every summary; its call is in the summaries ledger', async () => {
  _resetJournalThrottle();
  const dir = project();
  session(dir, 's61', 'MARK61 deploy with API_TOKEN=supersecretjournalvalue');
  assert.equal(journalTick(dir).action, 'started');
  assert.equal(await settle(dir), 'added');
  const txt = input(dir);
  assert.match(txt, /MARK61/);
  assert.doesNotMatch(txt, /supersecretjournalvalue/);
});

const M = await import('../src/notify/summaries.js');
/** The journal's line of the summaries' ledger on a day. */
const ledger = (t) => ({ calls: 0, usd: 0, ...(M.readLedger().days[new Date(t).toISOString().slice(0, 10)]?.journal || {}) });
const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} ≈ ${b}`);

test('242 e2: the shared prompt with the journal TASK; the saved entry keeps its shape; one call and its cost in the ledger', async () => {
  _resetJournalThrottle();
  const dir = project();
  session(dir, 's1', 'MARK1 fixed the login');
  const now = new Date();
  const before = ledger(now);
  assert.equal(journalTick(dir, { now }).action, 'started');
  assert.equal(ledger(now).calls, before.calls + 1, 'counted before the call');
  assert.equal(await settle(dir, { now }), 'added');
  const after1 = ledger(now);
  assert.equal(after1.calls, before.calls + 1);
  near(after1.usd - before.usd, 0.003);
  const argv = JSON.parse(fs.readFileSync(path.join(dir, 'last-argv.json'), 'utf8'));
  const arg = (k) => argv[argv.indexOf(k) + 1];
  assert.equal(arg('--system-prompt'), M.SUMMARY_SYSTEM);
  assert.equal(arg('--model'), 'haiku');
  assert.equal(arg('--max-budget-usd'), '0.10');
  assert.deepEqual(JSON.parse(arg('--json-schema')).required, ['title', 'summary', 'points']);
  assert.ok(input(dir).startsWith(`${M.TASKS.journal}\nProject: `));
  const e = readJournal(dir)[0];
  assert.deepEqual(Object.keys(e), ['id', 'at', 'from', 'to', 'title', 'summary', 'points', 'sources', 'counts', 'agent', 'model', 'costUsd']);
  assert.equal(e.title, 'Worked on MARK1');
});

test('242 e2: a failed call counts too (its whole cap); no Claude Code → an error, no entry, nothing counted', async () => {
  _resetJournalThrottle();
  const dir = project();
  session(dir, 's1', 'MARK1 FAILME');
  const now = new Date();
  let before = ledger(now);
  assert.equal(journalTick(dir, { now }).action, 'started');
  assert.equal(await settle(dir, { now }), 'failed');
  assert.equal(ledger(now).calls, before.calls + 1);
  near(ledger(now).usd - before.usd, 0.1);

  before = ledger(now);
  assert.equal(journalTick(dir, { now, force: true, command: path.join(tmp, 'nowhere') }).action, 'failed');
  assert.match(readJournalState(dir).lastError.message, /was not found/);
  assert.equal(readJournal(dir).length, 0);
  assert.deepEqual(ledger(now), before);
});

test('242 e2: odd answers – only a title, the shared prompt\'s other fields, a long summary, nothing usable', async () => {
  const write = async (answer) => {
    _resetJournalThrottle();
    const dir = project();
    session(dir, 's1', 'ODDANSWER');
    fs.writeFileSync(path.join(dir, 'answer.json'), JSON.stringify(answer));
    assert.equal(journalTick(dir).action, 'started');
    const action = await settle(dir);
    return { action, e: readJournal(dir)[0], err: readJournalState(dir).lastError };
  };
  let r = await write({ title: 'Only a title', summary: '', points: [] });
  assert.deepEqual([r.action, r.e.title, r.e.summary, r.e.points], ['added', 'Only a title', '', []]);
  r = await write({ did: 'Added CSV export.', stopped: 'Tests pass.' });
  assert.deepEqual([r.action, r.e.title, r.e.summary], ['added', 'Added CSV export. Tests pass.', 'Added CSV export. Tests pass.']);
  const long = 'word '.repeat(300).trim();
  r = await write({ title: 'Long', summary: long, points: [] });
  assert.equal(r.e.summary, long, 'not cut to a card\'s length');
  r = await write({ title: ' ', summary: '', points: ['x'] });
  assert.equal(r.action, 'failed');
  assert.equal(r.e, undefined);
  assert.match(r.err.message, /the answer had no summary/);
});

test('242 e2: entries written before stay readable, next to a new one', async () => {
  _resetJournalThrottle();
  const dir = project();
  const old = { id: 'j-old', at: ago(600), from: null, to: ago(600), title: 'Old entry', summary: 'Two\nlines.', points: ['p'], sources: { sessions: [], runs: [], commits: [{ hash: 'abc1234', subject: 'one' }] }, counts: { sessions: 0, runs: 0, commits: 1 }, model: 'haiku', costUsd: 0.01 };
  fs.writeFileSync(path.join(dataPathOf(dir), 'journal.jsonl'), JSON.stringify(old) + '\n');
  session(dir, 's1', 'MARK5 new work');
  assert.equal(journalTick(dir).action, 'started');
  assert.equal(await settle(dir), 'added');
  assert.match(input(dir), /PREVIOUS JOURNAL ENTRY[^\n]*\nOld entry: Two/);
  assert.deepEqual(readJournal(dir)[0], old);
  const { journalTimeline } = await import('../src/sessions/journal.js');
  const t = journalTimeline(dir, { withNow: false });
  assert.deepEqual(t.entries.map((e) => [e.title, e.agent]), [['Worked on MARK5', 'claude'], ['Old entry', 'claude']]);
  assert.equal(t.entries[1].detail.commits[0].subject, 'one');
});
