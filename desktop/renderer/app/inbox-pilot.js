// All projects view, phone remote pilot sections, Inbox window + greeting, file tiles, and waiting sessions.
import { ctx } from './ctx.js';
import { automationsEmpty } from './automation-examples.js';
import { $, HIST_FILTERS, I, OFFLINE_TEXT, act, calmGone, calmPill, calmRows, cost, fill, h, histFilter, kbRow, keep, mark, noteScroll, offline, outInfo, patchKids, pill, setHistFilter, skel, stateMark, swatch, toast, withSig } from './helpers.js';
import { bf, briefCoverage, briefItems, briefSupported, goToItem, inboxItemsNow, loadBrief, onBrief, setUnseen } from './briefing.js';
import { briefList } from './brief-list.js';
import { DECISION_TYPES, inboxCount, newestFirst } from './decisions-model.js';
import { farNotes } from './far-inbox.js';

// ---------- All projects (026): Next runs · Projects · Recent activity of every project ----------
// One call (api overview, src/overview.js – cached ~2 s on the server) per refresh while the window is shown. The first
// history page comes again every time; pages loaded with "Load more" are kept and merged by project + id.
const ALL_PAGE = 30;
const allv = { data: null, extra: [], extraFilter: null, more: false, nextBefore: null, loading: false, sig: null, open: {}, err: null };
/** Pages loaded for another filter (the filter is remembered; a project's Sessions list has its own, 244) are dropped. */
function allPagesFor(filter) {
  if (allv.extraFilter === filter) return;
  allv.extra = [];
  allv.extraFilter = filter;
  allv.more = false;
  allv.nextBefore = null;
}
const openChatIds = () => ctx.tabs.list.filter((t) => t.type === 'chat' && t.id).map((t) => t.id);
export async function loadAll() {
  if (!window.ccs.overview) return;
  const filter = histFilter();
  try {
    const v = await window.ccs.overview({ days: 2, historyLimit: ALL_PAGE, filter, openChats: openChatIds() });
    if (filter !== histFilter()) return; // the filter changed meanwhile – its own call follows
    allPagesFor(filter);
    allv.err = null;
    allv.data = v;
    // nothing loaded beyond the first page yet: "Load more" follows the first page
    if (!allv.extra.length) {
      allv.more = v.history.more;
      allv.nextBefore = v.history.nextBefore;
    }
  } catch (e) {
    allv.err = e.message;
  }
  if (ctx.tabs.active === 'all') renderAll();
}
async function allMore() {
  if (allv.loading || !allv.nextBefore) return;
  allv.loading = true;
  renderAll(true);
  const filter = histFilter();
  try {
    const v = await window.ccs.overview({ days: 1, historyLimit: ALL_PAGE, filter, before: allv.nextBefore, openChats: openChatIds() });
    if (filter === histFilter()) {
      allPagesFor(filter);
      allv.extra.push(...v.history.items);
      allv.more = v.history.more;
      allv.nextBefore = v.history.nextBefore;
    }
  } catch (e) {
    toast(`✗ ${e.message}`, 'err');
  }
  allv.loading = false;
  renderAll(true);
}
function setAllFilter(k) {
  allPagesFor(k);
  setHistFilter(k); // remembered like the project's filter
  loadAll();
}
/** Next runs → the project's Overview with that automation selected (and flashed). */
function goAutomation(dir, id) {
  ctx.setDrawer(false);
  if (dir && dir === ctx.state.snap?.homeDir) return ctx.openTaskView(id, dir); // 173 e2: an automation of the Inbox – its own window
  ctx.setDir(dir);
  ctx.state.task = id;
  ctx.state.runId = null;
  ctx.state.flashTask = id;
  ctx.state.sig = null;
  ctx.activateTab('overview');
  ctx.refresh();
}
const hhmm = (iso) => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
const DAY_TXT = { today: 'Today', tomorrow: 'Tomorrow' };
function allSec(key, title, count, extra, ...body) {
  return h(
    'details',
    { class: `card all-sec all-${key}`, 'data-patch': `sec-${key}`, open: allv.open[key] !== false, ontoggle: (e) => (allv.open[key] = e.target.open) },
    withSig(h('summary', { class: 'card-title', 'data-keep': 'sum' }, title, count != null ? h('span', { class: 'dim' }, ` ${count}`) : null, h('span', { class: 'spacer' }), extra), histFilter()),
    ...body,
  );
}
const dayTxt = (x) => DAY_TXT[x.day] || new Date(x.at).toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' });
/** "Today" / "Tomorrow" / "Sat, 6 Dec" of a time (local), for the tooltip of a grouped row. */
function dayOfAt(iso) {
  const d = new Date(iso);
  const t = new Date();
  const diff = Math.round((new Date(d.getFullYear(), d.getMonth(), d.getDate()) - new Date(t.getFullYear(), t.getMonth(), t.getDate())) / 864e5);
  return diff === 0 ? 'Today' : diff === 1 ? 'Tomorrow' : d.toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' });
}
/** Next runs: one row per automation (035 e2, src/overview.js groupUpcoming) – its first run, how often, how many. */
function upcomingNode(up) {
  const items = up?.items || [];
  const groups = up?.groups || items.map((x) => ({ ...x, count: 1, times: [x.at] }));
  if (!groups.length) return h('div', { class: 'none' }, 'Nothing scheduled for today or tomorrow.');
  const names = new Map(groups.map((x) => [`${x.dir}\n${x.scheduleId}`, x.name]));
  const out = [];
  let day = null;
  for (const x of groups) {
    if (x.day !== day) {
      day = x.day;
      out.push(h('div', { class: 'nr-day' }, dayTxt(x)));
    }
    const other = x.conflict ? x.conflictWith.map((id) => names.get(`${x.dir}\n${id}`) || id).join(', ') : '';
    // the tooltip lists every run of the window, by day: "Today 20:00, 22:00 · Tomorrow 00:00, 02:00 …"
    const byDay = [];
    for (const at of x.times) {
      const d = dayOfAt(at);
      if (byDay.at(-1)?.[0] !== d) byDay.push([d, []]);
      byDay.at(-1)[1].push(hhmm(at));
    }
    const span = byDay.map(([d]) => (DAY_TXT[d.toLowerCase()] ? d.toLowerCase() : d));
    // 063 F (P3-14): "every 15 min" says it all – "100 runs today and tomorrow" only for a few fixed times
    const repeat = x.repeating ? '' : ` · ${x.count} runs ${span.length > 2 ? `until ${span.at(-1)}` : span.join(' and ')}`;
    // 063 F (P2-7): a neutral "+1 at 09:00" (same project, same agent, same minute) instead of a warning sign
    const confN = x.conflict ? x.conflictWith.length : 0;
    const confAt = x.conflictAt || x.at;
    out.push(
      h(
        'div',
        { class: `nr-row${x.conflict ? ' conflict' : ''}`, ...kbRow(`nr:${x.dir}:${x.scheduleId}:${x.at}`), 'data-dir': x.dir, 'data-task': x.scheduleId, title: `${x.project} · ${x.name}\n${x.scheduleLabel}\n${byDay.map(([d, t]) => `${d} ${t.join(', ')}`).join('\n')}`, onclick: () => goAutomation(x.dir, x.scheduleId) },
        h('span', { class: 'nr-time' }, hhmm(x.at)),
        h('span', { class: 'sq tiny', bg: swatch(x.project) }, x.project.slice(0, 1).toUpperCase()),
        h('span', { class: 'nr-main' }, h('span', { class: 'nr-name' }, x.name), h('span', { class: 'nr-sub' }, h('span', { class: 'nr-proj' }, x.project), x.count > 1 ? h('span', { class: 'nr-rep' }, `${x.scheduleLabel}${repeat}`) : null)),
        confN ? h('span', { class: 'nr-conf', title: `Also at ${hhmm(confAt)}: ${other} – same agent, they run side by side`, 'aria-label': `${confN} more at ${hhmm(confAt)}: ${other}` }, `+${confN} at ${hhmm(confAt)}`) : null,
        h('span', { class: `agent-tag small agent-${x.agent}` }, ctx.runAgent(x.agent)[0]),
      ),
    );
  }
  if (!up.groups && up.more) out.push(h('div', { class: 'dim small nr-more' }, 'more later – only the first ones are listed'));
  return out;
}
/** 151: a tile that did not change stays the same node (patchKids). */
const projectTile = (st) => withSig(projectTileEl(st), st);
function projectTileEl(st) {
  const snapP = ctx.state.snap?.projects.find((p) => p.dir === st.dir);
  if (st.pending) {
    return h(
      'div',
      { class: 'ptile pending', ...kbRow(`ptile:${st.dir}`), title: `${st.dir} – found on disk, waiting for your approval`, onclick: () => snapP && ctx.approveDlg(snapP) },
      h('div', { class: 'pt-head' }, h('span', { class: 'sq', bg: swatch(st.name) }, st.name.slice(0, 1).toUpperCase()), h('span', { class: 'pt-name' }, st.name)),
      h('div', { class: 'psub warn' }, 'needs approval'),
    );
  }
  const last = st.last ? outInfo(st.last) : null;
  const bad = !st.exists || st.configError;
  // words instead of "0/0", "24 H –", "last never"; what is empty is left out
  const { enabled, total } = st.automations;
  const autos = !total ? 'No automations' : !enabled ? (total === 1 ? 'Automation off' : `All ${total} automations off`) : enabled === total ? `${total} automation${total === 1 ? '' : 's'}` : `${enabled} of ${total} automations on`;
  const ss = snapP ? ctx.schedState(snapP) : null;
  const b = st.runs7d;
  const d1 = st.runs24h;
  return h(
    'div',
    { class: `ptile${bad ? ' bad' : ''}`, ...kbRow(`ptile:${st.dir}`), 'data-dir': st.dir, title: st.dir, onclick: () => ctx.selectProject(st.dir) },
    h('div', { class: 'pt-head' }, h('span', { class: 'sq', bg: swatch(st.name) }, st.name.slice(0, 1).toUpperCase()), h('span', { class: 'pt-name' }, st.name), st.cost7d ? h('span', { class: 'pt-cost', title: 'Cost of the last 7 days (runs and sessions)' }, cost(st.cost7d, 2)) : null),
    bad
      ? h('div', { class: 'psub err' }, !st.exists ? 'folder missing' : 'invalid domek.json')
      : h('div', { class: 'pt-autos' }, autos, ss && (ss.key === 'stopped' || ss.key === 'other') ? h('span', { class: `pt-ss ${ss.tone}`, title: ss.title }, ` · ${ss.label}`) : null),
    // the headline of the project's newest journal entry
    st.journal?.title ? h('div', { class: 'pt-journal', title: `${st.journal.title}${st.journal.summary ? `\n${st.journal.summary}` : ''}` }, I('list', 12), h('span', {}, st.journal.title)) : null,
    b.total
      ? h(
          'div',
          { class: 'pt-stats', title: `Last 7 days: ${b.total} run${b.total === 1 ? '' : 's'}${d1.total ? ` (${d1.total} in the last 24 h)` : ''}` },
          h('span', { class: 'lbl' }, 'Last 7 days'),
          b.success ? h('span', { class: 'c ok', title: 'done' }, I('check', 12), b.success) : null,
          b.warning ? h('span', { class: 'c warn', title: `${b.warning} with warnings${snapP?.lastProblem?.status === 'warning' && snapP.lastProblem.summary ? `\nLatest – ${snapP.lastProblem.name}: ${snapP.lastProblem.summary}` : ''}` }, I('warning', 12), b.warning) : null,
          b.error ? h('span', { class: 'c err', title: 'errors' }, I('error', 12), b.error) : null,
          b.waiting ? h('span', { class: 'c wait', title: 'waiting for you' }, I('pause', 12), b.waiting) : null,
        )
      : null,
    st.nextLabel || last
      ? h(
          'div',
          { class: 'pt-when' },
          st.nextLabel ? h('span', { title: 'Next run' }, h('span', { class: 'lbl' }, 'Next '), st.nextLabel) : null,
          last ? h('span', { title: `Last run: ${last.label}` }, h('span', { class: 'lbl' }, 'Last '), h('span', { class: `c ${last.cls}` }, I(last.icon, 12)), ` ${st.last.when || ''}`) : null,
        )
      : null,
  );
}
// the Claude plan's usage from the last run (src/limits.js limitsView) – "5h 42% · resets 14:10 · week 61%"
const hm = (iso) => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
function limitsBar(l) {
  if (!l || (!l.fiveHour && !l.sevenDay)) return null;
  const f = l.fiveHour;
  const w = l.sevenDay;
  const parts = [];
  if (f) parts.push(f.pct != null ? `5h ${f.pct}%${f.resetsAt ? ` · resets ${hm(f.resetsAt)}` : ''}` : '5h reset');
  if (w) parts.push(w.pct != null ? `week ${w.pct}%` : 'week reset');
  if (l.isUsingOverage) parts.push('extra usage');
  const read = l.at ? new Date(l.at) : null;
  const readTxt = read ? `${read.toDateString() === new Date().toDateString() ? '' : `${read.toLocaleDateString()} `}${hm(l.at)}` : '?';
  const title = [
    `Claude plan usage, read at ${readTxt} from the last run (not live).`,
    l.gate ? `Above ${l.gate.pct}% of the 5-hour window: scheduled runs wait until the reset at ${hm(l.gate.resetsAt)}.` : 'Scheduled runs wait while the 5-hour window is above 80%.',
  ].join(' ');
  return h('span', { class: `all-bar limits-bar${l.gate ? ' over' : ''}`, title, role: 'status' }, h('span', { class: 'ab-n' }, parts.join(' · ')), h('span', { class: 'lb-at' }, `read ${readTxt}`));
}
// ---------- 152: the phone as a remote – Needs you · Working now · Done recently, the rest under "More" ----------
// Only on a phone (isPhone); the desktop builds its views as before. The sections come from Active (state.act: live
// sessions, ended ones, the Inbox count) and the history rows the view already has (zbPilot.sections – pure).
const PILOT_MORE_KEY = 'zb.pilot.more';
export function pilotMoreOpen(where) {
  try {
    return !!JSON.parse(localStorage.getItem(PILOT_MORE_KEY) || '{}')?.[where];
  } catch {
    return false;
  }
}
export function setPilotMore(where, on) {
  let v = {};
  try {
    v = JSON.parse(localStorage.getItem(PILOT_MORE_KEY) || '{}') || {};
  } catch {}
  v[where] = !!on;
  try {
    localStorage.setItem(PILOT_MORE_KEY, JSON.stringify(v));
  } catch {}
}
/** what the sections show beyond the view's own data – part of a view's signature */
const pilotSig = () => [ctx.liveSig(), (ctx.state.act?.recent || []).map((a) => [a.dir, a.runId, a.title, a.finishedAt]), ctx.state.act?.inbox || 0, ctx.state.act?.inboxDirs, ctx.unreadSig(), briefSupported() && bf.loaded ? [briefItems().map((it) => it.key), [...bf.busy], offline()] : null];
function pilotOpen(x) {
  const it = x.item;
  if (x.kind === 'live') return ctx.openActive(it);
  if (x.kind === 'ended') return it.type === 'chat' ? ctx.openChat(it.dir, it.runId) : ctx.openTab({ type: 'run', dir: it.dir, runId: it.runId, title: it.title, agent: it.agent });
  if (it.kind === 'external') return ctx.openExternal(it.dir, it);
  return it.mode === 'chat' ? ctx.openChat(it.dir, it.id) : ctx.selectRun(it.id, it.dir);
}
function pilotRow(x, chip) {
  const it = x.item;
  const live = x.kind === 'live';
  const run = x.kind === 'run' && it.kind === 'run';
  const unread = live && ctx.unreadOf(it);
  const title = x.kind === 'run' ? (run ? it.name || 'Run' : ctx.sessTitle(it).title) : ctx.plainTitle(it.title);
  const project = it.project || String(it.dir || '').split('/').pop();
  const isRun = run || it.type === 'run';
  const st = live ? stateMark(it.state, { unread }) : run ? pill(it) : stateMark('ended');
  const when = live && it.state === 'working' ? { 'data-since': ctx.sinceOf(it) } : { 'data-ago': x.at ? new Date(x.at).toISOString() : null };
  const row = h(
    'div',
    { class: `pilot-row k-${x.kind}${live ? ` st-${it.state}` : ''}`, ...kbRow(`pilot:${x.key}`), title: `${title}\n${project}`, onclick: () => pilotOpen(x) },
    chip ? ctx.projAvatar(project, it.agent, { run: isRun }) : isRun ? h('span', { class: 'agent-ic' }, I('clock', 13)) : ctx.agentIcon(ctx.agentOrShell(it.agent)),
    h('span', { class: 'pilot-main' }, h('span', { class: 'pilot-title' }, title), h('span', { class: 'pilot-sub' }, st, chip ? h('span', { class: 'pilot-proj' }, project) : null)),
    h('span', { class: 'pilot-time', ...when }),
  );
  return ctx.tickTimes(withSig(row, { ...it, lastAt: null }, x.kind, unread, chip));
}
/**
 * The three sections – of every project (dir null, rows with the project's avatar) or of one. The element's liveIds:
 * the run ids of the live rows listed here – sessions and automation runs going on (244 e2: the project's Sessions card
 * does not repeat the sessions; zbPilot.sessionCard).
 */
