// "What's going on?": one look at every active session – the same list as Active in the left column
// (appdata.activeView: live / sleeping terminals, open chats, runs in progress), each with what it is doing:
//   - at once, from data: state in words and since when, the last message of the user, the first line of the agent's
//     last answer, the last tool, whether it waits for the user and for what (an approval, a question, a reply);
//     a plain shell: the last non-empty lines of its screen;
//   - on request (catchupAi): 2–3 sentences by a small model (haiku, called like the journal 048: claude -p, no tools,
//     no session saved), cached per session by the signature of what it was given – asked again only when that changed;
//     at most MAX_PARALLEL calls at once, each with a time limit; a failure leaves the data digest.
// Strictly read-only: never attaches to / watches / wakes a session (that would change the states it reports).
// A shell's content is never sent to a model (as in journal.js / session.js).
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { activeView } from '../appdata.js';
import { chatEvents, chatEntries } from './chat.js';
import { readStream } from '../core/store.js';
import { asksUser } from '../mcp/asks.js';
import { commandParts } from './runner.js';
import { commandExists, defaultCommand } from '../core/registry.js';
import { cleanAgentEnv } from '../agents/agent-env.js';
import { envVar } from '../core/brand.js';

export const MAX_PARALLEL = 2;
export const AI_TIMEOUT_MS = 90_000;
/** Idle / asleep longer than this → suggestEnd (the panel offers "End?", nothing ends on its own – 071). */
export const SUGGEST_END_MS = 24 * 3600_000;
const ENTRIES_KEPT = 40; // entries a host sends for one session (desktop ← serve)
const AI_ENTRIES = 14; // entries the model gets
const AI_INPUT_MAX = 9000;
const MAX_IDS = 30;

