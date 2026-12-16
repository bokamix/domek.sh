// Terminal UI (Ink). No JSX – h = React.createElement.
import React, { useState, useEffect, useMemo } from 'react';
import { render, Box, Text, useInput, useApp, useStdout } from 'ink';
import TextInput from './core/input.js';
import { adapterOf } from './agents/index.js';
import os from 'node:os';
import { parseSchedule, describeSchedule, formatWhen, formatDateTime, nextRun } from './core/schedule.js';
import fs from 'node:fs';
import path from 'node:path';
import { cloneSchedule } from './core/clone.js';
import { upsertSchedule, removeSchedule, setEnabled, PERMISSION_MODES, CONFIG_NAME, MODEL_ALIASES, TASK_AGENTS, AGENT_LABELS, configPath, saveConfig, emptyConfig, updateConfig, configLocation } from './core/config.js';
import { registerProject, unregisterProject, approveProject, defaultCommand, commandExists, canon, fileConfig, isTrivialConfig, projectApproval, agentItems } from './core/registry.js';
import { approvalView, approvalLines, plain } from './guards/approval-view.js';
import { projectStats, sortByActivity, outcome } from './core/hub.js';
import { listRuns, readStream, deleteRun, markStopRequested } from './core/store.js';
import { uploadedFiles, removeTaskFiles } from './files/taskfiles.js';
import { stopRun, resumeCommand, copyToClipboard, openInNewWindow, openInTerminal, commandParts } from './sessions/runner.js';
import { installSkill, addWithClaudePrompt, improveWithClaudePrompt, ADD_WITH_CLAUDE_ARGS } from './guards/skill.js';
import { daemonPid } from './server/daemon.js';
import { checkForUpdate, dismissUpdate } from './server/update.js';
import { transcriptLines, wrap } from './sessions/transcript.js';

const h = React.createElement;
const SPIN = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
const ACCENT = '#D97757';

const STATUS = {
  running: { icon: '◐', color: 'yellow', label: 'running' },
  success: { icon: '✓', color: 'green', label: 'done' },
  error: { icon: '✗', color: 'red', label: 'error' },
  interrupted: { icon: '⊘', color: 'red', label: 'interrupted' },
  stopped: { icon: '■', color: 'gray', label: 'stopped' }, // 069 H: stopped by the user – not an error
  missed: { icon: '⏭', color: 'gray', label: 'missed' },
  skipped: { icon: '⏭', color: 'yellow', label: 'skipped' },
  blocked_config: { icon: '⊘', color: 'yellow', label: 'not started' }, // the check before the run failed
  waiting_limit: { icon: '◔', color: 'gray', label: 'plan limit' }, // held back by the plan's 5-hour window
  waiting_input: { icon: '✋', color: 'magenta', label: 'needs input' },
  waiting_approval: { icon: '✋', color: 'magenta', label: 'needs approval' }, // deferred call – Inbox
};
const VERDICT = {
  done: { icon: '✓', color: 'green', label: 'done' },
  warning: { icon: '⚠', color: 'yellow', label: 'warning' },
  error: { icon: '✗', color: 'red', label: 'error' },
};
/** Status to display: running → checking → verifier verdict (or the raw status when there is no verification). */
function shown(r, frame) {
  const spin = SPIN[frame % SPIN.length];
  if (r.status === 'running') return { icon: spin, color: 'yellow', label: 'running' };
  if (r.verify?.state === 'checking') return { icon: spin, color: 'cyan', label: 'checking' };
  // 180: the run's own error wins over the verifier (a done verdict on an error run is not a ✓)
  const o = outcome(r);
  if (r.verify?.state === 'done' && (o === 'done' || o === 'warning')) return VERDICT[o];
  if (o === 'error' && r.status === 'success') return VERDICT.error;
  return STATUS[r.status] || STATUS.error;
}
const TRIGGER = { schedule: 'scheduled', manual: 'manual', 'catch-up': 'catch-up', webhook: 'webhook', custom: 'session' };
// source of a history entry (as in the app): a session is a chat or a terminal session
const triggerLabel = (r) => (r.kind === 'session' ? (r.mode === 'chat' ? 'session·chat' : 'session·term') : TRIGGER[r.trigger] || r.trigger || '');

