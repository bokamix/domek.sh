// the registry of agent adapters (src/agents/) – the contract every adapter keeps, and that the sessions of EVERY
// agent (started in domek.sh and started outside it) show in the project's history (appdata projectView) and in the
// journal. Fake homes only: CLAUDE_CONFIG_DIR, HERMES_HOME, ZENOBLUE_AGY_HOME in a temp folder; a fake `claude` writes
// what the journal model was given.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { projectDataPath as dataPathOf } from '../src/core/migrate.js'; // the data folder may be in ~/.domek/projects/

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zb-adapters-')));
const fake = path.join(tmp, 'fake-claude.mjs');
fs.writeFileSync(
  fake,
  `#!/usr/bin/env node
import fs from 'node:fs';
let input = '';
process.stdin.on('data', (d) => (input += d));
process.stdin.on('end', () => {
  fs.writeFileSync(process.cwd() + '/last-input.txt', input);
  console.log(JSON.stringify({ type: 'result', subtype: 'success', total_cost_usd: 0.001, structured_output: { title: 't', summary: 's', points: [] } }));
});
`,
);
fs.chmodSync(fake, 0o755);
const agyHome = path.join(tmp, 'agy');
// a fake `agy` – the CI machine has no Antigravity installed (a session plan needs the command to exist)
const fakeAgy = path.join(tmp, 'fake-agy');
fs.writeFileSync(fakeAgy, '#!/bin/sh\nexit 0\n');
fs.chmodSync(fakeAgy, 0o755);
Object.assign(process.env, {
  ZENOBLUE_AGY_BIN: fakeAgy,
  CCS_CLAUDE_BIN: fake,
  CCS_HOME: path.join(tmp, 'home'),
  CCS_NO_DISCOVERY: '1',
  CLAUDE_CONFIG_DIR: path.join(tmp, 'claude'),
  HERMES_HOME: path.join(tmp, 'hermes'),
  ZENOBLUE_AGY_HOME: agyHome,
  DOMEK_EXPERIMENTAL_CODEX: '1', // 189: Codex is in the registry only with the flag – the contract covers it too
});

const { ADAPTERS, ADAPTER_IDS, ADAPTER_CONTRACT, adapterOf, agentOf, chatAgentIds } = await import('../src/agents/index.js');
const { CHAT_AGENTS, reviewAgentFor } = await import('../src/core/config.js');
const { AGENT_SETUP, AGENT_IDS } = await import('../src/agents/agents.js');
const { AGENTS, TASK_AGENTS } = await import('../src/core/config.js');
const { saveConfig } = await import('../src/core/config.js');
const { saveRun, dataDir } = await import('../src/core/store.js');
const ext = await import('../src/sessions/external.js');
const data = await import('../src/appdata.js');
const { journalTick, _resetJournalThrottle } = await import('../src/sessions/journal.js');

let sqlite = null;
try {
  sqlite = createRequire(import.meta.url)('node:sqlite');
} catch {}