export function pilotSections(scroller, dir, runs) {
  const act = ctx.state.act;
  const s = window.zbPilot.sections({ active: act?.active, recent: act?.recent, runs, dir, inboxCount: act?.inbox, inboxDirs: act?.inboxDirs });
  // 241: the start screen's "Needs you" is the Inbox's list – the same rows with their actions (brief-list.js), not the
  // waiting sessions again (a session of no row – a lost host, no ping yet – keeps its row); what else waits in the
  // Inbox (missing outputs, a signed-out agent…) is one row under it
  const brief = !dir && briefSupported() && bf.loaded ? briefItems() : null;
  if (brief) {
    const ids = new Set(brief.flatMap((it) => [it.target?.pty, it.target?.runId, it.target?.chatId, it.stale?.target?.pty, it.stale?.target?.runId]).filter(Boolean));
    s.needs = s.needs.filter((x) => !(x.item.pty && ids.has(x.item.pty)) && !(x.item.runId && ids.has(x.item.runId)));
    s.inbox = Math.max(0, ctx.inboxTotal() - brief.length);
  }
  // one calm list over the three (a row moving between them keeps its slot while the view is scrolled)
  const all = [...s.needs.map((x) => ({ ...x, sec: 'needs' })), ...s.working.map((x) => ({ ...x, sec: 'working' })), ...s.done.map((x) => ({ ...x, sec: 'done' }))];
  // one id per view (its ctx is the project) – a list left frozen in one project must not feed the pill in another
  const rows = calmRows(dir ? 'pilot:main' : 'pilot:all', scroller, dir || '', all, (x) => x.key, (x) => x.sec);
  const inboxRow = s.inbox
    ? withSig(
        h(
          'div',
          { class: 'pilot-row pilot-inbox', ...kbRow('pilot:inbox'), title: 'Open the Inbox – questions, approvals, missing outputs', onclick: () => ctx.openTab({ type: 'inbox', title: 'Inbox' }) },
          h('span', { class: 'side-ic' }, I('inbox', 16)),
          h('span', { class: 'pilot-main' }, h('span', { class: 'pilot-title' }, 'Inbox'), h('span', { class: 'pilot-sub dim' }, dir ? 'something of this project waits for you' : brief ? `${s.inbox} more – missing outputs, messages, sign-ins` : `${s.inbox} waiting for you`)),
          dir ? null : h('span', { class: 'badge warn' }, String(s.inbox)),
          I('chevron-right', 16),
        ),
        s.inbox,
        dir,
      )
    : null;
  const sec = (id, title, empty, extra = null) => {
    const list = rows.filter((x) => x.tag === id);
    const n = id === 'needs' && brief ? brief.length + list.length + (inboxRow ? 1 : 0) : list.length + (extra ? 1 : 0);
    return h(
      'section',
      { class: `pilot-sec pilot-${id}${n ? '' : ' is-empty'}`, 'data-patch': `pilot-${id}` },
      keep(h('div', { class: 'pilot-head', role: 'heading', 'aria-level': '2' }, h('span', { class: 'pilot-h' }, title), n ? h('span', { class: 'dim pilot-n' }, String(n)) : h('span', { class: 'dim pilot-empty' }, empty)), 'head', n),
      extra,
      list.map((x) => calmGone(pilotRow(x.item, !dir), x.gone)),
    );
  };
  const needsExtra = brief?.length ? [pilotBriefSlot(), inboxRow] : inboxRow;
  const el = h('div', { class: 'pilot', 'data-patch': 'pilot' }, sec('needs', 'Needs you', 'nothing right now', needsExtra), sec('working', 'Working now', 'nothing running'), sec('done', 'Done recently', 'nothing in the last 24 h'));
  el.liveIds = new Set(rows.filter((x) => !x.gone && x.item.kind === 'live' && x.item.item.runId).map((x) => x.item.item.runId));
  return el;
}
// 241: a phone's Projects tab – on top of the projects, "Needs you" is the Inbox's list (index.html #sideBrief;
// shown by CSS on that tab only), its own list of rows
const sideV = { list: null, n: null };
export function renderSideBrief() {
  const box = $('sideBrief');
  if (!box) return;
  const items = briefSupported() && bf.loaded ? briefItems() : [];
  box.classList.toggle('hidden', !items.length);
  if (!sideV.list) {
    sideV.list = briefList({ goTo: goToItem, changed: renderSideBrief });
    sideV.n = h('span', { class: 'dim pilot-n' });
    box.replaceChildren(h('div', { class: 'pilot-head', role: 'heading', 'aria-level': '2' }, h('span', { class: 'pilot-h' }, 'Needs you'), sideV.n), sideV.list.el);
  }
  sideV.n.textContent = String(items.length);
  sideV.list.render(items);
}
// 241: the start screen's list – its own list of rows (brief-list.js). The view is built anew and patched in
// (patchKids): it gets an empty slot each time – patchKids keeps the slot already on the page (data-keep, the same
// signature) and mountPilotBrief puts the list in it, so the list never leaves the page (a reply typed keeps focus)
const pilotV = { list: null };
function pilotBriefSlot() {
  const b = h('div', { class: 'ib-brief pilot-brief', 'data-keep': 'pilot-brief' });
  b.zbSig = 'pilot-brief';
  return b;
}
function mountPilotBrief(root) {
  const box = root.querySelector('.pilot-brief');
  if (!box) return;
  pilotV.list ||= briefList({ goTo: goToItem, changed: () => pilotV.list.render(briefItems()) });
  if (pilotV.list.el.parentNode !== box) box.replaceChildren(pilotV.list.el);
  pilotV.list.render(briefItems());
}
/** "More" – the rest of a view, folded; open / closed remembered per view ('all' · 'proj'). */
export function pilotMore(where, ...kids) {
  return h(
    'details',
    {
      class: 'pilot-more',
      'data-patch': `pilot-more-${where}`,
      open: pilotMoreOpen(where),
      ontoggle: (e) => {
        if (e.target.open === pilotMoreOpen(where)) return; // patchKids set it to what is stored – not the user
        setPilotMore(where, e.target.open);
        // the lists inside follow the view's scroll only while they are shown (calmRows)
        if (where === 'all') renderAll(true);
        else if (ctx.state.proj && ctx.state.snap) ctx.renderMain();
      },
    },
    keep(h('summary', { class: 'pilot-more-sum' }, h('span', {}, 'More'), h('span', { class: 'dim pilot-more-what' }, where === 'all' ? 'Next runs · Projects · Recent activity · limits' : 'Sessions · Automations · Suggestions · Stats')), 'sum', where),
    ...kids,
  );
}
export function renderAll(force = false) {
  const el = $('allp');
  if (el.classList.contains('hidden')) return;
  const v = allv.data;
  const filter = histFilter();
  const seen = new Set();
  const rows = [];
  for (const r of [...(v?.history.items || []), ...allv.extra]) {
    const k = `${r.dir}\n${r.id}`;
    if (seen.has(k)) continue;
    seen.add(k);
    rows.push(r);
  }
  // the shown things only (not the server's time / cache flag): an unchanged view keeps scroll, focus, selection
  const phone = ctx.isPhone();
  const sig =JSON.stringify([v && { up: v.upcoming, stats: v.stats, counts: v.counts, limits: v.limits }, rows, allv.more, allv.loading, filter, allv.err, ctx.state.snap?.projects.length, phone && [pilotSig(), pilotMoreOpen('all')]]);
  if (!force && sig === allv.sig && el.childElementCount) return;
  allv.sig = sig;
  const c = v?.counts || { active: 0, inbox: 0 };
  const bar = h(
    'div',
    { class: 'all-bars' },
    h(
      'button',
      { class: 'all-bar', type: 'button', title: c.active ? 'Open the Inbox – what waits for you' : 'Start a new session', onclick: () => (c.active ? ctx.openTab({ type: 'inbox', title: 'Inbox' }) : ctx.sessionDlg()) },
      h('span', { class: 'ab-n' }, String(c.active)),
      ' active',
    ),
    h(
      'button',
      { class: `all-bar${c.inbox ? ' glow-waiting' : ''}`, type: 'button', title: 'Open the Inbox', onclick: () => ctx.openTab({ type: 'inbox', title: 'Inbox' }) },
      h('span', { class: `ab-n${c.inbox ? ' warn' : ''}` }, String(c.inbox)),
      ' in Inbox',
    ),
    limitsBar(v?.limits),
  );
  // no "Back" – on the phone this is the start screen (the menu opens the projects)
  // 151: patched like the Overview – a part that did not change stays the same node (glow, scroll, a finger on it)
  const head = phone
    ? withSig(h('div', { class: 'd-head all-head pilot-head-bar', 'data-keep': 'all-head' }, h('span', { class: 'all-ic' }, I('grid', 20)), h('div', { class: 'd-title' }, 'All projects')), 'pilot')
    : withSig(h('div', { class: 'd-head all-head', 'data-keep': 'all-head' }, h('span', { class: 'all-ic' }, I('grid', 20)), h('div', { class: 'd-title' }, 'All projects'), bar), c, v?.limits);
  // 152: the phone's sections need only Active – shown while the overview loads (and offline, from its last state)
  if (!v && phone && (ctx.state.snap?.projects || []).length) {
    patchKids(el, [head, pilotSections(el, null, []), withSig(h('div', { class: 'none dim', 'data-keep': 'all-wait' }, allv.err ? mark('error', allv.err) : skel(2)), allv.err)]);
    mountPilotBrief(el);
    ctx.tickTimes(el);
    return calmPill(el);
  }
  if (!v) return fill(el, head, h('div', { class: 'none dim' }, allv.err ? mark('error', allv.err) : skel(4)));
  if (!v.stats.length && !(ctx.state.snap?.projects || []).length) return fill(el, head, ctx.allContinueEl, ctx.learnHint(), ctx.emptyHome());
  // 152: on a phone the lists below are under a folded "More" – while folded they do not follow the view's scroll
  const moreOff = phone && !pilotMoreOpen('all');
  const filterBar = h(
    'div',
    { class: 'seg hist-filter', role: 'group', 'aria-label': 'Show', onclick: (e) => (e.preventDefault(), e.stopPropagation()) },
    HIST_FILTERS.map(([k, label]) => h('button', { class: filter === k ? 'on' : null, 'data-filter': k, 'aria-pressed': filter === k ? 'true' : 'false', onclick: () => setAllFilter(k) }, label)),
  );
  const next = allSec('next', 'Next runs', (v.upcoming.groups || v.upcoming.items).length, null, withSig(h('div', { class: 'nr-list', 'data-keep': 'nr-list' }, upcomingNode(v.upcoming)), v.upcoming));
  const projs = allSec('projects', 'Projects', v.stats.length, null, v.stats.length ? h('div', { class: 'ptiles', 'data-patch': 'ptiles' }, calmRows('all:tiles', moreOff ? null : el, '', v.stats, (st) => st.dir).map((x) => calmGone(projectTile(x.item), x.gone))) : withSig(h('div', { class: 'none', 'data-keep': 'none' }, h('button', { type: 'button', class: 'btn primary small', onclick: ctx.addFolder }, I('plus', 14), 'Add project folder'))));
  const recent = allSec(
    'recent',
    'Recent activity',
    null,
    filterBar,
    // 151 e2: scrolled – the rows on screen stay put, new ones wait behind the pill ("Load more" is the user's: no wait)
    rows.length ? calmRows('all:recent', allv.open.recent !== false && !moreOff ? el : null, `${filter}|${allv.extra.length}`, rows, (r) => `${r.dir}\n${r.id}`).map((x) => calmGone(ctx.histRow(x.item, x.item.dir, { chip: true }), x.gone)) : withSig(h('div', { class: 'none', 'data-keep': 'none' }, filter === 'sessions' ? 'No sessions yet.' : 'Nothing has run yet.')),
    allv.more ? withSig(h('button', { class: 'btn ghost more-btn all-more', type: 'button', 'data-keep': 'more', disabled: allv.loading, onclick: allMore }, allv.loading ? 'Loading…' : 'Load more')) : null,
  );
  ctx.allContinueEl.dataset.keep = 'all-continue'; // the one persistent node – always "the same" (allContinue fills it)
  ctx.allContinueEl.zbSig = 'all-continue';
  const before = { top: el.scrollTop, h: el.scrollHeight };
  const grid = h('div', { class: 'all-grid', 'data-patch': 'all-grid' }, h('div', { class: 'all-col', 'data-patch': 'all-col1' }, next, projs), h('div', { class: 'all-col', 'data-patch': 'all-col2' }, recent));
  // 152: the phone's start – what needs you, what works, what just finished; the rest (and the limits) under More
  if (phone) (patchKids(el, [head, pilotSections(el, null, rows), pilotMore('all', ctx.learnHint(), limitsBar(v?.limits) ? keep(h('div', { class: 'pilot-limits' }, limitsBar(v?.limits)), 'limits', v?.limits) : null, grid)]), mountPilotBrief(el));
  else patchKids(el, [head, ctx.allContinueEl, ctx.learnHint(), grid]);
  if (el.scrollTop !== before.top || (before.top && el.scrollHeight !== before.h)) noteScroll('all-render', { from: Math.round(before.top), to: Math.round(el.scrollTop), h0: before.h, h: el.scrollHeight });
  ctx.tickTimes(el);
  ctx.syncGlow(el);
  calmPill(el);
}
export function showAll() {
  $('allp').classList.remove('hidden');
  allPagesFor(histFilter());
  renderAll(true);
  loadAll();
}
/** The left column's selection: "All projects" while its window is shown, otherwise the selected project. */
export function syncSideSel() {
  const all = ctx.tabs.active === 'all';
  const on = ctx.sideProjSel();
  const set = (el, sel) => {
    if (!el) return;
    el.classList.toggle('sel', sel);
    if (sel) el.setAttribute('aria-current', 'true'); // 255: said, not only coloured
    else el.removeAttribute('aria-current');
  };
  for (const el of $('projects').querySelectorAll('.proj[data-dir]')) set(el, on && el.dataset.dir === ctx.state.dir);
  set($('allRow')?.querySelector('.all-proj'), all);
  set($('inboxRow')?.querySelector('.inbox-row'), ctx.inboxScope()); // 182
}

