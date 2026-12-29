// Tabbed window manager, tab bar rendering, persistent session renaming, and hold-to-rename gestures.
import { ctx } from './ctx.js';
import { $, I, IS_MAC, busyBtn, fill, h, kbRow, patchKids, stateMark, swatch, toast, withSig } from './helpers.js';
import { viewChanges } from './motion.js';

// ---------- windows in tabs (021) ----------
// Every chat, terminal, run and the Inbox is a window in a tab; the first tab is the Overview of the selected project
// (pinned). Exactly one window is shown – the same #main / #detail / #term / #chat / #inbox elements as before, so
// the phone's layers (017: openLayers, the drawer swipe, history entries) keep working: a window is a layer over the
// Overview there. Switching windows keeps them alive: a terminal's xterm stays (one per tab), a chat keeps its entries,
// scroll and draft. A live session's tab mirrors its live session 1:1 with the sidebar: × ends it (asking while active,
// with "Keep in background" for working/waiting agents).
const TABS_KEY = 'zb.tabs';
// two pinned tabs: All projects (026 – the start screen) and the Overview of the selected project
// last: { dir: key } – the last active tab of every project (046), the bar shows only the selected project's tabs
// mru: tab keys, the most recently active first (229 e2: Option+N falls back to it when a project's last tab closed)
export const tabs = { list: [{ key: 'all', type: 'all' }, { key: 'overview', type: 'overview' }], active: 'all', shown: null, last: {}, mru: [] };
/** 182: the Assistant's folder – the Inbox's own tabs (its conversations); null while not known yet. */
export const homeDir = () => window.zbAssistant?.dir?.() || ctx.state.home?.dir || null;
/** 182: the bar shows the Inbox scope (the Inbox or an Assistant's conversation is active). */
export const inboxScope = () => window.zbTabs.scopeOf(curTab(), homeDir()) === 'inbox';
/** The sidebar marks the selected project (not while All projects or the Inbox scope is shown). */
export const sideProjSel = () => tabs.active !== 'all' && !inboxScope();
/** The tabs on the bar (046): the selected project's, the Inbox's (182), or everything when All projects is active. */
export const barTabs = () => window.zbTabs.visibleTabs(tabs.list, tabs.active, ctx.state.dir, homeDir());
export const isPinned = (t) => !!t && (t.type === 'overview' || t.type === 'all');
export const curTab = () => tabs.list.find((t) => t.key === tabs.active) || tabs.list[0];
export const tabOf = (key) => tabs.list.find((t) => t.key === key) || null;
export function tabKey(t) {
  if (t.type === 'run') return `run:${t.dir}:${t.runId}`;
  if (t.type === 'task') return `task:${t.dir}:${t.id}`; // 069 J: an automation's window
  if (t.type === 'context') return `context:${t.dir || 'global'}`; // a project's Context or the global one
  if (t.type === 'chat') return `chat:${t.dir}:${t.id}`;
  if (t.type === 'ext') return `ext:${t.agent}:${t.sid}`;
  if (t.type === 'term') return `term:${t.pty}`;
  if (t.type === 'file' && t.linked) return `file:linked:${t.linked.kind}:${t.linked.id}:${t.path}`; // a file linked in Messages
  if (t.type === 'file' && t.out) return `file:out:${t.out.runId}:${t.out.name}`; // a run's output (022 e3)
  if (t.type === 'file') return `file:${t.dir}:${t.path}`; // a file's preview (021 e2b)
  if (t.type === 'diff') return `diff:${t.dir}:${t.staged ? 'staged' : 'work'}:${t.path}`; // a file can be in both
  return t.type; // overview, inbox
}
/**
 * 240 e2: the history entry (`run` tab: the transcript, Continue in a live session) of a chat tab that ended – the
 * old chat view is not where it goes on (chat.js endedChatToRun swaps the tab once the server said so). null for the
 * Assistant's conversations (they keep their chat window) and anything that is not a chat with an id.
 */
