// New task/session dialogs, phone tab navigation stack, chat session lifecycle, markdown rendering, and chat view.
import { ctx } from './ctx.js';
import { $, I, cost, fill, h, mark, paintCtx, reduceMotion, tilde, toast } from './helpers.js';

// ---------- new task: manually or with Claude ----------
export function newMenu(dir = ctx.state.dir) {
  const np = ctx.projOf(dir);
  if (!np || np.missing) return ctx.addFolder();
  if (np.home) return ctx.taskDialog(null, { dir }); // 173 e2: the Inbox – the form (no session of Claude in a project)
  const choice = (ic, title, sub, key, fn) => h('button', { class: `choice choice-${key}`, onclick: () => (ctx.closeModal(), fn()) }, h('span', { class: 'ic' }, ic), h('span', {}, h('b', {}, title), h('span', { class: 'dim small' }, sub)), h('kbd', { class: 'k' }, key));
  ctx.openModal(
    ctx.dialogBox(
      'New automation',
      [
        choice(I('pen', 22), 'Manually', 'Fill in the form: name, when, prompt, permissions, model, verification.', '1', () => ctx.taskDialog(null)),
        choice(I('sparkle', 22), 'With Claude', 'Describe it to Claude in a session – the domek.sh skill writes the entry, then you are back here.', '2', () => ctx.openTerm('add', null)),
      ],
      null,
      'small',
    ),
    (e) => {
      if (e.key === '1' || e.key === 'm') return ctx.closeModal(), ctx.taskDialog(null), true;
      if (e.key === '2' || e.key === 'c') return ctx.closeModal(), ctx.openTerm('add', null), true;
      return false;
    },
  );
}

// ---------- custom session (Claude Code or Hermes Agent, kept in the history) ----------
export async function sessionDlg() {
  if (!ctx.state.proj || ctx.state.proj.missing) return ctx.addFolder();
  let info;
  try {
    info = await window.ccs.sessionAgents(ctx.state.dir);
  } catch (e) {
    return toast(`✗ ${e.message}`, 'err');
  }
  if (!info?.agents) return toast(`✗ ${info?.error || 'could not start a session'}`, 'err');
  // the browser / phone (domek serve): Terminal only when the server has node-pty + xterm.js
  const termOk = !ctx.state.web || !!ctx.state.web.terminal;
  const agents = [...info.agents].sort((a, b) => (a.id === info.agent ? -1 : b.id === info.agent ? 1 : 0));
  // one item per agent – a live session (one PTY, Terminal | Messages: the Mac opens Terminal, the phone
  // Messages, then the view picked last); without a PTY (serve without node-pty) the chat engine instead. The
  // explicit chat stays one click away under "More…" (its own permission mode, allowed tools, model)
  const NOTE = termOk
    ? { claude: 'Live Claude Code – Terminal or just the messages, on the Mac and the phone alike.', hermes: 'Live Hermes Agent – Terminal or its text, on the Mac and the phone alike.', antigravity: 'Live Google Antigravity (agy) – Terminal or just the messages, on the Mac and the phone alike.', codex: 'Live OpenAI Codex – Terminal or just the messages, on the Mac and the phone alike.' }
    : { claude: 'Just the messages, tool calls folded. Approvals here.', hermes: 'Just the messages – one hermes run per message, the same session.' };
  // Antigravity lives only in a terminal (no chat engine) – without one it is not offered
  const items = agents.filter((a) => termOk || ctx.agentInfo(a.id).chat).map((a) => ({ a, mode: 'agent', go: () => (termOk ? ctx.openTerm('session', a.id) : chatDialog(a.id)) }));
  // a plain login shell in the project folder – no agent, no summary (its content is never sent to a model)
  if (termOk) items.push({ a: { id: 'shell', label: 'Shell', found: true }, mode: 'shell', go: () => ctx.openTerm('session', 'shell') });
  const SHELL_NOTE = ctx.state.web ? 'A shell on the computer that runs domek.sh – it can do anything your account there can. Keep your phone link to yourself.' : 'A shell in this folder. Kept in the history, not summarized.';
  const choice = (it, i) =>
    h(
      'button',
      // a missing agent stays in the list, greyed, and leads to Agents (its official installer) instead
      { class: `choice choice-${it.mode} choice-${it.a.id}${it.a.found ? '' : ' missing'}`, 'aria-disabled': it.a.found ? null : 'true', title: it.a.found ? null : `${it.a.label} is not installed – Install… opens Agents`, onclick: () => (ctx.closeModal(), it.a.found ? it.go() : ctx.agentsDlg()) },
      h('span', { class: 'ic' }, I(it.mode === 'shell' ? 'terminal' : termOk ? 'terminal' : 'chat', 22)),
      h(
        'span',
        {},
        h('b', {}, it.mode === 'shell' ? 'Shell' : h('span', { class: `agent-tag agent-${it.a.id}` }, '', it.a.label), it.a.id === info.agent ? h('span', { class: 'dim small' }, '  · project default') : null),
        h('span', { class: 'dim small' }, it.mode === 'shell' ? SHELL_NOTE : !it.a.found ? 'Not installed on this machine.' : it.a.state === 'signed-out' ? `${NOTE[it.a.id]} Not signed in yet – it asks you first.` : NOTE[it.a.id]),
      ),
      it.a.found ? h('kbd', { class: 'k' }, String(i + 1)) : h('span', { class: 'btn ghost tiny ag-install-link' }, I('download', 12), 'Install…'),
    );
  // the chat engine on purpose (claude -p per message: mode ask with approvals, allowed tools) – secondary
  const more = termOk
    ? h(
        'details',
        { class: 'more-chat' },
        h('summary', { class: 'dim small' }, 'More… – chat only (no terminal)'),
        agents.filter((a) => ctx.agentInfo(a.id).chat).map((a) => (a.found ? h('button', { class: `btn ghost small choice-chat choice-chat-${a.id}`, onclick: () => (ctx.closeModal(), chatDialog(a.id)) }, I('chat', 14), `Chat · ${a.label}`) : h('button', { class: `btn ghost small choice-chat choice-chat-${a.id} missing`, 'aria-disabled': 'true', onclick: () => (ctx.closeModal(), ctx.agentsDlg()) }, I('chat', 14), `Chat · ${a.label} – Install…`))),
      )
    : null;
  ctx.openModal(
    ctx.dialogBox(
      'New session',
      [
        // one sentence; the details in its tooltip (the phone sees the choices at once)
        h('div', { class: 'dim small dlg-note', title: `Folder: ${tilde(ctx.state.dir)}\nEvery session is kept in the history and gets a short summary (Claude haiku) when it ends – not the shell.\nA terminal keeps running when you hide it; without activity it sleeps (Settings → Sessions) and resumes where it was when you open it or send a message. End session ends it for real.` }, `In ${ctx.state.proj?.name || tilde(ctx.state.dir)} · kept in the history, can be continued later.`),
        items.map(choice),
        more,
        termOk ? null : h('div', { class: 'dim small' }, `Live sessions need the built-in terminal, not available on this server${ctx.state.web?.terminalError ? ` (${ctx.state.web.terminalError})` : ''} – a chat is started instead.`),
      ],
      null,
      'small session-dlg',
    ),
    (e) => {
      const it = items[Number(e.key) - 1];
      if (it?.a.found) return ctx.closeModal(), it.go(), true;
      if (it) return ctx.closeModal(), ctx.agentsDlg(), true;
      return false;
    },
  );
}