// ---------- Inbox window (021; 028 adds other item types: the row is type · project · source · what · since) ----------
export const inboxV = { items: [], timer: null, busy: new Set(), loaded: false };
export async function showInbox() {
  const entering = $('inbox').classList.contains('hidden') || !inboxV.hello;
  $('inbox').classList.remove('hidden');
  if (entering) {
    inboxV.hello = helloNode(); // 173: once per entry – never on the 2.5-second re-render
    window.zbTimeline?.globalView({ refresh: true });
    if (briefSupported()) loadBrief(true).then(() => ctx.tabs.active === 'inbox' && renderInbox()); // 241: a full look at the sessions left alone, as ⌘D does
  }
  renderInbox();
  await inboxPoll();
}
// ---------- 173: the Inbox's greeting – Polish first, after 3 s it turns into English (words blur out / in) ----------
const HELLO = ['Co vibujemy wariacie?', 'What are we vibing on, you madman?'];
function helloNode() {
  clearTimeout(inboxV.helloTimer);
  const line = (text, cls) =>
    h(
      'div',
      { class: `ib-hello-line ${cls}`, 'aria-hidden': 'true' },
      text.split(' ').flatMap((w, i, a) => [h('span', { class: `ib-w${i === a.length - 1 ? ' last' : ''}`, style: `--i:${i}` }, w), i < a.length - 1 ? ' ' : null]),
    );
  const el = h('div', { class: 'ib-hello', role: 'heading', 'aria-level': '1', 'aria-label': HELLO[0], lang: 'pl' }, line(HELLO[0], 'pl'), line(HELLO[1], 'en'));
  // transitions, not animations: a node put back into the page never replays them
  requestAnimationFrame(() => requestAnimationFrame(() => el.classList.add('in')));
  inboxV.helloTimer = setTimeout(() => {
    el.classList.add('swap');
    el.setAttribute('aria-label', HELLO[1]);
    el.setAttribute('lang', 'en');
  }, 3000);
  return el;
}
/** The Inbox's parts: the head, the greeting, what needs you (re-filled on a change) and the timeline (kept). */
function inboxSlots() {
  const box = $('inbox');
  let sl = inboxV.slots;
  if (!sl || sl.top.parentNode !== box) {
    // 241: brief – the numbered list of what waits for you (its own part: an answer typed in a row survives the re-render)
    sl = inboxV.slots = { top: h('div', { class: 'ib-top' }), hello: h('div', { class: 'ib-hello-slot' }), brief: h('section', { class: 'ib-brief hidden', 'data-flip': 'ib-brief', 'aria-label': 'What waits for you' }), far: h('div', { class: 'ib-far hidden' }), dyn: h('div', { class: 'ib-dyn', 'data-flip': 'ib-dyn' }), nd: h('div', { class: 'ib-nd', 'data-flip': 'ib-nd' }), auto: h('div', { class: 'ib-auto', id: 'ib-auto', 'data-flip': 'ib-auto' }), tl: h('div', { class: 'ib-tl', 'data-flip': 'ib-tl' }) };
    box.replaceChildren(sl.top, sl.hello, sl.brief, sl.far, sl.dyn, sl.nd, sl.auto, sl.tl);
  }
  return sl;
}
// force (default): a call after an action (save, approve, a tab switch) reads the Inbox's automations again; the
// 2.5 s timer passes false – then the full view of the Assistant's folder is read only when the Inbox's homeSig moved
// (174: its domek.json, its approval, its runs) or once a minute (next-run times)
export async function inboxPoll(force = true) {
  clearTimeout(inboxV.timer);
  if (document.hidden && inboxV.loaded) return;
  try {
    const hd = ctx.state.snap?.homeDir;
    // 168 e2: + the Assistant's drafts · 173 e2: + the Inbox's automations (the Assistant's folder)
    const [r] = await Promise.all([window.ccs.inbox(), window.zbAssistant?.load()]);
    const sig = r?.homeSig;
    const stale = force || !ctx.state.home || sig === undefined || sig !== inboxV.homeSig || Date.now() - (inboxV.homeAt || 0) > 60_000;
    const home = hd && stale ? await window.ccs.project(hd).catch(() => null) : null;
    if (home) ((inboxV.homeSig = sig), (inboxV.homeAt = Date.now()));
    if (home && !home.missing) ctx.state.home = home;
    inboxV.items = Array.isArray(r?.items) ? r.items : [];
    if (Array.isArray(r?.items)) setUnseen(r.items); // 248: the rows and the count from the same answer
    inboxV.error = null;
    inboxV.loaded = true;
    // 241: a new question / approval – its ping is made on the server as it sees the item: ask for it soon, so the item
    // moves into the list instead of waiting as a card for the next 30-second look
    // (a dismissed ping stays a card – then at most one look per 15 s)
    if (briefSupported() && bf.loaded && Date.now() - (inboxV.briefAt || 0) > 15000) {
      const { covered } = briefCoverage(inboxV.items);
      if (inboxV.items.some((i) => DECISION_TYPES.has(i.type) && !covered.has(i.key))) ((inboxV.briefAt = Date.now()), loadBrief());
    }
  } catch (e) {
    inboxV.error = e.message || 'Could not load Inbox';
  }
  if (ctx.tabs.active !== 'inbox') return;
  renderInbox();
  if (!document.hidden) inboxV.timer = setTimeout(() => inboxPoll(false), 2500);
}
async function inboxDecide(it, decision) {
  if (inboxV.busy.has(it.key)) return; // an answer goes once
  if (offline()) return toast(OFFLINE_TEXT, 'warn');
  inboxV.busy.add(it.key);
  // Optimistic removal from Inbox list (restored on error)
  const prevItems = inboxV.items;
  inboxV.items = inboxV.items.filter((x) => x.key !== it.key);
  renderInbox();
  let r;
  try {
    // a deferred call of an automation run – chatDecide with "defer:<hash>" (appdata.runDecideFor resumes the run)
    r = await act(`inbox:${it.key}:${typeof decision === 'string' ? decision : 'answer'}`, () => (it.termKey ? window.ccs.termDecide(it.termKey, it.requestId, decision) : it.deferRun ? window.ccs.chatDecide(it.dir, it.runId, `defer:${it.requestId}`, decision) : window.ccs.chatDecide(it.dir, it.chatId, it.requestId, decision)), { hold: 0 });
  } catch (e) {
    r = { ok: false, error: e.message };
  }
  inboxV.busy.delete(it.key);
  if (!r?.ok) {
    inboxV.items = prevItems;
    toast(`✗ ${r?.error || 'not sent'}`, 'err');
  } else ctx.learnAuto('inbox'); // 130
  await inboxPoll();
  ctx.refresh();
}
const INBOX_TYPE = { approval: 'Approval', input: 'Question', question: 'Question', waiting: 'Asks you', unseen: 'Finished', missing_output: 'Missing output', output: 'New output', agent: 'Signed out', paid_api: 'Paid API' };
const INBOX_GROUPS = [
  ['agent', 'Agents'], // an agent signed out for unattended runs – one card, not one per automation
  ['question', 'Sessions ask'],
  ['input', 'Needs your answer'],
  ['approval', 'Approvals'],
  ['waiting', 'Asks you'],
  ['unseen', 'Finished – not looked at yet'], // 248: rows of the list on top; cards only while that list is not there
  ['missing_output', 'Missing outputs'],
  ['paid_api', 'Paid API'], // 093
];
const MAX_UPLOAD = 25 * 1024 * 1024;
export const fmtSize = (n) => (n == null ? '' : n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);
// half-typed answers / chosen files survive a re-render of the Inbox or the run window (key: run id + request id)
const answerDrafts = new Map();
const answerBusy = new Set();
/** True while the user types in an answer form (a re-render would take the focus away). */
export const typingAnswer = () => !!document.activeElement?.matches?.('.answer-form textarea, .inbox-reply textarea, #inbox .hq-text, #inbox .ap-own-in');

