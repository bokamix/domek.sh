// Data refresh, polling, notch sync, manual unread marks, session branching, Inbox notifications, and project/task actions.
import { ctx } from './ctx.js';
import { setUnseen } from './briefing.js';
import { farEvents, farItems } from './far-inbox.js';
import { $, OFFLINE_TEXT, act, calmPill, inBrowser, offline, toast } from './helpers.js';

// ---------- data ----------
/**
 * 253: the selected project changes only here. state.proj always belongs to state.dir: the last answer about that
 * project (projCache), else null = on its way (projErr: it could not be read) – never the project left behind.
 */
export const projCache = new Map(); // dir → its last answer
export function setDir(dir) {
  if (dir === ctx.state.dir) return;
  ctx.state.dir = dir;
  ctx.state.proj = projCache.get(dir) || null;
  ctx.state.projErr = null;
}
/** The selected project's name, known from the list before its data comes. */
export function selName() {
  const { dir, proj, snap } = ctx.state;
  return proj?.name || snap?.projects.find((p) => p.dir === dir)?.name || (dir ? dir.split('/').filter(Boolean).pop() : '') || '';
}
/** What a refresh reads: the selected project and the run on screen. */
function selKey() {
  const t = ctx.curTab();
  return JSON.stringify([ctx.state.dir, ctx.state.runId || null, (ctx.state.runId && t?.type === 'run' && t.dir) || null]);
}
let refreshSeq = 0;
let refreshSel = ''; // what the refresh on its way reads
export async function refresh() {
  // 253: the same view is asked for once at a time; another project / run does not wait for the last one's answer – a
  // new refresh starts at once and the old one, whenever it comes, changes nothing
  if (ctx.state.busy && refreshSel === selKey()) return void (ctx.state.again = true);
  const seq = ++refreshSeq;
  const sync = () => (refreshSel = selKey());
  /** after every await: is this still the newest refresh, of what is selected now? */
  const moved = () => seq !== refreshSeq || (refreshSel !== selKey() && (ctx.state.again = true));
  sync();
  ctx.state.busy = true;
  ctx.state.again = false;
  try {
    await ctx.loadAgentInfo(); // 108 e2
    const snap = await window.ccs.snapshot();
    if (seq !== refreshSeq) return;
    ctx.state.snap = snap;
    ctx.renderCodeUpdate(); // 120
    ctx.onbSync(); // the intro on the first start
    // Learn – the progress (at most every 30 s; at once when learn.json changed, e.g. a lesson done on the phone)
    const learnAt = ctx.state.snap.learnAt || 0;
    ctx.learnLoad(learnAt !== ctx.learnV.mt);
    ctx.learnV.mt = learnAt;
    const dirs = ctx.state.snap.projects.filter((p) => !p.pending).map((p) => p.dir);
    if (!dirs.includes(ctx.state.dir)) {
      setDir(dirs[0] || null);
      ctx.state.task = null;
      ctx.state.runId = null;
    }
    sync();
    const asked = ctx.state.dir;
    // Skip redundant project() fetch while viewing All projects if we already have it loaded
    const needProj = asked && (ctx.tabs.active !== 'all' || ctx.state.proj?.dir !== asked);
    let projErr = null;
    // a project that cannot be read is told on its own page – the rest of the refresh goes on
    const proj = needProj ? await window.ccs.project(asked).catch((e) => { if (e.offline) throw e; projErr = { text: e.message }; return ctx.state.dir === asked ? ctx.state.proj : null; }) : asked ? ctx.state.proj : null;
    // another project was picked meanwhile (e.g. All projects → Next runs): this answer is stale
    if (moved()) return;
    ctx.state.proj = proj;
    ctx.state.projErr = projErr;
    if (proj && !projErr) projCache.set(asked, proj);
    if (ctx.state.task && proj && !proj.schedules?.some((s) => s.id === ctx.state.task)) ctx.state.task = null;
    // 173 e2: the Inbox's automations (the Assistant's folder) while one of its windows is shown (174: the Inbox tab
    // itself reads them in inboxPoll, only when its homeSig moved)
    const hd = ctx.state.snap.homeDir;
    const ct0 = ctx.curTab();
    if (hd && ct0?.dir === hd) ctx.state.home = (await window.ccs.project(hd).catch(() => null)) || ctx.state.home;
    if (moved()) return;
    const runDir = ct0?.type === 'run' && ct0.dir ? ct0.dir : ctx.state.dir;
    let runErr = null;
    const run = runDir && ctx.state.runId ? await window.ccs.run(runDir, ctx.state.runId).catch((e) => { if (e.offline) throw e; runErr = { text: e.message }; return ctx.state.run; }) : null;
    if (moved()) return; // 253: another run's window is open by now – this one is not drawn in it, nor closes it
    Object.assign(ctx.state, { runDir, run, runErr });
    if (!run && !runErr && ctx.state.runId) {
      ctx.state.runId = null;
      sync();
      // the run's window (tab) is open but the entry is gone (deleted): back to the Overview
      if (ctx.curTab().type === 'run') ctx.detachTab(ctx.curTab().key, { record: false });
      if (moved()) return;
    }
    // 069 J: the automation's window, its automation gone from domek.json
    const tp = ctx.curTab().type === 'task' ? projOf(ctx.curTab().dir) : null;
    if (tp && !tp.missing && !tp.schedules.some((s) => s.id === ctx.curTab().id)) ctx.detachTab(ctx.curTab().key, { record: false });
    if (moved()) return;
    // the left column: live windows of every project + the Inbox count (one call, 021)
    let actFresh = false;
    try {
      // chats open in a tab here stay "Active" however long they idle (031)
      const actReq = (ctx.state.actReqSeq = (ctx.state.actReqSeq || 0) + 1);
      const a = window.ccs.active ? await window.ccs.active(activeOpts()) : null;
      if (seq !== refreshSeq) return; // the newer refresh asks for the same events again (inboxSince)
      // no answer (null / an error object) keeps the last one too
      if (a && a.ok !== false) {
        ctx.state.actDoneSeq = actReq;
        ctx.state.act = a;
        actFresh = true;
        ctx.syncAutoTabs(); // 141
        setUnseen(a.unseen); // 248: the rows of the finished sessions come with the states of the left column
      } else if (!window.ccs.active) ctx.state.act = null;
    } catch {
      // a failed call keeps the last answer – null would drop the projects only live sessions / the Inbox keep on
      // the short (7 days) list for one refresh (the list blinked); its Inbox events were taken already
    }
    if (seq !== refreshSeq) return;
    trackBackgroundAttention();
    syncNotch(); // 192
    if (actFresh) takeInboxEvents(ctx.state.act?.inboxEvents);
    if (actFresh) ctx.syncNotDelivered(); // 214 e2
    ctx.pruneTabs();
    ctx.syncTabTitles();
    if (!ctx.gestureHeld()) {
      ctx.renderLive(); // every refresh: the elapsed times move
      ctx.renderTabbar();
      ctx.syncMobNav();
    }
    if (ctx.tabs.active === 'all') ctx.loadAll(); // All projects (026): its own call, renders itself when it comes
    if (moved()) return;
    // re-render only when something changed – keeps text selection and scroll while nothing happens
    const sig = JSON.stringify([{ ...ctx.state.snap, now: 0 }, ctx.state.proj, ctx.state.projErr, ctx.state.run, ctx.state.runErr, ctx.state.dir, ctx.state.task, ctx.state.runId, ctx.state.sessMore, ctx.liveSig(), ctx.state.act?.inboxDirs, ctx.projFilterText, ctx.projCollapsed, ctx.ux.getPref?.('pinnedProjects'), ctx.ux.getPref?.('projShowAll')]);
    // 151: no unconditional render while something runs – its clocks tick locally (tickTimes), the rest is patched
    if (sig !== ctx.state.sig) {
      // a finger on the page (017 e2): replacing the touched node mid-swipe would cut the gesture off (iOS sends
      // the rest of the touch to the detached node) – render on the next tick instead
      if (ctx.gestureHeld()) ctx.state.sig = null;
      else {
        ctx.state.sig = sig;
        ctx.render();
      }
    }
  } catch (e) {
    if (seq !== refreshSeq) return;
    // 253: what is still waited for says why it does not come
    const why = { text: e.offline || offline() ? OFFLINE_TEXT : e.message, offline: !!e.offline || offline() };
    const noProj = !!ctx.state.dir && !ctx.state.proj;
    const noRun = !!ctx.state.runId && !ctx.state.run;
    if (noProj) ctx.state.projErr = why;
    if (noRun) ctx.state.runErr = why;
    if (ctx.state.snap && (noProj || noRun)) {
      ctx.state.sig = null;
      if (!ctx.gestureHeld()) (ctx.renderMain(), ctx.renderDetail());
    }
    // a lost server is told once, by the offline line – not by a toast every 2 s
    if (!e.offline && !offline()) toast(`✗ ${e.message}`, 'err');
  } finally {
    document.body.classList.remove('booting');
    if (seq === refreshSeq) {
      ctx.state.busy = false;
      ctx.state.refreshedAt = Date.now();
      if (ctx.state.again) setTimeout(refresh, 0);
    }
  }
}
/**
 * 151: how often the page asks on its own. A server that pushes every change (`domek serve` with the 'sync' cap, the
 * WebSocket up) is asked only as a fallback every 12 s; otherwise (an older serve, no connection, the desktop app)
 * every 2 s as before.
 */