// ---------- chat session (claude -p per message, src/chat.js) ----------
const MODE_HINT = {
  ask: 'asks you here (app, browser, phone) before anything that needs a permission: Approve, Deny or Always in this session; no answer in 10 min = denied',
  acceptEdits: 'edits files without asking; other risky tools are refused',
  auto: 'Claude Code decides what is safe; the rest is refused',
  plan: 'read-only: plans, changes nothing',
  dontAsk: 'only tools allowed in your settings; the rest is refused',
  bypassPermissions: 'everything allowed, no checks – careful',
};
let chatOpts = null;
const HERMES_MODE = {
  rules: ['Hermes rules', 'Hermes’ own approval rules: a command it flags as dangerous is refused (approvals.single_query_mode in ~/.hermes/config.yaml, default deny) – nobody can be asked'],
  yolo: ['yolo – no approvals', '--yolo: every approval prompt bypassed, dangerous commands run too – careful'],
};
export async function chatDialog(agent = 'claude') {
  if (!ctx.state.proj || ctx.state.proj.missing) return toast('✗ select a project first', 'err');
  chatOpts ||= await window.ccs.chatOptions();
  const hermes = ctx.agentInfo(agent).bypassOnly; // (Hermes' chat modes: rules / yolo)
  const modes = hermes ? chatOpts.hermesModes || ['rules', 'yolo'] : chatOpts.permissionModes;
  const def = hermes ? chatOpts.hermesDefaultMode || 'rules' : chatOpts.defaultMode;
  const hintOf = (m) => (hermes ? HERMES_MODE[m]?.[1] : MODE_HINT[m]) || '';
  const mode = h('select', { name: 'mode', class: 'chat-mode' }, modes.map((m) => h('option', { value: m, selected: m === def }, hermes ? HERMES_MODE[m]?.[0] || m : m)));
  const hint = h('div', { class: 'hint' }, hintOf(def));
  mode.addEventListener('change', () => (hint.textContent = hintOf(mode.value)));
  // Hermes takes a provider model name (free text); Claude the usual aliases
  const model = hermes
    ? h('input', { type: 'text', name: 'model', class: 'chat-model', spellcheck: 'false', autocomplete: 'off', placeholder: 'Hermes default – e.g. anthropic/claude-sonnet-4.6' })
    : h('select', { name: 'model', class: 'chat-model' }, h('option', { value: '' }, 'default'), chatOpts.models.map((m) => h('option', { value: m }, m)));
  // Claude only: tools that never ask (--allowedTools), e.g. Read, Bash(git status)
  const allowed = hermes ? null : h('input', { type: 'text', name: 'allowedTools', class: 'chat-allowed', spellcheck: 'false', autocomplete: 'off', autocapitalize: 'off', placeholder: chatOpts.allowedToolsExample || 'Read, Bash(git status)' });
  const err = h('div', { class: 'form-err' });
  const start = async (e) => {
    const btn = e?.currentTarget;
    if (btn?.disabled) return;
    if (btn) (btn.disabled = true), (btn.textContent = 'Starting…');
    fill(err);
    let r;
    try {
      r = await window.ccs.chatStart(ctx.state.dir, { agent, permissionMode: mode.value, model: model.value.trim() || null, ...(allowed && allowed.value.trim() ? { allowedTools: allowed.value } : {}) });
    } catch (x) {
      r = { ok: false, error: x.message };
    }
    if (btn) (btn.disabled = false), (btn.textContent = 'Start chat');
    if (!r?.ok) return void fill(err, mark('error', `${r?.error || 'could not start'} – try again`));
    ctx.closeModal();
    openChat(ctx.state.dir, r.chatId);
    ctx.learnAuto('session'); // 130
  };
  ctx.openModal(
    ctx.dialogBox(
      `New session · Chat · ${hermes ? 'Hermes Agent' : 'Claude Code'}`,
      [
        h(
          'div',
          { class: 'dim small dlg-note' },
          hermes
            ? `Hermes Agent in ${tilde(ctx.state.dir)}. Every message runs a one-shot hermes that continues the same Hermes session; nothing can stop to ask. Kept in the history, summarized (Claude haiku) when you end it.`
            : `Claude Code in ${tilde(ctx.state.dir)}. Every message runs claude -p and continues the same session. In mode ask, Claude stops before a risky action and you approve it here – also from your phone. Kept in the history, summarized (haiku) when you end it.`,
        ),
        h('div', { class: 'field' }, h('label', {}, hermes ? 'Approvals' : 'Permissions'), mode, hint),
        allowed ? h('div', { class: 'field' }, h('label', {}, 'Allowed tools ', h('span', { class: 'dim' }, '(optional)')), allowed, h('div', { class: 'hint' }, 'comma-separated, run without asking – e.g. Read, Edit, Bash(git *)')) : null,
        h('div', { class: 'field' }, h('label', {}, 'Model'), model),
        err,
      ],
      [h('span', { class: 'spacer' }), h('button', { class: 'btn', onclick: ctx.closeModal }, 'Cancel'), h('button', { class: 'btn primary chat-start', onclick: start }, 'Start chat')],
      'small chat-dlg',
    ),
  );
}

