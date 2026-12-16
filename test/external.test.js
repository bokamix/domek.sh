// External sessions (src/external.js): Claude Code sessions run in the project folder outside zenobot (a temporary
// CLAUDE_CONFIG_DIR with realistic .jsonl files) and Hermes sessions from a temporary HERMES_HOME/state.db.
// Fake claude, temporary CCS_HOME, no discovery – the real ~/.claude and ~/.hermes are never read.
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-ext-')));
const argvLog = path.join(tmp, 'argv.log');
const fake = path.join(tmp, 'fake-claude.mjs');
fs.writeFileSync(
  fake,
  `#!/usr/bin/env node
import fs from 'node:fs';
const a = process.argv.slice(2);
let input = '';
process.stdin.on('data', (d) => (input += d));
process.stdin.on('end', () => {
  input = input.replace(/\\n\\n\\[domek\\.sh\\] Files you create[\\s\\S]*$/, ''); // the per-turn outbox line (022)
  fs.appendFileSync(${JSON.stringify(argvLog)}, JSON.stringify({ argv: a, input, cwd: process.cwd() }) + '\\n');
  const at = (f) => (a.includes(f) ? a[a.indexOf(f) + 1] : null);
  const sid = at('--session-id') || at('--resume');
  const out = (o) => console.log(JSON.stringify(o));
  out({ type: 'system', subtype: 'init', session_id: sid });
  out({ type: 'assistant', message: { content: [{ type: 'text', text: 'continued: ' + input }] } });
  out({ type: 'result', subtype: 'success', is_error: false, result: 'ok', total_cost_usd: 0.01, duration_ms: 10, num_turns: 1, session_id: sid });
});
`,
);
fs.chmodSync(fake, 0o755);
process.env.CCS_CLAUDE_BIN = fake;
process.env.CCS_HOME = path.join(tmp, 'home');
process.env.CCS_NO_DISCOVERY = '1';
process.env.CCS_NO_PTY = '1';
process.env.CLAUDE_CONFIG_DIR = path.join(tmp, 'claude');
process.env.HERMES_HOME = path.join(tmp, 'hermes');

const ext = await import('../src/sessions/external.js');
const { listRuns, saveRun, readStream } = await import('../src/core/store.js');
const { saveConfig } = await import('../src/core/config.js');
const data = await import('../src/appdata.js');
const chat = await import('../src/sessions/chat.js');

const keep = setInterval(() => {}, 1000);
after(() => {
  clearInterval(keep);
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function project(name = 'p-') {
  const dir = fs.mkdtempSync(path.join(tmp, name));
  saveConfig(dir, { schedules: [] });
  return dir;
}
const folderOf = (dir) => {
  const f = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', ext.encodeClaudeDir(dir));
  fs.mkdirSync(f, { recursive: true });
  return f;
};
const ts = (min) => new Date(Date.parse('2026-11-30T10:00:00Z') + min * 60000).toISOString();
/** A realistic Claude Code transcript: summary, meta, a command, prompts, tool use + result. */
function transcript(cwd, { prompt = 'fix the login bug', sidechain = false, empty = false } = {}) {
  const base = { cwd, sessionId: 'x', version: '2.0.0', gitBranch: 'main', isSidechain: sidechain };
  const lines = [
    { type: 'summary', summary: 'Login bug fixed', leafUuid: 'l1' },
    { ...base, type: 'user', isMeta: true, timestamp: ts(0), message: { role: 'user', content: '<local-command-caveat>Caveat</local-command-caveat>' } },
    { ...base, type: 'user', timestamp: ts(0), message: { role: 'user', content: '<command-name>/clear</command-name>' } },
  ];
  if (!empty) {
    lines.push(
      { ...base, type: 'user', timestamp: ts(1), message: { role: 'user', content: prompt } },
      { ...base, type: 'assistant', timestamp: ts(2), message: { model: 'claude-sonnet', role: 'assistant', content: [{ type: 'thinking', thinking: 'hm' }, { type: 'text', text: 'Looking at it.' }, { type: 'tool_use', id: 'tu1', name: 'Read', input: { file_path: 'src/login.js' } }], usage: { input_tokens: 10, output_tokens: 5 } } },
      { ...base, type: 'user', timestamp: ts(3), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'code' }] } },
      { ...base, type: 'assistant', timestamp: ts(4), message: { role: 'assistant', content: [{ type: 'text', text: 'Fixed the check in login.js.' }] } },
    );
  }
  return lines.map((l) => JSON.stringify(l)).join('\n') + '\n';
}
function addSession(dir, opts = {}, { cwd = dir, mtime = null, id = randomUUID(), folder = folderOf(dir) } = {}) {
  const p = path.join(folder, `${id}.jsonl`);
  fs.writeFileSync(p, transcript(cwd, opts));
  if (mtime) fs.utimesSync(p, mtime / 1000, mtime / 1000);
  return id;
}
async function until(fn, ms = 30000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((ok) => setTimeout(ok, 40));
  }
}
const old = Date.now() - 3600e3;

