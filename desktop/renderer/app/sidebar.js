// Header status bar, project sidebar, and left column live lists (Inbox, Active, Recent, auto-tabs).
import { ctx } from './ctx.js';
import { $, I, act, calmGone, calmLists, calmPill, calmRows, errShort, fill, h, kbRow, patchKids, stateMark, swatch, tilde, toast, withSig } from './helpers.js';

// ---------- header ----------
/** "Start in background" (035): the desktop app starts the daemon again (window.ccs.startDaemon – not in domek serve). */
async function startDaemonNow() {
  if (statusPop.busy) return;
  statusPop.busy = true;
  renderStatus();
  // the label stays (no width jump) – a spinner in place of the text says "in progress"
  const r = await act('daemon', () => window.ccs.startDaemon(), { hold: 0 });
  statusPop.busy = false;
  if (r?.ok) toast('Background service started – schedules keep running after you quit', 'ok');
  else toast(`Could not start it${r?.error ? `: ${r.error}` : ''} – run: domek daemon --background`, 'err');
  ctx.state.sig = null;
  ctx.refresh();
}
export const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
/**
 * The status lines of the schedules (035: plain sentences, the only warning carries its action). Built anew for every
 * place it is shown (056: the popover of the dot at Settings, Settings → Status) – a cloned node would lose its click handlers.
 */
function statusItems() {
  const s = ctx.state.snap;
  if (!s) return []; // 146: no snapshot yet
  const d = s.discovery || {};
  const where = ctx.state.web ? 'this server' : 'this window';
  const line = (tone, text, title) => h('span', { class: `chip ${tone}`, title }, h('i', { class: `dot${tone === 'run' ? ' pulse' : ''}` }), text);
  const items = [];
  if (ctx.state.web) items.push(line('ok', `Schedules run on the server (${ctx.state.web.host})`, `domek serve · pid ${ctx.state.web.pid} – they keep running when this page is closed`));
  else if (s.daemon.running) items.push(line('ok', 'Background service is on – schedules keep running after you quit', `domek daemon · pid ${s.daemon.pid}`));
  else
    items.push(
      h(
        'div',
        { class: 'stat-warn' },
        h('div', { class: 'sw-title' }, h('i', { class: 'dot' }), 'Schedules stop when you quit the app'),
        h('div', { class: 'sw-text' }, 'The background service (daemon) is not running, so automations only run while this window is open.'),
        window.ccs.startDaemon
          ? h('button', { type: 'button', class: 'btn primary small start-daemon', disabled: !!statusPop.busy, 'data-act': 'daemon', onclick: (e) => (e.stopPropagation(), startDaemonNow()) }, 'Start in background')
          : h('code', { class: 'sw-cmd' }, 'domek daemon --background'),
      ),
    );
  if (s.owned) items.push(line('muted', `${where[0].toUpperCase()}${where.slice(1)} runs the schedules of ${plural(s.owned, 'project')}`, null));
  if (s.others) items.push(line('muted', `${plural(s.others, 'project')} ${s.others === 1 ? 'is' : 'are'} run by ${ctx.state.web ? 'another domek.sh process (the background service or the app)' : 'the background service or another domek.sh window'}`, null));
  if (s.active) items.push(line('run', `Running now: ${s.active}`, null));
  if (d.running) items.push(line('run', 'Searching the disk for domek.json…', null));
  else if (!d.disabled && d.lastLabel) items.push(line('muted', `Last search for projects ${d.lastLabel}${d.added ? ` · ${d.added} new` : ''}`, null));
  return items;
}
/**
 * the one problem worth a line of its own (null = all is well): the schedules stop with the app (no daemon), or
 * the page lost its server (domek serve). Everything else is in the dot's popover and in Settings → Status.
 */