const FALLBACK_POLL_MS = 12000;
export function pollTick() {
  if (document.hidden) return;
  // a render held back by a finger (state.sig null) is not waited out for 12 s; an open run's window that is still
  // running follows it every 2 s as before (its progress is read by refresh, not pushed line by line)
  const runOpen = ctx.state.run && (ctx.state.run.status === 'running' || ctx.state.run.outcome === 'running');
  if (window.ccs.pushLive?.() && !runOpen && ctx.state.sig !== null && Date.now() - (ctx.state.refreshedAt || 0) < FALLBACK_POLL_MS) return;
  refresh();
}
/** 151: the clocks on screen move every second by themselves – no refresh, no rebuild. */
export function tickClocks() {
  if (document.hidden) return;
  for (const id of ['main', 'allp', 'sidebar']) {
    const el = $(id);
    if (el && !el.classList.contains('hidden')) ctx.tickTimes(el);
  }
}

/**
 * Background session completions → unread tab dots. 091: no system notification for "finished" (065/069: only what
 * needs you) – those come from the Inbox's events (takeInboxEvents).
 */
function trackBackgroundAttention() {
  const actData = ctx.state.act;
  if (!actData) return;
  // 151 e2: every live session, not only the open tabs – the phone (no tab bar) shows "done" unread in its lists too;
  // sessions gone from Active (and from the tabs) lose their marks
  if (!window.zbSideTree?.trackUnread) return;
  window.zbSideTree.trackUnread(ctx.unreadTabs, ctx.prevLiveStates, {
    tabs: ctx.tabs.list.filter((t) => t.type === 'term' || t.type === 'chat').map((t) => ({ key: t.key, type: t.type, state: ctx.liveStateOf(t) })),
    active: actData.active || [],
    // 192: a hidden window shows nothing – its open tab's finished turn is unread too (the notch says "new")
    activeKey: document.hidden ? null : ctx.tabs.active,
  });
}
/**
 * 192: the notch overlay of the desktop app (macOS, Settings → General → Notch) – its state from the same Active list
 * and unread marks as the lists here (zbNotch.summarize), sent to main.js only when it changed. Off: nothing is sent.
 */
