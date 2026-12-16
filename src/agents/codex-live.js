// OpenAI Codex CLI (`codex`) – its own session files ("rollouts") read for live sessions, Messages and the history
// (187 e2). NOT checked against an installed codex – the format is from the source of github.com/openai/codex (main
// @ ef5c0178, release rust-v0.177.4, 2026-12-12):
//  - where: $CODEX_HOME/sessions/YYYY/MM/DD/rollout-<local time YYYY-MM-DDThh-mm-ss>-<thread id>.jsonl
//    (rollout/src/recorder.rs precompute_new_rollout_path, rollout_file_name.rs; the folders are LOCAL dates); a
//    reverted thread: …-<thread id>_<rollout id>.jsonl; older than 7 days: compressed to .jsonl.zst
//    (rollout/src/compression.rs); archived ones in $CODEX_HOME/archived_sessions/ (flat).
//  - a line: {"timestamp", "ordinal"?, "type", "payload"} (history/src/lib.rs RolloutLine). The first line is
//    "session_meta" {id (= the file's uuid = `codex resume <id>` = exec's thread.started thread_id), timestamp, cwd,
//    originator, cli_version, source ("cli" | "exec" | …), forked_from_id?, parent_thread_id?, history_mode,
//    history_base?}.
//  - the conversation: "response_item" lines, written in both history modes (rollout/src/policy.rs
//    should_persist_response_item): message {role user|assistant|developer, content [{type input_text|output_text,
//    text}]}, reasoning, function_call {name, arguments (JSON text), call_id}, function_call_output {call_id, output},
//    custom_tool_call {name, input, call_id} (apply_patch), custom_tool_call_output, local_shell_call {action},
//    web_search_call. Context codex injects is a user message too: "# AGENTS.md instructions for …",
//    <environment_context>, <user_instructions>, <user_shell_command>, <turn_aborted>… (core/src/context/).
//  - turns: "event_msg" task_started (alias turn_started) / task_complete {last_agent_message} (alias turn_complete) /
//    turn_aborted – persisted in both modes; token_count {info: {total_token_usage}}; "turn_context" {model, effort}.
//    The legacy user_message / agent_message events are not written by new (paginated) threads – not relied on.
//  - a fork (`codex fork <id>`, /fork): a new thread id, session_meta.forked_from_id; a legacy fork copies the
//    history, a paginated one may only point at it (history_base {thread_id, end_byte_offset}) – followed below.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { codexHome } from './meta.js';
import { codexTokens } from '../core/store-io.js';
import { chatEntries } from '../sessions/chat-entries.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isCodexThreadId = (id) => typeof id === 'string' && UUID.test(id);
const FILE_RE = /^rollout-.+-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:_[\w-]+)?\.jsonl(\.zst)?$/i;
/** a turn "in progress" whose file has not changed for this long is stale (codex was stopped mid-turn). */
export const CODEX_STALE_MS = 10 * 60_000;
export const CODEX_WAITING_NOTE = 'Codex may wait for an approval in its terminal (a command, an edit) – open Terminal to answer it.';

const sessionsDir = (home = codexHome()) => path.join(home, 'sessions');
const pad = (n) => String(n).padStart(2, '0');
const dayDir = (home, d) => path.join(sessionsDir(home), String(d.getFullYear()), pad(d.getMonth() + 1), pad(d.getDate()));
const listDir = (d) => {
  try {
    return fs.readdirSync(d);
  } catch {
    return [];
  }
};

/** A rollout file's text (.zst: Node's zstd, ≥ 22.15 – else null). */
export function readRolloutText(file) {
  try {
    const buf = fs.readFileSync(file);
    if (!file.endsWith('.zst')) return buf.toString('utf8');
    return typeof zlib.zstdDecompressSync === 'function' ? zlib.zstdDecompressSync(buf).toString('utf8') : null;
  } catch {
    return null;
  }
}

/** The lines of a rollout (bad lines skipped). */
export function parseRolloutLines(text) {
  const out = [];
  for (const line of String(text || '').split('\n')) {
    if (!line.trim()) continue;
    try {
      const o = JSON.parse(line);
      if (o && typeof o === 'object') out.push(o);
    } catch {}
  }
  return out;
}

