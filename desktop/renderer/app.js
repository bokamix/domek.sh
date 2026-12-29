// domek.sh desktop – renderer (plain DOM, no framework). All data comes from window.ccs (preload bridge).
import './app/machine-split.js';
import './app/machine.js'; // 260: first – whose memory localStorage is
import './offline-store.js';
import './app/far-link.js';
import './web-api.js';
import './diag.js';
import './term-kit.js';
import './gestures.js';
import './viewport.js';
import './viewer.js';
import './tab-scope.js';
import './project-split.js';
import './notch-model.js';
import './plain-errors.js';
import './timeline.js';
import './whats-new.js';
import './usage.js';
import './assistant.js';
import './msg-out.js';
import './qr.js';
import './ux-plus.js';
import './dictation.js';
import { register } from './app/ctx.js';
import { $, I, h, mark, toast } from './app/helpers.js';
import {
  emptyHome, learnAuto, learnDlg, learnHint, learnLoad, learnV, loadUpdate, onb, onbSync, onboarded,
  renderCodeUpdate, renderOldServer, renderUpdate, resumeOnboarding, upd, updatesSec,
} from './app/updates-onboarding.js';
import {
  closeModal, confirmDlg, dialogBox, handleModalKey, loadHermesSub, modalOpen, openModal, settingsDlg, subLabel,
} from './app/settings.js';
import { connectPhoneDlg, maybeInstallGuide, ntfySec, phonePairingSec, telegramSec, thisDevice } from './app/phone-pairing.js';
import {
  AGENT_STATE, agentLetter, agentMissing, agentSetup, agentSetupEnded, agentsDlg, agentsFirstRun, agentsInfo,
  agentsList, cmdBox, installLink, loadAgents,
} from './app/agents-modal.js';
import { mentionCheck, mentionKey, openFindBar, projShortcut, runAction, shortcutsDlg, tabShortcut } from './app/palette.js';
import {
  canReveal, closeCtxMenu, copyPath, copyText, ctxMenu, fileAction, finderMac, fv, layoutDragging,
  openFileTab, openFresh, renderRpanel, revealLabel, rp, rpEnsure, rpInit, rpPoll, rpVisible, canShowFolder, closeFiles, showFolder, showFview, toggleRp,
} from './app/right-panel.js';
import {
  backBtn, closeLayer, gestureHeld, nav, onShellUpdate, openLayers, restoredDrafts, scheduleNav, takeReloadView,
} from './app/phone-gestures.js';
import {
  SLEEP_TIP, STATE_TXT, activeOfTab, ago, allContinueEl, dismissTab, endChatSession, endPtySession, endRow,
  closeStatusPop, exitWaiters, menuItem, openActive, plural, projMoreBtn, renderLive, renderSidebar, renderStatus, schedState,
  setDismissed, sinceOf, statusSettings, syncAutoTabs, tabDismissed, tabForActive, taskMenuItems, tickTimes,
  userEndingPtys,
} from './app/sidebar.js';
import {
  RUN_KIND, histRow, infoTip, mainAgentItems, isAsstTerm, openAssistant, openTimeline, overviewShown, renderMain, syncAssistantChat,
  syncAssistantTerm,
  asstMixed,
  asstAgentTag,
} from './app/overview.js';
import {
  SESS_KIND, autoLine, autoStatus, deleteRunDlg, elsewhereGroup, fullDate, histLegend, miniHistory, openTaskView, outsideTip,
  oldChatContinue, plainTitle, relTime, renderDetail, rescan, section, sessDisplay, sessTitle, sessionRow, stopRun, takeOver, whenLabel,
} from './app/automations.js';
import { openContext, renderContextView } from './app/context-apply.js';
import {
  AGENT_ICON, activateTab, agentIcon, barTabs, closeTab, curTab, detachTab, endSessionTarget, glowCls,
  hideTab, historyEntryOf, holdToRename, homeDir, inboxScope, isLiveChat, isLiveSessionTab, isPinned, leaveWindow, liveRow, liveSig,
  liveStateOf, loadTabs, oldChatAsRun, openTab, projAvatar, pruneTabs, renameBtn, renameDlg, renameTarget, renderTabbar,
  reopenClosedTab, retitleTab, saveTabs, showWindow, sideProjSel, since, syncGlow, syncTabTitles, tabKey, tabLabel,
  tabOf, tabs, tabsFade, windowsDlg,
} from './app/tabs.js';
import {
  answerForm, automationsCard, fileKindOf, fileTile, fmtSize, inboxPoll, inboxV, kindIc, loadAll, openFileSrc,
  originTag, originTitle, outputTile, pilotMore, pilotMoreOpen, pilotSections, renderAll, renderInbox, setPilotMore,
  showAll, showInbox, syncSideSel, thumbNode, thumbs, typingAnswer,
} from './app/inbox-pilot.js';
import { deleteTaskDlg, taskDialog } from './app/automation-edit.js';
import { addFolder, approveDlg, hideProjectDlg, projectDialog } from './app/projects.js';
import {
  assistantLimit, branchItem, branchParentTitle, branchSession, branchTarget, canMarkUnread, curDir, isMarkedUnread,
  markUnreadItem, notchV, openHashTarget, pollInboxHidden, pollTick, projOf, recentLimit, refresh, runKey, runNow,
  projCache, selName, selectProject, selectRun, selectTask, setAssistantLimit, setDir, setDrawer, setMarkedUnread, setNotchOn, setRecentLimit,
  tickClocks, toggle, unreadOf, unreadSig, openInboxTarget,
} from './app/data.js';
import { initMachines, loadMachines, machineItems, machinesChanged, openLink } from './app/machines.js'; // 260
import { initMainWatch } from './app/main-watch.js';
import { hopEl, paintHop } from './app/session-hop.js'; // 221
import { prMenuItems } from './app/pr-review.js'; // 220
import { apChatShown, apChatTo, apCrowded, apInit, apSheetOpen, apShown, apWidth, openPing, toggleAp } from './app/assistant-panel.js'; // 210 e2, e3, 236
import { decisionsFromMenu, decisionsOpen, decisionsShortcut, showDecisions, toggleDecisions } from './app/decisions.js'; // 230: ⌘D
import {
  chatFlushQueue, chatPoll, chatQScope, chatV, coarse, copyStr, endIfEmpty, hideChat, inboxTotal, isPhone, md, mob,
  mobBack, mobBackTarget, mobGo, mobSetPage, mobTab, mobTrack, newMenu, openChat, openExternal, renderChat,
  sessionDlg, setChatV, setQueued, showChat, syncMobNav, tokSpans, toolGroup, updateTitle, workingNode,
} from './app/chat.js';
import {
  HEAD_STATE, approvalNode, bgActive, bgCard, bgMap, closeSub, convEnd, convState, convStop, convTitle, entryNodes,
  isShell, legacyBg, openSub, permText, renderChatNotice, subBack, subV, subsBar, waitRow,
} from './app/conversation.js';
import {
  ATT_BYTES, ATT_MAX, afterChatEnd, attNodes, autoGrow, chatMenuItems, chatSendNow, chatSkeleton, chatTextBack,
  enterAnim, inputCap, linkedLink, linkedStat, linkedThumbs, linkedUsable, openLinkedPath, readDataUrl, renderAtt, renderChatQueue, syncSessionOpen, termDict,
  uploadOne,
} from './app/conversation-files.js';
import {
  TERM_AGENT, applyAllTermAppearance, attachTerm, disposeTerm, fitInst, hideTerm, menuLabel, openTerm, paintTermHead,
  paintTermState, setTerm, setTermState, showTerm, term, termFitSoon, termHasText, termLoaded, termMenuItems, terms,
} from './app/terminal.js';
import {
  blankAnswers, clarifyCard, dropOuts, focusTerm, growTermInput, isModeKey, keptOuts, modeKeyLabel, outSentAgain, outsOf,
  pickTermMode, questionReady, seedOut,
  renderTermMsgs, renderTermText, setTermMode, termFlushQueued, termSendNow, termInputHint, termMsgsPoll, termOutsEnded, termStop, toggleTermMode,
  touchUI, updateTermBar,
} from './app/terminal-touch.js';
import { chatRetry, flushMsgReports, forgetMsg, msgStates, replaceMsg, reportMsg, setChatRetry } from './app/message-log.js';
import { keptNote, openMessageLog, renderNotDelivered, syncNotDelivered } from './app/not-delivered.js';
import { addTermFiles, dropTermFilesToPty, openSession, renderTermAtt } from './app/terminal-files.js';

