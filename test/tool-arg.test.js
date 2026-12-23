// 232 e2: a tool call's summary in Messages – an agent's question and a plan read as text, never as raw JSON.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toolArg } from '../src/sessions/transcript.js';

test('232 e2: AskUserQuestion → its question, ExitPlanMode → the first line of the plan', () => {
  const q = { questions: [{ question: 'Quiz ma być po polsku czy po angielsku?', header: 'Język', options: [{ label: 'PL' }] }] };
  assert.equal(toolArg(q), 'Quiz ma być po polsku czy po angielsku?');
  assert.equal(toolArg({ questions: [{ question: 'A?' }, { question: 'B?' }] }), 'A? (+1 more)');
  assert.equal(toolArg({ plan: '\n# Plan\n1. step' }), 'Plan');
  assert.ok(!toolArg(q).includes('{'));
  // everything else as before
  assert.equal(toolArg({ command: 'npm test' }), 'npm test');
  assert.equal(toolArg({ questions: [] , x: 1 }), '{"questions":[],"x":1}');
});