export const notchV = { on: false, sig: null };
export function syncNotch() {
  if (!notchV.on || !window.ccs.notchData || !window.zbNotch) return;
  const d = window.zbNotch.summarize(ctx.state.act?.active || [], { unreadOf, far: farItems() });
  const sig = JSON.stringify(d);
  if (sig === notchV.sig) return;
  notchV.sig = sig;
  window.ccs.notchData(d);
}
export function setNotchOn(on) {
  notchV.on = !!on;
  notchV.sig = null;
  syncNotch();
}
window.ccs.notch?.().then((r) => setNotchOn(!!r?.enabled)).catch(() => {});
// turned on / off from the menu bar icon's "Show Notch": the data starts / stops, an open Settings checkbox follows
window.ccs.onNotchChanged?.((r) => {
  setNotchOn(!!r?.enabled);
  for (const c of document.querySelectorAll('.notch-chk')) c.checked = !!r?.enabled;
});
/** 151 e2: a live session whose last reply nobody has looked at yet (its window was not on screen). */
export const unreadOf = (a) => !!a && (ctx.unreadTabs.has(window.zbSideTree?.tabKeyOf(a) || '') || isMarkedUnread(a));

// ---------- 183: Mark as unread – by hand, kept by the server (src/unread-marks.js), shared with the phone ----------
// The server's list comes with every `active` answer (state.act.unreadMarks); a change made here wins until the server
// has it (marksLocal), so a poll answered before the write does not blink the dot back. Looks = the "unread" state.
const marksLocal = new Map(); // mark key → true / false (sent, not confirmed yet)
const markKeyOf = (a) => window.zbSideTree?.markKeyOf?.(a) || null;
export const canMarkUnread = (a) => !!markKeyOf(a) && !!window.ccs?.setUnreadMark && a.type !== 'run';
export function isMarkedUnread(a) {
  const k = markKeyOf(a);
  if (!k) return false;
  return marksLocal.has(k) ? marksLocal.get(k) : (ctx.state.act?.unreadMarks || []).includes(k);
}
/** on: Mark as unread; off: Mark as read – also what opening the session does (a no-op when it has no mark). */
export function setMarkedUnread(a, on) {
  const k = markKeyOf(a);
  if (!k || !window.ccs?.setUnreadMark || isMarkedUnread(a) === !!on) return;
  marksLocal.set(k, !!on);
  const repaint = () => (ctx.renderTabbar(), ctx.renderLive(), ctx.renderSidebar(), syncNotch());
  Promise.resolve(window.ccs.setUnreadMark(k, !!on))
    .then((r) => {
      if (r?.ok && Array.isArray(r.marks) && ctx.state.act) ctx.state.act.unreadMarks = r.marks;
      else if (r && r.ok === false) toast(r.error || 'Could not save the mark', 'err');
    })
    .catch(() => toast('Could not save the mark', 'err'))
    .finally(() => {
      if (marksLocal.get(k) === !!on) marksLocal.delete(k);
      repaint();
    });
  repaint();
}
/**
 * 248: Mark as read of a finished session nobody has looked at (a row of the Inbox) – the server ends its "waiting", this
 * page its unread dot. a: { type: 'term', dir, pty, runId }. → the server's answer.
 */