export function oldChatAsRun(t) {
  if (!t || t.type !== 'chat' || !t.history || !t.dir || !t.id || window.zbAssistant?.isDir?.(t.dir)) return null;
  const run = { type: 'run', dir: t.dir, runId: t.id, ...(t.title ? { title: t.title } : {}), ...(t.agent ? { agent: t.agent } : {}) };
  return { ...run, key: tabKey(run) };
}
const TAB_FIELDS = ['key', 'type', 'dir', 'id', 'runId', 'pty', 'agent', 'sid', 'title', 'path', 'staged', 'out', 'mode', 'linked', 'auto', 'history'];
export function saveTabs() {
  // 229 e2: not before app.js restored the saved tabs (tabs.ready) – the first refresh opens live sessions' tabs by
  // itself, and saving then lost every project's last tab and the recent list of the reload
  if (ctx.state.screenshot || !tabs.ready) return;
  try {
    const list = tabs.list.filter((t) => !isPinned(t)).map((t) => Object.fromEntries(TAB_FIELDS.filter((k) => t[k] != null).map((k) => [k, t[k]])));
    localStorage.setItem(TABS_KEY, JSON.stringify({ list, active: tabs.active, last: tabs.last, mru: tabs.mru.slice(0, 100) }));
  } catch {}
}
export function loadTabs() {
  try {
    const v = JSON.parse(localStorage.getItem(TABS_KEY) || 'null');
    if (v && Array.isArray(v.list)) return v;
  } catch {}
  // before 021: one chat (sessionStorage) and one terminal (localStorage) came back after a reload
  const list = [];
  try {
    const c = JSON.parse(sessionStorage.getItem('ccs.chat') || 'null');
    if (c?.dir && c.id) list.push({ type: 'chat', dir: c.dir, id: c.id });
    else if (c?.dir && c.ext?.id) list.push({ type: 'ext', dir: c.dir, agent: c.ext.agent, sid: String(c.ext.id), title: String(c.ext.title || '') });
    const t = JSON.parse(localStorage.getItem('ccs.term') || 'null');
    if (t?.dir && t.id) list.push({ type: 'term', dir: t.dir, pty: String(t.id) });
  } catch {}
  return { list, active: list[0] ? tabKey(list[0]) : 'all' };
}
/** Opens a window (or switches to it when it is already open – never twice). */
export function openTab(t, { activate = true, auto = false } = {}) {
  t.key ||= tabKey(t);
  // opened by the user (a click, Reopen) – a tab closed by × earlier is wanted again
  if (!auto) ctx.setDismissed(window.zbSideTree.undismiss(ctx.tabDismissed, t, ctx.activeOfTab(t))); // 186: under any of its keys
  let have = tabOf(t.key);
  if (!have) {
    t.bornSeq = ctx.state.actReqSeq || 0;
    if (t.history === false) delete t.history; // only an ended chat's tab carries the flag (saved in TAB_FIELDS)
    tabs.list.push(t);
    have = t;
    t.enter = true; // a new window comes in with its entrance (034)
    if (auto) t.auto = true; // added by itself – until the user looks at it (activateTab) or opens it
  } else {
    if (!auto) delete have.auto;
    if (t.history === false) delete have.history;
    else if (t.history === true) have.history = true;
    for (const k of ['title', 'agent', 'runId', 'dir']) if (t[k] != null && have[k] == null) have[k] = t[k];
  }
  if (activate) activateTab(have.key);
  else {
    saveTabs();
    renderTabbar();
  }
  return have;
}
export function activateTab(key) {
  const next = tabOf(key) || tabs.list[0];
  const prev = curTab();
  viewChanges(); // 252
  if (ctx.isPhone()) ctx.mobTrack(prev, next); // the tab bar's stacks
  if (prev && prev.key !== next.key) leaveWindow(prev);
  tabs.active = next.key;
  delete next.auto; // looked at – an automatic tab becomes the user's (it no longer leaves by itself)
  ctx.unreadTabs.delete(next.key);
  ctx.setMarkedUnread(next, false); // 183: opened – a mark by hand goes too
  ctx.setDrawer(false);
  let reload = false;
  // the window's project becomes the selected one (the Overview behind it, the sidebar) – and the bar shows its tabs
  if (next.dir && next.dir !== ctx.state.dir && ctx.state.snap?.projects.some((p) => p.dir === next.dir)) {
    ctx.setDir(next.dir);
    ctx.state.task = null;
    reload = true;
  }
  window.zbTabs.remember(tabs.last, next, ctx.state.dir, homeDir());
  tabs.mru = window.zbTabs.touch(tabs.mru, next.key);
  saveTabs();
  showWindow(next);
  ctx.paintHop(); // 221
  renderTabbar();
  ctx.syncSideSel();
  if (reload || next.type === 'run' || next.type === 'task') ctx.refresh();
  else ctx.renderLive();
}
/** Hides the window of a tab (it stays open in its tab). */
export function leaveWindow(t) {
  if (tabs.shown !== t.key) return;
  tabs.shown = null;
  if (t.type === 'chat' || t.type === 'ext') ctx.hideChat(t);
  else if (t.type === 'term') ctx.hideTerm();
  else if (t.type === 'run' || t.type === 'task' || t.type === 'context') {
    ctx.state.runId = null;
    ctx.state.run = null;
    ctx.renderDetail();
  } else if (t.type === 'inbox') {
    clearTimeout(ctx.inboxV.timer);
    $('inbox').classList.add('hidden');
  } else if (t.type === 'file' || t.type === 'diff') $('fview').classList.add('hidden');
  else if (t.type === 'all') $('allp').classList.add('hidden');
}
export function showWindow(t) {
  ctx.closeStatusPop(); // 216: it lives in <body> – another window does not take it away by itself
  // a terminal still starting or one that failed has no tab yet: another window replaces it (034)
  if (t.type !== 'term' && !$('term').classList.contains('hidden')) ctx.term.failed ? ctx.term.failed.drop() : ctx.hideTerm();
  tabs.shown = t.key;
  document.body.dataset.win = t.type;
  const back = t.type === 'overview' && $('main').classList.contains('hidden');
  $('main').classList.toggle('hidden', t.type !== 'overview');
  if (back) ctx.overviewShown(); // 217
  if (t.type === 'all') ctx.showAll();
  else if (t.type === 'chat' || t.type === 'ext') ctx.showChat(t);
  else if (t.type === 'term') ctx.showTerm(t);
  else if (t.type === 'run') {
    // 253: its own head at once, the entry when it comes
    Object.assign(ctx.state, { runId: t.runId, runDir: t.dir || ctx.state.dir, run: null, runErr: null });
    ctx.state.sig = null; // the same entry again with nothing changed meanwhile: its window was emptied when it was left – draw it
    $('detail').scrollTop = 0;
    ctx.renderDetail();
  } else if (t.type === 'task') {
    ctx.state.runId = null;
    ctx.state.run = null;
    if (t.dir === ctx.state.dir) ctx.state.task = t.id;
    $('detail').scrollTop = 0;
    ctx.renderDetail();
  } else if (t.type === 'context') {
    ctx.state.runId = null;
    ctx.state.run = null;
    $('detail').scrollTop = 0;
    ctx.renderDetail(); // scans on the first show (loadContext)
  } else if (t.type === 'inbox') ctx.showInbox();
  else if (t.type === 'file' || t.type === 'diff') ctx.showFview(t);
  if (ctx.rpVisible()) ctx.rpEnsure(); // the panel follows the project of the active tab
}
/** History entry descriptor for reopenClosedTab (⌘⇧T) after a session ends (null for setup / Assistant / deleted). */
export function historyEntryOf(x) {
  if (!x) return null;
  if (x.type === 'term') {
    const inst = x.pty ? ctx.terms.get(x.pty) : null;
    const row = liveRow(x);
    const dir = x.dir || inst?.dir || row?.dir || null;
    const runId = x.runId || inst?.runId || row?.runId || null;
    if (!dir || !runId || window.zbAssistant?.isDir(dir)) return null;
    const entry = { type: 'run', dir, runId, title: x.title || inst?.head?.title || row?.title, agent: x.agent || inst?.agent || row?.agent };
    return { ...entry, key: tabKey(entry) };
  }
  if (x.type === 'chat') {
    const id = x.id || x.runId;
    if (!x.dir || !id || window.zbAssistant?.isDir(x.dir)) return null;
    const entry = { type: 'run', dir: x.dir, runId: id, title: x.title, agent: x.agent };
    return { ...entry, key: tabKey(entry) };
  }
  return null;
}
/** Whether a tab represents a currently live session (a live terminal or an open chat, including Assistant). */
export function isLiveSessionTab(t) {
  if (!t) return false;
  if (t.type === 'term') {
    const inst = ctx.terms.get(t.pty);
    return !!liveRow(t) || (!!inst && !inst.ended);
  }
  if (t.type === 'chat') {
    if (liveRow(t)) return true;
    if (t.history && !t.chat?.open) return false;
    return !!(t.chat && t.chat.open && !t.chat.failed);
  }
  return false;
}
/**
 * Removes a tab from the tab bar and disposes local view state WITHOUT killing any PTY or ending any session.
 * Used for internal cleanup (afterChatEnd, onPtyExit, pruneTabs, Assistant fresh chat) and "Keep in background".
 */