/** session_meta of a rollout file (its first line; only the first 256 KB are read) or null. */
export function rolloutMeta(file) {
  let text = '';
  try {
    if (file.endsWith('.zst')) text = readRolloutText(file) || '';
    else {
      const fd = fs.openSync(file, 'r');
      try {
        const buf = Buffer.alloc(Math.min(fs.fstatSync(fd).size, 256 * 1024));
        fs.readSync(fd, buf, 0, buf.length, 0);
        text = buf.toString('utf8');
      } finally {
        fs.closeSync(fd);
      }
    }
  } catch {
    return null;
  }
  const nl = text.indexOf('\n');
  try {
    const o = JSON.parse(nl >= 0 ? text.slice(0, nl) : text);
    return o?.type === 'session_meta' && o.payload && typeof o.payload === 'object' ? o.payload : null;
  } catch {
    return null;
  }
}

// thread id → its file (the newest of them), found once per minute at most per id
const byId = new Map();
/** The rollout file of a thread id ($CODEX_HOME/sessions/**, archived_sessions/) or null. */
export function findRollout(id, home = codexHome()) {
  if (!isCodexThreadId(id)) return null;
  const key = `${home}\n${id.toLowerCase()}`;
  const c = byId.get(key);
  if (c?.file && fs.existsSync(c.file)) return c.file;
  if (c && !c.file && Date.now() - c.at < 2000) return null;
  let best = null;
  const look = (dir) => {
    for (const n of listDir(dir)) {
      const m = FILE_RE.exec(n);
      if (!m || m[1].toLowerCase() !== id.toLowerCase()) continue;
      const f = path.join(dir, n);
      let mt = 0;
      try {
        mt = fs.statSync(f).mtimeMs;
      } catch {}
      if (!best || mt > best.mt) best = { f, mt };
    }
  };
  // newest days first – a live / recent thread is found in the first folders
  for (const y of listDir(sessionsDir(home)).filter((x) => /^\d{4}$/.test(x)).sort().reverse()) {
    for (const m of listDir(path.join(sessionsDir(home), y)).filter((x) => /^\d\d$/.test(x)).sort().reverse()) {
      for (const d of listDir(path.join(sessionsDir(home), y, m)).filter((x) => /^\d\d$/.test(x)).sort().reverse()) look(path.join(sessionsDir(home), y, m, d));
      if (best) break;
    }
    if (best) break;
  }
  if (!best) look(path.join(home, 'archived_sessions'));
  if (byId.size > 500) byId.clear();
  byId.set(key, { file: best?.f || null, at: Date.now() });
  return best?.f || null;
}

const realOr = (p) => {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(String(p || ''));
  }
};
/** An interactive thread of codex (not `codex exec` – automations –, not a sub-agent's thread). */
const interactive = (meta) => {
  if (!meta || !isCodexThreadId(meta.id)) return false;
  if (meta.parent_thread_id || meta.agent_path || meta.agent_role) return false;
  const src = meta.source;
  return !(src === 'exec' || src === 'mcp' || (src && typeof src === 'object'));
};

/**
 * the interactive Codex threads started in a folder since a moment: [{ id, file, startedMs }] oldest first. Only the
 * day folders from a day before that moment are looked at (their names are local dates); a file not changed since
 * then is skipped without being opened.
 */
export function codexThreadsSince(cwd, fromMs, home = codexHome()) {
  const want = realOr(cwd);
  const out = [];
  const now = Date.now();
  const days = new Set();
  for (let t = Math.max(fromMs, now - 40 * 86400_000) - 86400_000; t < now + 86400_000; t += 6 * 3600_000) days.add(dayDir(home, new Date(t)));
  for (const dir of days) {
    for (const n of listDir(dir)) {
      if (!FILE_RE.test(n) || n.endsWith('.zst')) continue;
      const f = path.join(dir, n);
      try {
        if (fs.statSync(f).mtimeMs < fromMs - 5000) continue;
      } catch {
        continue;
      }
      const meta = rolloutMeta(f);
      const started = Date.parse(meta?.timestamp);
      if (!interactive(meta) || !(started >= fromMs - 5000) || realOr(meta.cwd) !== want) continue;
      out.push({ id: meta.id, file: f, startedMs: started });
    }
  }
  return out.sort((a, b) => a.startedMs - b.startedMs);
}

// ---------- the conversation ----------