const state = { snap: null, dir: null, proj: null, task: null, runId: null, run: null, busy: false, screenshot: false };
const ux = window.zbUx || {};
const draftStore = ux.createDraftStore ? ux.createDraftStore() : { get: () => '', set: () => {}, del: () => {} };
const closedStack = ux.createClosedStack ? ux.createClosedStack() : { push: () => {}, pop: () => null, size: () => 0 };
const promptHist = ux.createPromptHistory ? ux.createPromptHistory() : { push: () => {}, prev: () => null, next: () => null, reset: () => {} };
// 146 e2: messages not sent from Messages (per live session) and the chats' queued follow-ups survive a reload
const noStore = { get: () => [], set: () => {}, scopes: () => [] };
const outStore = window.zbMsgOut?.store ? window.zbMsgOut.store(window.localStorage, 'zb.outbox.v1') : noStore;
const chatQStore = window.zbMsgOut?.store ? window.zbMsgOut.store(window.localStorage, 'zb.chatq.v1') : noStore;
const unreadTabs = new Set();
const prevLiveStates = new Map(); // tab key -> live state (for unread tab dot when background session finishes)
const deferredRender = new Set(); // logs whose DOM rebuild was deferred because user is selecting text
let projFilterText = '';
let projCollapsed = false;
function hasSelectionIn(el) {
  if (!el) return false;
  const sel = window.getSelection?.();
  if (!sel || sel.isCollapsed || !sel.rangeCount) return false;
  const r = sel.getRangeAt(0);
  return el.contains(r.startContainer) || el.contains(r.endContainer);
}
document.addEventListener('selectionchange', () => {
  if (!deferredRender.size) return;
  const sel = window.getSelection?.();
  if (sel && !sel.isCollapsed) return;
  const run = [...deferredRender];
  deferredRender.clear();
  for (const fn of run) try { fn(); } catch {}
});
// sessions layout – one: "By project" (sessions nested under their project in a fixed order, Needs you on top).
// The "Classic" flat Active list is gone (240 e2); a stored `sessionsLayout: 'classic'` pref is ignored.
const sideTreeOpen = Object.create(null); // dir -> the user's own open / closed for a project's sessions
function applyUxPrefs() {
  document.body.classList.toggle('compact', ux.getPref?.('density') === 'compact');
  document.body.classList.add('zb-tree');
}
applyUxPrefs();

