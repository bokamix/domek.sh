// 217: the Automations card without automations – the examples (src/appdata/examples.js): which ones fit a folder, the
// form they fill in (taskForm "example:<id>"), that nothing is written before saveTask and that every one can be saved
// as it is; "With Claude" with the form's draft; the card's place on a project's Overview. No agent is started.
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zb-examples-')));
process.env.CCS_CLAUDE_BIN = path.join(here, 'fixtures', 'fake-claude-io.mjs');
process.env.CCS_HOME = path.join(tmp, 'home');
process.env.CCS_NO_DISCOVERY = '1';
process.env.CCS_NO_AUTO_DAEMON = '1';
process.env.CCS_NO_PTY = '1';
process.env.CCS_SKILLS_DIR = path.join(tmp, 'skills');
process.env.HERMES_HOME = path.join(tmp, 'hermes');
process.env.CLAUDE_CONFIG_DIR = path.join(tmp, 'claude-config');
// "gh" on PATH only where a test wants it
const bin = path.join(tmp, 'bin');
fs.mkdirSync(bin, { recursive: true });
fs.writeFileSync(path.join(bin, 'gh'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
const PATH = process.env.PATH;
process.env.PATH = `${bin}${path.delimiter}${PATH}`;

const { Hub } = await import('../src/core/hub.js');
const { registerProject } = await import('../src/core/registry.js');
const { parseSchedule } = await import('../src/core/schedule.js');
const { assistantRaw } = await import('../src/sessions/assistant-env.js');
const { addWithClaudePrompt } = await import('../src/guards/skill.js');
const { helperKind } = await import('../src/sessions/external.js');
const { exampleList, exampleValues, repoKind } = await import('../src/appdata/examples.js');
const { automationsPlace } = await import('../desktop/renderer/app/automation-place.js');
const data = await import('../src/appdata.js');

const mk = (name, remote) => {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir, { recursive: true });
  if (remote !== undefined) {
    fs.mkdirSync(path.join(dir, '.git'));
    fs.writeFileSync(path.join(dir, '.git', 'config'), `[core]\n\tbare = false\n${remote ? `[remote "origin"]\n\turl = ${remote}\n` : ''}`);
  }
  registerProject(dir, { approve: true });
  return fs.realpathSync(dir);
};
const gh = mk('gh', 'git@github.com:acme/app.git');
const lab = mk('lab', 'https://gitlab.example.com/acme/github.git');
const plain = mk('plain');
const hub = new Hub({ mode: 'list' });
hub.sync();
hub.syncAssistant?.();
after(() => {
  process.env.PATH = PATH;
  hub.stop?.();
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});
const ids = (l) => l.map((x) => x.id);

test('the repository: GitHub by its remote (ssh, https, a worktree) and gh on PATH, else git / none', () => {
  assert.equal(repoKind(gh), 'github');
  assert.equal(repoKind(gh, { hasGh: () => false }), 'git');
  assert.equal(repoKind(lab), 'git');
  assert.equal(repoKind(plain), null);
  assert.equal(repoKind(mk('https', 'https://github.com/acme/app')), 'github');
  assert.equal(repoKind(mk('token', 'https://me@github.com/acme/app')), 'github');
  assert.equal(repoKind(mk('other', 'https://notgithub.com/acme/app')), 'git');
  assert.equal(repoKind(mk('bare', '')), 'git');
  const wt = path.join(tmp, 'wt');
  fs.mkdirSync(path.join(gh, '.git', 'worktrees', 'wt'), { recursive: true });
  fs.writeFileSync(path.join(gh, '.git', 'worktrees', 'wt', 'commondir'), '../..\n');
  fs.mkdirSync(wt);
  fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${path.join(gh, '.git', 'worktrees', 'wt')}\n`);
  assert.equal(repoKind(wt), 'github');
});

test('examples by folder: pull requests only on GitHub, 3–4 everywhere, other ones for the Inbox', () => {
  assert.deepEqual(ids(exampleList(gh)), ['pr-review', 'daily-changes', 'nightly-tests', 'dependency-audit']);
  assert.deepEqual(ids(exampleList(lab)), ['daily-changes', 'nightly-tests', 'dependency-audit']);
  assert.deepEqual(ids(exampleList(plain)), ['folder-changes', 'open-todos', 'proofread']);
  const home = ids(exampleList(assistantRaw(), { home: true }));
  assert.equal(home.length, 4);
  for (const id of home) assert.equal(exampleValues(id), null, `${id} is not a project's example`);
  assert.equal(exampleList(gh)[0].when, 'weekdays at 09:00');
});

test('projectView: examples only while there are no automations, also for the Inbox', () => {
  const p = data.projectView(hub, gh);
  assert.deepEqual(ids(p.examples), ids(exampleList(gh)));
  assert.equal(data.projectView(hub, assistantRaw()).examples.length, 4);
});

for (const [where, dir, home] of [['GitHub', gh, false], ['git', lab, false], ['a plain folder', plain, false], ['the Inbox', assistantRaw(), true]])
  test(`every example of ${where}: the form is filled in, nothing is saved by opening it, it saves as it is`, () => {
    const list = exampleList(dir, { home });
    for (const x of list) {
      const f = data.taskForm(hub, dir, `example:${x.id}`);
      assert.equal(f.editId, null);
      assert.ok(f.name && f.prompt.length > 80, x.id);
      assert.doesNotThrow(() => parseSchedule(f.schedule), x.id);
      assert.equal(f.permissionMode, 'auto');
      assert.equal(f.model, '', 'the model stays the user’s default');
      assert.ok(f.inherited && f.timeoutMin > 0);
      // an output the prompt names is declared
      for (const o of f.outputs) assert.ok(f.prompt.includes(`"${o.name}"`), `${x.id}: ${o.name}`);
      assert.ok(f.outputs.length, x.id);
    }
    assert.equal(data.projectView(hub, dir).schedules.length, 0, 'opening the forms saved nothing');
    for (const x of list) {
      const { editId, inherited, ...values } = data.taskForm(hub, dir, `example:${x.id}`);
      const r = data.saveTask(hub, dir, editId, values);
      assert.equal(r.ok, true, `${x.id}: ${r.error}`);
      const s = data.projectView(hub, dir).schedules.find((y) => y.id === r.id);
      assert.equal(s.error, null, x.id);
      assert.equal(s.name, values.name);
      assert.ok(s.next, `${x.id} has a next run`);
    }
    assert.equal(data.projectView(hub, dir).examples, undefined, 'no examples once there is an automation');
  });

test('an unknown example is no form; a new form without one stays empty', () => {
  assert.equal(data.taskForm(hub, gh, 'example:nope'), null);
  assert.equal(data.taskForm(hub, gh, 'example:morning-brief'), null);
  assert.equal(data.taskForm(hub, gh, null).prompt, '');
});

test('With Claude from the form: the draft goes along, still recognised as the "add" session', () => {
  const p = addWithClaudePrompt('/x/proj', 'Name: A\nWhen: daily 9:00\nPrompt: do it');
  assert.match(p, /My draft:\nName: A\nWhen: daily 9:00\nPrompt: do it$/);
  assert.doesNotMatch(p, /2–4 concrete/);
  assert.deepEqual(helperKind(p), { kind: 'add' });
  const plan = data.helperSessionPlan(hub, gh, 'add', 'Name: A');
  assert.ok(plan.argv.some((a) => a.endsWith('My draft:\nName: A')));
  for (const none of [undefined, null, '']) assert.ok(data.helperSessionPlan(hub, gh, 'add', none).argv.some((a) => /2–4 concrete/.test(a)));
});

test('the card’s place: under Sessions without automations, above with some; fixed while the project is on the screen', () => {
  const empty = automationsPlace(null, { dir: 'a', count: 0 });
  assert.equal(empty.first, false);
  assert.equal(automationsPlace(empty, { dir: 'a', count: 1 }).first, false, 'the first one was just added');
  assert.equal(automationsPlace(null, { dir: 'a', count: 1 }).first, true, 'the Overview was opened again');
  const other = automationsPlace(empty, { dir: 'b', count: 2 });
  assert.equal(other.first, true);
  assert.equal(automationsPlace(other, { dir: 'b', count: 0 }).first, true, 'the last one was just deleted');
  assert.equal(automationsPlace(other, { dir: 'a', count: 1 }).first, true);
});
