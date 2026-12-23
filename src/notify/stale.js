// 228 e1: the Assistant nudges about sessions left alone – "this has been waiting 2 days, close it?". Two kinds:
//   waiting    the agent waits for the user (an approval, a question, a request, its last message asks something)
//              for longer than WAIT_MS (24 h);
//   abandoned  it finished its turn, asks nothing, and the session lies open (awake or asleep) for longer than IDLE_MS
//              (2 days) – the proposal is usually "close it".
// What a session is doing comes from the catch-up (src/sessions/catchup.js buildCatchup – the same rows as Active, with
// the conversation's entries); a host passes `collect` (no static import here: no cycle). Only terminals of agents
// (no shells – their screens never go to a model; no chats – they reach Active only through a page's open tabs).
//
// Files: <assistant data folder>/stale/<id>.json, one per session (id = a hash of dir + runId, else of the pty id), so
// a session has at most one item and two hosts (the app and `domek serve`) write the same file. States:
//   open · snoozed ("Remind me tomorrow": snoozedUntil, back after SNOOZE_MS) · closed (closedBy: moved – the session
//   ran again / no longer qualifies; answered – replied from the panel; ended – ended from the panel or gone).
// Summary: one call of a better model than the pings' (STALE_MODEL) per item, on the END OF THE REAL CONVERSATION
// (secrets redacted), stored with the signature of that conversation – asked again only when it changed. At most
// MAX_PARALLEL calls at once per host and DAILY_MAX a day (counted on disk, failures included). No model / an error /
// the daily limit → a fallback from the facts alone (by: 'fallback'). Nothing is sent or ended by itself (168): reply
// and end run only on the user's click.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { dataPath } from '../core/store-io.js';
import { privateDir, homeDir } from '../core/registry.js';
import { assistantRaw } from '../sessions/assistant-env.js';
import { redact } from './ntfy.js';
import { answerPreview } from './inbox-wait.js';
import { cheapModelJson } from '../sessions/assistant-model.js';
import { PROFILES, SUMMARY_SYSTEM, TASKS, conversationText, summaryInput, normalizeSummary, summarize as summarizeOne } from './summaries.js';

export const WAIT_MS = 24 * 3600_000; // waits for the user longer than this → "waiting"
export const IDLE_MS = 48 * 3600_000; // finished and idle longer than this → "abandoned"
export const SNOOZE_MS = 24 * 3600_000; // "Remind me tomorrow"
/** The model of the summaries – one place to change it (better than the pings' haiku: the summary must be exact). */
// 242: they live in the one generator's PROFILES (src/notify/summaries.js) – the same values as before
export const STALE_MODEL = PROFILES.stale.model;
export const STALE_BUDGET_USD = PROFILES.stale.budgetUsd; // --max-budget-usd of one call
export const MAX_PARALLEL = PROFILES.stale.parallel; // summaries at once (per host)
export const DAILY_MAX = PROFILES.stale.dailyMax; // summaries a day (all hosts – counted in the summaries' ledger)
export const SCAN_MIN_MS = 60_000; // list() looks again at most this often
export const SCAN_EVERY_MS = 10 * 60_000; // the host's own look (start())
export const RETRY_MS = 6 * 3600_000; // a failed summary is tried again after this (same conversation)
const PENDING_MAX_MS = 10 * 60_000; // another host's claim older than this is void
const GONE_MS = 3600_000; // an item no host has seen this long is closed (ended)
const KEEP_CLOSED = 50;
const ID_RE = /^s-[0-9a-f]{16}$/;
const WAITS = new Set(['approval', 'question', 'reply', 'input']);
const TEXT_REPLY = new Set(['reply']); // what a typed answer may go to (an approval / question has its own buttons)
const AGENT_NAMES = { claude: 'Claude', hermes: 'Hermes', antigravity: 'Antigravity', codex: 'Codex' };

const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const oneLine = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
const ms = (v) => {
  const t = typeof v === 'number' ? v : Date.parse(v || '');
  return Number.isFinite(t) && t > 0 ? t : 0;
};
const iso = (t) => new Date(t).toISOString();
const dayOf = (t) => iso(t).slice(0, 10);