window.zbDiag?.init?.({
  h,
  I,
  mark,
  isPhone: () => isPhone(),
  openModal: (d) => openModal(d),
  dialogBox: (...a) => dialogBox(...a),
});

// ---------- agent registry helpers ----------
let formOpts = null;
// every agent's names and flags come from the server (FORM_OPTIONS.agents – the registry in src/agents/); the
// page keeps no list of its own. Loaded before the first snapshot (refresh); until then an agent shows as its id.
// An unknown agent / none reads as Claude Code's (as on the server: agentOf).
let agentInfoList = [];
const agentKnown = (a) => agentInfoList.some((x) => x.id === a);
const agentInfo = (a) => agentInfoList.find((x) => x.id === a) || agentInfoList.find((x) => x.id === 'claude') || { id: 'claude', label: a || 'claude', short: a || 'claude', bin: a || 'claude', tag: '', freeModel: false, modelPlaceholder: '', bypassOnly: false, noCostNote: '—', chat: true, chatModes: [], review: true, continueAsChat: true, messagesSource: 'claude' };
async function loadAgentInfo() {
  if (agentInfoList.length) return;
  try {
    formOpts ||= await window.ccs.formOptions();
    agentInfoList = Array.isArray(formOpts?.agents) ? formOpts.agents : [];
  } catch {}
}
/** An agent of the registry or "shell" as given, else 'claude'. */
const agentOrShell = (a) => (a === 'shell' || agentKnown(a) ? a : 'claude');
/** The agent a chat runs on: one with a chat part, else Claude Code (an Antigravity conversation has no chat). */
const chatAgent = (a) => (agentKnown(a) && agentInfo(a).chat ? a : 'claude');
/** Not the default agent (Claude Code): has a tag of its own. */
const otherAgent = (a) => agentKnown(a) && !!agentInfo(a).tag;
const AGENT_NAMES = new Proxy({}, { get: (_, id) => (typeof id === 'string' && agentKnown(id) ? agentInfo(id).label : undefined), has: (_, id) => agentKnown(id) });
// the agent of an automation / a run – short label, full name, CLI
const runAgent = (a) => {
  const x = agentInfo(a);
  return [x.short, x.label, x.bin];
};
const AGY_MODE_FLAGS = { auto: '--mode auto', acceptEdits: '--mode accept-edits', plan: '--mode plan', bypassPermissions: '--dangerously-skip-permissions' };
const agyModeLabel = (m) => `${m || 'auto'} (${AGY_MODE_FLAGS[m || 'auto'] || 'agy settings'})`;
// a run's permission mode as its agent's flags (by adapter id)
// Codex: no sandbox flag from domek.sh – its config.toml decides, bypassPermissions has its own flag
const codexModeLabel = (m) => (m === 'bypassPermissions' ? `${m} (--dangerously-bypass-approvals-and-sandbox)` : `${m || 'auto'} (Codex config.toml)`);
const MODE_LABEL = { antigravity: agyModeLabel, codex: codexModeLabel };
const AGENT_NAME = new Proxy({}, { get: (_, id) => (typeof id === 'string' && agentKnown(id) ? agentInfo(id).short : undefined), has: (_, id) => agentKnown(id) });
const AGENT_FULL = new Proxy({}, { get: (_, id) => (id === 'shell' ? 'Shell' : typeof id === 'string' && agentKnown(id) ? agentInfo(id).label : undefined), has: (_, id) => id === 'shell' || agentKnown(id) });