// pending: the message being sent (shown at once, before the server has it); gen: polls started before a Send are
// ignored when they come back (their "idle" would put out the waiting animation)
// approvals: questions of mode "ask" waiting for the user; deciding: ids whose answer is on its way
// chatV = the chat on screen (the state object of its tab, see showChat); an empty one while no chat is shown
export let chatV = newChatState();
export function setChatV(v) {
  chatV = v;
}
const BASE_TITLE = document.title;
// "(N) domek.sh" + the PWA badge: N = the Inbox counter (approvals, questions, missing outputs – 028), at least the
// approvals of the chat on screen (they come a poll sooner than the Inbox count)
let titleAsks = 0;
/** 168 e2: the Inbox counter – what needs you (the server's count) + the Assistant's drafts waiting for your OK. */
export const inboxTotal = () => (ctx.state.act?.inbox || 0) + (ctx.state.act?.assistantDrafts || 0);
export function updateTitle() {
  const n = Math.max(inboxTotal(), titleAsks);
  const working = (ctx.state.act?.active || []).filter((a) => a.state === 'working').length;
  const t = n ? `(${n}) ${BASE_TITLE}` : BASE_TITLE;
  if (document.title !== t) document.title = t;
  ctx.ux.setFaviconBadge?.(n, working);
  syncMobNav();
  if (updateTitle.n === n && updateTitle.w === working) return;
  updateTitle.n = n;
  updateTitle.w = working;
  window.ccs.setBadge?.(n, working)?.catch?.(() => {});
  try {
    if (n && navigator.setAppBadge) navigator.setAppBadge(n).catch(() => {});
    else if (!n && navigator.clearAppBadge) navigator.clearAppBadge().catch(() => {});
  } catch {}
}
export function syncMobNav() {
  const nav = $('mobNav');
  if (!nav) return;
  const n = Math.max(inboxTotal(), titleAsks);
  const ib = $('mobInboxBadge');
  if (ib) {
    ib.textContent = n > 99 ? '99+' : String(n);
    ib.classList.toggle('hidden', !n);
  }
  for (const b of nav.querySelectorAll('.mob-tab')) {
    const on = b.dataset.mob === mob.root;
    b.classList.toggle('on', on);
    if (b.dataset.mob !== 'new') b.setAttribute('aria-current', on ? 'page' : 'false');
  }
}

// ---------- 085: the phone's tab bar – a stack per tab, like a native iOS app ----------
// Two roots, each its own screen: Projects (the list of projects, the left column as a screen → a project's
// Overview / All projects → its windows; its start is 152's Needs you · Working now · Done recently) and Inbox
// (194: the Active tab with the 071 panel is gone – the Projects start lists the active sessions). A window
// (chat, terminal, run, file…) opened from a screen remembers where it came from (t.mobFrom) and which tab it belongs to (t.mobRoot): ‹ Back goes there –
// no layers to close on the way. Switching tabs keeps each tab's place (mob.last); tapping the tab you are on goes
// back to its start, and on its start scrolls it to the top. Only on a phone (≤ 600 px); the desktop never calls this.
const MOB_ROOT = { all: 'projects', overview: 'projects', inbox: 'inbox' };
export const mob = { root: 'projects', page: false, last: {}, quiet: false };
export function mobSetPage(on) {
  mob.page = on;
  document.body.classList.toggle('mob-projects', on);
  if (on) ctx.setDrawer(false);
  syncMobNav();
}
/** activateTab on a phone: which tab the next screen belongs to and where its Back goes. */
export function mobTrack(prev, next) {
  const fromPage = mob.page;
  if (mob.page) mobSetPage(false);
  if (MOB_ROOT[next.type]) mob.root = MOB_ROOT[next.type];
  else if (mob.quiet) mob.root = next.mobRoot || mob.root; // back / a tab's place restored: its own tab, its own Back
  else if (prev && (prev.key !== next.key || fromPage) && !mobInChain(prev, next.key)) {
    next.mobFrom = fromPage ? 'projects' : prev.key;
    next.mobRoot = mob.root;
  } else if (next.mobRoot) mob.root = next.mobRoot; // B opened again from A that came from B: B keeps its own Back
  mob.last[mob.root] = next.key;
  syncMobNav();
}
/** Is `key` somewhere on t's way back (t → t.mobFrom → …)? Then pointing it at t would make Back go round in a loop. */
function mobInChain(t, key) {
  for (let i = 0, c = t; c && i < 30; i++, c = ctx.tabOf(c.mobFrom)) if (c.key === key) return true;
  return false;
}
/** Where ‹ Back of a window goes: the screen it was opened from (a key or 'projects'), else its tab's start. */
export function mobBackTarget(t) {
  const from = t?.mobFrom;
  if (from === 'projects' || (from && from !== t.key && ctx.tabOf(from))) return from;
  return { root: t?.mobRoot || mob.root };
}
export function mobGo(target) {
  mob.quiet = true;
  try {
    if (target && typeof target === 'object') mobRootStart(target.root);
    else if (target === 'projects') mobRootStart('projects');
    else ctx.activateTab(target);
  } finally {
    mob.quiet = false;
  }
  syncMobNav();
}
export const mobBack = () => mobGo(mobBackTarget(ctx.curTab()));
/** The start screen of a tab. */
function mobRootStart(root) {
  if (root === 'inbox') ctx.openTab({ type: 'inbox', title: 'Inbox' });
  else {
    ctx.activateTab(ctx.state.dir && ctx.tabOf('overview') ? 'overview' : 'all');
    mob.root = 'projects';
    mob.last.projects = 'projects';
    mobSetPage(true);
  }
}
const mobOnStart = (root) => (root === 'projects' ? mob.page : ctx.tabs.active === 'inbox');
export function mobTab(k) {
  if (k === 'new') return sessionDlg();
  if (k === mob.root) {
    if (mobOnStart(k)) {
      const el = k === 'projects' ? $('sidebar') : $('inbox');
      return el?.scrollTo({ top: 0, behavior: reduceMotion() ? 'auto' : 'smooth' });
    }
    return mobGo({ root: k }); // back to the tab's start
  }
  // the tab's place – unless that window has moved to another tab since (opened again from there)
  const t = mob.last[k] && mob.last[k] !== 'projects' ? ctx.tabOf(mob.last[k]) : null;
  mobGo(t && (MOB_ROOT[t.type] || t.mobRoot) === k ? t.key : { root: k });
}
const STEP_VERB = [
  [/^(read|view|cat|read_file|notebookread)$/i, 'Reading'],
  [/^(bash|terminal|shell|run|execute_code|exec|process)$/i, 'Running'],
  [/^(edit|multiedit|patch|apply_patch|str_replace|notebookedit)$/i, 'Editing'],
  [/^(write|write_file|create_file)$/i, 'Writing'],
  [/^(grep|glob|search|search_files|ls|list|find)$/i, 'Searching'],
  [/^(webfetch|fetch|web_extract|browser.*)$/i, 'Fetching'],
  [/^(websearch|web_search)$/i, 'Searching the web'],
  [/^(task|agent|delegate_task)$/i, 'Delegating'],
  [/^(todowrite|todo)$/i, 'Planning'],
];
/** The step in progress for the waiting bubble: "Reading src/x.js…", "Running npm test…". */
function stepLabel(t) {
  const verb = STEP_VERB.find(([re]) => re.test(t.name))?.[1];
  const arg = t.summary ? ` ${t.summary.length > 60 ? `${t.summary.slice(0, 59)}…` : t.summary}` : '';
  return verb ? `${verb}${arg}…` : `${t.name}${arg}…`;
}
/** Waiting bubble (dots + current step) – while a turn runs and nothing answers its last message / tool call yet. */
export function workingNode(entries, busy, who) {
  if (!busy) return null;
  const last = entries[entries.length - 1];
  if (last && last.role !== 'user' && last.type !== 'tool') return null; // the answer is streaming in
  return h(
    'div',
    { class: 'chat-wait', role: 'status', 'aria-label': `${who} is working` },
    h('div', { class: 'msg assistant typing' }, h('span', { class: 'dots' }, h('i'), h('i'), h('i'))),
    last?.type === 'tool' ? h('div', { class: 'chat-step' }, stepLabel(last)) : null,
  );
}
export const isPhone = () => window.matchMedia('(max-width: 600px)').matches;
export const coarse = () => window.matchMedia('(pointer: coarse)').matches;
/** The state of one chat window (a tab): its entries, scroll and draft stay while another window is shown. */
function newChatState(dir = null, id = null, ext = null) {
  const C = { dir, id, ext, entries: [], next: 0, busy: false, open: true, timer: null, sig: '', openTools: new Set(), info: null, sending: false, pending: null, pendingAtt: null, att: [], gen: 0, approvals: [], deciding: new Set(), draft: '', scroll: null, queued: null, queuedId: null };
  // 146 e2: a follow-up queued before the page reloaded
  const q = dir && id && !ext ? ctx.chatQStore.get(chatQScope(dir, id))[0] : null;
  if (q?.text) Object.assign(C, { queued: q.text, queuedId: q.id });
  return C;
}
export const chatQScope = (dir, id) => `${dir}\n${id}`;
/** 146 e2: the chat's queued follow-up (text, or null to clear) – kept in localStorage with its message id. */
export function setQueued(C, text, id = null) {
  const item = text ? window.zbMsgOut.queueItem(text, id || undefined) : null;
  C.queued = item?.text || null;
  C.queuedId = item?.id || null;
  if (C.dir && C.id) ctx.chatQStore.set(chatQScope(C.dir, C.id), item ? [item] : []);
}
/** The chat state of a chat open in a tab (or on screen), if any. */
function chatStateOf(dir, id) {
  if (chatV.dir === dir && chatV.id === id) return chatV;
  return ctx.tabs.list.find((t) => t.chat && t.chat.dir === dir && t.chat.id === id)?.chat || null;
}
/**
 * 146 e2: queued follow-ups go out when their chat's turn ends – also when the chat is not on screen (another tab,
 * the page in the background on a computer) and after a reload. The server says "busy" while the turn runs; the
 * message id makes a second flush (the window's own, another tab of the browser) one message. A page the system
 * suspended (a phone's locked screen) sends it when it is back.
 */