/** Sends an answer: { text } | { choice } | a file (upload, ≤ 25 MB). → true when sent */
async function sendAnswer(runId, requestId, answer) {
  const key = `${runId}:${requestId}`;
  if (answerBusy.has(key)) return false;
  if (answer.file && answer.file.size > MAX_UPLOAD) {
    toast(`✗ the file is too large (max 25 MB)`, 'err');
    return false;
  }
  answerBusy.add(key);
  let r;
  try {
    if (answer.file) r = await window.ccs.answerUpload(runId, requestId, answer.file.name, await answer.file.arrayBuffer(), answer.text || null);
    else r = await window.ccs.answerInput(runId, requestId, answer);
  } catch (e) {
    r = { ok: false, error: e.message };
  }
  answerBusy.delete(key);
  if (!r?.ok) {
    toast(`✗ ${r?.error || 'not sent'}`, 'err');
    return false;
  }
  answerDrafts.delete(key);
  ctx.learnAuto('inbox'); // 130
  if (document.activeElement?.closest?.('.answer-form')) document.activeElement.blur(); // let the list re-render
  toast(r.continued ? '✓ answer sent – the run continues' : r.live ? '✓ answer sent – the run goes on' : '✓ answer saved', 'ok');
  inboxV.sig = null;
  ctx.state.sig = null;
  await inboxPoll();
  ctx.refresh();
  return true;
}

