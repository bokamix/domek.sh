// Automation cards, automation tab view, session/run detail panel, run results, and history entry actions.
import { ctx } from './ctx.js';
import { $, I, OUT, TRIGGER, act, cost, dur, errBlock, errShort, fill, h, kbRow, loadError, outInfo, runDur, skel, stateMark, toast, withSig } from './helpers.js';

// ---------- 069 I: the automation card – status line, history bar, legend ----------
// One entry of the bar: a glyph + word (the tooltip, the legend, screen readers) and a shape (CSS) – colour is never
// the only carrier. A verifier remark (⚠) is a done run with a mark, not a failure.
const HIST_CELL = {
  done: ['✓', 'Done', 'ok'],
  notes: ['⚠', 'Done – check this (the verifier has a remark)', 'note'], // 180
  failed: ['✗', 'Failed', 'err'],
  stopped: ['■', 'Stopped by you', 'stop'],
  missed: ['–', 'Missed', 'miss'],
  skipped: ['–', 'Skipped – the previous run was still going', 'miss'],
  'waiting-limit': ['◔', 'Plan limit – held back until the 5-hour window resets', 'miss'], // 090
  'waiting-approval': ['?', 'Waiting for your approval (Inbox)', 'run'], // 089
  running: ['●', 'Running', 'run'],
  checking: ['●', 'Checking the result', 'run'],
  waiting: ['?', 'Waiting for you', 'wait'],
};
const REASON_TXT = { timeout: 'time limit', interrupted: 'interrupted', start: 'did not start', verify: 'the check found it not done', 'missing-output': 'a required output is missing', error: 'error' };
const histCell = (e) => HIST_CELL[e.state === 'done' && e.notes ? 'notes' : e.state] || HIST_CELL.missed;
/** "When" in words: a one-time automation as "once · tue 08.12 10:00" / "once · done" (P3-2). */
export function whenLabel(s) {
  if (!/^once\b/.test(s.scheduleLabel || '') || s.error) return s.scheduleLabel;
  return s.nextLabel === 'finished' ? 'once · done' : s.next ? `once · ${s.nextLabel}` : s.scheduleLabel;
}
/**
 * The status line of an automation card (069 H state → words): a glyph, one sentence, the one action that fits, and
 * under it at most one quiet line – a trend ("2 of 3 catch-ups failed …") or the last good result while it fails.
 */
export function autoStatus(s, p) {
  const st = s.state || {};
  const last = st.last;
  const act = (label, fn, title) => h('button', { type: 'button', class: 'linkish as-act', title: title || label, onclick: (e) => (e.stopPropagation(), fn()) }, label);
  const openLast = (label, title) => (last?.id ? act(label, () => ctx.selectRun(last.id, p.dir), title) : null);
  let glyph = '○';
  let tone = 'muted';
  let text = errShort(st.line) || ''; // 181: "2× in a row: error_during_execution" in plain words
  let action = null;
  switch (st.status) {
    case 'invalid':
      [glyph, tone] = ['✗', 'err'];
      text = /^schedule/i.test(s.error || '') ? 'Schedule not understood – it cannot run' : 'It cannot run – check its settings';
      action = act('Fix', () => ctx.taskDialog(s.id, { dir: p.dir }), s.error || 'Change it in the chat');
      break;
    case 'paused':
      [glyph, tone] = ['⏸', 'err'];
      action = act('Resume', () => ctx.toggle(s, { undo: false, dir: p.dir }), 'Turn it on again – failures count from now');
      break;
    case 'disabled':
      [glyph, tone, text] = ['⏸', 'muted', 'Paused – it does not run on its schedule'];
      break;
    case 'waiting':
      [glyph, tone, text] = ['?', 'wait', 'Waiting for you'];
      action = openLast('Answer', 'Open the run and answer its question');
      break;
    case 'running':
      [glyph, tone] = ['●', 'run'];
      action = openLast('Open', 'Watch the run');
      break;
    case 'catch-up-pending':
      [glyph, tone] = ['↻', 'muted'];
      break;
    case 'blocked': // the check before the run did not let it start (signed out / MCP not connected)
      [glyph, tone] = ['⊘', 'wait'];
      action = last?.reason === 'logged-out' ? act('Sign in…', () => ctx.agentsDlg(), 'Agents – sign in again') : openLast('Details', 'Open the entry');
      break;
    case 'waiting-limit': // held back by the plan's 5-hour window – starts after the reset
      [glyph, tone] = ['◔', 'muted'];
      break;
    case 'failing':
    case 'failed':
      [glyph, tone] = ['✗', 'err'];
      // 243: the last run says what went wrong; its window has "Change it" (the chat) – no "Fix with Claude" session
      action = openLast('Details', 'Open the last run – its error, and Change it');
      break;
    case 'notes':
      [glyph, tone] = ['⚠', 'note']; // 180
      action = openLast('See remark', last?.note ? `The verifier: ${last.note}` : 'Open the run');
      break;
    case 'ok':
      [glyph, tone] = ['✓', 'ok'];
      break;
    case 'stopped':
      [glyph, tone] = ['■', 'muted'];
      break;
    default:
      text = 'Not run yet – ▶ runs it once now';
  }
  const trend = (st.trend || []).find((t) => t.kind !== 'error-streak');
  const lr = st.lastResult;
  const sub = trend ? `ⓘ ${errShort(trend.text)}` : lr?.text && ['failing', 'failed', 'paused', 'stopped'].includes(st.status) ? `Last good ${lr.when || ''}: ${lr.text}` : null;
  return [
    h('div', { class: `tstatus tone-${tone}`, title: [text, last?.error && errShort(last.error) !== last.error ? `Details: ${last.error}` : last?.error, last?.note].filter((x, i, all) => x && !all.slice(0, i).some((y) => y && y.includes(x))).join('\n') }, h('span', { class: 'ts-glyph', 'aria-hidden': 'true' }, glyph), h('span', { class: 'ts-text' }, text), action),
    sub ? h('div', { class: `tsub${trend ? ' tsub-trend' : ' tsub-good'}`, title: sub }, sub) : null,
  ];
}
// 251: nothing to add to these on the Overview – the glyph and "next" say it all
const QUIET = new Set(['ok', 'disabled', 'stopped', 'never', undefined]);
/**
 * The state of an automation for its one row on a project's Overview (251): { glyph (a disc with its words for screen
 * readers), line (one sentence with its action, or a trend – only when there is something to say, else null) }.
 */
export function autoLine(s, p) {
  const [status, sub] = autoStatus(s, p);
  const tone = [...status.classList].find((c) => c.startsWith('tone-'));
  const text = status.querySelector('.ts-text').textContent;
  const glyph = h('span', { class: `tglyph ${tone}`, role: 'img', 'aria-label': text || 'Not run yet', title: [status.title, sub?.title].filter(Boolean).join('\n') }, status.querySelector('.ts-glyph'));
  if (sub && !QUIET.has(s.state?.status)) status.title = [status.title, sub.title].filter(Boolean).join('\n');
  return { glyph, line: !QUIET.has(s.state?.status) || s.error ? status : sub?.classList.contains('tsub-trend') ? sub : null };
}
/** The legend of the bar – once under the automations. */
export function histLegend() {
  const item = (cls, label, extra = '') => h('span', { class: 'abl-item' }, h('i', { class: `ab-cell ab-${cls}${extra}`, 'aria-hidden': 'true' }), label);
  return h('div', { class: 'ab-legend', 'aria-label': 'Legend of the run bars' }, item('ok', '✓ done'), item('note', '⚠ check this'), item('err', '✗ failed'), item('stop', '■ stopped by you'), item('miss', '– missed'), item('ok', '↻ catch-up', ' cu'));
}
/**
 * The last 14 runs of an automation (069 H state.history), oldest → newest, as a bar; a tooltip says what each one was,
 * a click opens that run in its window. runs: the automation's rows (their facts give the error / remark / result).
 */
export function miniHistory(runs, s, dir = ctx.state.dir) {
  const hist = s.state?.history || [];
  const byId = new Map(runs.map((r) => [r.id, r]));
  const counts = s.state?.counts;
  const sum = counts ? [counts.done && `${counts.done} done`, counts.notes && `${counts.notes} to check`, counts.failed && `${counts.failed} failed`, counts.stopped && `${counts.stopped} stopped`, counts.missed && `${counts.missed} missed`].filter(Boolean).join(' · ') : '';
  return h(
    'div',
    { class: `tlast mini-hist${hist.length ? '' : ' nohist'}`, onclick: (e) => e.stopPropagation() },
    h('div', { class: 'lbl', title: `${s.runCount} in all${sum ? `\n${sum}` : ''}` }, hist.length ? `last ${hist.length} run${hist.length === 1 ? '' : 's'}` : 'runs'),
    hist.length
      ? h(
          'div',
          { class: 'abar', role: 'list' },
          hist.map((e) => {
            const [g, label, cls] = histCell(e);
            const f = byId.get(e.id)?.facts || {};
            const why = e.state === 'failed' ? errShort(f.error) || REASON_TXT[e.reason] : e.notes ? f.note : e.state === 'done' ? f.resultLine : null;
            const meta = [e.when, TRIGGER[e.trigger] || e.trigger, f.durationMs ? dur(f.durationMs) : ''].filter(Boolean).join(' · ');
            const cu = e.catchUp ? `↻ catch-up${e.missedCount ? ` after ${e.missedCount} missed` : ''}${f.sleptMin ? ` · the computer slept ${f.sleptMin} min` : ''}` : '';
            const tip = [`${g} ${label}`, meta, cu, why].filter(Boolean).join('\n');
            return h('button', { type: 'button', role: 'listitem', class: `ab-cell ab-${cls}${e.catchUp ? ' cu' : ''}${e.state === 'running' ? ' glow-working' : e.state === 'waiting' ? ' glow-waiting' : ''}`, title: tip, 'aria-label': tip.replace(/\n/g, ', '), onclick: () => ctx.selectRun(e.id, dir) });
          }),
        )
      : h('div', { class: 'dim small' }, 'never run'),
  );
}

