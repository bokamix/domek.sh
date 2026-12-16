#!/usr/bin/env node
// Stdio MCP server "domek" of an automation run: submit_output, request_input, get_inputs.
// Started by Claude Code from the run's --mcp-config: `node src/io-mcp.js --run <runId>`. It serves only that run
// (the run id comes from its own argv, never from the tool arguments). State: src/io.js.
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { IO_SERVER, readMeta, submitOutput, createRequest, waitForAnswer, getInputs } from './io.js';
import { envVar } from '../core/brand.js';
import { serveStdio } from './mcp-stdio.js';

export const IO_TOOL_DEFS = [
  {
    name: 'submit_output',
    description:
      'Marks an output of this domek.sh run so the user sees it in the Inbox: a file (path inside the project folder or in $DOMEK_OUTBOX) or a value (text / JSON). Use the declared output names.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Output name (a-z 0-9 _ -), e.g. a declared one' },
        path: { type: 'string', description: 'File path (relative to the working folder or absolute)' },
        value: { type: 'string', description: 'Text or JSON value (instead of path)' },
      },
      required: ['name'],
    },
  },
  {
    name: 'request_input',
    description:
      'Asks the human (domek.sh Inbox) for something you need: text, a choice or a file. Waits a few minutes; if it answers "no answer yet", end your turn – the run is resumed with the answer.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Declared input name, if any' },
        question: { type: 'string', description: 'What you need and why (shown to the user)' },
        type: { type: 'string', enum: ['text', 'choice', 'file'] },
        options: { type: 'array', items: { type: 'string' }, description: 'Choices for type "choice"' },
      },
      required: ['question'],
    },
  },
  {
    name: 'get_inputs',
    description: 'Inputs of this run given up front (pinned values and files) and answers from the domek.sh Inbox.',
    inputSchema: { type: 'object', properties: {} },
  },
];

const text = (t, isError = false) => ({ content: [{ type: 'text', text: t }], ...(isError ? { isError: true } : {}) });

export function serveIO({ runId, input = process.stdin, output = process.stdout, version = '0', pollMs = 300 }) {
  return serveStdio({
    serverName: IO_SERVER,
    tools: IO_TOOL_DEFS,
    input,
    output,
    version,
    async call(name, a, { isClosed }) {
      const meta = readMeta(runId);
      if (!meta) return text('This run is unknown to domek.sh.', true);
      if (name === 'submit_output') {
        const r = submitOutput(runId, { name: a.name, path: a.path, value: a.value });
        return text(r.text, !r.ok);
      }
      if (name === 'get_inputs') return text(JSON.stringify(getInputs(runId), null, 2));
      // request_input
      const nm = typeof a.name === 'string' && a.name ? a.name : null;
      if (!nm && !(typeof a.question === 'string' && a.question.trim())) return text('Pass "question" (what you need).', true);
      const req = createRequest(runId, { name: nm, question: a.question, type: a.type, options: Array.isArray(a.options) ? a.options : null, source: 'tool' });
      const r = await waitForAnswer(runId, req.id, { timeoutMs: meta.inputWaitMs ?? 10 * 60 * 1000, pollMs, isClosed });
      if (r.answered) return text(r.text);
      if (r.cancelled) return text('The request was cancelled.', true);
      return text('No answer yet – end your turn now; the run will be resumed with the answer.');
    },
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const i = process.argv.indexOf('--run');
  const runId = i > 0 ? process.argv[i + 1] : envVar('IO_RUN');
  if (!runId) {
    process.stderr.write('usage: io-mcp.js --run <runId>\n');
    process.exit(2);
  }
  serveIO({ runId }).then(() => setTimeout(() => process.exit(0), 400));
}
