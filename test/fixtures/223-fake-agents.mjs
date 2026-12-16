#!/usr/bin/env node
// Fake Hermes, Codex and Antigravity for 223 e2 (test/assistant-agents.test.js, 223-assistant-terminal.mjs): interactive in
// a PTY, each keeps its conversation where the real one does (state.db + breadcrumb / a rollout file / a transcript + the
// --log-file) and starts its MCP servers for real from its own configuration – the user's file with what this session adds:
//   Hermes       $HERMES_HOME/config.yaml under $HERMES_MANAGED_DIR/config.yaml, the server's env filtered (PATH, HOME …)
//   Codex        $CODEX_HOME/config.toml under the -c overrides
//   Antigravity  ~/.gemini/config/mcp_config.json and <folder>/.agents/mcp_config.json; permissions of --settings
// Which one: the file's name (fake-hermes.mjs, fake-codex.mjs, fake-agy.mjs). FAKE_ARGV: a file with { agent, argv, env }
// of every start; FAKE_TRUST_<AGENT>: a file – while it exists the start asks whether the folder is trusted.
// What is typed: "draft <project>|<session>|<text>" (send_message of the session's server) · "global <same>" (of a server
// named domek-control in the user's own file, with what the session lays over it) · "raw <same>" (that entry exactly as
// the user has it – no marker, nothing denied: only its process tree says whose it is) · anything else: an answer. REPO: the checkout (its small config readers).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';

const me = /hermes/.test(process.argv[1]) ? 'hermes' : /codex/.test(process.argv[1]) ? 'codex' : 'agy';
const a = process.argv.slice(2);
const at = (f) => (a.includes(f) ? a[a.indexOf(f) + 1] : null);
if (a.includes('--version')) {
  console.log(process.env.FAKE_OLD === me ? { hermes: 'Hermes Agent v0.10.0 (2026.4.1)', codex: 'codex-cli 0.1.0', agy: '1.4.0' }[me] : { hermes: 'Hermes Agent v0.23.5 (2026.9.24) · stable', codex: 'codex-cli 0.140.0', agy: '1.5.32' }[me]);
  process.exit(0);
}
if (process.env.FAKE_ARGV) fs.appendFileSync(process.env.FAKE_ARGV, `${JSON.stringify({ agent: me, argv: a, managed: process.env.HERMES_MANAGED_DIR || null })}\n`);
const read = (f) => {
  try {
    return fs.readFileSync(f, 'utf8');
  } catch {
    return '';
  }
};
const json = (f) => JSON.parse(read(f) || '{}');
const merge = (x, y) => {
  const out = { ...x };
  for (const [k, v] of Object.entries(y)) out[k] = v && typeof v === 'object' && !Array.isArray(v) && out[k] && typeof out[k] === 'object' ? merge(out[k], v) : v;
  return out;
};

