// The Assistant (168): one global chat (src/chat.js) outside the projects, in ~/.domek/assistant/, that sees every
// project through domek-control --all (src/control-mcp.js): it lists and reads sessions, searches the history
// (search_sessions, session_summary, project_timeline) and writes to sessions – but never on its own: in the Assistant
// send_message / answer / start_session only save a DRAFT, which the user approves (Send / Edit / Cancel) in domek.sh.
// Approving runs the original tool from the approving process (serve / the app) – the same code and checks as for any
// other domek-control client.
//
// Files: ~/.domek/assistant/CLAUDE.md, AGENTS.md – the Assistant's instructions (ours, rewritten); the chat's data folder (store.js
// dataPath of that folder): assistant.json (the current conversation) and drafts/<id>.json.
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { dataDir, dataPath, readRun, readJson, listRuns } from '../core/store.js';
import { privateDir } from '../core/registry.js';
import { globalMainAgent } from '../core/config.js';
import { ADAPTERS, ADAPTER_IDS, adapterOf } from '../agents/index.js';
import { OWN_SERVER } from '../agents/assistant-launch.js';
import * as chat from './chat.js';
import { assistantDir, assistantRaw, ASSISTANT_CONTROL_SERVER, ASSISTANT_TOOLS } from './assistant-env.js';

export { assistantDir, isAssistantDir, assistantFromEnv, ASSISTANT_TOOL_NAMES, ASSISTANT_TOOLS } from './assistant-env.js';

/** Tools that only make a draft in the Assistant. */
export const DRAFT_TOOLS = new Set(['send_message', 'answer', 'start_session']);

export const instructions = () => `# domek.sh Assistant

You are the Assistant of domek.sh – one chat over all of the user's projects and their agent sessions
(${ADAPTER_IDS.map((id) => ADAPTERS[id].label).join(', ')}). You run on one of these agents yourself. This
folder is only your working folder; the projects are elsewhere.

Use the "${ASSISTANT_CONTROL_SERVER}" tools (on Google Antigravity the server is called "${OWN_SERVER}"):
- list_projects, list_sessions(project), read_messages / wait_reply – what runs now and what the agents said;
- search_sessions(query, project?, days?) – find past conversations across every project (also sessions started outside
  domek.sh); session_summary(session_id) – the summary or the newest messages of one; project_timeline(project) – the
  project's journal (what happened, day by day);
- send_message, answer, start_session – these do NOT act at once here: each one saves a draft that the user approves,
  edits or cancels in domek.sh. Say so plainly ("I prepared a message to … – approve it in domek.sh"). Check a draft
  with draft_status(draft_id); after approval it gives the session_id to follow with wait_reply.

Answer in the user's language, briefly. Quote the project and the session you mean. Do not edit files in projects
yourself – ask the session that works there (a draft) or tell the user.
`;

/**
 * 175: ready first messages of a new conversation – the page sends only the preset's id (assistantOpen({ preset })),
 * never its own text. whatNext: "What next?" – the open sessions and recent runs of every project, then next steps.
 */
export const PRESETS = Object.freeze({
  // one paragraph per line: the chat bubble wraps it itself
  whatNext: [
    'What next? Look over my open and recent work across all projects and tell me where things stand.',
    '',
    `1. Use the ${ASSISTANT_CONTROL_SERVER} tools: list_projects, then list_sessions for the projects with recent activity (and project_timeline / session_summary where it helps) – the open and active sessions and the recent automation runs (failed ones too).`,
    '2. For each session or run that matters, one or two lines: the project, what it does, where it stands, and whether it waits for me (a question, an approval, a review).',
    '3. Then propose 3–5 next steps, the most important first – concrete ("answer the question in X", "review the change in Y", "rerun Z").',
    '',
    'Do not send anything yourself: no message, answer or new session without my OK. If a step needs a message to a session, prepare a draft and say so. Keep it short.',
    'This message is a ready template, so its English says nothing about me: answer in my language – the one I write my sessions in.',
  ].join('\n'),
});
/** 223: the same with the name the tools' server has in this agent. */
export const presetText = (id, agent) => PRESETS[id].replaceAll(ASSISTANT_CONTROL_SERVER, adapterOf(agent).assistant?.server || ASSISTANT_CONTROL_SERVER);
export const isPreset = (id) => typeof id === 'string' && Object.hasOwn(PRESETS, id);

