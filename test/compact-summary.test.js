// Claude Code's compact summary ("This session is being continued…", isCompactSummary) and
// "[Request interrupted by user]" are never prompt bubbles – a separator / a small note in Messages.
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-compact-'));
process.env.CCS_HOME = path.join(tmp, 'home');
process.env.CCS_NO_DISCOVERY = '1';
process.env.CLAUDE_CONFIG_DIR = path.join(tmp, 'claude');

const { fromClaudeTranscript } = await import('../src/sessions/session.js');
const { chatEntries } = await import('../src/sessions/chat.js');
const { transcriptLines } = await import('../src/sessions/transcript.js');
const { plainEntries } = await import('../src/mcp/session-mcp.js');

const SUMMARY = 'This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.\n\nSummary:\n1. Primary Request: fix the bug';
const lines = [
  { type: 'user', message: { role: 'user', content: 'fix the bug in a.js' } },
  { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'working on it' }] } },
  { type: 'user', message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user for tool use]' }] } },
  { type: 'system', subtype: 'compact_boundary', content: 'Conversation compacted' },
  { type: 'user', isCompactSummary: true, isVisibleInTranscriptOnly: true, message: { role: 'user', content: SUMMARY } },
  { type: 'user', message: { role: 'user', content: 'now commit' } },
  { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'committed' }] } },
];
const jl = (ls) => ls.map((l) => JSON.stringify(l)).join('\n');

test('compact summary and interruption: no prompt, a separator and a note instead', () => {
  const t = fromClaudeTranscript(jl(lines));
  assert.deepEqual(t.prompts, ['fix the bug in a.js', 'now commit']);
  assert.equal(t.systemNotes, 2);
  const prompts = t.events.filter((e) => e.ccsPrompt).map((e) => e.message.content[0].text);
  assert.deepEqual(prompts, ['fix the bug in a.js', 'now commit']);
  assert.ok(!t.events.some((e) => e.ccsPrompt && /continued from a previous/.test(e.message.content[0].text)));

  const entries = chatEntries(t.events);
  assert.deepEqual(entries.filter((e) => e.role === 'user').map((e) => e.text), ['fix the bug in a.js', 'now commit']);
  const compact = entries.find((e) => e.type === 'mark' && e.kind === 'compact');
  assert.ok(compact, 'a separator');
  assert.match(compact.text, /Primary Request/);
  assert.ok(entries.some((e) => e.type === 'mark' && e.kind === 'interrupted'), 'an interruption note');
  assert.ok(!entries.some((e) => e.type === 'note'), 'a mark is not a note (does not close a turn)');

  // journal / recap / TUI: never "prompt"
  const tl = transcriptLines(t.events);
  assert.deepEqual(tl.filter((l) => l.kind === 'prompt').map((l) => l.text), ['fix the bug in a.js', 'now commit']);
  assert.ok(tl.some((l) => l.kind === 'info' && /compacted/.test(l.text)));
  // what an agent reads (session MCP)
  assert.ok(plainEntries(entries).some((e) => e.role === 'note' && e.text === 'conversation compacted'));
});

test('a stream stored before 077 (summary / interruption saved as ccsPrompt): still a mark, never a prompt', () => {
  const p = (text) => ({ type: 'user', ccsPrompt: true, message: { content: [{ type: 'text', text }] } });
  const events = [p('fix it'), p('[Request interrupted by user]'), p(SUMMARY), p('commit')];
  const entries = chatEntries(events);
  assert.deepEqual(entries.filter((e) => e.role === 'user').map((e) => e.text), ['fix it', 'commit']);
  assert.deepEqual(entries.filter((e) => e.type === 'mark').map((e) => e.kind), ['interrupted', 'compact']);
  assert.deepEqual(transcriptLines(events).filter((l) => l.kind === 'prompt').map((l) => l.text), ['fix it', 'commit']);
});

test('the compact summary is recognised by its text too (no isCompactSummary flag)', () => {
  const t = fromClaudeTranscript(jl([{ type: 'user', message: { role: 'user', content: SUMMARY } }]));
  assert.deepEqual(t.prompts, []);
  assert.equal(chatEntries(t.events)[0].kind, 'compact');
  // a prompt that only mentions it stays a prompt
  const p = fromClaudeTranscript(jl([{ type: 'user', message: { role: 'user', content: 'fix [Request interrupted by user] handling' } }]));
  assert.deepEqual(p.prompts, ['fix [Request interrupted by user] handling']);
});
