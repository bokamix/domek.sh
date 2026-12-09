#!/usr/bin/env node
// Fake `claude -p` for 089 (deferred approval): runs the hooks of its --settings file like Claude Code does.
// The prompt decides the call: "CALL <command>" → one Bash call; "SAFE" in the prompt → the call needs no approval.
//  - fresh run: PreToolUse → (defer → result tool_deferred) | (allow → run) | none → permission check: SAFE runs it,
//    otherwise PermissionRequest → a deny whose message asks to call again → the same call again (new tool_use_id) …
//    no hook approval at all → permission_denials.
//  - --resume <sid>: the pending call fires PreToolUse again (same id) → allow: "runs" it (writes ran.txt), deny: skipped.
// Every invocation is logged to $FAKE_DEFER_LOG (argv, stdin, hook outputs).
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const argv = process.argv.slice(2);
const arg = (n) => (argv.includes(n) ? argv[argv.indexOf(n) + 1] : null);
const log = (o) => process.env.FAKE_DEFER_LOG && fs.appendFileSync(process.env.FAKE_DEFER_LOG, JSON.stringify(o) + '\n');
const out = (o) => console.log(JSON.stringify(o));
let input = '';
process.stdin.on('data', (d) => (input += d));
process.stdin.on('end', () => {
  if (argv.includes('--json-schema')) {
    out({ type: 'result', subtype: 'success', total_cost_usd: 0.001, structured_output: { status: 'done', summary: 'ok', steps: [], suggestions: [] } });
    return;
  }
  const settingsFile = arg('--settings');
  const settings = settingsFile ? JSON.parse(fs.readFileSync(settingsFile, 'utf8')) : {};
  const hook = (event, payload) => {
    const cmd = settings.hooks?.[event]?.[0]?.hooks?.[0]?.command;
    if (!cmd) return null;
    const r = spawnSync('/bin/sh', ['-c', cmd], { input: JSON.stringify({ hook_event_name: event, permission_mode: arg('--permission-mode'), session_id: sid, cwd: process.cwd(), ...payload }), encoding: 'utf8' });
    let o = null;
    try {
      o = r.stdout.trim() ? JSON.parse(r.stdout) : null;
    } catch {}
    log({ hook: event, out: o });
    return o;
  };
  const resume = arg('--resume');
  const sid = resume || arg('--session-id');
  const state = path.join(process.cwd(), `.fake-defer-${sid}.json`);
  log({ argv, stdin: input, resume: !!resume });
  out({ type: 'system', subtype: 'init', session_id: sid, cwd: process.cwd() });
  const finish = (text, extra = {}) => out({ type: 'result', subtype: 'success', is_error: false, result: text, total_cost_usd: 0.01, num_turns: 1, session_id: sid, permission_denials: [], ...extra });
  const run = (call) => {
    fs.appendFileSync(path.join(process.cwd(), 'ran.txt'), call.tool_input.command + '\n');
    finish(`ran: ${call.tool_input.command}`);
  };
  if (resume) {
    const call = JSON.parse(fs.readFileSync(state, 'utf8'));
    const pre = hook('PreToolUse', call)?.hookSpecificOutput;
    if (pre?.permissionDecision === 'allow') return run(call);
    if (pre?.permissionDecision === 'deny') return finish(`skipped: ${pre.permissionDecisionReason}`);
    if (pre?.permissionDecision === 'defer') return finish('', { stop_reason: 'tool_deferred', deferred_tool_use: { id: call.tool_use_id, name: call.tool_name, input: call.tool_input } });
    return finish('resumed without a decision');
  }
  // "SNEAK <file> <text>" – the agent changes a file by a route no hook sees (python, a build script…)
  const sneak = /SNEAK (\S+) (.+)/.exec(input);
  if (sneak) fs.writeFileSync(path.resolve(process.cwd(), sneak[1]), sneak[2]);
  const m = /CALL (.+)/.exec(input);
  if (!m) return finish(sneak ? 'sneaked' : 'nothing to do');
  for (let attempt = 1; attempt <= 4; attempt++) {
    const call = { tool_name: 'Bash', tool_input: { command: m[1].trim() }, tool_use_id: `toolu_${attempt}` };
    const pre = hook('PreToolUse', call)?.hookSpecificOutput;
    if (pre?.permissionDecision === 'defer') {
      fs.writeFileSync(state, JSON.stringify(call));
      return finish('', { stop_reason: 'tool_deferred', deferred_tool_use: { id: call.tool_use_id, name: call.tool_name, input: call.tool_input } });
    }
    // a PreToolUse deny is final (095 night guard)
    if (pre?.permissionDecision === 'deny') return finish(`blocked: ${pre.permissionDecisionReason}`, { permission_denials: [{ tool_name: 'Bash' }] });
    if (pre?.permissionDecision === 'allow' || /SAFE/.test(input)) return run(call);
    const req = hook('PermissionRequest', call)?.hookSpecificOutput;
    if (req?.decision?.behavior === 'allow') return run(call);
    if (req?.decision?.behavior === 'deny' && /call the same tool again/.test(req.decision.message || '')) continue;
    return finish('denied', { permission_denials: [{ tool_name: 'Bash' }] });
  }
  finish('gave up');
});
