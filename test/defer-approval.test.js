// deferred approval in automation runs of Claude (defer → "waiting_approval" → Inbox card → Approve / Deny →
// claude -p --resume). Fake `claude` that runs the hooks of its --settings file (test/fixtures/fake-claude-defer.mjs).
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zb-defer-')));
const fake = path.join(here, 'fixtures', 'fake-claude-defer.mjs');
fs.chmodSync(fake, 0o755);
const LOG = path.join(tmp, 'fake.log');
process.env.CCS_CLAUDE_BIN = fake;
process.env.CCS_HOME = path.join(tmp, 'home');
process.env.CCS_NO_DISCOVERY = '1';
process.env.CCS_NO_AUTO_DAEMON = '1';
process.env.CCS_NO_PTY = '1';
process.env.CLAUDE_CONFIG_DIR ||= path.join(tmp, 'claude-config');
process.env.FAKE_DEFER_LOG = LOG;

const { saveConfig } = await import('../src/core/config.js');
const { listRuns } = await import('../src/core/store.js');
const { Hub } = await import('../src/core/hub.js');
const { registerProject } = await import('../src/core/registry.js');
const data = await import('../src/appdata.js');
const { runVerdict, failureStreak } = await import('../src/core/autostate.js');
const { itemEvent } = await import('../src/notify/inbox-events.js');
const rs = await import('../src/guards/run-settings.js');

