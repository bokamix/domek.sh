// 211: how full a conversation's context is – the parsers' record and the window.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-ctx-'));
process.env.CCS_HOME = home;
process.env.CCS_NO_DISCOVERY = '1';
const { fromClaudeTranscript } = await import('../src/sessions/transcript-utils.js');
const { contextView, contextOfStream, contextWindowOf, CTX_1M, CTX_DEFAULT } = await import('../src/core/context-window.js');

const user = (text, extra = {}) => JSON.stringify({ type: 'user', message: { role: 'user', content: text }, ...extra });
const answer = (usage, model = 'claude-sonnet-4-5', extra = {}) => JSON.stringify({ type: 'assistant', message: { model, content: [{ type: 'text', text: 'ok' }], usage }, ...extra });
const u = (input, cacheRead, cacheCreate, output = 50) => ({ input_tokens: input, cache_read_input_tokens: cacheRead, cache_creation_input_tokens: cacheCreate, output_tokens: output });

test('a plain session: the newest answer counts (input + cache read + cache creation, no output)', () => {
  const t = fromClaudeTranscript([user('hi'), answer(u(10, 1000, 500)), user('more'), answer(u(2, 40000, 3998, 900))].join('\n'));
  assert.deepEqual(t.context, { used: 44000, model: 'claude-sonnet-4-5' });
  const v = contextView(t.context);
  assert.equal(v.window, CTX_DEFAULT);
  assert.equal(v.pct, 22);
  assert.equal(v.assumed, true);
});

test('after a compaction: no number until the next answer, then counted again', () => {
  const before = [user('hi'), answer(u(2, 150000, 1000))];
  const compact = user('This session is being continued from a previous conversation…', { isCompactSummary: true });
  assert.equal(fromClaudeTranscript([...before, compact].join('\n')).context, null);
  const t = fromClaudeTranscript([...before, compact, user('go on'), answer(u(3, 0, 12000))].join('\n'));
  assert.equal(t.context.used, 12003);
});

test('synthetic answers and sub-agents never move it', () => {
  const t = fromClaudeTranscript(
    [user('hi'), answer(u(2, 30000, 0)), answer(u(0, 0, 0), '<synthetic>'), answer(u(5, 90000, 0), 'claude-haiku-4-5', { isSidechain: true })].join('\n'),
  );
  assert.equal(t.context.used, 30002);
});

test('no usage at all → no indicator', () => {
  assert.equal(fromClaudeTranscript([user('hi'), JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'x' }] } })].join('\n')).context, null);
  assert.equal(contextView(null), null);
  assert.equal(contextView({ used: 0, model: 'x' }), null);
});

test('the window: [1m] model, more than 200k used, a window Claude reported (and remembered)', () => {
  assert.deepEqual(contextWindowOf('claude-sonnet-4-5[1m]', 1000), { window: CTX_1M, assumed: false });
  assert.deepEqual(contextWindowOf('claude-sonnet-4-5', 250000), { window: CTX_1M, assumed: false });
  // the chat's run.model with [1m] wins over the transcript's plain name
  assert.equal(contextView({ used: 100000, model: 'claude-sonnet-4-5' }, 'claude-sonnet-4-5[1m]').pct, 10);
  // a claude -p stream: only top-level answers, its result says the window – and a terminal session learns it
  const raw = contextOfStream([
    { type: 'system', subtype: 'init', model: 'claude-opus-9' },
    { type: 'assistant', parent_tool_use_id: null, message: { model: 'claude-opus-9', usage: u(2, 100000, 8000) } },
    { type: 'assistant', parent_tool_use_id: 'toolu_1', message: { model: 'claude-opus-9', usage: u(2, 5, 5) } },
    { type: 'result', modelUsage: { 'claude-opus-9': { contextWindow: 1000000 } } },
  ]);
  assert.deepEqual(raw, { used: 108002, model: 'claude-opus-9', window: CTX_1M });
  assert.equal(contextView(raw).pct, 11);
  assert.deepEqual(contextWindowOf('claude-opus-9', 5000), { window: CTX_1M, assumed: false, learned: true });
  // a [1m] variant reported as 1M never teaches the plain model
  contextOfStream([{ type: 'result', modelUsage: { 'claude-sonnet-7[1m]': { contextWindow: 1000000 } } }]);
  assert.deepEqual(contextWindowOf('claude-sonnet-7', 5000), { window: CTX_DEFAULT, assumed: true });
  assert.deepEqual(contextWindowOf('claude-sonnet-7[1m]', 5000), { window: CTX_1M, assumed: false, learned: true });
  assert.equal(JSON.parse(fs.readFileSync(path.join(home, 'context-windows.json'), 'utf8'))['claude-opus-9'], CTX_1M);
  // a compact_boundary in the stream: nothing until the next answer
  assert.equal(contextOfStream([{ type: 'assistant', message: { model: 'm', usage: u(1, 1, 1) } }, { type: 'system', subtype: 'compact_boundary' }]), null);
});

test('capped at 100 %', () => {
  assert.equal(contextView({ used: 1200000, model: 'claude-x' }).pct, 100);
});