/** HH:MM, or "Mon 14:02" when it is not from today */
function clockOf(t) {
  const d = new Date(t);
  const hm = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  return d.toDateString() === new Date().toDateString() ? hm : `${d.toLocaleDateString([], { weekday: 'short' })} ${hm}`;
}
function statusWarn() {
  if (ctx.state.web && ctx.state.connLost) {
    // 153: "as of" = when the data on screen came from the server (kept on this device – also over a cold start)
    const t = window.ccs.offline?.asOf?.() || ctx.state.connLostAt;
    const at = t ? clockOf(t) : null;
    return { tone: 'err', text: at ? `Offline · as of ${at}` : 'Offline – reconnecting…', title: `No connection to the server – reconnecting. The schedules keep running there. What you see is from ${at || 'before'}; messages wait in a queue, other actions until the connection is back.`, offline: true, at };
  }
  if (!ctx.state.web && ctx.state.snap && !ctx.state.snap.daemon?.running) return { tone: 'warn', text: 'Schedules stop when you quit', title: 'The background service (daemon) is off – automations only run while this window is open', start: !!window.ccs.startDaemon };
  return null;
}
export function renderStatus() {
  const s = ctx.state.snap;
  // 146: no snapshot yet (the page started while the server was away) – a reconnect calls this before the first
  // refresh; it threw here and the "Connected again" refresh after it never ran
  if (!s) return;
  const d = s.discovery || {};
  // one discreet dot (green = schedules run, blue = something runs); 056: next to Settings at the bottom of the
  // left column (no bar of its own) – the details in a popover (wide) or Settings (phone)
  const w = statusWarn();
  const tone = w ? w.tone : s.active || d.running ? 'run' : 'ok';
  const short = w ? w.text : s.active ? `Running: ${s.active}` : ctx.state.web ? 'Schedules run on the server' : 'Background service on';
  const phone = ctx.isPhone();
  const dot = h(
    'button',
    {
      type: 'button',
      class: `stat-dot ${tone}`,
      title: `${short}${phone ? '' : ' – click for details'}`,
      'aria-label': `Status: ${short}`,
      'aria-haspopup': phone ? null : 'dialog',
      onclick: (e) => {
        e.stopPropagation();
        if (ctx.isPhone()) return (ctx.setDrawer(false), ctx.settingsDlg());
        if (statusPop.el) closeStatusPop(true);
        else openStatusPop();
      },
    },
    h('i', { class: `sd${s.active || d.running ? ' pulse' : ''}` }),
  );
  // the same dot stays (patchKids) – a rebuild every refresh restarted its pulse
  dot.dataset.keep = 'stat-dot';
  withSig(dot, phone);
  const hadFocus = document.activeElement === liveDot();
  patchKids($('sideStatus'), [dot]);
  if (hadFocus && document.activeElement !== liveDot()) liveDot()?.focus({ preventScroll: true }); // its colour changed: a new node
  liveDot()?.setAttribute('aria-expanded', statusPop.el ? 'true' : 'false'); // on the node itself – not a reason to rebuild it
  paintStatusPop();
  const start = (cls) => h('button', { type: 'button', class: `btn ghost small start-daemon ${cls}`, title: 'Start the background service (domek daemon) – automations keep running after you quit', disabled: !!statusPop.busy, 'data-act': 'daemon', onclick: (e) => (e.stopPropagation(), startDaemonNow()) }, 'Start in background');
  const retryConn = () => h('button', { type: 'button', class: 'btn ghost tiny reconnect-btn', onclick: (e) => (e.stopPropagation(), window.ccs.reconnectNow?.(), ctx.refresh()) }, 'Reconnect now');
  // wide: in the tab bar, right; phone: one line in the drawer above Settings (a tap opens Settings → Status)
  // an unchanged warning line stays the same node (patchKids + withSig), not rebuilt every refresh
  const kept = (el) => (el ? ((el.dataset.keep = 'stat-line'), withSig(el, w)) : null);
  // 151 e2: a page of domek serve says it is connected – "live" (quiet, the same dot as the stat-line) – in the tab bar
  // (wide) and in the phone's top bar, where "offline – reconnecting" shows too (a tap reconnects)
  const liveMark = (key) => (ctx.state.web && !w ? withSig(h('div', { class: 'stat-line conn-live', 'data-keep': key, title: 'Connected – changes show up as they happen' }, h('i', { class: 'sd' }), h('span', { class: 'sl-text' }, 'live'))) : null);
  patchKids($('tabNotice'), [kept(w ? h('div', { class: `stat-line ${w.tone}`, title: w.title }, h('i', { class: 'sd' }), h('span', { class: 'sl-text' }, w.text), w.offline && window.ccs.reconnectNow ? retryConn() : null, w.start ? start('top-start') : null) : null) || liveMark('conn-live')]);
  if ($('connMark'))
    patchKids($('connMark'), [
      ctx.state.web && w?.offline
        ? withSig(h('button', { type: 'button', class: 'stat-line err conn-off', 'data-keep': 'conn-off', title: w.title, onclick: () => (window.ccs.reconnectNow?.(), ctx.refresh()) }, h('i', { class: 'sd' }), h('span', { class: 'sl-text' }, w.text)), w)
        : liveMark('conn-live'),
    ]);
  patchKids($('sideWarn'), [kept(w ? h('button', { type: 'button', class: `stat-line ${w.tone}`, title: w.title, onclick: () => (w.offline && window.ccs.reconnectNow ? (window.ccs.reconnectNow(), ctx.refresh()) : (ctx.setDrawer(false), ctx.settingsDlg('sessions'))) }, h('i', { class: 'sd' }), h('span', { class: 'sl-text' }, w.offline ? `${w.text} · Tap to reconnect` : w.text), I('chevron-right', 12)) : null)]);
  // 153: inside a session's window (no top bar on the phone) the same words, as a quiet line over its messages
  for (const id of ['termMsgs', 'chatLog']) {
    const el = $(id);
    if (!el) continue;
    if (ctx.state.web && w?.offline) el.dataset.off = w.text;
    else delete el.dataset.off;
  }
  if (statusSec.box?.isConnected) fill(statusSec.box, statusItems());
}
/** Settings → Status – the full status (where the schedules run, how many projects, the last search). */
const statusSec = { box: null };
export function statusSettings() {
  statusSec.box = h('div', { class: 'stat-pop stat-list' }, statusItems());
  return h('div', { class: 'settings-sec status-settings' }, h('div', { class: 'set-title' }, 'Status'), statusSec.box, h('div', { class: 'set-sep' }));
}
// ----- the popover of the status dot (216): one node in <body> while open (el), like the ⋯ menus -----
const statusPop = { el: null, busy: false };
const liveDot = () => $('sideStatus').querySelector('.stat-dot');
function openStatusPop() {
  statusPop.el = h('div', { class: 'stat-pop side-pop', role: 'dialog', 'aria-label': 'Status', tabindex: '-1', onkeydown: statusPopTab });
  document.body.append(statusPop.el);
  renderStatus();
  statusPop.el?.focus({ preventScroll: true }); // it is the last thing in the page – Tab walks it from here
}
/** Closes it and takes its node away; refocus: the focus goes back to the dot. */
export function closeStatusPop(refocus = false) {
  if (!statusPop.el) return;
  statusPop.el.remove();
  statusPop.el = null;
  liveDot()?.setAttribute('aria-expanded', 'false');
  if (refocus) liveDot()?.focus({ preventScroll: true });
}
/** Tab past its last (Shift+Tab before its first) button: back to the dot. */
function statusPopTab(e) {
  if (e.key !== 'Tab') return;
  const list = [...statusPop.el.querySelectorAll('button:not(:disabled)')];
  const a = document.activeElement;
  if (e.shiftKey ? a !== statusPop.el && a !== list[0] : a !== list.at(-1)) return;
  e.preventDefault();
  closeStatusPop(true);
}
/** Fresh lines in the open popover (every refresh); the focus stays on the button it was on. */
function paintStatusPop() {
  const el = statusPop.el;
  if (!el) return;
  const a = document.activeElement;
  const on = a !== el && el.contains(a) ? (a.classList.contains('start-daemon') ? '.start-daemon:not(:disabled)' : '.stat-more') : null;
  fill(el, statusItems(), h('button', { type: 'button', class: 'linkish stat-more', onclick: () => (closeStatusPop(true), ctx.settingsDlg()) }, 'Settings'));
  if (on) (el.querySelector(on) || el.querySelector('.stat-more')).focus({ preventScroll: true });
  placeStatusPop();
}
/** Above the dot, from the left column's edge (the column can be narrower than it). The phone has no popover. */
function placeStatusPop() {
  if (!statusPop.el) return;
  const r = liveDot()?.getBoundingClientRect();
  if (ctx.isPhone() || !r?.width) return closeStatusPop();
  const bottom = Math.max(8, window.innerHeight - r.top + 8);
  statusPop.el.style.left = `${Math.max(8, $('sidebar').getBoundingClientRect().left + 8)}px`;
  statusPop.el.style.bottom = `${bottom}px`;
  statusPop.el.style.maxHeight = `${window.innerHeight - bottom - 8}px`;
}
window.addEventListener('resize', placeStatusPop);
// capture: also where the page stops its clicks; click too: a button beside it pressed with the keyboard
for (const ev of ['pointerdown', 'click']) document.addEventListener(ev, (e) => !e.target.closest?.('.side-pop, .stat-dot') && closeStatusPop(), true);
document.addEventListener(
  'keydown',
  (e) => {
    if (e.key !== 'Escape' || !statusPop.el) return;
    e.preventDefault();
    e.stopPropagation(); // only the popover closes, not the window under it
    closeStatusPop(true);
  },
  true,
);

/**
 * One state of a project's schedule (035) for the left column and the project's header – they never disagree, and
 * a project with nothing to run is never "active". Works on a sidebar row (counts, owner) and on the open project
 * (schedules[], isOwner, lock). key: none | off | on | other | stopped.
 */
const SCHED_BY = { daemon: 'the background service', serve: 'domek serve', app: 'the domek.sh app', tui: 'domek.sh in a terminal window' };
export function schedState(p) {
  const list = Array.isArray(p.schedules) ? p.schedules : null;
  const total = list ? list.length : p.schedules || 0;
  const enabled = list ? list.filter((s) => s.enabled && !s.error).length : p.enabled || 0;
  const own = list ? !!p.isOwner : p.owner === 'this';
  const mode = list ? (p.isOwner ? null : p.lock?.mode || null) : p.owner && p.owner !== 'this' ? p.owner : null;
  // who really runs it, in plain words (was "schedule on" also after Start in background, "run by another window")
  const by = (mode === 'app' && !ctx.state.web ? 'another domek.sh window' : SCHED_BY[mode]) || (ctx.state.web ? 'another domek.sh process' : 'another domek.sh window');
  if (!total) return { key: 'none', tone: 'muted', label: 'no automations', title: 'Nothing scheduled in this project yet' };
  if (!enabled) return { key: 'off', tone: 'muted', label: total === 1 ? 'automation off' : 'all automations off', title: 'Every automation of this project is switched off' };
  if (own) {
    if (ctx.state.web) return { key: 'on', tone: 'ok', label: 'runs in domek serve', title: 'domek serve on the Mac runs this schedule' };
    const bg = !!ctx.state.snap?.daemon?.running;
    return { key: 'on', tone: 'ok', label: 'runs in this window', title: bg ? 'This window runs the schedule now – when you quit, the background service takes over' : 'This window runs the schedule – it stops when you quit (Start in background keeps it running)' };
  }
  if (mode) return { key: 'other', tone: 'info', label: `runs in ${by}`, title: `${by[0].toUpperCase()}${by.slice(1)} runs this schedule${p.lock?.pid ? ` (pid ${p.lock.pid})` : ''}` };
  return { key: 'stopped', tone: 'warn', label: 'schedule not running', title: 'No process runs this schedule right now' };
}