const oneLine = (s, n) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n - 1) + '…' : t;
};
const ms = (v) => {
  const t = typeof v === 'number' ? v : Date.parse(v || '');
  return Number.isFinite(t) && t > 0 ? t : 0;
};
const iso = (t) => (t ? new Date(t).toISOString() : null);
const firstLine = (text) => {
  const l = String(text || '')
    .split('\n')
    .map((x) => x.replace(/^[#>*\-\s]+/, '').trim())
    .find((x) => x && !/^(```|~~~)/.test(x));
  return l ? oneLine(l, 240) : null;
};

const lastLine = (text) => {
  const ls = String(text || '').replace(/^\s*(```|~~~)[\s\S]*?^\s*\1.*$/gm, '').split('\n').map((x) => x.replace(/^[#>*\-\s]+/, '').trim()).filter(Boolean);
  return ls.length ? oneLine(ls.at(-1), 240) : null;
};

// ---------- the screen of a shell ----------

/**
 * The last non-empty lines of a terminal's raw output (escape sequences out, a carriage return keeps what was written
 * after it, backspaces applied) – good enough for a shell prompt and its commands; a full-screen TUI comes out messy.
 */
export function screenLines(raw, n = 8) {
  if (!raw) return [];
  const s = String(raw)
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '') // OSC (titles, links)
    .replace(/\x1b[P^_][\s\S]*?\x1b\\/g, '') // DCS / PM / APC
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '') // CSI
    .replace(/\x1b[()*+][0-9A-Za-z]/g, '') // charset
    .replace(/\x1b[@-Z\\-_=>78]/g, ''); // other ESC
  const out = [];
  for (let line of s.split('\n')) {
    if (line.includes('\r')) {
      const parts = line.split('\r');
      line = parts.reverse().find((p) => p.trim()) || '';
    }
    while (/[^\x08]\x08/.test(line)) line = line.replace(/[^\x08]\x08/, '');
    line = line.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '').replace(/\s+$/, '');
    if (line.trim()) out.push(line.length > 200 ? line.slice(0, 199) + '…' : line);
  }
  return out.slice(-n);
}

// ---------- the digest of a conversation ----------

/**
 * From Messages entries (chat.chatEntries shape): the last user message, the agent's last answer (its first line and
 * whether it asks the user something), the last tool, and the number of entries.
 */
export function digest(entries = []) {
  let lastUser = null;
  let lastAgentText = null;
  let lastTool = null;
  for (let i = entries.length - 1; i >= 0 && (lastUser == null || lastAgentText == null || !lastTool); i--) {
    const e = entries[i];
    if (!e) continue;
    if (e.role === 'user' && lastUser == null && String(e.text || '').trim()) lastUser = oneLine(e.text, 300);
    else if (e.role === 'assistant' && lastAgentText == null && String(e.text || '').trim()) lastAgentText = String(e.text);
    else if (e.type === 'tool' && !lastTool) lastTool = { name: String(e.name || 'tool'), summary: oneLine(e.summary || '', 160), ok: e.ok ?? null };
  }
  // the answer counts only when it came after the last user message (an older one is not "the last answer")
  let lu = -1;
  let la = -1;
  for (let i = entries.length - 1; i >= 0; i--) {
    if (lu < 0 && entries[i]?.role === 'user') lu = i;
    if (la < 0 && entries[i]?.role === 'assistant') la = i;
  }
  const answered = la > lu;
  return {
    lastUser,
    lastAgent: lastAgentText ? firstLine(lastAgentText) : null,
    lastAgentAsks: answered && lastAgentText ? asksUser(lastAgentText) : false,
    lastAgentEnd: lastAgentText ? lastLine(lastAgentText) : null, // where a question to the user usually is
    lastTool,
    count: entries.length,
  };
}

/** What a request of src/approve.js asks, in a line. */
function approvalText(a) {
  if (!a) return '';
  if (a.kind === 'question') return oneLine(a.questions?.[0]?.question || a.title || 'A question', 200);
  return oneLine(`${a.tool || a.title || 'tool'}${a.detail ? `: ${a.detail}` : ''}`, 200);
}
const hermesQuestion = (q) => oneLine(q?.questions?.[0]?.question || q?.questions?.question || (typeof q?.questions === 'string' ? q.questions : '') || 'A question', 200);

// ---------- what a terminal host knows about one PTY ----------

/**
 * The data of one live / sleeping terminal for the catch-up, read where the PTY lives (host = termHost of
 * src/terminal.js): its Messages entries (Claude / Hermes / Antigravity transcript), open approvals / question and,
 * for a shell (or an agent whose conversation cannot be read), the last lines of its screen. Read-only: no attach, no
 * watch – a sleeping session stays asleep.
 */
export async function termDetail(host, id) {
  const m = typeof id === 'string' ? host?.terms?.meta(id) : null;
  if (!m) return { ok: false, id, error: 'this session has ended' };
  const agent = m.agent || host.terms.info(id)?.agent || 'claude';
  const screen = () => screenLines(host.terms.tail?.(id) || '', 8);
  if (agent === 'shell') return { ok: true, id, agent, source: 'screen', screen: screen() };
  let r = null;
  try {
    r = await host.messagesOf(id, 0);
  } catch {}
  const entries = Array.isArray(r?.entries) ? r.entries.slice(-ENTRIES_KEPT) : [];
  const text = !r?.ok || r.source === 'text' || r.source === 'none' || !entries.length;
  return {
    ok: true,
    id,
    agent,
    source: r?.source || 'none',
    entries,
    approvals: Array.isArray(r?.approvals) ? r.approvals : [],
    approvalKey: r?.approvalKey || null,
    question: r?.question || null,
    agyWaiting: !!r?.waiting,
    ...(text ? { screen: screen() } : {}),
  };
}
/** Several PTYs at once (the serve's socket request pty:catchup, the desktop app's own terminals). */
export async function termDetails(host, ids) {
  const list = (Array.isArray(ids) ? ids : []).filter((x) => typeof x === 'string').slice(0, 100);
  return Promise.all(list.map((id) => termDetail(host, id).catch((e) => ({ ok: false, id, error: e?.message || 'failed' }))));
}

// ---------- the view ----------

const STATE_TEXT = { working: 'working', waiting: 'waits for you', idle: 'idle', open: 'idle', sleeping: 'asleep', detached: 'no terminal', elsewhere: 'in another window' }; // 146
const stateWord = (s) => (s === 'open' ? 'idle' : s);
const seen = new Map(); // item id → { state, at } – since when a state without its own time (working) holds

/**
 * Since when the state holds: the data's own time; else the moment this process saw the state change; else null
 * (first look at a working session – nobody knows when its turn began; the page shows no time then).
 */
function sinceOf(id, state, own, now) {
  const prev = seen.get(id);
  let at = own || null;
  if (!at) at = !prev ? null : prev.state === state ? prev.at : now;
  seen.set(id, { state, at });
  if (seen.size > 500) seen.delete(seen.keys().next().value);
  return at;
}

const agoText = (d) => {
  const m = Math.max(0, Math.round(d / 60_000));
  if (m < 1) return 'a moment';
  if (m < 60) return `${m} min`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h} h`;
  return `${Math.round(h / 24)} days`;
};

/** The line above the cards: "2 working, 1 waits for you, 1 idle since 2 h". */
export function catchupLine(items, now = Date.now()) {
  if (!items.length) return 'No active sessions';
  const by = (s) => items.filter((i) => i.state === s);
  const parts = [];
  const w = by('working').length;
  if (w) parts.push(`${w} working`);
  const q = by('waiting').length;
  if (q) parts.push(`${q} ${q === 1 ? 'waits' : 'wait'} for you`);
  const idle = by('idle');
  if (idle.length) {
    const oldest = Math.min(...idle.map((i) => ms(i.since) || now));
    parts.push(`${idle.length} idle${idle.length === 1 && now - oldest >= 60_000 ? ` since ${agoText(now - oldest)}` : ''}`);
  }
  const zz = by('sleeping').length;
  if (zz) parts.push(`${zz} asleep`);
  return parts.join(', ');
}

/** A sentence or two from the data alone – shown at once and when the model fails. */
function briefOf(it) {
  const p = [];
  if (it.waitingFor) {
    const k = it.waitingFor.kind;
    p.push(k === 'approval' ? `Waits for your approval: ${it.waitingFor.text}` : k === 'question' ? `Asks you: ${it.waitingFor.text}` : k === 'input' ? `Waits for your input${it.waitingFor.text ? `: ${it.waitingFor.text}` : ''}` : k === 'unseen' ? `Finished its turn: ${it.waitingFor.text || it.lastAgent || ''}` : `Waits for your reply: ${it.waitingFor.text || it.lastAgent || ''}`);
  }
  if (it.screen?.length) p.push(`Screen: ${it.screen.at(-1)}`);
  else {
    if (it.lastAgent && !(it.waitingFor?.kind === 'reply' && !it.waitingFor.text)) p.push(it.lastAgent);
    if (it.state === 'working' && it.lastTool) p.push(`Now: ${it.lastTool.name}${it.lastTool.summary ? ` ${it.lastTool.summary}` : ''}`);
    if (!p.length && it.lastUser) p.push(`You asked: ${it.lastUser}`);
  }
  return oneLine(p.join(' · '), 400) || null;
}

/** The model's input for one session (null: nothing to summarize, or a shell – its screen never goes to a model). */
function aiInput(it, entries) {
  if (it.agent === 'shell' || !entries.length) return null;
  const lines = [];
  for (const e of entries.slice(-AI_ENTRIES)) {
    if (e.role === 'user') lines.push(`USER: ${oneLine(e.text, 700)}`);
    else if (e.role === 'assistant') lines.push(`AGENT: ${String(e.text || '').trim().slice(0, 1200)}`);
    else if (e.type === 'tool') lines.push(`TOOL ${e.name}${e.summary ? ` ${oneLine(e.summary, 200)}` : ''}${e.ok === false ? ' (failed)' : ''}`);
    else if (e.type === 'result' && !e.ok) lines.push(`TURN FAILED: ${oneLine(e.error || '', 200)}`);
  }
  if (!lines.length) return null;
  const head = [`Project: ${it.project}`, `Agent: ${it.agent}`, `Session: ${it.title}`, it.waitingFor ? `Waiting for the user: ${it.waitingFor.kind}${it.waitingFor.text ? ` – ${it.waitingFor.text}` : ''}` : null].filter(Boolean);
  let body = lines.join('\n');
  if (body.length > AI_INPUT_MAX) body = '…\n' + body.slice(-AI_INPUT_MAX);
  return `${head.join('\n')}\n\nCONVERSATION (latest last):\n${body}\n`;
}
const sigOf = (input) => crypto.createHash('sha1').update(input).digest('hex').slice(0, 16);

/**
 * Builds the catch-up. deps:
 *   hub · liveTerms (the rows Active is built from: terminal.js list() of this process, + the serve's in the app) ·
 *   detail(ids) → Promise<[termDetail…]> for the terminals (local host / the serve's socket; a missing one: plain row) ·
 *   opts (activeView's: openChats) · now
 * → { view, inputs } (inputs: item id → { sig, input, dir } for catchupAi; never sent to a page).
 */
export async function buildCatchup({ hub, liveTerms = [], detail = null, opts = {}, now = new Date() }) {
  const t = now.getTime();
  const act = activeView(hub, liveTerms, now, opts).active;
  const rows = new Map(liveTerms.map((x) => [x.id, x]));
  const termIds = act.filter((a) => a.type === 'term').map((a) => a.pty);
  let details = [];
  if (termIds.length && detail) {
    try {
      details = (await detail(termIds)) || [];
    } catch {}
  }
  const byId = new Map(details.filter((d) => d?.ok).map((d) => [d.id, d]));
  const items = [];
  const inputs = new Map();
  for (const a of act) {
    const id = a.type === 'term' ? a.pty : `${a.type}:${a.runId}`;
    const it = { id, type: a.type, dir: a.dir, project: a.project, agent: a.agent || 'claude', title: a.title, runId: a.runId || null, ...(a.pty ? { pty: a.pty } : {}), state: stateWord(a.state), stateText: STATE_TEXT[a.state] || a.state };
    let entries = [];
    let own = 0; // since when the state holds, when the data knows it
    let waitingFor = null;
    if (a.type === 'term') {
      const x = rows.get(a.pty) || {};
      const d = byId.get(a.pty);
      entries = d?.entries || [];
      if (d?.screen?.length) it.screen = d.screen;
      const asks = d?.approvals?.length ? d.approvals : [];
      if (asks.length) waitingFor = { kind: asks[0].kind === 'question' ? 'question' : 'approval', text: approvalText(asks[0]), count: asks.length, approvalKey: d.approvalKey || x.approvalKey || null, requests: asks.map((r) => r.id) };
      else if (d?.question || x.question) waitingFor = { kind: 'question', text: hermesQuestion(d?.question || x.question) };
      else if (d?.agyWaiting) waitingFor = { kind: 'approval', text: 'an answer in its terminal (a permission or a choice)' };
      // a finished turn nobody has seen – Active shows it as waiting; it asks something (reply) or only reports (unseen)
      else if (x.waiting) waitingFor = { kind: x.waiting.asks ? 'reply' : 'unseen', text: oneLine(x.waiting.text || '', 200) || null };
      own = ms(x.waiting?.since) || ms(asks[0]?.at) || (it.state !== 'working' ? ms(x.lastAt) || ms(a.lastAt) : 0);
    } else if (a.type === 'chat') {
      const ev = chatEvents(a.dir, a.runId, 0);
      if (ev?.ok) {
        entries = ev.entries;
        if (ev.approvals?.length) waitingFor = { kind: ev.approvals[0].kind === 'question' ? 'question' : 'approval', text: approvalText(ev.approvals[0]), count: ev.approvals.length, chatId: a.runId, requests: ev.approvals.map((r) => r.id) };
      }
      own = it.state !== 'working' ? ms(a.lastAt) : 0;
    } else if (a.type === 'run') {
      try {
        entries = chatEntries(readStream(a.dir, a.runId).events || []);
      } catch {}
      if (a.state === 'waiting') waitingFor = { kind: 'input', text: null, runId: a.runId };
      own = ms(a.startedAt);
    }
    // an approval / a question the data knows of (fresher than Active's row) – the session waits for you
    if ((waitingFor?.kind === 'approval' || waitingFor?.kind === 'question') && it.state !== 'waiting') Object.assign(it, { state: 'waiting', stateText: STATE_TEXT.waiting });
    if (waitingFor?.kind === 'unseen' && it.state === 'waiting') it.stateText = 'finished – not seen yet';
    const g = digest(entries);
    if (!waitingFor && g.lastAgentAsks && it.state !== 'working') waitingFor = { kind: 'reply', text: g.lastAgentEnd };
    Object.assign(it, { lastUser: g.lastUser, lastAgent: g.lastAgent, lastTool: g.lastTool, waitingFor });
    const since = sinceOf(id, it.state, own, t);
    it.since = iso(since);
    it.startedAt = a.startedAt || null;
    if ((it.state === 'idle' || it.state === 'sleeping') && since && t - since > SUGGEST_END_MS) it.suggestEnd = true;
    it.brief = briefOf(it);
    const input = aiInput(it, entries);
    if (input) {
      const sig = sigOf(input);
      inputs.set(id, { sig, input, dir: a.dir });
      it.ai = aiView(id, sig);
    } else it.ai = { state: 'none' };
    items.push(it);
  }
  // waiting first, then working, idle, asleep; newest first inside a group (Active's own order)
  const rank = { waiting: 0, working: 1, idle: 2, sleeping: 3 };
  items.sort((x, y) => (rank[x.state] ?? 4) - (rank[y.state] ?? 4));
  const counts = { working: 0, waiting: 0, idle: 0, sleeping: 0 };
  for (const i of items) if (i.state in counts) counts[i.state]++;
  return { view: { ok: true, now: now.toISOString(), line: catchupLine(items, t), counts, items }, inputs };
}

export async function catchupView(deps) {
  return (await buildCatchup(deps)).view;
}

// ---------- the model summary (on request) ----------

export const CATCHUP_SYSTEM = `You help a developer who runs several coding-agent sessions (Claude Code, Hermes Agent, Antigravity) at once and lost track of them. You get the end of one session's conversation.
Write 2–3 short sentences: what the agent is working on, what it did or found last, and whether it now waits for the user and for what. Concrete (files, commands, results), no preamble, no lists, no markdown.
Write in the language the user used in the conversation; if unsure, English.`;

const cache = new Map(); // item id → { sig, state: 'running'|'ready'|'failed', text, error, at }
const queue = [];
let running = 0;

function aiView(id, sig) {
  const c = cache.get(id);
  if (!c) return { state: 'none', sig };
  if (c.sig === sig) return { state: c.state, sig, ...(c.text ? { text: c.text } : {}), ...(c.error ? { error: c.error } : {}), ...(c.at ? { at: c.at } : {}) };
  // the session moved on: the old text is shown as stale until it is asked again
  return { state: 'stale', sig, ...(c.text ? { text: c.text, at: c.at } : {}) };
}

function pump(command, model) {
  while (running < MAX_PARALLEL && queue.length) {
    const job = queue.shift();
    running++;
    runModel(job.input, job.dir, { command, model }).then(
      (text) => finish(job, { state: 'ready', text }),
      (e) => finish(job, { state: 'failed', error: oneLine(e?.message || 'the model failed', 300) }),
    );
  }
  function finish(job, r) {
    running--;
    const c = cache.get(job.id);
    if (c && c.sig === job.sig) Object.assign(c, r, { at: new Date().toISOString() }, r.state === 'failed' ? {} : { error: undefined });
    try {
      job.onDone?.();
    } catch {}
    pump(command, model);
  }
}

/** One claude -p call (haiku, no tools, no session saved – like journal.js), killed after AI_TIMEOUT_MS. → text */
function runModel(input, cwd, { command, model }) {
  return new Promise((resolve, reject) => {
    if (!commandExists(command)) return reject(new Error(`Claude Code ("${commandParts(command)[0]}") was not found – the summary is written by Claude Code`));
    const [bin, ...pre] = commandParts(command);
    const args = [...pre, '-p', '--output-format', 'json', '--no-session-persistence', '--safe-mode', '--strict-mcp-config', '--max-budget-usd', '0.05', '--model', model, '--system-prompt', CATCHUP_SYSTEM, '--tools', ''];
    let child;
    try {
      child = spawn(bin, args, { cwd, stdio: ['pipe', 'pipe', 'pipe'], env: cleanAgentEnv(process.env, { DOMEK_CATCHUP: '1' }) });
    } catch (e) {
      return reject(e);
    }
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {}
      reject(new Error('the model did not answer in time'));
    }, aiTimeoutMs());
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      let res = null;
      try {
        res = JSON.parse(out.trim().split('\n').filter(Boolean).at(-1) || 'null');
      } catch {}
      const text = typeof res?.result === 'string' ? res.result.trim() : '';
      if (code === 0 && res && !res.is_error && text) return resolve(oneLine(text, 900));
      reject(new Error(oneLine(res?.result || err || `the model exited with code ${code}`, 300)));
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}
const aiTimeoutMs = () => {
  const v = Number(envVar('CATCHUP_TIMEOUT_MS'));
  return Number.isFinite(v) && v > 0 ? v : AI_TIMEOUT_MS;
};

/**
 * "Summarize" on the catch-up panel: starts the model for the given items (ids of the current catchupView; others are
 * ignored, at most MAX_IDS) whose summary is missing or out of date; at most MAX_PARALLEL at once, the rest queued.
 * Returns at once – the page polls catchup() (each item's ai: { state: none|running|ready|failed|stale, text, error }).
 * opts: command (default: the global claude command), model (haiku), onDone (called after each answer – a change event).
 * → { ok, ai: { id: aiView } }
 */
export function startCatchupAi(built, ids, { command = defaultCommand(), model = 'haiku', onDone = null } = {}) {
  const want = (Array.isArray(ids) ? ids : []).filter((x) => typeof x === 'string').slice(0, MAX_IDS);
  const out = {};
  for (const id of want) {
    const inp = built.inputs.get(id);
    if (!inp) {
      out[id] = { state: 'none' };
      continue;
    }
    const c = cache.get(id);
    if (!c || c.sig !== inp.sig || c.state === 'failed') {
      cache.set(id, { sig: inp.sig, state: 'running', text: c?.sig === inp.sig ? c.text : undefined, at: null });
      if (cache.size > 300) cache.delete(cache.keys().next().value);
      queue.push({ id, sig: inp.sig, input: inp.input, dir: inp.dir, onDone });
    }
    out[id] = aiView(id, inp.sig);
  }
  pump(command, model);
  return { ok: true, ai: out };
}

/** Tests: forget the cache, the queue and the state times. */
export function _resetCatchup() {
  cache.clear();
  queue.length = 0;
  seen.clear();
}
