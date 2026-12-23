// Unified Messages/Chat conversation primitives, approvals, entry rendering, and sub-agent/background work views.
import { ctx } from './ctx.js';
import { $, I, IS_MAC, cost, dur, errShort, fill, h, mark, toast } from './helpers.js';
/** The line under a finished turn: "Done in 2m 14s · $0.12" (just "Done" when nothing was measured). */
export const doneLine = (e) => {
  const d = dur(e?.durationMs);
  return `Done${d ? ` in ${d}` : ''}${e?.costUsd != null ? ` · ${cost(e.costUsd, 4)}` : ''}`;
};

// ----- 063 G: one conversation component – the chat (#chat) and a live session's Messages (#term) share the head,
// the state line in plain words, the bubbles / tools / cards (entryNodes, approvalNode, clarifyCard, subsBar), the
// waiting row, the end note and Stop next to Send; only the data behind them differs (chatV vs term) -----
/** A session's live state in a head (the sidebar keeps its short STATE_TXT). */
// 151 e2 / 180: the words of every list (zbCalm.sessState) – capitalised for a head; working keeps its …
export const HEAD_STATE = new Proxy({}, { get: (_, k) => { const st = typeof k === 'string' ? window.zbCalm?.sessState(k) : null; if (!st) return undefined; return st.key === 'working' ? 'Working…' : st.label[0].toUpperCase() + st.label.slice(1); } });
/** Permission modes in plain words (chat: src/chat.js CHAT_PERMISSION_MODES; automations: config.js; Hermes: rules / yolo). */
const PERM_TXT = {
  ask: 'asks before risky steps',
  default: 'asks before risky steps',
  manual: 'asks before risky steps',
  acceptEdits: 'edits files without asking',
  auto: 'decides what to ask',
  plan: 'plans only, no changes',
  dontAsk: 'only pre-allowed tools',
  bypassPermissions: 'never asks',
};
export const permText = (agent, mode) => (ctx.agentInfo(agent).bypassOnly ? (mode === 'yolo' || mode === 'bypassPermissions' ? 'never asks (yolo)' : `${ctx.agentInfo(agent).short} rules`) : PERM_TXT[mode] || mode || '');
/** The head's title: the agent's avatar + the session's name (+ small marks after it). */
export function convTitle(el, agent, title, extra = []) {
  fill(el, h('span', { class: `agent-tag agent-${agent}`, title: ctx.AGENT_FULL[agent] || agent }, ctx.agentIcon(agent)), h('span', { class: 'tt-name' }, title), ...extra);
}
/** The head's state: the state in words, a quieter hint after "–" (hidden on a phone). */
export function convState(el, main, hint = null) {
  fill(el, main || '', hint ? h('span', { class: 'st-hint' }, ` – ${hint}`) : null);
}
/** Dots + "Waiting for your approval…" under the approval cards. */
// 180 (P2-4): typing dots only while the agent works – a session waiting for you shows a still mark
export const waitRow = (text) => h('div', { class: 'chat-wait asking', role: 'status', 'aria-label': 'Waiting for your approval' }, h('div', { class: 'chat-step' }, I('pause', 13), ' ', text));
/** The last line of an ended conversation. */
export const convEnd = (text) => h('div', { class: 'chat-meta muted conv-end' }, text);
/** Stop next to Send: shown while the agent works (or waits on a card). */
export function convStop(btn, show, title) {
  btn.classList.toggle('hidden', !show);
  btn.title = title;
  btn.setAttribute('aria-label', title);
}
/**
 * A session started outside domek.sh that goes on only in a terminal (Continue in Terminal → `<bin> --resume`, a live
 * session): an agent with no chat here (Antigravity, Codex) and, since 240, Claude Code. Only Hermes Agent is still
 * continued from the message field (externalContinue).
 */
export const extViaTerminal = (agent) => !(ctx.agentKnown(agent) && ctx.agentInfo(agent).continueAsChat && agent !== 'claude');
/**
 * the card above the field of an external session that is open in a terminal outside domek.sh (Terminal.app,
 * iTerm…). domek.sh cannot type into that terminal: the card says so and how to get a shared session (`domek claude`),
 * and offers "Take over here" – a separate continuation (--resume) that the terminal does not see, confirmed here
 * first (also when Send is pressed before). Three steps: info → confirm → taken over (the next message continues it).
 */