/** The answer form of a question: text → textarea, choice → one button per option, file → file picker (+ note). */
export function answerForm(q) {
  const key = `${q.runId}:${q.requestId}`;
  const d = answerDrafts.get(key) || {};
  answerDrafts.set(key, d);
  const busy = answerBusy.has(key);
  if (q.inputType === 'choice' && q.options?.length) {
    return h('div', { class: 'answer-form answer-opts', 'data-req': q.requestId }, q.options.map((o) => h('button', { class: 'btn choice-btn', disabled: busy, onclick: () => sendAnswer(q.runId, q.requestId, { choice: o }) }, o)));
  }
  const ta = h('textarea', { class: 'answer-text', rows: q.inputType === 'file' ? '1' : '3', placeholder: q.inputType === 'file' ? 'optional note' : 'Your answer…', spellcheck: 'true', oninput: (e) => (d.text = e.target.value), onkeydown: (e) => (e.key === 'Enter' && (e.metaKey || e.ctrlKey) ? (e.preventDefault(), send()) : null) });
  ta.value = d.text || '';
  const picked = h('span', { class: 'dim small picked' }, d.file ? `${d.file.name} · ${fmtSize(d.file.size)}` : 'no file chosen');
  const fileIn = h('input', {
    type: 'file',
    class: 'answer-file',
    onchange: (e) => {
      d.file = e.target.files?.[0] || null;
      picked.textContent = d.file ? `${d.file.name} · ${fmtSize(d.file.size)}${d.file.size > MAX_UPLOAD ? ' – too large (max 25 MB)' : ''}` : 'no file chosen';
      picked.classList.toggle('err', !!d.file && d.file.size > MAX_UPLOAD);
    },
  });
  const send = () => {
    if (q.inputType === 'file') {
      if (!d.file) return toast('choose a file first', 'warn');
      return sendAnswer(q.runId, q.requestId, { file: d.file, text: d.text || '' });
    }
    if (!(d.text || '').trim()) return toast('type an answer first', 'warn');
    return sendAnswer(q.runId, q.requestId, { text: d.text });
  };
  return h(
    'div',
    { class: `answer-form ${q.inputType === 'file' ? 'file' : 'text'}`, 'data-req': q.requestId, 'data-run': q.runId },
    q.inputType === 'file' ? h('label', { class: 'btn file-pick' }, I('paperclip'), 'Choose file', fileIn) : null,
    q.inputType === 'file' ? picked : null,
    ta,
    h('div', { class: 'answer-btns' }, h('button', { class: 'btn primary send-answer', disabled: busy, onclick: send }, busy ? 'Sending…' : q.inputType === 'file' ? 'Upload & send' : 'Send answer'), q.inputType === 'file' ? h('span', { class: 'dim small' }, 'max 25 MB') : h('span', { class: 'dim small' }, '⌘↵')),
  );
}

// ---------- files (022 e3): one tile and one preview tab for chat files, files of a run and outputs ----------
// A file's source is either a project file { dir, path } (GET /files/raw · ccs:fileData) or a run's output
// { runId, name, dir } (GET /output/<runId>/<name> · ccs:outputPreview). A click opens the preview tab ("file").
export const fileKindOf = (name) => (/\.(png|jpe?g|gif|webp|bmp|ico|avif)$/i.test(name) ? 'image' : /\.pdf$/i.test(name) ? 'pdf' : /\.(md|mdx|markdown)$/i.test(name) ? 'markdown' : /\.(txt|log|csv|json|ya?ml)$/i.test(name) || window.zbView.langOf(name) ? 'text' : 'file');
const KIND_IC = { image: 'img', pdf: 'pdf', markdown: 'doc', text: 'code', file: 'plain' };
export const kindIc = (kind) => h('span', { class: `fic fic-file fic-${KIND_IC[kind] || 'plain'}`, 'aria-hidden': 'true' });
const srcKey = (src) => (src.runId ? `out:${src.runId}:${src.name}` : `f:${src.dir}:${src.path}`);
// image thumbnails: the resolved src per file (the chat log is rebuilt on every change – no new load each time)
export const thumbs = new Map();
function thumbSrc(src) {
  const key = srcKey(src);
  if (thumbs.has(key)) return thumbs.get(key);
  let p;
  if (src.runId) p = window.ccs.outputPreview(src.runId, src.name).then((r) => (r?.ok && r.kind === 'image' && r.src) || null);
  else if (window.ccs.fileUrl) p = Promise.resolve(window.ccs.fileUrl(src.dir, src.path));
  else p = window.ccs.fileData(src.dir, src.path).then((r) => (r?.ok ? r.url : null));
  p = p.catch(() => null).then((s) => (thumbs.set(key, s), s));
  thumbs.set(key, p);
  return p;
}
/** An image thumbnail (the kind's icon until it loads, and when it cannot). */
export function thumbNode(src, alt, cls = 'thumb') {
  const box = h('span', { class: cls }, kindIc('image'));
  const put = (s) => s && fill(box, h('img', { src: s, alt, loading: 'lazy', onerror: () => fill(box, kindIc('image')) }));
  const s = thumbSrc(src);
  if (typeof s === 'string' || s === null) put(s);
  else s.then(put);
  return box;
}
export function openFileSrc(src, name) {
  if (!src.runId) return ctx.openFileTab(src.dir, src.path);
  return ctx.openFresh({ type: 'file', dir: src.dir || ctx.state.dir || '', path: name, out: { runId: src.runId, name: src.name }, title: name });
}
/** Download / Reveal of a source – the same actions as the preview tab. */
function srcActions(src) {
  const out = !!src.runId;
  const dl = out ? () => window.ccs.outputOpen(src.runId, src.name, 'save') : window.ccs.downloadFile && (() => window.ccs.downloadFile(src.dir, src.path));
  const reveal = !ctx.canReveal() ? null : out ? () => window.ccs.outputOpen(src.runId, src.name, 'reveal') : () => window.ccs.revealFile(src.dir, src.path);
  return { dl, reveal };
}
/**
 * The file tile: thumbnail / icon, name, "label · size"; click → the preview tab, ⬇ Download, Reveal in Finder
 * (desktop). f: { name, size, kind, label }; extra: more buttons (the Inbox's Mark seen).
 */
export function fileTile(src, f, { extra = null, warning = null } = {}) {
  const kind = f.kind && f.kind !== 'file' ? f.kind : fileKindOf(f.name);
  const { dl, reveal } = srcActions(src);
  return h(
    'div',
    { class: `ftile kind-${kind}`, 'data-file': f.name },
    h('button', { class: 'ftile-main', type: 'button', title: `Open ${f.name}`, onclick: () => openFileSrc(src, f.name) }, kind === 'image' ? thumbNode(src, f.name, 'ftile-thumb') : h('span', { class: 'ftile-thumb' }, kindIc(kind)), h('span', { class: 'ftile-txt' }, h('span', { class: 'ftile-name' }, f.name), h('span', { class: 'ftile-meta' }, [f.label, fmtSize(f.size)].filter(Boolean).join(' · ')))),
    h(
      'span',
      { class: 'ftile-acts' },
      dl ? h('button', { class: 'btn ghost tiny ftile-dl', type: 'button', title: 'Download', 'aria-label': `Download ${f.name}`, onclick: () => ctx.fileAction(dl) }, I('download')) : null,
      reveal ? h('button', { class: 'btn ghost tiny ftile-reveal', type: 'button', title: ctx.revealLabel(false), 'aria-label': 'Reveal', onclick: () => ctx.fileAction(reveal) }, I('external')) : null,
      extra,
    ),
    warning ? h('div', { class: 'hint warn ftile-warn' }, `${warning}`) : null,
  );
}
/** A delivered output: a file → the file tile; a text / json value → its text. */
export function outputTile(runId, o, { seen = null, dir = null } = {}) {
  if (o.file) return h('div', { class: 'out-tile', 'data-out': o.name }, fileTile({ runId, name: o.name, dir }, { name: o.file, size: o.size, label: `output "${o.name}"` }, { extra: seen, warning: o.warning }));
  return h(
    'div',
    { class: 'out-tile', 'data-out': o.name },
    h('div', { class: 'out-head' }, h('b', {}, o.name), h('span', { class: 'pill small muted' }, o.type || 'text')),
    h('pre', { class: 'out-text' }, String(o.value ?? '')),
    o.warning ? h('div', { class: 'hint warn' }, `${o.warning}`) : null,
    seen ? h('div', { class: 'out-btns' }, seen) : null,
  );
}

