// a live Google Antigravity (`agy`) session in the built-in terminal – which conversation it runs and what its
// Messages view shows. Read-only: nothing here writes to Antigravity's own folder.
//
// Antigravity CLI 1.5.24 keeps (checked on disk, structure only):
//  - <home>/brain/<conversation_id>/.system_generated/logs/transcript.jsonl – one JSON object per step:
//    { step_index, source: USER_EXPLICIT | MODEL | SYSTEM, type: USER_INPUT | PLANNER_RESPONSE | GENERIC |
//      SYSTEM_MESSAGE, status: DONE | RUNNING | ERROR…, created_at, content?, thinking?, tool_calls?: [{ name,
//      args: { Key: "<JSON-encoded value>" } }], model?, input_tokens?, output_tokens?, cache_read_tokens?,
//      truncated_fields? }. A PLANNER_RESPONSE is the model's answer and its tool calls; the GENERIC steps after it
//      are what the tools gave back (not 1:1 – a call may give several, they have no ids).
//    agy CUTS long steps in this file: the middle of a field becomes "\n<truncated N bytes>\n" and the step gets
//    truncated_fields: ["content" | "tool_calls"].
//  - …/logs/transcript_full.jsonl – the same steps (same step_index, type, status; checked on 27 conversations,
//    2026-12-14) whole, without truncated_fields; tool-call args there are plain JSON values (a string, a number, an
//    object…), not JSON-encoded strings. chunks/transcript_full/*.jsonl are 100 KB byte slices of the same file (not
//    read here). Read first (195); transcript.jsonl is the fallback (an older agy, a conversation without one).
//  - the CLI log: "server.go:…] Created conversation <uuid> (backend=…)" when a conversation starts – that is how a
//    PTY of ours learns its conversation: we start agy with `--log-file <our file>` (the conversation is created with
//    the first message, not at start-up).
//  - <home>/presence/<conversation_id>.lock while a CLI has the conversation open – NOT used to bind a PTY: any agy
//    (another PTY, the user's own terminal, a headless run) leaves one, so the newest lock may be someone else's.
// <home> = DOMEK_AGY_HOME / CCS_AGY_HOME (tests) or ~/.gemini/antigravity-cli.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { envVar } from '../core/brand.js';
import { chatEntries } from '../sessions/chat-entries.js';
import { agyMessages, agyTaskStarted, agySubagentCreated, agyToolSignals, agyTasks, AGY_TASK_RE, agyPickTranscript, agyNativeArgs, AGY_TRANSCRIPT_FULL, AGY_TRANSCRIPT_SHORT } from '../bg/antigravity.js';
import { bgPublic } from '../bg/index.js';
import { tailOutput, SHELL_REF_RE } from '../sessions/shells.js';

const oneLine = (s, n) => {
  const t = String(s || '').replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n - 1) + '…' : t;
};

export const agyHome = () => envVar('AGY_HOME') || path.join(os.homedir(), '.gemini', 'antigravity-cli');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isConversationId = (id) => typeof id === 'string' && UUID.test(id);
const logsDirOf = (id, home) => path.join(home, 'brain', id, '.system_generated', 'logs');
/** The transcript to read: transcript_full.jsonl when there is one, else transcript.jsonl (also when neither exists yet). */
export const transcriptPathOf = (id, home = agyHome()) => (isConversationId(id) ? agyPickTranscript(logsDirOf(id, home)) : null);
/** Both transcript files of a conversation: { full, short } or null. */
export const transcriptFilesOf = (id, home = agyHome()) => (isConversationId(id) ? { full: path.join(logsDirOf(id, home), AGY_TRANSCRIPT_FULL), short: path.join(logsDirOf(id, home), AGY_TRANSCRIPT_SHORT) } : null);
/** A head read (the title, the start time): the cut transcript.jsonl when there is one – smaller, its first lines are short. */
const headPathOf = (id, home) => {
  const f = transcriptFilesOf(id, home);
  if (!f) return null;
  try {
    if (fs.statSync(f.short).isFile()) return f.short;
  } catch {}
  return f.full;
};

const stepIndex = (s) => (Number.isFinite(s?.step_index) ? s.step_index : -1);
/**
 * A conversation's steps from its transcript files (throws when there is none): transcript_full.jsonl when there is one.
 * Should transcript.jsonl have moved later (a live turn agy has not put in the full one yet – never seen, a guard),
 * its steps after the full one's last are added, and a last step whose status changed there is taken from it.
 */
export function readAgySteps(files) {
  let full = null;
  try {
    full = fs.readFileSync(files.full, 'utf8');
  } catch {}
  if (full === null) return parseSteps(fs.readFileSync(files.short, 'utf8'));
  const steps = parseSteps(full, { nativeArgs: true });
  try {
    if (fs.statSync(files.short).mtimeMs > fs.statSync(files.full).mtimeMs) {
      const max = steps.reduce((m, s) => Math.max(m, stepIndex(s)), -1);
      for (const s of parseSteps(fs.readFileSync(files.short, 'utf8'))) {
        const i = stepIndex(s);
        if (i > max) steps.push(s);
        else if (i === max && i >= 0 && steps.at(-1) && stepIndex(steps.at(-1)) === i && s.status !== steps.at(-1).status) steps[steps.length - 1] = s;
      }
    }
  } catch {}
  return steps;
}
/** stat signature of both transcript files (a change in either → read again) and the newer mtime; key '' = no file. */
function transcriptStat(files) {
  const parts = [];
  let mtime = 0;
  for (const p of [files.full, files.short]) {
    try {
      const st = fs.statSync(p);
      parts.push(`${st.size}:${st.mtimeMs}`);
      mtime = Math.max(mtime, st.mtimeMs);
    } catch {
      parts.push('');
    }
  }
  return { key: parts.some(Boolean) ? parts.join('|') : '', mtime };
}