export function detachTab(key, opts = {}) {
  const { dismiss = false, record = true, closedEntry = null, endEmpty = true } = opts;
  const t = tabOf(key);
  if (!t || isPinned(t)) return false;
  // 231: a file with unsaved edits – asked first (× · ⌘W · the list of windows); the edits go only on "Discard"
  if (t.type === 'file' && ctx.fileDirty?.(key)) {
    ctx.confirmDlg(`“${t.path.split('/').pop()}” has unsaved changes. Close it and lose them?`, 'Discard changes', () => (ctx.dropEditor(key), detachTab(key, opts)));
    return 'asked';
  }
  const i = tabs.list.indexOf(t);
  const wasActive = tabs.active === key;
  const near = wasActive ? window.zbTabs.neighbour(barTabs(), key) : null; // the next tab on the bar (046), same project
  const fromInbox = wasActive && inboxScope(); // 182: the last Assistant's conversation closed → back to the Inbox
  if (wasActive) leaveWindow(t);
  if (dismiss) ctx.dismissTab(t);
  if (record) {
    const entry = closedEntry || t;
    ctx.closedStack.push(entry.key ? entry : { ...entry, key: tabKey(entry) });
  }
  ctx.unreadTabs.delete(t.key);
  tabs.list.splice(i, 1);
  if (t.type === 'term') ctx.disposeTerm(t.pty, { kill: false });
  if (t.type === 'chat' && endEmpty) ctx.endIfEmpty(t.chat);
  if (t.type === 'file' || t.type === 'diff') ctx.fv.data.delete(t.key), ctx.fv.source.delete(t.key), ctx.dropEditor?.(t.key);
  if (wasActive && ctx.isPhone()) {
    tabs.active = 'overview';
    ctx.mobGo(ctx.mobBackTarget(t)); // the screen the window was opened from
  } else if (wasActive && !near && fromInbox && t.type !== 'inbox') {
    tabs.active = 'overview';
    openTab({ type: 'inbox', title: 'Inbox' });
  } else if (wasActive) {
    const next = near || tabOf('overview');
    tabs.active = 'overview';
    activateTab(next.key); // also selects the next window's project
  } else {
    saveTabs();
    renderTabbar();
    ctx.renderLive();
  }
  return true;
}
/** Hides a live session's tab while keeping the session running in the background (reappears on new activity). */
function keepTabInBackground(t, row = null, afterAction = null) {
  const key = t?.key || (t?.type === 'term' ? `term:${t.pty}` : t?.type === 'chat' ? tabKey({ type: 'chat', dir: t.dir, id: t.id || t.runId }) : null);
  const tab = key ? tabOf(key) : null;
  if (tab) {
    const back = tab.type === 'term'
      ? { type: 'term', pty: tab.pty, dir: tab.dir, runId: tab.runId || ctx.terms.get(tab.pty)?.runId || row?.runId || null, agent: tab.agent, title: tab.title }
      : { type: 'chat', dir: tab.dir, id: tab.id, title: tab.title, agent: tab.agent };
    detachTab(tab.key, { dismiss: true, record: true, closedEntry: back, endEmpty: false });
    toast('Kept in background – under its project','info', { action: { label: 'Reopen', run: () => openTab(back) } });
  } else if (t || row) {
    ctx.dismissTab(row || t);
  }
  afterAction?.('kept');
}
/**
 * Unified close / end action for a live session (shared by tab ×, sidebar ×, terminal ⋯ End, and chat ⋯ End).
 * - Plain shell: ends immediately if idle/sleeping; asks confirmation if working.
 * - Agent session (term or chat, including Assistant): ends immediately if idle/open/sleeping; asks 3-way choice
 *   (Cancel / Keep in background / End session) if working or waiting.
 * - Terminal without history (!runId, e.g. installer/setup): always asks before ending.
 * Returns 'asked' when a confirmation dialog was opened, a Promise when ending runs, or false.
 */
export function endSessionTarget(target, { ask = true, afterAction = null, silent = false } = {}) {
  if (!target) return false;
  const type = target.type;
  if (type !== 'term' && type !== 'chat') return false;
  const pty = type === 'term' ? target.pty : null;
  const id = type === 'chat' ? target.id || target.runId : null;
  const key = target.key || (type === 'term' ? `term:${pty}` : tabKey({ type: 'chat', dir: target.dir, id }));
  const tab = tabOf(key);
  const inst = type === 'term' && pty ? ctx.terms.get(pty) : null;
  const row = liveRow(tab || { type, pty, dir: target.dir, id }) || (target.state ? target : null);
  const dir = target.dir || tab?.dir || inst?.dir || row?.dir || null;
  const runId = type === 'term' ? target.runId || tab?.runId || inst?.runId || row?.runId || null : id;
  const agent = target.agent || tab?.agent || inst?.agent || row?.agent || 'claude';
  const title = target.title || tab?.title || inst?.head?.title || row?.title || '';
  const state =
    type === 'term'
      ? row?.state || target.state || 'idle'
      : row?.state || target.state || (tab?.chat?.approvals?.length ? 'waiting' : tab?.chat?.busy ? 'working' : 'open');

  const runEnd = () => {
    const p =
      type === 'term'
        ? ctx.endPtySession({ pty, dir, runId, agent, title, silent })
        : ctx.endChatSession({ dir, id, silent });
    return p.then((ok) => {
      afterAction?.(ok);
      return ok;
    });
  };

  if (type === 'term' && !runId) {
    if (ask) {
      ctx.confirmDlg('The session is still running in this terminal. End it and close the window?', 'End and close', runEnd);
      return 'asked';
    }
    return runEnd();
  }
  if (type === 'term' && agent === 'shell') {
    if (ask && state === 'working') {
      ctx.confirmDlg('This shell is still running a command. End it?', 'End shell', runEnd);
      return 'asked';
    }
    return runEnd();
  }
  if (ask && (state === 'working' || state === 'waiting')) {
    const text =
      state === 'waiting'
        ? 'This session is waiting for your reply. End it, or keep it in the background?'
        : 'This session is still working. End it, or keep it running in the background?';
    const keep = () => {
      ctx.closeModal();
      keepTabInBackground(tab || target, row, afterAction);
    };
    const end = async () => {
      ctx.closeModal();
      await runEnd();
    };
    ctx.openModal(
      ctx.dialogBox(
        'Session is still active',
        h('div', { class: 'confirm-text' }, text),
        [
          h('button', { class: 'btn', onclick: ctx.closeModal, autofocus: true }, 'Cancel'),
          h('span', { class: 'spacer' }),
          h('button', { class: 'btn keep-bg-btn', onclick: keep }, 'Keep in background'),
          h('button', { class: 'btn primary danger-bg confirm-yes', onclick: end }, 'End session'),
        ],
        'small',
      ),
      (e) => {
        if (e.key === 'n') return ctx.closeModal(), true;
        return false;
      },
    );
    return 'asked';
  }
  return runEnd();
}
/** × of a tab: non-live tabs simply close (detachTab); live sessions go through endSessionTarget. */
export function closeTab(key, { ask = true, afterAction = null } = {}) {
  const t = tabOf(key);
  if (!t || isPinned(t)) return false;
  if (!isLiveSessionTab(t)) {
    const ok = detachTab(key);
    afterAction?.(ok);
    return ok;
  }
  return endSessionTarget(t, { ask, afterAction });
}
/**
 * ⌘W and the middle click on a tab (207 e2): never end a session – a live session's tab is hidden as with
 * "Keep in background" (dismissTab + detachTab), any other tab simply closes. Only × (tab, sidebar) ends a session.
 */
