// The Assistant: conversation opening, presets, draft management, and sidebar chat list.
import fs from 'node:fs';
import { listRuns, readRun } from '../core/store.js';
import { chatActiveMinutes } from '../core/config.js';
import { sessionTitleOf } from '../sessions/session.js';
import * as chat from '../sessions/chat.js';
import * as assistant from '../sessions/assistant.js';
import { assistantRaw } from '../sessions/assistant-env.js';
import { armDraftWatchers } from '../sessions/assistant-watch.js';
import { terminalApprovals } from '../guards/approve.js';
import { validRunId, openChatIds, chatBusy, chatApprovals, liveSessionPrompt, oneLineTitle } from './guards.js';
import { maybeResetAssistant } from '../sessions/assistant-reset.js';
import { openLiveAssistant, NEW_TITLE } from './assistant-live.js';
import { assistantAgents } from '../sessions/assistant-term.js';

/**
 * Open the Assistant: its current conversation (started when there is none; fresh: a new one). → { ok, dir, chatId, agent }.
 * 223: with a terminal host (assistant-term.js) a new conversation is a live session – + pty, its terminal (a Promise
 * then); without one (no node-pty) it stays a chat.
 */
export function assistantOpenFor(hub, opts, host = null) {
  if (host) return openLiveAssistant(hub, opts, host, () => assistantOpenFor(hub, opts));
  try {
    // Preset – a new conversation whose first message (from src/assistant.js PRESETS) goes out at once
    const preset = opts?.preset ?? null;
    if (preset != null && !assistant.isPreset(preset)) return { ok: false, error: 'unknown preset' };
    if (preset) {
      const r = assistant.newAssistantChat();
      if (!r.ok) return r;
      hub.onChange?.();
      armDraftWatchers();
      const s = chat.chatSend(r.dir, r.chatId, assistant.PRESETS[preset], { onChange: () => hub.onChange?.() });
      if (s?.ok) hub.onChange?.();
      return s?.ok ? { ...r, sent: true } : { ...r, sent: false, sendError: s?.error || 'could not send' };
    }
    // 210: the default open (the panel, the Inbox card) – a reset of a conversation from before 4:00 or a long one first
    if (!opts?.fresh && opts?.chatId == null) {
      const rs = maybeResetAssistant();
      if (rs.reset) {
        hub.onChange?.();
        armDraftWatchers();
        return { ok: true, dir: rs.dir, chatId: rs.chatId, agent: rs.agent, created: true, reset: rs.reset, previousChatId: rs.oldChatId };
      }
    }
    // chatId – one conversation of the left column (it becomes the current one)
    const r = opts?.fresh ? assistant.newAssistantChat() : opts?.chatId != null ? (validRunId(opts.chatId) ? assistant.useAssistantChat(opts.chatId) : { ok: false, error: 'invalid conversation id' }) : assistant.ensureAssistant();
    if (r.ok && r.created) hub.onChange?.();
    if (r.ok) armDraftWatchers(); // its drafts folder can be watched now
    return r;
  } catch (e) {
    return { ok: false, error: e.message };
  }
}