/**
 * A text agy cut in transcript.jsonl ("\n<truncated N bytes>\n" in the middle, 195) made readable: a note in place
 * of the cut, a code block open there closed before it (and opened again after), a table cut in a row ended before it
 * and its header repeated after it, so the rows that follow stay a table; the row piece after the cut padded to its
 * column. A text without the marker comes back as it is.
 */
const CUT_RE = /\n<truncated (\d+) bytes>\n/;
const FENCE_LINE = /^\s*```/;
const TABLE_SEP = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;
const pipesIn = (l) => (String(l).replace(/\\\|/g, '').match(/\|/g) || []).length;
const cellsIn = (l) => String(l).trim().replace(/^\|/, '').replace(/\|$/, '').split(/(?<!\\)\|/).length;
function joinCut(head, bytes, tail) {
  const lines = head.split('\n');
  const note = `*… ${bytes} bytes cut by Antigravity …*`;
  const nl = tail.indexOf('\n');
  const piece = nl < 0 ? tail : tail.slice(0, nl);
  const rest = nl < 0 ? '' : tail.slice(nl + 1);
  const fences = lines.filter((l) => FENCE_LINE.test(l));
  if (fences.length % 2) {
    const lang = fences.at(-1).replace(FENCE_LINE, '').trim().split(/\s/)[0] || '';
    return `${head}\n\`\`\`\n\n${note}\n\n\`\`\`${lang}\n${tail}`;
  }
  // a table cut in a row: the lines with "|" before the cut, its header + separator at their top
  let r = lines.length - 1;
  while (r > 0 && lines[r - 1].trim() && lines[r - 1].includes('|')) r--;
  const inTable = lines.at(-1).includes('|') && lines.length - r >= 3 && TABLE_SEP.test(lines[r + 1]) && lines[r].includes('|');
  const rowsGoOn = piece.includes('|') || (rest.split('\n')[0] || '').trim().startsWith('|');
  if (inTable && rowsGoOn) {
    const header = `${lines[r]}\n${lines[r + 1]}`;
    if (piece.includes('|')) {
      let row = piece;
      if (!piece.trim().startsWith('|')) {
        // the cells of the row before the piece's own, so its cells stay under their columns
        const own = pipesIn(piece) + 1 - (piece.trim().endsWith('|') ? 1 : 0);
        row = `| ${'… | '.repeat(Math.max(0, cellsIn(lines[r]) - own))}…${piece}`;
      }
      return `${head}\n\n${note}\n\n${header}\n${row}\n${rest}`;
    }
    return `${head}\n\n${note}\n\n${piece.trim() ? `…${piece}\n\n` : ''}${header}\n${rest}`;
  }
  return `${head}\n\n${note}\n\n…${tail}`;
}
export function agyUncut(text) {
  const s = String(text ?? '');
  if (!CUT_RE.test(s)) return s;
  const parts = s.split(CUT_RE); // [text, bytes, text, bytes, text…]
  let out = parts[0];
  for (let i = 1; i + 1 < parts.length; i += 2) out = joinCut(out, parts[i], parts[i + 1]);
  return out;
}

/** The last 4 MB of an agy log file (null: no file). */
function readLogTail(file) {
  if (!file) return null;
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const size = fs.fstatSync(fd).size;
      const len = Math.min(size, 4 * 1024 * 1024);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, size - len);
      return buf.toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}
const conversationFromText = (text) => {
  const all = [...String(text || '').matchAll(/Created conversation ([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/gi)];
  return all.length ? all.at(-1)[1] : null;
};
/** The last "Created conversation <uuid>" of an agy log file (null: no such line / no file). Reads at most the last 4 MB. */
export function conversationFromLog(file) {
  const text = readLogTail(file);
  return text === null ? null : conversationFromText(text);
}

/*
 * 209: a model error (a quota – HTTP 429 "Individual quota reached… Resets in 2h14m39s.", another transport error)
 * is NOT in agy's transcript – only in its CLI log (glog lines, LOCAL time without a year or zone):
 *   E1214 17:26:53.676971 8636 errorreport.go:287] agent executor error: generating and executing: transport error
 *   (ResourceExhausted, HTTP 429): Individual quota reached. … Resets in 2h14m39s.: RESOURCE_EXHAUSTED (code 429): …
 * Each error is logged twice (with and without "agent executor error:") and often again by another process in the
 * same second – only the "agent executor error:" lines are read, and the same message within ERR_DEDUP_MS is one.
 */
const GLOG_ERR_RE = /^E(\d\d)(\d\d) (\d\d):(\d\d):(\d\d)(?:\.(\d+))?\s+\d+\s+errorreport\.go:\d+\] agent executor error: (.+)$/;
const ERR_DEDUP_MS = 10_000;
const durMs = (s) => {
  const m = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+(?:\.\d+)?)s)?$/.exec(String(s || ''));
  if (!m || !(m[1] || m[2] || m[3])) return null;
  return ((+m[1] || 0) * 3600 + (+m[2] || 0) * 60 + (+m[3] || 0)) * 1000;
};
const hhmm = (ms) => {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
};
/** The readable part of an "agent executor error:" text → { kind, code, message, resetsIn }. */
export function agyErrorMessage(raw) {
  let s = String(raw || '').trim();
  let kind = null;
  let code = null;
  const tr = [...s.matchAll(/transport error \(([^,)]+)(?:,\s*HTTP (\d+))?\):\s*/g)].at(-1);
  if (tr) {
    kind = tr[1].trim();
    code = tr[2] ? Number(tr[2]) : null;
    s = s.slice(tr.index + tr[0].length);
  } else s = s.replace(/^(?:generating and executing:\s*)+/, '');
  const cut = /:\s*[A-Z][A-Z_]+ \(code (\d+)\)/.exec(s);
  if (cut) {
    if (code === null) code = Number(cut[1]);
    s = s.slice(0, cut.index);
  }
  s = s.trim();
  const r = /Resets in ((?:\d+h)?(?:\d+m)?(?:\d+(?:\.\d+)?s)?)/.exec(s);
  return { kind, code, message: oneLine(s, 400), resetsIn: r && r[1] ? r[1] : null };
}
/**
 * The model errors of an agy log's text, oldest first, duplicates dropped: [{ atMs, at (ISO), kind, code, message,
 * resetsIn, text }] – text: what Messages shows. refMs: about when the log was written (its mtime) – gives the year.
 */
