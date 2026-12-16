// 223: the Assistant's conversation as a live terminal session (Terminal | Messages, like a project's session).
//
// The kinds of session a terminal host opens in the Assistant's folder – a new conversation, and the ones that resume
// an entry (continue, take over). The folder is not a project: the host asks here instead of its list of projects, and
// nothing else (New session, With Claude, Branch, Review …) may start there. What makes it the Assistant – domek-control
// over every project with the Assistant's marker, so send_message / answer / start_session only make drafts – is added to
// the agent's command at every start (session.js launchParts), never read from the entry.
//
// The same module gives the code that opens and reads the conversation (src/appdata/assistant.js) one small interface
// of the host: rows · start · resume · messages · reply · end · key. The desktop app builds it over its own terminals and
// the ones of a running `domek serve`.
import fs from 'node:fs';
import path from 'node:path';
import { ADAPTER_IDS, adapterOf, isAgentId } from '../agents/index.js';
import { agentState, agentVersion, forgetVersions } from '../agents/agents.js';
import { tooOld } from '../agents/assistant-launch.js';
import { globalMainAgent } from '../core/config.js';
import { commandExists } from '../core/registry.js';
import { dataDir, dataPath, readJson } from '../core/store-io.js';
import { validRunId } from '../appdata/guards.js';
import { continuePlan, sessionPlan } from './session.js';
import { assistantRaw } from './assistant-env.js';
import { presetText, isPreset, prepareAssistantDir } from './assistant.js';

/** pty:open kinds allowed in the Assistant's folder. */
export const ASSISTANT_KINDS = new Set(['assistant', 'continue', 'takeover']);
export const NEW_TITLE = 'New conversation';

/** Can this agent be the Assistant in a terminal (its adapter gives it the tools and the marker for one session)? */
export const canAssist = (agent) => isAgentId(agent) && !!adapterOf(agent).assistant;

// ---------- which agent (223 e2) ----------

const old = new Map(); // agent → the version its CLI says is below minVersion (known after versionBlock)
/** Why an installed agent cannot be the Assistant here (one sentence for the picker), or null. */
export function assistantBlocked(agent) {
  if (!canAssist(agent)) return `${isAgentId(agent) ? adapterOf(agent).label : 'This agent'} cannot get the Assistant’s tools for one session yet.`;
  const part = adapterOf(agent).assistant;
  return part.blocked?.() || (old.has(agent) ? part.minVersion.text : null);
}
/** The same after asking its CLI for the version (≤ 5 s, kept per binary) – before a new conversation. */
export async function versionBlock(agent) {
  const part = canAssist(agent) ? adapterOf(agent).assistant : null;
  if (!part?.minVersion) return null;
  const bin = agentState(agent)?.path;
  const v = bin ? await agentVersion(bin) : null;
  if (!tooOld(part, v)) return old.delete(agent), null;
  old.set(agent, v);
  forgetVersions(); // updated meanwhile: the next look asks again (its launcher may keep its date)
  return part.minVersion.text;
}
const CHECK_MS = 10 * 60_000;
let checkedAt = 0;
function checkVersions() {
  if (Date.now() - checkedAt < CHECK_MS) return;
  checkedAt = Date.now();
  for (const id of ADAPTER_IDS) versionBlock(id).catch(() => {});
}

/** Installed? – like the picker of New session (sessionAgentInfo). → { found, state }. */
function installed(agent) {
  const st = agentState(agent);
  const found = commandExists(adapterOf(agent).newSessionCommand(null)) || !!st?.installed;
  return { found, state: !found ? 'missing' : st?.state === 'signed-out' ? 'signed-out' : 'ready' };
}
export const canStart = (agent) => canAssist(agent) && !assistantBlocked(agent) && installed(agent).found;

/** The agent the user picked last, for every page and device: assistant-agent.json next to the Assistant's history. */
const pickFile = (create) => path.join(create ? dataDir(assistantRaw()) : dataPath(assistantRaw()), 'assistant-agent.json');
export function pickedAgent() {
  const a = readJson(pickFile(false), null)?.agent;
  return isAgentId(a) ? a : null;
}
export function rememberAgent(agent) {
  if (!canAssist(agent) || pickedAgent() === agent) return;
  const file = pickFile(true);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ agent, at: new Date().toISOString() }), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/**
 * The agent of a new conversation: the asked one, else the one picked last, else the global main agent, else Claude Code –
 * one that cannot start here is passed over (note: why, for the strip over the conversation).
 */
export function assistantTermAgent(want = null) {
  if (want != null) {
    if (!canAssist(want)) throw new Error(`the Assistant cannot run on ${isAgentId(want) ? adapterOf(want).label : 'this agent'} yet`);
    const why = assistantBlocked(want);
    if (why) throw new Error(why);
    return { agent: want };
  }
  const first = wantedAgent();
  for (const a of [first, globalMainAgent()]) if (canStart(a)) return { agent: a, ...(a === first ? {} : { note: whyNot(first) }) };
  return { agent: 'claude', ...(first === 'claude' ? {} : { note: whyNot(first) }) };
}
/** What a new conversation should run on when nothing else is asked for. */
export const wantedAgent = () => pickedAgent() || globalMainAgent();
const whyNot = (agent) => assistantBlocked(agent) || `${adapterOf(agent).label} is not installed on this computer.`;

/** The picker: every agent that keeps sessions, and the one a new conversation gets. → { agent, agents: [{ id, label, found, state, blocked? }] }. */
export function assistantAgents() {
  checkVersions();
  const agents = ADAPTER_IDS.filter((id) => !adapterOf(id).taskOnly).map((id) => {
    const st = installed(id);
    const blocked = st.found ? assistantBlocked(id) : null;
    return { id, label: adapterOf(id).label, ...st, ...(blocked ? { blocked } : {}) };
  });
  return { agent: assistantTermAgent().agent, agents };
}

/**
 * The plan of a session in the Assistant's folder. kind 'assistant': ref = { agent?, preset? } – a new conversation, its
 * first message only by the preset's id; 'continue': ref = the id of an ended one. → { plan, first } (first: null | {…}).
 */
export function assistantPlan(kind, ref) {
  const dir = prepareAssistantDir();
  if (kind === 'continue') {
    if (!validRunId(ref)) throw new Error('no such conversation of the Assistant');
    return { plan: continuePlan(dir, ref), first: null };
  }
  const o = ref && typeof ref === 'object' && !Array.isArray(ref) ? ref : {};
  if (o.preset != null && !isPreset(o.preset)) throw new Error('unknown preset');
  const plan = sessionPlan(dir, assistantTermAgent(o.agent ?? null).agent);
  plan.title = NEW_TITLE;
  return { plan, first: o.preset ? { prompt: presetText(o.preset, plan.agent) } : null };
}

/** The interface of one terminal host (createTermHost) for src/appdata/assistant.js. */
export function assistantHost({ terms, open, messagesOf, reply }) {
  return {
    rows: () => terms.list().filter((t) => t.dir === assistantRaw()),
    start: (ref) => open(null, null, assistantRaw(), 'assistant', ref, null),
    resume: (runId, running) => open(null, null, assistantRaw(), running ? 'takeover' : 'continue', runId, null),
    messages: (pty, since) => messagesOf(pty, since),
    reply: (pty, text, o) => reply(pty, text, o),
    key: (pty, key) => terms.write(pty, key) !== false,
    end: (pty) => terms.kill(pty),
  };
}