/** The stale folder (not created). */
export const stalePath = () => path.join(dataPath(assistantRaw()), 'stale');
/** A session's identity: its history entry when it has one (survives a restart of serve), else its terminal. */
export const staleKeyOf = (row) => (row?.runId ? `${row.dir}\u0000${row.runId}` : `pty:${row?.pty || row?.id}`);
export const staleIdOf = (key) => `s-${crypto.createHash('sha1').update(String(key)).digest('hex').slice(0, 16)}`;

/** A catch-up row → 'waiting' | 'abandoned' | null. */
export function staleKindOf(row, now, { waitMs = WAIT_MS, idleMs = IDLE_MS } = {}) {
  if (!row || (row.type && row.type !== 'term') || row.agent === 'shell' || row.state === 'working') return null;
  const since = ms(row.since);
  if (!since) return null;
  if (WAITS.has(row.waitingFor?.kind)) return now - since >= waitMs ? 'waiting' : null;
  return now - since >= idleMs ? 'abandoned' : null;
}

/** buildCatchup's result → the rows collect() gives (terminals only, each with its conversation's entries). */
export function staleRows(built) {
  const items = built?.view?.items || [];
  // noDetail: its conversation was not read in this look (the serve did not answer in time, a transcript that cannot be
  // read) – its state may be wrong too, so such a row only says "still there" (see scanNow)
  return items.filter((it) => it.type === 'term').map((it) => ({ ...it, entries: built.entries?.get(it.id) || [], ...(built.entries?.has(it.id) ? {} : { noDetail: true }) }));
}

/** The end of the conversation for the model: user and agent texts (the tail of a long answer – the question is at
 *  its end), runs of tool calls folded, secrets redacted, at most INPUT_MAX characters (the oldest cut). */
export const staleConversation = (entries = []) => conversationText(entries);
const sigOf = (kind, body) => crypto.createHash('sha1').update(`${kind}\n${body}`).digest('hex').slice(0, 16);
const lastAgentText = (entries = []) => {
  const e = (Array.isArray(entries) ? entries : []).findLast((x) => x?.role === 'assistant' && oneLine(x.text));
  return e ? clip(redact(answerPreview(e.text, 300)), 300) : '';
};
const agoWords = (d) => {
  const h = Math.round(d / 3600_000);
  return h < 48 ? `${h} hours` : `${Math.round(h / 24)} days`;
};

/** 242: the one prompt of all summaries (the stale card's fields: its TASK line in staleInput). */
export const STALE_SYSTEM = SUMMARY_SYSTEM;

/** What the model gets about one session (the head may change with time; only the conversation is signed). */
export function staleInput(row, kind, body, now) {
  const since = ms(row.since);
  const w = row.waitingFor;
  return [
    TASKS.stale,
    `Project: ${row.project || '-'}`,
    `Agent: ${AGENT_NAMES[row.agent] || row.agent || 'Claude'}`,
    `Session: ${row.title || '-'}`,
    kind === 'waiting'
      ? `Situation: the agent has been waiting for the user for ${agoWords(now - since)} (since ${iso(since)}).`
      : `Situation: the agent finished and the session has been idle for ${agoWords(now - since)} (since ${iso(since)}); it asks nothing.`,
    w && WAITS.has(w.kind) ? `It waits for: ${w.kind === 'reply' ? 'an answer to its last message' : w.kind}${w.text ? ` – ${redact(w.text)}` : ''}` : null,
    '',
    'CONVERSATION (oldest first, latest last):',
    body || '(the conversation could not be read)',
  ]
    .filter((x) => x != null)
    .join('\n');
}

/** The summary from the facts alone (no model, an error, the daily limit). */
export function fallbackStale(row, kind) {
  const last = lastAgentText(row.entries);
  const asks = row.waitingFor && WAITS.has(row.waitingFor.kind) ? clip(redact(row.waitingFor.text || ''), 300) || last : '';
  const text = kind === 'waiting' ? `Waits for your answer${asks ? `: ${asks}` : '.'}` : `Finished${last ? ` – last message: ${last}` : '.'}`;
  return { by: 'fallback', did: '', stopped: last, asks, recommendation: null, why: '', reply: '', text };
}
/** The one generator's result → the stale card's summary (the fields it stored before 242; text: did + stopped). */
function staleSummary(r) {
  const s = r && r.by === 'model' ? r : normalizeSummary(r);
  // as before 242: without did / stopped / asks the card has nothing exact to show → the fallback with an error
  if (!s || (!s.did && !s.stopped && !s.asks)) throw new Error('the model gave no usable summary');
  const { did, stopped, asks, recommendation, why, reply } = s;
  return { by: 'model', did, stopped, asks, recommendation, why, reply, text: [did, stopped].filter(Boolean).join(' ') };
}