export function agyLogErrors(text, { refMs = Date.now() } = {}) {
  const out = [];
  const keyOf = (m) => m.replace(/Resets in \S+/g, '');
  for (const line of String(text || '').split('\n')) {
    const m = GLOG_ERR_RE.exec(line.trimEnd());
    if (!m) continue;
    const [mo, da, h, mi, se] = m.slice(1, 6).map(Number);
    const ms = Number(String(m[6] || '0').padEnd(3, '0').slice(0, 3));
    let y = new Date(refMs).getFullYear();
    let at = new Date(y, mo - 1, da, h, mi, se, ms).getTime();
    if (at > refMs + 2 * 86_400_000) at = new Date(--y, mo - 1, da, h, mi, se, ms).getTime();
    if (!Number.isFinite(at)) continue;
    const e = agyErrorMessage(m[7]);
    if (!e.message) continue;
    const dup = out.findLast((x) => keyOf(x.message) === keyOf(e.message));
    if (dup && Math.abs(at - dup.atMs) <= ERR_DEDUP_MS) continue;
    const reset = e.resetsIn ? durMs(e.resetsIn) : null;
    const body = reset ? `${e.message.replace(/\.$/, '')} (around ${hhmm(at + reset)}).` : e.message;
    out.push({ atMs: at, at: new Date(at).toISOString(), ...e, text: `Antigravity error${e.code ? ` (HTTP ${e.code})` : ''}: ${body}` });
  }
  return out.sort((a, b) => a.atMs - b.atMs);
}
/** The model errors of an agy log file ([] – no file / none). */
export function agyLogErrorsOf(file) {
  const text = readLogTail(file);
  if (!text) return [];
  let refMs = Date.now();
  try {
    refMs = fs.statSync(file).mtimeMs;
  } catch {}
  return agyLogErrors(text, { refMs });
}

/**
 * Which conversation a live agy PTY runs: the last one its own log file names (a /new inside agy moves it on), else
 * its own (resumed) id. Sets info.sessionId; onFound(id) once it changes.
 */
export function liveAgyConversation(info, { onFound } = {}) {
  if (!info) return null;
  onFound ||= info.onConversation; // terminal.js: saves it into the running history entry
  // the log is read again only when it changed (it is looked at every few seconds while the PTY lives)
  let logKey = '';
  let mtime = 0;
  try {
    const st = info.logPath ? fs.statSync(info.logPath) : null;
    logKey = st ? `${info.logPath}:${st.size}:${st.mtimeMs}` : '';
    mtime = st ? st.mtimeMs : 0;
  } catch {}
  let fromLog = info.agyLogId;
  if (!logKey || logKey !== info.agyLogKey) {
    // one read of the log: its conversation and its model errors (209)
    const text = readLogTail(info.logPath);
    fromLog = text === null ? null : conversationFromText(text);
    if (logKey) Object.assign(info, { agyLogKey: logKey, agyLogId: fromLog, agyLogErrors: agyLogErrors(text, { refMs: mtime || Date.now() }) });
  }
  const id = fromLog || info.sessionId || null;
  if (id && id !== info.sessionId) {
    info.sessionId = id;
    try {
      onFound?.(id);
    } catch {}
  }
  return id;
}

const parseArg = (v) => {
  if (typeof v !== 'string') return v;
  try {
    return JSON.parse(v);
  } catch {
    return v;
  }
};
// agy's argument names → the keys toolArg (transcript.js) looks at first
const ARG_KEYS = { CommandLine: 'command', Path: 'file_path', AbsolutePath: 'file_path', TargetFile: 'file_path', File: 'file_path', DirectoryPath: 'path', SearchPath: 'path', Url: 'url', url: 'url', query: 'query', Query: 'query', Pattern: 'pattern', toolSummary: 'description' };
export function agyToolInput(args) {
  const out = {};
  for (const [k, v] of Object.entries(args && typeof args === 'object' ? args : {})) {
    const val = parseArg(v);
    const key = ARG_KEYS[k];
    if (key && out[key] === undefined && (typeof val === 'string' || typeof val === 'number')) out[key] = val;
    else if (!key) out[k] = val;
  }
  return out;
}

/**
 * what the user typed, from a USER_INPUT's content. agy 1.5.x wraps it: `<USER_REQUEST>\n…\n</USER_REQUEST>`
 * followed by system blocks (`<ADDITIONAL_METADATA>` – the time, `<USER_SETTINGS_CHANGE>` – a model switch, …). Only
 * the USER_REQUEST text (an unclosed one – a truncated step – runs to the end); without one, the content with every
 * paired `<UPPER_CASE>…</UPPER_CASE>` block removed. '' when nothing of the user's is left.
 */
const SYS_BLOCK = /<([A-Z][A-Z0-9_]*)>[\s\S]*?<\/\1>/g;
export function agyUserText(content) {
  const s = String(content ?? '');
  if (s.includes('<USER_REQUEST>')) {
    return [...s.matchAll(/<USER_REQUEST>([\s\S]*?)(?:<\/USER_REQUEST>|$)/g)]
      .map((m) => m[1].replace(SYS_BLOCK, '').trim())
      .filter(Boolean)
      .join('\n\n');
  }
  return s.replace(SYS_BLOCK, '').trim();
}