const chatQFlying = new Set();
export async function chatFlushQueue() {
  for (const scope of ctx.chatQStore.scopes()) {
    if (chatQFlying.has(scope)) continue;
    const [dir, id] = scope.split('\n');
    const item = ctx.chatQStore.get(scope)[0];
    if (!dir || !id || !item?.text) continue;
    const C = chatStateOf(dir, id);
    if (C?.sending) continue;
    // known to be working: the chat on screen (its poll keeps busy current), else its row in Active
    if (C && C === chatV && !document.hidden && (C.busy || C.approvals?.length)) continue;
    const row = (ctx.state.act?.active || []).find((a) => a.type === 'chat' && a.dir === dir && a.runId === id);
    if (C !== chatV && row && (row.state === 'working' || row.state === 'waiting')) continue;
    chatQFlying.add(scope);
    let r;
    try {
      r = await window.ccs.chatSend(dir, id, { text: item.text, attachments: [], mid: item.id, via: 'queue' });
    } catch (e) {
      r = { ok: false, transient: true, error: e?.message };
    } finally {
      chatQFlying.delete(scope);
    }
    if (ctx.chatQStore.get(scope)[0]?.id !== item.id) continue; // edited / cancelled meanwhile
    // the turn still runs (an older server says so only in words) / no connection – next time
    if (r?.busy || r?.transient || /still working/.test(r?.error || '')) continue;
    ctx.chatQStore.set(scope, []);
    const S = chatStateOf(dir, id);
    if (S) Object.assign(S, { queued: null, queuedId: null });
    if (r?.ok) {
      if (S) S.busy = true;
      ctx.promptHist.push(item.text);
    } else {
      if (S) ctx.chatTextBack(S, item.text);
      else {
        // the chat is not open here: the text waits in its field (the draft of its window)
        const key = ctx.tabKey({ type: 'chat', dir, id });
        ctx.draftStore.set(key, window.zbMsgOut.textBack(item.text, ctx.draftStore.get(key)));
      }
      toast(`✗ queued message not sent – ${r?.error || 'error'} – the text is ${S ? 'back in the field' : 'kept in that chat’s field'}`, 'err');
    }
    if (S && S === chatV) {
      ctx.renderChatQueue();
      renderChat();
      chatPoll();
    }
  }
}
setInterval(() => chatFlushQueue(), 4000);
document.addEventListener('visibilitychange', () => !document.hidden && chatFlushQueue());
/**
 * Opens a chat in its window (tab) – or switches to it when it is open already. A chat that is not live in Active
 * (ended – opened from Recent, Timeline, a run, Inbox, the palette…) is a history tab: pruneTabs keeps it (207 e2).
 */