export async function markRead(a) {
  const k = markKeyOf(a);
  if (!k || !window.ccs?.setUnreadMark) return { ok: false, error: 'Not a session' };
  const r = await window.ccs.setUnreadMark(k, false);
  if (r?.ok) {
    ctx.unreadTabs.delete(window.zbSideTree.tabKeyOf(a) || '');
    if (Array.isArray(r.marks) && ctx.state.act) ctx.state.act.unreadMarks = r.marks;
  }
  return r;
}
/** the menu item: Mark as unread / Mark as read (null where there is nothing to mark). */
export function markUnreadItem(a, label = ctx.menuItem) {
  if (!a || !canMarkUnread(a)) return null;
  const marked = isMarkedUnread(a);
  return [label === ctx.menuItem ? ctx.menuItem(marked ? 'Mark as read' : 'Mark as unread', marked ? null : 'Come back to it later – the dot stays until you open it') : label(marked ? 'check' : 'dot', marked ? 'Mark as read' : 'Mark as unread'), () => setMarkedUnread(a, !marked)];
}
// ---------- 185: Branch – a new session that starts as a copy of this one's conversation, under it in the left column ----------
/**
 * what Branch would fork: { dir, runId, type: 'chat' | 'term', title } of a row / tab / the open terminal, or null.
 * Only where the server said canBranch (its agent can fork – Claude Code – and there is a conversation); a tab or the
 * terminal head asks its row in the Active list. Not for the Assistant's conversations.
 */