/** agy's model id → a readable name ("gemini-4-neon-high" → "Gemini 4 Neon (High)"); '' for none. */
export function agyModelLabel(id) {
  const s = String(id || '').trim();
  if (!s) return '';
  if (!/^[a-z0-9][a-z0-9.-]*$/i.test(s)) return s;
  const parts = s.split('-').filter(Boolean);
  let level = '';
  if (parts.length > 1 && /^(low|medium|high|xhigh|max|minimal)$/i.test(parts.at(-1))) level = parts.pop();
  const words = [];
  for (const p of parts) {
    // "4-5" → "4.5" (a version split by dashes)
    if (/^\d+$/.test(p) && /^\d+(\.\d+)*$/.test(words.at(-1) || '')) words[words.length - 1] += `.${p}`;
    else words.push(/^\d/.test(p) ? p : p[0].toUpperCase() + p.slice(1));
  }
  const cap = (w) => w[0].toUpperCase() + w.slice(1).toLowerCase();
  return `${words.join(' ')}${level ? ` (${cap(level)})` : ''}`;
}

/**
 * where the last turn of a conversation stands, from its steps (SYSTEM_MESSAGE steps skipped):
 *  - 'working': the last step is RUNNING, the user's message (the model answers next), a tool result (the model goes
 *    on), or a model step with tool calls (they run next);
 *  - 'waiting': the last step waits for the terminal (a permission / a choice: WAITING, PENDING…);
 *  - 'done': the model's step without tool calls (or one that failed) ended the turn – text: its answer;
 *  - 'none': no steps yet.
 * → { state, text }
 */
export function agyTurnState(steps) {
  const all = (Array.isArray(steps) ? steps : []).filter((s) => s && typeof s === 'object' && s.type !== 'SYSTEM_MESSAGE');
  const last = all.at(-1);
  if (!last) return { state: 'none', text: '' };
  const st = String(last.status || '').toUpperCase();
  if (/WAIT|PENDING|CONFIRM|APPROV|BLOCKED/.test(st)) return { state: 'waiting', text: '' };
  if (st === 'RUNNING') return { state: 'working', text: '' };
  if (last.type === 'USER_INPUT' || last.type === 'GENERIC') return { state: 'working', text: '' };
  if (last.type === 'PLANNER_RESPONSE') {
    const failed = st === 'ERROR' || st === 'CANCELED' || st === 'CANCELLED';
    if (!failed && Array.isArray(last.tool_calls) && last.tool_calls.length) {
      // the command of its last tool call – what a permission question on its screen is about (exact, unwrapped)
      const cmd = last.tool_calls.map((tc) => agyToolInput(tc?.args).command).filter((x) => typeof x === 'string' && x).at(-1);
      return { state: 'working', text: '', ...(cmd ? { command: cmd } : {}) };
    }
    // the answer: the last non-empty model text since the user's last message
    let text = '';
    for (let i = all.length - 1; i >= 0 && all[i].type !== 'USER_INPUT'; i--) {
      if (all[i].type === 'PLANNER_RESPONSE' && typeof all[i].content === 'string' && all[i].content.trim()) {
        text = all[i].content.trim();
        break;
      }
    }
    return { state: 'done', text };
  }
  return { state: 'done', text: '' };
}

/**
 * transcript text → its steps (bad lines skipped). nativeArgs: the text is transcript_full.jsonl, whose tool-call args
 * are plain JSON values – they are encoded here the way transcript.jsonl keeps them (a JSON string each), so the rest
 * reads one shape (a string arg that is itself valid JSON, e.g. "true" or a file's JSON body, stays a string).
 */
export function parseSteps(text, { nativeArgs = false } = {}) {
  const steps = [];
  for (const line of String(text || '').split('\n')) {
    if (!line.trim()) continue;
    try {
      const o = JSON.parse(line);
      if (!o || typeof o !== 'object') continue;
      if (nativeArgs && Array.isArray(o.tool_calls)) {
        for (const tc of o.tool_calls) {
          if (!tc || typeof tc.args !== 'object' || !tc.args) continue;
          const enc = {};
          for (const [k, v] of Object.entries(tc.args)) if (v !== undefined) enc[k] = JSON.stringify(v);
          tc.args = enc;
        }
      }
      steps.push(o);
    } catch {}
  }
  return steps;
}

/**
 * Antigravity steps → { events (the Claude stream-json shape chatEntries / the transcript view read), prompts, model,
 * tokens, waiting }. Tool calls get ids of their own (s<step>-<n>); the GENERIC steps after a planner step are its
 * results in order (a RUNNING one takes its call too, without a result), the calls left when the next planner step /
 * user message comes are closed as done – unless it is the last step: then they stay "running".
 * waiting: the last step waits for something only the terminal can answer (a status like WAITING / PENDING).
 */
