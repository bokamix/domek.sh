// Sessions of agents in projects over the domek-control MCP server: an agent starts a Claude Code /
// Hermes session in a project, writes to it, reads its answers and answers its questions – in the same sessions the
// app shows (Active, Messages, Inbox), so the user can open and take over any of them.
//
// Engine: a live terminal (PTY) in `domek serve`, reached through its local socket (session-host.js – the one
// `domek claude` uses; only this user can open it). That is the engine of the app's "New session" since 039: one session
// on the Mac and the phone, the Messages view, Claude's questions (AskUserQuestion) and permission questions through
// its hook, Hermes's clarify questions. Without a running serve (or without node-pty there) the session is a chat
// (src/chat.js: one `claude -p` / `hermes --oneshot` per message, files only – the app shows it too); a chat has
// permission questions (mode "ask") but no questions with options.
//
// session_id = the id of the session's history entry (.domek/runs/<id>.json) – stable across serve restarts; a live
// terminal is found by it (pty:list → runId).
import { readJson, readRun, runFile, validRunId, listRuns, saveRun } from '../core/store.js';
import { findServer } from '../sessions/session-host.js';
import { connect as connectServe } from '../sessions/attach-cli.js';
import * as chat from '../sessions/chat.js';
import { sessionTitleOf } from '../sessions/session.js';
import { decide, pendingRequests, readTurn } from '../guards/approve.js';
import { mcpApprovals, loadConfig, mainAgentOf, AGENTS } from '../core/config.js';
import { adapterOf, chatAgentIds } from '../agents/index.js';
import { bgBusy } from '../bg/index.js';

/** the agents of live sessions here (a chat is Claude / Hermes only; Antigravity and Codex: a terminal only). */
const SESSION_AGENTS = AGENTS;
const AGENT_CHOICE = `agent must be ${AGENTS.map((x) => `"${x}"`).join(', ').replace(/, ([^,]*)$/, ' or $1')}`;
const agentOf = (a) => (SESSION_AGENTS.includes(a) ? a : 'claude');

export const SESSION_WAIT_MAX_SEC = 300;
export const SESSION_WAIT_DEFAULT_SEC = 120;
const TEXT_MAX = 4000; // one message in read_messages / wait_reply
const READ_MAX = 16_000; // all messages of one read_messages
const SENT_GRACE_MS = 90_000; // after start / send: "working" until the message shows in the transcript (or this long)
const REQUEST_TIMEOUT_MS = 10_000;

class SessionError extends Error {}

export function sessionTools(projectProp = {}) {
  const obj = (properties, required = []) => ({ type: 'object', properties: { ...properties, ...projectProp }, ...(required.length ? { required } : {}) });
  const sid = { session_id: { type: 'string', description: 'Session id (from start_session / list_sessions)' } };
  return [
    {
      name: 'list_sessions',
      description: 'Lists the agent sessions (Claude Code / Hermes) of a project: live ones and the last ended ones – session_id, agent, title, state (working | waiting = waits for a message | question | approval | ended), who started it.',
      inputSchema: obj({ limit: { type: 'number', description: 'How many ended sessions to include (default 5, max 30)' } }),
    },
    {
      name: 'start_session',
      description:
        'Starts a new agent session in the project with a first message, like "New session" in domek.sh. The user sees it in the app (Active, Messages) and can take it over. Returns session_id at once – then wait_reply(session_id).',
      inputSchema: obj({ prompt: { type: 'string', description: 'The first message to the agent' }, agent: { type: 'string', enum: [...AGENTS], description: "Default: the project's main agent (antigravity = Google Antigravity CLI, codex = OpenAI Codex CLI – both need a running domek serve)" } }, ['prompt']),
    },
    {
      name: 'send_message',
      description: 'Sends a message to a session, like Send in Messages. Refused while the agent is working, or asks a question / waits for an approval (answer that first).',
      inputSchema: obj({ ...sid, text: { type: 'string' } }, ['session_id', 'text']),
    },
    {
      name: 'read_messages',
      description: 'The messages of a session (no reasoning; each tool call as one short line), its state and an open question or approval. since = the "next" of the previous read to get only what is new.',
      inputSchema: obj({ ...sid, since: { type: 'number', description: 'Index of the first message (default 0 = all)' } }, ['session_id']),
    },
    {
      name: 'wait_reply',
      description: `Waits (at most ${SESSION_WAIT_MAX_SEC} s) until the agent ends its turn, asks a question or waits for an approval, and returns its reply – or {"state":"working"}: call it again.`,
      inputSchema: obj({ ...sid, timeoutSec: { type: 'number', description: `Default ${SESSION_WAIT_DEFAULT_SEC}, max ${SESSION_WAIT_MAX_SEC}; 0 = check once` } }, ['session_id']),
    },
    {
      name: 'answer',
      description:
        'Answers the open question of a session (answers: one per question – an option label, or your own text; an array of labels for a multi-select question) or decides its permission question (decision: allow | deny – only when the user allowed that in domek.sh: "mcpApprovals": true).',
      inputSchema: obj(
        {
          ...sid,
          answers: { type: 'array', items: { type: ['string', 'array'], items: { type: 'string' } }, description: 'One answer per question, in order' },
          decision: { type: 'string', enum: ['allow', 'deny'] },
        },
        ['session_id'],
      ),
    },
  ];
}