const stateFile = (dir) => path.join(dataDir(dir), 'assistant.json');

function writeAtomic(file, obj) {
  const tmp = `${file}.${process.pid}.${randomBytes(3).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/** The Assistant's instructions in its folder (always our text): Claude Code reads CLAUDE.md, the others AGENTS.md (223). */
function writeInstructions(dir) {
  const text = instructions();
  for (const name of ['CLAUDE.md', 'AGENTS.md']) {
    const p = path.join(dir, name);
    try {
      if (fs.readFileSync(p, 'utf8') === text) continue;
    } catch {}
    fs.writeFileSync(p, text);
  }
}

/** 223: the Assistant's folder with its instructions – before a terminal session starts there. → its path. */
export function prepareAssistantDir() {
  writeInstructions(assistantDir());
  return assistantRaw();
}
/** 223: this conversation is the current one (the Inbox card, the panel and a reload open it next). */
export function setCurrentAssistant(run) {
  if (readJson(stateFile(assistantDir()), null)?.chatId === run.id) return;
  writeAtomic(stateFile(assistantDir()), { chatId: run.id, agent: run.agent || 'claude', startedAt: run.startedAt || new Date().toISOString() });
}
/** 223: a conversation of the Assistant that is a terminal session (not a chat from before). */
export const isAssistantTerm = (r) => !!r && r.kind === 'session' && r.mode !== 'chat';
/** An open conversation: a chat that was not ended, a terminal session that was not closed. */
export const isAssistantOpen = (r) => !!r && r.kind === 'session' && (r.mode === 'chat' ? !!r.chat?.open : r.status === 'running');

/**
 * The Assistant's agent: the global main agent when its chat can carry the Assistant's tools – only Claude Code's chat
 * gets a per-chat MCP config (--mcp-config); Hermes / Antigravity → Claude Code, with a note.
 */
export function assistantAgent() {
  const want = globalMainAgent();
  if (want === 'claude') return { agent: 'claude' };
  return { agent: 'claude', note: 'a conversation without a terminal has no other agent.' };
}

/** A new conversation of the Assistant (the old one stays in its history). → { ok, dir, chatId, agent } | { ok:false, error }. */
export function newAssistantChat() {
  const dir = assistantDir();
  writeInstructions(dir);
  const { agent, note } = assistantAgent();
  const r = chat.chatStart(dir, { agent, permissionMode: 'ask', allowedTools: ASSISTANT_TOOLS });
  if (!r.ok) return r;
  writeAtomic(stateFile(dir), { chatId: r.chatId, agent, startedAt: new Date().toISOString() });
  return { ok: true, dir, chatId: r.chatId, agent, ...(note ? { note } : {}), created: true };
}

const isAsstChat = (r) => r && r.kind === 'session' && r.mode === 'chat';
/**
 * The Assistant's current conversation, started when there is none. 177: an ended (or deleted) current one is not
 * resumed – the newest open conversation becomes the current one, otherwise a new one starts.
 */
export function ensureAssistant() {
  const dir = assistantDir();
  writeInstructions(dir);
  const st = readJson(path.join(dataPath(dir), 'assistant.json'), null);
  let run = st?.chatId ? readRun(dir, st.chatId) : null;
  if (run && run.id == null) run = { ...run, id: st.chatId };
  if (!isAsstChat(run) || !run.chat?.open) {
    run = null;
    let open = [];
    try {
      open = listRuns(dir).filter((r) => isAsstChat(r) && r.chat?.open);
    } catch {}
    open.sort((a, b) => String(b.startedAt || '').localeCompare(String(a.startedAt || '')) || String(b.id).localeCompare(String(a.id)));
    if (open[0]) {
      run = open[0];
      writeAtomic(stateFile(dir), { chatId: run.id, agent: run.agent || 'claude', startedAt: run.startedAt || new Date().toISOString() });
    }
  }
  if (run) {
    const { note } = assistantAgent();
    return { ok: true, dir, chatId: run.id, agent: run.agent || 'claude', ...(note ? { note } : {}) };
  }
  return newAssistantChat();
}

const CHAT_ID_RE = /^[0-9A-Za-z][0-9A-Za-z._-]{0,120}$/;
/**
 * 170: one of the Assistant's conversations by its id (a row of the left column) – it becomes the current one (the
 * Inbox card and a reload open it next). Only a chat of the Assistant's own folder. → { ok, dir, chatId, agent }.
 */
export function useAssistantChat(chatId) {
  if (typeof chatId !== 'string' || !CHAT_ID_RE.test(chatId) || chatId.includes('..')) return { ok: false, error: 'invalid conversation id' };
  const dir = assistantDir();
  writeInstructions(dir);
  const run = readRun(dir, chatId);
  if (!run || run.kind !== 'session' || run.mode !== 'chat') return { ok: false, error: 'no such conversation of the Assistant' };
  const st = readJson(stateFile(dir), null);
  if (st?.chatId !== chatId) writeAtomic(stateFile(dir), { chatId, agent: run.agent || 'claude', startedAt: run.startedAt || new Date().toISOString() });
  const { note } = assistantAgent();
  return { ok: true, dir, chatId, agent: run.agent || 'claude', ...(note ? { note } : {}) };
}

/** The Assistant's current chat id without starting anything, or null. */
export function currentAssistantChat() {
  try {
    if (!fs.existsSync(assistantRaw())) return null;
    const st = readJson(path.join(dataPath(assistantRaw()), 'assistant.json'), null);
    return typeof st?.chatId === 'string' ? st.chatId : null;
  } catch {
    return null;
  }
}

// ---------- drafts ----------

export const DRAFT_ID_RE = /^d-[0-9a-z]{8,40}$/;
const DRAFT_KEEP = 200; // decided drafts kept (the newest)
const LOCK_STALE_MS = 2 * 60 * 1000;

function draftsDir(create = false) {
  const d = path.join(create ? dataDir(assistantDir()) : dataPath(assistantRaw()), 'drafts');
  return create ? privateDir(d) : d;
}
const draftFile = (id) => path.join(draftsDir(), `${id}.json`);
const newDraftId = () => `d-${Date.now().toString(36)}${randomBytes(4).toString('hex')}`;

export function readDraft(id) {
  if (typeof id !== 'string' || !DRAFT_ID_RE.test(id)) return null;
  const d = readJson(draftFile(id), null);
  return d && d.id === id ? d : null;
}
const saveDraft = (d) => writeAtomic(path.join(draftsDir(true), `${d.id}.json`), d);

/** The text the user reads and edits: the message, the first prompt, or the answers. */
export const draftText = (kind, args) => (kind === 'answer' ? (args.answers || []).map((a) => (Array.isArray(a) ? a.join(', ') : String(a))).join(' · ') : String(kind === 'start_session' ? args.prompt || '' : args.text || ''));

/** What the page / an agent sees of a draft. */
export function draftView(d) {
  const { args, ...rest } = d;
  const stuck = interrupted(d) ? { interrupted: true, note: 'the Send was interrupted (domek.sh stopped) – it may have reached the session; check it, then send again or cancel' } : {};
  return { ...rest, ...stuck, text: draftText(d.kind, args || {}), ...(d.kind === 'answer' ? { answers: args?.answers || [] } : {}), ...(d.kind === 'start_session' && args?.agent ? { agent: args.agent } : {}) };
}

/**
 * A new draft. kind: send_message | answer | start_session; args: the tool's arguments (project resolved); target:
 * { project, session_id?, title? }; chatId: the Assistant chat it came from.
 */
export function createDraft({ kind, args, target = {}, chatId = null }) {
  if (!DRAFT_TOOLS.has(kind)) throw new Error(`no drafts for ${kind}`);
  const d = { id: newDraftId(), kind, state: 'pending', createdAt: new Date().toISOString(), project: target.project || args.project || null, ...(target.session_id ? { session_id: target.session_id } : {}), ...(target.title ? { title: target.title } : {}), ...(chatId ? { chatId } : {}), args };
  saveDraft(d);
  prune();
  return d;
}

/** Drafts, newest first: the pending ones, and the decided ones when all. */
export function listDrafts({ all = false, limit = 50 } = {}) {
  let names = [];
  if (!fs.existsSync(assistantRaw())) return [];
  try {
    names = fs.readdirSync(draftsDir()).filter((n) => n.endsWith('.json'));
  } catch {
    return [];
  }
  const out = [];
  for (const n of names) {
    const d = readDraft(n.slice(0, -5));
    if (d && (all || d.state === 'pending' || d.state === 'sending')) out.push(d);
  }
  out.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  return out.slice(0, Math.max(1, limit));
}

export const pendingDraftCount = () => listDrafts({ limit: 1000 }).filter((d) => d.state === 'pending' || interrupted(d)).length;

function prune() {
  try {
    const done = listDrafts({ all: true, limit: 10_000 }).filter((d) => d.state !== 'pending' && d.state !== 'sending');
    for (const d of done.slice(DRAFT_KEEP)) fs.rmSync(draftFile(d.id), { force: true });
  } catch {}
}

/** The user's edit → new args, or { error }. */
function edited(d, edits) {
  if (!edits || typeof edits !== 'object') return { args: d.args };
  const args = { ...d.args };
  if (d.kind === 'answer') {
    const a = Array.isArray(edits.answers) ? edits.answers : typeof edits.text === 'string' ? [edits.text] : null;
    if (!a) return { args };
    if (!a.length || a.some((x) => !String(Array.isArray(x) ? x.join('') : x ?? '').trim())) return { error: 'empty answer' };
    args.answers = a;
    return { args };
  }
  if (typeof edits.text !== 'string') return { args };
  const t = edits.text.trim();
  if (!t) return { error: 'empty message' };
  if (t.length > 50_000) return { error: 'the message is too long (max 50000 characters)' };
  if (d.kind === 'start_session') args.prompt = t;
  else args.text = t;
  return { args };
}

/** Edit a pending draft (the text, or the answers) without sending it. */
export function editDraft(id, edits) {
  const d = readDraft(id);
  if (!d) return { ok: false, error: 'no such draft' };
  if (d.state !== 'pending' && !interrupted(d)) return { ok: false, error: `the draft is ${d.state}` };
  const e = edited(d, edits);
  if (e.error) return { ok: false, error: e.error };
  const n = { ...d, state: 'pending', args: e.args, edited: true, editedAt: new Date().toISOString() };
  saveDraft(n);
  return { ok: true, draft: draftView(n) };
}

/** Cancel: nothing is sent. */
export function rejectDraft(id) {
  const d = readDraft(id);
  if (!d) return { ok: false, error: 'no such draft' };
  if (d.state !== 'pending' && !interrupted(d)) return { ok: false, error: `the draft is ${d.state}` };
  const release = claim(id);
  if (!release) return { ok: false, error: 'this draft is being sent' };
  try {
    const n = { ...readDraft(id), state: 'rejected', decidedAt: new Date().toISOString() };
    saveDraft(n);
    return { ok: true, draft: draftView(n) };
  } finally {
    release();
  }
}

const lockFile = (id) => path.join(draftsDir(), `${id}.lock`);
/** A Send that never finished: 'sending' and nobody holds its lock (the app / serve stopped mid-way). */
function interrupted(d) {
  if (d?.state !== 'sending') return false;
  try {
    return Date.now() - fs.statSync(lockFile(d.id)).mtimeMs > LOCK_STALE_MS;
  } catch {
    return true;
  }
}

/** One approval at a time per draft (the Mac and the phone may click at once): an exclusive lock file. */
function claim(id) {
  const lock = path.join(draftsDir(true), `${id}.lock`);
  try {
    fs.writeFileSync(lock, String(process.pid), { flag: 'wx' });
    return () => fs.rmSync(lock, { force: true });
  } catch {
    try {
      if (Date.now() - fs.statSync(lock).mtimeMs > LOCK_STALE_MS) {
        fs.rmSync(lock, { force: true });
        return claim(id);
      }
    } catch {}
    return null;
  }
}

/**
 * Send: the original tool runs now from this process (a domek-control over all projects, not in the Assistant's draft
 * mode), its message marked "from the Assistant". A failure (the agent is busy, the session ended …) keeps the draft
 * pending with the error, to try again or cancel. control: for tests.
 */
export async function approveDraft(id, edits = null, { control = null } = {}) {
  if (typeof id !== 'string' || !DRAFT_ID_RE.test(id)) return { ok: false, error: 'no such draft' };
  const release = claim(id);
  if (!release) return { ok: false, error: 'this draft is being sent already' };
  let ctl = control;
  try {
    const d = readDraft(id);
    if (!d) return { ok: false, error: 'no such draft' };
    // 'sending' with the claim free: a Send that never finished (the app / serve restarted mid-way) – it may or may not
    // have reached the session; the user decides again (the note says so)
    if (d.state !== 'pending' && d.state !== 'sending') return { ok: false, error: `the draft is ${d.state}` };
    const e = edited(d, edits);
    if (e.error) return { ok: false, error: e.error };
    const cur = { ...d, args: e.args, ...(e.args !== d.args ? { edited: true } : {}), state: 'sending' };
    saveDraft(cur);
    if (!ctl) {
      const { createControl } = await import('../mcp/control-mcp.js');
      ctl = createControl({ all: true, parent: null, depth: 0, assistant: false, origin: { by: 'assistant', draft: id }, sessionOpts: { messageFrom: 'assistant' } });
    }
    let r;
    try {
      r = await ctl.call(d.kind, e.args, { client: 'assistant' });
    } catch (err) {
      r = { isError: true, content: [{ type: 'text', text: err.message }] };
    }
    const text = r?.content?.[0]?.text || '';
    if (r?.isError) {
      const back = { ...cur, state: 'pending', lastError: text || 'not sent', triedAt: new Date().toISOString() };
      saveDraft(back);
      return { ok: false, error: back.lastError, draft: draftView(back) };
    }
    let result = null;
    try {
      result = JSON.parse(text);
    } catch {}
    const done = { ...cur, state: 'sent', decidedAt: new Date().toISOString(), lastError: undefined, result: result ? { ...(result.session_id ? { session_id: result.session_id } : {}), ...(result.engine ? { engine: result.engine } : {}), ...(result.project ? { project: result.project } : {}) } : null };
    if (result?.session_id && !done.session_id) done.session_id = result.session_id;
    saveDraft(done);
    return { ok: true, draft: draftView(done) };
  } finally {
    if (!control) ctl?.close?.();
    release();
  }
}

/** Waits while a draft is pending (draft_status with timeoutSec). */
export async function waitDraft(id, { timeoutSec = 0, pollMs = 500, isClosed = () => false } = {}) {
  const deadline = Date.now() + Math.min(Math.max(Number(timeoutSec) || 0, 0), 300) * 1000;
  let d = readDraft(id);
  while (d && (d.state === 'pending' || d.state === 'sending') && Date.now() < deadline && !isClosed()) {
    await new Promise((ok) => setTimeout(ok, Math.min(pollMs, Math.max(deadline - Date.now(), 0))));
    d = readDraft(id);
  }
  return d;
}