function render() {
  renderStatus();
  renderSidebar();
  renderMain();
  renderDetail();
  renderRpanel();
}

// ---------- shell chrome listeners ----------
$('addFolder').addEventListener('click', addFolder);
$('rescan').addEventListener('click', rescan);
$('projToggle')?.addEventListener('click', () => ((projCollapsed = !projCollapsed), renderSidebar()));
$('projFilter')?.addEventListener('input', (e) => ((projFilterText = e.target.value), renderSidebar()));
$('tabListBtn')?.addEventListener('click', windowsDlg);
$('tabs')?.addEventListener('scroll', tabsFade, { passive: true });
window.addEventListener('resize', tabsFade);
$('mobNav')?.addEventListener('click', (e) => {
  const b = e.target.closest('.mob-tab');
  if (!b) return;
  mobTab(b.dataset.mob); // tabs switch screens (each keeps its place), New is an action
});
$('termMore').addEventListener('click', (e) => ctxMenu(e, termMenuItems(), { below: true, back: focusTerm }));
$('menuBtn').addEventListener('click', () => setDrawer(!document.body.classList.contains('drawer')));
$('scrim').addEventListener('click', () => setDrawer(false));
$('winBtn').addEventListener('click', windowsDlg);
$('tabNew').addEventListener('click', () => sessionDlg());

