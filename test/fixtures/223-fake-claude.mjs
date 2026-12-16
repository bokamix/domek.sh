#!/usr/bin/env node
// A fake claude for 223 (test/assistant-terminal.test.js and 223-assistant-terminal.mjs): interactive in a PTY like
// Claude Code – it runs the hooks of its --settings file, writes its transcript and starts the MCP server of its
// --mcp-config for real – and `-p` (a chat turn, summaries). FAKE_ARGV: a file its arguments are added to;
// FAKE_TRUST: a file – while it exists the start asks whether the folder is trusted (Enter = yes, the file goes).
// What is typed: /clear · "draft <project>|<session>|<text>" (send_message of domek-control) · "ask" (a permission
// question) · "slow …" (a turn of 4 s) · anything else: an answer.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';

const a = process.argv.slice(2);
const at = (f) => (a.includes(f) ? a[a.indexOf(f) + 1] : a.find((x) => x.startsWith(`${f}=`))?.slice(f.length + 1) || null);
if (process.env.FAKE_ARGV && !a.includes('--version')) fs.appendFileSync(process.env.FAKE_ARGV, `${JSON.stringify(a)}\n`);
if (a.includes('--version')) console.log('2.1.340 (Claude Code)');
else if (a.includes('-p')) {
  let input = '';
  process.stdin.on('data', (d) => (input += d));
  process.stdin.on('end', () => {
    const sid = at('--session-id') || at('--resume');
    const text = `chat answer: ${input.split('\n')[0].slice(0, 80)}`;
    if (a.includes('--json-schema')) return console.log(JSON.stringify({ type: 'result', subtype: 'success', structured_output: { summary: 'fake', steps: [], files: [], todo: [] } }));
    for (const o of [{ type: 'system', subtype: 'init', session_id: sid }, { type: 'assistant', message: { content: [{ type: 'text', text }] } }, { type: 'result', subtype: 'success', is_error: false, result: text, session_id: sid }]) console.log(JSON.stringify(o));
  });
} else live();

function live() {
  let sid = at('--session-id') || at('--resume');
  const cwd = process.cwd();
  const folder = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', cwd.replace(/[^A-Za-z0-9]/g, '-'));
  fs.mkdirSync(folder, { recursive: true });
  const file = () => path.join(folder, `${sid}.jsonl`);
  const add = (o) => fs.appendFileSync(file(), `${JSON.stringify({ cwd, sessionId: sid, version: '2.1.340', isSidechain: false, userType: 'external', timestamp: new Date().toISOString(), uuid: randomUUID(), ...o })}\n`);
  const settings = at('--settings') ? JSON.parse(fs.readFileSync(at('--settings'), 'utf8')) : null;
  const hook = (ev, stdin = {}) =>
    new Promise((ok) => {
      const h = settings?.hooks?.[ev]?.[0]?.hooks?.[0];
      if (!h) return ok('');
      const p = spawn('/bin/sh', ['-c', h.command], { stdio: ['pipe', 'pipe', 'ignore'] });
      let out = '';
      p.stdout.on('data', (d) => (out += d));
      p.on('exit', () => ok(out));
      p.stdin.end(JSON.stringify({ session_id: sid, transcript_path: file(), cwd, hook_event_name: ev, ...stdin }));
    });
  let mcp = null;
  let n = 0;
  const waits = new Map();
  function tool(name, args) {
    if (!mcp) {
      const s = JSON.parse(fs.readFileSync(at('--mcp-config'), 'utf8')).mcpServers['domek-control'];
      mcp = spawn(s.command, s.args, { env: { ...process.env, ...s.env }, stdio: ['pipe', 'pipe', 'ignore'] });
      let buf = '';
      mcp.stdout.on('data', (d) => {
        buf += d;
        for (let i; (i = buf.indexOf('\n')) >= 0; buf = buf.slice(i + 1)) {
          try {
            const m = JSON.parse(buf.slice(0, i));
            waits.get(m.id)?.(m);
          } catch {}
        }
      });
      mcp.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: ++n, method: 'initialize', params: {} })}\n`);
    }
    return new Promise((ok) => {
      waits.set(++n, ok);
      mcp.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: n, method: 'tools/call', params: { name, arguments: args } })}\n`);
    });
  }
  const answer = (text) => {
    add({ type: 'assistant', message: { role: 'assistant', model: 'claude-opus-4-8', usage: { input_tokens: 24_000, output_tokens: 300 }, content: [{ type: 'text', text }] } });
    process.stdout.write(`\r\n⏺ ${text.replace(/\n/g, '\r\n')}\r\n\r\n> `);
  };
  async function turn(text) {
    add({ type: 'user', message: { role: 'user', content: text } });
    await hook('UserPromptSubmit', { prompt: text });
    let m;
    if ((m = /^draft (.+?)\|(.+?)\|(.+)$/.exec(text))) {
      const r = await tool('send_message', { project: m[1], session_id: m[2], text: m[3] });
      const t = r.result?.content?.[0]?.text || JSON.stringify(r);
      answer(/"draft_id"/.test(t) ? 'I prepared a message – approve it in domek.sh.' : `NOT A DRAFT: ${t}`);
    } else if (text === 'ask') {
      const out = await hook('PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'ls ~/projects' } });
      answer(/"allow"/.test(out) ? 'Allowed, thank you.' : 'Not allowed.');
    } else {
      await new Promise((ok) => setTimeout(ok, text.startsWith('slow') ? 4000 : 500));
      const next = text.startsWith('What next?');
      answer(next ? 'Two things need you:\n\n1. webshop – the cart session waits for your answer.\n2. blog – last night’s automation failed.' : `Got it: ${text}`);
    }
    await hook('Stop');
  }
  const start = async () => {
    await hook('SessionStart', { source: at('--resume') ? 'resume' : 'startup' });
    process.stdout.write(`\x1b[2J\x1b[H\x1b[1mClaude Code\x1b[0m (fake)\r\n${cwd}\r\n${'─'.repeat(60)}\r\n> `);
    const i = a.findIndex((x, k) => !x.startsWith('-') && !(k && ['--session-id', '--resume', '--settings', '--name'].includes(a[k - 1])));
    if (i >= 0) turn(a[i]);
  };
  let trust = !!process.env.FAKE_TRUST && fs.existsSync(process.env.FAKE_TRUST);
  if (process.stdin.isTTY) process.stdin.setRawMode(true);
  let buf = '';
  if (trust) process.stdout.write(`\x1b[1mQuick safety check:\x1b[0m Is this a project you created or one you trust?\r\n\r\n\x1b[34m❯\x1b[1C1.\x1b[1CYes,\x1b[1CI\x1b[1Ctrust\x1b[1Cthis\x1b[1Cfolder\x1b[0m\r\n  2. No, exit\r\n\r\n Enter to confirm · Esc to cancel\r\n`);
  else start();
  process.stdin.on('data', (d) => {
    for (const ch of String(d).replace(/\x1b\[(20[01]~|[IO])/g, '')) {
      if (ch === '\r' || ch === '\n') {
        if (trust) {
          trust = false;
          fs.rmSync(process.env.FAKE_TRUST, { force: true });
          start();
          buf = '';
          continue;
        }
        const text = buf.trim();
        buf = '';
        if (text === '/clear') {
          sid = randomUUID();
          hook('SessionStart', { source: 'clear' });
          process.stdout.write('\r\n(conversation cleared)\r\n> ');
        } else if (text) turn(text);
      } else if (ch === '\x03') process.exit(0);
      else if (ch >= ' ') {
        buf += ch;
        process.stdout.write(ch);
      }
    }
  });
}