const clip = (s, n = TEXT_MAX) => {
  const t = String(s ?? '');
  return t.length > n ? `${t.slice(0, n)}… (${t.length - n} more characters)` : t;
};

/** chatEntries / sessionMessages entries → what an agent reads: text of both sides, a tool call as one line. */
export function plainEntries(entries, from = 0) {
  const out = [];
  entries.forEach((e, k) => {
    const i = from + k;
    if (e.role === 'user') out.push({ i, role: 'user', text: clip(e.text), ...(e.from === 'assistant' ? { from: 'assistant' } : {}) }); // 168
    else if (e.role === 'assistant') out.push({ i, role: 'agent', text: clip(e.text) });
    else if (e.type === 'tool') out.push({ i, role: 'tool', text: `${e.name}${e.summary ? `: ${clip(e.summary, 160)}` : ''}${e.ok === false ? ` – failed${e.error ? `: ${clip(e.error, 160)}` : ''}` : ''}` });
    else if (e.type === 'files') out.push({ i, role: 'note', text: `files: ${(e.files || []).map((f) => f.path).join(', ')}` });
    else if (e.type === 'result' && !e.ok) out.push({ i, role: 'note', text: `turn failed: ${e.error || 'error'}` });
    else if (e.type === 'note' && e.kind !== 'hint') out.push({ i, role: 'note', text: clip(e.text, 300) });
    else if (e.type === 'mark') out.push({ i, role: 'note', text: e.kind === 'compact' ? 'conversation compacted' : 'interrupted by the user' }); // 077
  });
  return out;
}

/** An open question for the agent: Claude's AskUserQuestion (a request of kind question) or Hermes's clarify. */
const questionView = (q) => ({ id: q.id, questions: (q.questions || []).map((x) => ({ question: x.question, ...(x.header ? { header: x.header } : {}), options: x.choices || null, multi: !!x.multi })) });
const approvalView = (a) => ({ id: a.id, tool: a.tool, ...(a.title ? { title: a.title } : {}), ...(a.detail ? { detail: clip(a.detail, 600) } : {}) });

/**
 * The agent's answers → the picks of the question card ([{ pick } | { pick: 'other', text } | { picks, other, text } |
 * { text }], as questionAnswers / clarifyKeys take them), or an error text.
 */
