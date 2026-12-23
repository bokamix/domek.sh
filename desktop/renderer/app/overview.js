// Project Overview main panel, project journal, Timeline/What's new/Usage/Assistant glue, and check domek.
import { ctx } from './ctx.js';
import { $, I, OFFLINE_TEXT, act, calmGone, calmPill, calmRows, cost, errShort, fill, h, humanError, isSessionRow, kbRow, keep, loadError, mark, noteScroll, offline, outInfo, patchKids, reduceMotion, runDur, skel, stateMark, swatch, tilde, toast, withSig } from './helpers.js';
import { mainDrawn } from './motion.js'; // 252
import { prReviewCard } from './pr-review.js'; // 220

// ---------- 244: the project's Sessions list – its own filter (All projects → Recent activity keeps the shared one) ----------
// Sessions first: a project with an automation every 30 minutes would bury its conversations under "All"
export const SESS_FILTERS = [
  ['sessions', 'Sessions'],
  ['scheduled', 'Runs'],
  ['all', 'All'],
];
const SESS_MORE = 20; // rows added by one "Show more"
export function sessFilter() {
  let v = ctx.state?.sessFilter;
  if (!v) {
    try {
      v = localStorage.getItem('ccs.sessFilter');
    } catch {}
  }
  return SESS_FILTERS.some(([k]) => k === v) ? v : 'sessions';
}
function setSessFilter(k) {
  ctx.state.sessFilter = k;
  ctx.state.sessMore = 0;
  try {
    localStorage.setItem('ccs.sessFilter', k);
  } catch {}
  ctx.state.sig = null;
  ctx.render();
}

