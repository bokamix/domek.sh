#!/usr/bin/env node
// Fake `claude` for the Inbox tests (028 e2) – never the real CLI. The verifier answers "done"; a run executes the
// "CMD:" lines of its prompt through the MCP server of --mcp-config:
//   write <file> <text…>                  writes a file (relative to the cwd)
//   submit <name> <path>                  submit_output with a file
//   value <name> <text…>                  submit_output with a value
//   ask <name> <type> <opt1|opt2|-> <question…>   request_input (type text | choice | file)
// When request_input is not answered in time ("No answer yet"), the rest of the commands is kept per session and runs
// on the --resume that carries the answer (that is how a continued run delivers its outputs).
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

const a = process.argv.slice(2);
const at = (f) => (a.includes(f) ? a[a.indexOf(f) + 1] : null);
const stateDir = path.join(process.env.ZENOBLUE_HOME || process.env.CCS_HOME || '/nonexistent', 'fake-claude-state');
let input = '';
process.stdin.on('data', (d) => (input += d));
process.stdin.on('end', async () => {
  const out = (o) => console.log(JSON.stringify(o));
  if (a.includes('--json-schema')) {
    out({ type: 'result', subtype: 'success', total_cost_usd: 0.001, structured_output: { status: 'done', summary: 'confirmed', steps: ['x'], suggestions: [] } });
    return;
  }
  const sid = at('--session-id') || at('--resume');
  out({ type: 'system', subtype: 'init', session_id: sid });
  const stateFile = path.join(stateDir, `${sid}.json`);
  let cmds;
  if (a.includes('--resume')) {
    try {
      cmds = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    } catch {
      cmds = [];
    }
    out({ type: 'assistant', message: { content: [{ type: 'text', text: `got: ${input.split('\n')[0]}` }] } });
  } else cmds = input.split('\n').filter((l) => l.startsWith('CMD: ')).map((l) => l.slice(5).split(' '));
  let last = a.includes('--resume') ? `resumed: ${input.split('\n')[0]}` : 'echo';
  if (cmds.length && at('--mcp-config')) {
    const cfg = JSON.parse(fs.readFileSync(at('--mcp-config'), 'utf8'));
    const s = cfg.mcpServers.domek;
    const srv = spawn(s.command, s.args, { env: { ...process.env, ...s.env }, stdio: ['pipe', 'pipe', 'inherit'] });
    let buf = '';
    let nextId = 1;
    const waiting = new Map();
    srv.stdout.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const m = JSON.parse(buf.slice(0, i));
        buf = buf.slice(i + 1);
        waiting.get(m.id)?.(m);
      }
    });
    const rpc = (method, params) =>
      new Promise((ok) => {
        const id = nextId++;
        waiting.set(id, ok);
        srv.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      });
    await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fake', version: '1' } });
    const tool = async (name, args) => (await rpc('tools/call', { name, arguments: args })).result.content[0].text;
    while (cmds.length) {
      const [cmd, x, ...rest] = cmds.shift();
      if (cmd === 'write') {
        fs.writeFileSync(path.resolve(x), rest.join(' '));
        continue;
      }
      if (cmd === 'submit') last = await tool('submit_output', { name: x, path: rest[0] });
      if (cmd === 'value') last = await tool('submit_output', { name: x, value: rest.join(' ') });
      if (cmd === 'ask') {
        const [type, opts, ...q] = rest;
        last = await tool('request_input', { name: x, type, ...(opts && opts !== '-' ? { options: opts.split('|') } : {}), question: q.join(' ') });
        if (/^No answer yet/.test(last)) {
          fs.mkdirSync(stateDir, { recursive: true });
          fs.writeFileSync(stateFile, JSON.stringify(cmds));
          out({ type: 'assistant', message: { content: [{ type: 'text', text: last }] } });
          break;
        }
      }
      out({ type: 'assistant', message: { content: [{ type: 'text', text: last }] } });
    }
    srv.stdin.end();
  }
  out({ type: 'result', subtype: 'success', is_error: false, result: last, total_cost_usd: 0.01, num_turns: 1, session_id: sid, permission_denials: [] });
});