const INJECTED = /^\s*(# AGENTS\.md instructions for |<(environment_context|user_instructions|user_shell_command|turn_aborted|apps_instructions|skills_instructions|collaboration_mode|subagent_notification|INSTRUCTIONS)\b)/;
const textOf = (content, kinds) =>
  (Array.isArray(content) ? content : typeof content === 'string' ? [{ type: kinds[0], text: content }] : [])
    .filter((c) => c && kinds.includes(c.type) && typeof c.text === 'string')
    .map((c) => c.text)
    .join('\n')
    .trim();
/** What the user typed, from a user message codex keeps ('' for context codex injected: AGENTS.md, environment…). */
export function codexUserText(content) {
  const t = textOf(content, ['input_text', 'text']);
  return t && !INJECTED.test(t) ? t : '';
}
const parseJson = (s) => {
  if (typeof s !== 'string') return s && typeof s === 'object' ? s : {};
  try {
    const v = JSON.parse(s);
    return v && typeof v === 'object' ? v : { value: v };
  } catch {
    return { value: s };
  }
};
const cmdText = (c) => (Array.isArray(c) ? c.map(String).join(' ') : typeof c === 'string' ? c : '');
/** a shell call's command without codex's `bash -lc` wrapper. */
const unwrap = (c) => {
  if (Array.isArray(c) && c.length === 3 && /(^|\/)(ba|z)?sh$/.test(String(c[0])) && /^-l?c$/.test(String(c[1]))) return String(c[2]);
  return cmdText(c);
};
const SHELL_TOOLS = new Set(['shell', 'container.exec', 'exec_command', 'shell_command', 'local_shell', 'unified_exec']);
/** a tool call's input in the keys transcript.js toolArg looks at first (command, file_path, query…). */
function toolInput(name, args) {
  const a = parseJson(args);
  if (SHELL_TOOLS.has(name)) return { command: unwrap(a.command ?? a.cmd ?? a.value), ...(a.workdir ? { cwd: a.workdir } : {}) };
  return a;
}
/** apply_patch's input → the files it touches. */
function patchInput(input) {
  const s = String(input ?? '');
  const files = [...s.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)].map((m) => m[1].trim());
  return { ...(files[0] ? { file_path: files[0] } : {}), ...(files.length > 1 ? { files } : {}), patch: s.slice(0, 4000) };
}
/** a tool output (a string, codex's {"output", "metadata":{exit_code}} JSON, or content items) → { text, error }. */
function outputOf(o) {
  if (Array.isArray(o)) return { text: textOf(o, ['input_text', 'output_text', 'text']), error: false };
  if (o && typeof o === 'object') return outputOf(o.content ?? o.output ?? JSON.stringify(o));
  const s = String(o ?? '');
  try {
    const j = JSON.parse(s);
    if (j && typeof j === 'object' && 'output' in j) return { text: String(j.output ?? ''), error: Number(j.metadata?.exit_code) > 0 };
  } catch {}
  const m = /^Exit code: (\d+)/m.exec(s);
  return { text: s, error: !!m && Number(m[1]) > 0 };
}

/**
 * rollout lines → { events (the Claude stream-json shape chatEntries / the transcript view read), prompts, model,
 * tokens, turn: { state: none|working|done, text } , meta }. Calls without an output stay open (running).
 */
