// 168 e2: the Assistant's drafts are written by another process (its domek-control) – the app / serve watch the drafts
// folder and refresh the page at once. A draft → one onChange per burst; the folder appears later (arm); lock files
// alone are not news; close() stops it. Temporary CCS_HOME, no claude started.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zb-asst-watch-')));
Object.assign(process.env, { CCS_HOME: path.join(tmp, 'home'), CCS_NO_DISCOVERY: '1', CCS_NO_AUTO_DAEMON: '1' });
for (const k of ['DOMEK_ASSISTANT', 'CCS_ASSISTANT', 'ZENOBLUE_ASSISTANT', 'ZENOBOT_ASSISTANT']) delete process.env[k];
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const { watchDrafts, armDraftWatchers, draftsPath } = await import('../src/sessions/assistant-watch.js');
const { createDraft, listDrafts } = await import('../src/sessions/assistant.js');
const { assistantDir } = await import('../src/sessions/assistant-env.js');
const { dataDir } = await import('../src/core/store.js');

const wait = (ms) => new Promise((ok) => setTimeout(ok, ms));
// a generous limit: under a full `npm test` fs events (and the watcher's own checks after arm, 171) can be late
async function until(fn, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fn()) return true;
    await wait(20);
  }
  return fn();
}

test('no Assistant yet: nothing is watched, nothing is created', () => {
  const w = watchDrafts(() => {}, { rearmMs: 60_000 });
  try {
    assert.equal(w.armed(), false);
    assert.equal(fs.existsSync(draftsPath()), false);
  } finally {
    w.close();
  }
});

test('the Assistant opens → armed; a new draft → one change; a lock file alone → none', async () => {
  let n = 0;
  const w = watchDrafts(() => n++, { debounce: 60, rearmMs: 60_000 });
  const keep = setInterval(() => {}, 1000); // fs.watch is not persistent
  try {
    dataDir(assistantDir()); // what opening the Assistant leaves behind (its chat's data folder)
    armDraftWatchers();
    assert.equal(w.armed(), true);
    assert.ok(fs.existsSync(draftsPath()));
    const d = createDraft({ kind: 'send_message', args: { session_id: 'x', project: tmp, text: 'hi' }, target: { project: tmp, session_id: 'x' } });
    assert.ok(await until(() => n >= 1), 'a change after the draft');
    await wait(200);
    assert.equal(n, 1, 'one change per burst');
    assert.equal(listDrafts()[0].id, d.id);
    fs.writeFileSync(path.join(draftsPath(), `${d.id}.lock`), '1');
    await wait(250);
    assert.equal(n, 1, 'a lock file is not news');
  } finally {
    clearInterval(keep);
    w.close();
  }
});

test('171: a draft written right after arm is seen once – by the watcher or by a check after arm, never by both', async () => {
  // on macOS the watcher's FSEvents stream may not be live yet: the write is then caught by a check (300 ms, 1 s…);
  // when the watcher does see it, the checks find nothing new
  const d = path.join(tmp, 'right-after-arm');
  fs.mkdirSync(d);
  let n = 0;
  const w = watchDrafts(() => n++, { dir: d, debounce: 30, rearmMs: 60_000 });
  const keep = setInterval(() => {}, 1000);
  try {
    assert.equal(w.armed(), true);
    fs.writeFileSync(path.join(d, 'a.json.1.tmp'), '{}');
    fs.renameSync(path.join(d, 'a.json.1.tmp'), path.join(d, 'a.json'));
    assert.ok(await until(() => n >= 1), 'the draft is seen');
    await wait(1200); // past the 300 ms and 1 s checks
    assert.equal(n, 1, 'seen once, not again by a check');
  } finally {
    clearInterval(keep);
    w.close();
  }
});

test('close() stops it', async () => {
  let n = 0;
  const w = watchDrafts(() => n++, { debounce: 30, rearmMs: 60_000 });
  const keep = setInterval(() => {}, 1000);
  try {
    assert.equal(w.armed(), true);
    w.close();
    createDraft({ kind: 'start_session', args: { prompt: 'go', project: tmp }, target: { project: tmp, title: 'New session' } });
    await wait(200);
    assert.equal(n, 0);
  } finally {
    clearInterval(keep);
  }
});
