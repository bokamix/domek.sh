// 210: the panel's conversation with the Assistant is short-lived on purpose (a long one makes the model drift). It is
// reset at its first use after RESET_HOUR (4:00 local time) of a new day, or once it has RESET_EXCHANGES messages of
// the user – a fresh conversation, nothing carried over (the memory of e1 was removed – DECYZJE 2026-12-15).
// The old conversation is ended like any closed conversation (177): it leaves the list, the history keeps it.
// When the conversation became the panel's one is kept in its own file (assistant-reset.json): a conversation picked
// from the left column (useAssistantChat) counts from that moment, not from when it was started.
// Only the default open resets (assistantOpen with no chatId / fresh / preset); a turn in flight is never cut.
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { readRun, readStream, readJson, dataDir, dataPath } from '../core/store.js';
import * as chat from './chat.js';
import * as assistant from './assistant.js';
import { assistantDir, assistantRaw } from './assistant-env.js';

export const RESET_HOUR = 4;
export const RESET_EXCHANGES = 40;

const resetFile = (create = false) => path.join(create ? dataDir(assistantDir()) : dataPath(assistantRaw()), 'assistant-reset.json');
export const readResetState = () => readJson(resetFile(), null);
function writeResetState(st) {
  const file = resetFile(true);
  const tmp = `${file}.${process.pid}.${randomBytes(3).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(st, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/** The newest RESET_HOUR:00 (local time) at or before now. */
export function lastBoundary(now = new Date(), hour = RESET_HOUR) {
  const d = new Date(now.getTime());
  d.setHours(hour, 0, 0, 0);
  if (d.getTime() > now.getTime()) d.setDate(d.getDate() - 1);
  return d;
}

const userTurns = (events) => events.filter((e) => e.type === 'user' && e.ccsPrompt);

/**
 * 223: a terminal session (live): its messages and whether a turn runs come from the host – { users, busy }; null (no
 * host sees it) = never reset.
 * Is a reset of the current conversation due? → { reason: 'daily' | 'limit' | null, chatId, exchanges }.
 * A conversation seen here for the first time (new, or picked in the left column) is adopted: it counts from now.
 */
export function resetDue(now = new Date(), live = null) {
  const none = { reason: null, chatId: null, exchanges: 0 };
  const id = assistant.currentAssistantChat();
  if (!id) return none;
  const dir = assistantRaw();
  const run = readRun(dir, id);
  const term = assistant.isAssistantTerm(run);
  if (!assistant.isAssistantOpen(run) || (term && !live)) return { ...none, chatId: id };
  const st = readResetState();
  const total = term ? Number(live.users) || 0 : userTurns(readStream(dir, id).events).length;
  if (st?.chatId !== id) {
    // baseTurns: the limit counts the messages written since then (an old long conversation picked again is not cut)
    writeResetState({ ...(st || {}), chatId: id, since: now.toISOString(), baseTurns: total });
    return { ...none, chatId: id };
  }
  const exchanges = Math.max(0, total - (Number(st.baseTurns) || 0));
  if (!total || (term ? live.busy : chat.chatInFlight(run))) return { reason: null, chatId: id, exchanges };
  if (exchanges >= RESET_EXCHANGES) return { reason: 'limit', chatId: id, exchanges };
  const since = Date.parse(st.since);
  if (!Number.isFinite(since) || since < lastBoundary(now).getTime()) return { reason: 'daily', chatId: id, exchanges };
  return { reason: null, chatId: id, exchanges };
}

/**
 * Resets the panel's conversation when due (resetDue): the old one is ended, a new one becomes current.
 * → { reset: null } | { reset: reason, oldChatId, chatId, dir, agent }.
 */
export function maybeResetAssistant({ now = new Date() } = {}) {
  const due = resetDue(now);
  if (!due.reason) return { reset: null };
  const dir = assistantRaw();
  // nothing is in flight (resetDue), so chatEnd does its work before its first await – the old one is ended here
  chat.chatEnd(dir, due.chatId).catch(() => {});
  const n = assistant.newAssistantChat();
  if (!n.ok) return { reset: null, error: n.error };
  noteReset(due, n.chatId, now);
  return { reset: due.reason, oldChatId: due.chatId, chatId: n.chatId, dir: n.dir, agent: n.agent };
}

/** Remembers a reset that was done: the new conversation counts from now. */
export function noteReset(due, chatId, now = new Date()) {
  writeResetState({ chatId, since: now.toISOString(), lastResetAt: now.toISOString(), lastReason: due.reason, lastChatId: due.chatId });
}
/** 223: was the panel's conversation started (or picked) before the last boundary? */
export function beforeBoundary(chatId, now = new Date()) {
  const st = readResetState();
  const since = st?.chatId === chatId ? Date.parse(st.since) : NaN;
  return Number.isFinite(since) && since < lastBoundary(now).getTime();
}