export function picksFor(questions, answers) {
  if (!Array.isArray(answers) || answers.length !== questions.length) return { error: `give one answer per question (${questions.length})` };
  const picks = [];
  for (let i = 0; i < questions.length; i++) {
    const q = questions[i];
    const a = answers[i];
    const choices = Array.isArray(q.choices) ? q.choices : [];
    const find = (s) => choices.findIndex((c) => c.trim().toLowerCase() === String(s).trim().toLowerCase());
    if (!choices.length) {
      const t = Array.isArray(a) ? a.join(', ') : String(a ?? '');
      if (!t.trim()) return { error: `answer ${i + 1} is empty` };
      picks.push({ text: t });
    } else if (q.multi) {
      const list = (Array.isArray(a) ? a : [a]).map(String).filter((x) => x.trim());
      if (!list.length) return { error: `answer ${i + 1} is empty` };
      const idx = list.map(find);
      const other = list.filter((_, k) => idx[k] < 0);
      picks.push({ picks: idx.filter((x) => x >= 0), ...(other.length ? { other: true, text: other.join(', ') } : {}) });
    } else {
      const t = Array.isArray(a) ? a.join(', ') : String(a ?? '');
      if (!t.trim()) return { error: `answer ${i + 1} is empty` };
      const k = find(t);
      picks.push(k >= 0 ? { pick: k } : { pick: 'other', text: t });
    }
  }
  return { picks };
}

/**
 * The session tools over a scope. ctl: pickProject(arg), dirs(), guard() → an error text when a new session is refused
 * (depth, hourly limit), originOf(client), depth() (of this server), parent() (the run / session this server serves).
 */