// ---------- sidebar ----------
/** "in 25m" · "in 3h" · "Mon" – the next run of a project, short (050: the left column; the full time in the tooltip). */
function shortNext(iso, now = Date.now()) {
  const t = Date.parse(iso || '');
  if (!Number.isFinite(t)) return '';
  const m = Math.round((t - now) / 60000);
  if (m < 1) return 'now';
  if (m < 60) return `in ${m}m`;
  if (m < 24 * 60) return `in ${Math.round(m / 60)}h`;
  return new Date(t).toLocaleDateString([], { weekday: 'short' });
}
/** "12m" · "3h" · "2d" since an ISO time (050: Recent – finished, so not a running clock like since()). */
export function ago(iso, now = Date.now()) {
  const t = Date.parse(iso || '');
  if (!Number.isFinite(t)) return '';
  const m = Math.max(0, Math.round((now - t) / 60000));
  if (m < 60) return `${m}m`;
  if (m < 48 * 60) return `${Math.round(m / 60)}h`;
  return `${Math.round(m / 1440)}d`;
}
function togglePinProject(dir) {
  const cur = new Set(ctx.ux.getPref?.('pinnedProjects') || []);
  if (cur.has(dir)) cur.delete(dir);
  else cur.add(dir);
  ctx.ux.setPref?.('pinnedProjects', [...cur]);
  ctx.state.sig = null;
  renderSidebar();
}
/** Compact agent glyph for a nested session row inside its project (no redundant project square). */
function treeAgentPill(a) {
  const isRun = a.type === 'run';
  const ag = isRun ? 'run' : a.agent in ctx.AGENT_ICON ? a.agent : 'claude';
  const [ic, label] = isRun ? ['', 'Automation run'] : ctx.AGENT_ICON[ag];
  return h(
    'span',
    { class: `tree-ag agent-${ag}`, title: label, 'aria-hidden': 'true' },
    isRun ? I('clock', 10) : ic === '$' ? I('terminal', 10) : ic,
  );
}
/** The rows of the left column: Active and the sessions open in a terminal outside domek.sh (219, type 'ext'). */
const liveRows = (act) => [...(act?.active || []), ...(act?.external || [])];
const OUTSIDE_TIP = 'Open in a terminal outside domek.sh – read it here or take it over';
function isActiveSelected(a) {
  if (a.type === 'ext') return ctx.curTab().key === ctx.tabKey({ ...a, sid: a.sessionId });
  return ctx.curTab().key === ctx.tabKey({ ...a, id: a.runId }) || (a.type === 'run' && ctx.curTab().key === `run:${a.dir}:${a.runId}`);
}
function treeSessionRow(a, { showProject = false, asst = false, home = false, mixed = false } = {}) {
  const on = isActiveSelected(a);
  // 170 (asst): a conversation of the Assistant under the Inbox – it opens through openAssistant (its strip, its
  // drafts), no rename (renameSession takes projects only); 177: End like a project's session (the list holds open
  // conversations only – an ended one leaves it)
  const tg = a.runId && !asst && !home ? { dir: a.dir, ref: a.runId, title: ctx.plainTitle(a.title) } : null;
  const endOk = endable(a) && (!asst || a.open !== false);
  const r = ctx.renameBtn(tg, 'side-ren');
  const e = endOk ? endBtn(a) : null;
  const actsEl = r || e ? h('span', { class: 'row-acts' }, r, e) : null;
  const unread = ctx.unreadOf(a);
  const stLabel = window.zbCalm.sessState(a.state, { unread })?.label || a.state;
  // 160: one line – the dot says the state (151 colours); the word only where you are needed (waiting for you, no
  // terminal), the rest in the tooltip
  const showStateWord = a.state === 'waiting' || a.state === 'detached';
  // 185: a branch – indented under its parent (zbSideTree.nestBranches); without its parent in the list: "from: …"
  const depth = a.branchDepth || 0;
  const from = !depth && a.parent ? ctx.branchParentTitle(a) : '';
  const row = h(
    'div',
    {
      class: `side-row tree-sess st-${a.state}${on ? ' sel' : ''}${endOk ? ' has-end' : ''}${asst ? ' asst-sess' : ''}${home ? ' home-run' : ''}${asst && a.current ? ' asst-current' : ''}${depth ? ' tree-branch' : ''}${a.parent ? ' is-branch' : ''}`,
      ...(depth ? { style: `--bd:${depth}`, 'data-depth': String(depth) } : {}),
      ...kbRow(`tsess:${a.type}:${a.dir}:${a.runId || a.pty || a.title}`),
      'data-type': a.type,
      'data-state': a.state,
      ...(asst ? { 'data-chat': a.runId } : {}),
      title: asst ? `${ctx.plainTitle(a.title)}\nAssistant${a.agent ? ` · ${(ctx.AGENT_ICON[a.agent] || ctx.AGENT_ICON.claude)[1]}` : ''} · ${a.state === 'ended' ? 'ended – a message continues it' : stLabel}` : `${ctx.plainTitle(a.title)}\n${a.project} · ${TYPE_TXT[a.type] || a.type} · ${stLabel}`,
      onclick: () => (asst ? ctx.openAssistant({ chatId: a.runId }) : openActive(a)),
      ...ctx.holdToRename(tg, rowMenu(a, tg, endOk), () => sessMenuItems(a, tg, endOk)), // 183: right-click – Mark as unread · Rename · End
    },
    depth ? h('span', { class: 'tree-branch-mark', 'aria-hidden': 'true' }, '↳') : null,
    stateMark(a.state, { unread, dotOnly: true }),
    asst && !mixed ? h('span', { class: 'tree-ag agent-asst', title: 'Assistant', 'aria-hidden': 'true' }, I('sparkle', 10)) : treeAgentPill(a),
    h(
      'span',
      { class: 'tree-sess-main' },
      h('span', { class: 'tree-sess-title' }, ctx.plainTitle(a.title)),
      showProject || showStateWord || a.origin || from || a.type === 'ext'
        ? h(
            'span',
            { class: 'tree-sess-meta' },
            // 160: the short word – the title keeps its room ("waiting for you" whole in the tooltip)
            showStateWord ? h('span', { class: `st-txt ss ${window.zbCalm.sessState(a.state, { unread })?.cls || ''}` }, a.state === 'waiting' ? 'waiting' : stLabel) : null,
            showProject && a.project ? h('span', { class: 'tree-sess-proj' }, a.project) : null,
            from ? h('span', { class: 'tree-sess-from', title: `Branched from “${from}”` }, `from: ${from}`) : null,
            ctx.originTag(a.origin, 'small'),
            a.type === 'ext' ? h('span', { class: 'tree-sess-out', title: OUTSIDE_TIP }, I('external', 11)) : null,
          )
        : null,
    ),
    h('span', { class: 'side-time', 'data-since': sinceOf(a) }),
    actsEl,
  );
  return tickTimes(withSig(row, { ...a, lastAt: null }, on, showProject, unread));
}
/** 160: the arrow's place in a row without one – every icon and name of the left column in one line. */
const chevSlot = () => h('span', { class: 'tree-chev slot', 'aria-hidden': 'true' });
/** 160: a long project name cut in the middle (its end stays: "apkadoplano…dowania"); the whole name in the tooltip. */
function projNameParts(name) {
  const s = String(name || '');
  if (s.length <= 18) return [h('span', { class: 'pn-a' }, s)];
  return [h('span', { class: 'pn-a' }, s.slice(0, -6)), h('span', { class: 'pn-b' }, s.slice(-6))];
}
/**
 * 160: one sign at the right of a project row, the most important only: a broken folder / config > a session waiting
 * for you > something working > failed automation runs (7 days) > schedule not running > the next run. Warnings and
 * the rest – the row's tooltip.
 */