export function renderChatNotice(foreign, agent) {
  const el = $('chatNotice');
  const C = ctx.chatV;
  const step = !foreign || C.pending != null ? null : C.takeover ? 'taken' : C.confirm ? 'confirm' : 'info';
  const sig = JSON.stringify([C.dir, C.ext?.id || C.id, step, agent, !!C.busy, !!$('chatInput').value.trim()]); // #chatNotice is shared by every chat
  if (el._sig === sig) return;
  el._sig = sig;
  el.classList.toggle('hidden', !step);
  if (!step) return fill(el, null);
  const cmd = `domek ${ctx.chatAgent(agent)}`;
  const who = ctx.AGENT_NAME[agent] || ctx.agentInfo(agent).short;

  const mac = IS_MAC ? 'your Mac' : 'your computer';
  const card = (cls, icon, head, text, actions) => h('div', { class: `cn-card ${cls}` }, h('div', { class: 'cn-head' }, I(icon, 15), head), h('div', { class: 'cn-text' }, ...text), actions ? h('div', { class: 'cn-actions' }, ...actions) : null);
  const take = (send) => {
    C.confirm = false;
    C.takeover = true;
    ctx.renderChat();
    if (send && $('chatInput').value.trim()) ctx.chatSendNow();
    else $('chatInput').focus();
  };
  // an agent with no chat here (Antigravity) or Claude Code (240) cannot be taken over as a chat – it goes on in its own terminal
  if (extViaTerminal(agent)) {
    const ai = ctx.agentInfo(agent);
    return fill(
      el,
      card('warn', 'terminal', C.busy ? `${who} is working in a terminal outside domek.sh` : 'Open in a terminal outside domek.sh', [
        `This ${who} conversation is running in a terminal on `,
        IS_MAC ? 'your Mac' : 'your computer',
        `, outside domek.sh – messages from here cannot reach it${ctx.agentInfo(agent).continueAsChat ? '' : `, and ${who} has no chat here`}. Write to it in that terminal; once it is closed there, Continue in Terminal opens it here (`,
        h('code', {}, `${ai.bin} --resume`),
        ').',
      ]),
    );
  }
  if (step === 'info')
    return fill(
      el,
      card(
        'warn',
        'terminal',
        C.busy ? `${who} is working in a terminal outside domek.sh` : 'Open in a terminal outside domek.sh',
        ['This session is running in a terminal on ', mac, ', outside domek.sh – messages from here cannot reach that terminal. To write to a session from your phone too, start it with ', h('code', {}, cmd), ' in the terminal.'],
        [h('button', { class: 'btn small cn-take', type: 'button', onclick: () => ((C.confirm = true), ctx.renderChat()) }, 'Take over here')],
      ),
    );
  if (step === 'confirm') {
    const withText = !!$('chatInput').value.trim();
    return fill(
      el,
      card(
        'warn',
        'warning',
        'Take over this session here?',
        [`A message here starts a separate continuation of it (${agent} --resume). The terminal on `, mac, ` will not see it, and both copies can change the same files${C.busy ? ' – the terminal copy is working right now' : ''}.`],
        [h('button', { class: 'btn ghost small', type: 'button', onclick: () => ((C.confirm = false), ctx.renderChat()) }, 'Cancel'), h('button', { class: 'btn primary small cn-confirm', type: 'button', onclick: () => take(true) }, withText ? 'Take over and send' : 'Take over')],
      ),
    );
  }
  return fill(el, card('info', 'info', 'Taken over here', ['Your next message starts a separate continuation of this session. The terminal on ', mac, ' will not see it.'], [h('button', { class: 'btn ghost small', type: 'button', onclick: () => ((C.takeover = false), ctx.renderChat()) }, 'Undo')]));
}
/**
 * A question of mode "ask" (src/approve.js describe: title, detail, extra, file): "Claude wants to use: Bash" + the
 * command / file and change, with Approve · Deny · Always in this session. Text only via text nodes.
 */
