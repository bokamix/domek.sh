// 069 J: the automation's view (stats), "Not a problem" on a verifier remark (kept, the same remark does not come back),
// Fix with Claude from one run (its error first in the prompt), and the app's "task" window. Fake `claude` only,
// temporary CCS_HOME – never the real ~/.domek.
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readRendererApp } from './_renderer-src.js';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-taskview-')));
const fake = path.join(tmp, 'fake-claude.mjs');
fs.writeFileSync(fake, '#!/usr/bin/env node\nconsole.log(JSON.stringify({ type: "result", subtype: "success", result: "ok" }));\n');
fs.chmodSync(fake, 0o755);
process.env.CCS_CLAUDE_BIN = fake;
process.env.CCS_HOME = path.join(tmp, 'home');
process.env.CCS_NO_DISCOVERY = '1';
process.env.CLAUDE_CONFIG_DIR = path.join(tmp, 'claude-config');
process.env.HERMES_HOME = path.join(tmp, 'hermes-home');
process.env.CCS_SKILLS_DIR = path.join(tmp, 'skills');

const { Engine } = await import('../src/core/engine.js');
const { Hub } = await import('../src/core/hub.js');
const { saveConfig } = await import('../src/core/config.js');
const { saveRun, listRuns, runFile, loadAcceptedNotes, finalizeVerify } = await import('../src/core/store.js');
const { registerProject } = await import('../src/core/registry.js');
const { buildVerifyInput } = await import('../src/sessions/verify.js');
const { projectView, acceptNote, sessionSpec, runView } = await import('../src/appdata.js');

after(() => fs.rmSync(tmp, { recursive: true, force: true }));

let n = 0;
const rid = (tag = 'r') => `20261201-${String(100000 + ++n)}-t-${tag}`;
const iso = (ms) => new Date(ms).toISOString();
const T0 = Date.parse('2026-12-03T07:00:00Z');

function setup() {
  const dir = fs.mkdtempSync(path.join(tmp, 'p-'));
  saveConfig(dir, { command: fake, schedules: [{ id: 't', name: 'Review', schedule: 'daily 7:00', prompt: 'review the agents' }] });
  registerProject(dir, { approve: true });
  const e = new Engine(dir, { mode: 'test', log: () => {} });
  const hub = new Hub({ mode: 'list' });
  hub.engines.set(dir, e);
  hub.dirs = () => [dir];
  return { dir, hub };
}
const warnRun = (dir, i, summary) => {
  const r = { id: rid('w'), scheduleId: 't', name: 'Review', status: 'success', result: 'Reviewed 11 sessions.', startedAt: iso(T0 - i * 864e5), finishedAt: iso(T0 - i * 864e5 + 180_000), verify: { state: 'done', status: 'warning', summary } };
  saveRun(dir, r);
  return r;
};

test('stats: done counts runs with a remark too; the average time of runs that did their job', () => {
  const { dir, hub } = setup();
  saveRun(dir, { id: rid('ok'), scheduleId: 't', status: 'success', result: 'fine', startedAt: iso(T0), finishedAt: iso(T0 + 120_000), verify: { state: 'done', status: 'done', summary: 'ok' } });
  warnRun(dir, 1, 'the script was written to ~/.hermes/cache/scratch/a.py');
  saveRun(dir, { id: rid('err'), scheduleId: 't', status: 'error', error: 'timed out after 90 min – stopped', timedOut: true, startedAt: iso(T0 - 2 * 864e5), finishedAt: iso(T0 - 2 * 864e5 + 90 * 60_000) });
  const st = projectView(hub, dir, new Date(T0 + 3600_000)).schedules[0].state;
  assert.deepEqual({ ...st.stats, avgMs: undefined }, { done: 2, notes: 1, failed: 1, stopped: 0, missed: 0, avgMs: undefined });
  assert.equal(st.stats.avgMs, 150_000, 'the timed-out run does not count towards the average');
});