/** End a session through a terminal host (src/sessions/terminal.js createTermHost): its history entry, else its PTY. */
export function endOnHost(termHost, t) {
  if (!termHost) return { ok: false, error: 'terminal not available on this server' };
  if (t?.runId && t.dir && termHost.terms.list().some((x) => x.dir === t.dir && x.runId === t.runId)) return termHost.stopRun(t.dir, t.runId);
  if (t?.pty && termHost.terms.has(t.pty)) return termHost.terms.kill(t.pty), { ok: true, ended: true };
  return { ok: false, gone: true, error: 'this session has ended' };
}

/**
 * createStale({ host, collect, deps, summarize, now, dir, onChange, waitMs, idleMs, dailyMax })
 *   collect() → Promise<rows> (staleRows of buildCatchup – the sessions this host sees; a throw skips the look)
 *   deps: ptyReply(pty, text) – the Inbox's reply to a terminal · end(target) → { ok } (End session)
 *   summarize(input, { system, model, budgetUsd, cwd }) → JSON (default: the model; null: fallback only)
 * → { scan, list, get, snooze, reply, end, start, stop, idle }
 */
export function createStale({
  host = `h${process.pid}`,
  collect = async () => [],
  deps = {},
  summarize = cheapModelJson,
  now = () => Date.now(),
  dir = null,
  onChange = null,
  waitMs = WAIT_MS,
  idleMs = IDLE_MS,
  dailyMax = DAILY_MAX,
} = {}) {
  const where = () => dir || stalePath();
  const fileOf = (id) => path.join(where(), `${id}.json`);
  const read = (id) => {
    if (typeof id !== 'string' || !ID_RE.test(id)) return null;
    try {
      const x = JSON.parse(fs.readFileSync(fileOf(id), 'utf8'));
      return x && x.id === id ? x : null;
    } catch {
      return null;
    }
  };
  const save = (x) => {
    const tmp = `${fileOf(x.id)}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(x, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, fileOf(x.id));
  };
  const create = (x) => {
    try {
      fs.writeFileSync(fileOf(x.id), JSON.stringify(x, null, 2), { mode: 0o600, flag: 'wx' });
      return true;
    } catch {
      return false;
    }
  };
  const all = () => {
    try {
      return fs.readdirSync(where()).filter((n) => ID_RE.test(n.slice(0, -5)) && n.endsWith('.json')).map((n) => read(n.slice(0, -5))).filter(Boolean);
    } catch {
      return [];
    }
  };
  const changed = () => {
    try {
      onChange?.();
    } catch {}
  };
  const seenHere = new Set();
  const missing = new Map(); // id → looks in a row it was not there (a serve's list can fail once)
  const jobs = new Map(); // id → promise of its summary
  let lastScan = 0;
  let scanning = null;
  let timer = null;
  let first = null;

  // ---------- summaries (242: the one generator – src/notify/summaries.js: its ledger counts the daily limit; a folder
  // of its own (tests) keeps its own ledger next to its items) ----------
  const ledger = dir ? { file: path.join(dir, 'summaries-budget.json'), legacyFile: path.join(dir, 'budget.json') } : {};
  function wantsSummary(x, sig, row, t, body) {
    if (!body || !summarize || row.agent === 'shell' || jobs.has(x.id) || x.state === 'closed') return false;
    const s = x.summary || {};
    if (s.state === 'pending' && s.claimBy !== host && t - ms(s.claimAt) < PENDING_MAX_MS) return false;
    if (s.reason === 'daily-limit' && s.day === dayOf(t)) return false;
    if (s.sig !== sig) return true;
    return s.by === 'fallback' && !!s.failedAt && t - ms(s.failedAt) > RETRY_MS;
  }
  function startSummary(id, row, kind, sig, body) {
    let done;
    jobs.set(id, new Promise((ok) => (done = ok)));
    (async () => {
      try {
        const t = now();
        const cur = read(id);
        if (!cur || cur.state === 'closed') return;
        let s = null;
        let error = null;
        try {
          // closed while it waited for its slot: no call, nothing counted
          const shouldCall = () => !!read(id) && read(id).state !== 'closed';
          s = staleSummary(await summarizeOne('stale', staleInput(row, kind, body, t), { call: summarize, cwd: homeDir(), now, dailyMax, ledger, shouldCall }));
        } catch (e) {
          if (e?.code === 'skipped') return;
          if (e?.code === 'daily-limit') {
            const c2 = read(id) || cur;
            const t2 = now();
            c2.summary = { ...fallbackStale(row, kind), state: 'done', sig: null, at: iso(t2), reason: 'daily-limit', day: dayOf(t2) };
            save(c2);
            return changed();
          }
          error = clip(oneLine(e?.message || 'the model failed'), 300);
        }
        const fin = read(id);
        if (!fin) return;
        const at = iso(now());
        fin.summary = s ? { ...s, state: 'done', sig, at } : { ...fallbackStale(row, kind), state: 'done', sig, at, error, failedAt: at };
        save(fin);
        changed();
      } catch {
      } finally {
        jobs.delete(id);
        done();
      }
    })();
  }

  // ---------- the look ----------
  const facts = (row, kind) => ({
    kind,
    project: row.project || (row.dir ? path.basename(row.dir) : null),
    dir: row.dir || null,
    agent: row.agent || 'claude',
    agentName: AGENT_NAMES[row.agent] || row.agent || 'Claude',
    title: row.title || null,
    since: iso(ms(row.since)),
    waitingFor: row.waitingFor && WAITS.has(row.waitingFor.kind) ? { kind: row.waitingFor.kind, text: clip(redact(row.waitingFor.text || ''), 300) } : null,
    canReply: kind === 'abandoned' || TEXT_REPLY.has(row.waitingFor?.kind),
    target: { type: 'term', dir: row.dir || null, pty: row.pty || row.id || null, runId: row.runId || null, agent: row.agent || 'claude', title: row.title || 'Terminal' },
  });
  function fresh(x, row, kind, t) {
    Object.assign(x, facts(row, kind), { state: 'open', createdAt: iso(t), lastSeenAt: t });
    delete x.snoozedUntil;
    delete x.closedAt;
    delete x.closedBy;
    delete x.answer;
  }

  async function scan() {
    if (scanning) return scanning;
    scanning = scanNow()
      .catch(() => ({ created: [], closed: [], reopened: [] }))
      .finally(() => {
        scanning = null;
      });
    return scanning;
  }
  async function scanNow() {
    const out = { created: [], closed: [], reopened: [] };
    const rows = await collect(); // a failure → no look at all (nothing closes on a failed look)
    const t = now();
    lastScan = t;
    const present = new Map();
    for (const row of Array.isArray(rows) ? rows : []) if (row && (row.pty || row.id)) present.set(staleIdOf(staleKeyOf(row)), row);
    const kinds = new Map([...present].map(([id, row]) => [id, row.noDetail ? null : staleKindOf(row, t, { waitMs, idleMs })]));
    if (![...kinds.values()].some(Boolean) && !fs.existsSync(where())) return out;
    privateDir(where());
    let dirty = false;
    for (const [id, row] of present) {
      seenHere.add(id);
      missing.delete(id);
      let x = read(id);
      if (row.noDetail) {
        // still there, nothing else known: no new item, no close, no summary (an empty body would replace a good one)
        if (x && x.state !== 'closed' && t - (x.lastSeenAt || 0) > SCAN_MIN_MS) save(Object.assign(x, { lastSeenAt: t }));
        continue;
      }
      const kind = kinds.get(id);
      if (!kind) {
        // the session ran again (or no longer qualifies): its open / snoozed item is done
        if (x && x.state !== 'closed') {
          Object.assign(x, { state: 'closed', closedBy: 'moved', closedAt: iso(t) });
          save(x);
          out.closed.push(id);
        }
        continue;
      }
      const body = staleConversation(row.entries);
      const sig = sigOf(kind, body);
      if (!x) {
        const nx = { id, ...facts(row, kind), state: 'open', createdAt: iso(t), lastSeenAt: t, summary: { ...fallbackStale(row, kind), state: 'done', sig: null, at: iso(t) } };
        if (create(nx)) out.created.push(id);
        x = read(id);
        if (!x) continue;
      } else if (x.state === 'closed') {
        // back: a session gone for a moment (closedBy ended, not by the user), or a new stretch after it moved
        const back = (x.closedBy === 'ended' && !x.byUser) || ms(row.since) > ms(x.closedAt);
        if (!back) continue;
        fresh(x, row, kind, t);
        delete x.byUser;
        save(x);
        out.reopened.push(id);
      } else if (ms(row.since) - ms(x.since) > 60_000) {
        // it moved and went quiet again between two looks: a new stretch
        fresh(x, row, kind, t);
        save(x);
        out.reopened.push(id);
      } else {
        const f = facts(row, kind);
        let upd = JSON.stringify({ ...f, since: x.since }) !== JSON.stringify(Object.fromEntries(Object.keys(f).map((k) => [k, x[k]]))) || t - (x.lastSeenAt || 0) > SCAN_MIN_MS;
        if (x.state === 'snoozed' && t >= ms(x.snoozedUntil)) {
          x.state = 'open';
          delete x.snoozedUntil;
          out.reopened.push(id);
          upd = true;
        }
        if (upd) {
          Object.assign(x, f, { since: x.since, lastSeenAt: t });
          save(x);
          dirty = true;
        }
      }
      if (wantsSummary(x, sig, row, t, body)) {
        // claimed at once (not when its turn in the queue comes): another host's look skips it meanwhile
        x.summary = { ...x.summary, state: 'pending', claimBy: host, claimAt: iso(t) };
        save(x);
        startSummary(id, row, kind, sig, body);
      }
    }
    const list = all();
    for (const x of list) {
      if (x.state === 'closed' || present.has(x.id)) continue;
      const n = (missing.get(x.id) || 0) + 1;
      missing.set(x.id, n);
      if ((seenHere.has(x.id) && n >= 2) || t - (x.lastSeenAt || 0) > GONE_MS) {
        Object.assign(x, { state: 'closed', closedBy: 'ended', closedAt: iso(t) });
        save(x);
        seenHere.delete(x.id);
        missing.delete(x.id);
        out.closed.push(x.id);
      }
    }
    const closed = list.filter((x) => x.state === 'closed').sort((a, b) => String(b.closedAt || '').localeCompare(String(a.closedAt || '')));
    for (const x of closed.slice(KEEP_CLOSED)) fs.rmSync(fileOf(x.id), { force: true });
    if (out.created.length || out.closed.length || out.reopened.length || dirty) changed();
    return out;
  }

  // ---------- the page's view ----------
  const view = (x) => {
    const s = x.summary || {};
    const v = { ...x, summary: { by: s.by, state: jobs.has(x.id) ? 'pending' : s.state === 'pending' && ms(s.claimAt) > now() - PENDING_MAX_MS ? 'pending' : 'done', text: s.text || '', did: s.did || '', stopped: s.stopped || '', asks: s.asks || '', recommendation: s.recommendation || null, why: s.why || '', reply: s.reply || '', at: s.at || null, ...(s.reason ? { reason: s.reason } : {}), ...(s.error ? { error: s.error } : {}) } };
    delete v.lastSeenAt;
    delete v.byUser;
    return v;
  };
  /** → { ok, open, snoozed, items (waiting first, the oldest first), projects: [{ project, dir, ids }] }. opts.all: snoozed too. */
  async function list(opts = {}) {
    if (opts?.scan !== false && now() - lastScan >= SCAN_MIN_MS) await scan();
    const t = now();
    const live = all().filter((x) => x.state !== 'closed');
    const isOpen = (x) => x.state === 'open' || (x.state === 'snoozed' && t >= ms(x.snoozedUntil));
    const shown = live.filter((x) => isOpen(x) || opts?.all);
    shown.sort((a, b) => (a.kind === b.kind ? ms(a.since) - ms(b.since) : a.kind === 'waiting' ? -1 : 1));
    const projects = [];
    for (const x of shown) {
      let g = projects.find((p) => p.dir === x.dir);
      if (!g) projects.push((g = { project: x.project, dir: x.dir, ids: [] }));
      g.ids.push(x.id);
    }
    const items = shown.map((x) => (isOpen(x) && x.state === 'snoozed' ? view({ ...x, state: 'open', snoozedUntil: undefined }) : view(x)));
    return { ok: true, open: live.filter(isOpen).length, snoozed: live.filter((x) => !isOpen(x)).length, items, projects };
  }
  const get = (id) => {
    const x = read(id);
    return x ? view(x) : null;
  };
  const idOf = (o) => (typeof o === 'string' ? o : o && typeof o === 'object' ? o.id : null);
  const live = (id) => {
    const x = read(idOf(id));
    if (!x) return { err: { ok: false, code: 404, error: 'no such item' } };
    if (x.state === 'closed') return { err: { ok: false, code: 409, error: 'this item is already closed' } };
    return { x };
  };

  /** "Remind me tomorrow": hidden for SNOOZE_MS (or opts.ms), then back – unless the session moves meanwhile. */
  function snooze(o) {
    const { x, err } = live(o);
    if (err) return err;
    const forMs = Number(o?.ms) > 0 ? Number(o.ms) : SNOOZE_MS;
    Object.assign(x, { state: 'snoozed', snoozedUntil: iso(now() + forMs) });
    save(x);
    changed();
    return { ok: true, item: view(x) };
  }
  /** { id, text } – a reply typed (or the proposed one, accepted) by the user, sent to the session like the Inbox's. */
  async function reply(o) {
    const { x, err } = live(o);
    if (err) return err;
    const text = String((typeof o?.text === 'string' ? o.text : o?.suggested ? x.summary?.reply : '') || '').trim();
    if (!text) return { ok: false, code: 400, error: 'empty answer' };
    if (!x.canReply) return { ok: false, code: 409, error: 'this session waits for an approval or a choice – answer it in its request (Inbox) or in the chat' };
    if (!deps.ptyReply || !x.target?.pty) return { ok: false, code: 409, error: 'no terminal to send it to' };
    let r;
    try {
      r = await deps.ptyReply(x.target.pty, text);
    } catch (e) {
      r = { ok: false, error: e?.message || 'not sent' };
    }
    const cur = read(x.id) || x;
    if (!r?.ok) {
      if (r?.gone) {
        Object.assign(cur, { state: 'closed', closedBy: 'ended', closedAt: iso(now()) });
        save(cur);
        changed();
      }
      return { ok: false, ...(r?.gone ? { gone: true, code: 410 } : {}), error: r?.error || 'not sent' };
    }
    Object.assign(cur, { state: 'closed', closedBy: 'answered', closedAt: iso(now()), answer: clip(oneLine(text), 200) });
    save(cur);
    changed();
    return { ok: true, item: view(cur) };
  }
  /** End session (the user's click) – the host's own End session. */
  async function end(o) {
    const { x, err } = live(o);
    if (err) return err;
    if (!deps.end) return { ok: false, code: 409, error: 'this host cannot end sessions' };
    let r;
    try {
      r = await deps.end(x.target || {});
    } catch (e) {
      r = { ok: false, error: e?.message || 'not ended' };
    }
    if (!r?.ok && !r?.gone) return { ok: false, error: r?.error || 'not ended' };
    const cur = read(x.id) || x;
    Object.assign(cur, { state: 'closed', closedBy: 'ended', byUser: true, closedAt: iso(now()) });
    save(cur);
    changed();
    return { ok: true, ...(r?.gone ? { gone: true } : {}) };
  }

  function start(everyMs = SCAN_EVERY_MS) {
    stop();
    timer = setInterval(() => scan(), everyMs);
    timer.unref?.();
    first = setTimeout(() => scan(), 30_000); // not in the middle of the host's start
    first.unref?.();
  }
  function stop() {
    clearInterval(timer);
    clearTimeout(first);
    timer = first = null;
  }

  return { scan, list, get, snooze, reply, end, start, stop, idle: async () => Promise.all([...jobs.values()]) };
}