export function branchTarget(a) {
  if (!a || !a.dir || window.zbAssistant?.isDir(a.dir)) return null;
  const id = a.runId || (a.type === 'chat' ? a.id : null);
  if (!id) return null;
  const row = Object.prototype.hasOwnProperty.call(a, 'canBranch') ? a : (ctx.state.act?.active || []).find((x) => x.dir === a.dir && x.runId === id) || null;
  if (!row?.canBranch) return null;
  return { dir: a.dir, runId: id, type: a.type === 'chat' || row.type === 'chat' ? 'chat' : 'term', title: row.title || a.title || '' };
}
/** the parent's title of a branch row – its row now (a rename shows), else the name it had when the branch was made. */
export function branchParentTitle(a) {
  const p = a?.parent;
  if (!p) return '';
  const row = (ctx.state.act?.active || []).find((x) => x.dir === a.dir && x.runId === p.runId);
  return ctx.plainTitle(row?.title || p.title || 'another session');
}
const branching = new Set(); // dir\nrunId of a Branch on its way – a double click makes one branch
export async function branchSession(b) {
  if (!b) return;
  if (offline()) return toast(OFFLINE_TEXT, 'warn');
  const k = `${b.dir}\n${b.runId}`;
  if (branching.has(k)) return;
  branching.add(k);
  setTimeout(() => branching.delete(k), 1500);
  if (b.type === 'chat') {
    toast('↻ Branching this session…', 'info'); // 235 e2 (Doherty): the menu is gone, the new chat takes a moment
    let r;
    try {
      r = await window.ccs.chatStart(b.dir, { branchOf: b.runId });
    } catch (e) {
      r = { ok: false, error: e.message };
    }
    if (!r?.ok) return toast(r?.error || 'Could not branch this session', 'err');
    ctx.openChat(b.dir, r.chatId);
    return refresh();
  }
  if (ctx.state.dir !== b.dir) selectProject(b.dir); // the terminal opens in the session's project
  return ctx.openTerm('branch', b.runId);
}
/** the menu item: Branch (null where the session cannot be branched). */
export function branchItem(a, label = ctx.menuItem) {
  const b = branchTarget(a);
  if (!b) return null;
  return [label === ctx.menuItem ? ctx.menuItem('Branch', 'A new session with this conversation so far – it goes on by itself') : label('branch', 'Branch'), () => branchSession(b)];
}
/** every unread mark (automatic and by hand) – part of the lists' signatures. */
export const unreadSig = () => `${[...ctx.unreadTabs].join('|')}#${(ctx.state.act?.unreadMarks || []).join('|')}#${[...marksLocal].join('|')}`;

