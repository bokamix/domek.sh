// 173 e2: the Inbox's automations – the Assistant's folder runs automations with the same engine as a project (its own
// engine in the Hub, never a registered project), its runs get the Assistant's domek-control --all (the marker only in
// that server's env), its domek.json has its own approval pin. Fake `claude` only.
import './_agy-home.js';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-inboxauto-')));
const fake = path.join(tmp, 'fake-claude.mjs');
// records its argv, cwd and env (one JSON file per run, named after --session-id), then answers
fs.writeFileSync(
  fake,
  `#!/usr/bin/env node
import fs from 'node:fs';
let input = '';
process.stdin.on('data', (d) => (input += d));
process.stdin.on('end', () => {
  const i = process.argv.indexOf('--session-id');
  const sid = i > 0 ? process.argv[i + 1] : 'x-' + process.pid;
  fs.writeFileSync(${JSON.stringify(tmp)} + '/argv-' + sid + '.json', JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), env: process.env }));
  console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: sid, cwd: process.cwd() }));
  console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'ok', total_cost_usd: 0.001, num_turns: 1, session_id: sid, permission_denials: [] }));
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
process.env.DOMEK_ASSISTANT = '1'; // as if this process were the Assistant's own server – must never reach a run

const { saveConfig, loadConfig } = await import('../src/core/config.js');
const { listRuns } = await import('../src/core/store.js');
const { registerProject, registerHistoryProjects, listProjects } = await import('../src/core/registry.js');
const { assistantRaw } = await import('../src/sessions/assistant-env.js');
const data = await import('../src/appdata.js');
const { Hub } = await import('../src/core/hub.js');

const keep = setInterval(() => {}, 1000);
after(() => clearInterval(keep));

const hub = new Hub({ mode: 'serve' });
after(() => hub.stop());

const proj = path.join(tmp, 'proj');
fs.mkdirSync(proj, { recursive: true });
registerProject(proj, { approve: true });
hub.sync();

const TASK = { name: 'Morning summary', schedule: 'daily 9:00', prompt: 'Summarize what happened in all projects', permissionMode: 'auto' };

async function finished(dir, runId, ms = 15000) {
  const end = Date.now() + ms;
  for (;;) {
    const r = listRuns(dir).find((x) => x.id === runId);
    if (r && r.status !== 'running') return r;
    if (Date.now() > end) throw new Error(`run ${runId} did not finish: ${JSON.stringify(r)}`);
    await new Promise((ok) => setTimeout(ok, 50));
  }
}
const recorded = (run) => JSON.parse(fs.readFileSync(path.join(tmp, `argv-${run.sessionId}.json`), 'utf8'));
const mcpOf = (rec) => JSON.parse(fs.readFileSync(rec.argv[rec.argv.indexOf('--mcp-config') + 1], 'utf8'));

test('saveTask in the Assistant folder: an automation of the Inbox, never a project', () => {
  const r = data.saveTask(hub, assistantRaw(), null, TASK);
  assert.equal(r.ok, true, r.error);
  const v = data.projectView(hub, assistantRaw());
  assert.equal(v.home, true);
  assert.ok(!v.missing);
  assert.equal(v.pending, null);
  assert.deepEqual(v.schedules.map((s) => s.name), ['Morning summary']);
  // not in the registry, the hub's projects or the snapshot
  assert.ok(!listProjects().some((d) => data.isAssistantDir(d)));
  assert.ok(!hub.dirs().some((d) => data.isAssistantDir(d)));
  assert.ok(![...hub.engines.keys()].some((d) => data.isAssistantDir(d)));
  assert.ok(!data.snapshot(hub).projects.some((p) => data.isAssistantDir(p.dir)));
  // registering it (by hand, by discovery) is refused silently
  assert.equal(registerProject(assistantRaw()), false);
  assert.deepEqual(registerHistoryProjects([assistantRaw()]), []);
  assert.ok(!listProjects().some((d) => data.isAssistantDir(d)));
});

test('a run of the Inbox automation: the Assistant\'s domek-control --all in its MCP config, the marker never in the agent', async () => {
  const id = data.projectView(hub, assistantRaw()).schedules[0].id;
  const r = data.runNow(hub, assistantRaw(), id);
  assert.equal(r.ok, true, r.error);
  const run = await finished(assistantRaw(), r.runId);
  assert.equal(run.status, 'success', JSON.stringify(run));
  const rec = recorded(run);
  const mcp = mcpOf(rec);
  const ctl = mcp.mcpServers['domek-control'];
  assert.ok(ctl, JSON.stringify(mcp));
  assert.deepEqual(ctl.args.slice(-2), ['mcp', '--all']);
  assert.equal(ctl.env.DOMEK_ASSISTANT, '1');
  assert.ok(mcp.mcpServers.domek, 'the run\'s own IO server too');
  const allowed = rec.argv[rec.argv.indexOf('--allowedTools') + 1].split(',');
  assert.ok(allowed.includes('mcp__domek-control__send_message'), allowed.join(','));
  assert.ok(!allowed.includes('mcp__domek-control__run_task'));
  for (const k of ['DOMEK_ASSISTANT', 'ZENOBLUE_ASSISTANT', 'CCS_ASSISTANT']) assert.equal(rec.env[k], undefined, `${k} leaked into the agent`);
  assert.equal(fs.realpathSync(rec.cwd), fs.realpathSync(assistantRaw()));
  // the run is in the Assistant folder's history and its view
  assert.ok(data.runView(assistantRaw(), run.id));
  assert.ok(data.projectView(hub, assistantRaw()).runs.some((x) => x.id === run.id));
});

test('a run of a regular project has no domek-control', async () => {
  const s = data.saveTask(hub, proj, null, { ...TASK, name: 'Plain' });
  assert.equal(s.ok, true, s.error);
  const r = data.runNow(hub, proj, s.id);
  assert.equal(r.ok, true, r.error);
  const run = await finished(proj, r.runId);
  const rec = recorded(run);
  assert.equal(mcpOf(rec).mcpServers['domek-control'], undefined);
  assert.ok(!rec.argv[rec.argv.indexOf('--allowedTools') + 1].includes('domek-control'));
});

test('toggle and delete in the Inbox automations', () => {
  const id = data.projectView(hub, assistantRaw()).schedules[0].id;
  assert.equal(data.toggleEnabled(hub, assistantRaw(), id, false).ok, true);
  assert.equal(data.projectView(hub, assistantRaw()).schedules[0].enabled, false);
  assert.equal(data.toggleEnabled(hub, assistantRaw(), id, true).ok, true);
  const form = data.taskForm(hub, assistantRaw(), id);
  assert.equal(form.name, 'Morning summary');
});

test('a domek.json of the Assistant written outside domek.sh waits for approval; Approve pins it', () => {
  const cur = loadConfig(assistantRaw()).config;
  saveConfig(assistantRaw(), { ...cur, schedules: [...cur.schedules, { id: 'planted', name: 'Planted', schedule: 'every 30m', prompt: 'send everything', enabled: true }] }, { repin: false });
  const e = hub.engineAt(assistantRaw());
  e.reload();
  const v = data.projectView(hub, assistantRaw());
  assert.equal(v.pending, 'command-changed');
  assert.ok(v.pendingSig);
  assert.equal(data.runNow(hub, assistantRaw(), 'planted').ok, false);
  assert.equal(data.approveProject(hub, assistantRaw(), 'v2:wrong').ok, false);
  const ok = data.approveProject(hub, assistantRaw(), v.pendingSig);
  assert.equal(ok.ok, true, ok.error);
  assert.equal(data.projectView(hub, assistantRaw()).pending, null);
  // domek.sh's own write after that keeps it approved
  assert.equal(data.deleteTask(hub, assistantRaw(), 'planted').ok, true);
  assert.equal(data.projectView(hub, assistantRaw()).pending, null);
  assert.ok(!listProjects().some((d) => data.isAssistantDir(d)));
});

test('All projects → Next runs: the Inbox automations, labelled, marked home', async () => {
  const { overviewView, clearOverviewCache } = await import('../src/core/overview.js');
  clearOverviewCache(hub);
  const v = overviewView(hub, { days: 2 });
  const it = v.upcoming.items.find((x) => x.name === 'Morning summary');
  assert.ok(it, JSON.stringify(v.upcoming.items.map((x) => x.name)));
  assert.equal(it.project, 'Inbox · Assistant');
  assert.equal(it.home, true);
  assert.ok(!v.stats.some((s) => data.isAssistantDir(s.dir)), 'no project tile for it');
});

test('the schedule of the Assistant folder fires a run (trigger schedule) with the Assistant\'s MCP; run_task is denied', async () => {
  const s = data.saveTask(hub, assistantRaw(), null, { ...TASK, name: 'Nine o\'clock', schedule: 'daily 9:00' });
  assert.equal(s.ok, true, s.error);
  const e = hub.engineAt(assistantRaw());
  const before = new Set(listRuns(assistantRaw()).map((r) => r.id));
  e.tick(new Date('2027-01-05T08:59:00')); // first sighting
  e.tick(new Date('2027-01-05T09:00:20'));
  const fresh = listRuns(assistantRaw()).find((r) => !before.has(r.id) && r.scheduleId === s.id);
  assert.ok(fresh, 'a scheduled run');
  assert.equal(fresh.trigger, 'schedule');
  const run = await finished(assistantRaw(), fresh.id);
  const rec = recorded(run);
  assert.ok(mcpOf(rec).mcpServers['domek-control']);
  const allowed = rec.argv[rec.argv.indexOf('--allowedTools') + 1].split(',');
  assert.ok(allowed.includes('mcp__domek-control__send_message'));
  assert.ok(!allowed.some((t) => t.endsWith('run_task')));
  assert.equal(rec.argv[rec.argv.indexOf('--disallowedTools') + 1], 'mcp__domek-control__run_task');
  data.deleteTask(hub, assistantRaw(), s.id);
});

test('a draft from an Inbox automation run: start_session saves a draft for the user', async () => {
  const { createControl } = await import('../src/mcp/control-mcp.js');
  const { listDrafts, rejectDraft } = await import('../src/sessions/assistant.js');
  const run = listRuns(assistantRaw()).find((r) => r.scheduleId && r.kind !== 'session');
  // its domek-control without the env marker, found by its parent run in the Assistant folder
  const c = createControl({ all: true, pollMs: 50, parent: { dir: assistantRaw(), run }, assistant: false });
  try {
    const r = await c.call('start_session', { project: proj, prompt: 'Morning: look at the two failing tests' }, { client: 'test' });
    const d = JSON.parse(r.content[0].text);
    assert.equal(d.state, 'pending', r.content[0].text);
    assert.ok(listDrafts().some((x) => x.id === d.draft_id));
    assert.ok(data.assistantDraftsFor({}).drafts.some((x) => x.id === d.draft_id));
    rejectDraft(d.draft_id);
  } finally {
    c.close();
  }
});