export function approvalNode(a, who, { busy = ctx.chatV.deciding.has(a.id), onDecide = decideNow, scope = 'chat' } = {}) {
  const bash = /^bash$/i.test(a.tool);
  const btn = (label, decision, cls, title) => h('button', { class: `btn ${cls}`, disabled: busy, title, onclick: () => onDecide(a.id, decision) }, label);
  return h(
    'div',
    { class: 'approval', role: 'group', 'aria-label': `${who} wants to use ${a.tool}` },
    h('div', { class: 'approval-head' }, `${who} wants to use: `, h('b', {}, a.title || a.tool)),
    a.detail ? h(a.file ? 'div' : 'pre', { class: a.file ? 'approval-file' : 'approval-cmd' }, a.detail) : null,
    a.extra ? h('pre', { class: 'approval-extra' }, a.extra) : null,
    a.note ? h('div', { class: 'approval-note' }, a.note) : null,
    h(
      'div',
      { class: 'approval-btns' },
      btn('Approve', 'allow', 'primary', 'allow this once'),
      btn('Deny', 'deny', 'danger', `${who} is told you refused`),
      btn('Always in this session', 'always', '', bash ? `allow this exact command for the rest of this ${scope}` : `allow ${a.tool} for the rest of this ${scope}`),
    ),
  );
}
async function decideNow(requestId, decision) {
  const C = ctx.chatV;
  const { dir, id } = C;
  if (!id || C.deciding.has(requestId)) return;
  C.deciding.add(requestId);
  ctx.renderChat();
  let r;
  try {
    r = await window.ccs.chatDecide(dir, id, requestId, decision);
  } catch (e) {
    r = { ok: false, error: e.message };
  }
  if (!r?.ok) {
    C.deciding.delete(requestId);
    toast(`✗ ${r?.error || 'not sent'}`, 'err');
  }
  ctx.refresh(); // the Inbox count, the amber glow
  if (ctx.chatV !== C) return;
  await ctx.chatPoll();
}
/** Chat entries (src/chat.js chatEntries) → bubbles; consecutive tool calls fold into one line. */
// sub: (047) { states: Map tool_use id → sub-agent state, open(state) } – an Agent / Task call is a card, not a tool line
export function entryNodes(entries, openTools, dir = null, sub = null) {
  const nodes = [];
  let tools = [];
  let toolKey = 0;
  const flush = () => {
    if (tools.length) nodes.push(ctx.toolGroup(tools, toolKey, openTools, dir));
    tools = [];
  };
  let lastUserText = '';
  entries.forEach((e, i) => {
    if (e.type === 'tool' && (e.shell?.id || e.cron?.id)) {
      // a background command (Bash run_in_background) – a card like a sub-agent's, its output in the same view
      // a Monitor (e.shell kind monitor) and a session cron job (e.cron) – the same card
      flush();
      nodes.push(bgCard(e, sub));
      return;
    }
    if (e.type === 'tool' && e.agent?.id) {
      flush();
      // Hermes's delegate_task with several tasks – a card per task (ids "<call>#<i>")
      if (Array.isArray(e.agent.tasks) && e.agent.tasks.length) for (const t of e.agent.tasks) nodes.push(bgCard({ ...e, agent: { ...e.agent, ...t } }, sub));
      else nodes.push(bgCard(e, sub));
      return;
    }
    if (e.type === 'tool') {
      if (!tools.length) toolKey = i;
      tools.push(e);
      return;
    }
    flush();
    if (e.role === 'user') {
      lastUserText = String(e.text || '');
      nodes.push(h('div', { class: `msg user${e.attachments?.length ? ' with-att' : ''}${e.from === 'assistant' ? ' from-asst' : ''}` }, e.from === 'assistant' ? h('span', { class: 'from-asst-tag', title: 'Written by the Assistant, sent by you from its draft' }, I('sparkle', 11), 'from Assistant') : null, e.attachments?.length ? ctx.attNodes(dir, e.attachments) : null, userTextNodes(e, dir)));
    } else if (e.type === 'files' && e.files?.length)
      // files of the turn (022): the outbox ("created") and files written / edited by the agent
      nodes.push(h('div', { class: 'ftiles msg-files' }, e.files.map((f) => ctx.fileTile({ dir, path: f.path }, { name: f.name || f.path.split('/').pop(), size: f.size, kind: f.kind, label: f.source === 'outbox' ? 'created' : 'edited' }))));
    else if (e.role === 'assistant') {
      const copyBtn = h('button', { type: 'button', class: 'msg-copy', title: 'Copy message', onclick: (ev) => ctx.copyStr(e.text || '', ev.currentTarget) }, I('copy', 12), 'Copy');
      nodes.push(h('div', { class: 'msg assistant' }, ctx.md(e.text, dir, sub?.linked || null), sub?.linked ? ctx.linkedThumbs(sub.linked, e.text) : null, h('div', { class: 'msg-acts' }, copyBtn)));
    } else if (e.type === 'result') {
      const retry = !e.ok && lastUserText ? h('button', { type: 'button', class: 'btn ghost tiny msg-retry', onclick: (ev) => {
        // 210 e3: in the Assistant's panel / sheet the text goes back to its own field
        const el = ev.currentTarget.closest('#asstPanel') ? $('apInput') : !$('chat').classList.contains('hidden') ? $('chatInput') : $('termInput');
        if (el) {
          el.value = lastUserText;
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.focus();
        }
      } }, I('refresh', 12), 'Retry') : null;
      // 235 e2 (Peak-End): the end of a turn says "Done", a failed one says why in plain words
      nodes.push(h('div', { class: `chat-meta${e.ok ? '' : ' err'}` }, e.ok ? mark('check', doneLine(e)) : mark('error', errShort(e.error || 'error')), retry));
    } else if (e.type === 'mark' && e.kind === 'compact') {
      // Claude Code's summary of a compacted conversation – a thin separator, the summary folded under it
      const key = `compact:${i}`;
      const summary = e.text.replace(/^\s*This session is being continued from a previous conversation[^\n]*\n*/i, '').trim();
      nodes.push(
        h(
          'details',
          { class: 'chat-compact', open: openTools.has(key), ontoggle: (ev) => (ev.target.open ? openTools.add(key) : openTools.delete(key)) },
          h('summary', { title: 'Claude Code compacted the conversation – show its summary' }, h('span', { class: 'cc-line', 'aria-hidden': 'true' }), h('span', { class: 'cc-label' }, 'Conversation compacted'), h('span', { class: 'cc-line', 'aria-hidden': 'true' })),
          summary ? h('div', { class: 'cc-body' }, ctx.md(summary, dir)) : null,
        ),
      );
    } else if (e.type === 'mark' && e.kind === 'session') {
      // 179: the terminal went on in another conversation (/clear, /resume) – what came before stays above
      nodes.push(h('div', { class: 'chat-compact chat-newconv', role: 'separator', title: 'Claude Code started a new conversation in this terminal – the earlier one is above' }, h('span', { class: 'cc-line', 'aria-hidden': 'true' }), h('span', { class: 'cc-label' }, e.text || 'New conversation'), h('span', { class: 'cc-line', 'aria-hidden': 'true' })));
    } else if (e.type === 'mark' && e.kind === 'branch') {
      // 185 e2: a branch – the parent's conversation up to the branch is above; this session's own messages below
      nodes.push(h('div', { class: 'chat-compact chat-newconv chat-branch', role: 'separator', title: 'This session is a branch – above: its parent’s conversation up to the branch (later messages of the parent are not shown)' }, h('span', { class: 'cc-line', 'aria-hidden': 'true' }), h('span', { class: 'cc-label' }, e.text || 'Branched'), h('span', { class: 'cc-line', 'aria-hidden': 'true' })));
    } else if (e.type === 'mark') nodes.push(h('div', { class: 'chat-meta chat-interrupted', title: e.text }, 'interrupted'));
    else if (e.type === 'note' && e.kind === 'hint') nodes.push(h('div', { class: 'chat-meta hint-note', role: 'note' }, h('span', { class: 'hint-ic', 'aria-hidden': 'true' }, 'i'), h('span', {}, e.text)));
    else if (e.type === 'note') nodes.push(h('div', { class: `chat-meta ${e.kind === 'stopped' ? 'muted' : 'err'}` }, e.kind === 'stopped' ? 'stopped' : e.text));
  });
  flush();
  return nodes;
}
// ----- 047: sub-agents in Messages – a card per Agent / Task call, the running ones in a bar, a read-only view -----
// one model for every kind and harness – the server's `bg` (src/bg/index.js bgPublic): one card, one bar and one
// view drawn from it alone; the page never guesses "running" (D10).
const SUB_STATE = { running: 'working', waiting: 'waiting on background work', done: 'done', error: 'failed', stopped: 'stopped', unknown: 'no news – state unknown', scheduled: 'scheduled' };
const SHELL_STATE = { running: 'running', waiting: 'running', done: 'finished', error: 'failed', stopped: 'stopped', unknown: 'no news – state unknown', scheduled: 'scheduled' };
/** A task that is still at work (waiting on its own background work counts – 109). */
export const bgActive = (s) => s?.state === 'running' || s?.state === 'waiting';
export const isShell = (s) => s?.kind === 'shell' || s?.kind === 'process'; // a Hermes background process draws as one
const MONITOR_STATE = { running: 'watching', waiting: 'watching', done: 'ended', error: 'failed', stopped: 'stopped', unknown: 'no news – state unknown' };
const CRON_STATE = { scheduled: 'scheduled', running: 'scheduled', done: 'ended', error: 'failed', stopped: 'stopped', unknown: 'no news – state unknown' };
/** "4:38" (today) / "Dec 6 4:38" – a card's fixed time (never a ticking one). */
function bgClock(iso) {
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return '';
  const t = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  return d.toDateString() === new Date().toDateString() ? t : `${d.toLocaleDateString([], { month: 'short', day: 'numeric' })} ${t}`;
}
/** A server from before 135 e3: its `subagents` (047) / `shells` (133) cards → tasks of the same shape as `bg`. */
export function legacyBg(subagents, shells) {
  const sub = (Array.isArray(subagents) ? subagents : []).filter((s) => s && typeof s.id === 'string').map((s) => ({ ...s, key: s.id, kind: 'subagent', anchor: s.id, aliases: [], state: s.waiting && s.state === 'running' ? 'waiting' : s.state || 'unknown', view: s.agentId || null }));
  const sh = (Array.isArray(shells) ? shells : []).filter((s) => s && typeof s.id === 'string').map((s) => ({ ...s, key: s.id, kind: 'shell', anchor: s.id, aliases: [], state: s.state || 'unknown', view: s.agentId || null }));
  return [...sub, ...sh];
}
/** The tasks of a response (`bg`, or an older server's cards) → Map tool_use id (anchor and aliases) → task. */
export function bgMap(r) {
  const list = Array.isArray(r?.bg) ? r.bg : legacyBg(r?.subagents, r?.shells);
  const m = new Map();
  for (const t of list) if (t && typeof t === 'object') for (const id of [t.anchor, ...(Array.isArray(t.aliases) ? t.aliases : [])]) if (typeof id === 'string' && id && !m.has(id)) m.set(id, t);
  return m;
}
/** Every task of a map once (aliases point at the same one). */
const bgList = (states) => [...new Set(states?.values() || [])];
/**
 * The task of a card: the server's (by its tool_use id), else only what the tool call itself proves – a failed call, a
 * foreground call answered, one still pending while the session is at work; anything else is "unknown" (D10).
 */