function projSignal({ bad, sub, urgent, working, en, stopped, next }) {
  if (bad) return h('span', { class: 'p-sig sig-bad', 'aria-label': sub }, I('error', 13));
  if (urgent) return h('span', { class: 'p-sig sig-wait', 'aria-label': `${urgent} waiting for you` }, h('i', { class: 'sig-dot' }), urgent > 1 ? String(urgent) : null);
  if (working) return h('span', { class: 'p-sig sig-run', 'aria-label': `${working} working` }, h('i', { class: 'run-dot' }));
  if (en) return h('span', { class: 'p-sig sig-err', 'aria-label': `${en} failed in the last 7 days` }, I('close', 11), String(en));
  if (stopped) return h('span', { class: 'p-sig sig-stop', 'aria-label': sub }, I('pause', 12));
  // the text is put in after the signature (tickTimes): "in 5m" → "in 4m" does not rebuild the row
  if (next) return h('span', { class: 'pnext', 'data-next': next });
  return null;
}
export function renderSidebar() {
  const ps = ctx.state.snap?.projects || [];
  $('pcount').textContent = ps.length ? String(ps.length) : '';
  $('projFilterWrap')?.classList.toggle('hidden', ctx.projCollapsed || ps.length < 6);
  $('projSec')?.classList.toggle('collapsed', ctx.projCollapsed);
  $('projToggle')?.setAttribute('aria-expanded', ctx.projCollapsed ? 'false' : 'true');
  if (!ps.length) {
    return fill(
      $('projects'),
      h(
        'div',
        { class: 'side-empty' },
        h('div', { class: 'dim' }, 'No projects yet.'),
        h('button', { type: 'button', class: 'btn ghost small side-add-cta', onclick: () => (ctx.setDrawer(false), ctx.addFolder()) }, I('plus', 14), 'Add project folder'),
      ),
    );
  }
  if (ctx.projCollapsed) return fill($('projects'));
  const pinned = new Set(ctx.ux.getPref?.('pinnedProjects') || []);
  const q = ctx.projFilterText.trim().toLowerCase();
  // the projects active in the last 7 days (+ the selected one, live / open sessions, the Inbox, ★…); the rest
  // under "Show more (N)" – a filter text searches all of them (desktop/renderer/project-split.js)
  // 172: alphabetical, the same order collapsed, expanded, filtered – a state change never moves a row
  const act = ctx.state.act;
  const seen = window.zbProjSplit?.seenFromActivity(act);
  // 188: projects with sessions under them (the same rows the tree draws: Active without the home ones) go on top
  const withSessions = new Set(liveRows(act).filter((a) => !a.home && a.dir).map((a) => a.dir));
  const ordered = window.zbProjSplit ? window.zbProjSplit.order(ps, { withSessions }) :[...ps].sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''), undefined, { sensitivity: 'base' }));
  const cut = window.zbProjSplit
    ? window.zbProjSplit.split(ordered, {
        now: Date.now(),
        selected: ctx.state.dir,
        live: new Set(liveRows(act).map((a) => a.dir).filter(Boolean)),
        inbox: new Set(act?.inboxDirs || []),
        pinned,
        seen,
        query: q,
        expanded: !!ctx.ux.getPref?.('projShowAll'),
      })
    : { list: ordered.filter((p) => !q || p.name.toLowerCase().includes(q) || p.dir.toLowerCase().includes(q)), more: 0, expanded: false };
  // 151 e2: the drawer scrolled – a project that just got busy does not jump to the top under the finger
  const projC = calmRows('side:projects', $('sidebar'), `${q}|${cut.expanded}|${[...pinned].join('|')}`, cut.list, (p) => p.dir);
  const list = projC.map((x) => x.item);
  const treeMode = ctx.isByProject();
  const tree = treeMode
    ? window.zbSideTree.groupByProject(liveRows(act).filter((a) => !a.home), {
        now: Date.now(),
        selected: ctx.state.dir,
        expandedMap: ctx.sideTreeOpen,
        visibleDirs: list.map((p) => p.dir),
      })
    : null;
  const moreRow = cut.more
    ? withSig(
        h(
          'div',
          {
            class: 'proj proj-more-row',
            ...kbRow('proj:more'),
            'aria-expanded': cut.expanded ? 'true' : 'false',
            title: cut.expanded ? 'Show only the projects active in the last 7 days' : 'Projects with no activity in the last 7 days',
            onclick: () => {
              ctx.ux.setPref?.('projShowAll', !cut.expanded);
              ctx.state.sig = null;
              renderSidebar();
            },
          },
          treeMode ? chevSlot() : null,
          h('span', { class: `sq more-sq${cut.expanded ? ' open' : ''}` }, I('chevron-down', 13)),
          h('span', { class: 'pmeta' }, h('span', { class: 'pname' }, cut.expanded ? 'Show less' : `Show more (${cut.more})`)),
        ),
      )
    : null;
  // every project at once – the start screen
  const allRow = withSig(
    h(
      'div',
      { class: `proj all-proj${ctx.tabs.active === 'all' ? ' sel' : ''}`, ...kbRow('proj:all'), title: 'Next runs, results and history of every project', onclick: () => (ctx.setDrawer(false), ctx.activateTab('all')) },
      treeMode ? chevSlot() : null,
      h('span', { class: 'sq all-sq' }, I('grid', 13)),
      h('span', { class: 'pmeta' }, h('span', { class: 'pname' }, 'All projects')),
    ),
    treeMode,
  );
  // render() runs every refresh while something runs – rows that did not change stay the same nodes (patchKids):
  // their run dot does not restart its pulse and the drawer scrolled by a finger is not rebuilt under it
  const orphanBlock =
    tree && tree.orphans.length
      ? h(
          'div',
          { class: 'tree-orphans', 'data-patch': 'tree:orphans' },
          h('div', { class: 'tree-subhead' }, 'Other active'),
          tree.orphans.map((a) => treeSessionRow(a, { showProject: true })),
        )
      : null;
  patchKids($('projects'), [
    q ? null : allRow,
    list.length
      ? list.map((p) => {
          const bad = !p.exists || p.configError;
          const wn = p.recent ? p.recent.warning : p.warning;
          const en = p.recent ? p.recent.error : p.error;
          const tally = [wn && `${wn} with warnings`, en && `${en} failed`].filter(Boolean).join(', ');
          const lp = p.lastProblem;
          // 160: what the counts said lives in the row's tooltip; the row shows one sign at most (projSignal)
          const runsTip = [p.active ? `${p.active} running now` : '', tally ? `Automation runs in the last 7 days: ${tally}` : '', lp ? `Latest – ${lp.name}${lp.startedAt ? ` (${ctx.relTime(lp.startedAt)})` : ''}: ${errShort(lp.summary) || (lp.status === 'error' ? 'failed' : 'finished with a warning')}` : ''].filter(Boolean).join('\n');
          if (p.pending) {
            return withSig(
              h(
                'div',
                { class: 'proj pending', ...kbRow(`proj:${p.dir}`), title: `${p.name}\n${p.dir}\nFound on disk – needs your approval`, onclick: () => ctx.approveDlg(p) },
                treeMode ? chevSlot() : null,
                h('span', { class: 'sq', bg: swatch(p.name) }, p.name.slice(0, 1).toUpperCase()),
                h('span', { class: 'pmeta' }, h('span', { class: 'pname' }, ...projNameParts(p.name))),
                h('span', { class: 'p-sig sig-approve', 'aria-label': 'Needs approval' }, I('warning', 13)),
              ),
              p,
              treeMode,
            );
          }
          const ss = schedState(p);
          const sub = !p.exists ? 'folder missing' : p.configError ? 'invalid config' : ss.key === 'stopped' ? ss.label : '';
          const next = !sub && (ss.key === 'on' || ss.key === 'other') && p.next ? shortNext(p.next) : '';
          const isPin = pinned.has(p.dir);
          const g = tree ? tree.byDir.get(p.dir) || null : null;
          const hasSessions = !!(g && g.items.length);
          const isExpanded = !!(g && g.expanded);
          const pill = hasSessions && !isExpanded ? window.zbSideTree.summaryPill(g) : null;
          const signal = projSignal({ bad, sub, urgent: g?.urgent || 0, working: (g?.working || 0) + (p.active || 0), en, stopped: ss.key === 'stopped', next: next ? p.next : '' });
          const toggleBtn =
            treeMode && hasSessions
              ? h(
                  'button',
                  {
                    type: 'button',
                    class: `tree-chev${isExpanded ? ' open' : ''}`,
                    title: isExpanded ? 'Collapse sessions' : `Expand ${g.items.length} session${g.items.length === 1 ? '' : 's'}`,
                    'aria-label': isExpanded ? `Collapse sessions of ${p.name}` : `Expand sessions of ${p.name}`,
                    'aria-expanded': isExpanded ? 'true' : 'false',
                    onclick: (e) => {
                      e.stopPropagation();
                      ctx.sideTreeOpen[p.dir] = !isExpanded;
                      renderSidebar();
                    },
                  },
                  I('chevron-down', 11),
                )
              : treeMode
                ? chevSlot()
                : null;
          const quickNewBtn = treeMode
            ? h(
                'button',
                {
                  type: 'button',
                  class: 'btn ghost tiny tree-add-btn',
                  title: `New session in ${p.name}`,
                  'aria-label': `New session in ${p.name}`,
                  onclick: (e) => {
                    e.stopPropagation();
                    ctx.selectProject(p.dir);
                    ctx.sessionDlg();
                  },
                },
                I('plus', 12),
              )
            : null;
          const row = h(
            'div',
            {
              class: `proj${isPin ? ' pinned' : ''}${bad ? ' is-bad' : ''}${p.dir === ctx.state.dir && ctx.sideProjSel() ? ' sel' : ''}${hasSessions ? ' has-tree' : ''}${isExpanded ? ' tree-open' : ''}`,
              ...kbRow(`proj:${p.dir}`),
              'data-dir': p.dir,
              title: [
                p.name,
                p.dir,
                sub ? `⚠ ${sub}` : '',
                ss.title,
                p.nextLabel && (ss.key === 'on' || ss.key === 'other') ? `Next run: ${p.nextLabel}` : '',
                pill ? `Sessions: ${pill.text}${g.items.length > 1 ? ` (${g.items.length} in all)` : ''}` : '',
                runsTip,
                'Right-click to pin',
              ]
                .filter(Boolean)
                .join('\n'),
              onclick: () => ctx.selectProject(p.dir),
              oncontextmenu: (ev) =>
                ctx.ctxMenu(ev, [
                  [menuItem(isPin ? 'Unpin project' : 'Pin project to top'), () => togglePinProject(p.dir)],
                  [menuItem('New session…'), () => (ctx.selectProject(p.dir), ctx.sessionDlg())],
                  [menuItem('Remove from domek.sh…', 'Files stay on disk'), () => ctx.hideProjectDlg(p)],
                ]),
            },
            toggleBtn,
            h('span', { class: 'sq', bg: swatch(p.name) }, p.name.slice(0, 1).toUpperCase()),
            h(
              'span',
              { class: 'pmeta' },
              h(
                'span',
                { class: 'pname' },
                isPin ? h('span', { class: 'pin-dot', title: 'Pinned' }, '★ ') : null,
                ...projNameParts(p.name),
                // 160: a folded project's sessions – a quiet number by its name (what they do: the sign / the tooltip)
                pill ? h('span', { class: 'p-n', 'aria-label': `${g.items.length} session${g.items.length === 1 ? '' : 's'}: ${pill.text}` }, String(g.items.length)) : null,
              ),
            ),
            signal,
            quickNewBtn,
          );
          if (!treeMode) return tickTimes(withSig(row, p, isPin));
          const signedRow = tickTimes(withSig(row, p, isPin, isExpanded, pill));
          if (!isExpanded || !hasSessions) return calmLists.delete(`side:tree:${p.dir}`), signedRow; // opened again: its rows as they are

          // 164: every open session of the project, in its fixed order (newest started on top) – no "older idle" fold
          return [
            signedRow,
            h(
              'div',
              { class: 'proj-tree-kids', 'data-patch': `tree:${p.dir}` },
              calmRows(`side:tree:${p.dir}`, $('sidebar'), '', g.items, (a) => `${a.type}:${a.runId || a.pty || a.title}`).map((x) => calmGone(treeSessionRow(x.item), x.gone)),
            ),
          ];
        })
      : h('div', { class: 'side-empty dim' }, 'No matching projects'),
    orphanBlock,
    moreRow,
  ]);
  calmPill($('sidebar'));
}