// ---------- 069 J: the automation's window (tab) and a run's result ----------
/** "45 s", "3 min", "1 h 32 min" – how long a run took, in words that read at a glance. */
function durWords(ms) {
  if (ms == null || ms < 0) return '';
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} s`;
  const m = Math.round(s / 60);
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ''}`;
}
/** "Today" / "Yesterday" / "Wed 2 Dec" – the day a run belongs to (groups of the automation's run list). */
function dayLabel(iso, now = new Date()) {
  const t = new Date(iso || 0);
  if (!Number.isFinite(t.getTime()) || !iso) return 'Unknown day';
  const d0 = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const days = Math.round((d0 - new Date(t.getFullYear(), t.getMonth(), t.getDate())) / 864e5);
  if (days === 0) return 'Today';
  if (days === 1) return 'Yesterday';
  return t.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short', ...(t.getFullYear() !== now.getFullYear() ? { year: 'numeric' } : {}) });
}
const atHM = (iso) => (iso ? new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false }) : '');
/** How a run started: [icon, word, tooltip] – catch-up, by hand, webhook, an agent over MCP, the schedule. */
function runTrigger(r) {
  if (r.trigger === 'catch-up') {
    const m = r.facts?.missedCount;
    return ['clock', 'catch-up', `A run the schedule missed${m > 1 ? ` (${m}×)` : ''}, made up for${r.facts?.sleptMin ? ` – the computer slept ${r.facts.sleptMin} min during it` : ''}`];
  }
  if (r.origin?.by === 'mcp') return ['robot', 'agent', ctx.originTitle(r.origin).replace('Created', 'Started')];
  const [ic, word, title] = ctx.RUN_KIND[r.source] || ctx.RUN_KIND.schedule;
  return [ic, word === 'Manual' ? 'by hand' : word.toLowerCase(), title];
}
/**
 * A run of an automation in words: { glyph, tone, head, text } – what the user reads first (069 J, P1-3). The error
 * is said once (the head), the result is the agent's first line; ⚠ is a remark on a done run, not a failure.
 */