function bgOf(e, sub) {
  const shell = !!e.shell?.id;
  const cron = !shell && !!e.cron?.id;
  const id = shell ? e.shell.id : cron ? e.cron.id : e.agent.id;
  const s = sub?.states?.get(id);
  if (s) return s;
  const st = e.ok === false ? 'error' : !shell && !cron && e.ok && !e.agent.background ? 'done' : e.ok == null && sub?.working ? 'running' : 'unknown';
  if (cron) return { key: id, kind: 'cron', anchor: id, type: 'cron', description: e.cron.prompt || '', command: e.cron.cron || '', schedule: e.cron.schedule || '', fires: 0, state: st, endless: true, startedAt: e.cron.startedAt || null, endedAt: null, view: null };
  return shell
    ? { key: id, kind: e.shell.kind === 'monitor' ? 'monitor' : 'shell', anchor: id, type: 'shell', description: e.shell.description, command: e.shell.command, state: st, endless: !!e.shell.persistent, exitCode: null, startedAt: e.shell.startedAt || null, endedAt: null, view: null }
    : { key: id, kind: 'subagent', anchor: id, type: e.agent.type, description: e.agent.description, state: st, steps: null, startedAt: null, endedAt: null, view: null };
}
function subTime(s) {
  const a = Date.parse(s.startedAt || '');
  if (!a) return '';
  // an ended one without a known end has no length (never "0s")
  if (!bgActive(s) && !Date.parse(s.endedAt || '')) return '';
  const b = bgActive(s) ? Date.now() : Date.parse(s.endedAt || '');
  return dur(Math.max(0, b - a));
}
/** A card's state line: "working · 3 steps · 1m 2s", "failed · exit code 1 · 4s" (a view's d: waiting as a flag). */
function bgMetaText(s) {
  const st = s.waiting && s.state === 'running' ? 'waiting' : s.state;
  // a Monitor "watching · until 4:38" / "ended"; a cron job "scheduled · Every 10 minutes · fired 3× · last 4:12"
  if (s.kind === 'monitor') return [MONITOR_STATE[st] || st, bgActive(s) ? (s.endless ? 'no time limit' : s.expiresAt ? `until ${bgClock(s.expiresAt)}` : '') : '', st === 'unknown' ? '' : subTime(s)].filter(Boolean).join(' · ');
  if (s.kind === 'cron') return [CRON_STATE[st] || st, s.fires ? `ran ${s.fires}×` : 'not run yet', s.lastFireAt ? `last ${bgClock(s.lastFireAt)}` : ''].filter(Boolean).join(' · ');
  if (isShell(s)) return [SHELL_STATE[st] || st, s.exitCode != null && !bgActive(s) ? `exit code ${s.exitCode}` : '', st === 'unknown' ? '' : subTime(s)].filter(Boolean).join(' · ');
  return [SUB_STATE[st] || st, s.steps != null ? `${s.steps} ${s.steps === 1 ? 'step' : 'steps'}` : '', st === 'unknown' ? '' : subTime(s)].filter(Boolean).join(' · ');
}
/** A whole second while something runs – the cards' "working · 3m 12s" ticks with the polls. */
const subTick = (states) => (bgList(states).some(bgActive) ? Math.floor(Date.now() / 1000) : 0);
const bgIcon = (s) => (bgActive(s) ? h('span', { class: 'ac-spin' }) : s.state === 'unknown' ? h('b', { class: 'ac-q' }, '?') : I(s.state === 'done' ? 'check' : s.state === 'error' ? 'error' : s.state === 'scheduled' ? 'clock' : 'stop', 13));
/** One card for every kind of background task (sub-agent 047, background command 133; Monitor / cron: e3b). */
export function bgCard(e, sub) {
  const s = bgOf(e, sub);
  const mon = s.kind === 'monitor';
  const cron = s.kind === 'cron';
  const shell = isShell(s) || mon;
  const can = !!(sub?.open && s.view);
  const cmd = shell || cron ? String(s.command || e.shell?.command || e.cron?.cron || '') : '';
  const title = cron
    ? `A cron job of this session${cmd ? ` (${cmd})` : ''} – each run sends its prompt to the agent\n${String(s.description || '').slice(0, 300)}`
    : shell
      ? (can ? `Show the output of this ${mon ? 'monitor' : 'command'}\n${cmd.slice(0, 300)}` : cmd.slice(0, 300))
      : can ? 'Show what this subagent is doing' : s.state === 'unknown' ? 'domek.sh has no news of this subagent' : 'Nothing to show for this subagent yet';
  const st = s.state === 'waiting' ? 'running st-waiting' : s.state;
  const kind = cron ? 'Scheduled' : mon ? 'Monitor' : shell ? 'Background' : 'Subagent';
  const head = cron ? s.schedule || cmd || 'cron job' : shell ? s.description || cmd.slice(0, 80) || 'command' : s.type || 'agent';
  const top = h('span', { class: 'ac-top' }, h('span', { class: 'ac-kind' }, kind), h('b', {}, head));
  const desc = cron ? (s.description ? h('span', { class: 'ac-desc' }, String(s.description).slice(0, 200)) : null) : shell ? (cmd && s.description !== cmd ? h('code', { class: 'ac-desc ac-cmd' }, cmd.replace(/\s+/g, ' ').slice(0, 200)) : null) : s.description ? h('span', { class: 'ac-desc' }, s.description) : null;
  return h(
    'button',
    { type: 'button', class: `agent-card${shell || cron ? ' shell-card' : ''}${mon ? ' mon-card' : ''}${cron ? ' cron-card' : ''} st-${st}`, disabled: !can, title, onclick: can ? () => sub.open(s) : null },
    h('span', { class: 'ac-ic', 'aria-hidden': 'true' }, bgIcon(s)),
    h('span', { class: 'ac-body' }, top, desc, h('span', { class: 'ac-meta' }, bgMetaText(s))),
    can ? h('span', { class: 'ac-go', 'aria-hidden': 'true' }, I('chevron-right', 14)) : null,
  );
}
/**
 * "Subagents: 2 running" / "Background: 2 shells · 1 subagent running · 1 waiting" at the bottom of Messages (sticky) –
 * a chip per active one opens its view. Endless tasks (cron, a persistent Monitor) never count as running.
 */