const trunc = (s, n) => {
  s = String(s ?? '').replace(/\s+/g, ' ');
  if (n <= 1) return s.slice(0, Math.max(0, n));
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
};
const padR = (s, n) => trunc(s, n).padEnd(n);
const tilde = (p) => (p.startsWith(os.homedir()) ? '~' + p.slice(os.homedir().length) : p);
const ago = (iso) => (iso ? formatWhen(new Date(iso)) : '—');
const dur = (r) => {
  if (!r.startedAt) return '';
  const end = r.finishedAt ? new Date(r.finishedAt) : new Date();
  const s = Math.max(0, Math.round((end - new Date(r.startedAt)) / 1000));
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m${String(s % 60).padStart(2, '0')}s`;
};

// clear screen + scrollback, cursor home (what Ink itself writes when a frame is taller than the window). Ink 5 does
// not clear on resize: when the window gets narrower the terminal reflows the frame already on screen into more lines
// than Ink erases, which left torn copies of the header above the new one (some of them pushed into the scrollback).
const CLEAR_SCREEN = '\x1b[2J\x1b[3J\x1b[H';
function useSize() {
  const { stdout, write } = useStdout();
  const [size, setSize] = useState({ cols: stdout.columns || 100, rows: stdout.rows || 30 });
  useEffect(() => {
    let t = null;
    const on = () => {
      setSize({ cols: stdout.columns || 100, rows: stdout.rows || 30 });
      // once the size settles: wipe the screen and repaint the last frame (Ink's write() erases its frame, writes the
      // data and draws the frame again – also when the new frame is identical to the old one)
      clearTimeout(t);
      t = setTimeout(() => write(CLEAR_SCREEN), 80);
    };
    stdout.on('resize', on);
    return () => {
      clearTimeout(t);
      stdout.off('resize', on);
    };
  }, [stdout, write]);
  return size;
}

/**
 * column widths of the project dashboard so that one row fits `cols` (the root Box has paddingX 1) and never wraps.
 * Below 110 columns the ✓ ⚠ ✗ counters are left out (the selected project's line under the table shows them), below 90
 * also RUNS (the total line shows it).
 */
export function dashboardLayout(cols) {
  const width = Math.max(20, cols - 2);
  const counts = width >= 108;
  const runs = width >= 88;
  // ❯ + icon + space · TASKS · [RUNS] · gap · [✓ ⚠ ✗ counters + gap]
  const fixed = 4 + 6 + (runs ? 6 : 0) + 2 + (counts ? 4 + 1 + 4 + 1 + 4 + 2 : 0);
  let wLast = width >= 128 ? 31 : width >= 98 ? 24 : 20;
  let wNext = width >= 128 ? 21 : width >= 98 ? 16 : 15;
  let wOwner = width >= 98 ? 19 : 15;
  const minName = 8;
  // too narrow even for that: shrink LAST, then NEXT, then HANDLED BY
  for (const [get, set, min] of [
    [() => wLast, (v) => (wLast = v), 12],
    [() => wNext, (v) => (wNext = v), 8],
    [() => wOwner, (v) => (wOwner = v), 10],
  ]) {
    const over = fixed + minName + wLast + wNext + wOwner - width;
    if (over > 0) set(Math.max(min, get() - over));
  }
  const wName = Math.max(minName, Math.min(30, width - fixed - wLast - wNext - wOwner));
  return { width, counts, runs, wName, wLast, wNext, wOwner, total: fixed + wName + wLast + wNext + wOwner };
}

/** the daemon line of the hub header – the long text only when it fits on one line (constant header height). */
export function daemonLine(pid, inner) {
  if (pid) {
    const long = `● background daemon running (pid ${pid}) – schedules keep running after you close domek`;
    return long.length <= inner ? long : trunc(`● background daemon running (pid ${pid})`, inner);
  }
  const long = '○ background daemon not running – schedules stop when you close domek (domek daemon --background)';
  return long.length <= inner ? long : trunc('○ background daemon not running – start it: domek daemon --background', inner);
}

function Keys({ items }) {
  return h(
    Box,
    { marginTop: 1 },
    h(
      Text,
      { dimColor: true },
      items.map(([k, label], i) => h(React.Fragment, { key: i }, i ? ' · ' : '', h(Text, { bold: true }, k), ' ', label)),
    ),
  );
}

function HubHeader({ hub, stats, cols, frame }) {
  const owned = [...hub.engines.values()].filter((e) => e.isOwner).length;
  const others = stats.filter((x) => x.owner && x.owner !== 'this').length;
  const active = stats.reduce((a, x) => a + x.active, 0);
  let scan = null;
  if (hub.discovering) scan = h(Text, { color: 'cyan' }, `   ${SPIN[frame % SPIN.length]} searching for projects…`);
  else if (hub.lastDiscovery) {
    const n = hub.lastDiscovery.added?.length || 0;
    scan = h(Text, { dimColor: true }, `   · last scan ${formatWhen(hub.lastDiscovery.at)}${n ? ` · new: ${n}` : ''}`);
  }
  // every line stays one line (truncated, never wrapped) – the header keeps its height from the first frame
  const inner = Math.min(cols, 140) - 4;
  const pid = daemonPid();
  return h(
    Box,
    { flexDirection: 'column', borderStyle: 'round', borderColor: ACCENT, paddingX: 1, width: Math.min(cols, 140) },
    h(Text, { wrap: 'truncate-end' }, h(Text, { color: ACCENT, bold: true }, 'domek.sh'), h(Text, { dimColor: true }, `  projects: ${stats.length}`), scan),
    h(
      Text,
      { wrap: 'truncate-end' },
      owned ? h(Text, { color: 'green' }, `● this window runs the schedules of ${owned} ${owned === 1 ? 'project' : 'projects'}`) : h(Text, { color: 'yellow' }, '○ this window is not running any schedules'),
      others ? h(Text, { color: 'cyan' }, `   · ${others} handled by the daemon/another window`) : null,
      active ? h(Text, { color: 'yellow' }, `   ${SPIN[frame % SPIN.length]} running: ${active}`) : null,
    ),
    h(Text, { wrap: 'truncate-end', ...(pid ? { dimColor: true } : { color: 'yellow' }) }, daemonLine(pid, inner)),
  );
}

function Header({ engine, cols, frame }) {
  const runningCount = engine.runs.filter((r) => r.status === 'running').length;
  let sched;
  if (engine.isOwner) {
    sched = h(Text, { color: 'green' }, engine.mode === 'daemon' ? '● schedule active' : '● schedule active (while this window is open)');
  } else if (engine.lockInfo) {
    sched = h(Text, { color: 'cyan' }, `● schedule handled by ${engine.lockInfo.mode === 'daemon' ? 'the daemon' : engine.lockInfo.mode === 'serve' ? 'domek serve' : 'another window'} (pid ${engine.lockInfo.pid})`);
  } else {
    sched = h(Text, { color: 'yellow' }, '○ schedule inactive');
  }
  return h(
    Box,
    { flexDirection: 'column', borderStyle: 'round', borderColor: ACCENT, paddingX: 1, width: Math.min(cols, 120) },
    h(Text, { wrap: 'truncate-end' }, h(Text, { color: ACCENT, bold: true }, 'domek.sh'), h(Text, { dimColor: true }, ' › '), h(Text, { bold: true }, path.basename(engine.projectDir)), h(Text, { dimColor: true }, '  ' + trunc(tilde(engine.projectDir), cols - 30 - path.basename(engine.projectDir).length))),
    h(Text, { dimColor: true, wrap: 'truncate-end' }, 'command: ', commandExists(engine.command) ? h(Text, { color: 'green' }, engine.command) : h(Text, { color: 'red' }, `${engine.command} – not found in PATH`)),
    h(Text, { wrap: 'truncate-end' }, sched, runningCount ? h(Text, { color: 'yellow' }, `   ${SPIN[frame % SPIN.length]} running: ${runningCount}`) : null),
  );
}

// ---------------- project dashboard ----------------
function Dashboard({ stats, ui, cols, rows, frame, notice }) {
  const sel = Math.min(ui.psel || 0, Math.max(0, stats.length - 1));
  // widths from the window so the header row and every project row stay one line
  const { counts, runs, wName, wLast, wNext, wOwner } = dashboardLayout(cols);
  const num =(n, color) => h(Text, { color: n ? color : 'gray', dimColor: !n }, String(n).padStart(4));
  const tot = stats.reduce((a, x) => ({ sch: a.sch + x.enabled, runs: a.runs + x.runs, done: a.done + x.done, warning: a.warning + x.warning, error: a.error + x.error }), { sch: 0, runs: 0, done: 0, warning: 0, error: 0 });
  const maxRows = Math.max(3, rows - 13);
  const start = Math.max(0, Math.min(sel - Math.floor(maxRows / 2), stats.length - maxRows));
  const cur = stats[sel];
  return h(
    Box,
    { flexDirection: 'column' },
    h(
      Box,
      { marginTop: 1 },
      h(Text, { dimColor: true }, '    ' + padR('FOLDER', wName) + 'TASKS'.padStart(6) + (runs ? 'RUNS'.padStart(6) : '') + '  '),
      counts ? h(Text, { color: 'green', dimColor: true }, '   ✓') : null,
      counts ? h(Text, { color: 'yellow', dimColor: true }, '    ⚠') : null,
      counts ? h(Text, { color: 'red', dimColor: true }, '    ✗  ') : null,
      h(Text, { dimColor: true, wrap: 'truncate-end' }, padR('LAST', wLast) + padR('NEXT', wNext) + trunc('HANDLED BY', wOwner)),
    ),
    stats.length === 0
      ? h(
          Box,
          { flexDirection: 'column', marginY: 1, paddingLeft: 2 },
          h(Text, null, 'No projects yet – no folder with an agent session or a domek.json found.'),
          h(Text, { dimColor: true }, 'Press ', h(Text, { bold: true }, 'a'), ' to add a folder (current one by default), ', h(Text, { bold: true }, 'f'), ' to rescan, or run ', h(Text, { bold: true }, 'domek init'), ' in a project.'),
        )
      : null,
    ...stats.slice(start, start + maxRows).map((x, i0) => {
      const i = start + i0;
      const active = i === sel;
      let lastEl = h(Text, { dimColor: true }, padR('—', wLast));
      if (x.last) {
        const st = shown(x.last, frame);
        lastEl = h(Text, { color: st.color }, padR(`${st.icon} ${st.label} ${formatWhen(new Date(x.last.startedAt))}`, wLast - 1) + ' ');
      }
      const ownerText = (color, s) => h(Text, { color, wrap: 'truncate-end' }, trunc(s, wOwner));
      let owner;
      if (!x.exists) owner = ownerText('red', 'folder missing'); // a config file is optional
      else if (!x.hasConfig && !x.owner && !x.pending) owner = ownerText('gray', '– no automations'); // a folder from the agents' history
      else if (x.pending) owner = ownerText('yellow', x.pendingReason === 'command-changed' ? '◇ file changed' : x.pendingReason === 'agent-changed' ? '◇ hooks/MCP changed' : '◇ needs approval');
      else if (x.projectError) owner = ownerText('red', '✗ error');
      else if (x.configError) owner = ownerText('red', 'invalid file');
      else if (x.owner === 'this') owner = ownerText('green', '● this window');
      else if (x.owner) owner = ownerText('cyan', `● ${x.owner === 'daemon' ? 'daemon' : x.owner === 'serve' ? 'domek serve' : 'other window'}`);
      else owner = ownerText('yellow', '○ inactive');
      return h(
        Box,
        { key: x.dir },
        h(Text, { color: active ? ACCENT : undefined }, active ? '❯ ' : '  '),
        h(Text, { color: x.pending ? 'yellow' : x.invalid ? 'red' : x.active ? 'yellow' : 'green' }, x.active ? SPIN[frame % SPIN.length] : x.pending ? '◇' : x.invalid ? '✗' : '●'),
        h(Text, { bold: active }, ' ' + padR(path.basename(x.dir), wName)),
        h(Text, null, String(x.enabled).padStart(6) + (runs ? String(x.runs).padStart(6) : '') + '  '),
        ...(counts ? [num(x.done, 'green'), h(Text, null, ' '), num(x.warning, 'yellow'), h(Text, null, ' '), num(x.error, 'red'), h(Text, null, '  ')] : []),
        lastEl,
        h(Text, { color: x.next ? 'cyan' : 'gray' }, padR(x.next ? formatWhen(x.next) : '—', wNext - 1) + ' '),
        owner,
      );
    }),
    stats.length
      ? h(
          Box,
          { marginTop: 1, paddingLeft: 2 },
          h(Text, { dimColor: true }, `total: ${tot.sch} active tasks · ${tot.runs} runs · `),
          h(Text, { color: 'green' }, `${tot.done} done`),
          h(Text, { dimColor: true }, ' · '),
          h(Text, { color: 'yellow' }, `${tot.warning} warning`),
          h(Text, { dimColor: true }, ' · '),
          h(Text, { color: 'red' }, `${tot.error} error`),
        )
      : null,
    cur ? h(Box, { paddingLeft: 2 }, h(Text, { dimColor: true, wrap: 'truncate-end' }, trunc(`${tilde(cur.dir)}${counts ? '' : ` · ✓ ${cur.done} ⚠ ${cur.warning} ✗ ${cur.error}`}${cur.command ? ` · command: ${cur.command}` : ''}${cur.schedules !== cur.enabled ? ` · disabled/invalid: ${cur.schedules - cur.enabled}` : ''}${cur.missed ? ` · missed runs: ${cur.missed}` : ''}`, cols - 4))) : null,
    cur?.pending
      ? h(Box, { paddingLeft: 2 }, h(Text, { color: 'yellow', wrap: 'truncate-end' }, trunc(`◇ ${cur.pendingReason === 'command-changed' ? 'its file changed outside domek.sh' : cur.pendingReason === 'agent-changed' ? 'its Claude Code hooks / MCP servers changed' : 'its file was not written by domek.sh'} – nothing runs until you approve it: y (review the tasks first)`, cols - 4)))
      : cur?.projectError
        ? h(Box, { paddingLeft: 2 }, h(Text, { color: 'red', wrap: 'truncate-end' }, trunc(`✗ ${cur.projectError}`, cols - 4)))
        : null,
    notice ? h(Text, { color: notice.color || 'cyan' }, notice.text) : null,
    h(Keys, { items: [['↑↓', 'select'], ['enter', 'open'], ...(cur?.pending ? [['y', 'approve']] : []), ['a', 'add folder'], ['f', 'rescan'], ['x', 'hide'], ['q', 'quit']] }),
  );
}

// ---------------- project form (folder + command) ----------------
function ProjectForm({ ui, setUi, cols }) {
  const f = ui.pform;
  const set = (key) => (v) => setUi((u) => ({ ...u, pform: { ...u.pform, values: { ...u.pform.values, [key]: v }, error: null } }));
  const submit = () => setUi((u) => ({ ...u, pform: { ...u.pform, submitIntent: Date.now() } }));
  const fields = f.edit ? ['command'] : ['dir', 'command', 'inProject']; // inProject = a checkbox (space)
  const labels = { dir: 'Folder', command: 'CLI command', inProject: 'Automations' };
  const ok = commandExists(f.values.command || 'claude');
  return h(
    Box,
    { flexDirection: 'column', marginTop: 1 },
    h(Text, { bold: true }, f.edit ? `Command for ${path.basename(f.values.dir)}` : 'Add a folder with schedules'),
    h(Text, null, ' '),
    ...fields.map((k, i) => {
      const focused = i === f.focus;
      return h(
        Box,
        { key: k },
        h(Text, { color: focused ? ACCENT : undefined, bold: focused }, (focused ? '❯ ' : '  ') + labels[k].padEnd(13)),
        k === 'inProject'
          ? h(Text, { dimColor: !focused }, trunc(`[${f.values.inProject ? 'x' : ' '}] Keep automations in the project folder (${CONFIG_NAME} – can be committed to git)`, cols - 18))
          : focused
            ? h(TextInput, { value: f.values[k] || '', onChange: set(k), placeholder: k === 'dir' ? 'path, e.g. ~/projects/app' : 'claude', onSubmit: submit, focus: true })
            : h(Text, { dimColor: true }, trunc(f.values[k], cols - 20)),
      );
    }),
    h(
      Box,
      { paddingLeft: 15 },
      h(Text, { color: ok ? 'green' : 'yellow' }, ok ? `✓ found "${(f.values.command || 'claude').split(' ')[0]}"` : `⚠ "${(f.values.command || '').split(' ')[0]}" not found in PATH`),
    ),
    h(Box, { paddingLeft: 15 }, h(Text, { dimColor: true }, 'The CLI must accept Claude Code flags (-p, --output-format stream-json, --session-id, --resume…),')),
    h(Box, { paddingLeft: 15 }, h(Text, { dimColor: true }, 'e.g. claude, your own wrapper/alias, "npx @anthropic-ai/claude-code".')),
    f.edit ? null : h(Box, { paddingLeft: 15 }, h(Text, { dimColor: true }, f.values.inProject ? `${CONFIG_NAME} is written into the folder.` : 'Off: nothing is written into the folder – automations are kept in ~/.domek.')),
    f.error ? h(Box, { marginTop: 1 }, h(Text, { color: 'red' }, `✗ ${f.error}`)) : null,
    h(Keys, { items: [['tab/↑↓', 'field'], ...(f.edit ? [] : [['space', 'toggle the box']]), ['enter', 'next / save'], ['esc', 'cancel']] }),
  );
}

// ---------------- new task: manually or with Claude ----------------
function NewMenu() {
  return h(
    Box,
    { marginTop: 1, borderStyle: 'round', borderColor: ACCENT, paddingX: 1, flexDirection: 'column' },
    h(Text, { bold: true }, 'New automation'),
    h(Text, null, h(Text, { bold: true, color: ACCENT }, '1 / m'), '      manually – fill in a form'),
    h(Text, null, h(Text, { bold: true, color: ACCENT }, '2 / c / enter'), ' with Claude – here; when the entry is saved you come back to domek automatically'),
    h(Text, null, h(Text, { bold: true, color: ACCENT }, '3 / w'), '      with Claude in a new terminal window (domek stays open)'),
    h(Text, { dimColor: true }, 'esc cancel'),
  );
}

// ---------------- open-session menu ----------------
function OpenMenu({ run, cols }) {
  return h(
    Box,
    { marginTop: 1, borderStyle: 'round', borderColor: ACCENT, paddingX: 1, flexDirection: 'column' },
    h(Text, { bold: true }, `Open session "${trunc(run.name, 40)}"`),
    h(Text, null, h(Text, { bold: true, color: ACCENT }, '1 / enter'), `  here (exiting ${adapterOf(run).short} returns here)`),
    h(Text, null, h(Text, { bold: true, color: ACCENT }, '2 / n'), '      in a new terminal window'),
    h(Text, null, h(Text, { bold: true, color: ACCENT }, '3 / c'), '      copy the command to the clipboard'),
    h(Text, { dimColor: true }, trunc(resumeCommand(run), cols - 6)),
    h(Text, { dimColor: true }, 'esc cancel'),
  );
}

// ---------------- task list ----------------
function ScheduleList({ engine, ui, setUi, cols, rows, frame, notice }) {
  const list = engine.schedules;
  const sel = Math.min(ui.sel || 0, Math.max(0, list.length - 1));
  const lastBy = useMemo(() => {
    const m = {};
    for (const r of engine.runs) if (!m[r.scheduleId] && r.status !== 'missed') m[r.scheduleId] = r;
    return m;
  }, [engine.runs]);
  const now = new Date();
  const wName = Math.max(12, Math.min(28, Math.floor(cols * 0.22)));
  const wSched = Math.max(14, Math.min(26, Math.floor(cols * 0.22)));
  const wNext = 19;
  const wLast = Math.max(10, cols - wName - wSched - wNext - 10);
  const maxRows = Math.max(3, rows - 14);
  const start = Math.max(0, Math.min(sel - Math.floor(maxRows / 2), list.length - maxRows));

  const rowsEls = list.slice(start, start + maxRows).map((s, i0) => {
    const i = start + i0;
    const active = i === sel;
    const last = lastBy[s.id];
    let dot = h(Text, { color: 'green' }, '●');
    if (s.error) dot = h(Text, { color: 'red' }, '✗');
    else if (!s.enabled) dot = h(Text, { color: 'gray' }, '○');
    const desc = s.parsed ? describeSchedule(s.parsed) : String(s.schedule || '—');
    const nxt = s.enabled && s.parsed ? nextRun(s.parsed, now) : null;
    const nextTxt = s.error ? 'error' : !s.enabled ? 'disabled' : nxt ? formatWhen(nxt, now) : 'finished';
    let lastEl = h(Text, { dimColor: true }, '—');
    if (last) {
      const st = shown(last, frame);
      const icon = st.icon;
      lastEl = h(Text, { color: st.color }, trunc(`${icon} ${st.label} ${ago(last.startedAt)}${last.costUsd != null ? ` $${last.costUsd.toFixed(2)}` : ''}`, wLast));
    }
    return h(
      Box,
      { key: s.id },
      h(Text, { color: active ? ACCENT : undefined }, active ? '❯ ' : '  '),
      dot,
      h(Text, null, ' '),
      h(Text, { bold: active, color: s.enabled ? undefined : 'gray' }, padR(adapterOf(s).tag ? `${s.name} ⟨${adapterOf(s).tag}⟩` : s.name, wName)),
      h(Text, { dimColor: !active }, ' ' + padR(desc, wSched)),
      h(Text, { color: s.enabled && !s.error ? 'cyan' : 'gray' }, ' ' + padR(nextTxt, wNext)),
      h(Text, null, ' '),
      lastEl,
    );
  });

  const cur = list[sel];
  return h(
    Box,
    { flexDirection: 'column' },
    engine.configError ? h(Text, { color: 'red' }, `✗ ${engine.configError} – using the last valid version`) : null,
    engine.pending
      ? h(Text, { color: 'yellow' }, `◇ ${engine.pending === 'command-changed' ? 'this file changed outside domek.sh' : engine.pending === 'agent-changed' ? 'hooks / MCP servers in .claude/settings*.json or .mcp.json changed' : 'domek.sh did not write this file'} – the schedule does not run until you approve it (esc → y on the dashboard)`)
      : null,
    h(
      Box,
      { marginTop: 1 },
      h(Text, { dimColor: true }, '    ' + padR('NAME', wName) + ' ' + padR('WHEN', wSched) + ' ' + padR('NEXT', wNext) + ' LAST'),
    ),
    list.length === 0
      ? h(
          Box,
          { flexDirection: 'column', marginY: 1, paddingLeft: 2 },
          h(Text, null, 'No scheduled tasks.'),
          h(Text, { dimColor: true }, `Press `, h(Text, { bold: true }, 'n'), ` to add one – fill in a form, or let Claude set it up for you.`),
        )
      : rowsEls,
    cur
      ? h(
          Box,
          { flexDirection: 'column', marginTop: 1, paddingLeft: 2 },
          cur.error ? h(Text, { color: 'red' }, `✗ ${cur.error}`) : null,
          h(Text, { dimColor: true }, trunc(`prompt: ${cur.prompt}`, cols - 4)),
          h(Text, { dimColor: true }, trunc(`agent: ${AGENT_LABELS[cur.agent] || 'Claude Code'} · mode: ${adapterOf(cur).bypassOnly && cur.permissionMode !== 'bypassPermissions' ? 'n/a' : cur.permissionMode}${cur.model ? ` · model: ${cur.model}` : ''}${cur.effort ? ` · effort: ${cur.effort}` : ''} · id: ${cur.id}`, cols - 4)),
        )
      : null,
    notice ? h(Text, { color: notice.color || 'cyan' }, notice.text) : null,
    h(Keys, {
      items: [
        ['↑↓', 'select'],
        ['enter', 'task history'],
        ['r', 'run now'],
        ['n', 'new'],
        ['e', 'edit'],
        ['space', 'on/off'],
        ['d', 'delete'],
        ['D', 'duplicate'],
        ['h', 'all history'],
        ['i', 'improve with Claude'],
        ['c', 'CLI command'],
        ['esc', 'projects'],
        ['q', 'quit'],
      ],
    }),
  );
}

// ---------------- history ----------------
function History({ engine, ui, cols, rows, frame }) {
  const runs = ui.filter ? engine.runs.filter((r) => r.scheduleId === ui.filter) : engine.runs;
  const sel = Math.min(ui.hsel || 0, Math.max(0, runs.length - 1));
  const maxRows = Math.max(3, rows - 11);
  const start = Math.max(0, Math.min(sel - Math.floor(maxRows / 2), runs.length - maxRows));
  const wName = Math.max(12, Math.min(26, Math.floor(cols * 0.2)));
  const title = ui.filter ? `History: ${engine.schedules.find((s) => s.id === ui.filter)?.name || ui.filter}` : 'All runs';
  return h(
    Box,
    { flexDirection: 'column' },
    h(Box, { marginTop: 1 }, h(Text, { bold: true }, title), h(Text, { dimColor: true }, `  (${runs.length})`)),
    runs.length === 0 ? h(Text, { dimColor: true }, '  Nothing has run yet.') : null,
    ...runs.slice(start, start + maxRows).map((r, i0) => {
      const i = start + i0;
      const active = i === sel;
      const st = shown(r, frame);
      const icon = st.icon;
      const v = r.verify?.state === 'done' ? r.verify : null;
      const summary = v && v.status !== 'done' && v.summary ? v.summary : r.status === 'success' ? r.result || '' : r.error || r.result || '';
      const meta = `${padR(formatWhen(new Date(r.startedAt)), 16)} ${padR(triggerLabel(r), 12)} ${padR(dur(r), 6)} ${padR(r.costUsd != null ? '$' + r.costUsd.toFixed(3) : '', 7)}`;
      const rest = Math.max(5, cols - wName - meta.length - 9 - 15);
      return h(
        Box,
        { key: r.id },
        h(Text, { color: active ? ACCENT : undefined }, active ? '❯ ' : '  '),
        h(Text, { color: st.color }, padR(icon + ' ' + st.label, 14) + ' '),
        h(Text, { bold: active }, padR(r.name, wName) + ' '),
        h(Text, { dimColor: !active }, meta + ' '),
        h(Text, { color: st.color === 'green' ? undefined : st.color, dimColor: st.color === 'green' }, trunc(summary, rest)),
      );
    }),
    h(Keys, {
      items: [
        ['↑↓', 'select'],
        ['enter', 'details'],
        ['o', 'open session'],
        ['x', 'delete entry'],
        ['esc', 'back'],
      ],
    }),
  );
}

// ---------------- run details ----------------
function RunDetail({ engine, ui, cols, rows, frame }) {
  const run = engine.runs.find((r) => r.id === ui.runId);
  const width = Math.min(cols, 140) - 2;
  const lines = useMemo(() => {
    if (!run) return [];
    const out = [];
    const push = (text, props = {}) => out.push({ text, props });
    const v = run.verify;
    if (v?.steps?.length) {
      push('What the agent did (verifier summary):', { bold: true });
      v.steps.forEach((s, i) => wrap(s, width, `  ${i + 1}. `, '     ').forEach((l) => push(l)));
      push('');
    }
    if (v?.suggestions?.length) {
      push('Suggestions for next time (press i in the task list to apply them with Claude):', { bold: true, color: 'yellow' });
      v.suggestions.forEach((s) => wrap(s, width, '  💡 ', '     ').forEach((l) => push(l, { color: 'yellow' })));
      push('');
    }
    if (v?.steps?.length || v?.suggestions?.length) push('─'.repeat(Math.min(40, width)), { dimColor: true });
    // a custom session (desktop app) has its user prompts in the transcript itself
    if (run.kind !== 'session') wrap(run.prompt || '', width, '❯ ', '  ').forEach((l) => push(l, { color: ACCENT }));
    push('');
    const { events } = readStream(engine.projectDir, run.id);
    for (const t of transcriptLines(events)) {
      if (t.kind === 'text') wrap(t.text, width, '● ', '  ').forEach((l) => push(l));
      else if (t.kind === 'prompt') wrap(t.text, width, '❯ ', '  ').forEach((l) => push(l, { color: ACCENT }));
      else if (t.kind === 'tool') wrap(t.text, width, '⏺ ', '  ').forEach((l) => push(l, { color: 'cyan' }));
      else if (t.kind === 'toolResult') wrap(t.text, width, '  ⎿ ', '    ').forEach((l) => push(l, { dimColor: true }));
      else if (t.kind === 'error') wrap(t.text, width, '  ✗ ', '    ').forEach((l) => push(l, { color: 'red' }));
      else if (t.kind === 'result') push('— ' + t.text, { color: 'green' });
      else push(t.text, { dimColor: true });
    }
    if (run.error && run.status !== 'success') wrap(run.error, width, '✗ ', '  ').forEach((l) => push(l, { color: 'red' }));
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [run?.id, run?.status, run?.verify?.state, run?.status === 'running' ? frame >> 2 : 0, width]);

  if (!run) return h(Text, { color: 'red' }, 'Run not found.');
  const st = shown(run, frame);
  const v = run.verify;
  const viewH = Math.max(4, rows - 15 - (v?.summary ? Math.min(3, Math.ceil(v.summary.length / Math.max(20, cols - 20))) : 0));
  const maxScroll = Math.max(0, lines.length - viewH);
  const scroll = ui.scroll === -1 || ui.scroll > maxScroll ? maxScroll : ui.scroll || 0;
  return h(
    Box,
    { flexDirection: 'column' },
    h(
      Box,
      { marginTop: 1, flexDirection: 'column' },
      h(Text, null, h(Text, { bold: true }, run.name), '  ', h(Text, { color: st.color }, `${st.icon} ${st.label}`), run.status !== 'success' && run.status !== 'running' && v ? h(Text, { dimColor: true }, `  (process: ${(STATUS[run.status] || STATUS.error).label})`) : null),
      h(
        Text,
        { dimColor: true },
        trunc(
          `${formatDateTime(new Date(run.startedAt))} · ${triggerLabel(run)} ·${dur(run)}${run.costUsd != null ? ` · $${run.costUsd.toFixed(4)}` : ''}${adapterOf(run).bypassOnly ? ` · ${adapterOf(run).label}` : adapterOf(run).tag ? ` · ${adapterOf(run).short} · mode ${run.permissionMode || '?'}` : run.kind === 'session' ? '' : ` · mode ${run.permissionMode || '?'}`}${run.model ? ` · ${run.model}` : ''}${run.billing?.label ? ` · billed to ${run.billing.label}` : ''}`, // 093
          cols - 2,
        ),
      ),
      run.sessionId ? h(Text, { dimColor: true }, trunc(`session ${run.sessionId} · ${tilde(run.cwd || '')}`, cols - 2)) : null,
      run.permissionDenials?.length ? h(Text, { color: 'yellow' }, trunc(`permission denials: ${run.permissionDenials.join(', ')}`, cols - 2)) : null,
      run.guardWarnings?.length ? h(Text, { color: 'yellow' }, trunc(`night guard: ${run.guardWarnings.join('; ')}`, cols - 2)) : null,
      v?.state === 'checking'
        ? h(Text, { color: 'cyan' }, `${SPIN[frame % SPIN.length]} verifier (${v.model}) is checking whether the task was done…`)
        : v?.summary
          ? h(
              Box,
              { flexDirection: 'column' },
              ...wrap(`verification: ${v.summary}${v.costUsd != null ? ` ($${v.costUsd.toFixed(4)})` : ''}`, Math.min(cols, 140) - 4, (VERDICT[v.status]?.icon || '•') + ' ', '  ')
                .slice(0, 4)
                .map((l, i) => h(Text, { key: i, color: VERDICT[v.status]?.color }, l)),
            )
          : null,
    ),
    h(
      Box,
      { flexDirection: 'column', marginTop: 1, height: viewH },
      ...lines.slice(scroll, scroll + viewH).map((l, i) => h(Text, { key: i, ...l.props, wrap: 'truncate' }, l.text || ' ')),
    ),
    h(Text, { dimColor: true }, lines.length > viewH ? `  lines ${scroll + 1}-${Math.min(lines.length, scroll + viewH)} of ${lines.length}` : ' '),
    h(Keys, {
      items: [
        ['↑↓/PgUp/PgDn', 'scroll'],
        ...(run.sessionId ? [['o / enter', `open session in ${adapterOf(run).tag ? adapterOf(run).short : adapterOf(run).label}`]] : []),
        ...(run.status === 'running' ? [['s', 'stop']] : []),
        ['esc', 'back'],
      ],
    }),
  );
}

// ---------------- task form ----------------
const FIELDS = [
  { key: 'name', label: 'Name', placeholder: 'e.g. Morning PR review' },
  { key: 'schedule', label: 'When', placeholder: 'daily 9:00 · weekdays 8:30 · mon,fri 10:00 · every 30m · once 2026-12-01 09:00 · cron' },
  { key: 'prompt', label: 'Prompt', placeholder: 'what Claude should do (ctrl+e – open in $EDITOR)' },
  { key: 'agent', label: 'Agent', options: TASK_AGENTS },
  { key: 'permissionMode', label: 'Permissions', options: PERMISSION_MODES },
  { key: 'model', label: 'Model', options: ['', ...MODEL_ALIASES] },
  { key: 'effort', label: 'Effort', options: ['', 'low', 'medium', 'high', 'xhigh', 'max'] },
  { key: 'verify', label: 'Verify', options: ['yes', 'no'] },
  { key: 'check', label: 'Criteria', placeholder: 'optional: what the verifier should check, e.g. "report.md with today\'s date exists"' },
];
// field options including a value not on the list (e.g. a full model name from the file)
const optionsOf = (fd, v) => (v && !fd.options.includes(v) ? [...fd.options, v] : fd.options);
// Hermes takes any provider model name, so its model is a text field
// (Antigravity too: a model slug from `agy models`)
const fieldOf = (fd, values) => (fd.key === 'model' && adapterOf(values.agent).freeModel ? { ...fd, options: null, placeholder: adapterOf(values.agent).modelPlaceholder } : fd);
const AGENT_HINT = {
  claude: 'Claude Code (claude -p)',
  hermes: 'Hermes Agent (hermes chat --oneshot) · the verifier still runs on Claude',
  antigravity: 'Google Antigravity (agy -p, headless) · sign in once with `agy` · the verifier still runs on Claude',
};
const HERMES_HINT = { permissionMode: 'n/a for Hermes – its own approval rules apply (bypassPermissions = --yolo)', effort: 'Hermes: passed as --reasoning' };
const AGY_HINT = {
  permissionMode: 'Antigravity: auto / acceptEdits / plan → --mode · bypassPermissions → --dangerously-skip-permissions · default, dontAsk → agy settings; never asks – what needs approval is skipped',
  effort: 'Antigravity: passed as --effort',
};
// the form's per-field notes of an agent whose flags differ from Claude Code's (by adapter id)
const FIELD_HINT = { hermes: HERMES_HINT, antigravity: AGY_HINT };
const VERIFY_HINT = { yes: 'when finished, a small agent (haiku) checks whether the task was really done → done / warning / error', no: 'no verification' };
const MODE_HINT = {
  auto: 'Claude judges tool risk itself – recommended for unattended runs',
  acceptEdits: 'file edits without asking; anything else that needs approval is denied',
  dontAsk: 'everything that needs approval is denied',
  plan: 'read and plan only, no changes',
  default: 'standard Claude Code rules – unattended, every tool that would ask is denied',
  bypassPermissions: 'WARNING: no restrictions at all',
};

function Form({ ui, setUi, cols }) {
  const f = ui.form;
  const field = FIELDS[f.focus];
  let preview;
  try {
    const p = parseSchedule(f.values.schedule || '');
    const next = [];
    let cur = new Date();
    for (let i = 0; i < 3; i++) {
      const n = nextRun(p, cur);
      if (!n) break;
      next.push(formatWhen(n));
      cur = n;
    }
    preview = h(Text, { color: 'green' }, `✓ ${describeSchedule(p)}  →  ${next.join(', ') || 'already in the past'}`);
  } catch (e) {
    preview = h(Text, { color: f.values.schedule ? 'red' : 'gray' }, f.values.schedule ? `✗ ${e.message}` : ' ');
  }
  const set = (key) => (v) => setUi((u) => ({ ...u, form: { ...u.form, values: { ...u.form.values, [key]: v }, error: null } }));
  return h(
    Box,
    { flexDirection: 'column', marginTop: 1 },
    h(Text, { bold: true }, f.editId ? `Edit: ${f.values.name}` : 'New task'),
    h(Text, null, ' '),
    ...FIELDS.map((fd0, i) => {
      const fd = fieldOf(fd0, f.values);
      const focused = i === f.focus;
      const ad = adapterOf(f.values.agent);
      const hermes = ad.bypassOnly; // (Hermes: only bypassPermissions maps to a flag)
      const hint = Object.prototype.hasOwnProperty.call(FIELD_HINT, ad.id) ? FIELD_HINT[ad.id][fd.key] : null;
      const label = h(Text, { color: focused ? ACCENT : undefined, bold: focused }, (focused ? '❯ ' : '  ') + fd.label.padEnd(12));
      let input;
      if (fd.options) {
        const v = f.values[fd.key] || '';
        input = h(
          Text,
          null,
          focused ? h(Text, { dimColor: true }, '◀ ') : '',
          h(Text, { color: 'cyan', dimColor: hermes && fd.key === 'permissionMode' && v !== 'bypassPermissions' }, fd.key === 'agent' ? AGENT_LABELS[v || 'claude'] : v || '(default)'),
          focused ? h(Text, { dimColor: true }, ' ▶') : '',
          hermes && fd.key === 'permissionMode' && v !== 'bypassPermissions' ? h(Text, { dimColor: true }, `  (n/a for ${ad.short})`) : '',
          fd.key === 'permissionMode' && focused && !FIELD_HINT[ad.id] ? h(Text, { dimColor: true }, '  ' + (MODE_HINT[v] || '')) : '',
          fd.key === 'verify' && focused ? h(Text, { dimColor: true }, '  ' + (VERIFY_HINT[v] || '')) : '',
        );
      } else if (focused) {
        input = h(TextInput, { value: f.values[fd.key] || '', onChange: set(fd.key), placeholder: fd.placeholder, focus: !ui.confirm, onSubmit: () => setUi((u) => ({ ...u, form: { ...u.form, submitIntent: Date.now() } })) });
      } else {
        const v = f.values[fd.key] || '';
        input = h(Text, { dimColor: !v }, trunc(v || fd.placeholder, cols - 18));
      }
      return h(
        Box,
        { key: fd.key, flexDirection: 'column' },
        h(Box, null, label, input),
        fd.key === 'schedule' ? h(Box, { paddingLeft: 14 }, preview) : null,
        // agent hints on their own line – inline they wrap and get overwritten by the next row
        focused && fd.key === 'agent' ? h(Box, { paddingLeft: 14 }, h(Text, { dimColor: true }, trunc(AGENT_HINT[f.values.agent || 'claude'] || '', cols - 16))) : null,
        focused && hint ? h(Box, { paddingLeft: 14 }, h(Text, { dimColor: true }, trunc(hint, cols - 16))) : null,
      );
    }),
    f.error ? h(Box, { marginTop: 1 }, h(Text, { color: 'red' }, `✗ ${f.error}`)) : null,
    field.key === 'prompt' && (f.values.prompt || '').length > cols - 20
      ? h(Box, { marginTop: 1, paddingLeft: 2, flexDirection: 'column' }, ...wrap(f.values.prompt, cols - 6).slice(0, 8).map((l, i) => h(Text, { key: i, dimColor: true }, l)))
      : null,
    h(Keys, {
      items: [
        ['tab/↑↓', 'field'],
        ['←→', 'option'],
        ['ctrl+e', 'prompt in $EDITOR'],
        ['ctrl+s / enter on last field', 'save'],
        ['esc', 'cancel'],
      ],
    }),
  );
}

function Confirm({ ui }) {
  return h(
    Box,
    { marginTop: 1, borderStyle: 'round', borderColor: 'red', paddingX: 1, flexDirection: 'column' },
    h(Text, null, ui.confirm.text),
    h(Text, { dimColor: true }, h(Text, { bold: true }, 'y'), ' yes · ', h(Text, { bold: true }, 'n/esc'), ' no'),
  );
}

// ---------------- app ----------------
function App({ hub, initialUi, onAction }) {
  const { exit } = useApp();
  const { cols, rows } = useSize();
  const [ui, setUi] = useState(initialUi || { screen: 'projects', psel: 0 });
  const engine = ui.project ? hub.get(ui.project) : null;
  const uiRef = React.useRef(ui);
  uiRef.current = ui;
  const [stats, setStats] = useState([]);
  // the newest activity first; the cursor stays on the same project when the order changes (ui.pdir = a project to
  // put it on – opening the TUI in a project folder, coming back from a project's list)
  const statsRef = React.useRef([]);
  const refreshStats = () => {
    const prev = statsRef.current;
    const next = sortByActivity(hub.dirs().map((d) => projectStats(d, hub.engines.get(d))));
    statsRef.current = next;
    setStats(next);
    setUi((u) => {
      const dir = u.pdir || prev[Math.min(u.psel || 0, prev.length - 1)]?.dir;
      const i = dir ? next.findIndex((x) => x.dir === dir) : -1;
      if (!u.pdir && (i < 0 || i === u.psel)) return u;
      const { pdir, ...rest } = u;
      return i < 0 ? rest : { ...rest, psel: i };
    });
  };
  const [, force] = useState(0);
  const [frame, setFrame] = useState(0);
  const [notice, setNotice] = useState(initialUi?.notice || null);
  // newer version (checked in the background, at most once a day) – one dim line under the keys, never a modal
  const [upd, setUpd] = useState(null);
  useEffect(() => {
    let live = true;
    checkForUpdate().then((r) => live && r && setUpd(r), () => {});
    return () => {
      live = false;
    };
  }, []);
  const updShown = !!(upd?.available && !upd.dismissed && (ui.screen === 'projects' || ui.screen === 'list'));

  useEffect(() => {
    const refresh = () => {
      const p = uiRef.current.project;
      if (p) {
        const e = hub.get(p);
        e.runs = listRuns(e.projectDir);
      } else refreshStats();
    };
    refresh();
    hub.onChange = () => {
      refresh();
      force((x) => x + 1);
    };
    const t = setInterval(() => {
      refresh();
      setFrame((x) => x + 1);
    }, 1000);
    return () => {
      clearInterval(t);
      hub.onChange = () => {};
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hub]);

  const openProject = (dir) => {
    const e = hub.get(dir);
    e.runs = listRuns(e.projectDir);
    setUi((u) => ({ ...u, screen: 'list', project: e.projectDir, sel: 0 }));
  };

  // save the project form
  const saveProject = () => {
    const f = uiRef.current.pform;
    let dir = (f.values.dir || '').trim().replace(/^~(?=\/|$)/, os.homedir());
    const command = (f.values.command || '').trim() || 'claude';
    if (!dir) return setUi((u) => ({ ...u, pform: { ...u.pform, error: 'enter a folder', focus: 0 } }));
    dir = path.resolve(dir);
    const where = { inProject: !f.edit && f.values.inProject === true }; // a new config – in the folder only when asked
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return setUi((u) => ({ ...u, pform: { ...u.pform, error: `folder does not exist: ${dir}`, focus: 0 } }));
    try {
      // a folder whose own domek.json has tasks (a cloned repo…) is listed for approval, its file untouched
      // fresh from disk, not the engine's cached state: a task planted a moment ago counts
      const exists = fs.existsSync(configPath(dir));
      const fc = fileConfig(dir);
      const trivial = (!exists || isTrivialConfig(fc.config)) && !agentItems(dir, fc.config).length; // hooks / MCP too
      const approvedNow = exists && hub.dirs().includes(canon(dir)) && projectApproval(dir, fc.config).approved;
      if (!trivial && !approvedNow) {
        if (f.edit) return setUi((u) => ({ ...u, pform: { ...u.pform, error: 'this project is waiting for approval – approve it first (y on the dashboard)' } }));
        if (!exists) saveConfig(dir, emptyConfig(command), where); // a folder with only hooks / MCP servers gets its (empty) file
        registerProject(dir);
        hub.get(dir).reload();
        setNotice({ text: `◇ ${tilde(dir)} has its own ${exists ? CONFIG_NAME : 'Claude Code hooks / MCP servers'} – review and approve it: y on the dashboard`, color: 'yellow' });
        return setUi((u) => ({ ...u, screen: 'list', pform: null }));
      }
      if (!fs.existsSync(configPath(dir))) saveConfig(dir, emptyConfig(command), where);
      else
        updateConfig(dir, (c) => {
          c.command = command;
        });
      // an empty / new file is approved; an approved one follows by saveConfig's re-pin (no blanket approve)
      if (trivial) registerProject(dir, { approve: true });
      else registerProject(dir);
      hub.get(dir).reload();
    } catch (e) {
      return setUi((u) => ({ ...u, pform: { ...u.pform, error: e.message } }));
    }
    let at = '';
    if (!f.edit) {
      try {
        const loc = configLocation(dir); // say where the automations are kept
        at = loc.where === 'project' ? ` – automations in ${tilde(loc.path)}` : ' – automations kept in ~/.domek, the folder is untouched';
      } catch {}
    }
    setNotice({ text: `✓ ${f.edit ? 'command saved' : 'folder added'}: ${tilde(dir)}${at}`, color: 'green' });
    if (f.edit) setUi((u) => ({ ...u, screen: 'list', pform: null }));
    else openProject(dir);
  };

  useEffect(() => {
    const f = ui.pform;
    if (ui.screen !== 'pform' || !f?.submitIntent) return;
    const n = f.edit ? 1 : 2; // text fields – the checkbox row (focus 2) saves on enter
    if (f.focus < n - 1) setUi((u) => ({ ...u, pform: { ...u.pform, focus: u.pform.focus + 1, submitIntent: 0 } }));
    else saveProject();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ui.pform?.submitIntent]);

  // open a session: here / in a new window / copy the command
  const openSession = (run, how) => {
    setUi((u) => ({ ...u, openMenu: null }));
    if (how === 'here') {
      onAction({ type: 'resume', run, ui: { ...uiRef.current, openMenu: null } });
      return exit();
    }
    if (how === 'window') {
      const r = openInNewWindow(run);
      return setNotice(r.ok ? { text: `✓ opened: ${r.where}`, color: 'green' } : { text: `✗ ${r.error} – use "copy the command"`, color: 'red' });
    }
    const cmd = resumeCommand(run);
    const ok = copyToClipboard(cmd);
    setNotice({ text: `${ok ? '✓ copied to clipboard' : 'command'}: ${cmd}`, color: ok ? 'green' : 'cyan' });
  };

  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(() => setNotice(null), 5000);
    return () => clearTimeout(t);
  }, [notice]);

  // save the task form
  const saveForm = () => {
    const f = ui.form;
    const v = { ...f.values };
    for (const k of Object.keys(v)) if (typeof v[k] === 'string') v[k] = v[k].trim();
    v.verify = v.verify !== 'no';
    if (!v.name) return setUi((u) => ({ ...u, form: { ...u.form, error: 'enter a name', focus: 0 } }));
    try {
      parseSchedule(v.schedule);
    } catch (e) {
      return setUi((u) => ({ ...u, form: { ...u.form, error: `schedule: ${e.message}`, focus: 1 } }));
    }
    if (!v.prompt) return setUi((u) => ({ ...u, form: { ...u.form, error: 'enter a prompt', focus: 2 } }));
    try {
      upsertSchedule(engine.projectDir, f.editId, v);
    } catch (e) {
      return setUi((u) => ({ ...u, form: { ...u.form, error: e.message } }));
    }
    engine.reload();
    const idx = engine.schedules.findIndex((s) => s.name === v.name);
    // keep the open project (a bare { screen, sel } dropped ui.project → "No project.")
    setUi((u) => ({ screen: 'list', project: u.project, sel: idx >= 0 ? idx : 0 }));
    setNotice({ text: `✓ saved to ${CONFIG_NAME}`, color: 'green' });
  };

  useEffect(() => {
    if (ui.screen === 'form' && ui.form.submitIntent) {
      if (ui.form.focus < FIELDS.length - 1) setUi((u) => ({ ...u, form: { ...u.form, focus: u.form.focus + 1, submitIntent: 0 } }));
      else saveForm();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ui.form?.submitIntent]);

  const openForm = (s) => {
    const values = s
      ? { name: s.name, schedule: String(s.schedule), prompt: s.prompt, agent: s.agent || 'claude', permissionMode: s.permissionMode, model: s.model || '', effort: s.effort || '', verify: s.verify === false ? 'no' : 'yes', check: s.check || '' }
      : { name: '', schedule: '', prompt: '', agent: engine.lastGood?.config?.defaults?.agent || 'claude', permissionMode: 'auto', model: '', effort: '', verify: 'yes', check: '' };
    setUi((u) => ({ ...u, screen: 'form', back: u.screen, form: { editId: s?.id || null, values, focus: 0, error: null } }));
  };

  const runNow = (s) => {
    if (!s) return;
    if (s.error && !s.prompt) return setNotice({ text: `✗ ${s.error}`, color: 'red' });
    try {
      const { run } = engine.runNow(s.id);
      setNotice({ text: `▶ started "${s.name}" (${run.sessionId ? `session ${run.sessionId.slice(0, 8)}…` : 'Hermes Agent'})`, color: 'yellow' });
    } catch (e) {
      setNotice({ text: `✗ ${e.message}`, color: 'red' });
    }
  };

  const quit = () => {
    onAction({ type: 'quit' });
    exit();
  };

  useInput((input, key) => {
    const list = engine ? engine.schedules : [];
    if (ui.newMenu) {
      if (input === '1' || input === 'm') {
        setUi((u) => ({ ...u, newMenu: false }));
        openForm(null);
      } else if (input === '2' || input === 'c' || key.return || input === '3' || input === 'w') {
        setUi((u) => ({ ...u, newMenu: false }));
        try {
          installSkill();
        } catch (e) {
          return setNotice({ text: `✗ could not install the domek skill: ${e.message}`, color: 'red' });
        }
        if (!(input === '3' || input === 'w')) {
          onAction({ type: 'claude', dir: engine.projectDir, command: engine.command, ui: { ...uiRef.current, newMenu: false } });
          return exit();
        }
        const r = openInTerminal({ cwd: engine.projectDir, argv: [...commandParts(engine.command), ...ADD_WITH_CLAUDE_ARGS, addWithClaudePrompt(engine.projectDir)], title: '⏰ new automation' });
        setNotice(
          r.ok
            ? { text: `✓ Claude opened (${r.where}) – describe the automation there; it will show up here when saved.`, color: 'green' }
            : { text: `✗ ${r.error} – press n → 2 to use this window instead`, color: 'red' },
        );
      } else if (key.escape || input === 'q') setUi((u) => ({ ...u, newMenu: false }));
      return;
    }
    if (ui.openMenu) {
      const run = ui.openMenu;
      if (input === '1' || key.return) openSession(run, 'here');
      else if (input === '2' || input === 'n') openSession(run, 'window');
      else if (input === '3' || input === 'c') openSession(run, 'copy');
      else if (key.escape || input === 'q') setUi((u) => ({ ...u, openMenu: null }));
      return;
    }
    if (ui.confirm) {
      if (input === 'y') {
        const next = ui.confirm.onYes(); // may ask one more question (a task's uploaded files)
        setUi((u) => ({ ...u, confirm: next && next.text && next.onYes ? next : null }));
      } else if (input === 'n' || key.escape) setUi((u) => ({ ...u, confirm: null }));
      return;
    }
    if (key.ctrl && input === 'c') return quit();
    if (updShown && input === 'U') {
      onAction({ type: 'update', ui: { ...uiRef.current, ...(uiRef.current.screen === 'projects' && stats.length ? { pdir: stats[Math.min(uiRef.current.psel || 0, stats.length - 1)].dir } : {}) } }); // the cursor comes back on the same project
      return exit();
    }
    if (updShown && input === 'X') {
      dismissUpdate(upd.latest);
      return setUpd((u) => ({ ...u, dismissed: true }));
    }

    if (ui.screen === 'projects') {
      const sel = Math.min(ui.psel || 0, Math.max(0, stats.length - 1));
      const cur = stats[sel];
      if (key.upArrow || input === 'k') setUi((u) => ({ ...u, psel: Math.max(0, sel - 1) }));
      else if (key.downArrow || input === 'j') setUi((u) => ({ ...u, psel: Math.min(stats.length - 1, sel + 1) }));
      else if (input === 'q') quit();
      else if ((key.return || key.rightArrow) && cur) {
        if (!cur.exists) setNotice({ text: `✗ ${tilde(cur.dir)} does not exist – hide it (x)`, color: 'red' });
        else openProject(cur.dir);
      } else if (input === 'y' && cur?.pending) {
        // everything that decides what runs (per task: mode, command, cwd, webhook…), "!" = dangerous; the
        // approval pins exactly this content (sig) – a file changed in between is refused
        const v = approvalView(cur.dir);
        const lines = approvalLines(v);
        const room = Math.max(8, (process.stdout.rows || 40) - 10);
        const hiddenBad = lines.slice(room - 1).filter((l) => l.trimStart().startsWith('!')).length;
        const shown = lines.length > room ? [...lines.slice(0, room - 1), `${hiddenBad ? '!' : ' '} … ${lines.length - room + 1} more lines${hiddenBad ? ` (${hiddenBad} with a warning)` : ''} – see them in the app or: cat ${plain(CONFIG_NAME)}`] : lines;
        setUi((u) => ({
          ...u,
          confirm: {
            text: `Approve "${plain(path.basename(cur.dir), 80)}" (${plain(tilde(cur.dir), 160)})? ${cur.pendingReason === 'command-changed' ? 'Its file changed outside domek.sh.' : cur.pendingReason === 'agent-changed' ? 'Its Claude Code hooks, env or MCP servers changed (lines marked !).' : 'domek.sh did not write its file.'} Its tasks will run unattended with:\n${shown.join('\n')}\nOnly approve folders you trust.`,
            onYes: () => {
              try {
                approveProject(cur.dir, v.sig);
              } catch (err) {
                setNotice({ text: `✗ ${err.message}`, color: 'red' });
                return;
              }
              hub.engines.get(cur.dir)?.tick();
              refreshStats();
              setNotice({ text: `✓ approved: ${tilde(cur.dir)} – its schedule runs now`, color: 'green' });
            },
          },
        }));
      } else if (input === 'a') setUi((u) => ({ ...u, screen: 'pform', pform: { values: { dir: tilde(process.cwd()), command: defaultCommand() }, focus: 0 } }));
      else if (input === 'f') {
        hub.discover(true);
        force((x) => x + 1);
      } else if (input === 'x' && cur)
        setUi((u) => ({
          ...u,
          confirm: {
            text: `Hide "${path.basename(cur.dir)}"? Its schedule stops running. ${CONFIG_NAME} and the history stay on disk – restore it with a (add folder) or domek init.`,
            onYes: () => {
              unregisterProject(cur.dir);
              hub.sync();
              refreshStats();
            },
          },
        }));
      return;
    }

    if (ui.screen === 'pform') {
      const n = ui.pform.edit ? 1 : 3;
      const onBox = !ui.pform.edit && ui.pform.focus === 2; // the "Keep automations in the project folder" row
      if (onBox && input === ' ') setUi((u) => ({ ...u, pform: { ...u.pform, values: { ...u.pform.values, inProject: !u.pform.values.inProject }, error: null } }));
      else if (onBox && key.return) setUi((u) => ({ ...u, pform: { ...u.pform, submitIntent: Date.now() } }));
      else if (key.escape) setUi((u) => ({ ...u, screen: u.pform.edit ? 'list' : 'projects', pform: null }));
      else if (key.tab || key.downArrow) setUi((u) => ({ ...u, pform: { ...u.pform, focus: (u.pform.focus + 1) % n } }));
      else if (key.upArrow) setUi((u) => ({ ...u, pform: { ...u.pform, focus: (u.pform.focus + n - 1) % n } }));
      return;
    }

    if (ui.screen === 'list') {
      const sel = Math.min(ui.sel || 0, Math.max(0, list.length - 1));
      const cur = list[sel];
      if (key.upArrow || input === 'k') setUi((u) => ({ ...u, sel: Math.max(0, sel - 1) }));
      else if (key.downArrow || input === 'j') setUi((u) => ({ ...u, sel: Math.min(list.length - 1, sel + 1) }));
      else if (input === 'q') quit();
      else if (key.escape || key.leftArrow) {
        setUi((u) => ({ ...u, screen: 'projects', project: null, pdir: u.project }));
        refreshStats();
      } else if (input === 'c') setUi((u) => ({ ...u, screen: 'pform', pform: { edit: true, values: { dir: engine.projectDir, command: engine.command }, focus: 0 } }));
      // a project waiting for approval must not launch its (unapproved) command in any way
      else if ((input === 'n' || input === 'i') && engine.checkApproval()) setNotice({ text: '✗ this project is waiting for approval – go back (esc) and press y first', color: 'red' });
      else if (input === 'n') setUi((u) => ({ ...u, newMenu: true }));
      else if (input === 'i' && cur) {
        try {
          installSkill();
        } catch (e) {
          return setNotice({ text: `✗ could not install the domek skill: ${e.message}`, color: 'red' });
        }
        const runs = engine.runs.filter((r) => r.scheduleId === cur.id);
        onAction({ type: 'claude', dir: engine.projectDir, command: engine.command, prompt: improveWithClaudePrompt(engine.projectDir, cur, runs), ui: { ...uiRef.current } });
        exit();
      }
      else if (input === 'e' && cur) openForm(cur);
      else if (input === 'r') runNow(cur);
      else if (input === ' ' && cur) {
        try {
          setEnabled(engine.projectDir, cur.id, !cur.enabled);
          engine.reload();
          force((x) => x + 1);
        } catch (e) {
          setNotice({ text: `✗ ${e.message}`, color: 'red' });
        }
      } else if (input === 'D' && cur) {
        // duplicate in the same project: disabled, "… (copy)", no webhook token (the app can clone into another project)
        try {
          const r = cloneSchedule(engine.projectDir, cur.id);
          engine.reload();
          const i = engine.schedules.findIndex((s) => s.id === r.id);
          if (i >= 0) setUi((u) => ({ ...u, sel: i }));
          setNotice({ text: `✓ cloned as "${r.name}" (id ${r.id}, disabled – space turns it on)${r.warnings.length ? ` · ⚠ ${r.warnings.join(' · ')}` : ''}`, color: r.warnings.length ? 'yellow' : 'green' });
        } catch (e) {
          setNotice({ text: `✗ ${e.message}`, color: 'red' });
        }
      } else if (input === 'd' && cur) {
        setUi((u) => ({
          ...u,
          confirm: {
            text: `Delete task "${cur.name}" from ${CONFIG_NAME}? (history stays)`,
            onYes: () => {
              try {
                removeSchedule(engine.projectDir, cur.id);
                engine.reload();
              } catch (e) {
                setNotice({ text: `✗ ${e.message}`, color: 'red' });
                return null;
              }
              // files uploaded to the task (022): a second question, default No
              const n = uploadedFiles(engine.projectDir, cur.id).length;
              if (!n) return null;
              return {
                text: `Also delete its ${n} uploaded file${n === 1 ? '' : 's'} (.domek/files/${cur.id}/)? (y/N)`,
                onYes: () => {
                  const r = removeTaskFiles(engine.projectDir, cur.id);
                  setNotice(r.ok ? { text: `✓ deleted ${n} file${n === 1 ? '' : 's'} of "${cur.name}"`, color: 'green' } : { text: `✗ ${r.error}`, color: 'red' });
                },
              };
            },
          },
        }));
      } else if (key.return && cur) setUi((u) => ({ ...u, screen: 'history', filter: cur.id, hsel: 0 }));
      else if (input === 'h') setUi((u) => ({ ...u, screen: 'history', filter: null, hsel: 0 }));
      return;
    }

    if (ui.screen === 'history') {
      const runs = ui.filter ? engine.runs.filter((r) => r.scheduleId === ui.filter) : engine.runs;
      const sel = Math.min(ui.hsel || 0, Math.max(0, runs.length - 1));
      const cur = runs[sel];
      if (key.escape || input === 'q' || key.leftArrow) setUi((u) => ({ ...u, screen: 'list' }));
      else if (key.upArrow || input === 'k') setUi((u) => ({ ...u, hsel: Math.max(0, sel - 1) }));
      else if (key.downArrow || input === 'j') setUi((u) => ({ ...u, hsel: Math.min(runs.length - 1, sel + 1) }));
      else if (key.return && cur) setUi((u) => ({ ...u, screen: 'run', runId: cur.id, scroll: cur.status === 'running' ? -1 : 0, from: 'history' }));
      else if (input === 'o' && cur?.sessionId) setUi((u) => ({ ...u, openMenu: cur }));
      else if (input === 'x' && cur && cur.status !== 'running') {
        setUi((u) => ({
          ...u,
          confirm: { text: `Delete history entry "${cur.name}" from ${formatWhen(new Date(cur.startedAt))}?`, onYes: () => deleteRun(engine.projectDir, cur.id) },
        }));
      }
      return;
    }

    if (ui.screen === 'run') {
      const run = engine.runs.find((r) => r.id === ui.runId);
      const page = Math.max(4, rows - 14);
      const scroll = ui.scroll === -1 ? Number.MAX_SAFE_INTEGER : ui.scroll || 0;
      if (key.escape || input === 'q' || key.leftArrow) setUi((u) => ({ ...u, screen: 'history' }));
      else if (key.upArrow || input === 'k') setUi((u) => ({ ...u, scroll: Math.max(0, Math.min(scroll, 100000) - 1) }));
      else if (key.downArrow || input === 'j') setUi((u) => ({ ...u, scroll: scroll === Number.MAX_SAFE_INTEGER ? -1 : scroll + 1 }));
      else if (key.pageUp) setUi((u) => ({ ...u, scroll: Math.max(0, Math.min(scroll, 100000) - page) }));
      else if (key.pageDown) setUi((u) => ({ ...u, scroll: scroll + page }));
      else if (input === 'g') setUi((u) => ({ ...u, scroll: 0 }));
      else if (input === 'G') setUi((u) => ({ ...u, scroll: -1 }));
      else if ((input === 'o' || key.return) && run?.sessionId) setUi((u) => ({ ...u, openMenu: run }));
      else if (input === 's' && run?.status === 'running') {
        markStopRequested(engine.projectDir, run.id); // 069 H: "stopped", not an error
        stopRun(run);
        setNotice({ text: '■ stopping…', color: 'yellow' });
      }
      return;
    }

    if (ui.screen === 'form') {
      const f = ui.form;
      const fd = fieldOf(FIELDS[f.focus], f.values);
      const move =(d) => setUi((u) => ({ ...u, form: { ...u.form, focus: (u.form.focus + d + FIELDS.length) % FIELDS.length } }));
      if (key.escape) setUi((u) => ({ ...u, screen: 'list', form: null }));
      else if (key.ctrl && input === 's') saveForm();
      else if (key.ctrl && input === 'e') {
        onAction({ type: 'editor', ui });
        exit();
      } else if (key.tab && key.shift) move(-1);
      else if (key.tab || key.downArrow) move(1);
      else if (key.upArrow) move(-1);
      else if (fd.options && (key.leftArrow || key.rightArrow)) {
        const opts = optionsOf(fd, f.values[fd.key]);
        const i = Math.max(0, opts.indexOf(f.values[fd.key] || ''));
        const ni = (i + (key.rightArrow ? 1 : -1) + opts.length) % opts.length;
        // switching agent clears the model – a Hermes model name is invalid for Claude and vice versa
        const extra = fd.key === 'agent' && opts[ni] !== f.values.agent ? { model: '' } : {};
        setUi((u) => ({ ...u, form: { ...u.form, values: { ...u.form.values, [fd.key]: opts[ni], ...extra } } }));
      } else if (fd.options && key.return) {
        setUi((u) => ({ ...u, form: { ...u.form, submitIntent: Date.now() } }));
      }
    }
  });

  let body;
  if (ui.screen === 'projects') body = h(Dashboard, { stats, ui, cols, rows, frame, notice });
  else if (ui.screen === 'pform') body = h(ProjectForm, { ui, setUi, cols });
  else if (!engine) body = h(Text, { color: 'red' }, 'No project.');
  else if (ui.screen === 'history') body = h(History, { engine, ui, cols, rows, frame });
  else if (ui.screen === 'run') body = h(RunDetail, { engine, ui, cols, rows, frame });
  else if (ui.screen === 'form') body = h(Form, { ui, setUi, cols });
  else body = h(ScheduleList, { engine, ui, setUi, cols, rows, frame, notice });

  return h(
    Box,
    { flexDirection: 'column', paddingX: 1 },
    engine && ui.screen !== 'pform' ? h(Header, { engine, cols: cols - 2, frame }) : h(HubHeader, { hub, stats, cols: cols - 2, frame }),
    body,
    updShown
      ? h(Text, { dimColor: true }, `↑ ${upd.latest} available (you have ${upd.current}) · `, h(Text, { bold: true }, 'U'), ' update · ', h(Text, { bold: true }, 'X'), ' dismiss')
      : null,
    ui.screen !== 'list' && ui.screen !== 'projects' && notice ? h(Text, { color: notice.color }, notice.text) : null,
    ui.openMenu ? h(OpenMenu, { run: ui.openMenu, cols }) : null,
    ui.newMenu ? h(NewMenu) : null,
    ui.confirm ? h(Confirm, { ui }) : null,
  );
}

/** Shows the TUI; returns a Promise with the action that ended it ({type:'quit'|'resume'|'editor', ...}). */
export function showTui(hub, initialUi) {
  return new Promise((resolve) => {
    let action = { type: 'quit' };
    const inst = render(h(App, { hub, initialUi, onAction: (a) => (action = a) }), { exitOnCtrlC: false });
    inst.waitUntilExit().then(() => resolve(action));
  });
}