export function createSessions(ctl, { pollMs = 500, connect = connectServe, server = findServer, messageFrom = null } = {}) {
  const fromOpt = messageFrom ? { from: messageFrom } : {}; // 168: a chat message marked "from the Assistant"
  let conn = null;
  const sent = new Map(); // session id → { at, users } after start / send: working until that message shows up

  async function serve() {
    if (conn && conn.ws.readyState === 1) return conn;
    conn = null;
    const srv = server();
    if (!srv) return null;
    try {
      const c = connect(srv);
      await c.opened;
      c.ws.on('close', () => {
        if (conn === c) conn = null;
      });
      c.ws.on('error', () => {});
      conn = c;
      return c;
    } catch {
      return null;
    }
  }
  async function request(t, args, extra) {
    const c = await serve();
    if (!c) return { ok: false, noServer: true, error: 'no domek serve is running' };
    let timer;
    const r = await Promise.race([c.request(t, args, extra), new Promise((ok) => (timer = setTimeout(() => ok({ ok: false, error: `domek serve did not answer (${t})` }), REQUEST_TIMEOUT_MS)))]);
    clearTimeout(timer);
    return r || { ok: false, error: 'no answer' };
  }
  const liveTerms = async () => {
    const r = await request('pty:list', []);
    return r?.ok ? r.sessions || [] : [];
  };

  /** session_id → { dir, run, term (live PTY row) | null, engine: terminal | chat | ended }. */
  async function resolve(id, projectArg) {
    if (typeof id !== 'string' || !validRunId(id)) throw new SessionError('invalid session_id');
    const list = projectArg ? [ctl.pickProject(projectArg)] : ctl.dirs();
    for (const dir of list) {
      const run = readRun(dir, id);
      if (!run) continue;
      if (run.kind !== 'session' || (!SESSION_AGENTS.includes(run.agent) && run.mode !== 'chat')) throw new SessionError(`"${id}" is not an agent session`);
      const term = run.mode === 'chat' ? null : (await liveTerms()).find((t) => t.runId === id && t.dir === dir) || null;
      return { dir, run, term, engine: run.mode === 'chat' ? 'chat' : term ? 'terminal' : 'ended' };
    }
    throw new SessionError(`no session "${id}"${list.length > 1 ? '' : ' in this project'}`);
  }

  const notSelf = (id) => {
    const p = ctl.parent();
    if (p && p.run.id === id) throw new SessionError('this is your own session – it cannot be sent to from inside');
  };

  /** Everything an agent needs to know about a session now. full: with all its messages (since …). */
  async function look(s, since = 0) {
    const { dir, run } = s;
    const base = { session_id: run.id, project: dir, agent: agentOf(run.agent), engine: s.engine, title: sessionTitleOf(run), ...(run.origin ? { origin: run.origin } : {}) };
    let entries = [];
    let approvals = [];
    let question = null;
    let state;
    if (s.engine === 'chat') {
      const ev = chat.chatEvents(dir, run.id, 0);
      if (!ev.ok) throw new SessionError(ev.error);
      entries = ev.entries;
      approvals = ev.approvals || [];
      state = ev.busy ? 'working' : ev.open ? 'waiting' : 'ended';
    } else if (s.engine === 'terminal') {
      const r = await request('mcp:messages', [], { id: s.term.id, since: 0 });
      if (!r.ok) {
        if (r.gone) return look({ ...s, term: null, engine: 'ended' }, since);
        throw new SessionError(r.error || 'messages could not be read');
      }
      entries = r.entries || [];
      approvals = r.approvals || [];
      question = r.question || null;
      // Claude with the Stop hook: its turn file says exactly when a turn ended (removed when a new prompt comes)
      const turn = r.approvalKey && base.agent === 'claude' ? readTurn(r.approvalKey) : undefined;
      // 237: a sub-agent / command still working in the background after its Stop – the session is not waiting yet
      const busy = turn !== undefined ? !turn || bgBusy(r.bg) : !!r.working || chat.turnInProgress(entries);
      // just started / sent: the message is not in the transcript yet – working, not "waits for a message"
      const p = sent.get(run.id);
      const users = entries.filter((e) => e.role === 'user').length;
      const pending = !!p && users <= p.users && Date.now() - p.at < SENT_GRACE_MS;
      if (p && !pending) sent.delete(run.id);
      state = busy || pending ? 'working' : 'waiting';
    } else {
      // ended terminal session: what its transcript says (Claude: by session id)
      try {
        const r = await chat.sessionMessages(run.sessionId ? { agent: base.agent, sessionId: run.sessionId, sessionIds: run.sessionIds || null, sessionSources: run.sessionSources || null, cwd: run.cwd || dir } : null, 0);
        if (r?.ok) entries = r.entries || [];
      } catch {}
      state = 'ended';
    }
    const q = approvals.find((a) => a.kind === 'question');
    const perm = approvals.filter((a) => a.kind !== 'question');
    if (q) question = { id: q.id, questions: q.questions };
    if (state !== 'ended') {
      if (question) state = 'question';
      else if (perm.length) state = 'approval';
    }
    const from = Math.max(0, Math.min(Number(since) || 0, entries.length));
    return {
      ...base,
      state,
      ...(question ? { question: questionView(question) } : {}),
      ...(perm.length && state !== 'ended' ? { approval: approvalView(perm[0]), ...(mcpApprovals() ? {} : { note: 'a permission question – only the user answers it (domek.sh app / Inbox)' }) } : {}),
      entries,
      from,
      _approvals: approvals,
      _question: question,
    };
  }

  const shown = (v, extra = {}) => {
    const { entries, from, _approvals, _question, ...rest } = v;
    return { ...rest, ...extra };
  };

  /** The messages from `from`, newest kept when they are too long together. */
  function messagesOut(entries, from) {
    let out = plainEntries(entries.slice(from), from);
    let cut = 0;
    while (out.length > 1 && JSON.stringify(out).length > READ_MAX) {
      out = out.slice(1);
      cut++;
    }
    return { messages: out, next: entries.length, ...(cut ? { omitted: `${cut} older message(s) – read them with a larger since` } : {}) };
  }

  async function start(a, client) {
    const prompt = typeof a.prompt === 'string' ? a.prompt.trim() : '';
    if (!prompt) throw new SessionError('Pass "prompt" (the first message).');
    if (prompt.length > 50_000) throw new SessionError('the prompt is too long (max 50000 characters)');
    if (a.agent != null && !SESSION_AGENTS.includes(a.agent)) throw new SessionError(AGENT_CHOICE);
    const dir = ctl.pickProject(a.project);
    const refused = ctl.guard();
    if (refused) throw new SessionError(refused);
    let config = null;
    try {
      config = loadConfig(dir).config;
    } catch {}
    const agent = a.agent || mainAgentOf(config);
    const depth = ctl.depth() + 1;
    const origin = ctl.originOf(client);
    const r = await request('mcp:start', [{ dir, agent, prompt, origin, depth }]);
    if (r.ok) {
      sent.set(r.runId, { at: Date.now(), users: 0 });
      return { session_id: r.runId, project: dir, agent, engine: 'terminal', state: 'working', next: 'call wait_reply with this session_id' };
    }
    if (!r.noServer && !r.noPty) throw new SessionError(r.error || 'the session could not start');
    // no live terminals here: a chat (claude -p / hermes --oneshot per message) – Antigravity has no chat
    if (!adapterOf(agent).chat) throw new SessionError(`${r.error || 'no domek serve with terminals is running'} – an ${adapterOf(agent).short} session needs a live terminal (start domek serve or the app); pass agent ${chatAgentIds().map((x) => `"${x}"`).join(' or ')} for a chat`);
    const c = chat.chatStart(dir, { agent });
    if (!c.ok) throw new SessionError(c.error);
    saveRun(dir, { ...c.run, via: 'mcp', mcpDepth: depth, origin }, { launch: true }); // the depth is a launch field (src/runmeta.js)
    const s = chat.chatSend(dir, c.chatId, prompt, fromOpt);
    if (!s.ok) throw new SessionError(s.error);
    return { session_id: c.chatId, project: dir, agent, engine: 'chat', state: 'working', note: 'no domek serve with terminals is running – started as a chat (no questions with options)', next: 'call wait_reply with this session_id' };
  }

  async function send(a) {
    const text = typeof a.text === 'string' ? a.text.trim() : '';
    if (!text) throw new SessionError('Pass "text".');
    notSelf(a.session_id);
    const s = await resolve(a.session_id, a.project);
    if (s.engine === 'ended') throw new SessionError('this session has ended – start_session for a new one (the user can continue it in the app)');
    const v = await look(s);
    if (v.state === 'question') throw new SessionError('the agent asks a question – answer it first (answer)');
    if (v.state === 'approval') throw new SessionError('the agent waits for a permission answer – it has to be answered first');
    if (v.state === 'working') throw new SessionError('the agent is still working on the previous message – wait_reply first');
    const users = v.entries.filter((e) => e.role === 'user').length;
    const r = s.engine === 'chat' ? chat.chatSend(s.dir, s.run.id, text, fromOpt) : await request('pty:reply', [s.term.id, text, { via: 'agent' }]);
    if (!r.ok) throw new SessionError(r.error || 'not sent');
    sent.set(s.run.id, { at: Date.now(), users });
    return { session_id: s.run.id, state: 'working', sent: true, next: 'call wait_reply' };
  }

  async function answer(a) {
    notSelf(a.session_id);
    const s = await resolve(a.session_id, a.project);
    if (s.engine === 'ended') throw new SessionError('this session has ended');
    const v = await look(s);
    if (a.decision != null) {
      const perm = v._approvals.find((x) => x.kind !== 'question');
      if (!perm) throw new SessionError(v.question ? 'the agent asks a question – pass "answers"' : 'no permission question is open');
      if (a.decision !== 'allow' && a.decision !== 'deny') throw new SessionError('decision must be "allow" or "deny" ("always" is only for the user)');
      if (!mcpApprovals()) throw new SessionError('Refused: permission questions of sessions are answered by the user (domek.sh app / Inbox). The user can allow agents to answer them with "mcpApprovals": true in ~/.domek/config.json.');
      const r = s.engine === 'chat' ? chat.chatDecide(s.dir, s.run.id, perm.id, a.decision) : decide(s.term.approvalKey, perm.id, a.decision);
      if (!r.ok) throw new SessionError(r.error);
      return { session_id: s.run.id, decided: a.decision, next: 'call wait_reply' };
    }
    const q = v._question;
    if (!q) throw new SessionError(v.approval ? 'a permission question is open, not a question – pass "decision"' : 'no question is open');
    // Antigravity's pickers on its screen are mostly permissions (run this command?) – the user's, like approvals
    if (q.agy && !mcpApprovals()) throw new SessionError('Refused: Antigravity asks for a permission / a choice in its terminal – the user answers it (domek.sh app / Inbox). The user can allow agents to answer permission questions with "mcpApprovals": true in ~/.domek/config.json.');
    const p = picksFor(q.questions || [], a.answers);
    if (p.error) throw new SessionError(p.error);
    const claudeQ = v._approvals.some((x) => x.kind === 'question' && x.id === q.id);
    const r = claudeQ ? decide(s.term?.approvalKey, q.id, { answers: p.picks }) : await request('pty:answer', [s.term.id, q.id, p.picks]);
    if (!r.ok) throw new SessionError(r.error || 'the answer was not taken');
    return { session_id: s.run.id, answered: true, next: 'call wait_reply' };
  }

  async function waitReply(a, isClosed) {
    const asked = a.timeoutSec == null || a.timeoutSec === '' ? NaN : Number(a.timeoutSec);
    const sec = Math.min(Math.max(Number.isFinite(asked) ? asked : SESSION_WAIT_DEFAULT_SEC, 0), SESSION_WAIT_MAX_SEC);
    const deadline = Date.now() + sec * 1000;
    let s = await resolve(a.session_id, a.project);
    let v = await look(s);
    while (v.state === 'working' && Date.now() < deadline && !isClosed()) {
      await new Promise((ok) => setTimeout(ok, Math.min(pollMs, Math.max(deadline - Date.now(), 0))));
      s = await resolve(a.session_id, a.project);
      v = await look(s);
    }
    if (v.state === 'working') return shown(v, { next: 'call wait_reply again' });
    // the reply: everything after the last message of the user
    let lastUser = -1;
    v.entries.forEach((e, i) => e.role === 'user' && (lastUser = i));
    const out = messagesOut(v.entries, Math.max(0, lastUser + 1));
    const reply = out.messages.filter((m) => m.role === 'agent').map((m) => m.text).join('\n\n');
    return shown(v, { reply, ...out });
  }

  async function list(a) {
    const dir = ctl.pickProject(a.project);
    const limit = Math.min(Math.max(Number.isFinite(Number(a.limit)) ? Number(a.limit) : 5, 0), 30);
    const terms = (await liveTerms()).filter((t) => t.dir === dir && t.runId && SESSION_AGENTS.includes(t.agent));
    const live = new Set(terms.map((t) => t.runId));
    const runs = listRuns(dir).filter((r) => r.kind === 'session' && (r.mode === 'chat' || SESSION_AGENTS.includes(r.agent)));
    const out = [];
    let ended = 0;
    for (const run of runs) {
      const engine = run.mode === 'chat' ? 'chat' : live.has(run.id) ? 'terminal' : 'ended';
      if (engine === 'ended' || (engine === 'chat' && !run.chat?.open && run.status !== 'running')) {
        if (ended >= limit) continue;
        ended++;
        out.push({ session_id: run.id, agent: agentOf(run.agent), engine: engine === 'chat' ? 'chat' : 'terminal', title: sessionTitleOf(run), state: 'ended', startedAt: run.startedAt || null, ...(run.origin ? { origin: run.origin } : {}) });
        continue;
      }
      const v = await look({ dir, run, engine, term: terms.find((t) => t.runId === run.id) || null });
      const { project, ...row } = shown(v);
      out.push({ ...row, startedAt: run.startedAt || null });
    }
    return { project: dir, sessions: out };
  }

  async function call(name, a, { isClosed = () => false, client = null } = {}) {
    try {
      if (name === 'list_sessions') return await list(a);
      if (name === 'start_session') return await start(a, client);
      if (name === 'send_message') return await send(a);
      if (name === 'answer') return await answer(a);
      if (name === 'wait_reply') return await waitReply(a, isClosed);
      if (name === 'read_messages') {
        const s = await resolve(a.session_id, a.project);
        const v = await look(s, a.since);
        return shown(v, messagesOut(v.entries, v.from));
      }
    } catch (e) {
      if (e instanceof SessionError) return { error: e.message };
      throw e;
    }
    return undefined;
  }

  return {
    names: new Set(['list_sessions', 'start_session', 'send_message', 'read_messages', 'wait_reply', 'answer']),
    call,
    close: () => {
      try {
        conn?.close();
      } catch {}
      conn = null;
    },
  };
}