export function subsBar(sub) {
  const all = bgList(sub?.states);
  if (!all.length) return null;
  const run = all.filter((s) => bgActive(s) && !s.endless);
  const failed = all.filter((s) => s.state === 'error');
  if (!run.length && !failed.length) return null;
  const show = run.length ? run : failed;
  const sh = show.filter(isShell).length;
  const mo = show.filter((s) => s.kind === 'monitor').length; // a Monitor with a time limit
  const ag = show.length - sh - mo;
  const parts = [sh ? ctx.plural(sh, 'shell', 'shells') : '', mo ? ctx.plural(mo, 'monitor', 'monitors') : '', ag && (sh || mo) ? ctx.plural(ag, 'subagent', 'subagents') : ''].filter(Boolean);
  const what = !sh && !mo ? `Subagents: ${ag}` : `Background: ${parts.join(' · ')}`;
  const wait = run.filter((s) => s.state === 'waiting').length;
  let label = !run.length ? `${what} failed` : !wait ? `${what} running` : wait === run.length ? `${what} waiting on background work` : `${what} running · ${wait} waiting`;
  // 179: the turn is over, but work goes on in the background – said plainly, so a quiet chat is not read as "done"
  if (run.length && !wait && sub && sub.working === false) label = `Working in background: ${!sh && !mo ? ctx.plural(ag, 'agent', 'agents') : parts.join(' · ')}`;
  return h(
    'div',
    { class: `subs-bar${!run.length && failed.length ? ' has-err' : ''}`, role: 'status' },
    h('span', { class: 'sb-lbl' }, run.length ? h('span', { class: 'ac-spin' }) : I('error', 13), label),
    h('span', { class: 'sb-chips' }, show.map((s) => h('button', { type: 'button', class: `sb-chip st-${s.state}${isShell(s) || s.kind === 'monitor' ? ' sb-shell' : ''}`, disabled: !s.view || !sub.open, title: isShell(s) || s.kind === 'monitor' ? s.command || s.description : s.description || s.type, onclick: () => sub.open(s) }, isShell(s) ? h('b', {}, '$') : s.kind === 'monitor' ? h('b', {}, 'monitor') : h('b', {}, s.type || 'agent'), s.description ? ` ${s.description}` : ''))),
  );
}
// the view of one sub-agent: over Messages of its session (#term / #chat), refreshed while it works; read-only
// src: { kind:'pty', id, dir } (a live terminal) · { kind:'chat'|'ext', dir, ref } (a chat / an external session)
export const subV = { open: false, src: null, agentId: null, stack: [], siblings: [], data: null, openTools: new Set(), timer: 0, gen: 0, sig: '', fresh: false };
export function openSub(src, s, siblingMap = null) {
  if (!s?.view) return;
  let el = $('subView');
  if (!el) el = h('div', { id: 'subView', class: 'sub-view hidden', role: 'dialog', 'aria-label': 'Subagent', tabindex: '-1', onkeydown: (e) => e.key === 'Escape' && (e.preventDefault(), e.stopPropagation(), subBack()) });
  const host = $(src.kind === 'pty' ? 'term' : 'chat');
  if (el.parentNode !== host) host.append(el);
  subV.open = true;
  subV.src = src;
  subV.stack = [];
  subV.siblings = siblingMap ? bgList(siblingMap).filter((x) => x.view) : [];
  el.classList.remove('hidden');
  document.body.classList.add('with-sub');
  showSubId(s.view, s);
  if (!ctx.coarse()) el.focus({ preventScroll: true });
}
function showSubId(agentId, known = null) {
  clearTimeout(subV.timer);
  subV.gen++;
  subV.agentId = agentId;
  subV.data = known ? { ok: true, ...known, entries: null } : null;
  subV.openTools = new Set();
  subV.sig = '';
  subV.fresh = true;
  renderSub();
  subPoll();
}
export function closeSub() {
  if (!subV.open) return;
  clearTimeout(subV.timer);
  subV.gen++;
  subV.open = false;
  subV.stack = [];
  subV.data = null;
  $('subView')?.classList.add('hidden');
  document.body.classList.remove('with-sub');
}
/** ‹ in the view: back to the sub-agent that started this one, or to Messages. */
export function subBack() {
  if (subV.stack.length) showSubId(subV.stack.pop());
  else closeSub();
}
async function subPoll() {
  clearTimeout(subV.timer);
  if (!subV.open) return;
  const { src, agentId } = subV;
  const gen = ++subV.gen;
  let r;
  try {
    const call = src.kind === 'pty' ? window.ccs.ptySubagent?.(src.id, agentId) : window.ccs.subagentThread?.(src.dir, src.kind, src.ref, agentId);
    // a server from before 047 never answers pty:subagent – no endless wait
    r = call ? await Promise.race([call, new Promise((res) => setTimeout(() => res({ ok: false, error: 'No answer – this server may be older than the subagent view.', transient: true }), 10000))]) : { ok: false, error: 'This server cannot show subagents yet.' };
  } catch (e) {
    r = { ok: false, error: e.message, transient: true };
  }
  if (!subV.open || gen !== subV.gen) return;
  if (!r) r = { ok: false, error: 'The session has ended.' };
  if (r.ok || !subV.data?.entries) subV.data = r.ok ? r : { ...(subV.data || {}), ok: false, error: r.error };
  renderSub();
  if ((subV.data?.ok && subV.data.state === 'running') || r.transient) subV.timer = setTimeout(subPoll, 1500);
}
function renderSub() {
  const el = $('subView');
  if (!el || !subV.open) return;
  const d = subV.data;
  const states = bgMap(d);
  const shell = isShell(d) || /^shell:/.test(subV.agentId || '');
  const sig = JSON.stringify([subV.agentId, d, subV.stack.length, bgActive(d) ? Math.floor(Date.now() / 1000) : 0, subTick(states)]);
  if (sig === subV.sig) return;
  const old = el.querySelector('.sub-log');
  if (old && ctx.hasSelectionIn(old)) {
    ctx.deferredRender.add(() => renderSub());
    return;
  }
  subV.sig = sig;
  const atBottom = !old || old.scrollHeight - old.scrollTop - old.clientHeight < 80;
  const top = old ? old.scrollTop : 0;
  const running = bgActive(d);
  const nested = { states, working: running, open: (s) => (subV.stack.push(subV.agentId), showSubId(s.view, s)) };
  const sibs = !subV.stack.length && subV.siblings.length > 1
    ? h(
        'div',
        { class: 'sub-sibs', role: 'tablist', 'aria-label': 'Subagents' },
        subV.siblings.map((s) => h('button', { type: 'button', role: 'tab', 'aria-selected': s.view === subV.agentId ? 'true' : 'false', tabindex: s.view === subV.agentId ? '0' : '-1', class: `sub-sib${s.view === subV.agentId ? ' on' : ''} st-${s.state}`, onclick: () => s.view !== subV.agentId && showSubId(s.view, s) }, isShell(s) ? '$' : s.kind === 'monitor' ? 'monitor' : s.type || 'agent', s.description ? `${isShell(s) ? ' ' : ' · '}${s.description.slice(0, 22)}` : '')),
      )
    : null;
  const head = h(
    'div',
    { class: 'term-head sub-head' },
    h('button', { type: 'button', class: 'back-btn sub-back', title: 'Back', 'aria-label': 'Back', onclick: subBack }, h('span', { class: 'chev', 'aria-hidden': 'true' }), h('span', { class: 'back-lbl' }, subV.stack.length ? `Parent (${subV.stack.length})` : 'Messages')),
    h('span', { class: 'term-dot' }),
    shell ? h('span', { class: 'term-title' }, d?.kind === 'monitor' ? 'Monitor' : 'Background command') : h('span', { class: 'term-title' }, h('span', { class: 'sub-kind' }, 'Subagent'), ` ${d?.type || ''}`),
    h('span', { class: 'term-state' }, d?.state ? bgMetaText(shell ? { ...d, kind: d.kind === 'monitor' ? 'monitor' : 'shell' } : d) : ''),
    h('span', { class: 'spacer' }),
    h('button', { type: 'button', class: 'x sub-x', title: 'Close', 'aria-label': 'Close', onclick: closeSub }, I('close')),
  );
  const body = [];
  if (d?.description) body.push(h('div', { class: 'sub-desc' }, d.description));
  if (!d || (d.ok && !d.entries)) body.push(ctx.chatSkeleton());
  else if (!d.ok) body.push(h('div', { class: 'chat-empty dim' }, d.error || (shell ? 'This command cannot be shown.' : 'This subagent cannot be shown.')));
  else if (shell) {
    // the command and the last lines of its output (text nodes only), refreshed while it runs
    if (d.command) body.push(h('div', { class: 'shell-sec' }, h('div', { class: 'shell-lbl' }, 'Command'), h('pre', { class: 'shell-cmd' }, d.command)));
    const out = d.output;
    body.push(
      h(
        'div',
        { class: 'shell-sec shell-out-sec' },
        h('div', { class: 'shell-lbl' }, out?.truncated ? 'Output – last lines' : 'Output', out?.modifiedAt && running ? h('span', { class: 'dim' }, ` · last written ${ctx.since(out.modifiedAt)} ago`) : null),
        out?.text ? h('pre', { class: 'shell-out' }, out.text) : h('div', { class: 'chat-empty dim shell-none' }, d.outputNote || 'No output.'),
      ),
    );
    body.push(h('div', { class: 'term-hint dim small' }, running ? 'Read-only – refreshed while it runs; the agent is told when it ends.' : 'Read-only view of this command.'));
  } else {
    body.push(...entryNodes(d.entries, subV.openTools, subV.src?.dir || null, nested));
    const wait = ctx.workingNode(d.entries, running, d.type || 'Subagent');
    if (wait) body.push(wait);
    body.push(h('div', { class: 'term-hint dim small' }, running ? 'Read-only – refreshed while it works; it reports back to the main session when done.' : 'Read-only view of this subagent.'));
    const bar = subsBar(nested);
    if (bar) body.push(bar);
  }
  fill(el, head, sibs, h('div', { class: 'chat-log sub-log' }, body));
  el.classList.toggle('working', running);
  const log = el.querySelector('.sub-log');
  if (subV.fresh && d?.entries) {
    log.scrollTop = running ? log.scrollHeight : 0;
    subV.fresh = false;
  } else log.scrollTop = atBottom && running ? log.scrollHeight : top;
}