/** The project's rarely used actions behind "⋯" (035: they were two unexplained buttons, "Command…" and "Hide"). */
/** A "⋯" menu item: its name (+ key) and one line of what it does. */
export const menuItem = (title, sub, key) => h('span', { class: 'mi' }, h('span', { class: 'mi-title' }, title, key ? h('kbd', {}, key) : null), sub ? h('span', { class: 'mi-sub' }, sub) : null);
/** 063 E: the "⋯" menu of an automation row (and its right click) – the keys act on the selected one, as before. */
export function taskMenuItems(s, dir = ctx.state.dir) {
  // 173 e2: the Inbox's automations – no Improve (a session in a project) and no Duplicate (into a project)
  const home = !!ctx.projOf(dir)?.home;
  return [
    [menuItem('Edit…', 'Name, schedule, prompt, agent', 'e'), () => ctx.taskDialog(s.id, { dir })],
    ...(home
      ? []
      : [
          [menuItem('Improve with Claude…', 'A session that reads its recent runs and errors', 'i'), () => ctx.improveTask(s)],
          [menuItem('Duplicate…', 'A disabled copy, here or in another project', 'D'), () => ctx.taskDialog(s.id, { clone: true })],
        ]),
    [h('span', { class: 'mi danger' }, h('span', { class: 'mi-title' }, 'Delete…', h('kbd', {}, 'd')), h('span', { class: 'mi-sub' }, 'From domek.json – its history stays')), () => ctx.deleteTaskDlg(s, dir)],
  ];
}
export function projMoreBtn(p) {
  const item = menuItem;
  return h(
    'button',
    {
      class: 'btn ghost icon proj-more',
      title: 'Project actions',
      'aria-label': 'Project actions',
      'aria-haspopup': 'menu',
      onclick: (e) =>
        ctx.ctxMenu(e, [
          [item('Project settings…', `Runs use “${p.command}” · where automations are kept`, 'c'), () => ctx.projectDialog({ edit: true, dir: p.dir, command: p.command })],
          // 169: the project's Timeline – the lower part of the Overview: scrolls to it
          ...(window.zbTimeline ? [[item('Timeline', 'Scroll to what happened here – conversations, runs and commits, day by day'), () => ctx.openTimeline(p.dir)]] : []),
          ...ctx.prMenuItems(p, item), // 220
          // the main agent – check domek, Apply and Discuss run on it
          ...ctx.mainAgentItems(p, item),
          // the project folder in Finder (desktop, and the web page on the server machine)
          ...(ctx.canReveal() ? [[item(ctx.revealLabel(true), tilde(p.dir)), () => ctx.fileAction(window.ccs.revealFile, p.dir, '')]] : []),
          // what each agent sees here (read only)
          ...(window.ccs.contextStatus ? [[item('Agent context', 'What Claude, Hermes and agy see here – instructions, skills, MCP'), () => ctx.openContext(p.dir)]] : []),
          [item('Remove from domek.sh…', 'Stops its schedule; files stay on disk', 'x'), () => ctx.hideProjectDlg(p)],
        ]),
    },
    I('more'),
  );
}

// ---------- the left column: Inbox · Active · Recent (021) ----------
/**
 * The clock of an Active row. 141: a live terminal now carries lastAt (its last output) – while it works that moves
 * every few seconds and is not in the row's signature, so a kept row would show a frozen value: a working terminal
 * shows its age since start; idle / waiting / asleep ones show the time since their last activity.
 */
export function sinceOf(a) {
  return (a.type === 'term' && a.state === 'working' ? a.startedAt : a.lastAt || a.startedAt) || null;
}
// 151 e2: the words of zbCalm.sessState – one state of a session everywhere (idle / open = its turn is done)
export const STATE_TXT = { working: 'working', waiting: 'waiting for you', idle: 'done', open: 'done', sleeping: 'sleeping', detached: 'no terminal', elsewhere: 'in another window' };
// a sleeping session (no process; it resumes by itself) – the tooltip of its state
export const SLEEP_TIP = 'Asleep to save memory – it resumes where it was when you open it or send a message.';
const TYPE_TXT = { chat: 'chat', term: 'terminal', run: 'run', session: 'session', ext: 'open in a terminal outside domek.sh' };
/** End from a row of Active / Recent (031): an open chat (End session + summary) or a live terminal. */
const endable = (a) => (a.type === 'chat' && (a.open || a.state)) || (a.type === 'term' && a.pty);
/** 166: the pty:exit of a terminal (End session waits for it) – resolves with its info, or null after ms. */
export const exitWaiters = new Map();
/** PTY ids currently being ended by the user (so onPtyExit knows not to treat non-zero exit/signal as an error). */
export const userEndingPtys = new Set();
const endingPtys = new Set();
const endingChats = new Set();
function startPtyExitWait(id, ms) {
  let done;
  let timer;
  const promise = new Promise((ok) => {
    done = (v) => {
      clearTimeout(timer);
      ok(v);
    };
    timer = setTimeout(() => {
      exitWaiters.set(id, (exitWaiters.get(id) || []).filter((f) => f !== done));
      ok(null);
    }, ms);
    exitWaiters.set(id, [...(exitWaiters.get(id) || []), done]);
  });
  const cancel = () => {
    clearTimeout(timer);
    exitWaiters.set(id, (exitWaiters.get(id) || []).filter((f) => f !== done));
  };
  return { promise, cancel };
}
/**
 * Ends a terminal PTY (attaching with from=0 first if not locally attached so sleeping/unopened PTYs end reliably
 * without waking — 166), waits for pty:exit, closes its tab without creating a ghost run tab, and shows a toast.
 */
