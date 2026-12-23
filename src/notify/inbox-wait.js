// the Inbox's "waits for your answer" – a live Claude / Hermes session (a PTY in `domek serve` or the app) that
// finished its turn while nobody looked at it. Pure helpers; the state lives on the PTY (src/terminal.js):
//   turn ended   Claude: its Stop hook writes approvals/<key>/turn.json (src/approve-hook.js), UserPromptSubmit removes it;
//                Hermes: its rows in ~/.hermes/state.db (src/hermes-live.js) – not working, no open question, the last
//                message is the assistant's (polled by the host while the PTY lives)
//   watched      a page that shows the terminal's tab (document visible) sends pty:watch every few seconds; typing
//                in it counts too – the answer was seen when that happened after the turn ended
//   delay        inboxWaitMs() (~2 min) after the turn ended – a quick back-and-forth never reaches the Inbox
import fs from 'node:fs';
import { envVar } from '../core/brand.js';
import { asksUser } from '../mcp/asks.js';

export const INBOX_WAIT_DEFAULT_MS = 120_000;
/** How long after the end of a turn an unwatched session shows in the Inbox. DOMEK_INBOX_WAIT_MS overrides it (tests). */
export function inboxWaitMs() {
  const v = envVar('INBOX_WAIT_MS');
  const n = v != null && v !== '' ? Number(v) : NaN;
  return Number.isFinite(n) && n >= 0 ? n : INBOX_WAIT_DEFAULT_MS;
}
/**
 * 239: how old a question from before a restart may be and still wait in the Inbox (and be shown to the small model):
 * a day – yesterday's open decision is still worth a look, last week's is not (the Assistant's stale nudges, 228, have
 * their own look at old sessions). DOMEK_INBOX_ASK_MAX_AGE_MS overrides it (tests).
 */
export const ASK_MAX_AGE_DEFAULT_MS = 24 * 3600_000;
export function askMaxAgeMs() {
  const v = envVar('INBOX_ASK_MAX_AGE_MS');
  const n = v != null && v !== '' ? Number(v) : NaN;
  return Number.isFinite(n) && n >= 0 ? n : ASK_MAX_AGE_DEFAULT_MS;
}
/** How often the host looks at Hermes's state.db (ms). */
export function inboxPollMs() {
  const v = envVar('INBOX_POLL_MS');
  const n = v != null && v !== '' ? Number(v) : NaN;
  return Number.isFinite(n) && n >= 50 ? n : 3000;
}

/** The end of an answer for the Inbox: its last 1–2 sentences, plain text, at most `max` characters. */
export function answerPreview(text, max = 280) {
  let s = String(text || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+[.)])\s+/gm, '')
    .replace(/(\*\*|__|\*|_)(\S[^*_]*?)\1/g, '$2')
    .replace(/\s+/g, ' ')
    .trim();
  if (!s) return '';
  // a sentence ends at . ! ? … followed by a space – not inside "serve.test.js" or "v1.2"
  const parts = s.split(/(?<=[.!?…]["')\]]*)\s+/);
  let out = parts.slice(-2).join(' ').trim();
  // a lone short tail ("Done.") reads better with the sentence before it – but never more than two
  if (out.length > max) out = `…${out.slice(out.length - max + 1).replace(/^\S*\s/, '')}`;
  return out;
}

/** The text of the last assistant message in a Claude transcript (its tail) – when the Stop hook did not bring it. */
export function lastAssistantText(file, maxBytes = 512 * 1024) {
  let text = '';
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const size = fs.fstatSync(fd).size;
      const len = Math.min(size, maxBytes);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, size - len);
      text = buf.toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return '';
  }
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes('"assistant"')) continue;
    let e;
    try {
      e = JSON.parse(lines[i]);
    } catch {
      continue;
    }
    if (e?.type !== 'assistant' || e.isSidechain || !Array.isArray(e.message?.content)) continue;
    const t = e.message.content.filter((c) => c?.type === 'text' && typeof c.text === 'string').map((c) => c.text).join('\n').trim();
    if (t) return t;
  }
  return '';
}

/**
 * A reply typed in the Inbox → the PTY writes (the text, then Enter a moment later – TUIs take text + \r in one chunk
 * as a paste). Line breaks go as one bracketed paste (Claude Code and Hermes both turn bracketed paste on), so a
 * multi-line reply is not several submits.
 */
export function replyWrites(text) {
  const s = String(text ?? '').replace(/\r\n?/g, '\n').trim();
  if (!s) return [];
  return [s.includes('\n') ? `\x1b[200~${s.replace(/\n/g, '\r')}\x1b[201~` : s, '\r'];
}

/**
 * Whether a session waits for the user's answer now: turn = { at (ms), text, asks?, question? } of its last ended turn,
 * watchedAt / repliedAt = when a page last showed it / a reply went to it. → { since (ISO), text, asks, quiet?, question? }
 * or null. asks (065): the whole last message asks the user something (src/asks.js, or turn.asks – the agent's own
 * state 066, or the small model 237) – only then is it an Inbox entry that asks (a notification, a ping); otherwise see below.
 * 237: a turn that asks waits AT ONCE and until it is answered – also while it is on screen or fresh (a decision the
 * user has seen is still open). quiet: true then = seen or younger than waitMs – no notification (push, ntfy,
 * Telegram, the system's) for it, only the Inbox / Active / ⌘D. A turn that asks nothing: as before – only after
 * waitMs and while nobody has looked ("waiting" in the left column and, 248, a row of the Inbox – type 'unseen', never a
 * notification).
 * bootAt (239): when this host took the session over (adopted after a restart); 0 = it started here.
 */
export function waitingState(turn, { watchedAt = 0, repliedAt = 0, now = Date.now(), waitMs = inboxWaitMs(), bootAt = 0, maxAskAgeMs = askMaxAgeMs() } = {}) {
  const at = Number(turn?.at);
  if (!Number.isFinite(at) || at <= 0) return null;
  if (repliedAt >= at) return null;
  // turn.asks (066): the agent's own state says it asks (Antigravity waits for a permission in its terminal)
  const asks = typeof turn.asks === 'boolean' ? turn.asks : asksUser(turn.text);
  // 239: a turn that ended before this host took the session over (a restart of serve / the app – its watched /
  // replied marks were in the old process's memory) is not "waiting for you" – only a question younger than
  // maxAskAgeMs stays open, quietly (no notification for it again)
  const before = bootAt > 0 && at < bootAt;
  if (before && (!asks || now - at >= maxAskAgeMs)) return null;
  const seen = before || watchedAt >= at;
  const fresh = now - at < waitMs;
  if (!asks && (seen || fresh)) return null;
  const out = { since: new Date(at).toISOString(), text: answerPreview(turn.text), asks };
  if (asks && (seen || fresh)) out.quiet = true;
  if (asks && typeof turn.question === 'string' && turn.question.trim()) out.question = turn.question.trim().slice(0, 300);
  return out;
}