export function openChat(dir, id, ext = null) {
  if (ext) return ctx.openTab({ type: 'ext', dir, agent: ext.agent, sid: String(ext.id), title: ext.title || '' });
  return ctx.openTab({ type: 'chat', dir, id, history: !!id && !ctx.isLiveChat(dir, id) });
}
/** A session started outside domek (history row kind "external"): its transcript; a message continues it as a chat. */
export function openExternal(dir, r) {
  // (an agent without a chat – Antigravity – keeps its own id here: the view offers Continue in Terminal)
  return openChat(dir, null, { agent: ctx.agentKnown(r.agent) ? r.agent : 'claude', id: r.sessionId, title: r.name || '' });
}
/** The tab's chat goes on screen (#chat is shared – its content comes from the tab's state). */
export async function showChat(t) {
  if (ctx.subV.open && ctx.subV.src?.kind !== 'pty') ctx.closeSub(); // another chat's subagent
  t.chat ||= t.type === 'ext' ? newChatState(t.dir, null, { agent: ctx.agentKnown(t.agent) ? t.agent : 'claude', id: t.sid, title: t.title || '' }) : newChatState(t.dir, t.id);
  if (ctx.restoredDrafts.has(t.key)) {
    t.chat.draft ||= ctx.restoredDrafts.get(t.key); // back from a reload
    ctx.restoredDrafts.delete(t.key);
  }
  t.chat.draft ||= ctx.draftStore.get(t.key);
  const C = (chatV = t.chat);
  C.sig = '';
  $('chat').classList.remove('hidden', 'ended');
  $('chat').classList.toggle('external', !!C.ext);
  document.body.classList.add('with-chat');
  $('chatInput').value = C.draft || '';
  ctx.autoGrow();
  fill($('chatLog'), C.entries.length || C.info ? null : ctx.chatSkeleton());
  ctx.renderAtt();
  ctx.syncSessionOpen();
  if (t.enter || isPhone()) ctx.enterAnim($('chat'));
  t.enter = false;
  if (C.entries.length || C.info) renderChat();
  if (C.scroll != null) $('chatLog').scrollTop = C.scroll;
  else $('chatLog')._stick = true;
  if (!coarse()) $('chatInput').focus();
  await chatPoll();
}
/** Another window is shown: the chat keeps its entries, scroll and draft; nothing is ended. */
export function hideChat(t) {
  if (ctx.subV.src?.kind !== 'pty') ctx.closeSub();
  const C = t.chat;
  if (C) {
    clearTimeout(C.timer);
    C.gen++; // a poll on its way is dropped
    C.draft = $('chatInput').value;
    ctx.draftStore.set(t.key, C.draft);
    C.scroll = $('chatLog').scrollTop;
  }
  chatV = newChatState();
  titleAsks = 0;
  updateTitle();
  $('chat').classList.add('hidden');
  document.body.classList.remove('with-chat');
  ctx.syncAssistantChat(false);
  ctx.syncSessionOpen();
}
/** A chat window closed with nothing sent (known from a successful load, never assumed): no entry worth keeping. */
export function endIfEmpty(C) {
  if (C?.id && C.info?.ok && C.info.total === 0 && !C.info.busy) window.ccs.chatEnd(C.dir, C.id).then(() => ctx.refresh()).catch(() => {});
}
/** × in the chat head / the back of a phone: the window closes (the chat stays open in the history and Active). */
export async function chatPoll() {
  clearTimeout(chatV.timer);
  if (!chatV.id && !chatV.ext) return;
  if (document.hidden && chatV.info) return;
  const C = chatV;
  const { dir, id, ext } = C;
  const gen = ++C.gen;
  let r;
  try {
    if (ext) {
      r = await window.ccs.externalSession(dir, ext.agent, ext.id, chatV.next);
      if (r?.ok) r = { ...r, busy: !!r.working, open: true };
    } else r = await window.ccs.chatEvents(dir, id, chatV.next);
  } catch (e) {
    r = { ok: false, error: e.message, transient: true };
  }
  if (chatV !== C || chatV.id !== id || chatV.ext !== ext || gen !== chatV.gen) return; // a newer poll (a Send, another window) took over
  if (r?.ok && !chatV.sending && !r.cached) chatV.pending = chatV.pendingAtt = null; // started after the Send: the server has the message
  if (!r?.ok) {
    if (!r?.transient) {
      setChatState(mark('error', r?.error || 'chat not found'));
      chatV.open = false;
      chatV.failed = true;
      return renderChat();
    }
  } else {
    if (r.from > chatV.entries.length) chatV.next = 0;
    else {
      const wasBusy = chatV.busy;
      chatV.entries = chatV.entries.slice(0, r.from).concat(r.entries);
      chatV.next = r.next;
      chatV.busy = r.busy;
      chatV.open = r.open;
      chatV.info = r;
      if (r.open) {
        const tab = ctx.tabs.list.find((x) => x.chat === chatV);
        if (tab) delete tab.history;
      }
      chatV.approvals = Array.isArray(r.approvals) ? r.approvals : [];
      for (const d of chatV.deciding) if (!chatV.approvals.some((a) => a.id === d)) chatV.deciding.delete(d);
      if (wasBusy && !r.busy) {
        ctx.refresh(); // the history row (cost, turns) changed
        // Flush queued follow-up message automatically once current turn completes!
        // (146 e2: through the queue's own sender – with its id, also when the chat is not on screen)
        if (chatV.queued && !chatV.sending && !chatV.approvals.length) setTimeout(() => chatFlushQueue(), 80);
      }
    }
    renderChat();
  }
  if (!document.hidden) chatV.timer = setTimeout(chatPoll, chatV.busy || chatV.sending ? 1000 : 4000);
}
function setChatState(text) {
  fill($('chatState'), text);
}

/**
 * Minimal markdown → DOM (paragraphs, ``` blocks, lists, headings, quotes, `code`, **bold**, *italic*, links) – the
 * chat and the file preview (021 e2b). The tree comes from viewer.js (links only http(s)); text only via text nodes.
 */