export function fromCodexRollout(lines) {
  const events = [];
  const prompts = [];
  let model = null;
  let tokens = null;
  let meta = null;
  let turn = { state: 'none', text: '' };
  let lastText = '';
  let open = 0; // calls without an output
  const seen = new Set();
  for (const l of Array.isArray(lines) ? lines : []) {
    const p = l?.payload && typeof l.payload === 'object' ? l.payload : null;
    if (!p) continue;
    if (l.type === 'session_meta') {
      meta ||= p;
      continue;
    }
    if (l.type === 'turn_context') {
      if (typeof p.model === 'string' && p.model) model = p.model;
      continue;
    }
    if (l.type === 'event_msg') {
      if (p.type === 'task_started' || p.type === 'turn_started') turn = { state: 'working', text: '' };
      else if (p.type === 'task_complete' || p.type === 'turn_complete') turn = { state: 'done', text: typeof p.last_agent_message === 'string' ? p.last_agent_message : lastText };
      else if (p.type === 'turn_aborted') turn = { state: 'done', text: '', aborted: true };
      else if (p.type === 'token_count' && p.info?.total_token_usage) tokens = codexTokens(p.info.total_token_usage) || tokens;
      continue;
    }
    if (l.type !== 'response_item') continue;
    if (p.type === 'message') {
      if (p.role === 'user') {
        const t = codexUserText(p.content);
        if (!t) continue;
        prompts.push(t);
        events.push({ type: 'user', ccsPrompt: true, message: { content: [{ type: 'text', text: t }] } });
        if (turn.state !== 'working') turn = { state: 'working', text: '', implied: true };
      } else if (p.role === 'assistant') {
        const t = textOf(p.content, ['output_text', 'text']);
        if (!t) continue;
        lastText = t;
        events.push({ type: 'assistant', ...(model ? { model } : {}), message: { content: [{ type: 'text', text: t }] } });
        if (turn.implied && !open) turn = { state: 'done', text: t, implied: true };
      }
      continue;
    }
    const call = (id, name, input, mark = {}) => {
      const tid = String(id || `c${events.length}`);
      if (seen.has(tid)) return;
      seen.add(tid);
      open++;
      events.push({ type: 'assistant', ...(model ? { model } : {}), message: { content: [{ type: 'tool_use', id: tid, name, input, ...mark }] } });
      if (turn.implied) turn = { state: 'working', text: '', implied: true };
    };
    const result = (id, o) => {
      const r = outputOf(o);
      open = Math.max(0, open - 1);
      events.push({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: String(id || ''), content: r.text.slice(0, 20_000), is_error: r.error }] } });
    };
    if (p.type === 'function_call') {
      const name = String(p.name || 'tool');
      call(p.call_id, name, toolInput(name, p.arguments), SHELL_TOOLS.has(name) ? { ccsShell: true } : {});
    } else if (p.type === 'local_shell_call') call(p.call_id || p.id, 'shell', { command: unwrap(p.action?.command) }, { ccsShell: true });
    else if (p.type === 'custom_tool_call') {
      const name = String(p.name || 'tool');
      call(p.call_id, name, name === 'apply_patch' ? patchInput(p.input) : parseJson(p.input));
    } else if (p.type === 'function_call_output' || p.type === 'custom_tool_call_output') result(p.call_id, p.output);
    else if (p.type === 'web_search_call') {
      const id = p.id || `w${events.length}`;
      call(id, 'web_search', { query: String(p.action?.query || p.action?.queries?.[0] || '') });
      result(id, '');
    }
  }
  if (turn.implied) delete turn.implied;
  return { events, prompts, model, tokens, turn, meta };
}

/** history_base of a paginated fork: the parent's lines up to the byte where it was forked (not verified live). */
function baseLines(meta, home, depth = 0) {
  const b = meta?.history_base;
  if (!b || depth > 4 || !isCodexThreadId(b.thread_id)) return [];
  const f = findRollout(b.thread_id, home);
  const text = f ? readRolloutText(f) : null;
  if (!text) return [];
  const end = Number(b.end_byte_offset);
  const cut = Number.isFinite(end) && end > 0 ? Buffer.from(text, 'utf8').subarray(0, end).toString('utf8') : text;
  const lines = parseRolloutLines(cut);
  const parentMeta = lines.find((x) => x.type === 'session_meta')?.payload;
  return [...baseLines(parentMeta, home, depth + 1), ...lines.filter((x) => x.type !== 'session_meta')];
}

/** A whole thread, for the history when a session ends / an external view: { events, prompts, model, tokens, turn, meta, sessionId } or null. */
export function readCodexThread(id, home = codexHome()) {
  const f = findRollout(id, home);
  const text = f ? readRolloutText(f) : null;
  if (text == null) return null;
  const lines = parseRolloutLines(text);
  const meta = lines.find((x) => x.type === 'session_meta')?.payload || null;
  const t = fromCodexRollout([...baseLines(meta, home), ...lines]);
  return { ...t, meta: meta || t.meta, sessionId: id, file: f };
}

/** The first user message of a thread (a live title), or ''. */
const firstPrompts = new Map();
export function codexFirstPrompt(id, home = codexHome()) {
  const f = findRollout(id, home);
  if (!f) return '';
  if (firstPrompts.has(f)) return firstPrompts.get(f);
  const t = readCodexThread(id, home);
  const p = t?.prompts?.[0] || '';
  if (p) {
    if (firstPrompts.size > 500) firstPrompts.clear();
    firstPrompts.set(f, p);
  }
  return p;
}

// ---------- a live PTY ----------

