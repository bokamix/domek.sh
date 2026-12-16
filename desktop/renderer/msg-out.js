// 146: a message typed in Messages of a live session never disappears without a trace. It shows at once as a bubble
// ("Sending…"), every write to the terminal is confirmed by the server, and it stays until the session's own
// conversation shows it; not confirmed → "Not sent – Retry". Pure helpers, no DOM: a classic script like
// tab-scope.js – the page gets window.zbMsgOut, the tests load it with node:vm.
(function (root) {
  /** a slash command is never shown as typed: its bubble goes once the agent is idle for this long after it */
  const SETTLE_MS = 20_000;

  /**
   * A new outgoing message. writes: the pieces for the terminal (text, pasted paths, Enter last); gaps[i]: the pause
   * before writes[i]. had: how often the conversation has this text already (countText) when it is sent.
   */
  function create(text, writes, gaps, entries = [], imgTokens = [], now = Date.now()) {
    const o = { id: newId(), text: String(text ?? ''), sent: sentText(writes, imgTokens), writes: [...writes], gaps: [...(gaps || [])], next: 0, state: 'sending', error: '', had: 0, at: now, sentAt: 0 };
    o.had = countText(entries, o);
    return o;
  }

  // ----- is it in the conversation? By text, never by the number of entries (another device writes there too). The
  // server's message log uses the same functions (src/sessions/message-track.js). -----
  /** What went to the agent as text: no Enter, no paste brackets, without the images (the conversation shows "[Image #N]"). */
  function sentText(writes, imgTokens = []) {
    return (writes || [])
      .filter((w) => w !== '\r')
      .map((w) => String(w).replace(/\x1b\[20[01]~/g, ''))
      .filter((w) => !imgTokens.includes(w))
      .join('');
  }
  const lines = (t) =>
    String(t ?? '')
      .replace(/\[Image #?\d+\]/gi, ' ')
      .split(/\r\n?|\n/)
      .map((l) => l.replace(/\s+/g, ' ').trim())
      .filter(Boolean);
  /** Does this user entry hold the message? Whole lines (a queue of several messages can become one entry). */
  function holds(entryText, o) {
    const e = lines(entryText);
    const all = `\n${e.join('\n')}\n`;
    const flat = e.join(' ');
    for (const t of new Set([o.sent, o.text])) {
      if (t == null) continue;
      const l = lines(t);
      if (!l.length) {
        if (!e.length) return true; // only images
        continue;
      }
      const one = l.join(' ');
      if (all.includes(`\n${l.join('\n')}\n`) || flat === one || flat.endsWith(` ${one}`) || (one.length >= 24 && flat.includes(one))) return true;
      if (l.length > 2 && /\[Pasted text #\d+/i.test(flat)) return true; // shown folded by the agent
    }
    return false;
  }
  const countText = (entries, o) => (entries || []).reduce((n, e) => n + (e?.role === 'user' && holds(e.text, o) ? 1 : 0), 0);
  /**
   * The messages of `list` (oldest first, each with `had`) the conversation shows now. One entry confirms one message:
   * two "ok" in a row need two entries. Updates `had` of the others. A shorter conversation (/clear) counts from there.
   */
  function takeArrived(list, entries) {
    const got = [];
    for (const o of list || []) {
      const n = countText(entries, o);
      const base = Number(o.had) || 0;
      if (n < base) o.had = n;
      else if (n > base) {
        got.push(o);
        for (const x of list) if (x !== o && !got.includes(x) && same(x, o)) x.had = (Number(x.had) || 0) + 1;
      }
    }
    return got;
  }
  const same = (a, b) => lines(a.text).join('\n') === lines(b.text).join('\n');
  /** /compact, !ls – the agent's own commands: the conversation does not show them as typed. */
  const isCommand = (text) => /^\s*(\/[a-z][\w:-]*(\s|$)|!)/i.test(String(text ?? ''));

  /**
   * 146 e2: a message's id (idempotency key) – the server takes one id once, so a Retry after a reply that never came
   * is not typed / sent twice. Not crypto.randomUUID: a phone over plain http (a Tailscale IP) has none.
   */
  function newId() {
    let r = '';
    try {
      const b = new Uint8Array(9);
      root.crypto.getRandomValues(b);
      r = Array.from(b, (x) => x.toString(36).padStart(2, '0')).join('');
    } catch {
      r = Math.random().toString(36).slice(2, 12) + Math.random().toString(36).slice(2, 12);
    }
    return `m${Date.now().toString(36)}${r}`;
  }
  /** the key of one write of a message – the same for every Retry of that write */
  const writeKey = (out, i) => (out.id ? `${out.id}.${i}` : null);

  /**
   * Sends the rest of its writes one at a time, each confirmed; the first one not confirmed stops it (state
   * "failed", `next` stays at it). Retry = deliver again from there: what got through is not typed twice.
   * io: write(d, key, msg) → {ok, error}, wait(ms), alive() – the session is still there. msg: what the server's message
   * log needs – the text with the first piece of every attempt. { again }: the session restarted in between – what was
   * typed went with the old process, so the whole message goes out once more.
   */
  async function deliver(out, io) {
    out.state = 'sending';
    out.error = '';
    out.unsure = false;
    let first = out.next;
    let restarted = false;
    while (out.next < out.writes.length) {
      if (out.next > first && out.gaps[out.next] > 0) await io.wait(out.gaps[out.next]);
      if (!io.alive()) return fail(out, 'the session has ended');
      let r;
      const msg = { id: out.id, i: out.next, of: out.writes.length, ...(out.next === first ? { text: out.text, sent: out.sent, at: out.at } : {}) };
      try {
        r = await io.write(out.writes[out.next], writeKey(out, out.next), msg);
      } catch (e) {
        r = { ok: false, error: e?.message };
      }
      if (r?.again && !restarted) {
        restarted = true;
        out.next = first = 0;
        continue;
      }
      if (!r?.ok) return fail(out, r?.error || 'not sent');
      if (r.unconfirmed) out.unconfirmed = true; // an older server: written, but it cannot say it arrived
      out.next = r.done ? out.writes.length : out.next + 1; // done: the conversation has it already
    }
    out.state = 'sent';
    out.sentAt = Date.now();
    return out;
  }
  function fail(out, error) {
    out.state = 'failed';
    out.error = String(error || 'not sent');
    return out;
  }

  /**
   * After a poll of the conversation: the messages still to show. A delivered one leaves when the conversation has its
   * text – or the server's log says so (states: { <id>: { state, reason } }, missing on an older server). "failed" there =
   * the session took it along: the bubble turns to "Not sent". A failed / queued one stays until Retry or Discard.
   * entries null: the conversation could not be read – only the log counts.
   */
  function settle(outs, entries, { states = null, working = false, now = Date.now() } = {}) {
    const gone = new Set(entries ? takeArrived((outs || []).filter((o) => o.state === 'sent' || o.state === 'sending'), entries) : []);
    return (outs || []).filter((o) => {
      const st = states?.[o.id];
      if (st?.state === 'arrived' || gone.has(o)) return false;
      if (st?.state === 'removed' && (o.state === 'failed' || o.state === 'sent')) return false; // dismissed: in the Inbox, on another device
      if (o.state !== 'sent') return true;
      if (isCommand(o.text)) return working || now - (o.sentAt || o.at) <= SETTLE_MS;
      if (st?.state === 'failed') lose(o, st.reason);
      else if (st?.state === 'unconfirmed') o.unsure = true;
      return true;
    });
  }
  /** It was typed, but the session went without it: "Not sent", a Retry sends all of it again. */
  function lose(o, reason) {
    fail(o, reason || 'the session has ended');
    o.next = 0;
    return o;
  }

  /**
   * 153: a message typed while the server could not be reached waits as "queued" (kept over a reload) and goes out
   * when the connection is back. A write that failed for want of a connection turns queued too – what got through
   * (next) is not typed again, the same ids make a second flush one message on the server.
   */
  function queue(out) {
    out.state = 'queued';
    out.error = '';
    return out;
  }
  const lostLink = (out) => out?.state === 'failed' && /no connection|no answer from the server/i.test(out.error || '');
  /** The queued ones, oldest first – sent one after another, the first one that fails stops the rest. */
  const queuedOf = (outs) => (outs || []).filter((o) => o && o.state === 'queued').sort((a, b) => (a.at || 0) - (b.at || 0));

  /** The line under the bubble. */
  function label(o, who = 'the agent') {
    if (o.state === 'failed') return `Not sent – ${o.error || 'no connection'}`;
    if (o.state === 'sending') return 'Sending…';
    if (o.state === 'queued') return 'Queued – sends when the connection is back';
    if (o.unsure) return `Sent – ${who}’s conversation does not show it`;
    if (o.unconfirmed) return `Sent – not confirmed (the server runs older code; restart it) – waiting for ${who}`;
    return `Delivered – waiting for ${who}`;
  }

  // ----- 146 e2: what was not sent survives a reload of the page (localStorage, one entry per session / chat) -----
  const KEEP_MS = 7 * 86400e3;
  const MAX_SCOPES = 60;

  /**
   * A small store over localStorage (injected – node:vm in the tests): scope (e.g. "term:<id>", "chat:<dir>\n<id>")
   * → a list. An empty list removes the scope; scopes older than KEEP_MS and over MAX_SCOPES are dropped.
   */
  function store(storage, name) {
    const load = () => {
      try {
        const m = JSON.parse(storage?.getItem(name) || '{}');
        return m && typeof m === 'object' && !Array.isArray(m) ? m : {};
      } catch {
        return {};
      }
    };
    return {
      scopes() {
        const now = Date.now();
        return Object.entries(load())
          .filter(([, e]) => e && Array.isArray(e.v) && e.v.length && now - (e.at || 0) < KEEP_MS)
          .map(([k]) => k);
      },
      get(scope) {
        const e = load()[scope];
        return e && Array.isArray(e.v) && Date.now() - (e.at || 0) < KEEP_MS ? e.v : [];
      },
      set(scope, list) {
        if (!scope) return;
        try {
          const m = load();
          if (Array.isArray(list) && list.length) m[scope] = { at: Date.now(), v: list };
          else delete m[scope];
          const now = Date.now();
          const keep = Object.entries(m)
            .filter(([, e]) => e && Array.isArray(e.v) && now - (e.at || 0) < KEEP_MS)
            .sort((a, b) => (b[1].at || 0) - (a[1].at || 0))
            .slice(0, MAX_SCOPES);
          if (keep.length) storage?.setItem(name, JSON.stringify(Object.fromEntries(keep)));
          else storage?.removeItem(name);
        } catch {}
      },
    };
  }

  /**
   * The messages of a session worth keeping over a reload: every one still shown – also a delivered one, until the
   * conversation has it. ref: the conversation it belongs to (for the message log, when nobody opens it again).
   */
  function toSaved(outs, ref = null) {
    return (outs || [])
      .filter((o) => o && ['failed', 'sending', 'queued', 'sent'].includes(o.state))
      .map((o) => ({ id: o.id, text: o.text, sent: o.sent, writes: o.writes, gaps: o.gaps, next: o.next, had: o.had, error: o.state === 'failed' ? o.error : '', at: o.at, ...(o.state === 'queued' ? { queued: true } : {}), ...(o.state === 'sent' ? { sentAt: o.sentAt || o.at } : {}), ...(ref ? { ref } : {}) }));
  }
  /** A message of the server's log as a saved one (Inbox → Send again of an ended session, on any device): "Not sent", Retry. */
  const savedOf = (m, writes, ref) => ({ id: m.id, text: m.text, sent: sentText(writes), writes: [...writes, '\r'], gaps: [0, 120], next: 0, had: 0, error: m.reason || '', at: Date.parse(m.at) || Date.now(), ref, reported: true });
  /**
   * Back after a reload: each one "Not sent" with Retry – one that was still sending is not known to have arrived;
   * its id and `next` stay, so a Retry sends the same keys and the server skips what it already has. A delivered one is
   * delivered again.
   */
  function fromSaved(list, have = []) {
    const ids = new Set((have || []).map((o) => o.id));
    const out = [];
    for (const s of Array.isArray(list) ? list : []) {
      if (!s || typeof s.id !== 'string' || ids.has(s.id) || !Array.isArray(s.writes) || !s.writes.length) continue;
      const state = s.queued ? 'queued' : s.sentAt ? 'sent' : 'failed';
      const max = state === 'sent' ? s.writes.length : s.writes.length - 1;
      out.push({ id: s.id, text: String(s.text ?? ''), sent: typeof s.sent === 'string' ? s.sent : sentText(s.writes), writes: s.writes.map(String), gaps: Array.isArray(s.gaps) ? s.gaps : [], next: Math.max(0, Math.min(Number(s.next) || 0, max)), state, error: state === 'failed' ? s.error || 'not confirmed before the page reloaded' : '', had: Number(s.had) || 0, at: s.at || Date.now(), sentAt: Number(s.sentAt) || 0, restored: true });
    }
    return out;
  }
  /** A text that was not sent comes back to its field: in front of what was typed meanwhile, never twice, never dropped. */
  function textBack(text, current) {
    const t = String(text ?? '');
    const c = String(current ?? '');
    return !t.trim() || c.includes(t) ? c : c ? `${t}\n${c}` : t;
  }

  /**
   * The chat's queued follow-up (sent when the current turn ends): { text, id } or null. Kept with its id, so a queue
   * flushed twice (the window and the background, two tabs) is still one message on the server.
   */
  function queueItem(text, id = newId()) {
    const t = String(text ?? '').trim();
    return t ? { text: t, id } : null;
  }

  const v = { SETTLE_MS, create, deliver, settle, lose, sentText, countText, takeArrived, isCommand, textBack, label, newId, writeKey, store, toSaved, savedOf, fromSaved, queueItem, queue, lostLink, queuedOf };
  if (typeof module === 'object' && module.exports) module.exports = v;
  root.zbMsgOut = v;
})(typeof window !== 'undefined' ? window : globalThis);