function runOutcome(r) {
  const f = r.facts || {};
  const st = f.state || (r.status === 'running' ? 'running' : null);
  switch (st) {
    case 'running':
      return { glyph: '●', tone: 'run', head: 'Running', text: '' };
    case 'checking':
      return { glyph: '●', tone: 'run', head: 'Checking the result', text: f.resultLine || '' };
    case 'waiting':
      return { glyph: '?', tone: 'wait', head: 'Waiting for your answer', text: '' };
    case 'waiting-approval': // stopped at a deferred call – Approve / Deny in the Inbox
      return { glyph: '?', tone: 'wait', head: 'Waiting for your approval', text: f.error || 'Approve or deny it in the Inbox' };
    case 'failed':
      return { glyph: '✗', tone: 'err', head: f.reason === 'timeout' ? 'Time limit' : f.reason === 'verify' ? 'Not done' : f.reason === 'interrupted' ? 'Interrupted' : f.reason === 'start' ? 'Did not start' : 'Failed', text: errShort(f.error) || REASON_TXT[f.reason] || 'failed' };
    case 'stopped':
      return { glyph: '■', tone: 'muted', head: 'Stopped by you', text: '' };
    case 'missed':
      return { glyph: '–', tone: 'muted', head: 'Missed', text: 'the computer was off or asleep at that time' };
    case 'skipped':
      return { glyph: '–', tone: 'muted', head: 'Skipped', text: 'the previous run was still going' };
    case 'blocked':
      return { glyph: '⊘', tone: 'wait', head: 'Not started', text: f.error || 'the check before the run failed' };
    case 'waiting-limit': // 090
      return { glyph: '◔', tone: 'muted', head: 'Plan limit', text: f.error || 'the 5-hour window was almost used up – the run starts after the reset' };
    case 'done':
      return { glyph: f.note ? '⚠' : '✓', tone: f.note ? 'note' : 'ok', head: f.note ? 'Done – check this' : 'Done', text: f.resultLine || '' }; // 180
    default:
      return { glyph: '○', tone: 'muted', head: r.status || '—', text: errShort(r.error) || '' };
  }
}
/** The automation's runs (newest first) – the same entries as its bar (missed records folded into their catch-up are not here). */
const taskRuns = (p, id) => (p?.runs || []).filter((r) => r.kind === 'run' && r.scheduleId === id);
/** Opens an automation in its own window (tab) – also selects it (the keys r / e / i act on it). */
export function openTaskView(id, dir = ctx.state.dir) {
  const s = ctx.projOf(dir)?.schedules.find((x) => x.id === id) || null;
  if (dir === ctx.state.dir) ctx.state.task = id;
  ctx.openTab({ type: 'task', dir, id, title: s?.name || null });
}
/** A run opened from the automation's window: Back returns there (not to the Overview). */
function openRunFrom(id, from) {
  const t = { type: 'run', dir: ctx.tabOf(from)?.dir || ctx.state.dir, runId: id };
  t.key = ctx.tabKey(t);
  const have = ctx.tabOf(t.key);
  (have || t).from = from;
  ctx.openTab(have || t);
}
/** ‹ previous / next › of a run: the same window shows the other run (no new tab for every step). */
function swapRun(id) {
  const t = ctx.curTab();
  if (t.type !== 'run') return ctx.selectRun(id);
  const key = ctx.tabKey({ type: 'run', dir: t.dir, runId: id });
  if (ctx.tabOf(key)) return ctx.activateTab(key);
  t.runId = id;
  t.key = key;
  t.title = null;
  ctx.tabs.active = ctx.tabs.shown = key;
  Object.assign(ctx.state, { runId: id, run: null, runErr: null }); // 253
  ctx.renderDetail();
  ctx.saveTabs();
  ctx.renderTabbar();
  $('detail').scrollTop = 0;
  ctx.refresh();
}
/** One run in the automation's list: glyph · result in words · when · how long · how it started. */
function taskRunRow(r, from) {
  const o = runOutcome(r);
  const [tIc, tWord, tTitle] = runTrigger(r);
  const live = r.status === 'running';
  const took = r.facts?.durationMs ? durWords(r.facts.durationMs) : live ? 'now' : '';
  return h(
    'button',
    { type: 'button', class: `trun tone-${o.tone}${live ? ' glow-working' : ''}`, 'data-id': r.id, title: [`${o.glyph} ${o.head}`, o.text, r.facts?.note ? `⚠ ${r.facts.note}` : '', fullDate(r.startedAt)].filter(Boolean).join('\n'), onclick: () => openRunFrom(r.id, from) },
    h('span', { class: 'ts-glyph', 'aria-hidden': 'true' }, o.glyph),
    h('span', { class: 'tr-main' }, h('span', { class: 'tr-text' }, o.tone === 'err' || o.tone === 'muted' || !o.text ? h('b', {}, o.head) : null, (o.tone === 'err' || o.tone === 'muted') && o.text ? ' · ' : null, o.text), r.facts?.note ? h('span', { class: 'tr-note' }, '⚠ remark') : null),
    h('span', { class: 'tr-when' }, atHM(r.startedAt)),
    h('span', { class: 'tr-dur' }, took),
    h('span', { class: 'tr-trig', title: tTitle }, I(tIc, 12), h('span', {}, tWord)),
  );
}
/** The window of one automation (069 J, P2-2): head, status, stats, trend, the bar, its runs by day, prompt. */
function renderTaskView(t) {
  const d = $('detail');
  d.className = 'task-view';
  const p = ctx.projOf(t.dir);
  const s = p ? p.schedules.find((x) => x.id === t.id) : null;
  if (!s) return fill(d, h('div', { class: 'd-head' }, ctx.backBtn('detail'), h('div', { class: 'd-title' }, t.title || 'Automation')), h('div', { class: 'none' }, p ? 'This automation is not in domek.json any more.' : ctx.state.projErr?.text || 'Loading…'));
  ctx.retitleTab(t, s.name);
  const st = s.state || {};
  const runs = taskRuns(p, s.id);
  const live = runs.some((r) => r.status === 'running');
  const stats = st.stats || {};
  const stat = (n, label, cls, title) => h('div', { class: `tv-stat ${cls}`, title }, h('b', {}, String(n)), h('span', {}, label));
  const nextTxt = s.error ? '—' : st.status === 'paused' || !s.enabled ? 'paused' : s.nextLabel;
  // the runs, by day; the first 30 unless "Show all"
  ctx.state.taskAll ||= new Set();
  const all = ctx.state.taskAll.has(s.id);
  const shown = all ? runs : runs.slice(0, 30);
  const groups = [];
  for (const r of shown) {
    const label = dayLabel(r.startedAt);
    if (groups.at(-1)?.label !== label) groups.push({ label, runs: [] });
    groups.at(-1).runs.push(r);
  }
  ctx.state.tvOpen ||= {};
  const fold = (key, title, body) => h('details', { class: 'sec tv-fold', open: !!ctx.state.tvOpen[key], ontoggle: (e) => (ctx.state.tvOpen[key] = e.target.open) }, h('summary', { class: 'sec-title' }, title), body);
  fill(
    d,
    h(
      'div',
      { class: 'd-head' },
      ctx.backBtn('detail'),
      h('div', { class: 'd-title' }, s.name),
      h(
        'div',
        { class: 'tv-acts' },
        h('button', { class: 'btn primary run-now', disabled: !!s.error || live, title: s.error ? 'It cannot run until its settings are fixed' : live ? 'Already running' : 'Run it now, once (r)', 'data-act': ctx.runKey(p.dir, s.id), onclick: () => ctx.runNow(s, p.dir) }, I('play', 12), h('span', { class: 'tv-lbl' }, live ? 'Running…' : 'Run now')),
        h('button', { class: 'btn ghost tv-edit', title: 'Edit this automation in the chat (e)', onclick: () => ctx.taskDialog(s.id, { dir: p.dir }) }, I('edit', 13), h('span', { class: 'tv-lbl' }, 'Edit')),
        h('button', { class: 'btn ghost icon task-more', title: 'More – duplicate, delete', 'aria-label': `More for ${s.name}`, 'aria-haspopup': 'menu', 'aria-expanded': 'false', 'data-menu-key': `tv:${s.id}`, onclick: (e) => ctx.ctxMenu(e, ctx.taskMenuItems(s, p.dir), { below: true }) }, I('more')),
      ),
    ),
    h(
      'div',
      { class: 'tv-meta' },
      h(
        'label',
        { class: `switch${s.error ? ' blocked' : ''}`, title: s.error ? 'It cannot run until its settings are fixed' : s.enabled ? 'On – click to pause' : 'Paused – click to turn on' },
        h('input', { type: 'checkbox', checked: s.enabled, 'aria-label': `${s.name}: ${s.enabled ? 'on' : 'paused'}`, disabled: !!s.error && !s.prompt, onchange: () => ctx.toggle(s) }),
        h('span', { class: 'slider' }),
      ),
      h('span', {}, whenLabel(s)),
      h('span', { class: 'sep' }, '·'),
      h('span', { class: `t-agent agent-${s.agent}` }, I('robot', 12), ctx.runAgent(s.agent)[0]),
      s.timeoutMin ? [h('span', { class: 'sep' }, '·'), h('span', { title: 'Time limit of a run (timeoutMin)' }, `limit ${s.timeoutMin} min`)] : null,
      s.catchUp ? [h('span', { class: 'sep' }, '·'), h('span', { title: 'A missed run is made up for once the computer is fully awake' }, '↻ catch-up')] : null,
      h('span', { class: 'sep' }, '·'),
      h('span', { class: s.enabled && !s.error ? 'accent' : 'dim' }, `next ${nextTxt}`),
    ),
    h('div', { class: 'tv-status' }, autoStatus(s, p)),
    // the trends the status box does not say already (it shows the first one besides the streak; a streak is its line)
    (st.trend || []).filter((x, k, all) => x !== all.find((y) => y.kind !== 'error-streak') && (x.kind !== 'error-streak' || st.status !== 'failing')).map((x) => h('div', { class: 'tv-trend' }, h('span', { class: 'hint-ic', 'aria-hidden': 'true' }, 'i'), errShort(x.text))),
    runs.length
      ? h(
          'div',
          { class: 'tv-stats' },
          stat(stats.done ?? 0, 'done', 'ok', 'Runs that did their job (with or without a remark)'),
          stat(stats.notes ?? 0, 'of them with ⚠', 'note', 'Done, but the verifier noted something (⚠) – counted in done too'),
          stat(stats.failed ?? 0, 'failed', 'err', 'Runs that did not deliver – error, time limit, the check found it not done'),
          stats.stopped ? stat(stats.stopped, 'stopped', 'muted', 'Stopped by you') : null,
          stats.missed ? stat(stats.missed, 'missed', 'muted', 'Missed by the schedule (computer off or asleep)') : null,
          stat(stats.avgMs ? durWords(stats.avgMs) : '—', 'average', 'muted', 'Average time of the runs that did their job'),
        )
      : null,
    runs.length ? h('div', { class: 'tv-bar' }, miniHistory(runs, s), histLegend()) : null,
    h(
      'div',
      { class: 'sec tv-runs' },
      h('div', { class: 'sec-title' }, `Runs`, h('span', { class: 'dim' }, ` ${runs.length}`)),
      runs.length ? null : h('div', { class: 'none' }, 'Not run yet – Run now runs it once.'),
      groups.map((g) => h('div', { class: 'tv-day' }, h('div', { class: 'tv-day-h' }, g.label), g.runs.map((r) => taskRunRow(r, t.key)))),
      runs.length > shown.length ? h('button', { class: 'btn ghost more-btn', onclick: () => (ctx.state.taskAll.add(s.id), renderDetail()) }, `Show all ${runs.length}`) : null,
    ),
    fold('prompt', 'Prompt', h('pre', { class: 'prompt' }, s.prompt || '')),
    s.check ? fold('check', 'Success criteria (the verifier)', h('div', { class: 'tv-check' }, s.check)) : null,
  );
  ctx.syncGlow(d);
}
// the type of a session as a quiet icon + word (was a raw "chat" / "external" tag)
export const SESS_KIND = {
  chat: ['chat', 'Chat', 'A chat started in domek.sh'],
  'chat-external': ['chat', 'Chat', 'A session started outside domek.sh, continued here as a chat'],
  terminal: ['terminal', 'Terminal', 'An interactive session in the built-in terminal'],
  shell: ['terminal', 'Shell', 'Your login shell in the built-in terminal'],
  external: ['external', 'Outside', 'Started outside domek.sh (Claude Code or Hermes Agent run directly in this folder)'],
  // 069 L: claude -p started by a script, cron or another scheduler; Zeno's own add / improve session
  elsewhere: ['external', 'Elsewhere', 'Run from elsewhere – claude -p started outside domek.sh (a script, a cron job, another scheduler)'],
  helper: ['sparkle', 'Setup', 'With Claude – the session domek.sh opened to add or improve an automation with Claude'],
};
/**
 * 069 L (P2-1): the runs started from elsewhere (claude -p, Hermes cron) – one folded row at the end of Sessions:
 * how many, how many jobs, the last one; a hint when a job repeats an automation of this project (visible folded);
 * unfolded: per job, its runs (newest first).
 */
export function elsewhereGroup(rows, liveOf) {
  const jobs = new Map();
  for (const r of rows) {
    const k = r.group || sessTitle(r).title;
    if (!jobs.has(k)) jobs.set(k, []);
    jobs.get(k).push(r);
  }
  const at = (r) => r.lastAt || r.startedAt || '';
  const newest = rows.reduce((a, b) => (at(b) > at(a) ? b : a), rows[0]);
  const dups = [...new Map(rows.filter((r) => r.dupOf).map((r) => [r.dupOf.id, r.dupOf])).values()];
  const open = !!ctx.state.bgOpen;
  const liveN = rows.filter(liveOf).length;
  const names = [...jobs.keys()];
  const what = names.length === 1 ? names[0] : `${names.length} jobs`;
  const toggle = () => ((ctx.state.bgOpen = !ctx.state.bgOpen), (ctx.state.sig = null), ctx.render());
  const n = (k, one) => `${k} ${one}${k === 1 ? '' : 's'}`;
  return h(
    'div',
    { class: `bg-group${open ? ' open' : ''}` },
    h(
      'button',
      { type: 'button', class: 'bg-head', 'aria-expanded': open ? 'true' : 'false', title: 'Runs of claude -p started outside domek.sh in this folder – by a script, a cron job or another scheduler. Not conversations: shown apart.', onclick: toggle },
      I(open ? 'chevron-down' : 'chevron-right', 14),
      h('span', { class: 'bg-title' }, 'Run from elsewhere'),
      h('span', { class: 'dim' }, ` ${rows.length}`),
      liveN ? h('span', { class: 'live-dot bg-live' }, 'running') : null,
      h('span', { class: 'bg-sub dim', title: names.join('\n') }, `${what} · last ${relTime(at(newest)) || '—'}`),
    ),
    dups.map((d) =>
      h(
        'div',
        { class: 'bg-dup' },
        I('warning', 13),
        h('span', {}, 'Same prompt as your automation ', h('button', { type: 'button', class: 'linklike bg-dup-link', title: 'Open the automation', onclick: () => openTaskView(d.id) }, `“${d.name}”`), ' – the same work may run twice.'),
        ctx.infoTip('Something outside domek.sh (a cron job, a script, another scheduler) runs claude -p in this folder with the same prompt as this automation. If it is the same job, keep one: turn the automation off here, or remove the other scheduler.'),
      ),
    ),
    open
      ? h(
          'div',
          { class: 'bg-runs' },
          [...jobs].map(([name, list]) => [
            jobs.size > 1 || list.length > 1 ? h('div', { class: 'bg-job-head' }, h('span', { class: 'bg-job-name' }, name), h('span', { class: 'dim' }, ` · ${n(list.length, 'run')}`)) : null,
            (ctx.state.bgAll ? list : list.slice(0, 5)).map((r) => sessionRow(r, liveOf(r))),
            !ctx.state.bgAll && list.length > 5 ? h('button', { class: 'btn ghost more-btn', onclick: () => ((ctx.state.bgAll = true), (ctx.state.sig = null), ctx.render()) }, `Show all ${list.length}`) : null,
          ]),
        )
      : null,
  );
}
// Claude Code writes these as "user" lines – never a title (the server skips them too, src/session.js isSystemNote;
// this catches names saved before that)
const SYS_NOTE = /^\s*(\[(Request interrupted by user|Request cancelled by user|Interrupted by user)[^\]]*\]|This session is being continued from a previous conversation\b)/i;
/**
 * The title of a session row (035): a name given by hand > the first real prompt > the summary's first sentence.
 * Returns { title, fromSummary } – a title taken from the summary is not repeated under it.
 */