const MD_WRAP = { b: 'strong', i: 'em', s: 'del' };
const FILE_REF_RE = /^(?:\.\/)?([\p{L}\p{N}\p{M}_@.-]+(?:\/[\p{L}\p{N}\p{M}_@.-]+)+\.[a-zA-Z0-9]{1,8})(?::(\d+)(?::\d+)?)?$/u;
export async function copyStr(text, btn) {
  const ok = window.ccs.copyText ? await window.ccs.copyText(text) : await navigator.clipboard?.writeText(text).then(() => true).catch(() => false);
  if (btn && ok) {
    const orig = btn.textContent;
    btn.classList.add('copied');
    btn.textContent = 'Copied ✓';
    setTimeout(() => ((btn.classList.remove('copied'), (btn.textContent = orig))), 1500);
  } else if (!ok) toast('Copy failed', 'err');
}
const webLink = (href, text) => h('a', { href, target: '_blank', rel: 'noopener noreferrer' }, text);
/** 215: the text of a code span, its http(s) addresses as links. */
function codeText(text) {
  const out = [];
  let at = 0;
  for (const u of window.zbView.urlSpans(text)) {
    out.push(text.slice(at, u.start), webLink(u.url, u.url));
    at = u.end;
  }
  return [...out, text.slice(at)];
}
const mdParts = (parts, dir = null, ls = null) =>
  parts.map((x) => {
    if (typeof x === 'string') return x;
    if (x.t === 'file' || (x.t === 'code' && x.path)) return ctx.linkedLink(ls, x);
    if (x.t === 'code') {
      const fm = dir && FILE_REF_RE.exec(x.text.trim());
      if (fm) return h('button', { type: 'button', class: 'md-file-ref', title: `Open ${fm[1]}`, onclick: () => ctx.openFileTab(dir, fm[1]) }, h('code', {}, x.text));
      return h('code', {}, codeText(x.text));
    }
    if (x.t === 'br') return h('br');
    if (x.t === 'task') return h('input', { type: 'checkbox', class: 'md-task', checked: x.done, disabled: true, 'aria-label': x.done ? 'Done' : 'To do' });
    if (MD_WRAP[x.t]) return h(MD_WRAP[x.t], {}, x.parts ? mdParts(x.parts, dir, ls) : x.text);
    return webLink(x.href, x.text);
  });
const mdLines = (lines, dir = null, ls = null) => lines.flatMap((l, i) => (i ? [h('br'), ...mdParts(l, dir, ls)] : mdParts(l, dir, ls)));
/** a GFM table in its own horizontally scrolling box – a wide table never stretches the message. */
function mdTable(b, dir = null, ls = null) {
  const cell = (tag, parts, k) => h(tag, { class: b.align[k] ? `al-${b.align[k]}` : null }, mdParts(parts, dir, ls));
  return h('div', { class: 'md-table-wrap' }, h('table', { class: 'md-table' }, h('thead', {}, h('tr', {}, b.head.map((p, k) => cell('th', p, k)))), b.rows.length ? h('tbody', {}, b.rows.map((r) => h('tr', {}, r.map((p, k) => cell('td', p, k))))) : null));
}
// ls (138): the session the text comes from – its links to local files open the linked-file preview
export function md(text, dir = null, ls = null) {
  const root = h('div', { class: 'md' });
  for (const b of window.zbView.mdBlocks(text)) {
    if (b.t === 'code') {
      const copyBtn = h('button', { type: 'button', class: 'md-copy', title: 'Copy code', onclick: (e) => copyStr(b.text, e.currentTarget) }, 'Copy');
      const head = h('div', { class: 'md-code-head' }, h('span', { class: 'md-code-lang' }, b.lang || 'code'), copyBtn);
      root.append(h('div', { class: 'md-code-wrap' }, head, h('pre', { class: 'md-code' }, h('code', {}, codeBlock(b.text, b.lang ? window.zbView.langOf(`x.${b.lang}`) : null, ls)))));
    } else if (b.t === 'table') root.append(mdTable(b, dir, ls));
    else if (b.t === 'h') root.append(h('div', { class: `md-h md-h${b.level}` }, mdParts(b.parts, dir, ls)));
    else if (b.t === 'ul' || b.t === 'ol') {
      root.append(
        h(
          b.t,
          {},
          b.items.map((it) => {
            const li = h('li', { class: it[0]?.t === 'task' ? 'md-li-task' : null }, mdParts(it, dir, ls));
            if (it.indent) li.style.marginLeft = `${Math.min(4, it.indent) * 18}px`;
            return li;
          }),
        ),
      );
    } else if (b.t === 'quote') root.append(h('blockquote', { class: 'md-q' }, mdLines(b.lines, dir, ls)));
    else if (b.t === 'hr') root.append(h('hr', { class: 'md-hr' }));
    else root.append(h('p', {}, mdLines(b.lines, dir, ls)));
  }
  return root;
}
/** 215: a code block with its addresses and (in a session) its absolute paths as links; the rest coloured as before. */
function codeBlock(text, lang, ls) {
  const links = window.zbView.codeLinks(text).filter((l) => l.url || ls);
  if (!links.length) return tokSpans(text, lang);
  const lines = window.zbView.highlight(text, lang).map((l) => [...l]);
  const toks = lines.flatMap((l, i) => (i ? [['', '\n'], ...l] : l));
  /** the tokens from the front up to n characters (a token on the border is cut) */
  const take = (n) => {
    const got = [];
    while (n > 0 && toks.length) {
      const [c, s] = toks[0];
      if (s.length <= n) got.push(toks.shift());
      else (got.push([c, s.slice(0, n)]), (toks[0] = [c, s.slice(n)]));
      n -= s.length;
    }
    return got;
  };
  const frag = document.createDocumentFragment();
  const plain = (n) => frag.append(tokSpans('', null, [take(n)]));
  let at = 0;
  for (const l of links) {
    plain(l.start - at);
    const s = take(l.end - l.start).map((x) => x[1]).join('');
    frag.append(l.url ? webLink(l.url, s) : ctx.linkedLink(ls, { t: 'file', bare: true, text: s, path: l.path }));
    at = l.end;
  }
  plain(Infinity);
  return frag;
}
/** Highlighted text as a fragment of spans + text nodes (viewer.js tokens; class names from a fixed set). */
export function tokSpans(text, lang, lines = window.zbView.highlight(text, lang)) {
  const frag = document.createDocumentFragment();
  lines.forEach((l, i) => {
    if (i) frag.append('\n');
    for (const [c, s] of l) {
      if (!c) frag.append(s);
      else {
        const sp = document.createElement('span');
        sp.className = `tk-${c}`;
        sp.textContent = s;
        frag.append(sp);
      }
    }
  });
  return frag;
}