// ---------- main panel ----------
// 251: the Overview is one flat list – Sessions, Automations, then one line each for the Timeline, Suggestions and Stats.
// The Timeline is folded to its newest entry; open / folded is remembered on this device.
const TL_OPEN_KEY = 'zb.overview.timeline';
function timelineOpen() {
  try {
    return localStorage.getItem(TL_OPEN_KEY) === '1';
  } catch {
    return !!ctx.state.tlOpen;
  }
}
function setTimelineOpen(on) {
  ctx.state.tlOpen = !!on;
  try {
    localStorage.setItem(TL_OPEN_KEY, on ? '1' : '0');
  } catch {}
}
/** The first line of a folded part: a chevron, its name, one quiet sentence. */
const foldHead = (name, ...rest) => h('summary', { class: 'card-title' }, h('span', { class: 'ov-chev', 'aria-hidden': 'true' }, I('chevron-right', 13)), h('span', { class: 'ov-name' }, name), ...rest);
function timelineFold(p) {
  const j = p.journal;
  const last = j?.entries?.[0];
  const say = !j?.enabled ? 'off for this project' : j.running || ctx.state.journalBusy === p.dir ? 'writing a new entry…' : ['running', 'queued'].includes(j.backfill?.state) ? 'building history…' : last ? last.title || 'Journal entry' : 'nothing yet';
  const open = timelineOpen();
  // the Timeline's own node lives in this slot and never leaves the page on a refresh (mountTimeline)
  const slot = h('div', { class: 'tl-slot', 'data-keep': 'tl-slot' });
  slot.zbSig = `tl-slot|${p.dir}`;
  return h(
    'details',
    {
      class: 'card ov-timeline',
      'data-patch': 'ov-timeline',
      open,
      ontoggle: (e) => {
        if (e.target.open === timelineOpen()) return; // patchKids set it to what is stored – not the user
        setTimelineOpen(e.target.open);
        renderMain();
      },
    },
    keep(
      foldHead('Timeline', h('span', { class: 'ov-say' }, say), j?.lastError && !j.running ? h('span', { class: 'chip warn rv-failed', title: j.lastError.message }, 'last entry failed') : null, last ? h('span', { class: 'ov-when', title: journalRange(last), 'data-rel': last.at }) : null),
      'tl-head',
    ),
    slot,
  );
}
/** The Timeline is built (and asks the server) only while it is open. */
function mountTimeline(main, p) {
  const slot = main.querySelector('.ov-timeline[open] > .tl-slot');
  if (!slot) return;
  const node = window.zbTimeline.view(p);
  if (node.parentNode !== slot) slot.replaceChildren(node);
}
/** The Overview comes on the screen, or another project's: drawn at once, not at the next refresh. */
export function overviewShown() {
  if (ctx.state.snap) renderMain();
}
/** 253: the selected project before its data is here – its name at once, then lines that wait or why it does not come. */
function projWaits(main) {
  const { dir, projErr } = ctx.state;
  const name = ctx.selName();
  fill(
    main,
    h('div', { class: 'proj-head compact' }, h('div', { class: 'ph-row' }, h('span', { class: 'sq big', bg: swatch(name) }, name.slice(0, 1).toUpperCase()), h('div', { class: 'ph-name' }, h('h1', { title: `${name}\n${dir}` }, name), h('div', { class: 'dim small ph-path' }, h('span', { class: 'mono ph-dir' }, tilde(dir)))))),
    projErr ? loadError(projErr) : skel(7, 'wait-skel'),
  );
  mainDrawn(dir, true);
}
export function renderMain() {
  const main = $('main');
  const p = ctx.state.proj;
  if (!ctx.state.snap.projects.length) {
    return fill(main, ctx.emptyHome());
  }
  if (!p) return ctx.state.dir ? projWaits(main) : fill(main);
  if (p.missing) {
    mainDrawn(p.dir);
    return fill(
      main,
      h(
        'div',
        { class: 'proj-head' },
        h('div', { class: 'ph-row' }, h('div', {}, h('h1', {}, p.name), h('div', { class: 'dim mono small' }, tilde(p.dir))), h('div', { class: 'ph-actions' }, h('button', { class: 'btn ghost hide-project', title: 'Remove this project from domek.sh – files stay on disk (x)', onclick: () => ctx.hideProjectDlg(p) }, 'Remove from list', h('kbd', {}, 'x')))),
      ),
      h('div', { class: 'banner err' }, mark('error', `${p.error || 'project not found'} – remove it from the list (x) or add the folder again (+ Add folder)`)),
    );
  }
  // one state of the schedule (the same words as the left column) and the command – red only when wrong
  const ss = ctx.schedState(p);
  const lockTxt = h('span', { class: `chip ${ss.tone} sched-state`, title: ss.title }, h('i', { class: 'dot' }), h('span', { class: 'ss-label' }, ss.label));
  const head = h(
    'div',
    { class: 'proj-head compact' },
    h(
      'div',
      { class: 'ph-row' },
      h('span', { class: 'sq big', bg: swatch(p.name) }, p.name.slice(0, 1).toUpperCase()),
      h('div', { class: 'ph-name' }, h('h1', { title: `${p.name}\n${p.dir}` }, p.name), h('div', { class: 'dim small ph-path' }, h('span', { class: 'mono ph-dir', title: `${p.dir}\ncommand: ${p.command}` }, tilde(p.dir)), lockTxt, p.commandOk ? null : h('button', { type: 'button', class: 'chip err cmd-missing', title: `command "${p.command}" not found in PATH – open Agents to install it`, onclick: () => ctx.agentsDlg() }, humanError(`"${String(p.command || '').split(' ')[0]}" not found in PATH`).replace(/ – .*$/, ' · Install…')))),
      h(
        'div',
        { class: 'ph-actions' },
        h('button', { class: 'btn primary new-session', title: 'Claude Code, Hermes Agent or a shell in this folder – one live session for the Mac and the phone, kept in the history and summarized when it ends (t)', 'aria-label': 'New session', onclick: () => ctx.sessionDlg() }, I('plus'), h('span', { class: 'ns-label' }, 'New session')),
        ctx.projMoreBtn(p),
      ),
    ),
  );
  // 151: what the header's handlers use of the project (projMoreBtn, mainAgentItems, hideProjectDlg) – not its runs or
  // the automations' states, which move all the time (the schedule's state shows in the HTML)
  keep(head, 'proj-head', p.dir, p.name, p.command, p.commandOk, p.mainAgent, p.enabled, p.lock, p.owner, p.isOwner, p.configLocation, p.schedules.length);
  const old = ctx.state.projErr ? keep(loadError(ctx.state.projErr), 'load-err', ctx.state.projErr.text) : null; // 253: the last answer, and why there is no newer one
  const cfgErr = p.configError ? keep(h('div', { class: 'banner err' }, h('b', {}, mark('error', 'domek.json cannot be read')), h('div', { class: 'mono small' }, p.configError), h('div', { class: 'small dim' }, p.schedules.length ? 'Showing the last valid version of the file.' : 'Fix the file – the list will reload automatically.')), 'banner') : null;
  const banner = [old, cfgErr];

  // ----- Automations: what the scheduler runs, each with its own last runs as dots -----
  const tasks = ctx.automationsCard(p);

  // ----- 244: Sessions – the project's one list of what ran here: live sessions on top, under them the history of
  // sessions and automation runs with a filter, "Show more" for older ones. It replaces the Sessions card + the folded
  // "All activity" (which listed the same sessions twice). Runs of claude -p started elsewhere (a script, cron, another
  // scheduler) stay folded at the end, grouped by job (069 L).
  // an automation selected (its row in Automations, Next runs → here): only its runs – the sessions stay; under the
  // Sessions filter the list shows All while it is selected (else the selection would show nothing)
  const task = ctx.state.task ? p.schedules.find((s) => s.id === ctx.state.task) : null;
  const filter = task && sessFilter() === 'sessions' ? 'all' : sessFilter();
  // an open chat glows only while it lives (Active, 031) – an idle one is just a row that a message continues
  const liveOf = (r) => (r.kind === 'external' ? r.active : r.mode === 'chat' ? !!r.chatOpen && !!ctx.liveRow({ type: 'chat', dir: ctx.state.dir, id: r.id }) : r.status === 'running');
  const bgRuns = filter === 'scheduled' ? [] : p.runs.filter((r) => isSessionRow(r) && r.headless);
  // 244 e2: on a phone the live sessions are in the sections above (Needs you / Working now / Done recently) – the card
  // is the history. A live one those sections leave out (its turn ended over a day ago, more than they hold) is its first
  // row, never behind "Show more" (e3: zbPilot.sessionCard in project-split.js – pure)
  const phone = ctx.isPhone();
  const pilot = phone ? ctx.pilotSections(main, p.dir, p.runs.map((r) => (r.dir ? r : { ...r, dir: p.dir }))) : null;
  const SESS_N = 8; // 251: sessions and automations fit one screen
  const { live: liveS, rest: shownRest, total, left, cap, openAbove } = window.zbPilot.sessionCard({ runs: p.runs, isSession: isSessionRow, isLive: liveOf, filter, taskId: task?.id, above: pilot?.liveIds, size: SESS_N, more: (Number(ctx.state.sessMore) || 0) * SESS_MORE });
  const subHead = (text, cls = '') => withSig(h('div', { class: `sess-sub${cls ? ` ${cls}` : ''}`, role: 'heading', 'aria-level': '3', 'data-keep': `sub:${cls}` }, text));
  // 151 e2: scrolled (or a finger down) – a row keeps its slot, also across "Live now" / "Earlier"; new ones wait
  // 152: on a phone the cards are under a folded "More" – while folded their lists do not follow the view's scroll
  if (phone && ctx.state.flashTask) ctx.setPilotMore('proj', true); // came to an automation (Next runs): show it
  const moreOff = phone && !ctx.pilotMoreOpen('proj');
  const sessCalm = calmRows('main:sessions', moreOff ? null : main, `${p.dir}|${filter}|${task?.id || ''}|${cap}`, [...liveS, ...shownRest], (r) => r.id, (r) => (liveS.includes(r) ? 'live' : 'rest'));
  const liveRowsC = sessCalm.filter((x) => x.tag === 'live');
  const restRowsC = sessCalm.filter((x) => x.tag !== 'live');
  // a session reads as in the left column (sessionRow: opens its chat / terminal); a run as a history row (its window)
  const calmSessRow = (x) => calmGone(isSessionRow(x.item) ? ctx.sessionRow(x.item, !x.gone && liveOf(x.item)) : histRow(x.item, p.dir), x.gone);
  const anything = p.runs.length > 0;
  const filterBar = anything
    ? h(
        'div',
        { class: 'seg hist-filter', role: 'group', 'aria-label': 'Show', onclick: (e) => e.stopPropagation() },
        SESS_FILTERS.map(([k, label]) => h('button', { type: 'button', class: filter === k ? 'on' : null, 'data-filter': k, 'aria-pressed': filter === k ? 'true' : 'false', onclick: (e) => (e.preventDefault(), setSessFilter(k)) }, label)),
      )
    : null;
  const sessions = h(
    'div',
    { class: 'card sessions', 'data-patch': 'sessions' },
    // "New session" lives once, in the project's header
    // 063 E (P3-12): nothing yet – the title line alone, the explanation under the "i"
    withSig(h('div', { class: 'card-title', 'data-keep': 'title' }, I('chat'), 'Sessions', anything ? (total || !openAbove ? h('span', { class: 'dim' }, ` ${total}`) : null) : h('span', { class: 'dim card-empty-line' }, 'none yet', infoTip('Chats, terminal sessions and automation runs in this folder show up here – also the sessions started outside domek.sh. New session (t) starts one.')), h('span', { class: 'spacer' }), filterBar), filter, anything, total, openAbove),
    task && filter !== 'sessions' ? withSig(h('div', { class: 'sess-only small dim', 'data-keep': 'only' }, `Runs of ${task.name} only · `, h('button', { type: 'button', class: 'linkish', onclick: () => ctx.selectTask(task.id) }, 'Show all runs')), task.id, task.name) : null,
    // 251: the states in the rows say what is live – these two are for screen readers
    liveRowsC.length ? [subHead(`Live now · ${liveRowsC.length}`, 'live sr-only'), liveRowsC.map(calmSessRow)] : null,
    (phone || liveRowsC.length) && restRowsC.length ? subHead('Earlier', 'sr-only') : null,
    restRowsC.map(calmSessRow),
    anything && !liveRowsC.length && !restRowsC.length ? withSig(h('div', { class: 'none', 'data-keep': 'none' }, filter === 'scheduled' ? 'No automation runs yet.' : openAbove ? 'No earlier sessions – the open ones are at the top.' : filter === 'sessions' ? 'No sessions in this folder yet.' : 'Nothing has run yet.'), filter, openAbove) : null,
    left > 0 || ctx.state.sessMore
      ? withSig(
          h(
            'div',
            { class: 'more-row', 'data-keep': 'more' },
            left > 0 ? h('button', { type: 'button', class: 'btn ghost more-btn', onclick: () => ((ctx.state.sessMore = (Number(ctx.state.sessMore) || 0) + 1), ctx.refresh()) }, `Show more · ${left}`) : null,
            ctx.state.sessMore ? h('button', { type: 'button', class: 'btn ghost more-btn', onclick: () => ((ctx.state.sessMore = 0), ctx.refresh()) }, 'Show fewer') : null,
          ),
          left,
          ctx.state.sessMore,
        )
      : null,
    bgRuns.length ? ctx.elsewhereGroup(bgRuns, liveOf) : null,
  );
  // 251: what is going on first – Sessions, then Automations; what happened, what to improve and the numbers are one
  // line each under them
  // patched, not replaced – the session rows that did not change stay the same nodes (scroll, glow, finger)
  // 145: the scroll log (Diagnostics) gets a line when a re-render moved #main or changed its height
  const before = { top: main.scrollTop, h: main.scrollHeight };
  // 151: every card keyed or patched inside – a refresh replaces only what changed
  // 169 e2: the project's Timeline (desktop/renderer/timeline.js – the same node every render: it keeps its pages,
  // opened entries and scroll), folded (251); without it the old "Recently" card
  const timeline = window.zbTimeline ? timelineFold(p) : keep(journalCard(p), 'journal', p.dir, p.journal, ctx.state.journalBusy === p.dir);
  const review = keep(reviewCard(p), 'review', p.dir, p.review, p.mainAgent, ctx.state.reviewBusy);
  const prs = prReviewCard(p); // 220: pull requests waiting for your review – only while there are any
  const stats = window.zbUsage?.card ? window.zbUsage.card(p.dir) : null; // 246: the project's numbers, one compact card
  // 152: the phone – the project's three sections on top, every card (nothing dropped) under More
  if (phone) patchKids(main, [head, banner, prs, pilot, ctx.pilotMore('proj', sessions, tasks, review, stats, ctx.learnHint()), timeline]);
  else patchKids(main, [head, banner, prs, sessions, tasks, timeline, review, stats, ctx.learnHint()]);
  mainDrawn(p.dir);
  mountTimeline(main, p);
  ctx.tickTimes(main);
  if (main.scrollTop !== before.top || (before.top && main.scrollHeight !== before.h)) noteScroll('main-render', { from: Math.round(before.top), to: Math.round(main.scrollTop), h0: before.h, h: main.scrollHeight });
  // 069 I: an automation selected on a phone – its runs (in Sessions) are below the fold: bring them into view
  if (ctx.state.scrollHist) {
    ctx.state.scrollHist = false;
    if (task) requestAnimationFrame(() => (noteScroll('main-into-view', { by: 'history' }), sessions.scrollIntoView({ block: 'start', behavior: reduceMotion() ? 'auto' : 'smooth' })));
  }
  // "More" of a closed journal entry only when something is hidden – points, sessions, or a summary cut at 2 lines
  for (const b of main.querySelectorAll('.jl-entry:not(.open) .jl-more:not([data-need])')) {
    const sum = b.closest('.jl-entry').querySelector('.jl-sum');
    if (!sum || sum.scrollHeight <= sum.clientHeight + 1) b.remove();
  }
  ctx.syncGlow(main);
  calmPill(main);
  // came from All projects → Next runs (026): the automation is selected – bring it into view, flash it once
  if (ctx.state.flashTask) {
    const el = main.querySelector(`.task[data-task="${CSS.escape(ctx.state.flashTask)}"]`);
    ctx.state.flashTask = null;
    if (el) {
      noteScroll('main-into-view', { by: 'flash-task' });
      el.scrollIntoView({ block: 'center' });
      el.classList.add('flash');
    }
  }
}
// ---------- 048: the project journal – the newest entry on top of the project, older ones folded as a timeline ----------
function journalRange(en) {
  const to = ctx.fullDate(en.to);
  return en.from ? `${ctx.fullDate(en.from)} → ${to}` : `Up to ${to}`;
}
/**
 * Links of an entry (050): the runs grouped by automation ("npm audit ×12", a click opens the newest, a red dot when one
 * failed), then the sessions – the first jlSess(), the rest behind "+N" (the entry's More) – and the commits (hover = list).
 * en.groups comes from the server (src/journal.js sourceGroups); an entry without it is grouped the same way here.
 */