export function sessTitle(r) {
  if (r.nameLocked && r.name) return { title: r.name, fromSummary: false };
  // shells saved before "Shell · 14:32" were all "Terminal session" – named by their start time here too
  if ((r.source === 'shell' || r.agent === 'shell') && (!r.name || /^(Terminal session|Custom session(: shell)?)$/.test(r.name))) return { title: shellTitle(r.startedAt), fromSummary: false };
  const t = String(r.name || '').replace(/^Custom session(?::\s*|$)/, '').trim();
  if (t && !SYS_NOTE.test(t)) return { title: t, fromSummary: false };
  const s = String(r.summary || (r.recap?.state === 'done' ? r.recap.summary : '') || '').replace(/\s+/g, ' ').trim();
  if (s) {
    const first = s.split(/(?<=[.!?])\s/)[0];
    return { title: first.length > 90 ? `${first.slice(0, 88)}…` : first, fromSummary: true };
  }
  // the server's title (a live terminal's first prompt, else "Claude · 14:32") – never "Untitled session"
  if (r.title && !/^Custom session\b/.test(r.title)) return { title: r.title, fromSummary: false };
  return { title: r.source === 'shell' ? 'Shell' : agentTimeTitle(r.agent, r.startedAt), fromSummary: false };
}
/** "Claude · 14:32" / "Hermes · 3 Dec 14:32" – a session with nothing to name it by (like shellTitle). */
function agentTimeTitle(agent, iso) {
  return shellTitle(iso).replace(/^Shell/, ctx.agentInfo(agent).short);
}
/** A session's automatic name without "Custom session: " ('' for the bare default) – src/session.js sessionDisplayName. */
export const sessDisplay = (name) => {
  const t = String(name || '').replace(/^Custom session(?::\s*|\s*$)/, '').trim();
  return t && !SYS_NOTE.test(t) ? t : '';
};
/** a title as people see it – without the "(continued)" the server adds to a resumed terminal's title. */
export const plainTitle = (t) => String(t || '').replace(/\s*\(continued\)\s*$/, '');
/** "Shell · 14:32" (today) / "Shell · 3 Dec 14:32" – like src/session.js shellName. */
function shellTitle(iso) {
  const t = Date.parse(iso || '');
  if (!Number.isFinite(t)) return 'Shell';
  const d = new Date(t);
  const hm = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
  return d.toDateString() === new Date().toDateString() ? `Shell · ${hm}` : `Shell · ${d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' })} ${hm}`;
}
/** "5 min ago", "3 h ago", "yesterday", "4 days ago", else the date – the full date goes into the tooltip. */
export function relTime(iso, now = Date.now()) {
  const t = Date.parse(iso || '');
  if (!Number.isFinite(t)) return '';
  const m = Math.round((now - t) / 60000);
  if (m < 1) return 'just now';
  if (m < 60) return `${m} min ago`;
  const hrs = Math.round(m / 60);
  if (hrs < 24) return `${hrs} h ago`;
  const days = Math.round(hrs / 24);
  if (days < 2) return 'yesterday';
  if (days < 7) return `${days} days ago`;
  return new Date(t).toLocaleDateString(undefined, { day: 'numeric', month: 'short', ...(new Date(t).getFullYear() !== new Date(now).getFullYear() ? { year: 'numeric' } : {}) });
}
export const fullDate = (iso) => (iso && Number.isFinite(Date.parse(iso)) ? new Date(iso).toLocaleString(undefined, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '');
/** What the state of a live session outside domek.sh means: open in a terminal (219), or only a file that just moved. */
export const outsideTip = (r) => (r.open ? `${r.working ? 'working' : 'idle'} – open in a terminal outside domek.sh` : 'working – active in the last 2 minutes');
/** One row of the Sessions list (035): agent · title + up to 2 lines of summary · type · when · cost / messages; live ones glow. */
export function sessionRow(r, live) {
  const ext = r.kind === 'external';
  const la = live ? ctx.liveRow({ type: r.mode === 'chat' ? 'chat' : r.live ? 'term' : 'run', dir: ctx.state.dir, id: r.id, runId: r.id, pty: r.live }) : null;
  const st = la?.state || (ext && r.open ? (r.working ? 'working' : 'idle') : null); // 219: open in a terminal, idle or not
  const unread = ctx.unreadOf(la);
  const agent = ctx.agentOrShell(r.agent);
  const open = () => (ext ? ctx.openExternal(ctx.state.dir, r) : r.mode === 'chat' ? ctx.openChat(ctx.state.dir, r.id) : r.live ? ctx.attachTerm(r.live) : ctx.selectRun(r.id));
  const { title: shown, fromSummary } = sessTitle(r);
  const tg = { dir: ctx.state.dir, ref: r.id, title: shown };
  const [kIc, kTxt, kTitle] = (ext && r.headless ? SESS_KIND.elsewhere : ext && r.helper ? SESS_KIND.helper : null) || SESS_KIND[r.source] || ['chat', 'Session', 'A session'];
  const at = ext ? r.lastAt || r.startedAt : r.startedAt;
  const num = r.costUsd != null ? cost(r.costUsd, 2) : r.messages != null ? `${r.messages} msg${r.messages === 1 ? '' : 's'}` : '';
  // a row that did not change stays the same node across refreshes (patchKids) – the signature is everything its
  // handlers use; a live row shows "live", not its time, so its last activity moving (every write) does not rebuild it
  const sigData = live && ext ? { ...r, lastAt: null } : r;
  return ctx.tickTimes(withSig(h(
    'div',
    { class: `sessrow${live ? ` live ${ctx.glowCls(st || (ext ? 'idle' : 'working'))}` : ''}`, 'data-source': r.source || '', ...kbRow(`sess:${r.id}`), onclick: open, ...ctx.holdToRename(tg) },
    ctx.agentIcon(agent),
    h('div', { class: 'smain' }, h('div', { class: 'sname', title: shown }, shown), r.summary && !fromSummary ? h('div', { class: 'ssum dim' }, r.summary) : null),
    ctx.renameBtn(tg, 'row-ren'),
    h(
      'div',
      { class: 'smeta' },
      h('span', { class: 'stype', title: kTitle }, I(kIc, 12), kTxt),
      live
        ? h('span', { class: 'swhen' }, stateMark(st || 'working', { unread, title: ext ? outsideTip(r) : null })) // 151 e2: one state mark
        : h('span', { class: 'swhen', title: `${kTxt} · ${ext ? 'last activity' : 'started'} ${fullDate(at)}${num ? ` · ${num}` : ''}`, 'data-rel': at || '', 'data-rel-alt': r.when || null }),
      h('span', { class: 'snum', title: r.costUsd != null ? 'Cost of this session' : r.messages != null ? 'Messages in this session' : null }, num),
    ),
  ), ctx.state.dir, sigData, live, st, unread)); // 151: its time filled after withSig (any container)
}

// ---------- detail panel ----------
export function section(title, ...body) {
  return h('div', { class: 'sec' }, h('div', { class: 'sec-title' }, title), ...body);
}
/**
 * Declared inputs / outputs of a run (028): "Waiting for your answer" (open questions, the Inbox's form), "Outputs"
 * (declared: delivered ✓ with a tile / missing ✗, plus extra ones) and "Inputs" (answers given).
 */
function runIOSections(r) {
  const io = r.io;
  if (!io) return [];
  const open = io.requests.filter((q) => q.state === 'open');
  const answered = io.requests.filter((q) => q.answer);
  const missing = new Set(r.missingOutputs || []);
  return [
    open.length
      ? h(
          'div',
          { class: 'sec waiting-answer glow-waiting' },
          h('div', { class: 'sec-title' }, 'Waiting for your answer'),
          open.map((q) => h('div', { class: 'wait-q' }, h('div', { class: 'inbox-q' }, q.question), q.name ? h('div', { class: 'dim small' }, `input "${q.name}" · ${q.type}`) : null, ctx.answerForm({ runId: r.id, requestId: q.id, inputType: q.type, options: q.options }))),
        )
      : null,
    io.outputs.length
      ? section(
          'Outputs',
          h(
            'div',
            { class: 'out-list' },
            io.outputs.map((o) =>
              o.output
                ? h('div', { class: 'out-row ok' }, h('div', { class: 'out-mark' }, I('check', 14)), ctx.outputTile(r.id, { name: o.name, ...o.output }, { dir: ctx.state.dir }))
                : h('div', { class: `out-row ${missing.has(o.name) || (o.required && r.status !== 'running' && r.outcome !== 'waiting') ? 'missing' : 'pending'}` }, h('div', { class: 'out-mark' }, missing.has(o.name) ? I('error', 14) : '·'), h('div', {}, h('b', {}, o.name), h('span', { class: 'pill small muted' }, o.type), o.required ? null : h('span', { class: 'dim small' }, ' optional'), h('div', { class: 'dim small' }, missing.has(o.name) ? 'missing – not delivered by this run' : r.status === 'running' || r.outcome === 'waiting' ? 'not delivered yet' : 'not delivered'), o.description ? h('div', { class: 'dim small' }, o.description) : null)),
            ),
          ),
        )
      : null,
    answered.length
      ? section(
          'Inputs',
          h(
            'ul',
            { class: 'in-list' },
            answered.map((q) => h('li', {}, h('b', {}, q.name || q.question.slice(0, 60)), ': ', [q.answer.choice, q.answer.text, ...(q.answer.files || []).map((f) => `file ${f}`)].filter((x) => x != null && x !== '').join(' · ') || '(empty)', h('span', { class: 'dim small' }, ` · ${ctx.since(q.answer.at)} ago`))),
          ),
        )
      : null,
  ];
}

/** Files of a run (022): pinned to the task, attached to the webhook call, warnings about them – tiles like the chat's. */
function runFilesSection(r) {
  const pinned = r.taskFiles || [];
  const hook = r.webhookFiles || [];
  const warn = r.fileWarnings || [];
  if (!pinned.length && !hook.length && !warn.length) return null;
  const dir = ctx.state.dir;
  return section(
    'Files',
    h(
      'div',
      { class: 'ftiles run-files' },
      pinned.map((p) => ctx.fileTile({ dir, path: p }, { name: p.split('/').pop(), label: /^\.(domek|zenoblue|zenobot|cc-scheduler)\/files\//.test(p) ? 'uploaded to the automation' : `pinned · ${p}` })),
      hook.map((f) => ctx.fileTile({ dir, path: f.path }, { name: f.name, size: f.size, label: f.input ? `from the webhook → input "${f.input}"` : 'from the webhook' })),
    ),
    warn.map((w) => h('div', { class: 'hint warn' }, `${w}`)),
  );
}

/**
 * 240 e2: "Continue" of an ended chat (the old view: claude -p / hermes --oneshot per message) – the ref of a new live
 * session that resumes the same conversation (`<bin> --resume <session id>`, terminal.js kind "external"), or null
 * (still open, no session id, Antigravity, or no terminal on this server).
 */
export function oldChatContinue(r) {
  if (!r || r.mode !== 'chat' || r.chatOpen || r.status === 'running' || !r.sessionId) return null;
  if (ctx.state.web && !ctx.state.web.terminal) return null;
  const agent = ctx.agentKnown(r.agent) ? r.agent : 'claude';
  return `ext-${agent}-${r.sessionId}`;
}
export function renderDetail() {
  const d = $('detail');
  const ct = ctx.curTab();
  if (ct?.type === 'task' && ctx.tabs.shown === ct.key) return renderTaskView(ct); // 069 J: the automation's window
  if (ct?.type === 'context' && ctx.tabs.shown === ct.key) return ctx.renderContextView(ct); // 070 M2
  const r = ctx.state.run;
  // keep the answer being typed – only while this same run is shown (another run / tab renders as usual)
  if (r && ctx.typingAnswer() && d.contains(document.activeElement) && !d.classList.contains('hidden') && document.activeElement.closest('.answer-form')?.dataset.run === r.id) return;
  // a session's window says its title (first prompt / summary), not "Custom session: o t…"
  const rTitle = r ? (r.kind === 'session' ? sessTitle(r).title : r.name) : '';
  if (r) ctx.retitleTab(ctx.curTab(), rTitle, r.agent);
  // 253: its window is open, the entry on its way (or it could not be read)
  if (!r && ct?.type === 'run' && ctx.tabs.shown === ct.key && ctx.state.runId) {
    d.className = '';
    const err = ctx.state.runErr;
    return fill(d, h('div', { class: 'd-head' }, ctx.backBtn('detail'), h('div', { class: 'd-title' }, ctx.plainTitle(ct.title) || 'Session'), ctx.hopEl()), err ? loadError(err) : skel(6, 'wait-skel'));
  }
  if (!r) {
    d.className = 'hidden';
    return fill(d);
  }
  d.className = '';
  const o = outInfo(r);
  const v = r.verify;
  const meta = [
    ['started', r.startedAt ? new Date(r.startedAt).toLocaleString() : '—'],
    ['trigger', TRIGGER[r.trigger] || r.trigger || '—'],
    r.origin?.by === 'mcp' ? ['started by', `an agent over MCP${r.origin.client ? ` (${r.origin.client})` : ''}${r.origin.task ? ` · from a run of “${r.origin.task}”` : ''}`] : null,
    ['duration', runDur(r) || '—'],
    ['agent', r.agent === 'shell' ? 'Shell (plain terminal)' : ctx.runAgent(r.agent)[1]],
    // (the agent's own usage shape: Antigravity's has total_tokens, the others' input / output)
    r.tokens && r.tokens.total_tokens != null ? ['tokens', `${r.tokens.total_tokens ?? '?'} (in ${r.tokens.input_tokens ?? '?'} · out ${r.tokens.output_tokens ?? '?'}${r.tokens.thinking_tokens ? ` · thinking ${r.tokens.thinking_tokens}` : ''}${r.tokens.cache_read_tokens ? ` · cache ${r.tokens.cache_read_tokens}` : ''})`] : null,
    r.endedBy === 'idle' ? ['ended', 'ended after a long time without activity (asleep for sessionExpireDays)'] : null,
    r.resumes ? ['continued', `${r.resumes}× · first started ${r.firstStartedAt ? new Date(r.firstStartedAt).toLocaleString() : '—'}`] : null,
    // who paid (init.apiKeySource / isUsingOverage) – a paid source is marked, a stopped run says so
    r.billing ? ['billed to', r.billing.blocked ? `${r.billing.label} – stopped, paid API not allowed` : r.billing.kind === 'api-key' || r.billing.overage ? `${r.billing.label} (paid)` : r.billing.label] : null,
    ['cost', r.costUsd != null ? cost(r.costUsd, 4) + (v?.costUsd ? ` + ${cost(v.costUsd, 4)} verify` : '') : ctx.agentInfo(r.agent).noCostNote],
    r.tokens && r.tokens.total_tokens == null ? ['tokens', `${r.tokens.input ?? 0} in · ${r.tokens.output ?? 0} out`] : null,
    ['model', r.model || 'default'],
    r.kind === 'session' && r.mode !== 'chat' ? null : ['mode', ctx.agentInfo(r.agent).bypassOnly ? (r.permissionMode === 'bypassPermissions' || r.permissionMode === 'yolo' ? '--yolo' : r.mode === 'chat' ? `${ctx.agentInfo(r.agent).short} rules` : `n/a for ${ctx.agentInfo(r.agent).short}`) : ctx.MODE_LABEL[r.agent] ? ctx.MODE_LABEL[r.agent](r.permissionMode) : r.permissionMode || '—'],
    r.numTurns != null ? ['turns', String(r.numTurns)] : null,
    r.sessionId ? ['session', r.sessionId] : null,
  ].filter(Boolean);
  const verdict = v
    ? v.state === 'checking'
      ? h('div', { class: 'verdict check' }, h('div', { class: 'vhead' }, `checking… (${v.model || 'haiku'})`))
      : r.outcome === 'error' && v.status !== 'error'
        ? h('div', { class: 'verdict muted' }, h('div', { class: 'vhead' }, I('info'), 'The verifier thinks the work got done – the run itself failed', h('span', { class: 'dim small' }, v.model ? `  · ${v.model}` : '')), v.summary ? h('div', { class: 'vsum' }, v.summary) : null) // 180: the run's error wins
        : h('div', { class: `verdict ${OUT[v.status]?.cls || 'warn'}` }, h('div', { class: 'vhead' }, I(OUT[v.status]?.icon || 'warning'), `Verification: ${v.status}`, h('span', { class: 'dim small' }, v.model ? `  · ${v.model}` : '')), v.summary ? h('div', { class: 'vsum' }, v.summary) : null)
    : null; // 063 E: no card for "no verification" – only a verdict (or a check in progress) is shown
  // 063 E (P2-2): a failed run of an automation offers the next step – run it again, or fix it with Claude
  const failed = r.outcome === 'error' && r.kind !== 'external';
  const sched = r.kind !== 'session' && r.scheduleId ? ctx.projOf(ctx.curDir())?.schedules.find((s) => s.id === r.scheduleId) : null;
  const again = failed && sched;
  const sec2 = again ? 'btn' : 'btn primary'; // the session buttons step back when "Run again" is the main action
  const rc = r.kind === 'session' ? r.recap : null;
  const recapBox =
    r.kind !== 'session'
      ? null
      : r.mode === 'chat' && r.chatOpen
        ? h('div', { class: 'verdict check recap' }, h('div', { class: 'vhead' }, r.status === 'running' ? 'Claude is answering in the chat' : 'chat open – summarized when you end it'))
      : r.status === 'running' && r.detached
        ? h('div', { class: 'verdict warn recap detached' }, h('div', { class: 'vhead' }, I('warning'), 'Detached – no terminal'), h('div', { class: 'vsum' }, r.detached === 'asleep' ? 'The domek.sh that kept this session asleep has stopped, so nothing can open it. Take over brings it back in a new terminal, right where it was.' : `The domek.sh that hosted this terminal has stopped, but ${ctx.agentInfo(r.agent).short} still runs without a screen – nothing can reach it. Take over stops that process and resumes the session (${ctx.agentInfo(r.agent).bin} --resume) in a new terminal, with its history.`))
      : r.status === 'running'
        ? h('div', { class: 'verdict check recap' }, h('div', { class: 'vhead' }, r.agent === 'shell' ? 'shell open in the terminal – its output is kept when it ends' : 'session open in the terminal – summarized when it ends'))
        : !rc || rc.state === 'checking'
          ? h('div', { class: 'verdict check recap' }, h('div', { class: 'vhead' }, `summarizing… (${rc?.model || 'haiku'})`))
          : h('div', { class: `verdict sess recap${rc.failed || rc.skipped ? ' warn' : ''}` }, h('div', { class: 'vhead' }, I('terminal'), 'Session summary', h('span', { class: 'dim small' }, rc.model ? `  · ${rc.model}${rc.costUsd ? ` · ${cost(rc.costUsd, 4)}` : ''}` : '')), rc.summary ? h('div', { class: 'vsum' }, rc.summary) : null);
  const out = r.kind === 'session' ? (r.status !== 'success' ? r.error : null) : r.result || (r.status !== 'success' ? r.error : null);
  // 181: an error the agent did not explain itself (a bare code) – in plain words, the code under "Details"
  const outSec = out ? section(r.status === 'success' || r.status === 'waiting_input' ? 'Agent answer' : 'Error', out === r.error && r.status !== 'success' && r.status !== 'waiting_input' ? errBlock(out) : h('pre', { class: `answer${r.status === 'success' || r.status === 'waiting_input' ? '' : ' err'}` }, out)) : null;
  // the transcript: open by default for a failed run, from its last lines (the error is at the end); per run
  ctx.state.trOpen ||= new Map();
  const trOpen = ctx.state.trOpen.get(r.id) ?? (ctx.state.transcriptOpen || failed);
  const TR_TAIL = 40;
  const trAll = !!ctx.state.trAll?.has(r.id) || !failed || (r.transcript?.length || 0) <= TR_TAIL + 5;
  const trShown = trAll ? r.transcript || [] : r.transcript.slice(-TR_TAIL);
  const transcriptSec = [historyBgSec(r), r.transcript?.length
    ? h(
        'details',
        { class: 'sec transcript', open: trOpen, ontoggle: (e) => ctx.state.trOpen.set(r.id, e.target.open) },
        h('summary', { class: 'sec-title' }, `Transcript (${r.transcript.length})`),
        trAll ? null : h('button', { type: 'button', class: 'btn ghost tiny tr-all', onclick: () => ((ctx.state.trAll ||= new Set()).add(r.id), renderDetail()) }, `Show all ${r.transcript.length} lines`, h('span', { class: 'dim' }, ` – the last ${TR_TAIL} are below`)),
        // the hint (029) is appended to the transcript as a last line – informational, not an error
        trShown.map((t) => h('div', { class: `tl ${r.hint && t.kind === 'error' && t.text === r.hint ? 'hint' : t.kind}`, title: /^end: /.test(t.text) && errShort(t.text) !== t.text ? t.text : null }, /^end: /.test(t.text) ? errShort(t.text) : t.text)), // 181: "end: error_during_execution" in words, the code in its tooltip
      )
    : null];
  const hintBox = r.hint ? h('div', { class: 'banner info run-hint', role: 'note' }, h('div', {}, h('span', { class: 'hint-ic', 'aria-hidden': 'true' }, 'i'), ' ', r.hint), r.missingAgent ? h('div', { class: 'small' }, h('button', { class: 'btn primary tiny run-install', onclick: () => ctx.agentsDlg() }, I('download', 12), `Install ${ctx.AGENT_NAMES[r.missingAgent] || r.missingAgent}…`)) : /subagent/i.test(r.hint) ? h('div', { class: 'small dim' }, 'The limit is in Settings (the gear at the bottom of the left column) – ', h('button', { class: 'btn ghost tiny open-settings', onclick: () => ctx.settingsDlg() }, 'Open Settings')) : null) : null;
  // 069 J (P1-3): a run (of an automation, or started by an agent): Result → What now → Details
  if (r.kind === 'run') return renderRunResult(d, r, { sched, meta, rTitle, transcriptSec, hintBox });
  fill(
    d,
    // 063 E (P3-4): no × here – the tab has it (and Cmd/Ctrl+W); the phone has ‹ Back
    h('div', { class: 'd-head' }, ctx.backBtn('detail'), h('div', { class: 'd-title' }, rTitle), (ctx.projOf(ctx.curDir())?.home ? null : ctx.renameBtn({ dir: ctx.curDir(), ref: r.id, title: rTitle }, 'head-ren')), ctx.hopEl()),
    h('div', { class: 'd-status' }, h('span', { class: `pill big ${o.cls}` }, o.label), v && r.status !== 'success' && r.status !== 'running' ? h('span', { class: 'dim small' }, `process: ${r.status}`) : null),
    h(
      'div',
      { class: 'd-actions' },
      r.mode === 'chat' && r.chatOpen ? h('button', { class: 'btn primary open-chat', title: 'Show the conversation and continue it', onclick: () => ctx.openChat(ctx.curDir(), r.id) }, 'Open chat') : null,
      // 240 e2: an ended chat (the old claude -p view) goes on as a live session – Terminal | Messages, the same conversation
      oldChatContinue(r) ? h('button', { class: 'btn primary continue-session continue-chat', title: `the same conversation in a live session: ${ctx.agentInfo(r.agent).bin} --resume ${r.sessionId}`, onclick: () => ctx.openTerm('external', oldChatContinue(r)) }, I('terminal'), 'Continue', h('kbd', {}, 'o')) : null,
      // a terminal session: live → back to it; closed → Continue in place (--resume / a new shell under the saved output)
      // running, but its host is gone – Take over (stop the orphaned process, resume it in a new terminal)
      !r.live && r.canTakeOver && (!ctx.state.web || ctx.state.web.terminal) ? h('button', { class: 'btn primary take-over', title: r.detached === 'asleep' ? 'Open this session again in a new terminal' : `Stop the process left without a terminal and resume: ${ctx.agentInfo(r.agent).bin} --resume ${r.sessionId || ''}`, onclick: () => takeOver(r) }, I('terminal'), 'Take over', h('kbd', {}, 'o')) : null,
      r.live ? h('button', { class: 'btn primary open-term', title: 'Back to this terminal – its output so far, then live', onclick: () => ctx.attachTerm(r.live) }, I('terminal'), 'Open terminal', h('kbd', {}, 'o')) : null,
      !r.live && r.canContinue && (!ctx.state.web || ctx.state.web.terminal)
        ? h('button', { class: `${sec2} continue-session`, title: r.agent === 'shell' ? 'A new shell in the same folder, with the saved output of this one above it' : `the same session again: ${ctx.agentInfo(r.agent).bin} --resume ${r.sessionId}`, onclick: () => ctx.openTerm('continue', r.id) }, I('terminal'), 'Continue', h('kbd', {}, 'o'))
        : null,
      !r.live && r.sessionId && r.mode !== 'chat' && r.kind !== 'session' ? h('button', { class: `${sec2} open-session`, title: `open in the terminal below: --resume ${r.sessionId}`, onclick: () => ctx.openSession(r) }, I('terminal'), 'Open session', h('kbd', {}, 'o')) : null,
      r.sessionId ? h('button', { class: 'btn ghost copy-resume', title: `copy "cd … && ${ctx.runAgent(r.agent)[2]} --resume …" to paste into your own terminal`, onclick: () => copyResume(r) }, I('copy'), 'Copy command') : null,
      !r.sessionId && r.noSession && ctx.otherAgent(r.agent) ? h('span', { class: 'dim small no-session' }, r.noSession) : null,
      r.status === 'running' ? h('button', { class: 'btn danger stop-run', title: r.detached ? 'End this entry (and stop its process) – Continue works afterwards' : null, onclick: () => stopRun(r) }, I('stop', 12), 'Stop', h('kbd', {}, 's')) : null,
      // 063 E (P2-2): Delete is not the first, strongest action of a run any more – it is in "⋯" (x still deletes)
      r.status !== 'running'
        ? h('button', { class: 'btn ghost icon run-more', title: 'More', 'aria-label': 'More for this run', 'aria-haspopup': 'menu', 'aria-expanded': 'false', 'data-menu-key': `run:${r.id}`, onclick: (e) => ctx.ctxMenu(e, [[h('span', { class: 'mi danger' }, h('span', { class: 'mi-title' }, 'Delete entry…', h('kbd', {}, 'x')), h('span', { class: 'mi-sub' }, 'Removes this run from the history')), () => deleteRunDlg(r)]], { below: true }) }, I('more'))
        : null,
    ),
    r.kind === 'session' && !r.live ? ctx.keptNote(ctx.curDir(), r) : null, // 214 e2: a message that did not arrive waits for Continue
    recapBox || verdict,
    failed ? outSec : null,
    // e.g. Hermes' subagent budget ran out – shown also when the run succeeded (the agent did the rest alone)
    hintBox,
    runIOSections(r),
    runFilesSection(r),
    h('dl', { class: 'meta' }, meta.map(([k, val]) => [h('dt', {}, k), h('dd', { class: k === 'session' ? 'mono small' : '' }, val)])),
    rc?.steps?.length ? section('What was done', h('ol', { class: 'steps' }, rc.steps.map((s) => h('li', {}, s)))) : null,
    rc?.files?.length ? section('Changed files', h('ul', { class: 'files' }, rc.files.map((s) => h('li', { class: 'mono' }, s)))) : null,
    rc?.todo?.length ? section('Left to do', h('ul', { class: 'sugg' }, rc.todo.map((s) => h('li', {}, s)))) : null,
    v?.steps?.length ? section('What the agent did', h('ol', { class: 'steps' }, v.steps.map((s) => h('li', {}, s)))) : null,
    v?.suggestions?.length ? section('Suggestions for next time', h('ul', { class: 'sugg' }, v.suggestions.map((s) => h('li', {}, s)))) : null,
    r.permissionDenials?.length ? section('Permission denials', h('ul', { class: 'denials' }, r.permissionDenials.map((s) => h('li', { class: 'mono' }, s)))) : null,
    r.guardWarnings?.length ? section('Night guard', h('ul', { class: 'denials' }, r.guardWarnings.map((s) => h('li', { class: 'mono' }, s)))) : null,
    failed ? null : outSec,
    r.kind === 'session' && !r.prompt ? null : section(r.kind === 'session' ? 'First prompt' : 'Prompt', h('pre', { class: 'prompt' }, r.prompt || '')),
    transcriptSec,
  );
}

/**
 * 069 J (P1-3): the window of a run – Result (one sentence, the agent's answer as text) → What now (the actions that
 * fit this kind of result) → Details (folded). The error is said once; ‹ older / newer › and the automation on top.
 */
/**
 * 135 e3b (D15): the background work of a history entry that has ended – the same cards as in Messages, drawn from the
 * server's `bg` alone (never guessed); read-only here (the view of one opens from the session's Messages).
 */
function historyBgSec(r) {
  const list = Array.isArray(r?.bg) ? r.bg.filter((t) => t && typeof t.anchor === 'string' && t.anchor) : [];
  if (!list.length) return null;
  const sub = { states: ctx.bgMap({ bg: list }), working: false, open: null };
  const cards = list.map((t) => {
    const id = t.anchor;
    const e = t.kind === 'cron' ? { type: 'tool', cron: { id } } : t.kind === 'subagent' || t.kind === 'delegation' || t.kind === 'task' ? { type: 'tool', agent: { id } } : { type: 'tool', shell: { id } };
    return ctx.bgCard(e, sub);
  });
  return h('div', { class: 'sec run-bg' }, h('div', { class: 'sec-title' }, `Background work (${list.length})`), h('div', { class: 'run-bg-list' }, cards));
}

function renderRunResult(d, r, { sched, meta, rTitle, transcriptSec, hintBox }) {
  const f = r.facts || {};
  const v = r.verify?.state === 'done' ? r.verify : null;
  const oc = runOutcome(r);
  const [, tWord, tTitle] = runTrigger(r);
  const p = ctx.projOf(ctx.curDir());
  // older / newer runs of the same automation (newest first in the list)
  const list = r.scheduleId ? taskRuns(p, r.scheduleId) : [];
  const i = list.findIndex((x) => x.id === r.id);
  const older = i >= 0 ? list[i + 1] : null;
  const newer = i > 0 ? list[i - 1] : null;
  const nav = r.scheduleId
    ? h(
        'div',
        { class: 'rv-nav' },
        sched ? h('button', { type: 'button', class: 'linkish rv-auto', title: 'All runs of this automation', onclick: () => openTaskView(sched.id) }, I('clock', 12), h('span', {}, sched.name), ' ›') : h('span', { class: 'dim small' }, 'automation removed'),
        h('span', { class: 'spacer' }),
        h('button', { type: 'button', class: 'btn ghost tiny rv-older', disabled: !older, title: older ? `Older run – ${fullDate(older.startedAt)}` : 'No older run', onclick: () => older && swapRun(older.id) }, '‹ older'),
        h('button', { type: 'button', class: 'btn ghost tiny rv-newer', disabled: !newer, title: newer ? `Newer run – ${fullDate(newer.startedAt)}` : 'This is the newest run', onclick: () => newer && swapRun(newer.id) }, 'newer ›'),
      )
    : null;
  const took = f.durationMs ? durWords(f.durationMs) : r.status === 'running' ? `for ${durWords(Date.now() - Date.parse(r.startedAt))}` : '';
  const sub = [r.startedAt ? `${dayLabel(r.startedAt)} ${atHM(r.startedAt)}` : '', took, h('span', { title: tTitle }, tWord), f.sleptMin ? `the computer slept ${f.sleptMin} min` : '', r.billing ? h('span', { class: `rv-billing${r.billing.kind === 'api-key' || r.billing.overage ? ' paid' : ''}`, title: 'Who paid for this run (Claude Code: apiKeySource / extra usage)' }, r.billing.label) : ''].filter(Boolean); // 093
  const head = h(
    'div',
    { class: `rv-head tone-${oc.tone}` },
    h('span', { class: 'ts-glyph', 'aria-hidden': 'true' }, oc.glyph),
    h('div', { class: 'rv-hmain' }, h('div', { class: 'rv-verdict' }, h('b', {}, oc.head), oc.tone === 'err' && oc.text ? h('span', { class: 'rv-why' }, ` – ${oc.text}`, window.zbErr?.explain(f.error).fix ? h('span', { class: 'err-fix' }, ` – ${window.zbErr.explain(f.error).fix}`) : null) : null), h('div', { class: 'rv-sub' }, sub.map((x, k) => [k ? h('span', { class: 'sep' }, '·') : null, x]))),
  );
  // What now – by the kind of result (the audit's table); the Run again / Fix buttons act on this run's automation
  const can = sched && !sched.error;
  const again = (cls) => h('button', { class: cls, disabled: !can, title: sched ? `Run “${sched.name}” again now` : 'The automation is gone', 'data-act': sched ? ctx.runKey(ctx.curDir(), sched.id) : null, onclick: () => ctx.runNow(sched, ctx.curDir()) }, I('play', 12), 'Run again');
  let now = null;
  if (oc.tone === 'err' && sched) {
    now = h(
      'div',
      { class: 'rv-now err' },
      f.reason === 'timeout' ? h('div', { class: 'rv-now-txt' }, `It ran into the time limit${sched.timeoutMin ? ` of ${sched.timeoutMin} min` : ''}${f.catchUp ? ' – it was a catch-up, maybe right after the computer woke up' : ''}. Raise it in the chat – “give it 2 hours”.`) : null,
      h(
        'div',
        { class: 'rv-now-btns' },
        h('button', { class: 'btn primary fix-change', title: 'Open this automation in the chat and say what to change (the time, the prompt, the time limit)', onclick: () => ctx.taskDialog(sched.id, { dir: ctx.curDir() }) }, I('edit', 13), f.reason === 'timeout' ? 'Change the limit…' : 'Change it…'),
        again('btn run-again'),
      ),
    );
  } else if (f.note && sched) {
    now = h(
      'div',
      { class: 'rv-now warn' },
      h('div', { class: 'rv-now-txt' }, h('b', {}, '⚠ The verifier noted: '), f.note),
      h(
        'div',
        { class: 'rv-now-btns' },
        h('button', { class: 'btn primary improve-prompt', title: 'Open this automation in the chat and say how its prompt should change so it does not happen again', onclick: () => ctx.taskDialog(sched.id, { dir: ctx.curDir() }) }, I('edit', 13), 'Change the prompt…'),
        h('button', { class: 'btn not-a-problem', title: 'Keep it as accepted for this automation: this run and the same remark later count as plain ✓ – the verifier is told too', 'data-act': `note:${r.id}`, onclick: () => acceptRemark(r) }, I('check', 12), 'Not a problem'),
      ),
    );
  } else if (f.accepted) {
    now = h('div', { class: 'rv-now muted' }, h('div', { class: 'rv-now-txt' }, h('b', {}, 'Remark accepted as not a problem: '), f.accepted, ' ', h('button', { type: 'button', class: 'linkish', onclick: () => acceptRemark(r, true) }, 'Undo')));
  } else if (f.state === 'stopped' && sched) {
    now = h('div', { class: 'rv-now muted' }, h('div', { class: 'rv-now-btns' }, again('btn primary run-again')));
  }
  const checking = r.verify?.state === 'checking' ? h('div', { class: 'verdict check' }, h('div', { class: 'vhead' }, `checking the result… (${r.verify.model || 'haiku'})`)) : null;
  // the full error, only when it says more than the one line on top (181: the head says it in plain words – the
  // raw text, a bare code too, stays here, folded under "Details")
  const fullErr = r.error && r.error.replace(/\s+/g, ' ').trim() !== (oc.text || '') && oc.tone === 'err' ? h('details', { class: 'sec rv-fold err-details' }, h('summary', { class: 'sec-title' }, 'Error details'), h('pre', { class: 'answer err' }, r.error)) : null;
  // what the verifier said that is not on top already (a done run's summary; a failure's check besides the error)
  const vsum = v?.summary && !(f.note && v.summary.replace(/\s+/g, ' ').trim() === f.note) && !(f.accepted && v.summary.replace(/\s+/g, ' ').trim() === f.accepted) && !(f.reason === 'verify' && f.error && v.summary.replace(/\s+/g, ' ').trim().startsWith(f.error.replace(/…$/, ''))) ? h('div', { class: 'rv-vsum' }, h('b', {}, `The verifier (${v.status}): `), v.summary) : null;
  ctx.state.rvOpen ||= new Map();
  const fold = (key, title, ...body) => h('details', { class: 'sec rv-fold', open: !!ctx.state.rvOpen.get(`${key}:${r.id}`), ontoggle: (e) => ctx.state.rvOpen.set(`${key}:${r.id}`, e.target.open) }, h('summary', { class: 'sec-title' }, title), ...body);
  const moreItems = [
    ...(sched && oc.tone !== 'err' && f.state !== 'stopped' ? [[ctx.menuItem('Run again', `Run “${sched.name}” now`, 'r'), () => ctx.runNow(sched, ctx.curDir())]] : []),
    ...(sched && oc.tone !== 'err' && !f.note ? [[ctx.menuItem('Edit the automation…', 'In the chat – “make it 8 in the morning”'), () => ctx.taskDialog(sched.id, { dir: ctx.curDir() })]] : []),
    [h('span', { class: 'mi danger' }, h('span', { class: 'mi-title' }, 'Delete entry…', h('kbd', {}, 'x')), h('span', { class: 'mi-sub' }, 'Removes this run from the history')), () => deleteRunDlg(r)],
  ];
  fill(
    d,
    h('div', { class: 'd-head' }, ctx.backBtn('detail'), h('div', { class: 'd-title' }, rTitle), (ctx.projOf(ctx.curDir())?.home ? null : ctx.renameBtn({ dir: ctx.curDir(), ref: r.id, title: rTitle }, 'head-ren')), ctx.hopEl()),
    nav,
    head,
    now,
    checking,
    hintBox,
    runIOSections(r),
    r.result ? h('div', { class: 'sec rv-answer' }, h('div', { class: 'sec-title' }, 'Agent answer'), ctx.md(r.result)) : null,
    runFilesSection(r),
    h(
      'div',
      { class: 'd-actions rv-acts' },
      !r.live && r.sessionId ? h('button', { class: 'btn ghost open-session', title: `open in the terminal: --resume ${r.sessionId}`, onclick: () => ctx.openSession(r) }, I('terminal'), 'Open session', h('kbd', {}, 'o')) : null,
      r.sessionId ? h('button', { class: 'btn ghost copy-resume', title: `copy "cd … && ${ctx.runAgent(r.agent)[2]} --resume …" to paste into your own terminal`, onclick: () => copyResume(r) }, I('copy'), 'Copy command') : null,
      !r.sessionId && r.noSession && ctx.otherAgent(r.agent) ? h('span', { class: 'dim small no-session' }, r.noSession) : null,
      r.status === 'running' ? h('button', { class: 'btn danger stop-run', onclick: () => stopRun(r) }, I('stop', 12), 'Stop', h('kbd', {}, 's')) : null,
      r.status !== 'running' ? h('button', { class: 'btn ghost icon run-more', title: 'More', 'aria-label': 'More for this run', 'aria-haspopup': 'menu', 'aria-expanded': 'false', 'data-menu-key': `run:${r.id}`, onclick: (e) => ctx.ctxMenu(e, moreItems, { below: true }) }, I('more')) : null,
    ),
    fold(
      'details',
      'Details',
      h('dl', { class: 'meta' }, meta.map(([k, val]) => [h('dt', {}, k), h('dd', { class: k === 'session' ? 'mono small' : '' }, val)])),
      vsum,
      v?.steps?.length ? section('What the agent did', h('ol', { class: 'steps' }, v.steps.map((s) => h('li', {}, s)))) : null,
      v?.suggestions?.length ? section('Suggestions for next time', h('ul', { class: 'sugg' }, v.suggestions.map((s) => h('li', {}, s)))) : null,
      r.permissionDenials?.length ? section('Permission denials', h('ul', { class: 'denials' }, r.permissionDenials.map((s) => h('li', { class: 'mono' }, s)))) : null,
    r.guardWarnings?.length ? section('Night guard', h('ul', { class: 'denials' }, r.guardWarnings.map((s) => h('li', { class: 'mono' }, s)))) : null,
    ),
    fullErr,
    fold('prompt', 'Prompt', h('pre', { class: 'prompt' }, r.prompt || '')),
    transcriptSec,
  );
  ctx.syncGlow(d);
}
/** 069 J (P2-10): "Not a problem" on a remark – kept for the automation (the same remark does not come back); Undo. */
async function acceptRemark(r, undo = false) {
  const dir = ctx.curDir();
  const res = await act(`note:${r.id}`, () => window.ccs.acceptNote(dir, r.id, undo));
  if (!res) return;
  if (!res.ok) return toast(`✗ ${res.error}`, 'err');
  ctx.state.sig = null;
  if (undo) toast('The remark counts again', 'info');
  else toast(res.runIds?.length > 1 ? `✓ Not a problem – ${res.runIds.length} runs with this remark are plain ✓ now` : '✓ Not a problem – the same remark will not come back', 'ok', { action: { label: 'Undo', run: () => acceptRemark(r, true) } });
  ctx.refresh();
}

// ---------- history entry ----------
export function deleteRunDlg(r) {
  const dir = ctx.curDir();
  ctx.confirmDlg(h('span', {}, 'Delete history entry ', h('b', {}, `"${r.name}"`), ` from ${r.when || r.startedAt}?`), 'Delete entry', async () => {
    const x = await window.ccs.deleteRun(dir, r.id);
    if (!x.ok) return toast(`✗ ${x.error}`, 'err');
    const key = ctx.tabKey({ type: 'run', dir, runId: r.id });
    if (ctx.tabOf(key)) ctx.detachTab(key, { record: false });
    ctx.state.sig = null;
    ctx.refresh();
  });
}
async function copyResume(r) {
  const x = await window.ccs.copyResume(ctx.curDir(), r.id);
  // in a browser the clipboard may be blocked (plain http) – then the toast still shows the command
  toast(x.ok ? `${x.copied === false ? '⧉ command (copy it by hand)' : '⧉ copied'}: ${x.command}` : `✗ ${x.error}`, x.ok ? 'ok' : 'err');
}
export async function rescan() {
  const x = await window.ccs.rescan();
  toast(x.ok ? (x.already ? 'already searching…' : '↻ searching the disk for domek.json…') : `✗ ${x.error}`, x.ok ? 'info' : 'err');
  ctx.refresh();
}
/** Take over a detached session – its old process is stopped (when provably its own), then a new terminal. */
export function takeOver(r) {
  if (r.detached === 'asleep') return ctx.openTerm('takeover', r.id);
  ctx.confirmDlg(`Take over this session? ${ctx.agentInfo(r.agent).short} still runs without a terminal (process ${r.pid || '?'}) – it is stopped (any unsaved turn is lost) and the session resumes here with its history.`, 'Take over', () => ctx.openTerm('takeover', r.id));
}
export async function stopRun(r) {
  // an asleep session (no process – here or in the serve) ends in its terminal: End session
  const sleeping = r.live && (ctx.state.act?.active || []).some((a) => a.type === 'term' && a.pty === r.live && a.state === 'sleeping');
  if (r.kind === 'session' && r.mode !== 'chat' && sleeping) return ctx.endRow({ type: 'term', pty: r.live, title: plainTitle(r.title || r.name || 'session'), agent: r.agent });
  const x = await window.ccs.stopRun(ctx.curDir(), r.id);
  toast(x.ok ? (x.ended ? '■ session ended – Continue brings it back' : '■ stopping…') : `✗ ${x.error}`, x.ok ? 'run' : 'err');
  ctx.refresh();
}

