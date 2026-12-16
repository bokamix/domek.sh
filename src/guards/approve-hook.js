#!/usr/bin/env node
// The Claude Code hook of a live terminal session (039 e2) – injected per session by `--settings` (src/approve.js
// writeTerminalHooks), never in the user's ~/.claude:
//   approve-hook.js --term <key>          PermissionRequest: ask the page (Messages, Inbox), print its decision;
//                                         no answer / answered in the terminal / anything wrong → print nothing
//                                         (the question in the terminal decides – never a denial from here);
//                                         AskUserQuestion → a question card, answered with updatedInput.answers
//   approve-hook.js --term <key> --done   Stop / UserPromptSubmit: the turn is over – what still waits is cancelled
//   approve-hook.js --term <key> --session SessionStart: the conversation it is in now (session.json, 179)
// Always exits 0: a hook error must never block claude.
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { TERM_KEY_RE, TERMINAL_ONLY_TOOLS, readTerminalMeta, waitTerminal, finishRequest, cancelPending, writeTurn, readTurn, clearTurn, writePrompt, clearPrompt, noteTermSession } from './approve.js';
import { lastAssistantText } from '../notify/inbox-wait.js';
import { guardToolCall } from './guard-commands.js';
import { homeDir } from '../core/registry.js';
import { envVar, APP_NAME, HOME_DIR_NAME } from '../core/brand.js';

/** The answer that ended the turn: Stop's last_assistant_message, else the transcript's last assistant text (≤ 4000). */
const turnText = (ev) => String((typeof ev?.last_assistant_message === 'string' && ev.last_assistant_message.trim()) || (typeof ev?.transcript_path === 'string' && ev.transcript_path ? lastAssistantText(ev.transcript_path) : '') || '').slice(-4000);

function readStdin(max = 4 * 1024 * 1024) {
  return new Promise((ok) => {
    let s = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (d) => {
      if (s.length < max) s += d;
    });
    process.stdin.on('end', () => ok(s));
    process.stdin.on('error', () => ok(s));
  });
}

// stdout may be an asynchronous pipe (macOS): exit only once the decision is written
const writeOut = (s) => new Promise((ok) => process.stdout.write(s, () => ok()));