test('Not a problem: the remark is kept, its runs become plain ✓, the same remark later too; undo brings it back', () => {
  const { dir, hub } = setup();
  const a = warnRun(dir, 2, 'The agent wrote its helper script to ~/.hermes/cache/scratch/review.py, outside the project.');
  const b = warnRun(dir, 1, 'Helper script saved in ~/.hermes/cache/scratch/x.py instead of the project folder.');
  const other = warnRun(dir, 0, 'The report lists only 4 of the 6 suggestions it announced.');
  let st = projectView(hub, dir, new Date(T0 + 3600_000)).schedules[0].state;
  assert.equal(st.status, 'notes');

  // a failure is never "not a problem"
  const failed = { id: rid('f'), scheduleId: 't', status: 'error', error: 'boom', startedAt: iso(T0 - 5 * 864e5), verify: { state: 'done', status: 'error', summary: 'not done' } };
  saveRun(dir, failed);
  assert.equal(acceptNote(hub, dir, failed.id).ok, false);

  const r = acceptNote(hub, dir, b.id);
  assert.equal(r.ok, true);
  // similarNotes matches by a shared path folder (~/.hermes/cache/scratch) – broad on purpose: "the same remark"
  assert.deepEqual(new Set(r.runIds), new Set([a.id, b.id]));
  assert.equal(loadAcceptedNotes(dir).t.length, 1);
  const rv = runView(dir, b.id);
  assert.equal(rv.facts.note, null);
  assert.match(rv.facts.accepted, /scratch/);
  assert.equal(rv.facts.delivered, true);
  assert.equal(runView(dir, other.id).facts.note, 'The report lists only 4 of the 6 suggestions it announced.');

  // the verifier is told, and its next verdict with the same remark is marked accepted when it is read
  const next = { id: rid('n'), scheduleId: 't', name: 'Review', status: 'success', cwd: dir, prompt: 'p', result: 'done', startedAt: iso(T0 + 864e5), finishedAt: iso(T0 + 864e5 + 60_000), verify: { state: 'checking' } };
  assert.match(buildVerifyInput(dir, next, null), /NOT A PROBLEM[^\n]*\n- Helper script saved in ~\/\.hermes\/cache\/scratch/);
  fs.mkdirSync(path.dirname(runFile(dir, next.id, 'verify.json')), { recursive: true });
  fs.writeFileSync(runFile(dir, next.id, 'verify.json'), JSON.stringify({ structured_output: { status: 'warning', summary: 'Again a script in ~/.hermes/cache/scratch/y.py', steps: [], suggestions: [] } }));
  assert.equal(finalizeVerify(dir, next), true);
  assert.equal(next.verify.accepted, true);
  const diff = { ...next, id: rid('d'), verify: { state: 'checking' } };
  fs.writeFileSync(runFile(dir, diff.id, 'verify.json'), JSON.stringify({ structured_output: { status: 'warning', summary: 'The commit message is missing the date.', steps: [], suggestions: [] } }));
  finalizeVerify(dir, diff);
  assert.equal(diff.verify.accepted, undefined, 'another remark is still a remark');

  // undo: the runs it changed are remarks again, the note is gone
  const u = acceptNote(hub, dir, b.id, true);
  assert.equal(u.ok, true);
  assert.deepEqual(new Set(u.runIds), new Set([a.id, b.id]));
  assert.equal(loadAcceptedNotes(dir).t, undefined);
  assert.match(runView(dir, b.id).facts.note, /scratch/);
  st = projectView(hub, dir, new Date(T0 + 3600_000)).schedules[0].state;
  assert.equal(listRuns(dir).filter((x) => x.verify?.accepted).length, 0);
  assert.ok(st.counts.notes >= 3);
});

test('Fix with Claude from one run: that run (its error, once) goes first in the prompt; a foreign run is refused', () => {
  const { dir, hub } = setup();
  const bad = { id: rid('x'), scheduleId: 't', name: 'Review', status: 'error', error: 'timed out after 90 min – stopped', timedOut: true, result: null, startedAt: iso(T0), finishedAt: iso(T0 + 90 * 60_000), trigger: 'catch-up' };
  saveRun(dir, bad);
  saveRun(dir, { id: rid('o'), scheduleId: 'other', status: 'error', error: 'x', startedAt: iso(T0) });
  const plain = sessionSpec(hub, dir, 'improve', 't');
  assert.doesNotMatch(plain.argv.at(-3), /Start from this run/);
  const spec = sessionSpec(hub, dir, 'improve', `t\n${bad.id}`);
  const prompt = spec.argv.at(-3);
  assert.match(prompt, /^\/domek Improve the automation "Review" \(id: t\)/);
  assert.match(prompt, new RegExp(`Start from this run – I opened this session from it:\\nRun ${bad.id} \\(catch-up`));
  assert.match(prompt, /What went wrong: timed out after 90 min – stopped/);
  assert.equal(prompt.split('timed out after 90 min – stopped').length - 1, 2, 'once in the focus block, once in the recent failed runs');
  const foreign = listRuns(dir).find((r) => r.scheduleId === 'other');
  assert.throws(() => sessionSpec(hub, dir, 'improve', `t\n${foreign.id}`), /not a run of the automation/);
  assert.throws(() => sessionSpec(hub, dir, 'improve', 'zzz\nabc'), /no task/);
});

test('app: the automation is a window (tab "task:…"), restored after a reload; Not a problem / Fix with the run id are wired', () => {
  const app = readRendererApp();
  assert.match(app, /if \(t\.type === 'task'\) return `task:\$\{t\.dir\}:\$\{t\.id\}`;/);
  assert.match(app, /\['chat', 'ext', 'term', 'run', 'task', 'inbox', 'file', 'diff'(, 'context')?\]\.includes\(t\.type\)/);
  assert.match(app, /function renderTaskView\(/);
  assert.match(app, /window\.ccs\.acceptNote\(/);
  assert.match(app, /openTerm\('improve', runId \? `\$\{s\.id\}\\n\$\{runId\}` : s\.id\)/);
  for (const f of ['../desktop/preload.cjs', '../desktop/renderer/web-api.js', '../src/server/serve.js', '../desktop/main.js']) assert.match(fs.readFileSync(new URL(f, import.meta.url), 'utf8'), /acceptNote/, f);
});
