// 179: a live Claude terminal follows its claude from one conversation to the next. Claude starts with
// --session-id, but /clear and /resume inside the session go on in another transcript file with another id. The
// session's own hooks (src/approve-hook.js → approve.js session.json) say which conversation is current; this keeps
// the terminal registry's `info` (agent, sessionId, approvals) in step with it:
//   info.sessionId   – the conversation it is in now (Messages, sub-agents, sleep / wake, the history entry)
//   info.sessionIds  – every conversation of this terminal in order, the current one last (Messages shows them all,
//                      a separator between them; the history entry keeps the same chain)
//   info.sessionSources – id → how it began (startup / resume / clear / compact), for the separator's label
// Sessions without the hooks (external ones, Hermes, Antigravity) are left alone.
import { readTermSession } from '../guards/approve.js';

const ID_RE = /^[0-9a-f-]{36}$/i;

/** ids in order, each kept once – at its last place (a conversation resumed again moves to the end). */
export function sessionChain(ids) {
  const list = (ids || []).filter((id) => ID_RE.test(String(id || '')));
  return list.filter((id, i) => list.lastIndexOf(id) === i);
}

/** Reads the hooks' record for a live claude terminal → true when it moved to another conversation. */
export function syncLiveSession(info) {
  if (!info || info.agent !== 'claude' || !info.approvals) return false;
  let s = null;
  try {
    s = readTermSession(info.approvals);
  } catch {}
  if (!s || !ID_RE.test(String(s.sessionId || ''))) return false;
  const chain = Array.isArray(s.chain) ? s.chain.filter((c) => c && ID_RE.test(String(c.sessionId || ''))) : [];
  const before = Array.isArray(info.sessionIds) && info.sessionIds.length ? info.sessionIds : info.sessionId ? [info.sessionId] : [];
  const ids = sessionChain([...before, ...chain.map((c) => c.sessionId), s.sessionId]);
  const sources = (info.sessionSources ||= {});
  // the latest way in counts (A → /clear → B → /resume A: the separator before A says "/resume")
  for (const c of chain) if (c.source) sources[c.sessionId] = c.source;
  if (typeof s.transcript === 'string' && s.transcript) (info.transcriptHints ||= {})[s.sessionId] = s.transcript;
  if (ids.join(',') !== before.join(',')) info.sessionIds = ids;
  if (s.sessionId === info.sessionId) return false;
  info.sessionId = s.sessionId;
  info.msgCache = null; // the next read starts from the new file
  info.freshConversation = true; // whatever is in it already is new work (Messages: "working")
  return true;
}

/** The separator between two conversations of one terminal (a Messages entry, like "Conversation compacted"). */
export function conversationMark(source) {
  const why = source === 'clear' ? ' (/clear)' : source === 'resume' ? ' (/resume)' : source === 'compact' ? ' (compacted)' : '';
  return { type: 'mark', kind: 'session', source: source || null, text: `New conversation${why}` };
}