export async function endPtySession({ pty, dir = null, runId = null, agent = null, title = null, silent = false }) {
  if (!pty || endingPtys.has(pty)) return false;
  endingPtys.add(pty);
  userEndingPtys.add(pty);
  const key = `term:${pty}`;
  const inst = ctx.terms.get(pty);
  const tab = ctx.tabOf(key);
  dir ||= tab?.dir || inst?.dir || null;
  runId ||= tab?.runId || inst?.runId || null;
  agent ||= tab?.agent || inst?.agent || 'claude';
  title ||= tab?.title || inst?.head?.title || null;
  const waiter = startPtyExitWait(pty, 9000);
  try {
    if (!inst || inst.ended) {
      let r;
      try {
        r = await window.ccs.ptyAttach(pty, { cols: 100, rows: 30 }, 0);
      } catch (e) {
        r = { ok: false, error: e.message };
      }
      if (!r?.ok) {
        waiter.cancel();
        if (ctx.tabOf(key)) ctx.detachTab(key, { record: false });
        else ctx.disposeTerm(pty, { kill: false });
        if (!silent) toast('✗ this terminal has already ended', 'err');
        ctx.refresh();
        return false;
      }
      dir ||= r.dir || null;
      runId ||= r.runId || null;
      agent ||= r.agent || 'claude';
      title ||= r.title || null;
    }
    window.ccs.ptyKill(pty);
    const info = await waiter.promise;
    if (info && !info.lost) {
      const asst = !!window.zbAssistant?.isDir(dir); // 223: it comes back from the Inbox, not from a project's history
      const closedEntry = dir && runId && !asst ? { type: 'run', dir, runId, title, agent } : null;
      if (ctx.tabOf(key)) ctx.detachTab(key, { record: !!closedEntry, closedEntry });
      else ctx.disposeTerm(pty, { kill: false });
      if (!silent) {
        if (agent === 'shell') toast('✓ shell ended', 'ok');
        else toast(runId && !asst ? '✓ session ended – Continue from history' : '✓ session ended', 'ok');
      }
      ctx.refresh();
      return true;
    }
    if (!silent) toast('✗ the session did not end – try End session again', 'err');
    ctx.refresh();
    return false;
  } finally {
    endingPtys.delete(pty);
    userEndingPtys.delete(pty);
  }
}
/** Ends a chat session (project chat or Assistant) and closes its tab via afterChatEnd. */
export async function endChatSession({ dir, id, silent = false }) {
  if (!dir || !id) return false;
  const k = `${dir}\n${id}`;
  if (endingChats.has(k)) return false;
  endingChats.add(k);
  try {
    const r = await window.ccs.chatEnd(dir, id);
    ctx.afterChatEnd(dir, id, r, { silent });
    return !!r?.ok;
  } finally {
    endingChats.delete(k);
  }
}
export function endRow(a) {
  if (!a) return false;
  if (a.type === 'term' || a.type === 'chat') {
    return ctx.endSessionTarget(a, { ask: true });
  }
  return false;
}
const endBtn = (a) => (endable(a) ? h('button', { class: 'btn ghost tiny end-btn', title: a.type === 'term' && a.agent === 'shell' ? 'End shell' : 'End session', 'aria-label': a.type === 'term' && a.agent === 'shell' ? 'End shell' : 'End session', onclick: (e) => (e.stopPropagation(), endRow(a)) }, I('close', 14)) : null);
/**
 * Phone: holding a row opens its menu (183: Mark as unread / read · Rename · End session) – a row with nothing but a
 * name renames at once.
 */
function rowMenu(a, tg, endOk = endable(a)) {
  const mark = ctx.canMarkUnread(a);
  const br = ctx.branchTarget(a); // 185
  if (!endOk && !mark && !br) return tg ? () => ctx.renameDlg(tg) : null;
  return () => {
    const marked = ctx.isMarkedUnread(a);
    ctx.openModal(
      ctx.dialogBox(
        a.title,
        h(
          'div',
          { class: 'row-menu' },
          mark ? h('button', { class: 'btn mark-unread', onclick: () => (ctx.closeModal(), ctx.setMarkedUnread(a, !marked)) }, I(marked ? 'check' : 'dot'), marked ? 'Mark as read' : 'Mark as unread') : null,
          br ? h('button', { class: 'btn branch-sess', onclick: () => (ctx.closeModal(), ctx.branchSession(br)) }, I('branch'), 'Branch') : null,
          tg ? h('button', { class: 'btn', onclick: () => (ctx.closeModal(), ctx.renameDlg(tg)) }, I('edit'), 'Rename') : null,
          endOk ? h('button', { class: 'btn danger', onclick: () => (ctx.closeModal(), endRow(a)) }, I('close'), 'End session') : null,
        ),
        null,
        'small',
      ),
    );
  };
}
/** 183: a session row's right-click menu (desktop) – the same as the phone's hold. */
function sessMenuItems(a, tg, endOk = endable(a)) {
  return [ctx.markUnreadItem(a), ctx.branchItem(a), tg ? [menuItem('Rename…'), () => ctx.renameDlg(tg)] : null, endOk ? [menuItem('End session'), () => endRow(a)] : null].filter(Boolean);
}
/** The tab of an Active item (141: the same for a click and an automatic tab – one key). */
export function tabForActive(a) {
  if (a.type === 'chat') return { type: 'chat', dir: a.dir, id: a.runId };
  if (a.type === 'term') return { type: 'term', pty: a.pty, dir: a.dir, runId: a.runId, agent: a.agent, title: a.title };
  return { type: 'run', dir: a.dir, runId: a.runId, title: a.title, agent: a.agent };
}
export function openActive(a) {
  if (a.type === 'ext') return ctx.openExternal(a.dir, { agent: a.agent, sessionId: a.sessionId, name: a.title });
  return ctx.openTab(tabForActive(a));
}
/**
 * 039 e3: "Continue: <the last session>" on top of the phone's list (zbSideTree.continuePick) – one tap opens it the way
 * its row in Active does (an asleep terminal wakes with --resume behind the same window, 064); an ended one opens its
 * entry (Continue there). Two places with the same card: the phone's start screen (All projects – allContinueEl, kept
 * across its re-renders) and the Projects screen / drawer (#continueSec). Hidden on a desktop and when there is
 * nothing to continue.
 */