const keep = setInterval(() => {}, 1000); // the fake claude is detached (unref) – hold the event loop
after(() => {
  clearInterval(keep);
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('contract: every agent of the registry has the required fields and functions, and an AGENT_SETUP entry', () => {
  assert.deepEqual([...ADAPTER_IDS], Object.keys(ADAPTERS));
  // 187 e1: an automations-only agent (taskOnly – Codex until e2) has no session part and no setup entry yet
  const full = ADAPTER_IDS.filter((id) => !ADAPTERS[id].taskOnly);
  assert.deepEqual([...full].sort(), [...AGENT_IDS()].sort(), 'the registry and AGENT_SETUP list the same agents');
  for (const id of ADAPTER_IDS) {
    const a = ADAPTERS[id];
    assert.equal(a.id, id);
    assert.ok(TASK_AGENTS.includes(id), `${id} runs automations (config.js TASK_AGENTS)`);
    if (a.taskOnly) {
      assert.ok(!AGENTS.includes(id), `${id}: automations only – not a session agent yet`);
      assert.equal(a.label, data.FORM_OPTIONS.agentLabels[id], `${id}: one display name`);
    } else {
      assert.ok(AGENTS.includes(id), `${id} is a session agent in config.js`);
      assert.ok(AGENT_SETUP[id], `${id} has an AGENT_SETUP entry`);
      assert.equal(a.label, AGENT_SETUP[id].label, `${id}: one display name`);
    }
    // a section of the contract: strings (non-empty / optional), booleans, functions, arrays
    const check = (obj, spec, where) => {
      for (const k of spec.strings || []) assert.ok(typeof obj[k] === 'string' && obj[k], `${where}${k} is a string`);
      for (const k of spec.optionalStrings || []) assert.equal(typeof obj[k], 'string', `${where}${k} is a string`);
      for (const k of spec.booleans || []) assert.equal(typeof obj[k], 'boolean', `${where}${k} is a boolean`);
      for (const k of spec.functions || []) assert.equal(typeof obj[k], 'function', `${where}${k}() exists`);
      for (const k of spec.arrays || []) assert.ok(Array.isArray(obj[k]) && obj[k].length, `${where}${k} is a list`);
    };
    check(a, ADAPTER_CONTRACT, `${id}.`);
    assert.ok(a.logFile === null || /^[a-z]+$/.test(a.logFile), `${id}.logFile is null or a file extension`);
    for (const part of ['external', 'run', 'review', 'chat', 'live', 'bg']) {
      const spec = ADAPTER_CONTRACT[part];
      if (spec.nullable && a[part] === null) continue;
      assert.ok(a[part] && typeof a[part] === 'object', `${id}.${part} is an object${spec.nullable ? ' or null' : ''}`);
      check(a[part], spec, `${id}.${part}.`);
    }
    // the argv builders keep the agent's CLI in front
    const parts = [`/bin/${a.bin}`];
    const start = a.startArgs({ parts, extra: ['--x'], logPath: '/tmp/l' });
    assert.equal(start.argv[0], parts[0]);
    assert.ok(start.argv.includes('--x'));
    const run = { id: 'r', sessionId: id === 'hermes' ? '20261130_100000_aa' : randomUUID(), name: 'n' };
    // (Codex resumes with a subcommand: codex resume <id>)
    assert.deepEqual(a.continueArgs({ parts, run }).slice(-2), [id === 'codex' ? 'resume' : '--resume', run.sessionId]);
    assert.ok(a.wakeArgs({ parts, run, logPath: '/tmp/l' }).includes(run.sessionId));
    assert.equal(a.liveFirstPrompt(null), '');
  }
  // what is not an agent – and an old entry without one – is Claude's
  assert.equal(agentOf({}), 'claude');
  assert.equal(agentOf({ agent: 'shell' }), 'claude');
  assert.equal(agentOf({ agent: 'nope' }), 'claude');
  // config.js keeps a plain list of chat agents (it loads before the registry) – the same as the adapters' chat part
  assert.deepEqual([...CHAT_AGENTS], chatAgentIds());
  for (const id of ADAPTER_IDS) assert.equal(reviewAgentFor(id), ADAPTERS[id].review ? id : 'claude', `${id}: its review agent`);
  // the desktop page's copy (FORM_OPTIONS.agents) – every agent, with its label
  assert.deepEqual(data.FORM_OPTIONS.agents.map((a) => [a.id, a.label]), ADAPTER_IDS.map((id) => [id, ADAPTERS[id].label]));
  assert.equal(adapterOf('antigravity').bin, 'agy');
  assert.equal(adapterOf({ agent: 'hermes' }).short, 'Hermes');
});

// ---------- fixtures: one session of each agent run outside Zeno Blue in the folder ----------
const ago = (min) => Date.now() - min * 60000;
const iso = (min) => new Date(ago(min)).toISOString();
function claudeOutside(dir, prompt) {
  const id = randomUUID();
  const f = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', ext.encodeClaudeDir(dir));
  fs.mkdirSync(f, { recursive: true });
  const base = { cwd: dir, sessionId: id, isSidechain: false };
  const lines = [
    { ...base, type: 'user', timestamp: iso(40), message: { role: 'user', content: prompt } },
    { ...base, type: 'assistant', timestamp: iso(39), message: { model: 'claude-x', role: 'assistant', content: [{ type: 'text', text: 'Done.' }] } },
  ];
  const p = path.join(f, `${id}.jsonl`);
  fs.writeFileSync(p, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  fs.utimesSync(p, ago(30) / 1000, ago(30) / 1000);
  return id;
}
function hermesOutside(dir, prompt) {
  const id = `20261207_0900${String(Math.floor(Math.random() * 90) + 10)}_ab`;
  fs.mkdirSync(process.env.HERMES_HOME, { recursive: true });
  const db = new sqlite.DatabaseSync(path.join(process.env.HERMES_HOME, 'state.db'));
  db.exec(`CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, source TEXT NOT NULL, title TEXT, model TEXT, parent_session_id TEXT, started_at REAL NOT NULL, ended_at REAL, message_count INTEGER DEFAULT 0, cwd TEXT, last_activity_at REAL);
    CREATE TABLE IF NOT EXISTS messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, role TEXT NOT NULL, content TEXT, tool_call_id TEXT, tool_calls TEXT, tool_name TEXT, timestamp REAL NOT NULL, active INTEGER NOT NULL DEFAULT 1);`);
  const s = ago(40) / 1000;
  db.prepare('INSERT INTO sessions (id, source, title, model, parent_session_id, started_at, ended_at, message_count, cwd, last_activity_at) VALUES (?,?,?,?,?,?,?,?,?,?)').run(id, 'cli', null, 'm1', null, s, ago(30) / 1000, 2, dir, ago(30) / 1000);
  const msg = db.prepare('INSERT INTO messages (session_id, role, content, tool_calls, timestamp) VALUES (?,?,?,?,?)');
  msg.run(id, 'user', prompt, null, s);
  msg.run(id, 'assistant', 'Done.', null, s + 5);
  db.close();
  return id;
}
/** An agy conversation: its transcript (brain/…), and agy's metadata cache naming its folder (unless inCache: false). */
function agyConversation(dir, prompt, { inCache = true, internal = false, min = 30 } = {}) {
  const id = randomUUID();
  const tr = path.join(agyHome, 'brain', id, '.system_generated', 'logs', 'transcript.jsonl');
  fs.mkdirSync(path.dirname(tr), { recursive: true });
  const step = (o) => JSON.stringify({ status: 'DONE', created_at: iso(min + 10), ...o });
  fs.writeFileSync(tr, [step({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: `<USER_REQUEST>\n${prompt}\n</USER_REQUEST>` }), step({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', model: 'gemini-x', content: 'Done.' })].join('\n') + '\n');
  fs.utimesSync(tr, ago(min) / 1000, ago(min) / 1000);
  const metaFile = path.join(agyHome, 'cache', 'conversation_metadata.json');
  fs.mkdirSync(path.dirname(metaFile), { recursive: true });
  let meta = { conversations: {} };
  try {
    meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
  } catch {}
  if (inCache) {
    meta.conversations[id] = internal
      ? { is_internal: true, last_modified_time: iso(min) }
      : { summary: { ID: id, Title: prompt, Preview: prompt, NumSteps: 2, UpdatedAt: iso(min), WorkspaceURIs: [`file://${encodeURI(dir)}`] }, is_internal: false, last_modified_time: iso(min) };
    fs.writeFileSync(metaFile, JSON.stringify(meta));
  }
  // agy's prompt history: the first message has no conversation id, a later one has it
  const hist = path.join(agyHome, 'history.jsonl');
  fs.appendFileSync(hist, JSON.stringify({ display: prompt, timestamp: ago(min + 10), workspace: dir }) + '\n');
  fs.appendFileSync(hist, JSON.stringify({ display: 'and more', timestamp: ago(min + 5), workspace: dir, conversationId: id }) + '\n');
  return id;
}
const OUTSIDE = { claude: claudeOutside, hermes: hermesOutside, antigravity: (dir, p) => agyConversation(dir, p) };

function project() {
  const dir = fs.mkdtempSync(path.join(tmp, 'p-'));
  saveConfig(dir, { schedules: [] });
  dataDir(dir);
  return dir;
}

test('108: Antigravity sessions run outside Zeno Blue – listed for their folder only, viewable, not continued as a chat', () => {
  const dir = project();
  const other = project();
  const mine = agyConversation(dir, 'tidy the readme');
  const later = agyConversation(dir, 'not in the cache yet', { inCache: false, min: 20 });
  agyConversation(dir, 'internal', { internal: true });
  const elsewhere = agyConversation(other, 'another folder');
  const known = agyConversation(dir, 'run by Zeno', { min: 25 });
  ext.clearExternalCache();
  const list = ext.listExternal(dir, { known: new Set([known]) }).filter((x) => x.agent === 'antigravity');
  assert.deepEqual(list.map((x) => x.sessionId), [later, mine]);
  assert.equal(list[1].title, 'tidy the readme');
  assert.equal(list[0].title, 'not in the cache yet'); // from its transcript's first message
  assert.equal(list[1].active, false);
  const v = ext.externalSession(dir, 'antigravity', mine);
  assert.equal(v.ok, true, v.error);
  assert.equal(v.agent, 'antigravity');
  assert.deepEqual(v.entries.map((e) => [e.role, e.text]), [['user', 'tidy the readme'], ['assistant', 'Done.']]);
  // a conversation of another folder, a bad id: refused
  assert.equal(ext.externalSession(dir, 'antigravity', elsewhere).ok, false);
  assert.equal(ext.externalSession(dir, 'antigravity', '../../etc/passwd').ok, false);
  // agy has no chat mode here – Continue says how to go on, and starts nothing
  const c = ext.externalContinue(dir, 'antigravity', mine, 'go on');
  assert.equal(c.ok, false);
  assert.match(c.error, /agy --resume/);
  // Continue in a terminal – a new session entry that resumes that conversation (argv from the server only)
  const hub = { dirs: () => [dir, other], engines: new Map() };
  const plan = data.externalSessionPlan(hub, dir, `ext-antigravity-${mine}`);
  assert.equal(plan.agent, 'antigravity');
  assert.deepEqual(plan.argv.slice(-2), ['--resume', mine]);
  assert.ok(plan.argv.includes('--log-file'));
  assert.equal(plan.run.sessionId, mine, 'the entry knows the conversation it resumes');
  assert.throws(() => data.externalSessionPlan(hub, dir, `ext-antigravity-${elsewhere}`), /no such/);
  assert.throws(() => data.externalSessionPlan(hub, dir, 'ext-antigravity-../../etc'), /invalid session id/);
  assert.throws(() => data.externalSessionPlan(hub, dir, `ext-nope-${mine}`), /no such session/);
});

test('108: the sessions of every agent – in Zeno Blue and outside it – show in the project view and in the journal under their own agent', { skip: !sqlite && 'node:sqlite not available' }, async () => {
  const SESSION_IDS = ADAPTER_IDS.filter((id) => !ADAPTERS[id].taskOnly); // (187 e1: Codex runs automations only)
  _resetJournalThrottle();
  const dir = project();
  const outside = {};
  // (187 e2: Codex threads started outside domek.sh are not listed yet – no outside session for it)
  const OUTSIDE_IDS = SESSION_IDS.filter((id) => OUTSIDE[id]);
  for (const id of OUTSIDE_IDS) outside[id] = OUTSIDE[id](dir, `outside work of ${id}`);
  // a domek.sh session of each agent (closed, summarized)
  SESSION_IDS.forEach((id, i) =>
    saveRun(dir, { id: `20261207-0900${i}0-session-${id.slice(0, 4)}`, kind: 'session', trigger: 'custom', agent: id, name: `Custom session: zeno work of ${id}`, prompt: `zeno work of ${id}`, startedAt: iso(50), finishedAt: iso(45), status: 'success', recap: { state: 'done', summary: `summary of ${id}`, steps: [], files: [], todo: [] } }),
  );
  // an Antigravity session whose copy of the transcript is missing: the journal reads agy's own transcript
  const conv = agyConversation(dir, 'agy work without a copy', { inCache: false });
  saveRun(dir, { id: '20261207-090900-session-nocp', kind: 'session', trigger: 'custom', agent: 'antigravity', sessionId: conv, name: 'Custom session', startedAt: iso(50), finishedAt: iso(45), status: 'success' });
  ext.clearExternalCache();

  const hub = { dirs: () => [dir], engines: new Map([[dir, { schedules: [], command: 'claude', projectDir: dir }]]) };
  const rows = data.projectView(hub, dir).runs;
  for (const id of SESSION_IDS) {
    assert.ok(rows.some((r) => r.kind === 'session' && r.agent === id && r.title === `zeno work of ${id}`), `Zeno session of ${id} listed`);
    if (!OUTSIDE_IDS.includes(id)) continue;
    const x = rows.find((r) => r.kind === 'external' && r.agent === id && r.sessionId === outside[id]);
    assert.ok(x, `outside session of ${id} listed`);
    assert.equal(x.name, `outside work of ${id}`);
    assert.equal(ext.externalSession(dir, id, outside[id]).ok, true, `outside session of ${id} opens`);
  }
  // the agy conversation that has a Zeno entry is not listed twice
  assert.ok(!rows.some((r) => r.kind === 'external' && r.sessionId === conv));

  assert.equal(journalTick(dir).action, 'started');
  for (let i = 0; i < 200 && journalTick(dir).action === 'running'; i++) await new Promise((ok) => setTimeout(ok, 25));
  const input = fs.readFileSync(path.join(dir, 'last-input.txt'), 'utf8');
  for (const id of SESSION_IDS) {
    const a = ADAPTERS[id];
    assert.ok(input.includes(`[terminal · ${a.short}] "Custom session: zeno work of ${id}"`), `journal names the Zeno session of ${id} as ${a.short}`);
    if (OUTSIDE_IDS.includes(id)) assert.ok(input.includes(`[${a.label} session started outside domek.sh] "outside work of ${id}"`), `journal names the outside session of ${id}`);
  }
  assert.ok(!input.includes('terminal · Claude] "Custom session: zeno work of antigravity"'));
  assert.ok(input.includes('USER: agy work without a copy'), 'agy transcript read for an entry without its copy');
});