// ---------- shared module registry ----------
register({
  chatRetry, dropOuts, flushMsgReports, forgetMsg, keptNote, keptOuts, msgStates, openMessageLog, replaceMsg, outSentAgain, outsOf,
  renderNotDelivered, reportMsg, seedOut, setChatRetry, syncNotDelivered, termOutsEnded,
  AGENT_FULL, AGENT_ICON, AGENT_NAME, AGENT_NAMES, AGENT_STATE, ATT_BYTES, ATT_MAX, HEAD_STATE,
  MODE_LABEL, RUN_KIND, SESS_KIND, SLEEP_TIP, STATE_TXT, TERM_AGENT,
  activateTab, activeOfTab, addFolder, addTermFiles, afterChatEnd, agentIcon, agentInfo, agentKnown, agentLetter,
  agentMissing, agentOrShell, agentSetup, agentSetupEnded, agentsDlg, agentsInfo, agentsList, ago, allContinueEl,
  answerForm, applyAllTermAppearance, applyUxPrefs, approvalNode, approveDlg, attNodes, attachTerm, autoGrow,
  autoLine, autoStatus, automationsCard, backBtn, barTabs, bgActive, bgCard, bgMap, blankAnswers, branchItem,
  branchParentTitle, branchSession, branchTarget, canMarkUnread, canReveal, chatAgent, chatMenuItems, chatPoll,
  chatQScope, chatQStore, chatSendNow, chatSkeleton, chatTextBack, clarifyCard, closeCtxMenu, closeLayer, closeModal,
  closeStatusPop, closeSub, closeTab, closedStack, cmdBox, coarse, confirmDlg, connectPhoneDlg, convEnd, convState, convStop,
  convTitle, copyPath, copyStr, copyText, ctxMenu, curDir, curTab, deferredRender, deleteRunDlg, deleteTaskDlg,
  dialogBox, dismissTab, disposeTerm, detachTab, draftStore, dropTermFilesToPty, elsewhereGroup, emptyHome,
  endChatSession, endIfEmpty, endPtySession, endRow, endSessionTarget, enterAnim, entryNodes, exitWaiters, fileAction,
  fileKindOf, fileTile, finderMac, fitInst, fmtSize, focusTerm, fullDate, fv, gestureHeld,
  getChatV: () => chatV, getTerm: () => term, glowCls, growTermInput, handleModalKey, hasSelectionIn, hideChat,
  hideProjectDlg, hideTab, hideTerm, histLegend, histRow, historyEntryOf, holdToRename, homeDir, inboxPoll,
  inboxScope, inboxTotal, inboxV, infoTip, inputCap, installLink, isAsstTerm, asstMixed, asstAgentTag, isLiveChat, oldChatAsRun, syncAssistantTerm, isLiveSessionTab, isMarkedUnread,
  isModeKey, isPhone, isPinned, isShell, kindIc, learnAuto, learnDlg, learnHint, learnLoad, learnV,
  leaveWindow, legacyBg, linkedLink, linkedStat, linkedThumbs, linkedUsable, openLinkedPath, liveRow, liveSig, liveStateOf, oldChatContinue, loadAgentInfo, loadAgents, loadAll,
  loadHermesSub, mainAgentItems, markUnreadItem, md, mentionCheck, mentionKey, menuItem, menuLabel, miniHistory, mob,
  mobBack, mobBackTarget, mobGo, mobSetPage, mobTrack, modalOpen, modeKeyLabel, newMenu, notchV, ntfySec, onb,
  onbSync, onboarded, openActive, openAssistant, openChat, openContext, openExternal, openFileSrc, openFileTab,
  openFindBar, openFresh, openHashTarget, openLayers, openModal, openSession, openSub, openTab, openTaskView,
  openTerm, openTimeline, originTag, originTitle, otherAgent, outStore, outputTile, outsideTip, paintTermHead, paintTermState,
  permText, phonePairingSec, pickTermMode, pilotMore, pilotMoreOpen, pilotSections, plainTitle, plural,
  prevLiveStates, projAvatar, projMoreBtn, projOf, projectDialog, promptHist, pruneTabs, questionReady, readDataUrl,
  refresh, relTime, renameBtn, renameDlg, renameTarget, render, renderAll, renderAtt, renderChat, renderChatNotice,
  renderChatQueue, renderCodeUpdate, renderContextView, renderDetail, renderInbox, renderLive, overviewShown, renderMain,
  renderSidebar, renderStatus, renderTabbar, renderTermAtt, renderTermMsgs, renderTermText, renderUpdate,
  reopenClosedTab, rescan, restoredDrafts, resumeOnboarding, retitleTab, revealLabel, rp, rpEnsure, rpVisible, canShowFolder, closeFiles, showFolder,
  runAgent, runKey, runNow, saveTabs, schedState, section, selectProject, selectRun, selectTask, sessDisplay,
  sessTitle, sessionDlg, sessionRow, setDismissed, setDrawer, setMarkedUnread, setNotchOn, setPilotMore, setQueued,
  setTermMode, setTermState, settingsDlg, shortcutsDlg, showAll, showChat, showFview, showInbox,
  projCache, selName, setDir, // 253
  showTerm, showWindow, sideProjSel, sideTreeOpen, since, sinceOf, state, statusSettings, stopRun, subBack, subLabel,
  subV, subsBar, syncAssistantChat, syncAutoTabs, syncGlow, syncMobNav, syncSessionOpen, syncSideSel, syncTabTitles,
  tabDismissed, tabKey, tabLabel, tabOf, tabShortcut, projShortcut, tabs, takeOver, taskDialog, taskMenuItems, telegramSec,
  termDict, termSendNow, termFitSoon, termHasText, termInputHint, termLoaded, termStop, terms, thumbNode, thumbs, tickTimes,
  toggle, toggleRp, toggleTermMode, tokSpans, toolGroup, touchUI, typingAnswer, unreadOf, unreadSig, unreadTabs, upd,
  updateTermBar, updateTitle, updatesSec, uploadOne, userEndingPtys, ux, waitRow, whenLabel, workingNode,
  apShown, apWidth, toggleAp, openInboxTarget, // 210 e2: the Assistant's panel
  loadMachines, machineItems, machinesChanged, openLink, runAction, // 260: several computers
  prMenuItems, // 220: ⋯ → Check pull requests
  hopEl, paintHop, tabForActive, // 221: ‹ 2/5 › between a project's sessions (phone)
  apCrowded, apSheetOpen, openPing, // 210 e3: the phone's sheet, a notification → its ping, Files ↔ Assistant
  decisionsFromMenu, decisionsOpen, decisionsShortcut, toggleDecisions, // 230: ⌘D – the decisions waiting for you
  apChatShown, apChatTo, showDecisions, // 236: ⌘D holds the Assistant's conversation in a wide window
  get agentInfoList() { return agentInfoList; },
  get chatV() { return chatV; },
  set chatV(v) { setChatV(v); },
  get term() { return term; },
  set term(v) { setTerm(v); },
  get layoutDragging() { return layoutDragging; },
  get projFilterText() { return projFilterText; },
  get projCollapsed() { return projCollapsed; },
  get recentLimit() { return recentLimit; },
  set recentLimit(v) { setRecentLimit(v); },
  get assistantLimit() { return assistantLimit; },
  set assistantLimit(v) { setAssistantLimit(v); },
  get formOpts() { return formOpts; },
  set formOpts(v) { formOpts = v; },
});

