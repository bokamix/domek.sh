// @ts-check
// the registry of agent adapters – one module per agent (./claude.js, ./hermes.js, ./antigravity.js, ./codex.js), listed
// here. A new agent = a new adapter file + its line below + its AGENT_SETUP entry (src/agents.js: install, sign-in,
// the Agents screen). test/agent-adapters.test.js checks that every adapter has the fields in ADAPTER_CONTRACT.
//
// What is not an agent: "shell" (a plain login shell, session.js shellPlan) and mode "chat" (a way to talk to one).
// An entry with no agent or an unknown one is Claude's (that is what every entry before Hermes was) – agentOf().
//
// On the registry: session.js, external.js, appdata.js, journal.js, rename.js (108 e1) and terminal.js, runner.js, chat.js,
// review.js and the rest (108 e2). What still names an agent outside src/agents/ says why in a comment next to it
// (per-agent file formats, config files, install commands). The desktop page gets agentList() (FORM_OPTIONS.agents).
import claude from './claude.js';
import hermes from './hermes.js';
import antigravity from './antigravity.js';
import codex from './codex.js';
import { experimentalCodex } from '../core/brand.js';

/** @typedef {import('../../types/domain.d.ts').AgentId} AgentId */
/** @typedef {import('../../types/domain.d.ts').AgentAdapter} AgentAdapter */
/** @typedef {import('../../types/domain.d.ts').AgentListItem} AgentListItem */

// 189: Codex only with DOMEK_EXPERIMENTAL_CODEX=1 – without it "codex" is an unknown agent (as before 187)
const CODEX_ON = experimentalCodex();

// getters, not values: the adapters import modules that import this one back, so whichever module loads first, an
// adapter may not be initialised yet while this file runs – it is looked up only when used
/** @type {Readonly<Record<string, AgentAdapter>>} */
export const ADAPTERS = Object.freeze(
  Object.defineProperties(
    {},
    {
      claude: { get: () => claude, enumerable: true },
      hermes: { get: () => hermes, enumerable: true },
      antigravity: { get: () => antigravity, enumerable: true },
      ...(CODEX_ON ? { codex: { get: () => codex, enumerable: true } } : {}),
    },
  ),
);
/** @type {readonly AgentId[]} */
export const ADAPTER_IDS = Object.freeze(/** @type {AgentId[]} */ (['claude', 'hermes', 'antigravity', ...(CODEX_ON ? ['codex'] : [])]));

/**
 * An agent id as given → the registry's id ('claude' for none / unknown / "shell").
 * @param {unknown} a
 * @returns {AgentId}
 */
export const agentId = (a) => (typeof a === 'string' && Object.prototype.hasOwnProperty.call(ADAPTERS, a) ? /** @type {AgentId} */ (a) : 'claude');
/**
 * The agent of a history entry / external row / live terminal ({ agent }).
 * @param {{ agent?: unknown } | null | undefined} x
 * @returns {AgentId}
 */
export const agentOf = (x) => agentId(x?.agent);
/**
 * The adapter of an id or of an entry.
 * @param {AgentId | string | { agent?: unknown } | null | undefined} x
 * @returns {AgentAdapter}
 */
export const adapterOf = (x) => ADAPTERS[typeof x === 'string' || x == null ? agentId(x) : agentOf(x)];

/**
 * What every adapter has: value fields by type, functions by name, and the external part. Checked by the contract test –
 * add a field here when a caller starts to depend on it.
 */
export const ADAPTER_CONTRACT = Object.freeze({
  strings: ['id', 'label', 'short', 'bin', 'noSessionIdMessage', 'noCostNote'],
  optionalStrings: ['tag', 'modelPlaceholder'], // may be '' (the default agent has no tag; Claude's model is a list)
  booleans: ['freeModel', 'bypassOnly'],
  functions: ['defaultCommand', 'newSessionCommand', 'sessionCommand', 'startArgs', 'continueArgs', 'wakeArgs', 'nameArgs', 'readTranscript', 'transcriptFile', 'storedEvents', 'liveFirstPrompt', 'modelLabel'],
  external: { functions: ['idOk', 'list', 'view', 'importEvents'], booleans: ['continueAsChat'] },
  run: { functions: ['args', 'noSessionReason'], booleans: ['io', 'promptOnStdin', 'stderrPerLeg'] },
  // null = not for this agent (Claude Code reviews for it / no chat mode)
  review: { nullable: true, functions: ['args'], booleans: ['inlineFiles', 'stderrPerLeg'] },
  // 185: Branch – a copy of a session's conversation under a new id; null = the agent has no such thing (hidden)
  branch: { nullable: true, functions: ['args'] },
  chat: { nullable: true, arrays: ['modes'], strings: ['defaultMode'], booleans: ['toolLists', 'approvals', 'subagents', 'checkCommandAtStart'] },
  live: { strings: ['messagesSource'], booleans: ['needsSessionId', 'typeFirstMessage', 'idWhileRunning', 'screenQuestions'], functions: ['messages', 'subagentThread', 'firstPromptArgs'] },
  // background work (src/bg) – null until the harness has an adapter there (Hermes e4, Antigravity e5)
  // history(run, events) – the tasks of a history entry that has ended (D15)
  bg: { nullable: true, functions: ['session', 'tasks', 'history'] },
});

/**
 * 187 e1: an agent that runs automations only (adapter.taskOnly – Codex until its e2): no live session, no main
 * agent, no AGENT_SETUP entry. Session paths check sessionAgentOk().
 * @param {unknown} a
 * @returns {boolean}
 */
export const sessionAgentOk = (a) => typeof a === 'string' && ADAPTER_IDS.includes(/** @type {AgentId} */ (a)) && !ADAPTERS[a].taskOnly;
/**
 * An id of the registry as given (no fallback to Claude): checks of what a caller asked for.
 * @param {unknown} a
 * @returns {a is AgentId}
 */
export const isAgentId = (a) => typeof a === 'string' && ADAPTER_IDS.includes(/** @type {AgentId} */ (a));
/**
 * Agents with a chat mode (chat.js) / that can run check domek, in the registry's order.
 * @returns {AgentId[]}
 */
export const chatAgentIds = () => ADAPTER_IDS.filter((id) => ADAPTERS[id].chat);
/** @returns {AgentId[]} */
export const reviewAgentIds = () => ADAPTER_IDS.filter((id) => ADAPTERS[id].review);
/**
 * "claude, hermes, antigravity, codex" – the ids for an error message.
 * @param {readonly string[]} [ids]
 * @returns {string}
 */
export const idList = (ids = ADAPTER_IDS) => ids.join(', ');

/**
 * What the desktop page knows of every agent (it does not import src/ – FORM_OPTIONS.agents).
 * @returns {AgentListItem[]}
 */
export const agentList = () =>
  ADAPTER_IDS.map((id) => {
    const a = ADAPTERS[id];
    return { id, label: a.label, short: a.short, bin: a.bin, tag: a.tag, freeModel: a.freeModel, modelPlaceholder: a.modelPlaceholder, bypassOnly: a.bypassOnly, noCostNote: a.noCostNote, chat: !!a.chat, chatModes: a.chat ? [...a.chat.modes] : [], review: !!a.review, continueAsChat: !!a.external.continueAsChat, messagesSource: a.live.messagesSource };
  });