export function fromAntigravitySteps(steps, { asSubagent = false, errors = [] } = {}) {
  const events = [];
  // 209: model errors from agy's log (agyLogErrors), put between the steps by time – those before the conversation's
  // first step belong to another one (a /new in the same terminal)
  const stepMs = (s) => (s && typeof s.created_at === 'string' ? Date.parse(s.created_at) : NaN);
  const times = (Array.isArray(steps) ? steps : []).map(stepMs).filter(Number.isFinite);
  const firstMs = times.length ? Math.min(...times) : NaN;
  const errs = (Array.isArray(errors) ? errors : []).filter((e) => e && Number.isFinite(e.atMs) && e.text && (!Number.isFinite(firstMs) || e.atMs >= firstMs - 1000)).sort((a, b) => a.atMs - b.atMs);
  let ei = 0;
  const prompts = [];
  let model = null;
  const tokens = { input: 0, output: 0, cacheRead: 0 };
  let counted = false;
  let open = []; // tool_use ids without a result yet, oldest first
  let running = []; // calls whose result step is still RUNNING (no result shown yet)
  const calls = new Map(); // tool_use id → { name, input }
  // background work (src/bg/antigravity.js) – task-N commands, sub-agents, their ends; seq = step_index
  const bgSignals = [];
  let asked = false; // a sub-agent's view: its task (the parent's first message) shown as its prompt
  const closeAll = () => {
    const ids = [...running, ...open];
    if (ids.length) events.push({ type: 'user', message: { content: ids.map((id) => ({ type: 'tool_result', tool_use_id: id, content: '' })) } });
    open = [];
    running = [];
  };
  // an error ends the turn: the shape of a failed result (chatEntries → { type:'result', ok:false, error } – the red
  // line with Retry that a failed Claude turn shows)
  const errorsUpTo = (ms) => {
    while (ei < errs.length && !(errs[ei].atMs >= ms)) {
      const e = errs[ei++];
      closeAll();
      events.push({ type: 'result', subtype: 'error', is_error: true, error: e.text, ccsAgyError: true, at: e.at });
    }
  };
  (Array.isArray(steps) ? steps : []).forEach((s, line) => {
    if (!s || typeof s !== 'object') return;
    if (ei < errs.length && Number.isFinite(stepMs(s))) errorsUpTo(stepMs(s));
    const content = typeof s.content === 'string' ? s.content : '';
    const seq = Number.isFinite(s.step_index) ? s.step_index : line;
    const at = typeof s.created_at === 'string' ? s.created_at : null;
    if (s.type === 'SYSTEM_MESSAGE') {
      for (const m of agyMessages(content)) {
        bgSignals.push({ type: 'msg', seq, at: m.at || at, sender: m.sender, text: m.text.slice(0, 4000) });
        if (asSubagent && !asked && !prompts.length && isConversationId(m.sender) && m.text) {
          asked = true;
          closeAll();
          events.push({ type: 'user', ccsPrompt: true, message: { content: [{ type: 'text', text: m.text }] } });
        }
      }
      return;
    }
    if (s.type === 'USER_INPUT') {
      closeAll();
      const t = agyUncut(agyUserText(content)); // the user's text, not agy's system blocks
      if (!t) return;
      prompts.push(t);
      events.push({ type: 'user', ccsPrompt: true, message: { content: [{ type: 'text', text: t }] } });
    } else if (s.type === 'PLANNER_RESPONSE') {
      closeAll();
      if (s.model) model = String(s.model);
      for (const [k, f] of [['input', 'input_tokens'], ['output', 'output_tokens'], ['cacheRead', 'cache_read_tokens']]) {
        if (typeof s[f] === 'number') {
          tokens[k] += s[f];
          counted = true;
        }
      }
      const c = [];
      if (content.trim()) c.push({ type: 'text', text: agyUncut(content.trim()) });
      (Array.isArray(s.tool_calls) ? s.tool_calls : []).forEach((tc, i) => {
        const id = `s${s.step_index ?? events.length}-${i}`;
        const name = String(tc?.name || 'tool');
        const input = agyToolInput(tc?.args);
        calls.set(id, { name, input });
        // the cards of Messages (chat.js chatEntries) – a command that may go to the background, a sub-agent
        const mark = name === 'run_command' ? { ccsShell: true } : name === 'invoke_subagent' ? { ccsAgent: { type: oneLine(input.TypeName || 'subagent', 60), description: oneLine(input.Role || String(input.Prompt || '').split('\n')[0], 160) } } : {};
        // a sub-agent's report to its caller (send_message without a recipient) is its answer in its own view
        if (asSubagent && name === 'send_message' && typeof input.Message === 'string' && input.Message.trim() && input.Recipient == null) c.push({ type: 'text', text: input.Message.trim() });
        c.push({ type: 'tool_use', id, name, input, ...mark });
        open.push(id);
      });
      if (c.length) events.push({ type: 'assistant', ...(s.model ? { model: s.model } : {}), message: { content: c } });
    } else if (s.type === 'GENERIC' && s.source === 'MODEL') {
      const st = String(s.status || '');
      const id = open.length ? open.shift() : null;
      const call = id ? calls.get(id) : null;
      // what the step says of background work – bound to its call only when the call is of that kind
      const task = st === 'RUNNING' ? agyTaskStarted(content) : null;
      if (task) bgSignals.push({ type: 'task', seq, at, taskId: task.taskId, description: task.description, tool: call?.name === 'run_command' ? id : null, command: call?.name === 'run_command' && typeof call.input.command === 'string' ? call.input.command : task.description });
      const sub = !task && st !== 'ERROR' ? agySubagentCreated(content) : null;
      if (sub) {
        const inv = call?.name === 'invoke_subagent' ? call.input : {};
        bgSignals.push({ type: 'subagent', seq, at, subId: sub, tool: call?.name === 'invoke_subagent' ? id : null, typeName: oneLine(inv.TypeName || '', 60), description: oneLine(inv.Role || String(inv.Prompt || '').split('\n')[0], 160) });
      }
      for (const text of [content, typeof s.error === 'string' && s.error !== content ? s.error : '']) for (const x of text ? agyToolSignals(text) : []) bgSignals.push({ ...x, seq, at });
      if (!id) return;
      if (st === 'RUNNING') {
        if (task && call?.name === 'run_command') {
          // the command went to the background: its card (src/bg) says how it ends – D13 (was: "done" at the next step)
          events.push({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: content.slice(0, 300), ccsBg: { taskId: `task-${AGY_TASK_RE.exec(task.taskId)[2]}`, ...(at ? { at } : {}) } }] } });
          return;
        }
        running.push(id); // still running: its call shows no result yet (the next result is the next call's)
        return;
      }
      const err = st === 'ERROR';
      events.push({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: (typeof s.error === 'string' && s.error) || content.slice(0, 300), is_error: err, ...(sub && call?.name === 'invoke_subagent' ? { ccsAsync: true, ccsAgentId: sub } : {}) }] } });
    }
  });
  errorsUpTo(Infinity);
  let turn = agyTurnState(steps);
  // the newest error came after the last step: the turn ended with it (not "working" for ever)
  const lastErr = errs.at(-1);
  const lastMs = (Array.isArray(steps) ? steps : []).filter((s) => s && s.type !== 'SYSTEM_MESSAGE').map(stepMs).filter(Number.isFinite).reduce((m, x) => Math.max(m, x), -Infinity);
  if (lastErr && lastErr.atMs >= lastMs) turn = { state: 'error', text: lastErr.text, error: lastErr.text };
  return { events, prompts, model, tokens: counted ? tokens : null, waiting: turn.state === 'waiting', turn, bgSignals };
}

