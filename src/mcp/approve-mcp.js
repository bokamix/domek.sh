#!/usr/bin/env node
// Stdio MCP server with one tool, "approve" – the permission prompt tool of a chat in mode "ask"
// (`claude -p --permission-prompt-tool mcp__domek__approve --mcp-config ~/.domek/approvals/<chat>/mcp.json`).
// Started by Claude Code from that config: `node src/approve-mcp.js --chat <chatId>`. The JSON-RPC loop is
// src/mcp-stdio.js. Each call writes a request (src/approve.js) and waits for the page's decision; no answer → deny.
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { APPROVE_SERVER, askAndWait } from '../guards/approve.js';
import { envVar } from '../core/brand.js';
import { serveStdio } from './mcp-stdio.js';

export const APPROVE_TOOL_DEF = {
  name: 'approve',
  description: 'Asks the domek.sh user (desktop app, web UI or phone) to allow or deny a tool call of this chat.',
  inputSchema: {
    type: 'object',
    properties: {
      tool_name: { type: 'string', description: 'The tool Claude wants to use' },
      input: { type: 'object', description: 'Its input' },
      tool_use_id: { type: 'string' },
    },
    required: ['tool_name'],
    additionalProperties: true,
  },
};

/**
 * Runs the server on a readable/writable pair (process.stdin/stdout, or streams in tests).
 * Resolves when the input ends (Claude Code exited); requests still waiting are then cancelled.
 */
export function serveApprove({ chatId, input = process.stdin, output = process.stdout, version = '0' }) {
  return serveStdio({
    serverName: APPROVE_SERVER,
    tools: [APPROVE_TOOL_DEF],
    input,
    output,
    version,
    async call(_name, a, { isClosed }) {
      let result;
      try {
        result = await askAndWait(chatId, { tool: String(a.tool_name || a.toolName || 'tool'), input: a.input, toolUseId: typeof a.tool_use_id === 'string' ? a.tool_use_id : null, raw: a }, { isClosed });
      } catch (e) {
        result = { behavior: 'deny', message: `domek.sh could not ask: ${e.message}` };
      }
      // exactly one text block, no structuredContent (code.claude.com/docs/en/errors)
      return { content: [{ type: 'text', text: JSON.stringify(result) }] };
    },
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const i = process.argv.indexOf('--chat');
  const chatId = i > 0 ? process.argv[i + 1] : envVar('APPROVE_CHAT');
  if (!chatId) {
    process.stderr.write('usage: approve-mcp.js --chat <chatId>\n');
    process.exit(2);
  }
  serveApprove({ chatId }).then(() => setTimeout(() => process.exit(0), 400));
}