test('encodeClaudeDir: every non-alphanumeric character becomes "-"', () => {
  assert.equal(ext.encodeClaudeDir('/Users/a/.claude/my_proj x'), '-Users-a--claude-my-proj-x');
});

test('listing: title from the first real prompt, start, activity, count; empty, sidechain and foreign cwd skipped', () => {
  const dir = project();
  const a = addSession(dir, { prompt: 'fix the login bug' }, { mtime: old });
  const b = addSession(dir, { prompt: 'add dark mode' }); // just written → active
  addSession(dir, { empty: true }); // only meta/commands
  addSession(dir, { sidechain: true });
  addSession(dir, {}, { cwd: '/somewhere/else' }); // same folder name, another cwd (encoding collision)
  fs.writeFileSync(path.join(folderOf(dir), 'notes.jsonl'), '{}\n'); // not a session id
  ext.clearExternalCache();
  const list = ext.listClaudeExternal(dir);
  assert.deepEqual(list.map((x) => x.sessionId), [b, a]);
  const [xb, xa] = list;
  assert.equal(xa.title, 'fix the login bug');
  assert.equal(xa.active, false);
  assert.equal(xb.active, true);
  assert.equal(xa.messages, 3); // prompt + 2 answers (meta, command and tool calls not counted)
  assert.equal(xa.startedAt, ts(0));
  assert.equal(xa.summary, 'Login bug fixed');
  assert.equal(xa.model, 'claude-sonnet');
});