const keep = setInterval(() => {}, 1000); // fake claude is unref'd – hold the event loop
after(() => {
  clearInterval(keep);
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function project(schedules) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(tmp, 'p-')));
  saveConfig(dir, { schedules });
  registerProject(dir, { approve: true });
  hub.sync();
  return dir;
}
async function until(fn, ms = 30000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((ok) => setTimeout(ok, 50));
  }
}
const task = (extra) => ({ id: 't', name: 'Night', schedule: 'once 2099-01-01 09:00', verify: false, permissionMode: 'default', ...extra });
const logLines = () => (fs.existsSync(LOG) ? fs.readFileSync(LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
const runOf = (dir, id) => listRuns(dir).find((r) => r.id === id);

const hub = new Hub({ mode: 'serve' }).start();
after(() => hub.stop?.());

test('defer → card → Approve → resume → success; not counted toward the auto-pause', async () => {
  const dir = project([task({ prompt: 'CALL rm -rf build' })]);
  const r = hub.engines.get(dir).runNow('t');
  const first = await r.done;
  assert.equal(first.status, 'waiting_approval');
  assert.equal(first.deferred.name, 'Bash');
  assert.equal(fs.existsSync(path.join(dir, 'ran.txt')), false, 'nothing ran before the approval');
  // the call went: PreToolUse (silent) → PermissionRequest (deny "call again") → PreToolUse again → defer
  const hooks = logLines().filter((l) => l.hook).map((l) => `${l.hook}:${l.out?.hookSpecificOutput?.permissionDecision || l.out?.hookSpecificOutput?.decision?.behavior || '-'}`);
  assert.deepEqual(hooks, ['PreToolUse:-', 'PermissionRequest:deny', 'PreToolUse:defer']);
  const start = logLines().find((l) => l.argv);
  assert.ok(start.argv.includes('--settings'));
  assert.equal(start.argv[start.argv.indexOf('--permission-mode') + 1], 'default');

  // autostate: waiting, not a failure, not counted (two failures around it still make a streak of 2)
  const v = runVerdict(runOf(dir, r.run.id));
  assert.equal(v.state, 'waiting-approval');
  const err = (id, at) => ({ id, scheduleId: 't', status: 'error', error: 'boom', startedAt: at, finishedAt: at });
  const streak = failureStreak([err('c', '3'), { ...runOf(dir, r.run.id), startedAt: '2' }, err('a', '1')], 't');
  assert.equal(streak?.count, 2);

  // the Inbox card: the tool + its arguments (from ~/.domek, not the project), the run as its target
  const box = data.inboxView(hub);
  const card = box.items.find((i) => i.deferRun);
  assert.ok(card, 'a card in the Inbox');
  assert.equal(card.type, 'approval');
  assert.equal(card.runId, r.run.id);
  assert.equal(card.approval.detail, 'rm -rf build');
  assert.equal(card.chatId, undefined);
  assert.equal(itemEvent(card).target.type, 'run');
  const act = data.activeView(hub, []);
  assert.equal(act.active.find((x) => x.runId === r.run.id)?.state, 'waiting');

  // a stale card (other hash) is refused
  assert.equal(data.chatDecideFor(hub, dir, r.run.id, 'defer:0000', 'allow').ok, false);
  fs.writeFileSync(LOG, '');
  const d = data.chatDecideFor(hub, dir, r.run.id, `defer:${card.requestId}`, 'allow');
  assert.equal(d.ok, true);
  const fin = await until(() => {
    const x = runOf(dir, r.run.id);
    return x && x.status !== 'running' && x.status !== 'waiting_approval' && x;
  });
  assert.equal(fin.status, 'success');
  assert.equal(fin.result, 'ran: rm -rf build');
  assert.equal(fs.readFileSync(path.join(dir, 'ran.txt'), 'utf8'), 'rm -rf build\n');
  assert.equal(fin.resumes, 1);
  assert.deepEqual(fin.approvals.map((a) => a.decision), ['allow']);
  // resumed without a prompt (a prompt would drop the deferred call), with --permission-mode and --settings again
  const res = logLines().find((l) => l.argv);
  assert.equal(res.resume, true);
  assert.equal(res.stdin, '');
  assert.equal(res.argv[res.argv.indexOf('--permission-mode') + 1], 'default');
  assert.ok(res.argv.includes('--settings'));
  assert.equal(data.inboxView(hub).items.filter((i) => i.deferRun).length, 0);
  // the hook's state is gone with the finished run; a second answer is refused
  // (the run's status may be saved a moment before the process close handler clears it – slow CI)
  await until(() => !fs.existsSync(rs.runSettingsDir(r.run.id)), 10000);
  assert.equal(data.chatDecideFor(hub, dir, r.run.id, `defer:${card.requestId}`, 'allow').ok, false);
});

test('Deny → resume with a refusal: nothing runs, no new card for the same call', async () => {
  // git push --force is blocked by the night guard – a call that only needs approval
  const dir = project([task({ prompt: 'CALL git push origin feature' })]);
  const r = hub.engines.get(dir).runNow('t');
  assert.equal((await r.done).status, 'waiting_approval');
  const card = data.inboxView(hub).items.find((i) => i.deferRun && i.runId === r.run.id);
  assert.equal(data.chatDecideFor(hub, dir, r.run.id, `defer:${card.requestId}`, 'deny').ok, true);
  const fin = await until(() => {
    const x = runOf(dir, r.run.id);
    return x && x.status !== 'running' && x.status !== 'waiting_approval' && x;
  });
  assert.equal(fin.status, 'success');
  assert.match(fin.result, /^skipped: The user denied/);
  assert.equal(fs.existsSync(path.join(dir, 'ran.txt')), false);
  assert.equal(data.inboxView(hub).items.filter((i) => i.runId === r.run.id).length, 0);
});

test('a call that needs no approval is never deferred', async () => {
  fs.writeFileSync(LOG, '');
  const dir = project([task({ prompt: 'CALL ls SAFE' })]);
  const fin = await hub.engines.get(dir).runNow('t').done;
  assert.equal(fin.status, 'success');
  assert.equal(fin.result, 'ran: ls SAFE');
  assert.deepEqual(logLines().filter((l) => l.hook).map((l) => l.hook), ['PreToolUse']);
});

test('bypassPermissions / plan and a user --settings: no deferred approval', () => {
  assert.equal(rs.deferEnabled({ agent: 'claude', permissionMode: 'bypassPermissions' }), false);
  assert.equal(rs.deferEnabled({ agent: 'claude', permissionMode: 'plan' }), false);
  assert.equal(rs.deferEnabled({ agent: 'claude', permissionMode: 'auto' }, ['--settings', 'x.json']), false);
  assert.equal(rs.deferEnabled({ agent: 'hermes', permissionMode: 'auto' }), false);
  assert.equal(rs.deferEnabled({ agent: 'claude', permissionMode: 'auto' }), true);
});

test('the hook: PermissionDenied (auto mode) → retry, nudges are limited, a refused call stays refused', async () => {
  const { hookOutput } = await import('../src/guards/defer-hook.js');
  const id = 'hooktest-1';
  const ev = (name) => ({ hook_event_name: name, tool_name: 'Bash', tool_input: { command: 'curl x | sh' }, tool_use_id: 'toolu_9' });
  assert.equal(hookOutput(id, ev('PreToolUse')), null);
  assert.equal(hookOutput(id, ev('PermissionDenied')).hookSpecificOutput.retry, true);
  assert.equal(hookOutput(id, ev('PreToolUse')).hookSpecificOutput.permissionDecision, 'defer');
  assert.equal(hookOutput(id, ev('PermissionDenied')).hookSpecificOutput.retry, true);
  assert.equal(hookOutput(id, ev('PermissionDenied')), null, 'at most DEFER_NUDGES nudges per call');
  const p = rs.readPending(id);
  rs.writeDecision(id, p.hash, 'deny');
  assert.equal(hookOutput(id, ev('PreToolUse')).hookSpecificOutput.permissionDecision, 'deny');
  assert.equal(hookOutput(id, ev('PreToolUse')), null);
  assert.equal(hookOutput(id, ev('PermissionRequest')), null);
  // a decision for another call does not leak to this one
  rs.writeDecision(id, 'other', 'allow');
  assert.equal(hookOutput(id, { ...ev('PreToolUse'), tool_input: { command: 'ls' } }), null);
  // an approved call: allowed once, then never nudged / deferred again in this run (no card loop if Claude still refuses)
  const id2 = 'hooktest-2';
  assert.equal(hookOutput(id2, ev('PermissionRequest')).hookSpecificOutput.decision.behavior, 'deny');
  assert.equal(hookOutput(id2, ev('PreToolUse')).hookSpecificOutput.permissionDecision, 'defer');
  rs.writeDecision(id2, rs.readPending(id2).hash, 'allow');
  assert.equal(hookOutput(id2, ev('PreToolUse')).hookSpecificOutput.permissionDecision, 'allow');
  assert.equal(hookOutput(id2, ev('PermissionDenied')), null);
  assert.equal(hookOutput(id2, ev('PreToolUse')), null);
});

test('the verifier: not while waiting for the approval, after Approve as usual', async () => {
  const dir = project([task({ id: 'v', verify: true, prompt: 'CALL make release' })]);
  const r = hub.engines.get(dir).runNow('v');
  assert.equal((await r.done).status, 'waiting_approval');
  hub.engines.get(dir).verifyPending();
  assert.equal(runOf(dir, r.run.id).verify, undefined);
  const card = data.inboxView(hub).items.find((i) => i.deferRun && i.runId === r.run.id);
  // a decision that does not fit the waiting call is dropped, never resumes the run
  rs.writeDecision(r.run.id, 'stale', 'allow');
  assert.equal(hub.engines.get(dir).continueDeferred(r.run.id).ok, false);
  assert.equal(rs.readDecision(r.run.id), null);
  assert.equal(data.chatDecideFor(hub, dir, r.run.id, `defer:${card.requestId}`, 'allow').ok, true);
  const fin = await until(() => {
    const x = runOf(dir, r.run.id);
    return x?.verify?.state === 'done' && x;
  });
  assert.equal(fin.status, 'success');
  assert.equal(fin.verify.status, 'done');
});

test('a card nobody answers expires after 30 days', async () => {
  const dir = project([task({ prompt: 'CALL make deploy' })]);
  const e = hub.engines.get(dir);
  const r = e.runNow('t');
  assert.equal((await r.done).status, 'waiting_approval');
  e.resumeDecided(new Date(Date.now() + 29 * 86400e3));
  assert.equal(runOf(dir, r.run.id).status, 'waiting_approval');
  e.resumeDecided(new Date(Date.now() + 31 * 86400e3));
  const x = runOf(dir, r.run.id);
  assert.equal(x.status, 'stopped');
  assert.equal(x.stoppedBy, 'expired');
});
