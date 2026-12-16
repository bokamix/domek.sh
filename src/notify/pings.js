// 210: the Assistant's pings – "this agent wants something from you" in the Assistant's panel. Every Inbox item that
// needs the user (065: an approval, a question – AskUserQuestion / Hermes clarify –, a session whose last message asks
// something, an automation's request_input; NOT a plain "done", not "signed out", not paid API) becomes one ping:
// project, session, agent, kind, a 1–2 sentence summary, quick replies, time, state (open · answered · dismissed).
//
// Files: <assistant data folder>/pings/<id>.json, one per ping; id = a hash of the Inbox item's key, so two hosts (the
// app and `domek serve`) that see the same item write the same ping, never two. The first writer creates it (`wx`)
// and only it asks the small model for the summary (src/sessions/assistant-model.js), once; the answer is stored.
// A ping closes (answered, closedBy "elsewhere") when its item leaves the Inbox – answered in the terminal, the session
// ended. A host closes only pings it has seen itself (the app and serve see different live terminals), or pings nobody
// has seen for STALE_MS. An item that comes back (a terminal missing from one poll) reopens its ping – never a
// dismissed one or one answered from the panel.
// Quick replies: the buttons of ntfy / Telegram (itemButtons – Approve / Deny, the options of a question or a request)
// or, for a session that waits for an answer, up to 3 replies the model proposes. The page sends only the reply's id
// (or its own text); the act behind it is stored here and carried out with the Inbox's own calls (performAction).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { dataPath } from '../core/store-io.js';
import { privateDir, homeDir } from '../core/registry.js';
import { assistantRaw } from '../sessions/assistant-env.js';
import { itemButtons, acceptsText, performAction, redact, shortAction } from './ntfy.js';
import { itemTarget, pingIdOf } from './inbox-events.js';
import { answerPreview } from './inbox-wait.js';
import { cheapModelJson } from '../sessions/assistant-model.js';

/** Inbox item types that ping the Assistant, and the ping's kind. */
export const PING_KINDS = Object.freeze({ approval: 'approval', question: 'question', waiting: 'waiting', input: 'input' });
export const MAX_OPTIONS = 6; // options of a question / a request shown as buttons
export const MAX_SUGGESTED = 3; // replies the model proposes for a session that waits for an answer
export const MAX_PARALLEL = 2; // model calls at once (per host)
export const STALE_MS = 3 * 60_000; // an open ping no host has seen this long is closed
const SEEN_WRITE_MS = 60_000; // lastSeenAt is written at most this often
const PENDING_MAX_MS = 5 * 60_000; // a summary still "pending" after this (the host stopped) → its fallback stays
const KEEP_CLOSED = 100;
const ID_RE = /^p-[0-9a-f]{16}$/;

const AGENT_NAMES = { claude: 'Claude', hermes: 'Hermes', antigravity: 'Antigravity', codex: 'Codex', shell: 'Shell' };
const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const oneLine = (s) =>
  String(s ?? '')
    .replace(/\s+/g, ' ')
    .trim();

/** The pings folder (not created). */
export const pingsPath = () => path.join(dataPath(assistantRaw()), 'pings');
export { pingIdOf }; // lives in inbox-events.js (its events carry the ping's id – 210 e3)
const fileOf = (id, dir) => path.join(dir, `${id}.json`);