export function toolGroup(tools, key, openTools, dir = null) {
  const bad = tools.filter((t) => t.ok === false).length;
  // Compact breakdown: "Read 4 · Edit 2 · Bash 1" instead of opaque "7 tools"
  const byName = new Map();
  for (const t of tools) byName.set(t.name, (byName.get(t.name) || 0) + 1);
  const breakdown = [...byName.entries()]
    .slice(0, 3)
    .map(([name, c]) => (c > 1 ? `${name} ×${c}` : name))
    .join(' · ');
  const extraCount = byName.size > 3 ? ` +${byName.size - 3}` : '';
  const d = h(
    'details',
    { class: 'chat-tools', open: openTools.has(key), ontoggle: (e) => (e.target.open ? openTools.add(key) : openTools.delete(key)) },
    h('summary', {}, I('settings', 13), h('span', {}, `${tools.length} ${tools.length === 1 ? 'tool' : 'tools'}`), breakdown ? h('span', { class: 'dim small tool-break' }, ` · ${breakdown}${extraCount}`) : null, bad ? h('span', { class: 'bad' }, `  · ${bad} failed`) : null),
    h(
      'ul',
      {},
      tools.map((t) => {
        const sum = t.summary || '';
        const maybePath = dir && /^(read|edit|write|view|read_file|write_file|edit_file|multiedit)$/i.test(t.name) && sum && !/\s/.test(sum.trim()) ? sum.trim().replace(/^\.\//, '') : null;
        const rel = maybePath && dir && maybePath.startsWith(`${dir}/`) ? maybePath.slice(dir.length + 1) : maybePath && !maybePath.startsWith('/') ? maybePath : null;
        const detail = t.input || t.output ? h('details', { class: 'tool-io' }, h('summary', { class: 'dim small' }, 'Details'), t.input ? h('pre', { class: 'tool-pre' }, typeof t.input === 'string' ? t.input : JSON.stringify(t.input, null, 2)) : null, t.output ? h('pre', { class: 'tool-pre' }, String(t.output).slice(0, 4000)) : null) : null;
        return h(
          'li',
          { class: t.ok === false ? 'bad' : '' },
          h('span', { class: 'tmark' }, t.ok === false ? I('error', 12) : t.ok ? I('check', 12) : '·'),
          h('b', {}, t.name),
          rel ? h('button', { type: 'button', class: 'targ linkish', title: `Open ${rel}`, onclick: () => ctx.openFileTab(dir, rel) }, ` ${rel}`) : sum ? h('span', { class: 'targ' }, ` ${sum}`) : null,
          t.error ? h('div', { class: 'terr' }, t.error) : null,
          detail,
        );
      }),
    ),
  );
  return d;
}
export function renderChat() {
  const info = chatV.info;
  const ext = chatV.ext;
  const asst = !ext && !!window.zbAssistant?.isDir(chatV.dir); // 168 e2: the Assistant's chat
  const title = asst ? 'Assistant' : ext ? info?.title || ext.title || 'Session' : info?.nameLocked && info.name ? info.name : ctx.sessDisplay(info?.name) || 'New chat';
  const rawAgent = ext ? ext.agent : info?.agent;
  const agent = ctx.chatAgent(rawAgent);
  const noChat = !!ext && ctx.agentKnown(rawAgent) && !ctx.agentInfo(rawAgent).continueAsChat; // continued in a terminal
  // the agent shown (badge, tab, head): the session's own – `agent` is the one a message here would run on
  const viewAgent = ctx.agentKnown(rawAgent) ? rawAgent : agent;
  const who = ctx.agentInfo(viewAgent).short;
  const busy = chatV.busy || chatV.pending != null;
  // running in a terminal outside domek.sh – the field is not that terminal: a card says so (+ Take over here)
  const foreign = !!(ext && info?.active);
  if (!foreign) chatV.takeover = chatV.confirm = false;
  ctx.renderAtt();
  ctx.renderChatNotice(foreign, viewAgent);
  ctx.syncAssistantChat(asst);
  if (info || ext) ctx.retitleTab(ctx.tabs.list.find((t) => t.chat === chatV), title, viewAgent);
  // no folder next to the state (it is in the tooltip); on a phone: back · title · state, the hint after "–" hidden
  const where = tilde(info?.cwd || chatV.dir);
  // 063 G: the same head as a live session's Messages (convTitle / convState)
  ctx.convTitle($('chatTitle'), viewAgent, title);
  if (asst) $('chatTitle').querySelector('.agent-tag')?.replaceChildren(I('sparkle', 13)); // 181 (P3-7): the Assistant's ✨, as in its tab
  $('chatTitle').title = `${title}\n${ctx.AGENT_FULL[viewAgent]} · ${where}`;
  if (ext) ctx.convState($('chatState'), chatV.pending ? ctx.HEAD_STATE.working : foreign ? (chatV.busy ? 'Working in a terminal outside domek.sh' : 'Open in a terminal outside domek.sh') : 'Outside domek.sh', chatV.pending || foreign ? null : noChat ? 'Continue in Terminal to go on with it' : 'send a message to continue it');
  const asks = ext ? [] : chatV.approvals;
  titleAsks = asks.length;
  updateTitle();
  if (!ext && asks.length) ctx.convState($('chatState'), 'Waiting for your approval');
  // the state in words first (like the terminal head); 063 G: the permission mode in plain words, model and cost as its hint
  else if (!ext) ctx.convState($('chatState'), busy ? ctx.HEAD_STATE.working : chatV.open ? (chatV.entries?.length ? ctx.HEAD_STATE.idle : 'New conversation') /* 180: no turn yet */ : 'Ended', busy ? null : chatV.open ? [ctx.permText(agent, info?.permissionMode), info?.model, info?.costUsd ? cost(info.costUsd, 4) : ''].filter(Boolean).join(' · ') : 'send a message to continue');
  $('chatState').title = !ext && info?.permissionMode ? `Permission mode: ${info.permissionMode}` : '';
  paintCtx($('chatCtx'), info?.context || null); // 211
  ctx.convStop($('chatStopBtn'), chatV.busy && !ext, `Stop ${who}’s answer`);
  $('chatMore').classList.toggle('hidden', !ctx.chatMenuItems().length);
  $('chat').classList.toggle('ended', !chatV.open && !busy);
  $('chat').classList.toggle('working', busy);
  // Queueing: allow sending even while busy in Chat (queues follow-up message!)
  $('chatSendBtn').disabled = (ext ? chatV.pending != null : false) || chatV.sending;
  $('chatSendBtn').title = busy && !ext ? 'Queue follow-up message (sent when current turn finishes)' : 'Send (Enter)';
  const to = asst ? 'the Assistant' : who; // 181 (P3-7): the Assistant is not "Claude" to the user
  $('chatInput').placeholder = noChat ? `${who} has no chat here – Continue in Terminal` : foreign && !chatV.takeover ? 'Take over to write here…' : busy && !ext ? `Queue next message for ${to}…` : `Message ${to}…`;
  ctx.renderChatQueue();
  $('chat').classList.toggle('asking', asks.length > 0);
  // sub-agent cards (their state comes with every poll, also for turns before `next`) + the running ones' bar
  // every card, the bar and the view from the server's `bg` (an older server: its subagents / shells)
  const sub = { states: ctx.bgMap(info), working: busy || !!info?.working, open: (s) => ctx.openSub(ext ? { kind: 'ext', dir: chatV.dir, ref: ext.id } : { kind: 'chat', dir: chatV.dir, ref: chatV.id }, s, sub.states), linked: ext ? { kind: 'ext', dir: chatV.dir, agent: ext.agent, id: ext.id } : chatV.id ? { kind: 'chat', dir: chatV.dir, id: chatV.id } : null };
  const sig = JSON.stringify([chatV.entries, chatV.busy, chatV.open, chatV.pending, agent, !!ext, !!info, !!chatV.failed, !!info?.active, asks, [...chatV.deciding], info?.bg || [info?.subagents, info?.shells]]);
  if (sig === chatV.sig) return;
  const log = $('chatLog');
  if (ctx.hasSelectionIn(log)) {
    ctx.deferredRender.add(() => renderChat());
    return;
  }
  chatV.sig = sig;
  const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 80;
  const nodes = ctx.entryNodes(chatV.entries, chatV.openTools, chatV.dir, sub);
  const shown = chatV.pending != null ? [...chatV.entries, { role: 'user', text: chatV.pending }] : chatV.entries;
  if (chatV.pending != null) nodes.push(h('div', { class: 'msg user pending' }, chatV.pendingAtt?.length ? ctx.attNodes(chatV.dir, chatV.pendingAtt) : null, chatV.pending));
  if (asks.length) {
    for (const a of asks) nodes.push(ctx.approvalNode(a, who));
    nodes.push(ctx.waitRow('Waiting for your approval'));
  } else {
    const wait = workingNode(shown, busy, who);
    if (wait) nodes.push(wait);
  }
  // an empty log says why – still loading (skeleton), a new chat (what to ask), or a session whose messages
  // were not kept (an older chat, or a transcript removed) – not the "ask anything" of a new one
  if (!shown.length && !busy) {
    if (!info && !chatV.failed) nodes.push(ctx.chatSkeleton());
    else if (!info) nodes.push(h('div', { class: 'chat-empty dim' }, 'This chat could not be opened.'));
    else if (ext || !chatV.open) nodes.push(h('div', { class: 'chat-empty dim' }, h('b', {}, 'No transcript for this session'), h('br'), `Its messages were not kept${ext ? ' in the transcript' : ''}. A message here continues the same session with ${who}.`));
    else if (asst) nodes.push(h('div', { class: 'chat-empty dim asst-empty' }, h('b', {}, 'Ask about any project'), h('br'), 'What is going on in my sessions? · What did we decide about the login last week? · Tell the session in api to run the tests. – Messages to sessions come back here as drafts: you send, edit or cancel them.'));
    else nodes.push(h('div', { class: 'chat-empty dim' }, `Ask ${who} anything about this project – it can read and change files here. Only the messages are shown; tool calls fold into one line under each answer.`));
  }
  if (ext && !chatV.pending && !foreign && noChat) {
    // no chat mode for this agent – Continue opens the conversation in a terminal (<bin> --resume <id>)
    const ai = ctx.agentInfo(rawAgent);
    nodes.push(
      h(
        'div',
        { class: 'chat-meta ext-note' },
        `Started outside domek.sh. ${ai.short} has no chat here – Continue opens this conversation in Terminal (${ai.bin} --resume).`,
        ' ',
        h('button', { type: 'button', class: 'btn small continue-ext', title: `${ai.bin} --resume ${ext.id}`, onclick: () => ctx.openTerm('external', `ext-${ai.id}-${ext.id}`) }, I('terminal', 14), 'Continue in Terminal'),
      ),
    );
  } else if (ext && !chatV.pending && !foreign)
    nodes.push(
      h(
        'div',
        { class: 'chat-meta ext-note' },
        `Started outside domek.sh. A message here continues it as a chat (${ctx.agentInfo(agent).bin} --resume, ${ctx.agentInfo(agent).bypassOnly ? `${who} rules` : 'mode ask: you approve risky actions here'}); the session's own files are not changed.`,
      ),
    );
  if (ext) nodes.push(claudeAliasHint(rawAgent));
  nodes.push(ctx.subsBar(sub));
  if (!ext && !chatV.open && chatV.entries.length) nodes.push(ctx.convEnd(`Session ended${info?.recap?.state === 'done' ? ' – summary in the history' : info?.recap ? ' – summarizing…' : ''}`));
  fill(log, nodes);
  if (atBottom || chatV.justSent || asks.length > (chatV.askN || 0)) log.scrollTop = log.scrollHeight; // a new question is always in view
  chatV.askN = asks.length;
  chatV.justSent = false;
}
/**
 * 039 e3: a Claude session started with plain `claude` (in iTerm…) – once, a quiet offer of a shell shortcut that
 * starts every next one inside domek (the Mac terminal and the phone share it). Nothing is changed on the computer:
 * the line is shown and copied, the user pastes it into their shell's startup file. × hides it for good (this device).
 */
const ALIAS_HINT_KEY = 'zb.claudeAliasHint';
const CLAUDE_ALIAS_LINE = "alias claude='domek claude'";
function claudeAliasHint(agent) {
  if (agent !== 'claude' || isPhone() || ctx.state.screenshot) return null;
  try {
    if (localStorage.getItem(ALIAS_HINT_KEY)) return null;
  } catch {
    return null;
  }
  const box = h(
    'div',
    { class: 'alias-hint', role: 'note' },
    h(
      'div',
      { class: 'alias-hint-txt' },
      h('b', {}, 'Started with plain claude?'),
      ' With this line in your shell’s startup file (~/.zshrc), every new ',
      h('code', {}, 'claude'),
      ' runs inside domek.sh – the same session in your terminal and on the phone, with approvals in Messages. It needs domek serve running; ',
      h('code', {}, 'command claude'),
      ' still starts plain Claude Code.',
    ),
    h('div', { class: 'alias-hint-row' }, h('code', { class: 'alias-hint-line' }, CLAUDE_ALIAS_LINE), h('button', { type: 'button', class: 'btn small alias-copy', onclick: async () => { if (await ctx.copyText(CLAUDE_ALIAS_LINE, 'line copied – paste it into ~/.zshrc, then open a new terminal')) try { localStorage.setItem(ALIAS_HINT_KEY, 'copied'); } catch {} } }, I('copy', 14), 'Copy')),
    h('button', { type: 'button', class: 'x alias-hint-x', title: 'Don’t show this again', 'aria-label': 'Don’t show this again', onclick: () => {
      try {
        localStorage.setItem(ALIAS_HINT_KEY, 'dismissed');
      } catch {}
      box.remove();
    } }, I('close', 13)),
  );
  return box;
}
