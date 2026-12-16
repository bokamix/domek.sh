// several Zeno processes (daemon, auto-serve, the app) write ~/.domek/projects.json at once – discovery adds the
// folders from the agents' history while others approve / check projects. Before 121 every write was read → change →
// write the whole file with no lock, so one process put back its old copy and projects vanished from the list for a
// while (the list "blinking"). Real child processes on one temporary CCS_HOME; the parent watches the file meanwhile.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zb-reglock-')));
const HOME = path.join(tmp, 'user');
fs.mkdirSync(HOME);
const CCS_HOME = path.join(HOME, '.domek');
process.env.HOME = HOME;
process.env.CCS_HOME = CCS_HOME;
process.env.CCS_NO_DISCOVERY = '1';
process.env.CCS_CLAUDE_BIN = path.join(tmp, 'no-claude');
const registry = await import('../src/core/registry.js');

const RUN_MS = Number(process.env.ZB_REGLOCK_MS) || 3000;
const mk = (name) => {
  const d = path.join(HOME, name);
  fs.mkdirSync(d, { recursive: true });
  return d;
};

function worker(role, until, dirs) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env, HOME, CCS_HOME, CCS_NO_DISCOVERY: '1', CCS_NO_AUTO_DAEMON: '1' };
    const p = spawn(process.execPath, [path.join(here, 'fixtures', 'registry-worker.js'), role, String(until), ...dirs], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    p.stdout.on('data', (b) => (out += b));
    p.stderr.on('data', (b) => (err += b));
    p.on('error', reject);
    p.on('exit', (code) => (code === 0 ? resolve(JSON.parse(out)) : reject(new Error(`${role} exited ${code}: ${err}`))));
  });
}

test('121: concurrent writers never lose a registered project', async () => {
  const hist = Array.from({ length: 200 }, (_, i) => mk(`hist-${i}`));
  const appr = Array.from({ length: 10 }, (_, i) => mk(`appr-${i}`));
  // the approved projects exist before the race (registered by hand earlier)
  for (const d of appr) registry.registerProject(d);
  const until = Date.now() + 500 + RUN_MS;
  const keep = setInterval(() => {}, 1000); // children are awaited; keep the loop alive anyway
  // the parent reads the list meanwhile: a project that was there and is gone later = a blink
  const seen = new Set();
  let blinks = 0;
  let unreadable = 0;
  const watch = setInterval(() => {
    let data;
    try {
      data = JSON.parse(fs.readFileSync(path.join(CCS_HOME, 'projects.json'), 'utf8'));
    } catch {
      unreadable++;
      return;
    }
    const now = new Set((data.projects || []).map((p) => p.path || p));
    for (const d of seen) if (!now.has(d)) blinks++;
    for (const d of now) seen.add(d);
  }, 20);
  let results;
  try {
    results = await Promise.all([
      worker('history', until, hist.slice(0, 100)),
      worker('history', until, hist.slice(100)),
      worker('approve', until, appr.slice(0, 5)),
      worker('approve', until, appr.slice(5)),
    ]);
  } finally {
    clearInterval(watch);
    clearInterval(keep);
  }
  const listed = new Set(registry.listProjects());
  const missing = [...hist, ...appr].filter((d) => !listed.has(registry.canon(d)));
  console.log(`[121] workers ${JSON.stringify(results)} · blinks ${blinks} · unreadable reads ${unreadable} · missing at the end ${missing.length}`);
  for (const r of results) assert.equal(r.errors, 0, `${r.role}: no write failed`);
  assert.equal(blinks, 0, 'no project disappeared from projects.json while the processes ran');
  assert.deepEqual(missing, [], 'every project is on the list at the end');
  assert.equal(unreadable, 0, 'projects.json was never half-written');
  const entries = JSON.parse(fs.readFileSync(path.join(CCS_HOME, 'projects.json'), 'utf8')).projects;
  for (const d of appr) assert.equal(entries.find((p) => p.path === registry.canon(d))?.approved, true, `${d} stays approved`);
  assert.equal(entries.length, new Set(entries.map((p) => p.path)).size, 'no duplicate entries');
  assert.equal(fs.existsSync(path.join(CCS_HOME, 'projects.json.lock')), false, 'the lock is released');
});

test('121: a lock left by a process that is gone is taken over; a live one is waited for', () => {
  const file = path.join(CCS_HOME, 'projects.json');
  const d = mk('after-crash');
  // a pid no process has (a crashed one), written just now
  fs.writeFileSync(`${file}.lock`, '99999999 1\n');
  registry.registerProject(d);
  assert.ok(registry.listProjects().includes(registry.canon(d)));
  assert.equal(fs.existsSync(`${file}.lock`), false);
  // a fresh lock of a live process (the parent of this test) – released a moment later by a timer is not possible in
  // sync code, so an old one (beyond the stale time) is used to show it is not waited for forever
  fs.writeFileSync(`${file}.lock`, `${process.ppid} 1\n`);
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(`${file}.lock`, old, old);
  const e = mk('after-hang');
  registry.registerProject(e);
  assert.ok(registry.listProjects().includes(registry.canon(e)));
});

test('121: an invalid projects.json is never replaced by an empty list', () => {
  const file = path.join(CCS_HOME, 'projects.json');
  const before = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, before.slice(0, 40)); // cut in the middle
  assert.throws(() => registry.registerProject(mk('while-broken')), /not valid JSON/);
  assert.throws(() => registry.unregisterProject(mk('hist-0')), /not valid JSON/);
  assert.equal(fs.readFileSync(file, 'utf8'), before.slice(0, 40), 'the broken file is left for the user');
  assert.throws(() => registry.registerHistoryProjects([mk('while-broken-2')]), /not valid JSON/, 'discovery writes nothing either');
  fs.writeFileSync(file, before);
});