// ---------- start ----------
(async () => {
  window.zbBooted = true; // 213: every module loaded – icons.js's boot guard stays quiet
  window.icon?.hydrate(); // the icons of the static markup (index.html)
  // Fix offline PWA cold-start freeze: wrap initial() in try/catch so offline state & reconnect always wire up
  let init = { screenshot: false, select: null, web: null };
  let bootOffline = false;
  try {
    init = (await window.ccs.initial()) || init;
    // 153: the server did not answer – its last answer kept on this device (the rest of the state comes the same way)
    if (init.cached) bootOffline = true;
  } catch {
    bootOffline = true;
    init = { screenshot: false, select: null, web: { host: location.host, offline: true } };
  }
  state.screenshot = !!init.screenshot;
  state.web = init.web || null; // domek serve: { host, pid, home, terminal }
  if (state.web && !window.zbMachine?.app) document.body.classList.add('web'); // the look of a browser's page (no window frame of ours)
  if (bootOffline) {
    state.connLost = true;
    state.connLostAt = Date.now();
    document.body.classList.add('offline');
    document.body.classList.remove('booting');
  }
  const sel = init.select;
  if (sel) {
    const snap = await window.ccs.snapshot();
    const p = typeof sel.project === 'number' ? snap.projects[sel.project] : snap.projects.find((x) => x.name === sel.project);
    if (p) {
      state.dir = p.dir;
      const proj = await window.ccs.project(p.dir);
      if (sel.task) state.task = sel.task;
      const runs = state.task ? proj.runs.filter((r) => r.scheduleId === state.task) : proj.runs;
      const run = typeof sel.run === 'number' ? runs[sel.run] : sel.outcome ? runs.find((r) => r.outcome === sel.outcome) : null;
      if (run) state.selRun = run.id;
    }
  }
  state.transcriptOpen = !!sel?.openTranscript;
  if (sel) tabs.active = 'overview'; // a scripted screenshot of a project starts on its Overview, not All projects
  // back from a reload for a new look – the same project, window and drafts
  const back = !state.screenshot ? takeReloadView() : null;
  if (back) {
    if (typeof back.dir === 'string') state.dir = back.dir;
    for (const [k, d] of Object.entries(back.drafts || {})) if (typeof d === 'string') restoredDrafts.set(k, d);
  }
  initMachines(); // 260: before the first snapshot – a computer that does not answer is said at once
  rpInit();
  apInit(); // 210 e2: after state.screenshot is known
  showWindow(curTab());
  await refresh();
  // the windows that were open before a reload (phone: the PWA was swapped out) come back – terminals keep running
  // on the server and are attached again when their tab is shown (pruneTabs drops the ones that ended meanwhile)
  if (!state.screenshot) {
    const saved = loadTabs();
    const known = (d) => state.snap?.projects.some((p) => p.dir === d);
    for (const t of saved.list) {
      // 194: a saved 'catchup' tab (the removed 071 panel) is not in this list – it is just dropped
      if (!t || !['chat', 'ext', 'term', 'run', 'task', 'inbox', 'file', 'diff', 'context'].includes(t.type) || (t.type !== 'inbox' && !(t.type === 'context' && t.dir == null) && !((t.type === 'chat' || t.type === 'term') && window.zbAssistant?.isDir(t.dir)) && !known(t.dir))) continue;
      if ((t.type === 'file' || t.type === 'diff') && typeof t.path !== 'string') continue;
      if (t.type === 'task' && typeof t.id !== 'string') continue;
      if (t.out && (typeof t.out.runId !== 'string' || typeof t.out.name !== 'string')) continue;
      if (t.linked && (typeof t.linked !== 'object' || typeof t.linked.id !== 'string' || t.linked.kind === 'pty')) continue; // a terminal's links end with it
      t.key = tabKey(t);
      if (!tabOf(t.key)) tabs.list.push(t);
    }
    if (saved.last && typeof saved.last === 'object') for (const [d, k] of Object.entries(saved.last)) if (typeof k === 'string') tabs.last[d] = k;
    if (Array.isArray(saved.mru)) tabs.mru = [...new Set([...saved.mru.filter((k) => typeof k === 'string'), ...tabs.mru])].slice(0, 200); // 229 e2
    tabs.ready = true; // saveTabs writes from here on (229 e2)
    saveTabs();
    pruneTabs(); // drop restored term / chat tabs whose session ended while the page was closed
    if (back && typeof back.active === 'string' && tabOf(back.active)) activateTab(back.active);
    else if (tabOf(saved.active) && saved.active !== 'overview') activateTab(saved.active);
    else renderTabbar();
    if (back?.scroll && tabs.active === 'overview') requestAnimationFrame(() => ($('main').scrollTop = back.scroll));
  } else if (state.selRun) openTab({ type: 'run', dir: state.dir, runId: state.selRun });
  // history entries (017): a reload keeps them – match them to what is open now (openChat shows #chat at once)
  nav.ready = true;
  scheduleNav();
  // which agents are installed (pickers grey the missing ones); none ready → the Agents step
  maybeInstallGuide(); // before agentsFirstRun's dialog (it waits for a free modal)
  agentsFirstRun();
  // "Connect phone" in the left column – a computer only (a phone or the Home Screen app is already connected)
  if (window.ccs.pairingInfo && !state.screenshot) {
    const dev = thisDevice();
    $('phoneBtn')?.classList.toggle('hidden', dev.os !== 'desktop' || dev.standalone);
  }
  window.ccs.onChanged(refresh);
  window.ccs.onChanged(() => window.zbAssistant?.changed()); // 168 e2: a new draft of the Assistant
  window.ccs.onShell?.(onShellUpdate); // the page's files changed (serve: WebSocket; desktop: main.js watches)
  window.ccs.onOldServer?.(renderOldServer); // 146 e2: the server was not restarted since its code was updated
  // domek serve – the server lost / back (one line in the tab bar or the drawer); the desktop app has no such event
  // offline = one state for the whole page – server actions dimmed and explained (body.offline), the data shown
  // is "from HH:MM"; back → a quiet toast
  // A short drop (a phone screen unlocked, the 2 s reconnect) is not "offline": the state comes after 3 s without the link.
  let lostTimer = null;
  const onConnChange = (up) => {
    clearTimeout(lostTimer);
    if (!up) {
      const at = Date.now();
      lostTimer = setTimeout(() => {
        state.connLost = true;
        state.connLostAt = at;
        document.body.classList.add('offline');
        renderStatus();
      }, 3000);
      return;
    }
    const was = state.connLost;
    state.connLost = false;
    document.body.classList.remove('offline');
    // 146: a broken status line must never cost the catch-up below (it threw with no snapshot yet)
    try {
      renderStatus();
    } catch (e) {
      console.error(e);
    }
    if (!state.snap) refresh(); // started while the server was away: nothing shown yet
    if (was) {
      toast('Connected again', 'ok');
      state.sig = null;
      refresh();
    }
    // 153: what waited for the connection goes out – the queued messages (after the terminals are attached again)
    setTimeout(() => {
      termFlushQueued();
      chatFlushQueue();
      flushMsgReports();
      if (term.id && !term.ended && term.mode === 'messages') termMsgsPoll();
      if (chatV.id || chatV.ext) chatPoll();
    }, 800);
  };
  window.ccs.onConn?.(onConnChange);
  // 153: started offline and the server came meanwhile (before this listened) – the same as hearing it now
  if (state.connLost && window.ccs.connected?.()) onConnChange(true);
  // Handle PWA shortcut deep links (#inbox, #new)
  if (location.hash === '#inbox') openTab({ type: 'inbox', title: 'Inbox' });
  else if (location.hash === '#new') setTimeout(() => sessionDlg(), 200);
  else openHashTarget(); // #open/<target> – one Inbox item's window
  window.addEventListener('hashchange', () => openHashTarget());
  // 260 e3: the desktop app – a click that brought the window back to the main computer; the main one's Dock number meanwhile
  const act = window.zbMachine?.action();
  if (act) runAction(act);
  window.zbMachine?.linksTo(openLink); // 260 e4: #at/<computer>/… – also the one this page was opened with
  initMainWatch();
  setInterval(pollInboxHidden, 5000); // Inbox events while the page is hidden
  window.ccs.onNotchTick?.(pollInboxHidden); // 192: main.js's beat for the notch – a hidden page's timers get throttled
  // Pause polling while hidden (saves battery + Tailscale traffic); resume immediately when returning to foreground
  // 151: with a server that pushes changes (WebSocket 'sync') this is only a fallback (pollTick)
  setInterval(pollTick, 2000);
  setInterval(tickClocks, 1000);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) return;
    refresh();
    if (tabs.active === 'inbox') inboxPoll();
    if (chatV.id || chatV.ext) chatPoll();
    if (term.id && !term.ended && term.mode === 'messages') termMsgsPoll();
    if (rpVisible()) rpPoll();
  });
  // the backend checks at most once a day (cached) – asking every hour only picks that up in a long-open window
  await loadUpdate();
  setInterval(() => !upd.busy && !upd.done && loadUpdate(), 3600e3);
  // 176: What's new – the dot, and once after an update to a newer version the sheet opens by itself (after the
  // first-start dialogs had their moment; never over another dialog or the updates question)
  if (!state.screenshot) setTimeout(() => window.zbWhatsNew?.check(), 1500);
  // scripted check (screenshots only): click elements like a user would, e.g. "Run now" or a toggle
  // steps: "selector" (click) · {key} (keydown on the focused element) · {fill:[selector, value]} · {term: text} (to the PTY)
  //        · {type: text} (typed into xterm) · {wait: ms}
  for (const q of (state.screenshot && sel?.click) || []) {
    if (typeof q === 'string') document.querySelector(q)?.click();
    else if (q.key) (document.activeElement || document).dispatchEvent(new KeyboardEvent('keydown', { key: q.key, bubbles: true }));
    else if (q.fill) {
      const el = document.querySelector(q.fill[0]);
      if (el) {
        el.value = q.fill[1];
        el.dispatchEvent(new Event('input', { bubbles: true }));
      }
    } else if (q.term != null && term.id) window.ccs.ptyWrite(term.id, q.term);
    else if (q.type != null && term.t) term.t.input(q.type, true); // as if typed in the terminal (xterm onData → PTY)
    await new Promise((ok) => setTimeout(ok, q.wait ?? 1200));
    await refresh();
  }
  if (state.screenshot) requestAnimationFrame(() => requestAnimationFrame(() => window.ccs.rendered()));
})();