// thread ids a live terminal of this process follows – a second codex in the same folder never takes the first's
const claimed = new Map(); // thread id → info
/**
 * Which thread a live codex PTY runs: its own (resumed / known) id, else the first interactive thread started in its
 * folder since the terminal started (info.codexSince) that no other terminal follows. Sets info.sessionId; onFound(id)
 * once it is found. A /new inside codex (another thread) is not followed – two codex in one folder could swap.
 */
export function liveCodexThread(info, { onFound, home = codexHome() } = {}) {
  if (!info) return null;
  onFound ||= info.onConversation;
  if (info.sessionId) {
    if (!claimed.has(info.sessionId)) claimed.set(info.sessionId, info);
    return info.sessionId;
  }
  const since = Number(info.codexSince) || 0;
  // a thread starts with its first prompt: one nothing was typed into has none – the new one is another terminal's (223)
  if (!since || !info.cwd || info.codexUnused) return null;
  // looked for again at most every second
  if (info.codexLookAt && Date.now() - info.codexLookAt < 1000) return null;
  info.codexLookAt = Date.now();
  for (const [id, other] of claimed) if (other.ended) claimed.delete(id);
  const t = codexThreadsSince(info.cwd, since, home).find((x) => !claimed.has(x.id) || claimed.get(x.id) === info);
  if (!t) return null;
  claimed.set(t.id, info);
  info.sessionId = t.id;
  try {
    onFound?.(t.id);
  } catch {}
  return t.id;
}
/** a terminal ended – its thread may be followed by another one later. */
export function releaseCodexThread(info) {
  if (info) info.ended = true;
  for (const [id, other] of claimed) if (other === info) claimed.delete(id);
}

/** the live thread of a codex PTY, parsed (cached on info.codexCache, re-read only when its file changed). */
function loadCodex(info, opts = {}) {
  const id = liveCodexThread(info, opts);
  if (!id) return null;
  const c = (info.codexCache ||= { id: null });
  const f = findRollout(id, opts.home);
  let key = '';
  let mtime = 0;
  try {
    const st = fs.statSync(f);
    key = `${st.size}:${st.mtimeMs}`;
    mtime = st.mtimeMs;
  } catch {}
  if (c.id !== id) {
    // a thread it resumed starts from its state when the terminal started; a new one from nothing
    const fresh = info.codexResumeId !== undefined && info.codexResumeId !== id;
    Object.assign(c, { id, key: '', mtime: 0, entries: [], turn: { state: 'none', text: '' }, model: null, tokens: null, firstKey: fresh ? '' : null });
  }
  if (key && key !== c.key) {
    const t = readCodexThread(id, opts.home);
    if (t) Object.assign(c, { entries: chatEntries(t.events), turn: t.turn, model: t.model, tokens: t.tokens, key, mtime });
  }
  if (c.firstKey === null) c.firstKey = c.key;
  return c;
}

/** the live state of a codex PTY – { busy, turn, moved, sig, model } or null (no thread yet). */
export function codexLiveTurn(info, { now = Date.now(), home } = {}) {
  const c = info ? loadCodex(info, { home }) : null;
  if (!c) return null;
  const moved = c.key !== c.firstKey;
  return { busy: moved && c.turn.state === 'working' && now - c.mtime < CODEX_STALE_MS, turn: c.turn, moved, sig: c.key, model: c.model };
}

/** The Messages answer for a live codex PTY – the shape of chat.sessionMessages (source 'codex'). */
export function codexSessionMessages(info, since = 0, opts = {}) {
  const c = loadCodex(info, opts);
  if (!c) return { ok: true, source: 'none', reason: 'Codex writes its session file with your first message – write it here or in the terminal' };
  const all = c.entries;
  let next = all.length;
  for (let i = all.length - 1; i >= 0; i--) {
    if (all[i].role === 'user') {
      next = i;
      break;
    }
  }
  const from = Math.max(0, Math.min(Number(since) || 0, all.length));
  const moved = c.key !== c.firstKey;
  const working = moved && c.turn.state === 'working' && Date.now() - c.mtime < CODEX_STALE_MS;
  return { ok: true, source: 'codex', found: !!c.key, sessionId: c.id, from, entries: all.slice(from), next, total: all.length, working, waiting: false, bg: [], ...(c.model ? { model: c.model, modelId: c.model } : {}) };
}

/** For tests: forget what was found. */
export function clearCodexCache() {
  byId.clear();
  firstPrompts.clear();
  claimed.clear();
}