test('system notes are never a title (035): "[Request interrupted by user…]" skipped, kept in the transcript', async () => {
  const { isSystemNote, titlePrompt } = await import('../src/sessions/session.js');
  for (const t of ['[Request interrupted by user for tool use]', '[Request interrupted by user]', '  [Request cancelled by user]', 'This session is being continued from a previous conversation that ran out of context.'])
    assert.equal(isSystemNote(t), true, t);
  for (const t of ['Elo', 'fix [Request interrupted by user] handling', '[WIP] add tests', '', null]) assert.equal(isSystemNote(t), false, String(t));
  assert.equal(titlePrompt(['[Request interrupted by user for tool use]', 'update the changelog']), 'update the changelog');
  assert.equal(titlePrompt(['[Request interrupted by user]']), '');
  assert.equal(titlePrompt([]), '');

  const dir = project();
  const id = randomUUID();
  const base = { cwd: dir, sessionId: id, isSidechain: false };
  const lines = [
    { ...base, type: 'user', timestamp: ts(0), message: { role: 'user', content: '[Request interrupted by user for tool use]' } },
    { ...base, type: 'user', timestamp: ts(1), message: { role: 'user', content: [{ type: 'text', text: 'update the changelog' }] } },
    { ...base, type: 'assistant', timestamp: ts(2), message: { role: 'assistant', content: [{ type: 'text', text: 'Done.' }] } },
  ];
  const f = path.join(folderOf(dir), `${id}.jsonl`);
  fs.writeFileSync(f, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  fs.utimesSync(f, old / 1000, old / 1000);
  ext.clearExternalCache();
  const [x] = ext.listClaudeExternal(dir);
  assert.equal(x.title, 'update the changelog');
  const view = ext.externalSession(dir, 'claude', id);
  assert.equal(view.title, 'update the changelog');
  assert.ok(view.entries.some((e) => /Request interrupted/.test(e.text || '')), 'the note stays in the transcript');

  // only a system note: still listed (it has an answer), untitled – the page titles it by its summary
  const id2 = randomUUID();
  const f2 = path.join(folderOf(dir), `${id2}.jsonl`);
  fs.writeFileSync(f2, [lines[0], lines[2]].map((l) => JSON.stringify({ ...l, sessionId: id2 })).join('\n') + '\n');
  fs.utimesSync(f2, (old - 60e3) / 1000, (old - 60e3) / 1000);
  ext.clearExternalCache();
  const only = ext.listClaudeExternal(dir).find((y) => y.sessionId === id2);
  assert.ok(only, 'listed');
  assert.equal(only.title, '');
  assert.equal(only.summary, 'Done.');
});

test('a big transcript (> 2 MB): only head and tail read – title kept, message count unknown', () => {
  const dir = project();
  const id = randomUUID();
  const head = transcript(dir, { prompt: 'big one' });
  const pad = JSON.stringify({ cwd: dir, type: 'assistant', timestamp: ts(5), message: { role: 'assistant', content: [{ type: 'text', text: 'x'.repeat(3 * 1024 * 1024) }] } });
  fs.writeFileSync(path.join(folderOf(dir), `${id}.jsonl`), head + pad + '\n' + transcript(dir, { prompt: 'later' }));
  ext.clearExternalCache();
  const [x] = ext.listClaudeExternal(dir);
  assert.equal(x.sessionId, id);
  assert.equal(x.title, 'big one');
  assert.equal(x.messages, null);
});

test('dedup with zenobot history by session id; limit; cache by size and mtime', () => {
  const dir = project();
  const ids = [];
  for (let i = 0; i < 5; i++) ids.push(addSession(dir, { prompt: `task ${i}` }, { mtime: old + i * 1000 }));
  saveRun(dir, { id: '20261130-100000-run', name: 'r', status: 'success', startedAt: ts(0), finishedAt: ts(1), sessionId: ids[4] });
  ext.clearExternalCache();
  const known = ext.knownSessionIds(listRuns(dir));
  assert.ok(known.has(ids[4]));
  assert.deepEqual(ext.listClaudeExternal(dir, { known }).map((x) => x.sessionId), [ids[3], ids[2], ids[1], ids[0]]);
  assert.equal(ext.listClaudeExternal(dir, { known, limit: 2 }).length, 2);
  // cached: a changed content with the same size and mtime is not read again
  const f = path.join(folderOf(dir), `${ids[0]}.jsonl`);
  const st = fs.statSync(f);
  const text = fs.readFileSync(f, 'utf8').replace('task 0', 'TASK 0');
  fs.writeFileSync(f, text);
  fs.utimesSync(f, st.atime, st.mtime);
  ext.clearExternalCache();
  const first = ext.listClaudeExternal(dir, { known }).find((x) => x.sessionId === ids[0]);
  assert.equal(first.title, 'TASK 0');
  fs.writeFileSync(f, text.replace('TASK 0', 'XXXX 0'));
  fs.utimesSync(f, st.atime, st.mtime);
  // listing cached for a few seconds + meta cached by (size, mtime) → still the old title
  assert.equal(ext.listClaudeExternal(dir, { known }).find((x) => x.sessionId === ids[0]).title, 'TASK 0');
  fs.utimesSync(f, st.atime, new Date(st.mtimeMs + 5000));
  ext.clearExternalCache();
  assert.equal(ext.listClaudeExternal(dir, { known }).find((x) => x.sessionId === ids[0]).title, 'XXXX 0');
});

test('projectView: external rows with source markers, placed by last activity', () => {
  const dir = project();
  addSession(dir, { prompt: 'hand-made session' }, { mtime: Date.parse(ts(30)) });
  saveRun(dir, { id: '20261130-100000-a', scheduleId: 's', name: 'nightly', trigger: 'schedule', status: 'success', startedAt: ts(60), finishedAt: ts(61) });
  saveRun(dir, { id: '20261130-090000-b', scheduleId: 's', name: 'nightly', trigger: 'manual', status: 'success', startedAt: ts(-60), finishedAt: ts(-59) });
  ext.clearExternalCache();
  const hub = { dirs: () => [dir], engines: new Map([[dir, { schedules: [], command: 'claude', projectDir: dir }]]) };
  const v = data.projectView(hub, dir);
  assert.deepEqual(v.runs.map((r) => r.source), ['schedule', 'external', 'manual']);
  const x = v.runs[1];
  assert.equal(x.kind, 'external');
  assert.equal(x.name, 'hand-made session');
  assert.equal(x.agent, 'claude');
  assert.match(x.id, /^ext-claude-/);
});

test('069 L: claude -p from elsewhere – its --name as title, headless, grouped by job, a duplicate of an automation', () => {
  const dir = project();
  const PROMPT = 'Wykonaj dzisiejszy przegląd agentów zgodnie z CLAUDE.md w tym katalogu. Data = wynik date +%F.';
  const write = (lines, mtime) => {
    const id = randomUUID();
    const p = path.join(folderOf(dir), `${id}.jsonl`);
    fs.writeFileSync(p, lines.map((o, k) => JSON.stringify({ sessionId: id, cwd: dir, timestamp: ts(k), ...o })).join('\n') + '\n');
    fs.utimesSync(p, mtime / 1000, mtime / 1000);
    return id;
  };
  const headless = (day, mtime) =>
    write(
      [
        { type: 'custom-title', customTitle: `mop daily 2026-11-2${day}` },
        { type: 'user', entrypoint: 'sdk-cli', message: { role: 'user', content: PROMPT } },
        { type: 'custom-title', customTitle: `mop daily 2026-11-2${day}` },
        { type: 'assistant', entrypoint: 'sdk-cli', message: { role: 'assistant', content: [{ type: 'text', text: '11 suggestions.' }] } },
      ],
      mtime,
    );
  const h1 = headless(1, old);
  const h2 = headless(2, old + 1000);
  const chat = write([{ type: 'user', entrypoint: 'cli', message: { role: 'user', content: 'what did my agents do' } }, { type: 'custom-title', customTitle: 'Agents recap' }], old + 2000);
  const add = write([{ type: 'user', entrypoint: 'cli', message: { role: 'user', content: '<command-message>zenobot</command-message>\n<command-name>/zenobot</command-name>\n<command-args>I want to add a new scheduled automation for this folder (x). Then run `touch "$ZENOBLUE_RETURN_FILE"`</command-args>' } }, { type: 'assistant', entrypoint: 'cli', message: { role: 'assistant', content: [{ type: 'text', text: 'What should it do?' }] } }], old + 3000);
  ext.clearExternalCache();
  const list = ext.listClaudeExternal(dir);
  const by = Object.fromEntries(list.map((x) => [x.sessionId, x]));
  assert.equal(by[h1].title, 'mop daily 2026-11-21');
  assert.equal(by[h1].headless, true);
  assert.equal(by[h1].group, 'mop daily');
  assert.equal(by[h2].group, 'mop daily');
  assert.equal(by[chat].title, 'Agents recap'); // a /rename wins over the first prompt
  assert.equal(by[chat].headless, false);
  assert.equal(by[chat].group, null);
  // Zeno's own "With Claude" session (its first message is the /zenobot command – no prompt of its own)
  assert.equal(by[add].helper, 'add');
  assert.equal(by[add].title, 'New automation with Claude');
  assert.equal(by[add].headless, false);
  assert.deepEqual(ext.helperKind('/zenobot Improve the automation "npm audit" (id: audit) in x … touch "$ZENOBLUE_RETURN_FILE"'), { kind: 'improve', name: 'npm audit' });
  assert.equal(ext.helperKind('I want to add a new scheduled automation'), null); // without the return file: a user's own words
  // group without --name: the start of the prompt; trailing numbers / dates go
  assert.equal(ext.runGroupOf('', 'Summarize the git log'), 'Summarize the git log');
  assert.equal(ext.runGroupOf('nightly #12', 'x'), 'nightly');
  assert.equal(ext.runGroupOf('backup 2026-12-01 07:00', 'x'), 'backup');
  // the same job as an automation: the start of the prompt, or most of its words; another prompt is no duplicate
  const S = [{ id: 'review', name: 'Przegląd agentów', prompt: `${PROMPT}\n\n1. Claude Code: digests…` }, { id: 'other', name: 'Other', prompt: 'Run npm audit and report new vulnerabilities in this repo.' }];
  assert.deepEqual(ext.sameJobAs(PROMPT, S), { id: 'review', name: 'Przegląd agentów' });
  assert.deepEqual(ext.sameJobAs('Please: wykonaj DZISIEJSZY przegląd agentów, zgodnie z CLAUDE.md w tym katalogu (data date +%F)', S)?.id, 'review');
  assert.equal(ext.sameJobAs('Summarize yesterday git log of every repo into notes', S), null);
  assert.equal(ext.sameJobAs('hi', S), null);
  // projectView: the rows carry headless / group / dupOf (the automation of this project)
  const hub = { dirs: () => [dir], engines: new Map([[dir, { schedules: S, command: 'claude', projectDir: dir }]]) };
  ext.clearExternalCache();
  const rows = data.projectView(hub, dir).runs.filter((r) => r.kind === 'external');
  const r1 = rows.find((r) => r.sessionId === h1);
  assert.equal(r1.headless, true);
  assert.equal(r1.group, 'mop daily');
  assert.deepEqual(r1.dupOf, { id: 'review', name: 'Przegląd agentów' });
  assert.equal(r1.name, 'mop daily 2026-11-21');
  assert.equal(rows.find((r) => r.sessionId === chat).dupOf, null);
});

test('externalSession: transcript entries (tools folded later), id validated, other folders refused', () => {
  const dir = project();
  const other = project();
  const id = addSession(dir, { prompt: 'explain the parser' }, { mtime: old });
  const foreign = addSession(other, { prompt: 'secret' });
  const v = ext.externalSession(dir, 'claude', id);
  assert.equal(v.ok, true);
  assert.equal(v.title, 'explain the parser');
  assert.deepEqual(v.entries.map((e) => e.role || e.type), ['user', 'assistant', 'tool', 'assistant']);
  assert.equal(v.entries[2].ok, true);
  assert.equal(v.active, false);
  // a valid session id of another folder: refused (not searched across ~/.claude/projects)
  assert.equal(ext.externalSession(dir, 'claude', foreign).ok, false);
  for (const bad of ['../../etc/passwd', `${id}/../x`, '', null, 42, `${id}.jsonl`]) assert.equal(ext.externalSession(dir, 'claude', bad).ok, false, String(bad));
  // a file with a matching name but another cwd (encoding collision): refused
  const col = addSession(dir, {}, { cwd: '/elsewhere' });
  assert.equal(ext.externalSession(dir, 'claude', col).ok, false);
});

test('externalContinue: a zenobot chat with --resume <id>, history copied, external row gone, no duplicate chat', async () => {
  const dir = project();
  const id = addSession(dir, { prompt: 'refactor the cache' }, { mtime: old });
  const before = fs.readFileSync(path.join(folderOf(dir), `${id}.jsonl`), 'utf8');
  ext.clearExternalCache();
  const r = ext.externalContinue(dir, 'claude', id, 'now add tests');
  assert.equal(r.ok, true, r.error);
  await until(() => !chat.chatEvents(dir, r.chatId, 0).busy);
  const call = fs.readFileSync(argvLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).at(-1);
  assert.equal(call.argv[call.argv.indexOf('--resume') + 1], id);
  assert.ok(!call.argv.includes('--session-id'));
  assert.equal(call.input, 'now add tests');
  assert.equal(call.cwd, dir);
  const ev = chat.chatEvents(dir, r.chatId, 0);
  assert.deepEqual(ev.entries.filter((e) => e.role).map((e) => e.text), ['refactor the cache', 'Looking at it.', 'Fixed the check in login.js.', 'now add tests', 'continued: now add tests']);
  // Claude's file untouched
  assert.equal(fs.readFileSync(path.join(folderOf(dir), `${id}.jsonl`), 'utf8'), before);
  // the history: one chat entry for this session, no external row
  ext.clearExternalCache();
  const hub = { dirs: () => [dir], engines: new Map([[dir, { schedules: [], command: 'claude', projectDir: dir }]]) };
  const rows = data.projectView(hub, dir).runs;
  assert.deepEqual(rows.map((x) => x.source), ['chat-external']);
  assert.equal(rows[0].name, 'Custom session: refactor the cache');
  // continuing again → the same chat
  const again = ext.externalContinue(dir, 'claude', id, 'and docs');
  assert.equal(again.chatId, r.chatId);
  await until(() => !chat.chatEvents(dir, r.chatId, 0).busy);
  assert.equal(listRuns(dir).filter((x) => x.kind === 'session').length, 1);
  // bad ids are refused before anything starts
  assert.equal(ext.externalContinue(dir, 'claude', '../x', 'hi').ok, false);
  // a missing id never lands in an existing chat (resumedFrom undefined / a fresh chat's sessionId null)
  const fresh = chat.chatStart(dir, {});
  for (const bad of [null, undefined, '', 42, {}]) assert.equal(ext.externalContinue(dir, 'claude', bad, 'hi').ok, false, String(bad));
  assert.equal(ext.externalContinue(dir, 'hermes', null, 'hi').ok, false);
  assert.equal(chat.chatEvents(dir, fresh.chatId, 0).total, 0);
  assert.equal(chat.chatEvents(dir, r.chatId, 0).entries.filter((e) => e.role === 'user' && e.text === 'hi').length, 0);
  assert.equal(ext.externalContinue(dir, 'claude', id, '   ').ok, false);
});

test('a session open in a terminal right now: active + working – and it can still be taken over (036 e2)', async () => {
  const dir = project();
  const id = addSession(dir, { prompt: 'fix the login bug' });
  // the terminal's next prompt is being answered: the last entry is the user's (a turn in progress), file fresh
  const f = path.join(folderOf(dir), `${id}.jsonl`);
  fs.appendFileSync(f, JSON.stringify({ cwd: dir, sessionId: id, type: 'user', isSidechain: false, timestamp: new Date().toISOString(), message: { role: 'user', content: 'now the signup form' } }) + '\n');
  ext.clearExternalCache();
  const v = ext.externalSession(dir, 'claude', id);
  assert.equal(v.ok, true);
  assert.equal(v.active, true);
  assert.equal(v.working, true);
  // an hour later the same file is neither active nor working (the old behaviour: just continue it)
  const later = ext.externalSession(dir, 'claude', id, 0, Date.now() + 3600e3);
  assert.equal(later.active, false);
  assert.equal(later.working, false);
  // "Take over here": a separate continuation starts even while the terminal copy works
  const r = ext.externalContinue(dir, 'claude', id, 'take it from here');
  assert.equal(r.ok, true, r.error);
  await until(() => !chat.chatEvents(dir, r.chatId, 0).busy);
  const call = fs.readFileSync(argvLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).at(-1);
  assert.equal(call.argv[call.argv.indexOf('--resume') + 1], id);
  assert.equal(call.input, 'take it from here');
});

test('serve API: externalSession / externalContinue only for registered projects', async () => {
  const dir = project();
  const id = addSession(dir, { prompt: 'via api' }, { mtime: old });
  const hub = { dirs: () => [dir], engines: new Map([[dir, { schedules: [], command: 'claude', projectDir: dir }]]) };
  assert.equal(data.externalSessionFor(dir, 'claude', id, 0).ok, true);
  assert.equal(data.externalSessionFor(dir, 'claude', '../../x', 0).ok, false);
  const r = data.externalContinueFor(hub, dir, 'claude', id, 'go', { permissionMode: 'plan' });
  assert.equal(r.ok, true, r.error);
  await until(() => !chat.chatEvents(dir, r.chatId, 0).busy);
  const call = fs.readFileSync(argvLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).at(-1);
  assert.equal(call.argv[call.argv.indexOf('--permission-mode') + 1], 'plan');
  const id2 = addSession(dir, { prompt: 'second' }, { mtime: old });
  assert.equal(data.externalContinueFor(hub, dir, 'claude', id2, 'x', { permissionMode: 'nope' }).ok, false);
  assert.equal(listRuns(dir).filter((x) => x.kind === 'session').length, 1); // nothing left behind
});

let sqlite = null;
try {
  sqlite = (await import('node:module')).createRequire(import.meta.url)('node:sqlite');
} catch {}

test('Hermes: sessions with this cwd from state.db (read-only), sub-agents and other folders skipped', { skip: !sqlite && 'node:sqlite not available' }, () => {
  const dir = project();
  fs.mkdirSync(process.env.HERMES_HOME, { recursive: true });
  const db = new sqlite.DatabaseSync(path.join(process.env.HERMES_HOME, 'state.db'));
  db.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT NOT NULL, title TEXT, model TEXT, parent_session_id TEXT, started_at REAL NOT NULL, ended_at REAL, message_count INTEGER DEFAULT 0, cwd TEXT, last_activity_at REAL);
    CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, role TEXT NOT NULL, content TEXT, tool_call_id TEXT, tool_calls TEXT, tool_name TEXT, timestamp REAL NOT NULL, active INTEGER NOT NULL DEFAULT 1);`);
  const now = Date.now() / 1000;
  const ins = db.prepare('INSERT INTO sessions (id, source, title, model, parent_session_id, started_at, ended_at, message_count, cwd, last_activity_at) VALUES (?,?,?,?,?,?,?,?,?,?)');
  ins.run('20261130_100000_aa', 'cli', null, 'm1', null, now - 7200, now - 7000, 3, dir, now - 7000);
  ins.run('20261130_110000_bb', 'cli', 'Live one', 'm1', null, now - 100, null, 1, dir, now - 30);
  ins.run('20261130_110000_cc', 'subagent', 'child', 'm1', '20261130_110000_bb', now - 90, null, 2, dir, now - 20);
  ins.run('20261130_110000_dd', 'cli', 'elsewhere', 'm1', null, now - 90, null, 2, '/elsewhere', now - 20);
  ins.run('20261130_110000_ee', 'cli', 'empty', 'm1', null, now - 90, null, 0, dir, now - 20);
  const msg = db.prepare('INSERT INTO messages (session_id, role, content, tool_calls, timestamp) VALUES (?,?,?,?,?)');
  msg.run('20261130_100000_aa', 'user', 'tidy the readme', null, now - 7200);
  msg.run('20261130_100000_aa', 'assistant', '', JSON.stringify([{ id: 'c1', function: { name: 'read_file', arguments: '{"path":"README.md"}' } }]), now - 7190);
  msg.run('20261130_100000_aa', 'tool', 'contents', null, now - 7180);
  msg.run('20261130_100000_aa', 'assistant', 'Done, tidied.', null, now - 7100);
  db.close();
  ext.clearExternalCache();
  const list = ext.listHermesExternal(dir);
  assert.deepEqual(list.map((x) => [x.sessionId, x.title, x.active]), [['20261130_110000_bb', 'Live one', true], ['20261130_100000_aa', 'tidy the readme', false]]);
  assert.equal(ext.listHermesExternal(dir, { known: new Set(['20261130_110000_bb']) }).length, 1);
  const v = ext.externalSession(dir, 'hermes', '20261130_100000_aa');
  assert.equal(v.ok, true, v.error);
  assert.deepEqual(v.entries.map((e) => e.role || e.type), ['user', 'tool', 'assistant']);
  assert.equal(ext.externalSession(dir, 'hermes', '20261130_110000_dd').ok, false); // another folder
  assert.equal(ext.externalSession(dir, 'hermes', '20261130_110000_cc').ok, false); // sub-agent
  assert.equal(ext.externalSession(dir, 'hermes', "x' OR 1=1 --").ok, false);
});