// ---------- 091: system notification "<agent> in <project> is waiting for you" ----------
// The server turns new Inbox items (approval · question · request_input) into events (src/inbox-events.js) and hands
// them back with every `active` call after the cursor sent with it. A click opens exactly that session / run.
const inboxEv = { since: null, boot: null };
export let recentLimit = 8; // 146 e2: ended sessions in Recent – "Show more" adds 20
export function setRecentLimit(v) {
  recentLimit = v;
}
export let assistantLimit = 3; // 170: the Assistant's older conversations under the Inbox – "Show more" adds 20
export function setAssistantLimit(v) {
  assistantLimit = v;
}
function activeOpts() {
  // an automatic tab nobody opened does not keep its chat "open" (it would never leave Active then)
  const o = { openChats: ctx.tabs.list.filter((t) => t.type === 'chat' && t.id && !t.auto).map((t) => t.id), inboxSince: inboxEv.since, inboxBoot: inboxEv.boot };
  for (const t of ctx.tabs.list) if (t.type === 'term' && t.runId && window.zbAssistant?.isDir(t.dir)) o.openChats.push(t.runId); // 223: the Assistant's live sessions
  if (recentLimit > 8) o.recentLimit = recentLimit; // 146 e2: Recent → "Show more"
  if (assistantLimit > 3) o.assistantLimit = assistantLimit; // 170: the Assistant's conversations → "Show more"
  // this device gets Web Push – while Zeno is on screen and focused here, the server does not push to it
  const pushId = window.ccs.webPush?.id?.();
  if (pushId) Object.assign(o, { pushId, focused: !document.hidden && document.hasFocus() });
  return o;
}
/** The window (tab) an event's target is shown in – it or the Inbox on screen means the user sees it already. */
function showingTarget(tg, computer) {
  const t = ctx.curTab();
  if (!t || !tg) return false;
  if (t.type === 'inbox') return true;
  if ((computer?.id || null) !== (window.zbMachine?.id || null)) return false; // 260: the same path is there on both
  if (tg.type === 'term') return t.type === 'term' && t.pty === tg.pty;
  if (tg.type === 'chat') return t.type === 'chat' && t.id === tg.chatId;
  if (tg.type === 'run') return t.type === 'run' && t.runId === tg.runId;
  return false;
}
export function openInboxTarget(tg) {
  if (!tg || tg.type === 'inbox') return ctx.openTab({ type: 'inbox', title: 'Inbox' });
  if (tg.type === 'chat' && tg.dir && tg.chatId) return ctx.openChat(tg.dir, tg.chatId);
  if (tg.type === 'term' && tg.pty) return ctx.openTab({ type: 'term', pty: tg.pty, dir: tg.dir, runId: tg.runId || null, agent: tg.agent || 'claude', title: tg.title || 'Terminal' });
  if (tg.type === 'run' && tg.dir && tg.runId) return ctx.openTab({ type: 'run', dir: tg.dir, runId: tg.runId, title: tg.title || undefined, agent: tg.agent || 'claude' });
  return ctx.openTab({ type: 'inbox', title: 'Inbox' });
}
function takeInboxEvents(r) {
  if (!r || typeof r !== 'object') return;
  inboxEv.since = r.seq ?? inboxEv.since;
  inboxEv.boot = r.boot ?? inboxEv.boot;
  const M = window.zbMachine;
  // 260: on another computer the notifications of all come from the main one (the app: main-watch.js, else far-inbox.js);
  // a main one too old for that – this computer's own, with its name
  if (M?.id && (M.app || farEvents())) return;
  showInboxEvents((Array.isArray(r.events) ? r.events : []).map((ev) => (M?.id ? { ...ev, title: `${M.name}: ${ev.title}`, computer: { id: M.id }, href: `#at/${M.id}/${String(ev.href || '#inbox').slice(1)}`, pingHref: ev.pingHref ? `#at/${M.id}/${ev.pingHref.slice(1)}` : null } : ev)));
}
/** Events of the Inbox – this computer's or another one's (ev.computer) – as notifications of this page. */
export function showInboxEvents(events) {
  for (const ev of Array.isArray(events) ? events : []) {
    if (!ctx.ux.notifyOn?.(inBrowser())) continue;
    // one tag per item (a shared tag would replace an unread one silently); link: the desktop app's OS notification
    // sends it back on click (onAction → openHashTarget)
    ctx.ux.notify?.({ id: `inbox:${ev.id}`, title: ev.title, body: ev.body, tag: `inbox:${ev.id}`, link: ev.pingHref || ev.href || 'inbox', soundKind: 'inbox', showing: () => showingTarget(ev.target, ev.computer), onClick: () => ctx.openLink(ev.pingHref || ev.href || '#inbox') }); // 210 e3: pingHref → the Assistant's panel
  }
}
/** A hidden page does not refresh (battery): with notifications on it still asks for Inbox events, less often. */
export async function pollInboxHidden() {
  // 192: the notch overlay needs the states while the window is hidden too (a terminal's working → idle is not pushed)
  if (!document.hidden || ctx.state.busy || !(ctx.ux.notifyOn?.(inBrowser()) || notchV.on) || !window.ccs.active) return;
  try {
    const a = await window.ccs.active(activeOpts());
    if (a) {
      ctx.state.act = a;
      setUnseen(a.unseen);
      if (ctx.ux.notifyOn?.(inBrowser())) takeInboxEvents(a.inboxEvents);
      if (notchV.on) (trackBackgroundAttention(), syncNotch());
    }
  } catch {}
}
/** #open/<target JSON> – a link to one Inbox item's window (092 Web Push / 096 messengers put it in their links). */
export function openHashTarget(hash = location.hash) {
  const m = /^#open\/(.+)$/.exec(hash || '');
  if (!m) return false;
  try {
    const tg = JSON.parse(decodeURIComponent(m[1]));
    // 210 e3: a notification of an item with a ping (091 / 092 / the desktop app's) – the Assistant's panel / sheet with it
    if (tg && typeof tg.ping === 'string' && ctx.openPing) ctx.openPing(tg);
    else openInboxTarget(tg);
  } catch {
    ctx.openTab({ type: 'inbox', title: 'Inbox' });
  }
  if (hash === location.hash) history.replaceState?.(null, '', location.pathname + location.search);
  return true;
}

// narrow screens: the project list is a drawer (CSS shows ☰ only ≤ 600 px; elsewhere this class changes nothing)
export const setDrawer = (open) => {
  document.body.classList.toggle('drawer', open);
  // 151 e2: the drawer's "N new ↑" pill follows it in / out (after its slide)
  setTimeout(() => calmPill($('sidebar')), 320);
};
/**
 * A click on a project row – or, with `jump` (229 e2: Option+N), the jump to the project's last open tab: a closed last
 * tab falls back to its most recent other tab (zbTabs.jumpTab), and the project already shown stays as it is.
 */
