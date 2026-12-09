// 146: a message typed in Messages of a live session never disappears without a trace. It shows at once as a bubble
// ("Sending…"), every write to the terminal is confirmed by the server, and it stays until the session's own
// conversation shows it; not confirmed → "Not sent – Retry". Pure helpers, no DOM: a classic script like
// tab-scope.js – the page gets window.zbMsgOut, the tests load it with node:vm.
(function (root) {
  /** a delivered message whose agent writes no user entry: gone once the agent answered and is idle for this long */
  const SETTLE_MS = 20_000;

  /**
   * A new outgoing message. writes: the pieces for the terminal (text, pasted paths, Enter last); gaps[i]: the pause
   * before writes[i]. users / len: the conversation's user entries / all entries when it was sent.
   */
  function create(text, writes, gaps, users, len, now = Date.now()) {
    return { id: newId(), text: String(text ?? ''), writes: [...writes], gaps: [...(gaps || [])], next: 0, state: 'sending', error: '', users, len, at: now, sentAt: 0 };
  }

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
   * "failed", `next` = the write a Retry starts from – what got through is not typed twice).
   * io: write(d) → {ok, error}, wait(ms), alive() – the session is still there.
   */
  async function deliver(out, io) {
    out.state = 'sending';
    out.error = '';
    const first = out.next;
    while (out.next < out.writes.length) {
      if (out.next > first && out.gaps[out.next] > 0) await io.wait(out.gaps[out.next]);
      if (!io.alive()) return fail(out, 'the session has ended');
      let r;
      try {
        r = await io.write(out.writes[out.next], writeKey(out, out.next));
      } catch (e) {
        r = { ok: false, error: e?.message };
      }
      if (!r?.ok) return fail(out, r?.error || 'not sent');
      if (r.unconfirmed) out.unconfirmed = true; // an older server: written, but it cannot say it arrived
      out.next++;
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
   * After a poll of the conversation: the messages still to show. `seen` = user entries at the previous poll (null:
   * the first one), users / len now. Each new user entry takes the oldest message not failed; a failed one stays
   * until Retry or Discard; a delivered one also goes once the agent answered, is idle and SETTLE_MS passed (an agent
   * whose conversation shows no user entries).
   */
  function settle(outs, seen, users, len, working, now = Date.now()) {
    let grow = seen == null ? 0 : Math.max(0, users - seen);
    const keep = [];
    for (const o of outs || []) {
      if (o.state !== 'failed' && o.state !== 'queued' && grow > 0 && users > o.users) {
        grow--;
        continue;
      }
      if (o.state === 'sent' && !working && len > o.len && now - (o.sentAt || o.at) > SETTLE_MS) continue;
      keep.push(o);
    }
    return keep;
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

  /** The messages of a session worth keeping over a reload: not delivered (failed, or still sending). */
  function toSaved(outs) {
    return (outs || []).filter((o) => o && (o.state === 'failed' || o.state === 'sending' || o.state === 'queued')).map((o) => ({ id: o.id, text: o.text, writes: o.writes, gaps: o.gaps, next: o.next, error: o.state === 'failed' ? o.error : '', at: o.at, ...(o.state === 'queued' ? { queued: true } : {}) }));
  }
  /**
   * Back after a reload: each one "Not sent" with Retry – one that was still sending is not known to have arrived;
   * its id and `next` stay, so a Retry sends the same keys and the server skips what it already has.
   */
  function fromSaved(list, have = []) {
    const ids = new Set((have || []).map((o) => o.id));
    const out = [];
    for (const s of Array.isArray(list) ? list : []) {
      if (!s || typeof s.id !== 'string' || ids.has(s.id) || !Array.isArray(s.writes) || !s.writes.length) continue;
      out.push({ id: s.id, text: String(s.text ?? ''), writes: s.writes.map(String), gaps: Array.isArray(s.gaps) ? s.gaps : [], next: Math.max(0, Math.min(Number(s.next) || 0, s.writes.length - 1)), state: s.queued ? 'queued' : 'failed', error: s.queued ? '' : s.error || 'not confirmed before the page reloaded', users: Infinity, len: Infinity, at: s.at || Date.now(), sentAt: 0, restored: true });
    }
    return out;
  }

  /**
   * The chat's queued follow-up (sent when the current turn ends): { text, id } or null. Kept with its id, so a queue
   * flushed twice (the window and the background, two tabs) is still one message on the server.
   */
  function queueItem(text, id = newId()) {
    const t = String(text ?? '').trim();
    return t ? { text: t, id } : null;
  }

  const v = { SETTLE_MS, create, deliver, settle, label, newId, writeKey, store, toSaved, fromSaved, queueItem, queue, lostLink, queuedOf };
  if (typeof module === 'object' && module.exports) module.exports = v;
  root.zbMsgOut = v;
})(typeof window !== 'undefined' ? window : globalThis);