// ---------- the conversation ----------
const store = {
  hermes() {
    const home = process.env.HERMES_HOME;
    const db = path.join(home, 'state.db');
    const sid = at('--resume') || `local-${randomUUID().slice(0, 8)}`;
    const q = (v) => `'${String(v).replace(/'/g, "''")}'`;
    const tty = execFileSync('tty', { stdio: ['inherit', 'pipe', 'ignore'], encoding: 'utf8' }).trim();
    fs.mkdirSync(path.join(home, 'terminal-sessions'), { recursive: true });
    fs.writeFileSync(path.join(home, 'terminal-sessions', `tty-${tty.replace(/^\/+|\/+$/g, '').replace(/[^A-Za-z0-9._-]/g, '-')}`), JSON.stringify({ session_id: sid, cwd: process.cwd(), ts: Date.now() / 1000 }));
    const add = (role, text) =>
      execFileSync('sqlite3', [db], {
        input: `PRAGMA journal_mode=WAL;\nCREATE TABLE IF NOT EXISTS messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, role TEXT NOT NULL, content TEXT, tool_call_id TEXT, tool_calls TEXT, tool_name TEXT, timestamp REAL NOT NULL, reasoning TEXT, active INTEGER NOT NULL DEFAULT 1);\nINSERT INTO messages (session_id, role, content, timestamp) VALUES (${q(sid)}, ${q(role)}, ${q(text)}, ${Date.now() / 1000});`,
        stdio: ['pipe', 'ignore', 'ignore'],
      });
    return { user: (t) => add('user', t), answer: (t) => add('assistant', t) };
  },
  codex() {
    const now = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const day = path.join(process.env.CODEX_HOME, 'sessions', String(now.getFullYear()), pad(now.getMonth() + 1), pad(now.getDate()));
    fs.mkdirSync(day, { recursive: true });
    let file = null;
    const ri = a.indexOf('resume');
    if (ri >= 0) file = path.join(day, fs.readdirSync(day).find((f) => f.endsWith(`${a[ri + 1]}.jsonl`)));
    const line = (type, payload) => fs.appendFileSync(file, `${JSON.stringify({ timestamp: new Date().toISOString(), type, payload })}\n`);
    return {
      user(t) {
        if (!file) {
          const id = randomUUID();
          file = path.join(day, `rollout-${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}T${pad(now.getHours())}-${pad(now.getMinutes())}-${pad(now.getSeconds())}-${id}.jsonl`);
          line('session_meta', { id, timestamp: new Date().toISOString(), cwd: process.cwd(), originator: 'codex_cli_rs', cli_version: '0.140.0', source: 'cli' });
        }
        line('event_msg', { type: 'task_started', turn_id: 't' });
        line('turn_context', { cwd: process.cwd(), model: 'gpt-5-codex' });
        line('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: t }] });
      },
      answer(t) {
        line('response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: t }] });
        line('event_msg', { type: 'task_complete', turn_id: 't', last_agent_message: t });
      },
    };
  },
  agy() {
    const home = process.env.DOMEK_AGY_HOME || process.env.ZENOBLUE_AGY_HOME;
    const log = at('--log-file');
    let conv = at('--resume');
    const tr = () => path.join(home, 'brain', conv, '.system_generated', 'logs', 'transcript.jsonl');
    const put = (o) => fs.appendFileSync(tr(), `${JSON.stringify({ step_index: read(tr()).split('\n').length - 1, created_at: new Date().toISOString(), status: 'DONE', ...o })}\n`);
    if (log) fs.appendFileSync(log, 'I1204 23:30:59.171046      52 server.go:2986] Starting language server process\n');
    return {
      user(t) {
        if (!conv) {
          conv = randomUUID();
          fs.mkdirSync(path.dirname(tr()), { recursive: true });
          if (log) fs.appendFileSync(log, `I1204 23:31:24.522645     718 server.go:1270] Created conversation ${conv} (backend=BACKEND_TYPE_UNSPECIFIED)\n`);
        }
        fs.appendFileSync(path.join(home, 'history.jsonl'), `${JSON.stringify({ display: t, timestamp: Date.now(), workspace: process.cwd(), conversationId: conv })}\n`);
        put({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: `<USER_REQUEST>\n${t}\n</USER_REQUEST>` });
      },
      answer: (t) => put({ source: 'MODEL', type: 'PLANNER_RESPONSE', model: 'gemini-x', input_tokens: 120, output_tokens: 20, content: t }),
    };
  },
};

// ---------- the configuration of this session ----------
async function servers() {
  if (me === 'hermes') {
    const { hermesMcpEntry } = await import(path.join(process.env.REPO, 'src/agents/agent-mcp.js'));
    const own = hermesMcpEntry(read(path.join(process.env.HERMES_HOME, 'config.yaml')), 'domek-control');
    const managed = process.env.HERMES_MANAGED_DIR ? json(path.join(process.env.HERMES_MANAGED_DIR, 'config.yaml')).mcp_servers || {} : {};
    const s = merge(own ? { 'domek-control': { command: own.command, args: own.args, enabled: own.enabled } } : {}, managed)['domek-control'];
    return s?.enabled === false ? {} : { session: s, global: s, raw: own };
  }
  if (me === 'codex') {
    const own = read(path.join(process.env.CODEX_HOME, 'config.toml'));
    const line = (k) => new RegExp(`^${k} = (.*)$`, 'm').exec(own)?.[1];
    let s = line('command') ? { command: JSON.parse(line('command')), args: JSON.parse(line('args')) } : {};
    const raw = s;
    a.forEach((x, i) => {
      if (x !== '-c') return;
      const [key, v] = [a[i + 1].slice(0, a[i + 1].indexOf('=')), a[i + 1].slice(a[i + 1].indexOf('=') + 1)];
      const p = key.split('.');
      if (p[0] !== 'mcp_servers' || p[1] !== 'domek-control') throw new Error(`unknown override ${key}`);
      s = merge(s, p.slice(2).reduceRight((o, k) => ({ [k]: o }), JSON.parse(v)));
    });
    return { session: s, global: s, raw };
  }
  const global = json(path.join(os.homedir(), '.gemini', 'config', 'mcp_config.json')).mcpServers?.['domek-control'];
  return { session: json(path.join(process.cwd(), '.agents', 'mcp_config.json')).mcpServers?.['domek-assistant'], global, raw: global };
}
const denied = (server, tool) => me === 'agy' && at('--settings') && (json(at('--settings')).permissions?.deny || []).includes(`mcp(${server}/${tool})`);

async function sendMessage(which, args) {
  const s = (await servers())[which];
  if (!s) return 'no such server';
  if (which === 'global' && denied('domek-control', 'send_message')) return 'denied by a permission rule';
  // Hermes gives a server a small environment of its own
  const base = me === 'hermes' ? { PATH: process.env.PATH, HOME: process.env.HOME, HERMES_HOME: process.env.HERMES_HOME, ...(which === 'raw' ? { CCS_HOME: process.env.CCS_HOME } : {}) } : process.env;
  const p = spawn(s.command, s.args, { env: { ...base, ...s.env }, stdio: ['pipe', 'pipe', 'ignore'] });
  return new Promise((ok) => {
    let buf = '';
    p.stdout.on('data', (d) => {
      buf += d;
      for (const l of buf.split('\n')) {
        try {
          const m = JSON.parse(l);
          if (m.id === 2) (ok(m.result?.content?.[0]?.text || l), p.kill());
        } catch {}
      }
    });
    for (const m of [{ id: 1, method: 'initialize', params: {} }, { id: 2, method: 'tools/call', params: { name: 'send_message', arguments: args } }]) p.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...m })}\n`);
  });
}

// ---------- the screen ----------
const out = (t) => process.stdout.write(t.replace(/\n/g, '\r\n'));
const s = store[me]();
async function turn(text) {
  s.user(text);
  const m = /^(draft|global|raw) (.+?)\|(.+?)\|(.+)$/.exec(text);
  let t;
  if (m) {
    const r = await sendMessage(m[1] === 'draft' ? 'session' : m[1], { project: m[2], session_id: m[3], text: m[4] });
    t = /"draft_id"/.test(r) ? 'I prepared a message – approve it in domek.sh.' : /denied/.test(r) ? `Refused: ${r}` : `NOT A DRAFT: ${r}`;
  } else {
    await new Promise((ok) => setTimeout(ok, 300));
    t = text.startsWith('What next?') ? 'Two things need you:\n\n1. webshop – the cart session waits for your answer.\n2. blog – last night’s automation failed.' : `Got it: ${text}`;
  }
  s.answer(t);
  out(`\n● ${t}\n\n> `);
}
const NAME = { hermes: 'Hermes Agent', codex: 'OpenAI Codex', agy: 'Antigravity' }[me];
const ASK = {
  codex: 'Folder access\n\n  Trust this folder? Codex can read, edit, and run files here, subject to your permission settings. Folder settings can\n  run code automatically, even without a model request. Continue only if you trust these files. Your trust decision will be saved.\n\n› 1. Trust and continue\n  2. Quit\n\n  enter continue · esc quit · ctrl+c quit\n',
  agy: `Do you trust the contents of this project?\n\n${process.cwd()}\n\nAntigravity requires permission to read, edit, and execute files here.\n\n\x1b[94m> Yes, I trust this folder\x1b[m\n  No, exit\n\n\x1b[90m↑/↓ Navigate · enter Confirm\x1b[m\n`,
}[me];
const trustFile = process.env[`FAKE_TRUST_${me.toUpperCase()}`];
let trust = !!ASK && !!trustFile && fs.existsSync(trustFile);
const start = () => {
  out(`\x1b[2J\x1b[H\x1b[1m${NAME}\x1b[0m (fake)\n${process.cwd()}\n${'─'.repeat(60)}\n> `);
  const dash = a.indexOf('--');
  const first = me === 'codex' && dash >= 0 ? a[dash + 1] : a.find((x) => x.startsWith('--prompt-interactive='))?.slice('--prompt-interactive='.length);
  if (first) turn(first);
};
process.stdin.setRawMode?.(true);
if (trust) out(`\x1b[2J\x1b[H${ASK}`);
else start();
let buf = '';
let pasting = false;
process.stdin.on('data', (d) => {
  for (const part of String(d).split(/(\x1b\[20[01]~|\x1b\[[IO])/)) {
    if (part === '\x1b[200~') pasting = true;
    else if (part === '\x1b[201~') pasting = false;
    else if (!/^\x1b\[[IO]$/.test(part))
      for (const ch of part) {
        if (ch === '\r' && !pasting) {
          if (trust) {
            trust = false;
            buf = '';
            fs.rmSync(trustFile, { force: true });
            start();
            continue;
          }
          const text = buf.trim();
          buf = '';
          if (text) turn(text);
        } else if (ch === '\x03') process.exit(0);
        else if (ch >= ' ' || ch === '\n' || ch === '\r') {
          buf += ch;
          process.stdout.write(ch);
        }
      }
  }
});