export function selectProject(dir, { jump = false } = {}) {
  const same = dir === ctx.state.dir;
  const inside = same && !window.zbTabs.isGlobal(ctx.curTab(), ctx.homeDir());
  if (jump && inside) return;
  setDrawer(false);
  if (ctx.mob.page) (ctx.mobSetPage(false), (ctx.mob.last.projects = 'overview')); // a row of the Projects list → its Overview
  // the project comes back to its last window (wide screen); the selected project clicked again = its Overview;
  // the phone always goes to the Overview (windows are layers there)
  const back = inside || ctx.isPhone() ? 'overview' : jump ? window.zbTabs.jumpTab(ctx.tabs.list, ctx.tabs.last, ctx.tabs.mru, dir) : window.zbTabs.lastTab(ctx.tabs.list, ctx.tabs.last, dir);
  if (!same) {
    // the project first: the Overview tab then shows it (and the sidebar marks it) right away
    setDir(dir);
    ctx.state.task = null;
    ctx.state.runId = null;
  }
  if (ctx.tabs.active !== back) ctx.activateTab(back);
  else {
    ctx.renderTabbar(); // Overview → another project's Overview: the bar shows its tabs at once
    if (!same) (ctx.overviewShown(), ctx.syncSideSel()); // 253: and so does the page
  }
  if (same) return;
  $('main').scrollTop = 0;
  refresh();
}
export function selectTask(id) {
  ctx.state.task = ctx.state.task === id ? null : id;
  // 069 I: on the phone the history it opens is below the fold – bring it into view after the render
  ctx.state.scrollHist = !!ctx.state.task && ctx.isPhone();
  refresh();
}
/** A run (or a session's entry) of the shown project – in its own window (tab). */
export function selectRun(id, dir = ctx.state.dir) {
  ctx.openTab({ type: 'run', dir, runId: id });
}

export const runKey = (dir, id) => `run:${dir}:${id}`;
/** 173 e2: the view of a folder – the selected project, or the Inbox's automations (the Assistant's folder, state.home). */
export const projOf = (dir) => (dir && dir === ctx.state.dir ? ctx.state.proj : dir && ctx.state.home?.dir === dir ? ctx.state.home : null);
/** the folder of the run shown (a run of the Inbox's automations is not of the selected project). */
export const curDir = () => (ctx.state.runId && ctx.state.runDir) || ctx.state.dir;
export async function runNow(s, dir = ctx.state.dir) {
  // once per click (button, r, the right panel) – the server refuses a second run of a running task as well
  const r = await act(runKey(dir, s.id), () => window.ccs.runNow(dir, s.id));
  if (!r) return;
  ctx.state.sig = null; // always re-render (e.g. put a switch back after a failed write)
  if (r.ok) toast(`▶ started "${s.name}" (${r.sessionId ? `session ${r.sessionId.slice(0, 8)}…` : ctx.runAgent(s.agent)[1]})`, 'run');
  else if (r.running) toast(`"${s.name}" is already running`, 'info', r.runId ? { action: { label: 'Open', run: () => selectRun(r.runId, dir) } } : {});
  else toast(`✗ ${r.error}`, 'err');
  refresh();
  if (projOf(dir)?.home) ctx.inboxPoll(); // 173 e2
}
export async function toggle(s, { undo = true, dir = ctx.state.dir } = {}) {
  if (offline()) {
    ctx.state.sig = null;
    ctx.render(); // the switch back where it was
    return toast(OFFLINE_TEXT, 'warn');
  }
  const on = !s.enabled;
  const r = await window.ccs.setEnabled(dir, s.id, on).catch((e) => ({ ok: false, error: e.message }));
  ctx.state.sig = null; // always re-render (e.g. put a switch back after a failed write)
  if (!r.ok) toast(`✗ ${r.error}`, 'err');
  // turning an automation off is one click – and one click back
  else if (!on && undo) toast(`Paused "${s.name}" – it will not run on its schedule`, 'info', { action: { label: 'Undo', run: () => toggle({ ...s, enabled: false }, { undo: false, dir }) } });
  refresh();
  if (projOf(dir)?.home) ctx.inboxPoll(); // 173 e2
}
