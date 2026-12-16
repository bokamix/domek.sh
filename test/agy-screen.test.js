// Antigravity's permission / choice pickers read from its PTY screen (src/agy-screen.js). The fixture is the end
// of a real agy 1.5.x PTY output waiting for "Run this command?" (names anonymized).
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { screenOf, questionOf, agyQuestion, agyAnswerKeys, agyQuestionView } from '../src/agents/agy-screen.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const raw = fs.readFileSync(path.join(here, 'fixtures', 'agy-permission.raw'), 'utf8');

test('080: the real permission picker → header, reason, command, question, 4 options, the highlighted one', () => {
  const q = agyQuestion(raw);
  assert.ok(q);
  assert.equal(q.header, 'Command');
  assert.equal(q.title, 'Run this command?');
  assert.equal(q.reason, "Merging a pull request and deleting its remote branch lands work in the remote repository's base branch and cannot be undone without leaving shared history and potential downstream effects.");
  assert.equal(q.command, 'gh pr merge 1 --repo acme/widgets --squash --delete-branch');
  assert.equal(q.text, null);
  assert.deepEqual(q.options, ['Yes, run command', "Yes, and always allow in this conversation for commands that start with 'gh'", "Yes, and always allow for commands that start with 'gh' (Persist to settings.json)", 'No, cancel']);
  assert.equal(q.selected, 0);
  assert.match(q.id, /^agy-[0-9a-f]{12}$/);
  assert.equal(agyQuestion(raw + '\x1b[?2026h\x1b[?2026l').id, q.id, 'the same question after a redraw keeps its id');
  // the screen holds the current frame once (agy redraws it many times in the output)
  assert.equal(screenOf(raw).filter((l) => l === 'Run this command?').length, 1);
});

test('080: an answered picker (erased, new output) and an idle prompt with a numbered list are no question', () => {
  // agy erases its live area and goes on
  assert.equal(agyQuestion(raw + '\x1b[29A\x1b[J\x1b[32m●\x1b[m Ran gh pr merge\r\n\nMerged.\r\n'), null);
  assert.equal(agyQuestion(raw + '\x1b[2J\x1b[3J\x1b[H> ok\r\n'), null);
  // an answer with a numbered list, then agy's idle prompt (no picker footer, no highlighted option)
  const idle =
    '\x1b[2J\x1b[H  \x1b[1mWhat to start with\x1b[m\r\n\n  1. \x1b[1mSmall traffic:\x1b[m a plain VPS\r\n  is enough to start.\r\n  2. \x1b[1mBig traffic:\x1b[m a GPU server.\r\n\n' +
    '\x1b[90m──────────────────────\x1b[m\r\n\x1b[94m>\x1b[m\r\n\x1b[90m──────────────────────\x1b[m\r\n\x1b[90m? for shortcuts\x1b[m         \x1b[33mauto\x1b[39;2m · Gemini 4 Neon · high\r\x1b[m\x1b[2A\x1b[2C\x1b[?25h';
  assert.equal(agyQuestion(idle), null);
  assert.equal(agyQuestion(''), null);
  // agy's frames while it works (Running command…, its "esc to cancel" footer) up to the picker's first draw
  const first = raw.lastIndexOf('\x1b[33;1mCommand', raw.indexOf('Run this command?'));
  for (let k = 0; k < first; k += 97) assert.equal(agyQuestion(raw.slice(0, k)), null, `cut at ${k}`);
});

test('080: other pickers – a choice without a rule, the highlight on another option, "❯" marker', () => {
  const q = questionOf(['some answer text', '', 'Which model?', '  1. Gemini Pro', '❯ 2. Gemini Flash', '  3. Claude', '', 'enter to select · esc to cancel']);
  assert.ok(q);
  assert.equal(q.header, null);
  assert.equal(q.title, 'Which model?');
  assert.equal(q.command, null);
  assert.deepEqual(q.options, ['Gemini Pro', 'Gemini Flash', 'Claude']);
  assert.equal(q.selected, 1);
  // a generic body above the question under a header
  const g = questionOf(['Edit file', '────────', '', 'Reason: update the', 'docs', '', 'README.md: 3 lines changed', '', 'Apply this edit?', '> 1. Yes', '  2. No', '', 'esc to cancel']);
  assert.equal(g.header, 'Edit file');
  assert.equal(g.reason, 'update the docs');
  assert.equal(g.text, 'README.md: 3 lines changed');
  // no highlighted option / two of them / one option only → not a picker
  assert.equal(questionOf(['Pick', '  1. a', '  2. b', 'esc to cancel']), null);
  assert.equal(questionOf(['Pick', '> 1. a', '> 2. b', 'esc to cancel']), null);
  assert.equal(questionOf(['Pick', '> 1. a', 'esc to cancel']), null);
});

test('080: the answer keys – arrows from the highlighted option, Enter apart; Esc for cancel; nothing for a bad pick', () => {
  const q = agyQuestion(raw);
  assert.deepEqual(agyAnswerKeys(q, 0), ['\r']);
  assert.deepEqual(agyAnswerKeys(q, 3), ['\x1b[B', '\x1b[B', '\x1b[B', '\r']);
  assert.deepEqual(agyAnswerKeys({ ...q, selected: 2 }, 0), ['\x1b[A', '\x1b[A', '\r']);
  assert.deepEqual(agyAnswerKeys(q, 'cancel'), ['\x1b']);
  assert.equal(agyAnswerKeys(q, 4), null);
  assert.equal(agyAnswerKeys(q, 'other'), null);
  assert.equal(agyAnswerKeys(null, 0), null);
});

test('080: the question view – Inbox / Messages shape, the exact transcript command only when it is the one shown', () => {
  const q = agyQuestion(raw);
  const v = agyQuestionView(q, { command: 'gh pr merge 1 --repo acme/widgets  --squash --delete-branch', since: '2026-12-06T10:00:00.000Z' });
  assert.equal(v.id, q.id);
  assert.equal(v.since, '2026-12-06T10:00:00.000Z');
  assert.deepEqual(v.questions, [{ question: 'Run this command?', header: 'Command', choices: q.options }]);
  assert.equal(v.agy.command, 'gh pr merge 1 --repo acme/widgets  --squash --delete-branch');
  assert.equal(agyQuestionView(q, { command: 'rm -rf build' }).agy.command, q.command, 'another command: the screen wins');
  // a command agy shows cut short: the transcript's full one
  const long = 'gh pr merge 1 --repo acme/widgets --squash --delete-branch --admin --body "a long text"';
  assert.equal(agyQuestionView({ ...q, command: 'gh pr merge 1 --repo acme/widgets --squash --delete-branch …' }, { command: long }).agy.command, long);
  assert.equal(agyQuestionView(null), null);
});