function readPing(id, dir) {
  if (typeof id !== 'string' || !ID_RE.test(id)) return null;
  try {
    const p = JSON.parse(fs.readFileSync(fileOf(id, dir), 'utf8'));
    return p && p.id === id ? p : null;
  } catch {
    return null;
  }
}
function savePing(p, dir) {
  const tmp = `${fileOf(p.id, dir)}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(p, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, fileOf(p.id, dir));
}
/** A new ping – false when another host (or this one) wrote it first. */
function createPing(p, dir) {
  try {
    fs.writeFileSync(fileOf(p.id, dir), JSON.stringify(p, null, 2), { mode: 0o600, flag: 'wx' });
    return true;
  } catch {
    return false;
  }
}
function allPings(dir) {
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((n) => n.endsWith('.json'));
  } catch {
    return [];
  }
  return names.map((n) => readPing(n.slice(0, -5), dir)).filter(Boolean);
}

/** What the question / request / approval is, in one line, without secrets – the summary when there is no model. */
export function fallbackSummary(it) {
  if (it.type === 'approval') return `Asks for permission – ${shortAction(it.approval || { title: it.what })}`;
  if (it.type === 'waiting') return clip(redact(answerPreview(it.text || it.what || '', 240)), 240) || 'Waits for your answer.';
  return clip(redact(it.what || it.question || ''), 240) || 'Asks you something.';
}
/** The quick replies of an item: [{ id, label, act }] (acts stay on the server). */
export function itemReplies(it) {
  let btns = itemButtons(it, MAX_OPTIONS);
  // a deferred call of an automation run (defer:) – decided through chatDecide with "defer:<hash>" (see reply)
  if (!btns.length && it.type === 'approval' && it.deferRun && it.runId && it.requestId) {
    btns = [
      { label: 'Approve', act: { kind: 'decision', value: 'allow' } },
      { label: 'Deny', act: { kind: 'decision', value: 'deny' } },
    ];
  }
  return btns.map((b, i) => ({ id: `r${i}`, label: b.label, act: b.act }));
}

/** One Inbox item → a new ping (open, summary from the fallback, pending a model's). */
export function buildPing(it, t, host) {
  const target = itemTarget(it);
  const agent = it.source?.agent || 'claude';
  const at = new Date(t).toISOString();
  return {
    id: pingIdOf(it.key),
    key: it.key,
    kind: PING_KINDS[it.type],
    project: it.project || (it.dir ? path.basename(it.dir) : null),
    dir: it.dir || null,
    agent,
    agentName: AGENT_NAMES[agent] || agent,
    session: it.source?.title || it.automation || null,
    runId: it.runId || it.chatId || it.source?.runId || null,
    target,
    what: clip(redact(it.type === 'waiting' ? answerPreview(it.text || '', 400) : it.what || ''), 400),
    since: it.since || at,
    createdAt: at,
    lastSeenAt: t,
    by: host,
    state: 'open',
    summary: { text: fallbackSummary(it), by: 'fallback', state: 'pending', at },
    replies: itemReplies(it),
    freeText: acceptsText(it),
  };
}

export const PING_SYSTEM = `You watch the user's coding agents for them. An agent is waiting for the user. Write 1–2 short sentences that tell the user what it wants (who, what, why it matters) – plain, no greeting, no markdown, in the language of the agent's message. Answer with ONE JSON object and nothing else: {"summary": "…", "replies": ["…"]}. "replies": only when asked for – up to 3 short, different answers the user might send (each under 80 characters, a real answer to the question, e.g. a decision), otherwise []. Use no tools.`;

/** What the model gets about one item (secrets redacted, clipped). */
export function pingInput(it, wantReplies) {
  const lines = [
    `Project: ${it.project || '-'}`,
    `Agent: ${AGENT_NAMES[it.source?.agent] || it.source?.agent || 'Claude'}`,
    `Session: ${it.source?.title || it.automation || '-'}`,
  ];
  if (it.type === 'approval') lines.push(`It asks for permission to use a tool: ${shortAction(it.approval || { title: it.what })}`);
  else if (it.type === 'question') {
    for (const q of it.question?.questions || [])
      lines.push(
        `Question: ${redact(q.question || '')}${Array.isArray(q.choices) && q.choices.length ? ` (options: ${q.choices.map((c) => redact(c)).join(' | ')})` : ''}`,
      );
    if (!it.question?.questions?.length) lines.push(`Question: ${redact(it.what || '')}`);
  } else if (it.type === 'input')
    lines.push(
      `An automation asks for input: ${redact(it.what || '')}${Array.isArray(it.options) && it.options.length ? ` (options: ${it.options.join(' | ')})` : ''}`,
    );
  else lines.push('Its last message (it waits for the user to answer):', clip(String(it.text || it.what || ''), 3000));
  lines.push(wantReplies ? 'Give up to 3 replies.' : 'Give no replies ([]).');
  return lines.join('\n');
}

/**
 * createPings({ host, getItem, deps, onChange, summarize, now, dir }) → { observe, list, reply, dismiss, get }.
 *   host: a name of this process (serve / app) · getItem(key) → the live Inbox item (or null) · deps: performAction's
 *   (termDecide, chatDecide, ptyAnswer, ptyReply, answerInput) · summarize(input, { system }) → { summary, replies }
 *   (default: the small model; null: none – fallback only) · dir: the pings folder (tests).
 */
export function createPings({
  host = `h${process.pid}`,
  getItem = async () => null,
  deps = {},
  onChange = null,
  summarize = cheapModelJson,
  now = () => Date.now(),
  dir = null,
} = {}) {
  const where = () => dir || pingsPath();
  const seenHere = new Set(); // ids of pings this host has seen in its own Inbox
  const jobs = new Map(); // id → promise of the summary (tests wait for them)
  const queue = []; // summaries waiting for a free model slot
  let running = 0;
  const changed = () => {
    try {
      onChange?.();
    } catch {}
  };

  function startSummary(p, it) {
    const wantReplies = p.kind === 'waiting' && p.freeText;
    // a shell's content is never sent to a model (as in journal.js / catchup.js)
    if (!summarize || it.source?.agent === 'shell') {
      safe(() => finishSummary(p.id, null));
      return;
    }
    let done;
    jobs.set(
      p.id,
      new Promise((ok) => {
        done = ok;
      }),
    );
    queue.push(() => {
      const cur = readPing(p.id, where());
      // answered / dismissed while queued: no call
      const call =
        cur && cur.state === 'open'
          ? Promise.resolve().then(() => summarize(pingInput(it, wantReplies), { system: PING_SYSTEM, cwd: homeDir() }))
          : Promise.resolve(null);
      return call
        .then((r) => finishSummary(p.id, r, wantReplies))
        .catch(() => safe(() => finishSummary(p.id, null)))
        .finally(() => {
          jobs.delete(p.id);
          done();
        });
    });
    pump();
  }
  /** At most MAX_PARALLEL model calls at once (a burst of approvals must not start a pile of claude -p). */
  function pump() {
    while (running < MAX_PARALLEL && queue.length) {
      const job = queue.shift();
      running++;
      job().finally(() => {
        running--;
        pump();
      });
    }
  }
  const safe = (fn) => {
    try {
      return fn();
    } catch {}
  };
  function finishSummary(id, r, wantReplies = false) {
    const p = readPing(id, where());
    if (!p) return;
    const text = r && typeof r.summary === 'string' ? clip(oneLine(r.summary), 400) : '';
    p.summary = text ? { text, by: 'model', state: 'done', at: new Date(now()).toISOString() } : { ...p.summary, state: 'done' };
    if (wantReplies && Array.isArray(r?.replies) && !p.replies.length) {
      const seen = new Set();
      const sug = [];
      for (const x of r.replies) {
        const s = clip(oneLine(x), 200);
        if (!s || seen.has(s.toLowerCase())) continue;
        seen.add(s.toLowerCase());
        sug.push(s);
        if (sug.length >= MAX_SUGGESTED) break;
      }
      p.replies = sug.map((s, i) => ({ id: `s${i}`, label: s, suggested: true, act: { kind: 'text', text: s } }));
    }
    savePing(p, where());
    changed();
  }
  function close(p, state, closedBy, extra = {}) {
    Object.assign(p, { state, closedBy, closedAt: new Date(now()).toISOString(), ...extra });
    savePing(p, where());
  }
  function prune(list) {
    const closed = list.filter((p) => p.state !== 'open').sort((a, b) => String(b.closedAt || '').localeCompare(String(a.closedAt || '')));
    for (const p of closed.slice(KEEP_CLOSED)) fs.rmSync(fileOf(p.id, where()), { force: true });
  }

  /** Feed one inboxView item list (every poll). Returns { created, closed, reopened } – ids. */
  // the Inbox is computed for the left column too – a broken pings folder must never break it
  function observe(items) {
    try {
      return observeNow(items);
    } catch {
      return { created: [], closed: [], reopened: [] };
    }
  }
  function observeNow(items) {
    const t = now();
    const out = { created: [], closed: [], reopened: [] };
    const list = Array.isArray(items) ? items : [];
    if (!list.some((it) => it?.key && PING_KINDS[it.type]) && !fs.existsSync(where())) return out;
    const d = privateDir(where());
    const present = new Set();
    for (const it of list) {
      if (!it?.key || !PING_KINDS[it.type]) continue;
      const id = pingIdOf(it.key);
      if (present.has(id)) continue;
      present.add(id);
      seenHere.add(id);
      let p = readPing(id, d);
      if (!p) {
        const np = buildPing(it, t, host);
        if (createPing(np, d)) {
          out.created.push(id);
          startSummary(np, it);
          continue;
        }
        p = readPing(id, d);
        if (!p) continue;
      }
      if (p.state === 'answered' && p.closedBy === 'elsewhere') {
        p.state = 'open';
        delete p.closedAt;
        delete p.closedBy;
        p.lastSeenAt = t;
        savePing(p, d);
        out.reopened.push(id);
        continue;
      }
      if (p.state === 'open' && p.summary?.state === 'pending' && t - Date.parse(p.createdAt) > PENDING_MAX_MS && !jobs.has(id)) {
        p.summary = { ...p.summary, state: 'done' };
        p.lastSeenAt = t;
        savePing(p, d);
      } else if (t - (p.lastSeenAt || 0) > SEEN_WRITE_MS) {
        p.lastSeenAt = t;
        savePing(p, d);
      }
    }
    const all = allPings(d);
    for (const p of all) {
      if (p.state !== 'open' || present.has(p.id)) continue;
      if (seenHere.has(p.id) || t - (p.lastSeenAt || 0) > STALE_MS) {
        close(p, 'answered', 'elsewhere');
        seenHere.delete(p.id);
        out.closed.push(p.id);
      }
    }
    if (out.created.length || out.closed.length || out.reopened.length) {
      prune(all);
      changed();
    }
    return out;
  }

  /** The page's view of a ping: no acts, no key. */
  const view = (p) => {
    const v = { ...p, replies: (p.replies || []).map((r) => ({ id: r.id, label: r.label, ...(r.suggested ? { suggested: true } : {}) })) };
    delete v.key;
    delete v.by;
    delete v.lastSeenAt;
    return v;
  };
  /** → { ok, pings: open first (newest first), then the newest closed ones (≤ limit), open: count }. */
  function list(opts = {}) {
    const limit = Math.max(0, Math.min(Number(opts?.limit) || 30, KEEP_CLOSED));
    const all = allPings(where());
    const open = all.filter((p) => p.state === 'open').sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    const closed = all.filter((p) => p.state !== 'open').sort((a, b) => String(b.closedAt || '').localeCompare(String(a.closedAt || '')));
    return { ok: true, open: open.length, pings: [...open, ...(opts?.openOnly ? [] : closed.slice(0, limit))].map(view) };
  }
  const get = (id) => {
    const p = readPing(id, where());
    return p ? view(p) : null;
  };

  /** A quick reply: { pingId, choice } (a reply's id or index) or { pingId, text } – sent to the ping's session. */
  async function reply(opts) {
    const o = opts && typeof opts === 'object' ? opts : {};
    const p = readPing(o.pingId, where());
    if (!p) return { ok: false, code: 404, error: 'no such ping' };
    if (p.state !== 'open')
      return { ok: false, code: 409, error: p.state === 'dismissed' ? 'this ping was dismissed' : 'this request was already answered' };
    let act;
    let label;
    if (typeof o.text === 'string') {
      act = { kind: 'text', text: o.text };
      label = clip(oneLine(o.text), 200);
    } else {
      const r = (p.replies || []).find((x, i) => x.id === o.choice || (Number.isInteger(o.choice) && i === o.choice));
      if (!r) return { ok: false, code: 400, error: 'unknown reply' };
      act = r.act;
      label = r.label;
    }
    let item = null;
    try {
      item = await getItem(p.key);
    } catch {}
    if (!item) {
      close(p, 'answered', 'elsewhere');
      changed();
      return { ok: false, code: 410, gone: true, error: 'this request is no longer waiting – it was answered or has ended' };
    }
    let r;
    try {
      if (item.deferRun && act.kind === 'decision') {
        r =
          act.value === 'allow' || act.value === 'deny'
            ? await deps.chatDecide(item.dir, item.runId, `defer:${item.requestId}`, act.value)
            : { ok: false, error: 'invalid decision' };
      } else r = await performAction(item, act, deps);
    } catch (e) {
      r = { ok: false, error: e.message };
    }
    if (!r?.ok) return { ok: false, ...(r?.code ? { code: r.code } : {}), error: r?.error || 'not sent' };
    close(p, 'answered', 'panel', { answer: label });
    changed();
    return { ok: true, ping: view(p) };
  }

  /** Dismiss: the ping leaves the open list (the Inbox item stays – the request is not answered). */
  function dismiss(id) {
    const p = readPing(typeof id === 'object' && id ? id.pingId : id, where());
    if (!p) return { ok: false, error: 'no such ping' };
    if (p.state === 'open') {
      close(p, 'dismissed', 'user');
      changed();
    }
    return { ok: true };
  }

  return { observe, list, get, reply, dismiss, idle: () => Promise.all([...jobs.values()]) };
}