/** An Inbox action: the item's buttons disabled (inboxV.busy), the clicked one (data-act inbox:<key>:<which>) in progress (063). */
async function inboxAct(it, fn, which = 'act') {
  if (inboxV.busy.has(it.key)) return null;
  if (offline()) return void toast(OFFLINE_TEXT, 'warn');
  inboxV.busy.add(it.key);
  renderInbox();
  let r;
  try {
    r = await act(`inbox:${it.key}:${which}`, fn, { hold: 0 });
  } catch (e) {
    r = { ok: false, error: e.message };
  }
  inboxV.busy.delete(it.key);
  if (r && r.ok === false) toast(`✗ ${r.error || 'failed'}`, 'err');
  else if (r?.ok && ['act', 'deny', 'send'].includes(which)) ctx.learnAuto('inbox'); // 130
  inboxV.sig = null;
  await inboxPoll();
  ctx.refresh();
  return r;
}
const openRunOf = (it) => ctx.openTab({ type: 'run', dir: it.dir, runId: it.runId, title: it.automation || it.source?.title || 'Run', agent: it.source?.agent || 'claude' });
function inboxHead(it) {
  const src = it.type === 'approval' ? ` ${it.source?.title || 'chat'}` : ` ${it.automation || it.source?.title || 'automation'}`;
  return h(
    'div',
    { class: 'inbox-head' },
    h('span', { class: `pill ${it.type === 'output' ? 'ok' : it.type === 'missing_output' ? 'err' : 'warn'}` }, INBOX_TYPE[it.type] || it.type),
    h('span', { class: 'inbox-src' }, ctx.projAvatar(it.project, it.source?.agent || 'claude', { run: it.type !== 'approval' }), h('b', {}, it.project), ' · ', src),
    h('span', { class: 'spacer' }),
    h('span', { class: 'dim small', 'data-since': it.since || null }, it.since ? `${ctx.since(it.since)} ago` : ''),
  );
}
// ---------- 045: live sessions that wait for the user – an answer nobody has seen, a question with options ----------
const replyDrafts = new Map(); // item key → the reply typed so far (survives the Inbox's re-render)
const questionPicks = new Map(); // item key → the answers picked so far
const openSessionOf = (it) => ctx.openTab({ type: 'term', pty: it.source.pty, dir: it.dir, runId: it.source.runId || null, agent: it.source.agent || 'claude', title: it.source.title || 'Terminal' });
function sessionItemHead(it) {
  return h(
    'div',
    { class: 'inbox-head' },
    h('span', { class: 'pill warn' }, INBOX_TYPE[it.type] || it.type),
    h('span', { class: 'inbox-src' }, h('b', {}, it.project), ' · ', ctx.agentIcon(it.source?.agent || 'claude'), ` ${it.source?.title || 'Terminal'}`),
    h('span', { class: 'spacer' }),
    h('span', { class: 'dim small', 'data-since': it.since || null }, it.since ? `${ctx.since(it.since)} ago` : ''),
  );
}
const openSessionBtn = (it) => (it.source?.pty ? h('button', { class: 'btn ghost open-term', onclick: () => openSessionOf(it) }, I('terminal'), 'Open') : null);
const replySent = new Map(); // Inbox item → { text, mid } of the reply tried last
function waitingItem(it) {
  const busy = inboxV.busy.has(it.key);
  const who = ctx.AGENT_NAME[it.source?.agent] || 'Claude';
  const send = async () => {
    const text = replyDrafts.get(it.key) || '';
    if (!text.trim()) return toast('type a reply first', 'info');
    const was = replySent.get(it.key); // the same reply again keeps its id – typed once, also when only the answer got lost
    const mid = was?.text === text ? was.mid : window.zbMsgOut.newId();
    if (was && was.mid !== mid) ctx.replaceMsg(was.mid); // refused, then edited: this one replaces it
    replySent.set(it.key, { text, mid });
    const r = await inboxAct(it, () => window.ccs.ptyReply(it.source.pty, text, { mid, via: 'inbox' }), 'send');
    if (r && !r.ok && (r.offline || r.timeout)) ctx.reportMsg({ id: mid, text, kind: 'session', via: 'inbox', dir: it.dir, runId: it.source.runId || null, agent: it.source.agent || null, title: it.title || null, reason: r.error });
    if (r?.ok) {
      replySent.delete(it.key);
      replyDrafts.delete(it.key);
      toast(`↩ sent to ${who}`, 'ok');
    }
  };
  const ta = h('textarea', {
    class: 'inbox-reply-in',
    rows: 2,
    placeholder: `Reply to ${who}…`,
    'aria-label': `Reply to ${who}`,
    enterkeyhint: 'send',
    disabled: busy,
    oninput: (e) => replyDrafts.set(it.key, e.target.value),
    // Enter sends on a keyboard (Shift+Enter = a new line); on a touch screen Enter is a new line – the button sends
    onkeydown: (e) => e.key === 'Enter' && !e.shiftKey && !e.isComposing && !ctx.touchUI() && (e.preventDefault(), send()),
  });
  ta.value = replyDrafts.get(it.key) || '';
  return h(
    'div',
    { class: 'inbox-item glow-waiting type-waiting', 'data-key': it.key },
    sessionItemHead(it),
    h('div', { class: 'approval-head' }, it.type === 'unseen' ? `${who} finished – you have not looked yet` : `${who} finished and asks you`),
    it.text ? h('blockquote', { class: 'inbox-said' }, it.text) : null,
    h('div', { class: 'inbox-reply' }, ta, h('button', { class: 'btn primary reply-send', disabled: busy, 'data-act': `inbox:${it.key}:send`, title: 'Send to the session – like Send in Messages', onclick: send }, I('enter'), 'Send')),
    h('div', { class: 'approval-btns' }, h('span', { class: 'spacer' }), openSessionBtn(it)),
  );
}
function questionItem(it) {
  const q = it.question;
  const who = ctx.AGENT_NAME[it.source?.agent] || 'Hermes';
  let st = questionPicks.get(it.key);
  if (!st) questionPicks.set(it.key, (st = { answers: ctx.blankAnswers(q) }));
  const busy = inboxV.busy.has(it.key);
  const onSend = async () => {
    if (busy || st.sent) return;
    if (!ctx.questionReady(q, st.answers)) return toast('pick an answer for every question first', 'info');
    st.sent = true;
    // Claude's AskUserQuestion → its hook (termDecide with the answers); Hermes's clarify → keys to its PTY
    const r = await inboxAct(it, () => (it.termKey ? window.ccs.termDecide(it.termKey, it.requestId, { answers: st.answers }) : window.ccs.ptyAnswer(it.source.pty, q.id, st.answers)));
    if (!r?.ok) st.sent = false;
    else toast(`↩ answer sent to ${who}`, 'ok');
    inboxV.sig = null;
    renderInbox();
  };
  const el = h('div', { class: 'inbox-item glow-waiting type-question', 'data-key': it.key }, sessionItemHead(it));
  el.append(
    ctx.clarifyCard(q, st.answers, { sent: !!st.sent || busy, onSend, rerender: () => ((inboxV.sig = null), renderInbox()), root: () => $('inbox').querySelector(`[data-key="${CSS.escape(it.key)}"]`), who, note: 'Or open the session and answer in the terminal.' }),
    h('div', { class: 'approval-btns' }, h('span', { class: 'spacer' }), openSessionBtn(it)),
  );
  return el;
}
/** one card per signed-out agent (src/preflight.js) – what happens, how to sign in, Check again. */
function agentInboxItem(it) {
  const name = it.source?.title || ctx.AGENT_NAMES[it.agent] || it.agent;
  const busy = inboxV.busy.has(it.key);
  return h(
    'div',
    { class: 'inbox-item glow-waiting type-agent', 'data-key': it.key },
    h('div', { class: 'inbox-head' }, h('span', { class: 'pill err' }, INBOX_TYPE.agent), h('span', { class: 'inbox-src' }, ctx.agentIcon(it.agent), h('b', {}, ` ${name}`)), h('span', { class: 'spacer' }), h('span', { class: 'dim small', 'data-since': it.since || null }, it.since ? `${ctx.since(it.since)} ago` : '')),
    h('div', { class: 'inbox-q' }, `${name} is signed out for unattended runs – its automations do not start until you sign in again.`),
    h('div', { class: 'dim small' }, 'On this computer: Sign in. On a server without a browser: create a long-lived token once with the command below and give it to domek.sh’s environment.'),
    ctx.cmdBox('claude setup-token'),
    h(
      'div',
      { class: 'approval-btns' },
      h('span', { class: 'spacer' }),
      h('button', { class: 'btn ghost ag-check-again', type: 'button', disabled: busy, onclick: () => inboxAct(it, async () => (window.ccs.agentsCheck ? window.ccs.agentsCheck() : { ok: true }), 'check') }, busy ? 'Checking…' : 'Check again'),
      h('button', { class: 'btn primary ag-signin', type: 'button', onclick: () => ctx.agentsDlg() }, I('enter', 14), 'Sign in…'),
    ),
  );
}
function inboxItem(it) {
  if (it.type === 'agent') return agentInboxItem(it);
  if (it.type === 'approval') return approvalItem(it);
  if (it.type === 'waiting' || it.type === 'unseen') return waitingItem(it);
  if (it.type === 'question') return questionItem(it);
  const busy = inboxV.busy.has(it.key);
  const openRun = h('button', { class: 'btn ghost open-run', onclick: () => openRunOf(it) }, 'Open run');
  if (it.type === 'input') {
    return h(
      'div',
      { class: 'inbox-item glow-waiting type-input', 'data-key': it.key },
      inboxHead(it),
      h('div', { class: 'inbox-q' }, it.question),
      it.name ? h('div', { class: 'dim small' }, `input "${it.name}" · ${it.inputType || 'text'}${it.runStatus === 'waiting_input' ? ' · the run waits – your answer continues it' : ' · the run is waiting for it now'}`) : null,
      answerForm({ runId: it.runId, requestId: it.requestId, inputType: it.inputType, options: it.options }),
      h('div', { class: 'approval-btns' }, h('span', { class: 'spacer' }), openRun),
    );
  }
  if (it.type === 'paid_api') {
    // a run was stopped – billed to an API key / extra usage; Approve = "allowPaidApi": true for the project
    return h(
      'div',
      { class: 'inbox-item type-missing type-paid', 'data-key': it.key },
      inboxHead(it),
      h('div', { class: 'inbox-q' }, mark('error', h('b', {}, it.question))),
      h('div', { class: 'dim small' }, `The last run was billed to ${it.billing || 'paid API'} and was stopped. Approve lets this project's automations use paid API / extra usage; Deny keeps blocking them.`),
      h(
        'div',
        { class: 'approval-btns' },
        h('button', { class: 'btn primary paid-approve', disabled: busy, 'data-act': `inbox:${it.key}:approve`, onclick: () => inboxAct(it, async () => { const r = await window.ccs.paidApiDecide(it.dir, true); if (r?.ok) toast('paid API allowed for this project', 'ok'); return r; }, 'approve') }, I('check'), 'Approve'),
        h('button', { class: 'btn ghost paid-deny', disabled: busy, 'data-act': `inbox:${it.key}:deny`, onclick: () => inboxAct(it, () => window.ccs.paidApiDecide(it.dir, false), 'deny') }, 'Deny'),
        h('span', { class: 'spacer' }),
        openRun,
      ),
    );
  }
  if (it.type === 'missing_output') {
    return h(
      'div',
      { class: 'inbox-item type-missing', 'data-key': it.key },
      inboxHead(it),
      h('div', { class: 'inbox-q' }, mark('error', h('b', {}, it.name), ' was not delivered by this run')),
      h(
        'div',
        { class: 'approval-btns' },
        h('button', { class: 'btn primary run-again', disabled: busy || it.scheduleId == null, 'data-act': `inbox:${it.key}:again`, onclick: () => inboxAct(it, async () => { const r = await window.ccs.runNow(it.dir, it.scheduleId); if (r?.ok) { await window.ccs.dismissMissing(it.runId, it.name); toast('▶ started again', 'ok'); } return r; }, 'again') }, I('play'), 'Run again'),
        h('button', { class: 'btn ghost dismiss', disabled: busy, 'data-act': `inbox:${it.key}:dismiss`, onclick: () => inboxAct(it, () => window.ccs.dismissMissing(it.runId, it.name), 'dismiss') }, 'Dismiss'),
        h('span', { class: 'spacer' }),
        openRun,
      ),
    );
  }
  // a new output
  return h(
    'div',
    { class: 'inbox-item type-output', 'data-key': it.key },
    inboxHead(it),
    outputTile(it.runId, { name: it.name, type: it.outputType, file: it.file, size: it.size, value: it.value, warning: it.warning }, { dir: it.dir, seen: h('button', { class: 'btn ghost mark-seen', disabled: busy, 'data-act': `inbox:${it.key}:seen`, onclick: () => inboxAct(it, () => window.ccs.markOutputSeen(it.runId, it.name), 'seen') }, I('check'), 'Mark seen') }),
    h('div', { class: 'approval-btns' }, h('span', { class: 'spacer' }), openRun),
  );
}
// a run or a session started by an agent over the domek-control MCP server ({ by: "mcp", client, … })
const ORIGIN_LABEL = (o) => (o && o.by === 'mcp' ? `agent${o.client ? ` · ${o.client}` : ''}` : 'you');
export const originTitle = (o) => (o && o.by === 'mcp' ? `Started over MCP by an agent${o.client ? ` (${o.client})` : ''}${o.task ? ` – from a run of “${o.task}”` : ''}` : '');
export function originTag(o, cls = '') {
  return o && o.by === 'mcp' ? h('span', { class: `origin-tag ${cls}`, title: originTitle(o) }, I('robot', 12), ORIGIN_LABEL(o)) : null;
}
function approvalItem(it) {
  const busy = inboxV.busy.has(it.key);
  const who = ctx.AGENT_NAME[it.source?.agent] || 'Claude';
  const a = it.approval || {};
  const btn = (label, decision, cls, title) => h('button', { class: `btn ${cls}`, disabled: busy, title, 'data-act': `inbox:${it.key}:${decision}`, onclick: () => inboxDecide(it, decision) }, label);
  return h(
    'div',
    { class: `inbox-item glow-waiting type-${it.type}`, 'data-key': it.key },
    h(
      'div',
      { class: 'inbox-head' },
      h('span', { class: 'pill warn' }, INBOX_TYPE[it.type] || it.type),
      h('span', { class: 'inbox-src' }, h('b', {}, it.project), ' · ', ctx.agentIcon(it.source?.agent || 'claude'), ` ${it.source?.title || 'chat'}`),
      h('span', { class: 'spacer' }),
      h('span', { class: 'dim small', 'data-since': it.since || null }, it.since ? `${ctx.since(it.since)} ago` : ''),
    ),
    h('div', { class: 'approval-head' }, `${who} wants to use: `, h('b', {}, it.what)),
    a.detail ? h(a.file ? 'div' : 'pre', { class: a.file ? 'approval-file' : 'approval-cmd' }, a.detail) : null,
    a.extra ? h('pre', { class: 'approval-extra' }, a.extra) : null,
    // the run stopped at this call (no process waits) – Approve / Deny resumes it
    it.deferRun ? h('div', { class: 'dim small approval-note' }, 'The automation paused here and continues after your decision.') : null,
    h(
      'div',
      { class: 'approval-btns' },
      it.deferRun ? [btn('Approve', 'allow', 'primary', 'allow this once – the run continues'), btn('Deny', 'deny', 'danger', `${who} is told you refused – the run continues without it`)] : it.type === 'approval' ? [btn('Approve', 'allow', 'primary', 'allow this once'), btn('Deny', 'deny', 'danger', `${who} is told you refused`), btn('Always in this session', 'always', '', `allow ${a.tool || 'this'} for the rest of this ${it.termKey ? 'session' : 'chat'}`)] : null,
      h('span', { class: 'spacer' }),
      it.deferRun ? h('button', { class: 'btn ghost open-run', onclick: () => openRunOf(it) }, 'Open run') : null,
      it.chatId ? h('button', { class: 'btn ghost open-chat', onclick: () => ctx.openChat(it.dir, it.chatId) }, I('chat'), 'Open chat') : null,
      // a question of a live terminal – its session (Messages on the phone, Terminal on the Mac)
      it.termKey && it.source?.pty ? h('button', { class: 'btn ghost open-term', onclick: () => ctx.openTab({ type: 'term', pty: it.source.pty, dir: it.dir, runId: it.source.runId || null, agent: it.source.agent || 'claude', title: it.source.title || 'Terminal' }) }, I('terminal'), 'Open session') : null,
    ),
  );
}
async function dismissAllMissing(list) {
  if (offline()) return toast(OFFLINE_TEXT, 'warn');
  for (const it of list) {
    try {
      await window.ccs.dismissMissing?.(it.runId, it.name);
    } catch {}
  }
  toast(`Dismissed ${list.length} missing output${list.length === 1 ? '' : 's'}`, 'ok');
  await inboxPoll();
  ctx.refresh();
}
/**
 * The Automations card (the Overview of a project; 173 e2: also the Inbox's automations – the Assistant's folder,
 * home = true): the list with switches, ▶, the last runs, New automation. Every action goes to p.dir.
 */