const jlSess = () => (ctx.isPhone() ? 2 : 5);
function journalGroups(en) {
  if (en.groups) return en.groups;
  const s = en.sources || {};
  const runs = new Map();
  for (const x of s.runs || []) {
    const g = runs.get(x.name || 'Run') || { name: x.name || 'Run', count: 0, failed: 0, ref: x.ref, refs: [] };
    g.count++;
    if (x.status === 'error' || x.status === 'interrupted') (g.failed++, (g.failRef = g.failRef || x.ref));
    g.refs.push(x.ref);
    runs.set(g.name, g);
  }
  return { runs: [...runs.values()], sessions: (s.sessions || []).map((x) => ({ ...x, title: x.kind === 'external' ? x.title : ctx.sessDisplay(x.title) || 'Session' })), commits: s.commits || [] };
}
function journalLinks(en, dir, open = false) {
  const g = journalGroups(en);
  const rows = new Map((ctx.state.proj?.dir === dir ? ctx.state.proj.runs : []).map((r) => [r.id, r]));
  const go = (x) => (e) => {
    e.stopPropagation();
    if (x.kind === 'external') return ctx.openExternal(dir, { agent: x.agent, sessionId: x.sessionId, name: x.title });
    if (x.mode === 'chat' || rows.get(x.ref)?.mode === 'chat') return ctx.openChat(dir, x.ref);
    ctx.selectRun(x.ref, dir);
  };
  const agentOf = ctx.agentOrShell;
  const sess = open ? g.sessions : g.sessions.slice(0, jlSess());
  const links = [
    ...g.runs.map((x) =>
      h(
        'button',
        { class: `jl-link jl-run${x.failed ? ' has-fail' : ''}`, type: 'button', title: `${x.name}\n${x.count} run${x.count === 1 ? '' : 's'}${x.failed ? ` · ${x.failed} failed` : ''} – opens the newest${x.failed ? ' failed one' : ''}`, onclick: go({ ref: x.failRef || x.ref }) },
        h('span', { class: 'agent-ic' }, I('clock', 12)),
        h('span', { class: 'jl-name' }, x.name),
        x.count > 1 ? h('span', { class: 'jl-n' }, `×${x.count}`) : null,
        x.failed ? h('i', { class: 'jl-fail', 'aria-label': `${x.failed} failed` }) : null,
      ),
    ),
    ...sess.map((x) => h('button', { class: 'jl-link', type: 'button', title: `Open this session – ${x.title}`, onclick: go(x) }, ctx.agentIcon(agentOf(x.agent)), h('span', { class: 'jl-name' }, x.title))),
    g.sessions.length > sess.length ? h('button', { class: 'jl-link jl-more-n', type: 'button', title: 'Show every session of this entry', onclick: (e) => (e.stopPropagation(), jlToggle(en.id, true)) }, `+${g.sessions.length - sess.length} sessions`) : null,
  ];
  if (g.commits.length) links.push(h('span', { class: 'jl-commits', title: g.commits.map((c) => `${c.hash} ${c.subject}`).join('\n') }, I('branch', 12), `${g.commits.length} commit${g.commits.length === 1 ? '' : 's'}`));
  return links.some(Boolean) ? h('div', { class: 'jl-links' }, links) : null;
}
/** an entry is compact (title, two lines of the summary, the grouped links); More shows the rest – kept per entry. */
function jlToggle(id, on) {
  ctx.state.jlOpen = ctx.state.jlOpen || new Set();
  if (on ?? !ctx.state.jlOpen.has(id)) ctx.state.jlOpen.add(id);
  else ctx.state.jlOpen.delete(id);
  ctx.render();
}
function journalEntryNode(en, dir, { top = false } = {}) {
  const open = !!ctx.state.jlOpen?.has(en.id);
  const g = journalGroups(en);
  const need = (en.points?.length || 0) > 0 || g.sessions.length > jlSess();
  return h(
    'div',
    { class: `jl-entry${top ? ' top' : ''}${open ? ' open' : ''}` },
    h('div', { class: 'jl-head' }, h('span', { class: 'jl-title' }, en.title || ''), top ? null : h('span', { class: 'jl-when', title: journalRange(en) }, ctx.relTime(en.at) || '')),
    en.summary ? h('div', { class: 'jl-sum' }, en.summary) : null,
    open && en.points?.length ? h('ul', { class: 'jl-points' }, en.points.map((t) => h('li', {}, t))) : null,
    journalLinks(en, dir, open),
    h('button', { class: 'linkish jl-more', type: 'button', 'data-need': need ? '1' : null, 'aria-expanded': open ? 'true' : 'false', onclick: (e) => (e.stopPropagation(), jlToggle(en.id)) }, open ? 'Less' : `More${en.points?.length ? ` · ${en.points.length} point${en.points.length === 1 ? '' : 's'}` : ''}`),
  );
}
/** "Recently" on top of the project: the newest entry, Update now, and the older entries folded (state.journalOpen). */
function journalCard(p) {
  const j = p.journal;
  if (!j || !j.enabled) return null;
  const [latest, ...older] = j.entries || [];
  const busy = j.running || ctx.state.journalBusy === p.dir;
  const tl = window.zbTimeline ? h('button', { class: 'btn ghost tiny jl-open', title: 'The whole journal as a timeline – every entry with its conversations, runs and commits', onclick: (e) => (e.stopPropagation(), openTimeline(p.dir)) }, I('list', 13), 'Open timeline') : null;
  const upd = h('button', { class: 'btn ghost tiny jl-update', disabled: busy, title: 'Write a new entry now – about what happened since the last one', onclick: (e) => (e.stopPropagation(), journalUpdate(p.dir)) }, I(busy ? 'loader' : 'refresh', 13), busy ? 'Writing…' : 'Update now');
  return h(
    'div',
    { class: 'card journal' },
    h('div', { class: 'card-title' }, I('list'), 'Recently', latest ? h('span', { class: 'dim jl-sub', title: journalRange(latest) }, ctx.relTime(latest.at) || '') : h('span', { class: 'dim card-empty-line' }, 'nothing yet', infoTip(`Every ${j.intervalHours || 3} h, when something happened in this folder, a short entry is written here – from the conversations, the automation runs and the commits.`)), h('span', { class: 'spacer' }), tl, upd),
    // 063 E (P3-12): an empty journal is its title line alone – the explanation is under the "i"
    latest ? journalEntryNode(latest, p.dir, { top: true }) : null,
    j.lastError && !busy ? h('div', { class: 'jl-err small', title: j.lastError.at ? ctx.fullDate(j.lastError.at) : null }, mark('warning', j.lastError.message)) : null,
    older.length
      ? h(
          'details',
          { class: 'jl-all', open: !!ctx.state.journalOpen, ontoggle: (e) => (ctx.state.journalOpen = e.target.open) },
          h('summary', {}, 'Earlier', h('span', { class: 'dim' }, ` ${older.length}`)),
          h('div', { class: 'jl-timeline' }, older.map((en) => journalEntryNode(en, p.dir))),
        )
      : null,
  );
}
// ---------- 169: the Timeline view (desktop/renderer/timeline.js) – app.js gives it its helpers and opens / closes it ----------
/** 169 e2: the Timeline is part of the Overview – ⋯ → Timeline unfolds it and scrolls to it. */
export function openTimeline(dir) {
  if (ctx.state.dir !== dir) return;
  setTimelineOpen(true);
  renderMain();
  const el = $('main').querySelector('.ov-timeline');
  if (!el) return;
  noteScroll('main-into-view', { by: 'timeline' });
  el.scrollIntoView({ block: 'start', behavior: reduceMotion() ? 'auto' : 'smooth' });
}
window.zbTimeline?.init({
  h,
  I,
  relTime: (t) => ctx.relTime(t),
  fullDate: (t) => ctx.fullDate(t),
  agentIcon: (a) => ctx.agentIcon(ctx.agentOrShell(a)),
  agentName: (a) => (ctx.AGENT_ICON[a] || ctx.AGENT_ICON.claude)[1],
  swatch: (n) => swatch(n),
  isPhone: () => ctx.isPhone(),
  reduceMotion: () => reduceMotion(),
  busy: (dir) => ctx.state.journalBusy === dir,
  updateNow: (dir) => journalUpdate(dir),
  // 218: the Active list (the left column's) – the Timeline's live badges go by it
  active: () => ctx.state.act,
  patchKids,
  withSig,
  // a source of an entry: a chat / terminal / external session or an automation run (as journalLinks)
  openSource: (dir, x) => {
    if (window.zbAssistant?.isDir(dir) && x.kind !== 'run' && x.kind !== 'external') return openAssistant({ chatId: x.ref }); // 173
    if (x.kind === 'external') return ctx.openExternal(dir, { agent: x.agent, sessionId: x.sessionId, name: x.title });
    if (x.kind !== 'run' && x.mode === 'chat') return ctx.openChat(dir, x.ref); // history tab when ended (207 e2)
    ctx.selectRun(x.ref, dir);
  },
});
// ---------- 176: What's new (desktop/renderer/whats-new.js) – the sheet, the dot on its button, the automatic opening ----------
window.zbWhatsNew?.init({
  h,
  I,
  openModal: (d) => ctx.openModal(d),
  closeModal: () => ctx.closeModal(),
  reduceMotion: () => reduceMotion(),
  isPhone: () => ctx.isPhone(),
  canAutoOpen: () => !ctx.state.screenshot && !ctx.modalOpen() && !ctx.onb.el && !document.getElementById('updAsk') && !ctx.state.connLost,
  onDot: (on) => {
    const b = $('whatsNewBtn');
    if (!b) return;
    b.classList.toggle('has-new', on);
    b.title = on ? "What's new – new in this version" : "What's new";
  },
});
$('whatsNewBtn')?.addEventListener('click', () => (ctx.setDrawer(false), window.zbWhatsNew?.open()));
if (!window.ccs.whatsNew) $('whatsNewBtn')?.classList.add('hidden'); // an older server under this page
// ---------- 184: tokens and cost (desktop/renderer/usage.js) – the line above Settings and its sheet ----------
// 246: the line opens Stats; a project's Overview has its compact Stats card (zbUsage.card)
window.zbUsage?.init({ h, I, openModal: (d) => ctx.openModal(d), closeModal: () => ctx.closeModal(), dialogBox: (...a) => ctx.dialogBox(...a), isPhone: () => ctx.isPhone(), openRun: (dir, id) => ctx.selectRun(id, dir) });
// ---------- 168 e2: the Assistant (desktop/renderer/assistant.js) – app.js opens its chat and gives it its helpers ----------
/** Opens the Assistant's conversation (fresh: a new one – the old one's window closes, it stays in the history). */
export async function openAssistant(opts = {}) {
  if (!window.zbAssistant || !window.ccs.assistantOpen) return;
  if (offline()) return toast(OFFLINE_TEXT, 'warn');
  let r;
  try {
    r = await window.zbAssistant.open(opts);
  } catch (e) {
    r = { ok: false, error: e.message };
  }
  if (!r?.ok) return toast(`✗ the Assistant: ${r?.error || 'could not open'}`, 'err');
  if (opts.preset && r.sent === false) toast(`✗ the Assistant: the question was not sent – ${r.sendError || 'try again'}`, 'warn'); // 175
  // 223: r.pty – a live session: its window like a project's session, Messages first; without it a chat
  const tab = r.pty ? { type: 'term', pty: r.pty, dir: r.dir, runId: r.chatId, agent: r.agent, title: 'Assistant' } : { type: 'chat', dir: r.dir, id: r.chatId, title: 'Assistant' };
  const key = ctx.tabKey(tab);
  const runOf = (x) => (x.type === 'term' ? x.runId : x.id);
  for (const t of ctx.tabs.list.filter((x) => (x.type === 'chat' || x.type === 'term') && x.dir === r.dir && x.key !== key && (opts.fresh || opts.preset || runOf(x) === r.chatId))) ctx.detachTab(t.key, { record: false });
  ctx.setDrawer(false);
  ctx.openTab(tab);
  if (opts.fresh || opts.chatId) ctx.refresh(); // 170: the left column's list – a new conversation, a new current one
}
/** The Assistant's strip and drafts in the chat view – shown only while its chat is (asst). */
export function syncAssistantChat(asst) {
  const top = $('asstTop');
  const list = $('asstDrafts');
  if (!top || !list) return;
  $('chat').classList.toggle('asst-chat', asst);
  top.classList.toggle('hidden', !asst);
  if (!asst) {
    list.classList.add('hidden');
    return void window.zbAssistant?.unmountChat(top);
  }
  window.zbAssistant.mountChat(top, list, ctx.chatV.id);
}
/** 223 e2: are the agents of the Assistant's conversations told apart? – one of the listed ones (or this) is not Claude's. */
export const asstMixed = (agent = null) => (!!agent && agent !== 'claude') || (ctx.state.act?.assistant?.chats || []).some((c) => c.agent && c.agent !== 'claude');
/** The agent after "Assistant" in a head, or null. */
export const asstAgentTag = (agent) => (agent && asstMixed(agent) ? h('span', { class: `asst-agent agent-tag agent-${agent}`, title: `This conversation runs on ${ctx.AGENT_ICON[agent]?.[1] || agent}` }, ctx.agentInfo(agent).short) : null);
/** 223: the terminal on screen is the Assistant's conversation. */
export const isAsstTerm = (t = ctx.term) => !!t?.id && !!window.zbAssistant?.isDir(t.dir);
/** 223: the same in the window of its live session: strip and drafts in Messages, in Terminal one line about the drafts. */
export function syncAssistantTerm() {
  const top = $('termAsstTop');
  const list = $('termAsstDrafts');
  const due = $('termAsstDue');
  if (!top || !list || !due) return;
  const on = isAsstTerm();
  const msgs = ctx.term.mode === 'messages';
  $('term').classList.toggle('asst-chat', on);
  top.classList.toggle('hidden', !on || !msgs);
  if (!on || !msgs) list.classList.add('hidden');
  if (!on || msgs) due.classList.add('hidden');
  if (!on) return void window.zbAssistant?.unmountChat(top);
  window.zbAssistant.mountChat(top, list, ctx.term.runId, msgs ? null : due);
  ctx.termFitSoon?.(ctx.term);
}
$('termAsstDue')?.addEventListener('click', () => ctx.setTermMode('messages', true));
window.zbAssistant?.init({
  h,
  I,
  toast: (t, k) => toast(t, k),
  offline: () => offline(),
  offlineText: OFFLINE_TEXT,
  relTime: (t) => ctx.relTime(t),
  fullDate: (t) => ctx.fullDate(t),
  isPhone: () => ctx.isPhone(),
  reduceMotion: () => reduceMotion(),
  agentName: (a) => (ctx.AGENT_ICON[a] || ctx.AGENT_ICON.claude)[1],
  agentShort: (a) => ctx.agentInfo(a || 'claude').short,
  openModal: (d, keys) => ctx.openModal(d, keys),
  closeModal: () => ctx.closeModal(),
  dialogBox: (...a) => ctx.dialogBox(...a),
  agentsDlg: () => ctx.agentsDlg(),
  projectName: (dir) => ctx.state.snap?.projects.find((p) => p.dir === dir)?.name || String(dir || '').split('/').filter(Boolean).pop() || 'project',
  // which of its views is on screen: the Inbox, or the Assistant's chat
  visible: (w) => (w === 'panel' ? !!(ctx.apChatShown || ctx.apShown)?.() : w === 'inbox' ? ctx.tabs.active === 'inbox' : (!$('chat').classList.contains('hidden') && !!window.zbAssistant?.isDir(ctx.chatV.dir)) || (!$('term').classList.contains('hidden') && isAsstTerm())),
  onDue: () => ctx.termFitSoon?.(ctx.term),
  openAssistant: (o) => openAssistant(o),
  // a sent draft → its session: a live terminal (by its run) or the chat
  openSession: (d) => {
    const id = d.session_id || d.result?.session_id;
    const dir = d.result?.project || d.project;
    const row = (ctx.state.act?.active || []).find((a) => a.dir === dir && (a.runId === id || a.pty === id));
    if (row) return ctx.openActive(row);
    ctx.openChat(dir, id);
  },
  // the counters (left column, tab bar, title) follow the drafts at once, before the next refresh
  onDrafts: () => {
    if (ctx.state.act) ctx.state.act.assistantDrafts = window.zbAssistant.pendingCount();
    ctx.renderLive.sig = null;
    ctx.renderLive();
    ctx.syncMobNav();
    ctx.updateTitle();
    if (ctx.tabs.active === 'inbox') ctx.renderInbox();
  },
});
async function journalUpdate(dir) {
  ctx.state.journalBusy = dir;
  ctx.render();
  try {
    const r = await window.ccs.journalUpdate(dir);
    if (!r?.ok) toast(`✗ ${r?.error || 'could not update the journal'}`, 'err');
    else if (r.action === 'nothing') toast('Nothing new since the last entry', 'info');
    else if (r.action === 'after-backfill') toast('The new entry is written once Build history is done', 'info');
    else toast('Writing a new journal entry…', 'info');
  } catch (e) {
    toast(`✗ ${e.message}`, 'err');
  } finally {
    ctx.state.journalBusy = null;
    ctx.state.sig = null;
    ctx.refresh();
  }
}
// ---------- 049: check domek – the main agent proposes what to improve; every action only on a click ----------
const REVIEW_CATS = { instructions: 'Instructions', automation: 'Automation', permissions: 'Permissions', skill: 'Skill', 'recurring-error': 'Recurring error', other: 'Other' };
/** "⋯" menu: the project's main agent (a ✓ on the current one; "default" follows the global setting). */
export function mainAgentItems(p, item) {
  const m = p.mainAgent || { agent: 'claude', own: false, globalDefault: 'claude' };
  const set = (agent) => async () => {
    const r = await window.ccs.setMainAgent(p.dir, agent);
    if (!r?.ok) return toast(`✗ ${r?.error || 'could not change the main agent'}`, 'err');
    toast(`Main agent: ${ctx.AGENT_NAMES[r.agent]}${r.own ? '' : ' (default)'}`, 'ok');
    ctx.state.sig = null;
    ctx.refresh();
  };
  const tick = (on) => (on ? '✓ ' : '');
  // a missing agent – greyed, its item opens Agents (Install…) instead of choosing it
  const one = (id) =>
    ctx.agentMissing(id) && !(m.own && m.agent === id)
      ? [item(`Main agent: ${ctx.AGENT_NAMES[id]} – not installed`, 'Install… – opens Agents'), () => ctx.agentsDlg()]
      : [item(`${tick(m.own && m.agent === id)}Main agent: ${ctx.AGENT_NAMES[id]}`, !ctx.agentInfo(id).review ? 'Its sessions by default; check domek, Apply and Discuss run on Claude Code' : 'Check domek, Apply and Discuss run on it'), set(id)];
  return [
    one('claude'),
    one('hermes'),
    one('antigravity'),
    ...(ctx.agentKnown('codex') ? [one('codex')] : []), // (189: only with DOMEK_EXPERIMENTAL_CODEX=1)
    [item(`${tick(!m.own)}Main agent: default`, `The global setting – now ${ctx.AGENT_NAMES[m.globalDefault] || 'Claude Code'}`), set('default')],
  ];
}
function reviewEvidence(p, dir) {
  const rows = new Map((ctx.state.proj?.dir === dir ? ctx.state.proj.runs : []).map((r) => [r.id, r]));
  const open = (x) => (e) => {
    e.stopPropagation();
    if (x.kind === 'external') return ctx.openExternal(dir, { agent: x.agent, sessionId: x.sessionId, name: x.title });
    if (x.mode === 'chat' || rows.get(x.ref)?.mode === 'chat') return ctx.openChat(dir, x.ref);
    ctx.selectRun(x.ref, dir);
  };
  const agentOf = ctx.agentOrShell;
  const links = (p.evidence || []).map((x) =>
    h('button', { class: 'jl-link', type: 'button', title: `Open ${x.kind === 'run' ? 'this run' : 'this session'}${x.title ? ` – ${x.title}` : ''}`, onclick: open(x) }, x.kind === 'run' ? h('span', { class: 'agent-ic' }, I('clock', 12)) : ctx.agentIcon(agentOf(x.agent)), h('span', {}, x.title || x.ref)),
  );
  return links.length ? h('div', { class: 'jl-links' }, links) : null;
}
function changePreview(ch = {}) {
  const what = {
    'file-edit': `Edit ${ch.file || 'a file'}`,
    'automation-prompt': `New prompt for the automation “${ch.scheduleId || '?'}”`,
    'new-automation': `New automation “${ch.name || '?'}”${ch.schedule ? ` · ${ch.schedule}` : ''} (created disabled)`,
    'allowed-tools': `Permission rule${ch.file ? ` in ${ch.file}` : ''}`,
    other: 'Proposed change',
  }[ch.kind] || 'Proposed change';
  const body = ch.diff || ch.prompt || ch.rule || ch.text || '';
  return h(
    'details',
    { class: 'rv-change', onclick: (e) => e.stopPropagation() },
    h('summary', {}, I(ch.kind === 'file-edit' ? 'diff' : ch.kind === 'allowed-tools' ? 'hand' : ch.kind?.includes('automation') ? 'clock' : 'pen', 13), h('span', {}, what)),
    body ? h('pre', { class: `rv-body${ch.diff ? ' diff' : ''}` }, ch.diff ? ch.diff.split('\n').map((l) => h('span', { class: /^\+(?!\+\+)/.test(l) ? 'add' : /^-(?!--)/.test(l) ? 'del' : null }, l + '\n')) : body) : null,
    ch.text && body !== ch.text ? h('div', { class: 'small dim rv-note' }, ch.text) : null,
  );
}
function proposalNode(p, dir, { dismissed = false } = {}) {
  const busy = ctx.state.reviewBusy === p.id;
  const btn = (action, label, icon, cls, title) => h('button', { class: `btn tiny ${cls}`, disabled: busy, title, 'data-act': `rv:${p.id}:${action}`, onclick: (e) => (e.stopPropagation(), reviewAct(dir, p, action)) }, I(icon, 13), label);
  const statusChip = p.status === 'applied' ? h('span', { class: 'chip ok rv-status' }, 'Applied') : p.status === 'discussed' ? h('span', { class: 'chip rv-status' }, 'Discussed') : null;
  const node = h(
    'div',
    { class: `rv-item${dismissed ? ' dismissed' : ''}`, 'data-proposal': p.id },
    h('div', { class: 'rv-head' }, h('span', { class: `rv-cat cat-${p.category}` }, REVIEW_CATS[p.category] || 'Other'), h('span', { class: 'rv-title' }, p.title), statusChip),
    dismissed ? null : h('div', { class: 'rv-why' }, p.why),
    dismissed ? null : reviewEvidence(p, dir),
    dismissed ? null : changePreview(p.change),
    h(
      'div',
      { class: 'rv-acts' },
      dismissed
        ? btn('restore', 'Restore', 'arrow-up', 'ghost', 'Show it again with the open proposals')
        : [
            // 063 E (P2-1): Apply is a plain button in the list – primary only once you opened its change
            btn('apply', p.chats?.apply ? 'Open Apply session' : 'Apply', 'check', 'rv-apply', `A new ${ctx.AGENT_NAMES[p.agent] || 'agent'} session makes this change – you see and approve its edits like in any chat`),
            btn('discuss', p.chats?.discuss ? 'Open discussion' : 'Discuss', 'chat', '', 'A new session with this proposal as context – nothing is changed'),
            p.status === 'new' ? btn('dismiss', 'Dismiss', 'close', 'ghost', 'Not useful – never proposed again') : null,
          ],
    ),
  );
  const det = node.querySelector(':scope > .rv-change');
  det?.addEventListener('toggle', () => node.querySelector('.rv-apply')?.classList.toggle('primary', det.open));
  return node;
}
/** "Suggestions" under "Recently": the last review (when, cost, Reviewing…), its proposals, the dismissed ones folded. */
function reviewCard(p) {
  const v = p.review;
  if (!v) return null;
  // a main agent without a review of its own (Antigravity) – the review runs on Claude Code (server: reviewAgent)
  const agent = p.mainAgent?.reviewAgent || p.mainAgent?.agent || 'claude';
  const running = v.running || ctx.state.reviewBusy === `start:${p.dir}`;
  const last = v.last;
  const btn = h(
    'button',
    { class: 'btn ghost tiny rv-start', disabled: running, title: `${ctx.AGENT_NAMES[agent]} looks at what went wrong since the last review and proposes improvements – read-only, nothing is changed`, onclick: (e) => (e.stopPropagation(), reviewStart(p.dir)) },
    I(running ? 'loader' : 'sparkle', 13),
    running ? 'Checking…' : 'Check domek',
  );
  const meta = last
    ? [
        last.state === 'running' ? `started ${ctx.relTime(last.startedAt) || 'now'}` : ctx.relTime(last.finishedAt || last.startedAt),
        `by ${ctx.AGENT_NAMES[last.agent] || 'agent'}`,
        last.costUsd != null ? cost(last.costUsd, 2) : null,
      ].filter(Boolean).join(' · ')
    : null;
  const metaNode = meta ? h('button', { class: 'dim rv-sub', type: 'button', title: 'Open the review run in the history', onclick: (e) => (e.stopPropagation(), ctx.selectRun(last.runId, p.dir)) }, meta) : null;
  const props = v.proposals || [];
  const failed = last?.state === 'failed' && !running;
  const about = `Check domek asks ${ctx.AGENT_NAMES[agent]} where the agents made mistakes in this project and what to improve – instructions, automations, permissions, skills. Read-only; you apply what you like.${v.lastDone ? ' A new review looks only at what is new since the last one.' : ''}`;
  // 063 E (P3-12): nothing to show – one line (the explanation under the "i"); a review in progress says so in it
  if (!props.length && !failed && !v.dismissed?.length) {
    return h('div', { class: 'card review rv-empty' }, h('div', { class: 'card-title' }, h('span', { class: 'ov-chev', 'aria-hidden': 'true' }, I('bulb', 13)), h('span', { class: 'ov-name' }, 'Suggestions'), h('span', { class: 'dim card-empty-line' }, running ? `${ctx.AGENT_NAMES[agent]} is reviewing (read-only)…` : v.lastDone ? 'none open' : 'no review yet', running ? null : infoTip(about)), metaNode, h('span', { class: 'spacer' }), btn));
  }
  // 063 E (P2-1): folded to its title line ("Suggestions 3 … Show") – the proposals only when you open it
  const open = !!ctx.state.rvOpen?.has(p.dir);
  const stop = (n) => (n?.addEventListener('click', (e) => e.preventDefault()), n); // a button in the summary does not fold it
  const node = h(
    'details',
    { class: 'card review', open, ontoggle: (e) => ((ctx.state.rvOpen ||= new Set()), e.target.open ? ctx.state.rvOpen.add(p.dir) : ctx.state.rvOpen.delete(p.dir)) },
    foldHead('Suggestions', props.length ? h('span', { class: 'dim ov-n' }, String(props.length)) : null, failed ? h('span', { class: 'chip warn rv-failed', title: last.error || 'no result' }, 'last review failed') : null, h('span', { class: 'ov-say' }, props[0]?.title || (running ? 'reviewing…' : 'none open')), stop(btn)),
    metaNode ? h('div', { class: 'rv-meta' }, 'Last review ', metaNode) : null,
    failed ? h('div', { class: 'jl-err small' }, mark('warning', `The last review failed: ${last.error || 'no result'}`)) : null,
    v.lastDone?.summary ? h('div', { class: 'rv-summary' }, v.lastDone.summary) : null,
    props.length
      ? h('div', { class: 'rv-list' }, props.map((x) => proposalNode(x, p.dir)))
      : h('div', { class: 'none rv-none' }, running ? `${ctx.AGENT_NAMES[agent]} is reviewing the project (read-only)…` : v.lastDone ? 'No open suggestions. Run check domek again later – it looks only at what is new since the last one.' : about),
    v.dismissed?.length
      ? h(
          'details',
          { class: 'jl-all rv-dismissed', open: !!ctx.state.reviewDismissedOpen, ontoggle: (e) => (ctx.state.reviewDismissedOpen = e.target.open) },
          h('summary', {}, 'Dismissed', h('span', { class: 'dim' }, ` ${v.dismissed.length}`)),
          h('div', { class: 'rv-list' }, v.dismissed.map((x) => proposalNode(x, p.dir, { dismissed: true }))),
        )
      : null,
  );
  return node;
}
/** 063 E: an "i" that shows its explanation under the card's title on a click / tap (and in its tooltip). */
export function infoTip(text) {
  return h(
    'button',
    {
      type: 'button',
      class: 'info-tip',
      title: text,
      'aria-label': 'What is this?',
      'aria-expanded': 'false',
      onclick: (e) => {
        e.preventDefault();
        e.stopPropagation();
        const b = e.currentTarget;
        const card = b.closest('.card');
        const pop = card?.querySelector(':scope > .info-pop');
        if (pop) return pop.remove(), b.setAttribute('aria-expanded', 'false');
        card?.querySelector(':scope > .card-title')?.after(h('div', { class: 'info-pop', role: 'note' }, text));
        b.setAttribute('aria-expanded', 'true');
      },
    },
    h('span', { class: 'hint-ic', 'aria-hidden': 'true' }, 'i'),
  );
}
async function reviewStart(dir) {
  if (ctx.state.reviewBusy === `start:${dir}`) return;
  if (offline()) return toast(OFFLINE_TEXT, 'warn');
  ctx.state.reviewBusy = `start:${dir}`;
  ctx.render();
  try {
    const r = await window.ccs.reviewStart(dir);
    if (!r?.ok) toast(`✗ ${r?.error || 'could not start the review'}`, 'err');
    else toast('Checking the project (read-only)…', 'info');
  } catch (e) {
    toast(`✗ ${e.message}`, 'err');
  } finally {
    ctx.state.reviewBusy = null;
    ctx.state.sig = null;
    ctx.refresh();
  }
}
async function reviewAct(dir, p, action, { undo = true } = {}) {
  if (ctx.state.reviewBusy === p.id) return;
  if (offline()) return toast(OFFLINE_TEXT, 'warn');
  ctx.state.reviewBusy = p.id;
  ctx.render();
  try {
    // the clicked button shows "in progress", the others of the proposal are disabled (reviewBusy)
    const r = await act(`rv:${p.id}:${action}`, () => window.ccs.reviewAct(dir, p.id, action), { hold: 0 });
    if (!r) return;
    if (r.ok && (action === 'apply' || action === 'dismiss')) ctx.learnAuto('review'); // the first Apply / Dismiss
    if (!r.ok) toast(`✗ ${r.error || 'could not do that'}`, 'err');
    else if (r.chatId) ctx.openChat(dir, r.chatId);
    else if (action === 'dismiss' && undo) toast('Dismissed – it will not be proposed again', 'info', { action: { label: 'Undo', run: () => reviewAct(dir, p, 'restore', { undo: false }) } });
    else toast(action === 'dismiss' ? 'Dismissed – it will not be proposed again' : 'Restored', 'info');
  } finally {
    ctx.state.reviewBusy = null;
    ctx.state.sig = null;
    ctx.refresh();
  }
}
/** A project's name as a small chip (All projects, 026): its colour square + name; a click opens the project. */
function projChip(dir, name) {
  return h('button', { class: 'proj-chip', type: 'button', title: `Open ${name}`, onclick: (e) => (e.stopPropagation(), ctx.selectProject(dir)) }, h('span', { class: 'sq tiny', bg: swatch(name) }, name.slice(0, 1).toUpperCase()), h('span', { class: 'pc-name' }, name));
}
/**
 * One row of a history: a run or a session (the project's All activity; All projects → Recent activity with the
 * project's chip). A click opens its window: the run, or – from All projects – a chat as the chat itself.
 */