export async function runHook(argv = process.argv.slice(2), { stdin = readStdin, write = writeOut, ppid = () => process.ppid, signals = process } = {}) {
  const i = argv.indexOf('--term');
  const key = i >= 0 ? argv[i + 1] : null;
  const raw = await stdin();
  const meta = key && TERM_KEY_RE.test(key) ? readTerminalMeta(key) : null;
  if (!meta) return;
  let ev;
  try {
    ev = JSON.parse(raw);
  } catch {
    ev = null;
  }
  if (argv.includes('--guard') || ev?.hook_event_name === 'PreToolUse') {
    // 212: a tool call of the main conversation = its turn runs – also one started without a prompt (a background
    // agent's result) or after an Esc that did not interrupt (its time must be newer than that Esc: written every time)
    try {
      if (ev && !ev.agent_id) writePrompt(key, { at: new Date().toISOString() });
    } catch {}
    if (!ev || envVar('NO_SESSION_GUARD') === '1') return;
    const tool = String(ev.tool_name || '');
    if (!tool) return;
    const roots = meta.dir ? [meta.dir] : [];
    const cwd = typeof ev.cwd === 'string' && ev.cwd ? ev.cwd : meta.dir || null;
    // guard.allowPushTo of the session's project (never of the folder the call names): read only for a push, and
    // honoured only while the project's file is the one the user approved – an agent that writes the list into
    // domek.json itself does not get the exception
    let allowPushTo = null;
    let unapprovedList = null;
    if (tool === 'Bash' && meta.dir && /\bpush\b/.test(String(ev.tool_input?.command || ''))) {
      try {
        const { guardAllowPushTo } = await import('../core/config.js');
        const { approvedFileConfig } = await import('../core/registry.js');
        const a = approvedFileConfig(meta.dir);
        const list = guardAllowPushTo(a.config);
        if (a.approved) allowPushTo = list;
        else if (list.length) unapprovedList = a.reason;
      } catch {
        allowPushTo = null;
      }
    }
    const hit = guardToolCall(tool, ev.tool_input, { cwd, roots, zenoHome: homeDir(), zenoHomeOnly: true, allowPushTo });
    if (hit) {
      let why = `Modifying ~/${HOME_DIR_NAME} or running destructive commands is blocked in guarded sessions.`;
      if (unapprovedList && /^git push to /.test(hit.label)) {
        const state = unapprovedList === 'changed' ? 'changed since it was approved' : unapprovedList === 'pending' ? 'waits for approval' : 'is not approved';
        why = `guard.allowPushTo in the project's domek.json is not used: the file ${state}. The user has to approve the project in ${APP_NAME} first.`;
      }
      await write(
        JSON.stringify({
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'deny',
            permissionDecisionReason: `${APP_NAME} session guard: blocked ${hit.label}. ${why}`,
          },
        }),
      );
    }
    return;
  }
  if (argv.includes('--session') || ev?.hook_event_name === 'SessionStart') {
    // never prints anything: SessionStart's stdout goes into claude's context
    try {
      noteTermSession(key, ev);
    } catch {}
    return;
  }
  if (argv.includes('--done')) {
    // never prints anything: UserPromptSubmit's stdout would go into the prompt, Stop's could keep claude going
    const name = ev && typeof ev === 'object' ? String(ev.hook_event_name || '') : '';
    // 179: these come from the main conversation only – which one it is now (a /clear without SessionStart support)
    try {
      if (name === 'Stop' || name === 'UserPromptSubmit') noteTermSession(key, ev);
    } catch {}
    if (name !== 'Notification') cancelPending(key);
    try {
      // the turn is over – the Inbox may say "waits for your answer" (src/inbox-wait.js); a new prompt ends that
      if (name === 'Stop') writeTurn(key, { at: new Date().toISOString(), text: turnText(ev) });
      else if (name === 'Notification' && !readTurn(key)) writeTurn(key, { at: new Date().toISOString(), text: turnText(ev) });
      else if (name === 'UserPromptSubmit') clearTurn(key);
    } catch {}
    try {
      // 212: a turn runs from the prompt to Stop (or, after an Esc that skips Stop, to idle_prompt) – Active's working
      // (a sub-agent's event says nothing about the terminal's own turn)
      if (!ev?.agent_id && name === 'UserPromptSubmit') writePrompt(key, { at: new Date().toISOString() });
      else if (!ev?.agent_id && (name === 'Stop' || name === 'Notification')) clearPrompt(key);
    } catch {}
    return;
  }
  if (!ev) return;
  if (!ev || (ev.hook_event_name && ev.hook_event_name !== 'PermissionRequest')) return;
  const tool = String(ev.tool_name || '');
  if (!tool || TERMINAL_ONLY_TOOLS.has(tool)) return;
  const parent = ppid();
  let current = null;
  const stop = () => {
    if (current) finishRequest(key, current.id, 'cancelled');
    process.exit(0);
  };
  for (const s of ['SIGTERM', 'SIGHUP', 'SIGINT']) signals.on?.(s, stop);
  const out = await waitTerminal(
    key,
    { tool, input: ev.tool_input, suggestions: ev.permission_suggestions, transcript: typeof ev.transcript_path === 'string' && ev.transcript_path ? ev.transcript_path : null, raw: { session_id: ev.session_id ?? null, cwd: ev.cwd ?? null, permission_mode: ev.permission_mode ?? null } },
    { gone: () => ppid() !== parent, onRequest: (r) => (current = r) },
  );
  if (out) await write(JSON.stringify(out));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runHook()
    .catch(() => {})
    .finally(() => process.exit(0));
}