/** A whole conversation, for the history when the session ends: { events, prompts, model, tokens, sessionId } or null. */
export function readAntigravityConversation(id, home = agyHome(), { logFile = null } = {}) {
  const files = transcriptFilesOf(id, home);
  if (!files) return null;
  try {
    // logFile: the session's agy log (runs/<id>.agylog) while it is still there – its model errors go in (209)
    const t = fromAntigravitySteps(readAgySteps(files), { errors: logFile ? agyLogErrorsOf(logFile) : [] });
    return { ...t, sessionId: id };
  } catch {
    return null;
  }
}

/** The first user message of a conversation (a live title), or ''. */
const firstPrompts = new Map(); // conversation id → its first message (found once, kept)
export function antigravityFirstPrompt(id, home = agyHome()) {
  const p = headPathOf(id, home);
  if (!p) return '';
  if (firstPrompts.has(p)) return firstPrompts.get(p);
  try {
    // the first message is near the top – the first 256 KB are enough
    const fd = fs.openSync(p, 'r');
    let text = '';
    try {
      const buf = Buffer.alloc(Math.min(fs.fstatSync(fd).size, 256 * 1024));
      fs.readSync(fd, buf, 0, buf.length, 0);
      text = buf.toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
    for (const s of parseSteps(text)) {
      const t = s.type === 'USER_INPUT' ? agyUserText(s.content) : '';
      if (t) {
        if (firstPrompts.size > 500) firstPrompts.clear();
        firstPrompts.set(p, t);
        return t;
      }
    }
  } catch {}
  return '';
}

// ---------- 108: what agy keeps about every conversation (sessions started outside domek.sh, an empty session) ----------
// Checked on disk (agy 1.5.x, 2026-12-07, structure only):
//  - <home>/history.jsonl – one line per message the user sent, from any agy: { display, timestamp (ms), workspace
//    (the folder), conversationId? } – the FIRST message of a new conversation has no conversationId yet (it is
//    created with it), later ones have it. A session nobody wrote in leaves no line.
//  - <home>/cache/conversation_metadata.json – { conversations: { <id>: { summary?: { ID, Title, Preview, NumSteps,
//    UpdatedAt, WorkspaceURIs: ["file:///…"] }, is_internal, last_modified_time } } } – agy's own list (it skips
//    internal ones: no summary / is_internal). Rewritten by agy when it runs, so a brand new conversation may be missing
//    until the next agy start – history.jsonl fills that gap.
//  - presence/<id>.lock files stay after agy exits – never used for "active".

const QUIT_RE = /^\/(quit|exit)\b/i;
/** The folder as given and its real path (macOS: /tmp → /private/tmp) – agy may store either. */
function dirVariants(dirs) {
  const out = new Set();
  for (const d of dirs) {
    if (!d) continue;
    out.add(path.resolve(d));
    try {
      out.add(fs.realpathSync(d));
    } catch {}
  }
  return out;
}
/** agy's prompt history: [{ display, timestamp, workspace, conversationId }] (a broken line is skipped), or null when it cannot be read. */
export function agyHistory(home = agyHome()) {
  let text;
  try {
    text = fs.readFileSync(path.join(home, 'history.jsonl'), 'utf8');
  } catch {
    return null;
  }
  const out = [];
  let lines = 0;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    lines++;
    try {
      const x = JSON.parse(line);
      if (x && typeof x === 'object' && typeof x.workspace === 'string' && Number.isFinite(x.timestamp)) out.push(x);
    } catch {}
  }
  // lines, but none in the shape known here (a newer agy changed it): nobody can tell what was asked
  return lines && !out.length ? null : out;
}
/**
 * the messages the user sent to agy in this folder between fromMs and toMs (from its own history; /quit and /exit
 * do not count) – [] = nothing was asked, null = the history could not be read (then nobody can tell).
 */
export function agyPromptsIn(dirs, fromMs, toMs, home = agyHome()) {
  const h = agyHistory(home);
  if (!h) return null;
  const ok = dirVariants(Array.isArray(dirs) ? dirs : [dirs]);
  return h.filter((x) => ok.has(path.resolve(x.workspace)) && x.timestamp >= fromMs && x.timestamp <= toMs && !QUIT_RE.test(String(x.display || '').trim()));
}

const fileUriPath = (u) => {
  try {
    const url = new URL(String(u));
    return url.protocol === 'file:' ? decodeURIComponent(url.pathname) : null;
  } catch {
    return null;
  }
};
const stepTime = (id, home) => {
  // the first step's created_at = when the conversation started (the first 64 KB are enough)
  const p = headPathOf(id, home);
  try {
    const fd = fs.openSync(p, 'r');
    try {
      const buf = Buffer.alloc(Math.min(fs.fstatSync(fd).size, 64 * 1024));
      fs.readSync(fd, buf, 0, buf.length, 0);
      const line = buf.toString('utf8').split('\n')[0];
      const first = parseSteps(line)[0];
      if (typeof first?.created_at === 'string') return first.created_at;
      // a first line longer than the head (a long first message): created_at comes before its content
      const m = /"created_at"\s*:\s*"([^"\\]+)"/.exec(line);
      return m ? m[1] : null;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
};
/**
 * every folder agy worked in (its metadata cache + its prompt history) with the newest moment known there –
 * [{ dir, lastMs }]; [] when agy has nothing (project discovery, src/history-folders.js).
 */