export function histRow(r, dir, { chip = false } = {}) {
  const ext = r.kind === 'external';
  const live = ext ? r.active : r.mode === 'chat' ? r.chatOpen && r.status === 'running' : r.status === 'running';
  const open = () => (ext ? ctx.openExternal(dir, r) : chip && r.mode === 'chat' ? ctx.openChat(dir, r.id) : ctx.selectRun(r.id, dir));
  const run = r.kind === 'run';
  // a session reads the same as in the Sessions list; e2: the same grid too – status / agent · title + summary ·
  // type · when · cost (no pill column; no duration of a chat, which only measured its first answer)
  const st = run ? null : ctx.sessTitle(r);
  const name = run ? r.name : st.title;
  const o = outInfo(r);
  const tg = { dir, ref: r.id, title: name };
  const [kIc, kTxt, kTitle] = run ? (r.trigger === 'catch-up' ? ['clock', 'Catch-up', 'A run the schedule missed, made up for'] : r.origin?.by === 'mcp' ? ['robot', 'Agent', ctx.originTitle(r.origin).replace('Created', 'Started')] : RUN_KIND[r.source] || RUN_KIND.schedule) : ctx.SESS_KIND[r.source] || ['chat', 'Session', 'A session'];
  const agent = ctx.agentOrShell(r.agent);
  const at = ext ? r.lastAt || r.startedAt : r.startedAt;
  const took = run && r.finishedAt ? runDur(r) : '';
  const num = r.costUsd != null ? cost(r.costUsd, 2) : r.messages != null ? `${r.messages} msg${r.messages === 1 ? '' : 's'}` : '';
  const sum = r.summary && !st?.fromSummary ? errShort(r.summary) : ''; // 181: a bare error code in plain words
  const waiting = r.outcome === 'waiting';
  // a session cut off (app closed, shell ended with the server) is not a failure to flag – only a real error is
  const flag = run || (r.kind === 'session' && r.status !== 'interrupted' && ['err', 'warn', 'wait'].includes(o.cls));
  return ctx.tickTimes(withSig(h(
    'div',
    { class: `sessrow actrow${run ? ' run' : ''}${live ? ` live ${ctx.glowCls(waiting ? 'waiting' : ext ? 'idle' : 'working')}` : ''}`, 'data-source': r.source || '', 'data-id': r.id, ...kbRow(`hist:${dir}:${r.id}`), onclick: open, ...ctx.holdToRename(tg) },
    // 063 F (P2-8): All projects – one status column for every row (empty when there is nothing to flag), the project's
    // avatar always second, so the titles start in one line
    flag ? h('span', { class: `agent-ic hst ${o.cls}`, title: o.label }, I(o.icon, 14)) : chip ? h('span', { class: 'agent-ic hst blank', 'aria-hidden': 'true' }) : ctx.agentIcon(agent),
    chip ? ctx.projAvatar(r.project || dir.split('/').pop(), agent, { run }) : null,
    h(
      'div',
      { class: 'smain' },
      // the agent as a quiet label (was blue "Hermes" glued to the title); 063 F: outside the ellipsis
      h('div', { class: 'sname-row' }, h('span', { class: 'sname', title: name }, name), ctx.otherAgent(r.agent) && run ? h('span', { class: 'agent-tag small agent-quiet', title: `Runs on ${ctx.runAgent(r.agent)[1]}` }, ctx.runAgent(r.agent)[0]) : null),
      // the summary is plain text – a warning shows in its icon (orange text read like an error); red only for a failure
      chip || sum
        ? h('div', { class: `ssum dim${flag && o.cls === 'err' ? ' err' : ''}` }, chip ? projChip(dir, r.project || dir.split('/').pop()) : null, sum)
        : null,
    ),
    r.live ? h('button', { class: 'btn ghost tiny open-term', title: 'Back to this terminal (its output so far, then live)', onclick: (e) => (e.stopPropagation(), ctx.attachTerm(r.live)) }, I('terminal'), 'Open') : null,
    ctx.renameBtn(tg, 'row-ren'),
    h(
      'div',
      { class: 'smeta' },
      h('span', { class: 'stype', title: kTitle }, I(kIc, 12), kTxt),
      live
        ? h('span', { class: 'swhen' }, stateMark(waiting ? 'waiting' : ext && r.open && !r.working ? 'idle' : 'working', { title: waiting ? null : ext ? ctx.outsideTip(r) : run ? 'working – the run is in progress' : null }))
        : h('span', { class: 'swhen', title: `${kTxt} · ${ext ? 'last activity' : 'started'} ${ctx.fullDate(at)}${took ? ` · took ${took}` : ''}${num ? ` · ${num}` : ''}`, 'data-rel': at || '', 'data-rel-alt': r.when || null }),
      h('span', { class: 'snum', title: r.costUsd != null ? 'Cost' : r.messages != null ? 'Messages in this session' : null }, num),
    ),
  ), dir, chip, live && ext ? { ...r, lastAt: null } : r)); // its time filled after withSig // 151: kept by patchKids while it does not change
}
export const RUN_KIND = {
  schedule: ['clock', 'Scheduled', 'Started by its schedule'],
  manual: ['play', 'Manual', 'Started by hand (Run now)'],
  webhook: ['webhook', 'Webhook', 'Started by a webhook call'],
};