export function hideTab(key) {
  const t = tabOf(key);
  if (!t || isPinned(t)) return false;
  if (!isLiveSessionTab(t)) return detachTab(key);
  // a terminal without a history entry (setup / installer – nowhere to come back from): × rules apply (it asks)
  if (t.type === 'term' && !(t.runId || ctx.terms.get(t.pty)?.runId || liveRow(t)?.runId)) return closeTab(key);
  keepTabInBackground(t, liveRow(t));
  return true;
}
/** Whether a chat (project chat or Assistant's conversation) is live in the server's Active list (as liveRow). */
export function isLiveChat(dir, id) {
  return !!dir && !!id && !!liveRow({ type: 'chat', dir, id });
}
/** A live glow keeps its phase when its node is rebuilt (the pulse would restart on every refresh otherwise). */
export function syncGlow(root) {
  // the periods of zb-glow (2.2 s) and zb-wait (3.2 s) in style.css – 1800 made every rebuilt row jump in its
  // pulse. A node already running in phase (kept by patchKids) is left alone: a new delay would jump it.
  const now = Date.now();
  for (const [cls, ms] of [['working', 2200], ['waiting', 3200]]) {
    for (const el of root.querySelectorAll(`.glow-${cls}`)) {
      if (el.zbGlow === cls) continue;
      el.zbGlow = cls;
      el.style.animationDelay = `${-(now % ms)}ms`;
    }
  }
}
/** A tab's title from what its window knows (the chat's name, the run's name). */
export function retitleTab(t, title, agent) {
  if (!t || isPinned(t) || !title) return;
  if (t.title === title && (!agent || t.agent === agent)) return;
  t.title = title;
  if (agent) t.agent = agent;
  saveTabs();
  renderTabbar();
}
// ---------- a name that stays (030): double click on a tab, ✎ in rows / window heads, hold a row on the phone ----------
/** What a window renames: { dir, ref, title } – null without a history entry (add / improve terminals, Overview). */
export function renameTarget(t) {
  if (!t || !t.dir) return null;
  if (t.type === 'ext') return t.sid ? { dir: t.dir, ref: `ext-${ctx.agentOrShell(t.agent) === 'shell' ? 'claude' : ctx.agentOrShell(t.agent)}-${t.sid}`, title: t.title || '' } : null;
  if (t.type === 'chat') return t.id ? { dir: t.dir, ref: t.id, title: t.title || '' } : null;
  if (t.type === 'run' || t.type === 'term') return t.runId ? { dir: t.dir, ref: t.runId, title: ctx.plainTitle(t.title) } : null;
  return null;
}
const autoTitle = (name) => ctx.sessDisplay(name) || 'Session';
/** The new name everywhere at once: tabs, an open chat / terminal head; then the lists (Active, Recent, Overview) refresh. */
function applyRename(dir, r) {
  const title = r.locked ? r.name : autoTitle(r.name);
  for (const t of tabs.list) {
    if (t.dir !== dir || renameTarget(t)?.ref !== r.id) continue;
    t.title = title;
    if (t.chat?.ext) t.chat.ext.title = title;
    if (t.chat?.info) Object.assign(t.chat.info, t.type === 'ext' ? { title } : { name: r.name, nameLocked: r.locked });
  }
  for (const inst of ctx.terms.values()) if (inst.runId === r.id && inst.dir === dir && inst.head) inst.head.title = title;
  saveTabs();
  renderTabbar.sig = null;
  renderTabbar();
  if (ctx.chatV.dir === dir && (ctx.chatV.id === r.id || (ctx.chatV.ext && `ext-${ctx.chatV.ext.agent}-${ctx.chatV.ext.id}` === r.id))) ctx.renderChat();
  if (ctx.term.runId === r.id) ctx.paintTermHead();
  ctx.refresh();
}
async function saveRename(tg, name) {
  let r;
  try {
    r = await window.ccs.renameSession(tg.dir, tg.ref, name);
  } catch (e) {
    r = { ok: false, error: e.message };
  }
  if (!r?.ok) {
    toast(`✗ ${r?.error || 'could not rename'}`, 'err');
    return false;
  }
  applyRename(tg.dir, r);
  toast(r.locked ? `✓ renamed: "${r.name}" – the name stays` : `✓ back to the automatic name`, 'ok');
  return true;
}
/** The small rename dialog (phone, ✎): Enter saves, Esc / ‹ Back cancels, "Automatic name" unlocks. */
export function renameDlg(tg) {
  if (!tg) return;
  const input = h('input', { type: 'text', class: 'rename-input', maxlength: '120', value: tg.title || '', placeholder: 'Session name', 'aria-label': 'Session name', autofocus: true, enterkeyhint: 'done' });
  // 235 e2 (Doherty): Save says "Saving…" at once (the typed name stays if it fails); Automatic name closes at once –
  // nothing typed to lose, a failure comes as a toast
  const saveBtn = h('button', { class: 'btn primary rename-save', onclick: () => save() }, 'Save');
  const save = () =>
    busyBtn(saveBtn, 'Saving…', async () => {
      if (await saveRename(tg, input.value)) ctx.closeModal();
    });
  const auto = () => {
    ctx.closeModal();
    saveRename(tg, '');
  };
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.isComposing) {
      e.preventDefault();
      save();
    }
  });
  ctx.openModal(
    ctx.dialogBox(
      'Rename session',
      [input, h('div', { class: 'dim small rename-hint' }, 'The name stays – the first prompt, the summary and Continue never change it. Empty = the automatic name again.')],
      [h('button', { class: 'btn ghost', title: 'Back to the automatic name (first prompt)', onclick: auto }, 'Automatic name'), h('span', { class: 'spacer' }), h('button', { class: 'btn', onclick: ctx.closeModal }, 'Cancel'), saveBtn],
      'small rename-dlg',
    ),
  );
  requestAnimationFrame(() => input.select());
}
/** Double click on a tab: its title becomes a field (Enter saves, Esc / leaving it cancels). The phone gets the dialog. */
function editTabTitle(key) {
  const t = tabOf(key);
  const tg = renameTarget(t);
  if (!tg || tabs.editing === key) return;
  if (ctx.isPhone()) return renameDlg(tg);
  const lbl = [...$('tabs').querySelectorAll('.tab')].find((el) => el.dataset.key === key)?.querySelector('.tab-lbl');
  if (!lbl) return renameDlg(tg);
  tabs.editing = key; // no rebuild of the tab bar meanwhile (a live state change would drop the field)
  const input = h('input', { type: 'text', class: 'tab-edit', maxlength: '120', value: t.title || '', 'aria-label': 'Session name' });
  let done = false;
  // a press anywhere else cancels (not blur: the window behind the tab may take the focus while it loads – then the
  // field gets it back below)
  const outside = (e) => {
    if (e.target !== input) finish(false);
  };
  const finish = async (save) => {
    if (done) return;
    done = true;
    document.removeEventListener('mousedown', outside, true);
    document.removeEventListener('touchstart', outside, true);
    const v = input.value;
    if (save && v.trim() !== (t.title || '').trim()) await saveRename(tg, v);
    tabs.editing = null;
    renderTabbar.sig = null;
    const tabEl = lbl.closest('.tab');
    if (tabEl) tabEl.zbSig = null; // its label holds the field now – patchKids must not keep this node (084)
    renderTabbar();
  };
  input.addEventListener('keydown', (e) => {
    e.stopPropagation(); // never the app's single-key shortcuts / Esc of a layer
    if (e.key === 'Enter' && !e.isComposing) {
      e.preventDefault();
      finish(true);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      finish(false);
    }
  });
  for (const ev of ['click', 'mousedown', 'dblclick', 'auxclick']) input.addEventListener(ev, (e) => e.stopPropagation());
  document.addEventListener('mousedown', outside, true);
  document.addEventListener('touchstart', outside, true);
  lbl.replaceChildren(input);
  const grab = () => {
    if (done || document.activeElement === input) return;
    input.focus();
    input.select();
  };
  grab();
  setTimeout(grab, 60);
  setTimeout(grab, 400);
}
// the double click is counted here too: the first click may rebuild the tab bar, and a rebuilt node never gets the
// browser's dblclick
let lastTabClick = { key: null, at: 0 };
function tabClick(e, key) {
  if (e.detail >= 2 || (lastTabClick.key === key && Date.now() - lastTabClick.at < 450)) {
    lastTabClick = { key: null, at: 0 };
    return editTabTitle(key);
  }
  lastTabClick = { key, at: Date.now() };
  activateTab(key);
}
// a mouse wheel scrolls the bar sideways when its tabs do not fit (046: tabs keep a readable width instead of shrinking)
$('tabs').addEventListener(
  'wheel',
  (e) => {
    const el = $('tabs');
    if (el.scrollWidth <= el.clientWidth || Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;
    el.scrollLeft += e.deltaY;
    e.preventDefault();
  },
  { passive: false },
);
$('tabs').addEventListener('dblclick', (e) => {
  const el = e.target.closest?.('.tab');
  if (!el || e.target.closest('.tab-x, .tab-edit')) return;
  e.preventDefault();
  editTabTitle(el.dataset.key);
});
/** ✎ next to a name (stops the row's own click). */
export const renameBtn = (tg, cls = '') => (tg ? h('button', { class: `btn ghost tiny ren-btn ${cls}`, title: 'Rename – the name stays', 'aria-label': 'Rename', onclick: (e) => (e.stopPropagation(), renameDlg(tg)) }, I('edit')) : null);
// phone: holding a row (~0.55 s, finger still) opens the rename dialog; the click / mousedown that follows is swallowed
// (only while that finger is down and right after it lifts – a quick tap on the dialog's buttons must still work)
let holdAt = 0; // a hold fired, its finger is still down
let holdUp = 0; // when that finger lifted
const holding = () => holdAt > 0 || Date.now() - holdUp < 350;
const swallowAfterHold = (e) => {
  if (holding()) {
    e.stopPropagation();
    e.preventDefault();
  }
};
document.addEventListener('click', swallowAfterHold, true);
document.addEventListener('mousedown', swallowAfterHold, true);
const holdLifted = () => {
  if (!holdAt) return;
  holdAt = 0;
  holdUp = Date.now();
};
document.addEventListener('pointerup', holdLifted, true);
document.addEventListener('pointercancel', holdLifted, true);
/** menu (183): a function giving the right-click menu's items (a mouse) – a finger's hold keeps onHold / Rename. */
export function holdToRename(tg, onHold = null, menu = null) {
  if (!tg && !onHold && !menu) return {};
  let timer = null;
  let x = 0;
  let y = 0;
  const stop = () => {
    clearTimeout(timer);
    timer = null;
  };
  return {
    onpointerdown: (e) => {
      if (e.pointerType !== 'touch' || (!tg && !onHold)) return;
      x = e.clientX;
      y = e.clientY;
      stop();
      timer = setTimeout(() => {
        timer = null;
        holdAt = Date.now();
        navigator.vibrate?.(10);
        onHold ? onHold() : renameDlg(tg);
      }, 550);
    },
    onpointermove: (e) => {
      if (timer && Math.hypot(e.clientX - x, e.clientY - y) > 8) stop();
    },
    onpointerup: stop,
    onpointercancel: stop,
    oncontextmenu: (e) => {
      if (timer || holding()) return void e.preventDefault();
      const items = menu ? menu() : [];
      if (items.length) ctx.ctxMenu(e, items);
    },
  };
}
/** A tab restored from storage keeps an old title – the server's name of a renamed entry wins (Active / Recent). */
export function syncTabTitles() {
  // also a live terminal titled by its first prompt (promptTitle) – its tab and head drop "New session · 14:32"
  const rows = [...(ctx.state.act?.active || []), ...(ctx.state.act?.recent || [])].filter((a) => (a.named || a.promptTitle) && a.runId);
  if (!rows.length) return;
  let changed = false;
  for (const t of tabs.list) {
    const tg = renameTarget(t);
    const a = tg && rows.find((x) => x.dir === t.dir && x.runId === tg.ref);
    if (a && t.title !== a.title) {
      t.title = a.title;
      changed = true;
      for (const inst of ctx.terms.values()) {
        if (inst.runId !== a.runId || inst.dir !== a.dir || !inst.head) continue;
        inst.head.title = a.title;
        if (ctx.term === inst) ctx.paintTermHead();
      }
    }
  }
  if (changed) saveTabs();
}

/** Drops session tabs (term / chat) whose live entry is gone from Active (reload or ended on another device). */
export function pruneTabs() {
  const act = ctx.state.act;
  if (!act || !Array.isArray(act.active)) return;
  const doneSeq = ctx.state.actDoneSeq || 0;
  const liveTerms = new Set([...act.active, ...(act.assistant?.chats || [])].filter((a) => a.type === 'term').map((a) => a.pty)); // 223: + the Assistant's
  const liveChats = new Set([
    ...act.active.filter((a) => a.type === 'chat' && a.dir && a.runId).map((a) => tabKey({ type: 'chat', dir: a.dir, id: a.runId })),
    ...(act.assistant?.chats || []).filter((c) => c.open !== false && c.dir && c.runId).map((c) => tabKey({ type: 'chat', dir: c.dir, id: c.runId })),
  ]);
  for (const t of [...tabs.list]) {
    if (t.type === 'term') {
      if (liveTerms.has(t.pty)) continue;
      const inst = ctx.terms.get(t.pty);
      // Keep locally live instances (e.g. setup terminals without a project dir) or tabs kept open for lost/error
      if (inst && (!inst.ended || inst.lost || inst.keepEnded)) continue;
      if (doneSeq > 0 && (t.bornSeq || 0) >= doneSeq) continue;
      detachTab(t.key, { record: false });
    } else if (t.type === 'chat') {
      if (liveChats.has(t.key)) {
        delete t.history;
        continue;
      }
      if (t.history) continue; // ended chat opened intentionally from Recent / Timeline
      if (t.chat?.sending || t.chat?.busy) continue;
      if (doneSeq > 0 && (t.bornSeq || 0) >= doneSeq) continue;
      detachTab(t.key, { record: false, endEmpty: false });
    }
  }
}

// the live state of a window, from the server's Active list (021) or Assistant's open chats: working · waiting · idle · null
export function liveRow(t) {
  const act = ctx.state.act;
  const a = act?.active;
  if (!a) return null;
  if (t.type === 'term') return [...a, ...(act.assistant?.chats || [])].find((x) => x.type === 'term' && x.pty === t.pty) || null;
  if (t.type === 'chat') {
    const id = t.id || t.runId;
    const hit = a.find((x) => x.type === 'chat' && x.runId === id && x.dir === t.dir);
    if (hit) return hit;
    if (window.zbAssistant?.isDir(t.dir)) return (act.assistant?.chats || []).find((x) => x.runId === id && x.open !== false) || null;
    return null;
  }
  if (t.type === 'run') return a.find((x) => (x.type === 'run' || x.type === 'chat') && x.runId === t.runId && x.dir === t.dir) || a.find((x) => x.type === 'term' && x.runId === t.runId && x.dir === t.dir) || null;
  return null;
}
export const liveStateOf = (t) => liveRow(t)?.state || null;
export const glowCls = (st) => (st === 'working' ? 'glow-working' : st === 'waiting' ? 'glow-waiting' : st === 'idle' ? 'live-idle' : st === 'sleeping' ? 'live-idle live-asleep' : '');
export const liveSig = () => (ctx.state.act?.active || []).map((a) => `${a.type}${a.runId || a.pty}${a.state}`).join('|');
export const AGENT_ICON = { claude: ['C', 'Claude Code'], hermes: ['H', 'Hermes Agent'], antigravity: ['A', 'Google Antigravity'], codex: ['X', 'OpenAI Codex'], shell: ['$', 'Shell'] };
export const agentIcon = (agent) => {
  const [ic, label] = AGENT_ICON[agent] || AGENT_ICON.claude;
  return h('span', { class: `agent-ic agent-${agent in AGENT_ICON ? agent : 'claude'}`, title: label, 'aria-label': label }, ic === '$' ? I('terminal', 14) : ic);
};
/**
 * a session shown outside its project (Active, Recent, All projects → Recent activity) – the project's avatar (the
 * coloured letter of the project list) with the agent as a small badge in its corner (an automation run: a clock).
 */
export function projAvatar(project, agent, { run = false } = {}) {
  const name = String(project || '?');
  const ag = run ? 'run' : agent in AGENT_ICON ? agent : 'claude';
  const [ic, label] = run ? ['', 'Automation run'] : AGENT_ICON[ag];
  return h(
    'span',
    { class: 'sq av', bg: swatch(name), title: `${name} · ${label}`, 'aria-label': `${name} · ${label}` },
    name.slice(0, 1).toUpperCase(),
    h('span', { class: `av-badge agent-${ag}`, 'aria-hidden': 'true' }, run ? I('clock', 9) : ic === '$' ? I('terminal', 9) : ic),
  );
}
const isAsst = (t) => (t.type === 'chat' || t.type === 'term') && !!window.zbAssistant?.isDir(t.dir);
const TYPE_IC = { overview: 'folder', inbox: 'inbox', run: 'clock', task: 'clock', file: 'file', diff: 'diff', context: 'robot' };
export function tabLabel(t) {
  if (t.type === 'all') return 'All projects';
  if (t.type === 'overview') return ctx.selName() ? `Overview · ${ctx.selName()}` : 'Overview';
  if (t.type === 'inbox') return 'Inbox';
  if (t.type === 'context') return t.dir ? `${t.dir.split('/').pop()} · Context` : 'Global context'; // 070 M2
  if (t.type === 'file' || t.type === 'diff') return `${t.path.split('/').pop()}${t.type === 'diff' ? (t.staged ? ' · staged' : ' · diff') : ''}`;
  if (isAsst(t)) return 'Assistant'; // 168 e2: not a project's chat
  const proj = t.dir ? t.dir.split('/').pop() : '';
  const title = ctx.plainTitle(t.title) || (t.type === 'term' ? 'Terminal' : t.type === 'run' ? 'Run' : t.type === 'task' ? 'Automation' : 'Chat');
  return proj ? `${proj} · ${title}` : title;
}
function tabIcon(t) {
  if (isAsst(t)) return h('span', { class: 'agent-ic asst-tab-ic' }, I('sparkle', 13)); // 168 e2
  if (t.type === 'chat' || t.type === 'ext' || t.type === 'term') return agentIcon(t.agent || 'claude');
  if (t.type === 'all') return h('span', { class: 'agent-ic all-tab-ic' }, I('grid'));
  return h('span', { class: 'agent-ic' }, I(TYPE_IC[t.type] || 'dot', 14));
}
/** "3m", "1h 05m" since an ISO time – the Active list (client side, so it never changes the render signature). */
export function since(iso) {
  if (!iso) return '';
  const s = Math.max(0, Math.round((Date.now() - new Date(iso)) / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
}
export function reopenClosedTab() {
  const t = ctx.closedStack.pop();
  if (!t) return toast('No recently closed tabs', 'info');
  if (t.type === 'term' && t.pty) {
    const live = !!liveRow(t) || (ctx.terms.has(t.pty) && !ctx.terms.get(t.pty)?.ended);
    if (!live && t.dir && t.runId) return openTab({ type: 'run', dir: t.dir, runId: t.runId, title: t.title, agent: t.agent });
    return ctx.attachTerm(t.pty, { dir: t.dir, runId: t.runId, agent: t.agent, title: t.title });
  }
  openTab(t);
}
/** Batch close (Close other tabs / Close tabs to the right): asks once if any live sessions would be ended. */
function closeTabsBatch(targets) {
  const list = targets.filter((t) => !isPinned(t));
  if (!list.length) return;
  const live = list.filter((t) => isLiveSessionTab(t));
  const plain = list.filter((t) => !isLiveSessionTab(t));
  const closePlain = () => {
    const dirty = plain.filter((t) => ctx.fileDirty?.(t.key)); // 231: one question for all of them
    for (const t of plain) if (dirty.length < 2 || !dirty.includes(t)) detachTab(t.key);
    if (dirty.length > 1) ctx.confirmDlg(`${dirty.length} files have unsaved changes. Close them and lose the changes?`, 'Discard changes', () => dirty.forEach((t) => (ctx.dropEditor(t.key), detachTab(t.key))));
  };
  if (!live.length) return closePlain();
  const n = live.length;
  const more = plain.length ? ` and close ${plain.length} other tab${plain.length === 1 ? '' : 's'}` : '';
  const msg =
    n === 1
      ? `End 1 live session (${ctx.plainTitle(live[0].title) || tabLabel(live[0])})${more}? Ended sessions stay in the history.`
      : `End ${n} live sessions${more}? Ended sessions stay in the history.`;
  const yesLbl = n === 1 ? 'End 1 session and close' : `End ${n} sessions and close`;
  ctx.confirmDlg(msg, yesLbl, async () => {
    closePlain();
    const silent = live.length > 1;
    const results = await Promise.all(live.map((t) => endSessionTarget(t, { ask: false, silent })));
    if (silent) {
      const ok = results.filter(Boolean).length;
      if (ok) toast(`✓ ended ${ok} session${ok === 1 ? '' : 's'}`, 'ok');
    }
  });
}
function closeOtherTabs(keepKey) {
  closeTabsBatch([...barTabs()].filter((t) => !isPinned(t) && t.key !== keepKey));
}
function closeRightTabs(fromKey) {
  const list = barTabs();
  const idx = list.findIndex((t) => t.key === fromKey);
  if (idx < 0) return;
  closeTabsBatch(list.slice(idx + 1));
}
function closeTabTip(t, st = liveStateOf(t)) {
  if (!isLiveSessionTab(t)) return 'Close';
  if (t.type === 'term' && t.agent === 'shell') return st === 'working' ? 'End shell (asks while a command is running)' : 'End shell';
  if (st === 'working' || st === 'waiting') return 'End session or keep in background';
  return 'End session (stays in history)';
}
function closeTabLabel(t) {
  if (!isLiveSessionTab(t)) return 'Close tab';
  return t.type === 'term' && t.agent === 'shell' ? 'End shell' : 'End session';
}
function tabContextMenu(e, t) {
  if (isPinned(t)) return;
  const live = isLiveSessionTab(t);
  const canKeepBg = live && (t.type === 'chat' || (t.type === 'term' && t.agent !== 'shell' && !!(t.runId || ctx.terms.get(t.pty)?.runId || liveRow(t)?.runId)));
  const items = [
    [ctx.menuItem(closeTabLabel(t)), () => closeTab(t.key)],
    ...(canKeepBg ? [[ctx.menuItem('Keep in background', 'Hide this tab – the session keeps running'), () => keepTabInBackground(t, liveRow(t))]] : []),
    [ctx.menuItem('Close other tabs'), () => closeOtherTabs(t.key)],
    [ctx.menuItem('Close tabs to the right'), () => closeRightTabs(t.key)],
  ];
  const rn = renameTarget(t);
  if (rn) items.unshift([ctx.menuItem('Rename…'), () => renameDlg(rn)]);
  const br = (t.type === 'term' || t.type === 'chat') && ctx.branchItem(t); // 185
  if (br) items.unshift(br);
  const mark = (t.type === 'term' || t.type === 'chat') && ctx.markUnreadItem(t); // 183
  if (mark) items.unshift(mark);
  if (ctx.closedStack.size()) items.push([ctx.menuItem('Reopen closed tab', null, IS_MAC ? '⌘⇧T' : 'Ctrl+Shift+T'), reopenClosedTab]);
  ctx.ctxMenu(e, items);
}
/** a tab bar wider than its room scrolls – the edge with more tabs behind it fades out (style.css #tabs.fade-*). */
export function tabsFade() {
  const el = $('tabs');
  if (!el) return;
  const more = el.scrollWidth - el.clientWidth;
  el.classList.toggle('fade-l', more > 1 && el.scrollLeft > 1);
  el.classList.toggle('fade-r', more > 1 && el.scrollLeft < more - 1);
}
export function renderTabbar() {
  if (tabs.editing) return; // a tab's title is being edited (030)
  const n = tabs.list.filter((t) => !isPinned(t)).length;
  const shown = barTabs();
  const short = !window.zbTabs.allScope(curTab());
  const sig = JSON.stringify([shown.map((t) => [t.key, t.title, t.agent, liveStateOf(t), ctx.unreadTabs.has(t.key), ctx.isMarkedUnread(t), !!ctx.fileDirty?.(t.key)]), tabs.active, ctx.state.dir, ctx.selName()]);
  if (sig === renderTabbar.sig) return;
  renderTabbar.sig = sig;
  // a tab that did not change stays the same node (patchKids) – one session changing its state does not rebuild
  // the whole bar under a finger scrolling it, nor restart the other tabs' glow
  patchKids(
    $('tabs'),
    shown.map((t, i) => {
      const st = liveStateOf(t);
      const on = t.key === tabs.active;
      const unread = (!on && ctx.unreadTabs.has(t.key)) || ctx.isMarkedUnread(t); // 183: a mark by hand shows on the open tab too
      const label = tabLabel(t);
      const pin = isPinned(t);
      const el = h(
        'div',
        {
          class: `tab tab-${t.type}${pin ? ' tab-pin' : ''}${on ? ' on' : ''}${unread ? ' unread' : ''}${ctx.fileDirty?.(t.key) ? ' fe-dirty' : ''} ${glowCls(st)}`,
          role: 'tab',
          'aria-selected': on ? 'true' : 'false',
          'aria-label': pin ? label : null,
          title: `${label}${i < 9 ? `  (${navigator.platform.includes('Mac') ? '⌘' : 'Ctrl+'}${i + 1})` : ''}${st === 'waiting' ? ' – waiting for you' : st === 'working' ? ' – working' : st === 'sleeping' ? ' – sleeping, resumes when opened' : unread ? ' – done, new reply' : ''}${renameTarget(t) ? '\nDouble click to rename · Right-click for actions' : ''}`,
          'data-key': t.key,
          'data-row': `tab:${t.key}`,
          tabindex: on ? '0' : '-1',
          onclick: (e) => tabClick(e, t.key),
          onauxclick: (e) => e.button === 1 && hideTab(t.key),
          oncontextmenu: (e) => tabContextMenu(e, t),
        },
        pin && t.type === 'overview' && ctx.selName() ? h('span', { class: 'sq pin-sq', bg: swatch(ctx.selName()), 'aria-hidden': 'true' }, ctx.selName().slice(0, 1).toUpperCase()) : tabIcon(t),
        pin ? null : h('span', { class: 'tab-lbl' }, short && t.dir && t.dir === ctx.state.dir ? window.zbTabs.shortLabel(label, t.dir) : label),
        // 151 e2: the state dot of every list (working · waiting for you · done unread · sleeping); a read "done" has none
        st && st !== 'idle' && st !== 'open' ? stateMark(st, { dotOnly: true }) : unread ? stateMark('idle', { unread: true, dotOnly: true }) : null,
        pin ? null : h('button', { class: 'tab-x', title: closeTabTip(t, st), 'aria-label': closeTabLabel(t), onclick: (e) => (e.stopPropagation(), closeTab(t.key)) }, I('close')),
      );
      return withSig(el, t, !!ctx.fileDirty?.(t.key));
    }),
  );
  const onKey = `${tabs.active}\n${curTab()?.title || ''}`;
  if (renderTabbar.active !== onKey) $('tabs').querySelector('.tab.on')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  renderTabbar.active = onKey;
  tabsFade();
  const tabListBtn = $('tabListBtn');
  if (tabListBtn) {
    const overflow = shown.length > 5 || $('tabs').scrollWidth > $('tabs').clientWidth + 4;
    tabListBtn.classList.toggle('hidden', !overflow);
    tabListBtn.title = `All open tabs (${n})`;
  }
  const waiting = tabs.list.some((t) => liveStateOf(t) === 'waiting');
  fill($('winBtn'), I('windows'), String(n));
  $('winBtn').className = `btn ghost win-btn${n ? '' : ' none'}${waiting ? ' glow-waiting' : ''}`;
  $('winBtn').title = `${n} open window${n === 1 ? '' : 's'}`;
  syncGlow($('tabbar'));
  syncGlow($('topbar'));
}
/** Phone: the open windows as a list (the tab bar of a wide screen) – a dialog, so Back closes it. */
export function windowsDlg() {
  const refreshWinDlg = () => {
    if (!ctx.modalOpen() || !$('modal').querySelector('.windows-dlg')) return;
    if (tabs.list.some((x) => !isPinned(x))) windowsDlg();
    else ctx.closeModal();
  };
  const row = (t) =>
    h(
      'div',
      { class: `win-row ${glowCls(liveStateOf(t))}${t.key === tabs.active ? ' on' : ''}`, ...kbRow(`win:${t.key}`), onclick: () => (ctx.closeModal(), activateTab(t.key)) },
      tabIcon(t),
      h('span', { class: 'win-lbl' }, tabLabel(t)),
      liveStateOf(t) || ctx.unreadTabs.has(t.key) ? stateMark(liveStateOf(t) || 'idle', { unread: ctx.unreadTabs.has(t.key) && t.key !== tabs.active }) : null, // 151 e2
      isPinned(t)
        ? null
        : h(
            'button',
            {
              class: 'x',
              title: closeTabTip(t),
              'aria-label': closeTabLabel(t),
              onclick: (e) => {
                e.stopPropagation();
                const btn = e.currentTarget;
                const res = closeTab(t.key);
                if (res === 'asked') return; // confirmation dialog replaced windowsDlg
                if (res && typeof res.then === 'function') {
                  btn.disabled = true;
                  res.finally(refreshWinDlg);
                  return;
                }
                refreshWinDlg();
              },
            },
            I('close'),
          ),
    );
  ctx.openModal(ctx.dialogBox('Windows', [tabs.list.map(row), h('button', { class: 'btn primary win-new', onclick: () => (ctx.closeModal(), ctx.sessionDlg()) }, '+ New session')], null, 'small windows-dlg'));
}