/** The Assistant's drafts (pending; all: also the decided ones), newest first. */
export function assistantDraftsFor(opts, { terminal = false } = {}) {
  try {
    const drafts = assistant.listDrafts({ all: !!opts?.all }).map(assistant.draftView);
    // the folder and the current conversation – the page knows the Assistant's chat without starting one
    const chatId = assistant.currentAssistantChat();
    // 223 e2: picker – the agents a new conversation can run on (only where conversations are terminal sessions)
    const pick = terminal ? assistantAgents() : null;
    return { ok: true, drafts, pending: assistant.pendingDraftCount(), ...(pick ? { agent: pick.agent, agents: pick.agents } : {}), ...(chatId ? { dir: assistantRaw(), chatId } : {}) };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

/** Send a draft (edits: { text } | { answers } – changed before sending). */
export async function assistantDraftApproveFor(hub, id, edits) {
  try {
    const r = await assistant.approveDraft(id, edits && typeof edits === 'object' ? edits : null);
    hub.onChange?.();
    return r;
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

export function assistantDraftEditFor(hub, id, edits) {
  try {
    const r = assistant.editDraft(id, edits);
    if (r.ok) hub.onChange?.();
    return r;
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

export function assistantDraftRejectFor(hub, id) {
  try {
    const r = assistant.rejectDraft(id);
    if (r.ok) hub.onChange?.();
    return r;
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

/**
 * The Assistant's conversations for the left column (under the Inbox, like a project's sessions) – kept apart
 * from Active / Recent (never a project, never in "Needs you", automatic tabs or Continue). The same states as a
 * project's chat in activeView: waiting (an approval) · working (a turn) · open (its turn is done); an ended one
 * is never listed (closed with End like a project's session – search and the timeline still find it). Shown: the
 * current conversation and every live one (asks, works, open in a tab of this client, active in the last
 * chatActiveMinutes) plus the `limit` newest others; more = how many others are left out ("Show more"). Nothing
 * auto-ends the Assistant's chats, so the idle open ones count against the limit too. Fixed order: newest started first.
 */
export const ASSISTANT_SHOW = 3;

export function assistantChatsView(now = new Date(), opts = {}, liveTerms = []) {
  const none = { dir: null, current: null, chats: [], more: 0, total: 0 };
  const dir = assistantRaw();
  if (!fs.existsSync(dir)) return none;
  let runs;
  try {
    runs = listRuns(dir);
  } catch {
    return none;
  }
  const t = now.getTime();
  const inTabs = openChatIds(opts);
  const freshMs = chatActiveMinutes() * 60_000;
  const current = assistant.currentAssistantChat();
  // listRuns leaves out a chat nobody wrote in – the current one is listed all the same ("+" → it shows at once)
  if (current && !runs.some((r) => r.id === current)) {
    try {
      const r = readRun(dir, current);
      if (r && r.kind === 'session') runs = [...runs, { ...r, id: current }];
    } catch {}
  }
  const all = [];
  const terms = new Map((Array.isArray(liveTerms) ? liveTerms : []).filter((x) => x?.dir === dir && x.runId).map((x) => [x.runId, x]));
  const asking = terms.size ? new Map(terminalApprovals().map((x) => [x.meta.pty, x.pending.length])) : new Map();
  for (const r of runs) {
    if (assistant.isAssistantTerm(r)) {
      if (assistant.isAssistantOpen(r)) all.push(termRow(r, terms.get(r.id) || null, { dir, t, freshMs, inTabs, current, asking }));
      continue;
    }
    if (r.kind !== 'session') continue;
    const open = !!r.chat?.open;
    // an ended conversation leaves the list, like an ended session under its project (the history keeps it)
    if (!open) continue;
    const asks = open ? chatApprovals(r).length : 0;
    const busy = open && chatBusy(r);
    const lastMs = chat.chatLastActivity(dir, r);
    const live = open && (asks > 0 || busy || inTabs.has(r.id) || t - lastMs < freshMs);
    all.push({
      type: 'chat',
      assistant: true,
      dir,
      project: 'Assistant',
      runId: r.id,
      agent: r.agent || 'claude',
      title: r.prompt || (r.nameLocked && r.name) ? sessionTitleOf(r) : 'New conversation',
      state: !open ? 'ended' : asks ? 'waiting' : busy ? 'working' : 'open',
      open,
      live: !!live,
      current: r.id === current,
      approvals: asks,
      startedAt: r.startedAt || null,
      lastAt: lastMs ? new Date(lastMs).toISOString() : null,
      finishedAt: open ? null : r.finishedAt || null,
    });
  }
  all.sort((a, b) => String(b.startedAt || '').localeCompare(String(a.startedAt || '')) || String(b.runId).localeCompare(String(a.runId)));
  const limit = Number.isInteger(opts?.assistantLimit) ? Math.max(ASSISTANT_SHOW, Math.min(500, opts.assistantLimit)) : ASSISTANT_SHOW;
  let others = 0;
  const chats = all.filter((a) => a.live || a.current || others++ < limit);
  return { dir, current, chats, more: Math.max(0, others - limit), total: all.length };
}

/**
 * 223: the row of a conversation that is a live terminal session – type 'term' with its pty, like a project's session.
 * x: its terminal, null = no terminal here (its host is gone, another window has it): listed, opening it takes it over.
 */
function termRow(r, x, { dir, t, freshMs, inTabs, current, asking }) {
  const asks = x ? asking.get(x.id) || 0 : 0;
  const busy = !!x && (typeof x.busy === 'boolean' ? x.busy : !!x.lastAt && t - x.lastAt < 5000);
  const lastMs = x?.lastAt || Date.parse(r.asleep?.lastAt || r.startedAt) || 0;
  const prompt = liveSessionPrompt(r.sessionId, r.agent) || r.prompt;
  const waits = asks > 0 || !!x?.question || !!x?.trust;
  return {
    type: x ? 'term' : 'chat',
    assistant: true,
    dir,
    project: 'Assistant',
    runId: r.id,
    ...(x ? { pty: x.id } : {}),
    agent: r.agent || 'claude',
    title: r.nameLocked && r.name ? r.name : prompt ? oneLineTitle(prompt) : NEW_TITLE,
    state: waits ? 'waiting' : x?.sleeping ? 'sleeping' : busy ? 'working' : x ? 'idle' : 'open',
    open: true,
    live: waits || busy || x?.viewers > 0 || inTabs.has(r.id) || t - lastMs < freshMs,
    current: r.id === current,
    approvals: asks,
    startedAt: r.firstStartedAt || r.startedAt || null,
    lastAt: lastMs ? new Date(lastMs).toISOString() : null,
    finishedAt: null,
  };
}

/** The Assistant's conversations (the API of the left column and of the phone's drawer). */
export function assistantChatsFor(opts, liveTerms = []) {
  try {
    return { ok: true, ...assistantChatsView(new Date(), opts && typeof opts === 'object' ? opts : {}, liveTerms) };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

export const pendingDrafts = () => {
  try {
    return assistant.pendingDraftCount();
  } catch {
    return 0;
  }
};
