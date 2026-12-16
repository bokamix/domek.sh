// One engine per session (039 e1): a Claude session id is driven either by a live terminal (interactive claude in a
// PTY – the app, `domek serve`, `domek claude`) or by the chat engine (`claude -p --resume`, chat.js) – never both at
// once, or the conversation splits into two copies that do not see each other.
// Checked from the history files, not from one process's memory: the app's own PTYs, the serve's PTYs and the chats
// may live in different processes (the desktop app runs chats itself while its terminals live in serve).
import { readRawRuns, runProcessAlive } from '../core/store-io.js';

const same = (r, sid) => !!sid && r?.sessionId === sid;

/** The history entry of a live terminal session (claude / hermes in a PTY) with this session id, or null. */
export function liveTerminalFor(dir, sessionId, { procAlive = runProcessAlive, runs = null } = {}) {
  if (!sessionId) return null;
  for (const r of runs || readRawRuns(dir)) {
    if (r.kind !== 'session' || r.mode === 'chat' || r.status !== 'running' || !same(r, sessionId)) continue;
    if (r.pid && procAlive(r.pid, r.startedAt)) return r;
  }
  return null;
}

/** The chat whose answer is being written right now (claude -p running) for this session id, or null. */
export function busyChatFor(dir, sessionId, { procAlive = runProcessAlive, runs = null } = {}) {
  if (!sessionId) return null;
  for (const r of runs || readRawRuns(dir)) {
    if (r.kind !== 'session' || r.mode !== 'chat' || !(same(r, sessionId) || r.resumedFrom === sessionId)) continue;
    if (r.turn?.pid && procAlive(r.turn.pid, r.turn.startedAt)) return r;
  }
  return null;
}

export const TERMINAL_BUSY = 'this session is open in a live terminal – continue it there (Active); one engine at a time keeps the conversation in one piece';
export const CHAT_BUSY = 'this session is answering in a chat right now – wait for the answer or stop it, then open it here';