export function agyFolders(home = agyHome()) {
  const m = new Map();
  const put = (dir, ms) => {
    if (!dir) return;
    m.set(dir, Math.max(m.get(dir) || 0, Number.isFinite(ms) ? ms : 0));
  };
  let meta = null;
  try {
    meta = JSON.parse(fs.readFileSync(path.join(home, 'cache', 'conversation_metadata.json'), 'utf8'));
  } catch {}
  const convs = meta && typeof meta.conversations === 'object' && meta.conversations ? meta.conversations : {};
  for (const c of Object.values(convs)) {
    const s = c?.summary;
    if (!s || c.is_internal || s.Internal) continue;
    const at = Date.parse(c.last_modified_time || s.UpdatedAt || '');
    for (const w of Array.isArray(s.WorkspaceURIs) ? s.WorkspaceURIs : []) put(fileUriPath(w), at);
  }
  for (const x of agyHistory(home) || []) put(x.workspace, x.timestamp);
  return [...m].map(([dir, lastMs]) => ({ dir, lastMs }));
}
/**
 * agy conversations whose folder is dir (its metadata cache + its prompt history), newest first:
 * [{ id, title, startedAt, lastAt (ISO), steps }]. Only those with a transcript (brain/<id>/…/transcript_full.jsonl or transcript.jsonl).
 */
export function agyConversationsIn(dir, home = agyHome()) {
  const ok = dirVariants([dir]);
  const found = new Map();
  let meta = null;
  try {
    meta = JSON.parse(fs.readFileSync(path.join(home, 'cache', 'conversation_metadata.json'), 'utf8'));
  } catch {}
  const convs = meta && typeof meta.conversations === 'object' && meta.conversations ? meta.conversations : {};
  for (const [id, c] of Object.entries(convs)) {
    const s = c?.summary;
    if (!isConversationId(id) || !s || c.is_internal || s.Internal) continue;
    const ws = (Array.isArray(s.WorkspaceURIs) ? s.WorkspaceURIs : []).map(fileUriPath).filter(Boolean);
    if (!ws.some((w) => ok.has(path.resolve(w)))) continue;
    found.set(id, { id, title: String(s.Title || s.Preview || ''), lastAt: c.last_modified_time || s.UpdatedAt || null, steps: Number.isFinite(s.NumSteps) ? s.NumSteps : null });
  }
  // a conversation agy has not put in its cache yet: its later messages in the history name it
  // (one agy keeps as internal, or lists for another folder, stays out)
  for (const x of agyHistory(home) || []) {
    if (!isConversationId(x.conversationId) || Object.prototype.hasOwnProperty.call(convs, x.conversationId) || found.has(x.conversationId) || !ok.has(path.resolve(x.workspace))) continue;
    found.set(x.conversationId, { id: x.conversationId, title: '', lastAt: null, steps: null });
  }
  const out = [];
  for (const c of found.values()) {
    let st;
    try {
      st = fs.statSync(transcriptPathOf(c.id, home));
    } catch {
      continue;
    }
    const last = Math.max(Date.parse(c.lastAt || '') || 0, st.mtimeMs);
    out.push({ ...c, title: c.title || antigravityFirstPrompt(c.id, home), startedAt: stepTime(c.id, home), lastAt: new Date(last).toISOString(), lastMs: last });
  }
  return out.sort((a, b) => b.lastMs - a.lastMs);
}

export const AGY_WAITING_NOTE ='Antigravity waits for an answer in its terminal (a permission or a choice) – open Terminal to answer it.';

/**
 * The Messages answer for a live agy PTY – the shape of chat.sessionMessages (source 'antigravity'), or
 * { ok, source:'none', reason } before its conversation exists. Parsed steps are cached on info.agyCache.
 */
/** a turn "in progress" whose transcript has not changed for this long (and whose terminal is quiet) is stale – agy was stopped mid-turn. */
export const AGY_STALE_MS = 10 * 60_000;

/**
 * The live conversation of an agy PTY, parsed (cached on info.agyCache, re-read only when the transcript changed):
 * { id, key, mtime, entries, waiting, turn, model, firstKey } or null before its conversation exists.
 * firstKey – the transcript as it was when this terminal started: a conversation it resumed (info.agyResumeId, set by
 * the terminal at spawn; unknown → treated as resumed) starts from its current state, a new one (/new or the first
 * message) from nothing – so a fast first answer still counts as "moved".
 */
function loadAgy(info, opts = {}) {
  const id = liveAgyConversation(info, opts);
  if (!id) return null;
  const c = (info.agyCache ||= { id: null });
  const files = transcriptFilesOf(id);
  const ts = transcriptStat(files);
  const { mtime } = ts;
  // 209: the model errors of its log are part of the key – an error changes nothing in the transcript; only a new
  // error moves it (not every line agy logs)
  const errors = Array.isArray(info.agyLogErrors) ? info.agyLogErrors : [];
  const key = ts.key && errors.length ? `${ts.key}#${errors.length}:${errors.at(-1).atMs}` : ts.key;
  if (c.id !== id) {
    const fresh = info.agyResumeId !== undefined && info.agyResumeId !== id;
    Object.assign(c, { id, key: '', mtime: 0, entries: [], signals: [], waiting: false, turn: { state: 'none', text: '' }, model: null, firstKey: fresh ? '' : null });
  }
  if (key && key !== c.key) {
    try {
      const t = fromAntigravitySteps(readAgySteps(files), { errors });
      Object.assign(c, { entries: chatEntries(t.events), signals: t.bgSignals, waiting: t.waiting, turn: t.turn, model: t.model, key, mtime });
    } catch {}
  }
  if (c.firstKey === null) c.firstKey = c.key;
  return c;
}

