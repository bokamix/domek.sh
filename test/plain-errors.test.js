// 181: errors in plain words (window.zbErr in desktop/renderer/plain-errors.js – pure, loaded with node:vm) + wiring
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { readRendererApp } from './_renderer-src.js';

const ctx = {};
vm.runInNewContext(fs.readFileSync(new URL('../desktop/renderer/plain-errors.js', import.meta.url), 'utf8'), ctx);
const { explain, plain, short } = ctx.zbErr;

test('known codes → a sentence + what to do, the code kept for Details', () => {
  const e = explain('error_during_execution');
  assert.equal(e.text, 'The agent stopped with an error');
  assert.equal(e.fix, 'the transcript shows its last steps');
  assert.equal(e.details, 'error_during_execution');
  assert.equal(plain('error_during_execution'), 'The agent stopped with an error – the transcript shows its last steps');
  assert.equal(short('error_max_turns'), 'The agent ran out of turns before it finished');
  assert.equal(short('error_max_budget_usd'), 'The agent reached its spending limit');
  assert.equal(short('hermes exit code 1'), 'Hermes Agent ended without an answer');
  assert.equal(short('antigravity status FAILED'), 'Google Antigravity ended without an answer');
  assert.equal(short('process exited without a result (code 1)'), 'The agent ended without an answer');
  assert.equal(short('stopped (SIGTERM)'), 'The agent process stopped before it finished');
  assert.equal(short('failed to start "/usr/local/bin/claude": spawn ENOENT'), 'Claude Code is not installed here');
  assert.equal(short('failed to start "hermes": spawn EAGAIN'), 'Hermes Agent could not start');
});

test('cut to one line and inside a longer line', () => {
  assert.equal(short('process exited without a result (cod…'), 'The agent ended without an answer');
  assert.equal(short('2× in a row: error_during_execution'), '2× in a row: the agent stopped with an error');
  assert.equal(short('error_during_execution · log in to it again'), 'The agent stopped with an error · log in to it again');
  assert.equal(short('✗ error_during_execution'), '✗ The agent stopped with an error');
  assert.equal(short('2× in a row: hermes exit code 1'), '2× in a row: Hermes Agent ended without an answer'); // a name keeps its capital
});

test('an unknown code → the general sentence, the code in Details', () => {
  for (const raw of ['error_something_new', 'EPIPE', 'codex exit code 3', 'error']) {
    const e = explain(raw);
    assert.equal(e.text, 'Something went wrong', raw);
    assert.equal(e.generic, true);
    assert.equal(e.details, raw);
  }
  assert.equal(plain('error_something_new'), 'Something went wrong (error_something_new)');
});

test('a human text stays as it is (no Details)', () => {
  for (const raw of ['Ended', 'eslint', 'Excellent', '404', 'git status clean', 'Done – 3 files changed', 'fly deploy failed – npm ERESOLVE could not resolve', 'the agent is logged out – log in to it again', 'timed out after 30 min – stopped', 'stopped by you', '']) {
    const e = explain(raw);
    assert.equal(e.text, raw);
    assert.equal(e.details, null);
  }
});

test('235 e2: Node, git and network errors from the server → a sentence + what to do, raw text in Details', () => {
  const raw = "ENOENT: no such file or directory, open '/Users/x/proj/notes.md'";
  const e = explain(`✗ ${raw}`);
  assert.equal(e.text, '✗ A file or folder is missing');
  assert.equal(e.details, raw);
  assert.equal(plain("Error: EACCES: permission denied, open '/etc/x'"), 'No permission to change this file or folder – check who owns it, then try again');
  assert.equal(short('ENOSPC: no space left on device, write'), 'The disk is full');
  assert.equal(short("EEXIST: file already exists, mkdir '/a/b'"), 'It already exists');
  assert.equal(short('connect ETIMEDOUT 149.154.167.220:443'), 'It took too long to answer');
  assert.equal(short('getaddrinfo ENOTFOUND api.telegram.org'), 'Could not reach the other side');
  assert.equal(short('fetch failed'), 'Could not reach the other side');
  assert.equal(short('fatal: not a git repository (or any of the parent directories): .git'), 'This folder is not a git repository');
  assert.equal(plain('spawn gh ENOENT'), '"gh" is not installed here – install it, then try again');
  assert.equal(plain('spawn /opt/bin/hermes ENOENT'), 'Hermes Agent is not installed here – Settings → Agents installs it');
});

test('235 e2: a human sentence that mentions a system error stays as it is', () => {
  for (const raw of ['File already exists: notes.md', 'could not write the file – permission denied', 'The folder is not a git repository – run git init', 'no such file or directory in the outbox', 'fetch failed twice – try later', 'Tests: ENOENT handling fixed']) {
    const e = explain(raw);
    assert.equal(e.text, raw);
    assert.equal(e.details, null, raw);
  }
});

test('235 e2: a missing value glued into a message ("✗ undefined") → a plain sentence, no Details', () => {
  for (const raw of ['✗ undefined', 'null', '[object Object]']) {
    const e = explain(raw);
    assert.equal(e.details, null, raw);
    assert.match(e.text, /Something went wrong$/);
  }
  assert.equal(plain('✗ undefined'), '✗ Something went wrong – try again');
});

test('the old humanError rules: no server, not installed', () => {
  assert.equal(plain('✗ Failed to fetch'), '✗ No connection to the server – try again when it is back');
  assert.equal(plain('"claude" not found in PATH'), 'Claude Code is not installed here – Settings → Agents installs it');
  assert.equal(plain('Hermes Agent ("hermes") was not found in PATH – it is not installed here'), 'Hermes Agent is not installed here – Settings → Agents installs it');
});

test('wiring: loaded via app.js ESM, served and cached for the phone', () => {
  const html = fs.readFileSync(new URL('../desktop/renderer/index.html', import.meta.url), 'utf8');
  assert.match(html, /<script\s+type="module"\s+src="app\.js"><\/script>/);
  assert.match(fs.readFileSync(new URL('../src/server/serve.js', import.meta.url), 'utf8'), /'\/plain-errors\.js'/);
  assert.match(fs.readFileSync(new URL('../desktop/renderer/pwa/sw.js', import.meta.url), 'utf8'), /'plain-errors\.js'/);
  const app = readRendererApp();
  assert.ok(app.includes("import './plain-errors.js';"));
  assert.match(app, /function humanError\(text\) \{\n\s+return window\.zbErr/);
});