export const allContinueEl = h('div', { class: 'all-continue hidden', 'aria-label': 'Continue the last session' });
function renderContinue(pick) {
  for (const el of [$('continueSec'), allContinueEl]) {
    if (!el) continue;
    el.classList.toggle('hidden', !pick);
    fill(el, pick ? continueCard(pick) : null);
  }
}
function continueCard(pick) {
  const a = pick.item;
  const live = pick.from === 'active';
  const go = () => {
    ctx.setDrawer(false);
    if (live) return openActive(a);
    if (a.type === 'chat') return ctx.openChat(a.dir, a.runId);
    ctx.openTab({ type: 'run', dir: a.dir, runId: a.runId, title: a.title, agent: a.agent });
  };
  const st = live ? STATE_TXT[a.state] || a.state : a.open ? 'idle chat' : 'ended';
  const tip = live && a.state === 'sleeping' ? SLEEP_TIP : live ? 'Open it where it is' : a.type === 'chat' ? 'A message continues it' : 'Its entry – Continue starts it again where it ended';
  return h(
    'button',
    { type: 'button', class: `side-row act-row cont-row st-${live ? a.state : 'ended'}`, title: `${ctx.plainTitle(a.title)}\n${a.project} · ${tip}`, onclick: go },
    ctx.projAvatar(a.project, a.agent),
    h('span', { class: 'side-main' }, h('span', { class: 'cont-kicker' }, 'Continue'), h('span', { class: 'side-name' }, ctx.plainTitle(a.title)), h('span', { class: 'side-sub' }, live ? stateMark(a.state, { unread: ctx.unreadOf(a) }) : h('span', { class: 'st-txt' }, st), h('span', { class: 'st-proj' }, a.project))),
    I('chevron-right', 16),
  );
}
// a session that works, needs you or was used in the last 2 h gets its tab by itself – at the end of the bar,
// never activated (no focus taken). A tab closed by × stays closed until its session turns working / waiting anew:
// { tab key: its heat when closed / last seen } in localStorage, so it outlives a reload.
const DISMISSED_KEY = 'zb.tabs.dismissed';
export const tabDismissed = (() => {
  try {
    const v = JSON.parse(localStorage.getItem(DISMISSED_KEY) || 'null');
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
})();
function saveDismissed() {
  if (ctx.state.screenshot) return;
  try {
    localStorage.setItem(DISMISSED_KEY, JSON.stringify(tabDismissed));
  } catch {}
}
/** Replaces the remembered × map (same object – the closures keep it). */
export function setDismissed(next) {
  if (JSON.stringify(next) === JSON.stringify(tabDismissed)) return;
  for (const k of Object.keys(tabDismissed)) delete tabDismissed[k];
  Object.assign(tabDismissed, next);
  saveDismissed();
}
/** The Active item a tab shows (by its tab key), or the Assistant's open chat item, or null. */
export function activeOfTab(t) {
  if (!t) return null;
  const k = t.key || window.zbSideTree.tabKeyOf(t);
  const hit = k ? (ctx.state.act?.active || []).find((x) => window.zbSideTree.tabKeyOf(x) === k) : null;
  if (hit) return hit;
  if ((t.type === 'chat' || t.type === 'term') && window.zbAssistant?.isDir(t.dir)) {
    const id = t.type === 'term' ? t.runId : t.id || t.runId;
    return (ctx.state.act?.assistant?.chats || []).find((x) => x.runId === id && x.open !== false) || null;
  }
  return null;
}
/**
 * "Keep in background" of a session's tab: remembered with the session's heat now and the time of the hide (186) –
 * under "<dir>\n<runId>" when known, so the same session under a new pty or as a "session" row stays hidden until new
 * activity (zbSideTree.dismissEntry).
 */
export function dismissTab(t) {
  if (!t || !['term', 'chat', 'run'].includes(t.type)) return;
  const T = window.zbSideTree;
  const a = activeOfTab(t);
  setDismissed({ ...T.undismiss(tabDismissed, t, a), ...T.dismissEntry(a || t, Date.now()) });
}
/** After a fresh Active list (never on a phone – it has no tab bar). */
export function syncAutoTabs() {
  if (ctx.isPhone() || ctx.state.screenshot || !ctx.state.act) return;
  const T = window.zbSideTree;
  const auto = ctx.tabs.list.filter((t) => t.auto && t.key !== ctx.tabs.active).map((t) => t.key);
  const r = T.autoTabs(ctx.state.act.active, { open: ctx.tabs.list.map((t) => t.key), auto, dismissed: tabDismissed });
  setDismissed(r.dismissed);
  // an automatic tab nobody opened leaves with its session – quietly, not as a ×
  if (r.drop.length) {
    for (const k of r.drop) ctx.detachTab(k, { record: false, endEmpty: false });
  }
  for (const a of r.add) ctx.openTab(tabForActive(a), { activate: false, auto: true });
}
/**
 * The running clocks of the left column ("3m", "2h", "in 5m") from their data-since / data-ago / data-next. 084: rows
 * are built with these empty and filled here after withSig – a clock moving on does not change a row's signature, so
 * patchKids keeps the row. Returns root.
 */
export function tickTimes(root) {
  // 151: runs every second now – a write only when the text moves (no mutation, no layout for nothing)
  const put = (el, t) => el.textContent !== t && (el.textContent = t);
  for (const el of root.querySelectorAll('[data-since]')) put(el, ctx.since(el.dataset.since));
  for (const el of root.querySelectorAll('[data-ago]')) put(el, ago(el.dataset.ago));
  for (const el of root.querySelectorAll('[data-next]')) put(el, shortNext(el.dataset.next));
  // 151: "5 min ago" in the Overview / All projects rows – the same way, so the minute passing rebuilds nothing
  for (const el of root.querySelectorAll('[data-rel]')) {
    const t = ctx.relTime(el.dataset.rel) || el.dataset.relAlt || '';
    if (el.textContent !== t) el.textContent = t;
  }
  return root;
}
export function renderLive() {
  const act = ctx.state.act;
  if (ctx.term.id && !$('term').classList.contains('hidden')) ctx.paintTermState(); // working / waiting for you / idle
  ctx.paintHop(); // 221: ‹ 2/5 › in the head of a session (phone)
  const n = ctx.inboxTotal();
  const inboxOn = ctx.inboxScope(); // 182: also while one of the Assistant's conversations is shown
  ctx.updateTitle();
  // on a phone the left column is a drawer: its ☰ button carries the Inbox counter
  if ($('menuBtn')) $('menuBtn').dataset.count = n ? String(n) : '';
  // nothing but the elapsed times changed: only those move (a rebuild restarts the glow, can swallow a click)
  const treeMode = ctx.isByProject();
  const T = window.zbSideTree;
  // 039 e3: the phone's "Continue" row – which session it points at moves with lastAt, so it is part of the signature
  const cont = ctx.isPhone() && !ctx.state.screenshot && T?.continuePick ? T.continuePick(act?.active, act?.recent) : null;
  // 170: the Assistant's conversations under the Inbox (like a project's sessions; the arrow folds them)
  const asst = window.ccs.assistantOpen && window.zbAssistant ? act?.assistant || null : null;
  const { runs: homeRuns, chats } = T.homeRows(act);
  const aChats = asst ? chats : [];
  // 174: runs of the Inbox's automations in progress / waiting – under the Inbox too (not in the flat list / tree)
  const kidsN = aChats.length + homeRuns.length;
  const asstShown = !ctx.ux.getPref?.('asstSideClosed');
  const sig = JSON.stringify([treeMode, n, liveRows(act).map((a) => [a.type, a.dir, a.runId, a.pty, a.state, a.title]), (act?.recent || []).map((a) => [a.runId, a.title, !!a.open]), act?.recentMore || 0, ctx.tabs.active, cont ? [cont.from, cont.item.type, cont.item.dir, cont.item.runId, cont.item.pty, cont.item.state] : null, ctx.unreadSig(), asst ? [aChats.map((c) => [c.runId, c.state, c.title, c.current, c.agent]), asst.more, asstShown] : null]);
  const ticks = () => tickTimes($('sidebar'));
  if (sig === renderLive.sig) return ticks();
  renderLive.sig = sig;
  const asstChev = kidsN
    ? h(
        'button',
        {
          type: 'button',
          class: `tree-chev${asstShown ? ' open' : ''}`,
          title: asstShown ? 'Collapse the Assistant’s conversations' : aChats.length ? `Expand ${aChats.length} conversation${aChats.length === 1 ? '' : 's'} with the Assistant` : 'Expand the Inbox’s runs',
          'aria-label': asstShown ? 'Collapse the Assistant’s conversations' : 'Expand the Assistant’s conversations',
          'aria-expanded': asstShown ? 'true' : 'false',
          onclick: (e) => {
            e.stopPropagation();
            ctx.ux.setPref?.('asstSideClosed', asstShown);
            renderLive.sig = null;
            renderLive();
          },
        },
        I('chevron-down', 11),
      )
    : treeMode
      ? chevSlot()
      : null;
  const asstNew = asst || (window.ccs.assistantOpen && window.zbAssistant)
    ? h('button', { type: 'button', class: 'btn ghost tiny asst-add-btn', title: 'New conversation with the Assistant', 'aria-label': 'New conversation with the Assistant', onclick: (e) => (e.stopPropagation(), ctx.openAssistant({ fresh: true })) }, I('plus', 12))
    : null;
  // 223 e2: another agent for it – where conversations are live sessions
  const asstPick = asstNew && (!ctx.state.web || ctx.state.web.terminal)
    ? h('button', { type: 'button', class: 'btn ghost tiny asst-add-btn asst-pick-btn', 'data-act': 'asst-agent', title: 'New conversation with another agent…', 'aria-label': 'New conversation with another agent', 'aria-haspopup': 'dialog', onclick: (e) => (e.stopPropagation(), window.zbAssistant.pick()) }, I('chevron-down', 11))
    : null;
  // one quiet row – the counter only when something waits (amber), "N new" outputs as faint text
  patchKids($('inboxRow'), [
    withSig(h(
      'div',
      { class: `side-row inbox-row${inboxOn ? ' sel' : ''}${n ? ' has-wait' : ''}${asstNew ? ' has-asst' : ''}`, ...kbRow('inbox'), title: n ? `${n} waiting for you – questions and approvals of sessions, questions of automation runs, missing outputs` : 'Nothing waits for you', onclick: () => ctx.openTab({ type: 'inbox', title: 'Inbox' }) },
      asstNew || homeRuns.length ? asstChev : null,
      h('span', { class: 'side-ic' }, I('inbox', 15)),
      h('span', { class: 'side-main' }, h('span', { class: 'side-name' }, 'Inbox')),
      // one number – only what needs you (new outputs are shown by their project / run, not here)
      n ? h('span', { class: 'badge warn inbox-count' }, String(n)) : null,
      asstNew,
      asstPick,
    ), asstShown, kidsN, !!asstPick),
    // fixed order (newest started on top), the current one, every live one and the 3 newest others; "Show more"
    asstShown && kidsN
      ? h(
          'div',
          { class: 'proj-tree-kids asst-kids', 'data-patch': 'asst:kids', 'aria-label': 'Conversations with the Assistant and runs of the Inbox' },
          homeRuns.map((a) => treeSessionRow(a, { home: true })),
          aChats.map((c) => treeSessionRow(c, { asst: true, mixed: ctx.asstMixed() })), // 223: whose, when not all are Claude's
          asst?.more
            ? withSig(h('button', { type: 'button', class: 'linkish side-more asst-more', onclick: (e) => ((ctx.assistantLimit += 20), (e.currentTarget.disabled = true), ctx.refresh()) }, `Show more (${asst.more})`), asst.more)
            : null,
        )
      : null,
  ]);
  renderContinue(cont);
  const list = act?.active || [];
  const flat = liveRows(act).filter((a) => !a.home); // 174
  // 139 (By project): "Needs you" right under the Inbox – sessions waiting for an answer / approval or with a lost host
  const needsEl = $('needsYou');
  if (needsEl) {
    // 151 e2: the drawer scrolled – the block does not appear / grow above what is on screen (the pill says so)
    const urgentC = calmRows('side:needs', $('sidebar'), String(treeMode), treeMode ? T.needsYou(list) : [], (a) => `${a.type}:${a.dir}:${a.runId || a.pty || a.title}`);
    const urgent = urgentC.map((x) => x.item);
    needsEl.classList.toggle('hidden', !urgent.length);
    if (urgent.length) {
      patchKids(needsEl, [
        withSig(h('div', { class: 'needs-head', 'data-keep': 'needs:head' }, h('span', {}, 'Needs you'), h('span', { class: 'dim side-count' }, String(urgent.length))), urgent.length),
        urgent.map((a, i) => {
          const on = isActiveSelected(a);
          const row = h(
            'div',
            {
              class: `side-row needs-row st-${a.state}${on ? ' sel' : ''}`,
              ...kbRow(`needs:${a.type}:${a.dir}:${a.runId || a.pty || a.title}`),
              title: `${ctx.plainTitle(a.title)}\n${a.project} · ${STATE_TXT[a.state] || a.state}`,
              onclick: () => openActive(a),
            },
            stateMark(a.state, { dotOnly: true }),
            h('span', { class: 'needs-main' }, h('span', { class: 'needs-title' }, ctx.plainTitle(a.title)), h('span', { class: 'needs-proj' }, a.project)),
            h('span', { class: 'side-time', 'data-since': sinceOf(a) }),
          );
          return calmGone(tickTimes(withSig(row, { ...a, lastAt: null }, on)), urgentC[i].gone);
        }),
      ]);
    } else fill(needsEl);
  }
  // the sessions live inside the project rows: their selection, titles and states move with this signature
  if (treeMode && ctx.state.snap?.projects) renderSidebar();
  $('acount').textContent = flat.length ? String(flat.length) : ''; // 174: the Inbox's runs are counted under the Inbox
  // the row's actions (rename, End) float over its right end on hover – they take no width from the title (050)
  const acts = (tg, a) => {
    const r = ctx.renameBtn(tg, 'side-ren');
    const e = a ? endBtn(a) : null;
    return r || e ? h('span', { class: 'row-acts' }, r, e) : null;
  };
  // patchKids – a row that did not change stays the same node (the drawer scrolled by a finger is not rebuilt
  // under it, a state dot does not restart); the clocks are filled after the signature (tickTimes)
  // By project: the flat Active list is hidden (its sessions are under the projects) – not built either
  patchKids($('active'), [
    treeMode
      ? null
      : flat.length
      ? calmRows('side:active', $('sidebar'), '', flat, (a) => `${a.type}:${a.dir}:${a.runId || a.id || a.pty || a.title}`).map(({ item: a, gone }) => {
          const on = isActiveSelected(a);
          const unread = ctx.unreadOf(a);
          const tg = a.runId ? { dir: a.dir, ref: a.runId, title: ctx.plainTitle(a.title) } : null;
          // no glowing frame – the state is a dot + a word; only "waiting for you" and the open window stand out
          const row = h(
            'div',
            { class: `side-row act-row st-${a.state}${on ? ' sel' : ''}${endable(a) ? ' has-end' : ''}`, ...kbRow(`act:${a.type}:${a.dir}:${a.runId || a.id || a.title}`), 'data-type': a.type, 'data-state': a.state, title: `${ctx.plainTitle(a.title)}\n${a.project} · ${TYPE_TXT[a.type] || a.type} · ${STATE_TXT[a.state] || a.state}`, onclick: () => openActive(a), ...ctx.holdToRename(tg, rowMenu(a, tg), () => sessMenuItems(a, tg)) },
            ctx.projAvatar(a.project, a.agent, { run: a.type === 'run' }),
            // the title first; the state and the project under it, the type is the icon (and the tooltip)
            h('span', { class: 'side-main' }, h('span', { class: 'side-name' }, ctx.plainTitle(a.title)), h('span', { class: 'side-sub' }, stateMark(a.state, { unread }), h('span', { class: 'st-proj' }, a.project), ctx.originTag(a.origin, 'small'), a.type === 'ext' ? h('span', { class: 'tree-sess-out', title: OUTSIDE_TIP }, I('external', 11)) : null)),
            h('span', { class: 'side-time', 'data-since': a.startedAt || null }),
            acts(tg, a),
          );
          // lastAt (a chat's last write) moves while it works – nothing in the row shows it, so it is not signed
          return calmGone(tickTimes(withSig(row, { ...a, lastAt: null }, on, unread)), gone);
        })
      : h('div', { class: 'side-none' }, h('span', { class: 'dim' }, 'Nothing running'), h('button', { type: 'button', class: 'linkish', title: 'Chat or terminal in the selected project (t)', onclick: () => (ctx.setDrawer(false), ctx.sessionDlg()) }, 'New session')),
  ]);
  const rec = act?.recent || [];
  if (!renderLive.recInit) {
    renderLive.recInit = true;
    // By project: the project rows carry the sessions – Recent starts folded so they keep the room
    if (ctx.isPhone() || treeMode) $('recentSec').open = false;
  }
  $('recentSec').classList.toggle('hidden', !rec.length);
  fill($('recentSec').querySelector('summary'), 'Recent', h('span', { class: 'dim side-count' }, String(rec.length)));
  patchKids(
    $('recent'),
    calmRows('side:recent', $('recentSec').open ? $('sidebar') : null, String(ctx.recentLimit), rec, (a) => `${a.dir}:${a.runId}`).map(({ item: a, gone }) => {
      const tg = { dir: a.dir, ref: a.runId, title: a.title };
      const at = a.finishedAt || a.lastAt || null;
      // one line – the title, its project faint after it, how long ago; an open chat gets a small dot
      const row = h(
        'div',
        { class: `side-row rec-row${a.open ? ' rec-open has-end' : ''}`, ...kbRow(`rec:${a.dir}:${a.runId}`), title: `${a.title}\n${a.project}${a.open ? ' · chat still open – a message continues it' : at ? ` · ${ctx.fullDate(at)}` : ''}`, onclick: () => (a.type === 'chat' ? ctx.openChat(a.dir, a.runId) : ctx.openTab({ type: 'run', dir: a.dir, runId: a.runId, title: a.title, agent: a.agent })), ...ctx.holdToRename(tg, rowMenu(a, tg)) },
        ctx.projAvatar(a.project, a.agent),
        h('span', { class: 'side-main' }, h('span', { class: 'side-name' }, a.title, h('span', { class: 'rec-proj' }, a.project))),
        a.open ? h('i', { class: 'open-dot', title: 'Still open – a message continues it' }) : null,
        h('span', { class: 'side-time', 'data-ago': at }),
        acts(tg, a.open ? a : null),
      );
      return calmGone(tickTimes(withSig(row, a)), gone);
    }),
  );
  // 146 e2: older ended sessions behind "Show more" (20 more each time) instead of a hard limit of 8
  let more = document.getElementById('recentMore');
  const left = Number(act?.recentMore) || 0;
  if (left > 0) {
    if (!more) {
      more = h('button', { id: 'recentMore', type: 'button', class: 'linkish side-more', onclick: () => ((ctx.recentLimit += 20), (more.disabled = true), ctx.refresh()) });
      $('recent').after(more);
    }
    more.disabled = false;
    fill(more, `Show more (${left})`);
  } else more?.remove();
  ticks(); // the kept rows' clocks too (they keep the text of their last tick)
  ctx.syncGlow($('sidebar'));
  calmPill($('sidebar'));
}