/**
 * A user's text in a bubble (044, 134): "[Image #N]" (Claude Code), "[Image N]" and paths of uploaded images become
 * an "Image N" chip; paths of any other uploaded files become a clickable file chip – a tap opens the preview tab.
 */
function userTextNodes(e, dir) {
  const parts = window.ccsTermKit.imageParts(e.text, e.images);
  if (!parts.some((p) => p.image || p.file)) return e.text;
  let k = 0;
  // Claude Code may name its own copy as the source: then the file this device sent under that number
  const sentByN = dir && dir === ctx.term?.dir ? ctx.term.imgByN : null;
  return h('span', {}, parts.map((p) => {
    if (p.file) {
      const rel = window.ccsTermKit.uploadRelPath(p.path, dir);
      const name = p.name || p.path.split('/').pop();
      return h('button', { class: 'img-ref file-ref', type: 'button', title: p.path || name, disabled: !rel, onclick: rel ? () => ctx.openFileTab(dir, rel) : null }, ctx.kindIc(ctx.fileKindOf(name)), h('span', {}, name));
    }
    if (!p.image) return p.text;
    k++;
    let rel = window.ccsTermKit.uploadRelPath(p.path, dir);
    if (!rel && p.n != null && sentByN?.[p.n]) {
      p = { ...p, path: sentByN[p.n] };
      rel = window.ccsTermKit.uploadRelPath(p.path, dir);
    }
    const label = `Image ${p.n ?? k}`;
    return h('button', { class: 'img-ref', type: 'button', title: rel ? `${label} – ${rel.split('/').pop()}` : p.path || label, disabled: !rel, onclick: rel ? () => ctx.openFileTab(dir, rel) : null }, I('image', 13), h('span', {}, label));
  }));
}
