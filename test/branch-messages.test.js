// 185 e2: Messages of a fresh branch (`claude --resume <parent> --fork-session --session-id <new>`). Claude Code writes
// the branch's transcript only with its first message – until then Messages shows the parent's conversation up to the
// branch (lines with timestamp ≤ branch.at) and a separator; once the branch's own file is there, either it alone
// (it carries the copied history) or the parent's part + separator + the new file (it has the new lines only).
// Temporary CLAUDE_CONFIG_DIR only; nothing starts claude.
import './_agy-home.js';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-branchmsg-')));
process.env.CLAUDE_CONFIG_DIR = path.join(tmp, 'claude');
process.env.CCS_HOME = path.join(tmp, 'home');
process.env.CCS_NO_DISCOVERY = '1';
process.env.HERMES_HOME ||= path.join(tmp, 'no-hermes');
const proj = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', 'p');
fs.mkdirSync(proj, { recursive: true });

const { claudeSessionMessages, claudeSessionSubagentThread } = await import('../src/sessions/chat.js');
const { branchInfo } = await import('../src/sessions/terminal.js');
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const T0 = Date.parse('2026-12-13T10:00:00Z');
const at = (min) => new Date(T0 + min * 60000).toISOString();
const line = (sid, min, o) => JSON.stringify({ sessionId: sid, cwd: tmp, uuid: randomUUID(), timestamp: at(min), ...o });
const user = (sid, min, text) => line(sid, min, { type: 'user', message: { role: 'user', content: text } });
const said = (sid, min, text) => line(sid, min, { type: 'assistant', message: { content: [{ type: 'text', text }] } });
const write = (sid, lines) => fs.writeFileSync(path.join(proj, `${sid}.jsonl`), lines.join('\n') + '\n');
const texts = (r) => r.entries.map((e) => (e.type === 'mark' ? `[${e.kind}] ${e.text}` : `${e.role}: ${e.text}`));

function parentWith(lateToo = true) {
  const parent = randomUUID();
  const lines = [user(parent, 0, 'first question'), said(parent, 1, 'first answer'), user(parent, 2, 'second question'), said(parent, 3, 'second answer')];
  if (lateToo) lines.push(user(parent, 20, 'parent goes on later'), said(parent, 21, 'later answer'));
  write(parent, lines);
  return { parent, lines };
}
const infoOf = (parent, child) => ({ agent: 'claude', sessionId: child, cwd: tmp, approvals: null, branch: { sessionId: child, parentSessionId: parent, parentName: 'Fix the login', at: at(10) } });

test('no branch transcript yet → the parent up to the branch + a separator; later parent lines are left out', () => {
  const { parent } = parentWith();
  const child = randomUUID();
  const r = claudeSessionMessages(infoOf(parent, child), 0);
  assert.equal(r.ok, true);
  assert.equal(r.found, true);
  assert.deepEqual(texts(r), ['user: first question', 'assistant: first answer', 'user: second question', 'assistant: second answer', '[branch] Branched from Fix the login – new messages go here']);
  assert.equal(r.working, false, 'the parent’s part is never "working"');
  assert.match(r.conv, /:head$/);
});

test('branch file with only its new lines → parent part + separator + the new lines (spliced), without a reload', () => {
  const { parent } = parentWith();
  const child = randomUUID();
  const info = infoOf(parent, child);
  const first = claudeSessionMessages(info, 0);
  assert.match(first.conv, /:head$/);
  write(child, [user(child, 11, 'branch question'), said(child, 12, 'branch answer')]);
  const r = claudeSessionMessages(info, 0);
  assert.deepEqual(texts(r), ['user: first question', 'assistant: first answer', 'user: second question', 'assistant: second answer', '[branch] Branched from Fix the login', 'user: branch question', 'assistant: branch answer']);
  assert.match(r.conv, /:splice$/);
  assert.notEqual(r.conv, first.conv, 'the page reads everything again (the separator text changed)');
});

test('branch file with the copied history → only that file, no duplicates', () => {
  const { parent, lines } = parentWith();
  const child = randomUUID();
  const info = infoOf(parent, child);
  claudeSessionMessages(info, 0);
  // Claude Code's copy: the parent's lines up to the branch (same uuids / timestamps, its own sessionId) + new ones
  const copied = lines.slice(0, 4).map((l) => JSON.stringify({ ...JSON.parse(l), sessionId: child }));
  write(child, [...copied, user(child, 11, 'branch question'), said(child, 12, 'branch answer')]);
  const r = claudeSessionMessages(info, 0);
  assert.deepEqual(texts(r), ['user: first question', 'assistant: first answer', 'user: second question', 'assistant: second answer', 'user: branch question', 'assistant: branch answer']);
  assert.match(r.conv, /:own$/);
});

test('a copy with new uuids is still found by its timestamps (from before the branch)', () => {
  const { parent } = parentWith(false);
  const child = randomUUID();
  write(child, [user(child, 0, 'first question'), said(child, 1, 'first answer'), user(child, 11, 'branch question')]);
  const r = claudeSessionMessages(infoOf(parent, child), 0);
  assert.deepEqual(texts(r), ['user: first question', 'assistant: first answer', 'user: branch question']);
});

test('/clear in a branch that never wrote anything (179) – the parent’s part stays above the new conversation', () => {
  const { parent } = parentWith();
  const child = randomUUID();
  const next = randomUUID();
  write(next, [user(next, 15, 'after clear'), said(next, 16, 'ok')]);
  const info = { ...infoOf(parent, child), sessionId: next, sessionIds: [child, next], sessionSources: { [next]: 'clear' } };
  const r = claudeSessionMessages(info, 0);
  assert.deepEqual(texts(r), ['user: first question', 'assistant: first answer', 'user: second question', 'assistant: second answer', '[branch] Branched from Fix the login – new messages go here', '[session] New conversation (/clear)', 'user: after clear', 'assistant: ok']);
});

test('a session that is no branch reads as before', () => {
  const sid = randomUUID();
  write(sid, [user(sid, 0, 'hello'), said(sid, 1, 'hi')]);
  const r = claudeSessionMessages({ agent: 'claude', sessionId: sid, cwd: tmp, approvals: null }, 0);
  assert.deepEqual(texts(r), ['user: hello', 'assistant: hi']);
  assert.equal(r.conv, sid);
  const none = claudeSessionMessages({ agent: 'claude', sessionId: randomUUID(), cwd: tmp, approvals: null }, 0);
  assert.equal(none.found, false);
  assert.deepEqual(none.entries, []);
});

test('a sub-agent card of the parent’s part is read from the parent’s transcript', () => {
  const { parent } = parentWith();
  const r = claudeSessionSubagentThread(infoOf(parent, randomUUID()), 'nope');
  assert.equal(r.ok, false);
  assert.notEqual(r.error, 'no transcript for this session (yet)');
});

test('branchInfo: only Claude entries with a parent; at = now without the branch file, else its first start', () => {
  const parent = randomUUID();
  const child = randomUUID();
  assert.equal(branchInfo({ sessionId: child }, child), null);
  assert.equal(branchInfo({ parentSessionId: parent }, child, 'hermes'), null);
  const b = branchInfo({ parentSessionId: parent, parentName: 'P', startedAt: at(0) }, child);
  assert.equal(b.parentSessionId, parent);
  assert.ok(Date.now() - Date.parse(b.at) < 5000);
  write(child, [user(child, 11, 'x')]);
  assert.equal(branchInfo({ parentSessionId: parent, startedAt: at(30), firstStartedAt: at(10) }, child).at, at(10));
});