export function automationsCard(p, { home = false } = {}) {
  const runsOf = (id) => p.runs.filter((r) => r.kind === 'run' && r.scheduleId === id);
  return h(
    'div',
    { class: `card automations${home ? ' home-automations' : ''}${p.schedules.length ? '' : ' is-empty'}`, 'data-patch': 'automations' },
    keep(h('div', { class: 'card-title' }, I('clock'), 'Automations', p.schedules.length ? h('span', { class: 'dim' }, ` ${p.schedules.length}`) : null, h('span', { class: 'spacer' }), h('button', { class: 'btn ghost', id: home ? 'newHomeTask' : 'newTask', title: home ? 'New automation in the Inbox' : 'New automation (n)', onclick: () => ctx.newMenu(p.dir) }, I('plus'), 'New automation')), 'title', p.dir),
    // 173 e2: the Assistant's domek.json changed outside domek.sh – nothing of it runs until approved
    home && p.pending ? h('div', { class: 'banner warn' }, h('b', {}, mark('warning', 'The Assistant\'s domek.json changed outside domek.sh')), h('div', { class: 'small dim' }, 'Its automations do not run until you approve what is in the file now.'), window.ccs.approveProject && p.pendingSig ? h('button', { type: 'button', class: 'btn ghost small', onclick: async () => { const r = await window.ccs.approveProject(p.dir, p.pendingSig); if (!r?.ok) toast(`✗ ${r?.error || 'not approved'}`, 'err'); inboxPoll(); } }, 'Approve') : null) : null,
    // 217: none yet – one sentence about what they do and examples that open the filled-in form
    p.schedules.length
      ? null
      : keep(automationsEmpty(p, { home }), 'empty', home, p.dir, !!p.configError, p.examples),
    p.schedules.map((s) => {
      const sel = !home && ctx.state.task === s.id;
      const runs = runsOf(s.id);
      const live = runs.some((r) => r.status === 'running');
      const st = s.state || {};
      const nextTxt = s.error ? '—' : st.status === 'paused' || !s.enabled ? 'paused' : s.nextLabel;
      const sw = h(
        'label',
        { class: `switch${s.error ? ' blocked' : ''}`, title: s.error ? 'It cannot run until its settings are fixed' : s.enabled ? 'On – click to pause' : st.status === 'paused' ? 'Paused after failures – click to resume' : 'Paused – click to turn on', onclick: (e) => e.stopPropagation() },
        h('input', { type: 'checkbox', checked: s.enabled, 'aria-label': `${s.name}: ${s.enabled ? 'on' : 'paused'}`, disabled: !!s.error && !s.prompt, onchange: () => ctx.toggle(s, { dir: p.dir }) }),
        h('span', { class: 'slider' }),
      );
      // 063 E (P3-10): the name opens the automation (edit); the rest of the row its window
      const name = h('div', { class: 'tname', title: s.name }, h('button', { type: 'button', class: 'tn-text', title: `${s.name}\nEdit this automation (e)`, onclick: (e) => (e.stopPropagation(), ctx.taskDialog(s.id, { dir: p.dir })) }, s.name));
      const metaTip = `${s.scheduleLabel}\nruns on ${ctx.runAgent(s.agent)[1]}\nmodel: ${s.model}${ctx.agentInfo(s.agent).bypassOnly ? '' : ` · permissions: ${s.permissionMode}`}${s.verify ? '' : '\nno verification'}`;
      const agent = h('span', { class: `t-agent agent-${s.agent}`, title: `runs on ${ctx.runAgent(s.agent)[1]}` }, I('robot', 12), ctx.runAgent(s.agent)[0]);
      const sep = () => h('span', { class: 'sep' }, '·');
      const acts = h(
        'div',
        { class: 'tacts', onclick: (e) => e.stopPropagation() },
        h('button', { class: 'btn ghost icon run-now', disabled: !!s.error || live, title: s.error ? 'It cannot run until its settings are fixed' : live ? 'Already running – the status line opens it' : 'Run it now, once (r)', 'aria-label': `Run ${s.name} now`, 'data-act': ctx.runKey(p.dir, s.id), onclick: () => ctx.runNow(s, p.dir) }, I('play', 14)),
        // 063 E (P2-3): Edit · Improve · Duplicate · Delete in one menu – nothing destructive on the row itself
        h('button', { class: 'btn ghost icon task-more', title: 'More – edit, duplicate, delete', 'aria-label': `More for ${s.name}`, 'aria-haspopup': 'menu', 'aria-expanded': 'false', 'data-menu-key': `task:${s.id}`, onclick: (e) => ctx.ctxMenu(e, ctx.taskMenuItems(s, p.dir), { below: true }) }, I('more')),
      );
      const kids = home ? homeRow() : flatRow();
      // 251: a project's Overview – one row: state · name · when · next · ▶ ⋯ · the switch; a second line only when the
      // state needs words (failed, a remark, waiting…). Its last runs are in its window (a click on the row).
      function flatRow() {
        const { glyph, line } = ctx.autoLine(s, p);
        const when = ctx.whenLabel(s);
        return [
          glyph,
          h('div', { class: 'tmain' }, h('div', { class: 'tline' }, name, h('div', { class: 'tmeta', title: metaTip }, h('span', { class: 'tm-when' }, when), ctx.otherAgent(s.agent) ? [sep(), agent] : null)), line),
          h('div', { class: `tnext${s.enabled && !s.error ? '' : ' dim'}` }, s.error || when !== s.scheduleLabel ? null : nextTxt === 'paused' ? 'paused' : `next ${nextTxt}`),
          acts,
          sw,
        ];
      }
      // 069 I (P1-2): the Inbox – name, "when" in words, one status line with the action that fits, the 14-run bar
      function homeRow() {
        return [
          sw,
          h('div', { class: 'tmain' }, name, h('div', { class: 'tmeta', title: metaTip }, h('span', {}, ctx.whenLabel(s)), sep(), agent, s.error || ctx.whenLabel(s) !== s.scheduleLabel ? null : h('span', { class: 'tm-next' }, sep(), `next ${nextTxt}`)), ctx.autoStatus(s, p)),
          h('div', { class: 'tnext' }, h('div', { class: 'lbl' }, 'next'), h('div', { class: s.enabled && !s.error ? 'accent' : 'dim' }, nextTxt)),
          ctx.miniHistory(runs, s, p.dir),
          acts,
        ];
      }
      // 151: kept by patchKids while it does not change – its glow goes on, a finger on it stays
      return withSig(h(
        'div',
        { class: `task st-${st.status || 'never'}${sel ? ' sel' : ''}${s.enabled ? '' : ' off'}${live ? ' glow-working' : ''}`, ...kbRow(`task:${s.id}`), 'aria-pressed': sel ? 'true' : 'false', 'data-task': s.id, title: 'Open – its state, stats and every run', onclick: () => ctx.openTaskView(s.id, p.dir), oncontextmenu: (e) => ctx.ctxMenu(e, ctx.taskMenuItems(s, p.dir)) },
        kids,
      ), p.dir, s, runs, sel);
    }),
    home && p.schedules.some((s) => s.state?.history?.length) ? keep(ctx.histLegend(), 'legend') : null,
  );
}
// ---------- 241: the top of the Inbox – the numbered list of what waits for you (the one place of decisions) ----------
// The open pings (an approval, a question, a session that asks), the finished sessions nobody has looked at (248: with them
// every session "waiting" in the left column is here) and the sessions left alone, one row per session, the
// same items in the same order as ⌘D – the newest first, 248 (briefing.js / decisions-model.js) and drawn as the phone's sheet draws them
// (brief-list.js). An Inbox item with an open ping is a row here and no card below; the rest (no ping yet, a dismissed
// ping, missing outputs, a signed-out agent…) keeps its card under the list.
const WORDS = ['No', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten'];
const itemOfRow = (it) => (it.ping?.key ? inboxV.items.find((x) => x.key === it.ping.key) : null);
/** What a row of the list cannot say in one sentence: the approval's command and "Always in this session". */
function rowDetail(it) {
  const x = itemOfRow(it);
  if (!x || x.type !== 'approval') return null;
  const a = x.approval || {};
  const busy = inboxV.busy.has(x.key);
  return {
    sig: [x.key, a.detail || '', a.extra || '', busy, !!x.deferRun],
    node: () =>
      h(
        'div',
        { class: 'ib-bf-detail' },
        a.detail ? h(a.file ? 'div' : 'pre', { class: a.file ? 'approval-file' : 'approval-cmd' }, a.detail) : null,
        a.extra ? h('pre', { class: 'approval-extra' }, a.extra) : null,
        x.deferRun ? h('div', { class: 'dim small approval-note' }, 'The automation paused here and continues after your decision.') : null,
        !x.deferRun && (x.termKey || x.chatId) ? h('button', { type: 'button', class: 'bf-a ib-bf-always', disabled: busy || offline(), title: `allow ${a.tool || 'this'} for the rest of this ${x.termKey ? 'session' : 'chat'}`, onclick: () => inboxDecide(x, 'always') }, 'Always in this session') : null,
      ),
  };
}
function inboxBriefList() {
  return (inboxV.list ||= briefList({ goTo: goToItem, changed: () => renderInboxBrief(), detail: rowDetail }));
}
/** The Inbox's rows: the list's, less the ones left to their card (a form the row cannot answer – coverage). */
const inboxRows = () => {
  if (!briefSupported() || !bf.loaded) return [];
  const { cardRows } = briefCoverage(inboxV.items);
  return briefItems().filter((it) => !cardRows.has(it.key));
};
function renderInboxBrief() {
  const sl = inboxV.slots;
  if (!sl) return;
  const list = inboxBriefList();
  const items = list.render(inboxRows()); // the rows drawn (248: a new one may wait while the list is held)
  const n = items.length;
  const notes = farNotes(); // 260: a computer that is away – what waited there, as of when
  sl.far.classList.toggle('hidden', !notes.length);
  if (sl.far.textContent !== notes.join('')) sl.far.replaceChildren(...notes.map((t) => h('p', {}, t)));
  sl.brief.classList.toggle('hidden', !n);
  if (!n) return;
  let p = inboxV.bfParts;
  if (!p || p.list !== list.el || list.el.parentNode !== sl.brief) {
    p = inboxV.bfParts = { head: h('h2', { class: 'bf-h ib-bf-h' }), list: list.el, start: list.watch(h('button', { type: 'button', class: 'btn primary bf-start' })) };
    sl.brief.replaceChildren(p.head, p.list, p.start);
  }
  p.head.textContent = n === 1 ? 'One thing waits for you.' : `${WORDS[n] || n} things wait for you. The newest is on top.`;
  p.start.textContent = `Start with ${items[0].project || 'the newest'}${items[0].far ? ` on ${items[0].far.computer}` : ''}`;
  p.start.title = 'Open the session at the top of the list – the newest one waiting for you';
  p.start.onclick = () => goToItem(items[0]);
}
onBrief((ev) => {
  if (ev.type === 'act' && ev.r && (ev.r.ok || ev.r.gone) && !briefItems().some((it) => it.key === ev.key)) (inboxV.list?.forget(ev.key), pilotV.list?.forget(ev.key), sideV.list?.forget(ev.key));
  renderSideBrief();
  if (ctx.tabs.active === 'inbox' && !$('inbox').classList.contains('hidden')) renderInbox();
  if (ctx.isPhone() && !$('allp').classList.contains('hidden')) renderAll(); // the phone's start: its Needs you
  else if (pilotV.list) pilotV.list.render(briefItems());
});
export function renderInbox() {
  const all = inboxItemsNow(inboxV.items);
  const { covered } = briefCoverage(all); // 241: rows of the list on top – no card below
  const items = newestFirst(all.filter((i) => !covered.has(i.key))); // 248: the newest first in each group of cards
  ctx.retitleTab(ctx.tabOf('inbox'), 'Inbox');
  const ZA = window.zbAssistant;
  const sig = JSON.stringify([inboxV.loaded, inboxV.error || '', items.map((i) => i.key), [...inboxV.busy], [...answerBusy], ZA?.inboxSig() || '']);
  const sl = inboxSlots();
  if (inboxV.hello && inboxV.hello.parentNode !== sl.hello) sl.hello.replaceChildren(inboxV.hello);
  renderInboxBrief();
  const rows = inboxRows();
  const briefN = rows.length;
  // the same count as the left column's (the server counts no new outputs – they are shown by their run)
  const total = inboxCount({ inbox: all.filter((i) => i.type !== 'output').length, drafts: ZA?.pendingCount() || 0, items: rows });
  ctx.renderNotDelivered(sl.nd, items.filter((i) => i.type === 'not_delivered')); // 214 e2: patched in place, its own part
  // 173 e2: the Inbox's automations – the same card as a project's Overview, patched in place (a switch keeps focus)
  if (ctx.state.home) {
    const card = automationsCard(ctx.state.home, { home: true });
    patchKids(sl.auto, [card]);
  }
  // 173: the timeline of every project under what needs you (it fetches by itself, at most once a minute)
  if (window.zbTimeline && window.ccs.journalTimelineAll) {
    const tl = window.zbTimeline.globalView();
    if (tl.parentNode !== sl.tl) sl.tl.replaceChildren(tl);
  }
  if ((sig + total + briefN === inboxV.sig || typingAnswer()) && sl.dyn.childElementCount) {
    for (const el of $('inbox').querySelectorAll('[data-since]')) el.textContent = `${ctx.since(el.dataset.since)} ago`;
    return;
  }
  inboxV.sig = sig + total + briefN;
  setTimeout(() => ctx.syncGlow($('inbox')), 0);
  fill(
    sl.top,
    h('div', { class: 'd-head' }, ctx.backBtn('inbox'), h('div', { class: 'd-title' }, 'Inbox', h('span', { class: 'dim' }, ` ${total}`)), h('button', { class: 'x', title: 'Close this tab (Cmd/Ctrl+W) – the Inbox stays in the left column', 'aria-label': 'Close the Inbox tab', onclick: () => ctx.closeTab('inbox') }, I('close'))),
    // 232 e2: the explanation is its own span – a phone with nothing waiting drops it (only "All messages" stays)
    h('div', { class: `dim small inbox-note${!inboxV.loaded || total ? '' : ' ib-none'}` }, h('span', { class: 'inbox-note-txt' }, 'Only what needs you, from all projects: sessions that ask you something or finished while you were away, approvals, questions of automation runs, sessions left alone, missing outputs, messages that did not arrive.'), window.ccs.messageLog ? [' ', h('button', { type: 'button', class: 'linkish ib-all-msgs', title: 'Every message sent to an agent in the last 30 days and what became of it', onclick: () => ctx.openMessageLog() }, 'All messages')] : null),
  );
  fill(
    sl.dyn,
    // 168 e2: the Assistant – pinned on top (also when nothing waits), then its drafts waiting for your OK
    // 175: "What next?" next to the card (a button cannot sit inside the card's button)
    ZA && window.ccs.assistantOpen ? h('div', { class: 'asst-pin-row' }, ZA.inboxCard(() => ctx.openAssistant()), ZA.whatNextButton?.()) : null,
    ZA?.inboxDrafts(),
    inboxV.error && !inboxV.loaded
      ? h('div', { class: 'banner err' }, mark('error', inboxV.error), h('button', { type: 'button', class: 'btn ghost small', onclick: () => ((inboxV.error = null), inboxPoll()) }, 'Retry'))
      : !inboxV.loaded
        ? skel(3)
        : items.length || ZA?.pendingCount() || briefN
          ? INBOX_GROUPS.map(([type, title]) => {
              const g = items.filter((i) => i.type === type);
              if (!g.length) return null;
              return h(
                'section',
                { class: `inbox-group group-${type}` },
                h(
                  'div',
                  { class: 'inbox-gtitle' },
                  title,
                  h('span', { class: 'dim' }, ` ${g.length}`),
                  type === 'missing_output' && g.length > 1 ? h('button', { type: 'button', class: 'btn ghost tiny inbox-bulk', onclick: () => dismissAllMissing(g) }, 'Dismiss all') : null,
                ),
                g.map(inboxItem),
              );
            })
          : // 173: compact – the timeline under it stays in view
            h('div', { class: 'card-empty inbox-empty compact' }, h('div', { class: 'ce-ic ok' }, I('check', 18)), h('div', { class: 'ce-body' }, h('div', { class: 'ce-title' }, 'You are all caught up'), h('div', { class: 'ce-text' }, 'When an agent asks you something, waits for an approval or an automation run needs input, it shows up here.'))),
  );
}

