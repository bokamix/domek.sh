// 195: Antigravity keeps two transcripts per conversation – transcript.jsonl (long steps cut: "\n<truncated N bytes>\n")
// and transcript_full.jsonl (whole steps, tool-call args as plain JSON values). Messages reads the full one, falls back
// to the cut one, and shows a cut that is left readably (a table / code block around it kept whole). Fake Antigravity
// home in a temporary folder; never the real agy.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zb-agy-full-')));
const agyHome = path.join(tmp, 'agy-home');
Object.assign(process.env, { ZENOBLUE_AGY_HOME: agyHome, CCS_HOME: path.join(tmp, 'home'), CCS_NO_DISCOVERY: '1', CCS_NO_AUTO_DAEMON: '1' });
const live = await import('../src/agents/antigravity-live.js');
const { chatEntries } = await import('../src/sessions/chat.js');
// the Messages markdown parser of the pages (desktop/renderer/viewer.js – a browser script)
const vctx = { window: {} };
vm.runInNewContext(fs.readFileSync(new URL('../desktop/renderer/viewer.js', import.meta.url), 'utf8'), vctx);
const viewer = { mdBlocks: (t) => JSON.parse(JSON.stringify(vctx.window.zbView.mdBlocks(t))) };
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const logsOf = (id) => path.join(agyHome, 'brain', id, '.system_generated', 'logs');
const jsonl = (steps) => steps.map((s) => JSON.stringify(s)).join('\n') + '\n';
const user = (text, i = 0) => ({ step_index: i, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: '2026-12-14T10:00:00Z', content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>` });

// a long answer: a table of 20 rows; the cut file loses rows 6-15 in the middle of a row
const header = '| # | Metric | Result |\n|---|---|---|';
const rows = Array.from({ length: 20 }, (_, i) => `| ${i + 1} | metric number ${i + 1} with \`code\` | **${i % 2 ? 'YES' : 'NO'}** |`);
const fullAnswer = `Summary:\n\n${header}\n${rows.join('\n')}\n\nThat is all.`;
const cutAt = fullAnswer.indexOf('metric number 6 with') + 10;
const resumeAt = fullAnswer.indexOf('metric number 15 with') + 7;
const cutAnswer = `${fullAnswer.slice(0, cutAt)}\n<truncated ${resumeAt - cutAt} bytes>\n${fullAnswer.slice(resumeAt)}`;

test('195: transcript_full.jsonl is read when there is one (whole answer, native args); transcript.jsonl is the fallback', () => {
  const id = 'aaaa0195-1111-4222-8333-444455556666';
  fs.mkdirSync(logsOf(id), { recursive: true });
  // the cut file: args JSON-encoded (agy's transcript.jsonl), the answer cut
  const shortSteps = [
    user('make a table'),
    { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-x', tool_calls: [{ name: 'run_command', args: { CommandLine: JSON.stringify('npm test'), WaitMsBeforeAsync: JSON.stringify(500) } }] },
    { step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'ok' },
    { step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-x', content: cutAnswer, truncated_fields: ['content'] },
  ];
  fs.writeFileSync(path.join(logsOf(id), 'transcript.jsonl'), jsonl(shortSteps));
  // only the cut file: it is read, the cut shown readably
  assert.equal(live.transcriptPathOf(id, agyHome), path.join(logsOf(id), 'transcript.jsonl'));
  let t = live.readAntigravityConversation(id, agyHome);
  let answer = chatEntries(t.events).filter((e) => e.role === 'assistant').at(-1).text;
  assert.ok(!answer.includes('<truncated'), answer);
  assert.match(answer, /… \d+ bytes cut by Antigravity …/);
  // the full file: args as plain values – a string arg that is itself valid JSON stays a string
  const fullSteps = [
    user('make a table'),
    { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-x', tool_calls: [{ name: 'run_command', args: { CommandLine: 'true', WaitMsBeforeAsync: 500 } }, { name: 'write_to_file', args: { TargetFile: '/tmp/x/package.json', CodeContent: '{"name":"x"}', Overwrite: true } }] },
    { step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'ok' },
    { step_index: 3, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'written' },
    { step_index: 4, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-x', content: fullAnswer },
  ];
  fs.writeFileSync(path.join(logsOf(id), 'transcript_full.jsonl'), jsonl(fullSteps));
  // the full file older than the cut one would pull the cut one's extra steps in – keep it the newer one here
  const now = Date.now() / 1000;
  fs.utimesSync(path.join(logsOf(id), 'transcript.jsonl'), now - 10, now - 10);
  assert.equal(live.transcriptPathOf(id, agyHome), path.join(logsOf(id), 'transcript_full.jsonl'));
  t = live.readAntigravityConversation(id, agyHome);
  const entries = chatEntries(t.events);
  answer = entries.filter((e) => e.role === 'assistant').at(-1).text;
  assert.equal(answer, fullAnswer.trim());
  const calls = t.events.flatMap((e) => (e.type === 'assistant' ? e.message.content.filter((c) => c.type === 'tool_use') : []));
  assert.equal(calls[0].input.command, 'true'); // not the boolean true
  assert.equal(calls[0].input.WaitMsBeforeAsync, 500);
  assert.equal(calls[1].input.file_path, '/tmp/x/package.json');
  assert.equal(calls[1].input.CodeContent, '{"name":"x"}'); // not an object
  assert.equal(calls[1].input.Overwrite, true);
  // the title and the start time come from the head of a transcript
  assert.equal(live.antigravityFirstPrompt(id, agyHome), 'make a table');
});

test('195: a live session reads the full transcript and re-reads it when either file changes', () => {
  const id = 'bbbb0195-1111-4222-8333-444455556666';
  fs.mkdirSync(logsOf(id), { recursive: true });
  const short = path.join(logsOf(id), 'transcript.jsonl');
  const full = path.join(logsOf(id), 'transcript_full.jsonl');
  const a = [user('first'), { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: fullAnswer }];
  fs.writeFileSync(full, jsonl(a));
  fs.writeFileSync(short, jsonl([a[0], { ...a[1], content: cutAnswer }]));
  const old = Date.now() / 1000 - 5;
  fs.utimesSync(short, old, old);
  const info = { agent: 'antigravity', sessionId: id, agyResumeId: null };
  let m = live.antigravitySessionMessages(info, 0);
  assert.equal(m.entries.at(-1).text, fullAnswer.trim());
  // agy wrote a new step to the cut file first (never seen – the guard): it shows; the full one takes over later
  const b = { step_index: 2, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\nsecond\n</USER_REQUEST>' };
  fs.appendFileSync(short, jsonl([b]));
  fs.utimesSync(short, Date.now() / 1000 + 2, Date.now() / 1000 + 2);
  m = live.antigravitySessionMessages(info, 0);
  assert.deepEqual(m.entries.map((e) => e.text), ['first', fullAnswer.trim(), 'second']);
  assert.equal(m.working, true);
  // the full file moves on: read again, whole
  fs.appendFileSync(full, jsonl([b, { step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'done' }]));
  fs.utimesSync(full, Date.now() / 1000 + 4, Date.now() / 1000 + 4);
  m = live.antigravitySessionMessages(info, 0);
  assert.deepEqual(m.entries.map((e) => e.text), ['first', fullAnswer.trim(), 'second', 'done']);
  assert.equal(m.working, false);
});

test('195: a cut in the middle of a table – the table ends before the note and goes on after it under its header', () => {
  const out = live.agyUncut(cutAnswer);
  assert.ok(!out.includes('<truncated'));
  const blocks = viewer.mdBlocks(out);
  const tables = blocks.filter((b) => b.t === 'table');
  assert.equal(tables.length, 2, JSON.stringify(blocks.map((b) => b.t)));
  assert.equal(tables[0].rows.length, 6); // rows 1-5 and the piece of row 6
  // after the cut: the piece of row 15 (its first cell padded), then rows 16-20 – each under its column
  assert.equal(tables[1].rows.length, 6);
  const cellText = (cell) => cell.map((p) => (typeof p === 'string' ? p : p.text ?? '')).join('');
  assert.equal(cellText(tables[1].rows[0][0]), '…');
  assert.match(cellText(tables[1].rows[0][1]), /^…number 15 with/);
  assert.equal(cellText(tables[1].rows[1][0]), '16');
  const note = blocks.find((b) => b.t === 'p' && JSON.stringify(b).includes('cut by Antigravity'));
  assert.ok(note, 'the note is a paragraph of its own');
  assert.ok(blocks.at(-1).t === 'p' && JSON.stringify(blocks.at(-1)).includes('That is all.'));
});

test('195: a cut in a code block / in plain text; text without the marker unchanged', () => {
  const code = '```js\nconst a = 1;\nconst b = 2;\n<truncated 99 bytes>\nconst z = 26;\n```\n\nAfter.';
  const blocks = viewer.mdBlocks(live.agyUncut(code));
  assert.deepEqual(blocks.map((b) => b.t), ['code', 'p', 'code', 'p']);
  assert.equal(blocks[0].lang, 'js');
  assert.equal(blocks[2].lang, 'js');
  assert.equal(blocks[2].text, 'const z = 26;');
  const plain = live.agyUncut('Start of a long sentence\n<truncated 5 bytes>\nend of it.');
  assert.equal(plain, 'Start of a long sentence\n\n*… 5 bytes cut by Antigravity …*\n\n…end of it.');
  // two cuts
  assert.equal((live.agyUncut('a\n<truncated 1 bytes>\nb\n<truncated 2 bytes>\nc').match(/cut by Antigravity/g) || []).length, 2);
  assert.equal(live.agyUncut('no cut | here'), 'no cut | here');
  assert.equal(live.agyUncut(fullAnswer), fullAnswer);
});