/**
 * the live state of an agy PTY from its transcript – { busy, turn: { state, text }, moved, sig, model } or null
 * (no conversation yet). busy: a turn in progress that moved since the terminal started and is not stale (the
 * transcript changed within AGY_STALE_MS). The terminal's output is no sign of work: agy's screen keeps redrawing
 * (that is why a finished answer showed "working").
 */
export function antigravityLiveTurn(info, { now = Date.now() } = {}) {
  const c = info ? loadAgy(info) : null;
  if (!c) return null;
  const moved = c.key !== c.firstKey;
  return { busy: moved && c.turn.state === 'working' && now - c.mtime < AGY_STALE_MS, turn: c.turn, moved, sig: c.key, model: c.model };
}

export function antigravitySessionMessages(info, since = 0, opts = {}) {
  const c = loadAgy(info, opts);
  if (!c) return { ok: true, source: 'none', reason: 'Antigravity starts its conversation with your first message – write it here or in the terminal' };
  const id = c.id;
  const key = c.key;
  const all = c.waiting ? [...c.entries, { type: 'note', kind: 'hint', text: AGY_WAITING_NOTE }] : c.entries;
  let next = all.length;
  for (let i = all.length - 1; i >= 0; i--) {
    if (all[i].role === 'user') {
      next = i;
      break;
    }
  }
  const from = Math.max(0, Math.min(Number(since) || 0, all.length));
  const moved = c.key !== c.firstKey;
  // working from the steps' own state (a RUNNING answer too), never for a stale turn
  const working = moved && c.turn.state === 'working' && Date.now() - c.mtime < AGY_STALE_MS;
  // its background tasks – the same builder as an external conversation (only `live` differs, D16)
  const bg = agySessionBg(c.signals, { sessionId: id, live: true });
  return { ok: true, source: 'antigravity', found: !!key, sessionId: id, from, entries: all.slice(from), next, total: all.length, working, waiting: c.waiting, bg, ...(c.model ? { model: agyModelLabel(c.model), modelId: c.model } : {}) };
}

// ---------- 135 e5: background work of a conversation (src/bg/antigravity.js) and its one preview channel ----------

/** The pages' tasks (bgPublic) of a conversation's signals. opts: { sessionId, live, now, home } */
export function agySessionBg(signals, opts = {}) {
  return agyTasks(signals, { home: agyHome(), ...opts }).map((t) => bgPublic(t, { harness: 'antigravity' }));
}

/** A sub-agent's own transcript is read up to this size. */
const SUB_MAX = 20 * 1024 * 1024;

/**
 * One background task of a conversation, read-only – ref is a task's `view`: "shell:<tool call id>" (a task-N command:
 * its log's last lines, shells.js shellView shape) or a sub-agent's conversation id (its thread, subagents.js
 * subagentThread shape). Only a task of these signals is served; the paths come from the ids (075).
 * opts: { sessionId (whose signals), live, now, home }
 */
export function agyBgView(signals, ref, { sessionId = null, live = false, now = Date.now(), home = agyHome() } = {}) {
  const tasks = agyTasks(signals, { sessionId, live, now, home });
  const r = String(ref || '');
  const m = SHELL_REF_RE.exec(r);
  if (m) {
    const t = tasks.find((x) => x.kind === 'shell' && x.anchor === m[1]);
    if (!t) return { ok: false, error: 'no such background command in this session' };
    const output = t.logFile ? tailOutput(t.logFile) : null;
    return {
      ok: true,
      id: t.anchor,
      agentId: `shell:${t.anchor}`,
      kind: 'shell',
      type: 'shell',
      taskId: t.taskId,
      description: t.description || '',
      command: t.command || '',
      state: t.state,
      exitCode: Number.isFinite(t.exitCode) ? t.exitCode : null,
      background: true,
      startedAt: t.startedAt,
      endedAt: t.endedAt,
      entries: [],
      working: t.state === 'running',
      output,
      outputNote: !t.logFile ? 'Its log is not known.' : !output ? 'Its log is gone (Antigravity did not keep it).' : !output.text ? 'No output yet.' : null,
    };
  }
  if (!isConversationId(r)) return { ok: false, error: 'invalid sub-agent id' };
  const t = tasks.find((x) => x.kind === 'subagent' && x.agentId === r);
  if (!t) return { ok: false, error: 'no such sub-agent in this session' };
  const base = { ok: true, agentId: r, id: t.anchor, type: t.type || 'subagent', description: t.description || '', state: t.state, background: true, startedAt: t.startedAt, endedAt: t.endedAt, steps: null };
  let text;
  try {
    const st = fs.statSync(t.transcript);
    if (!st.isFile()) return { ok: false, error: 'no transcript for this sub-agent' };
    if (st.size > SUB_MAX) return { ok: false, error: 'this sub-agent is too big to show here' };
    text = fs.readFileSync(t.transcript, 'utf8');
  } catch {
    return { ok: false, error: 'no transcript for this sub-agent (yet)' };
  }
  const steps = parseSteps(text, { nativeArgs: agyNativeArgs(t.transcript) });
  const s = fromAntigravitySteps(steps, { asSubagent: true });
  const running = t.state === 'running';
  return { ...base, steps: steps.filter((x) => x?.type === 'PLANNER_RESPONSE').length, entries: chatEntries(s.events), working: running, subagents: [], bg: agySessionBg(s.bgSignals, { sessionId: r, live: running, now, home }) };
}

/** live.subagentThread of the adapter: a task of the conversation a live agy PTY runs (`info` from the registry). */
export function antigravitySubagentView(info, ref) {
  if (!info) return { ok: false, error: 'the terminal session has ended' };
  const c = loadAgy(info);
  if (!c?.key) return { ok: false, error: 'no transcript for this session (yet)' };
  return agyBgView(c.signals, ref, { sessionId: c.id, live: true });
}
