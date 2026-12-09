// the registry of agent adapters – one module per agent (./claude.js, ./hermes.js, ./antigravity.js), listed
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

// getters, not values: the adapters import modules that import this one back, so whichever module loads first, an
// adapter may not be initialised yet while this file runs – it is looked up only when used
export const ADAPTERS = Object.freeze(
  Object.defineProperties(
    {},
    {
      claude: { get: () => claude, enumerable: true },
      hermes: { get: () => hermes, enumerable: true },
      antigravity: { get: () => antigravity, enumerable: true },
    },
  ),
);
export const ADAPTER_IDS = Object.freeze(['claude', 'hermes', 'antigravity']);

/** An agent id as given → the registry's id ('claude' for none / unknown / "shell"). */
export const agentId = (a) => (typeof a === 'string' && Object.prototype.hasOwnProperty.call(ADAPTERS, a) ? a : 'claude');
/** The agent of a history entry / external row / live terminal ({ agent }). */
export const agentOf = (x) => agentId(x?.agent);
/** The adapter of an id or of an entry. */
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
  chat: { nullable: true, arrays: ['modes'], strings: ['defaultMode'], booleans: ['toolLists', 'approvals', 'subagents', 'checkCommandAtStart'] },
  live: { strings: ['messagesSource'], booleans: ['needsSessionId', 'typeFirstMessage', 'idWhileRunning', 'screenQuestions'], functions: ['messages', 'subagentThread', 'firstPromptArgs'] },
  // background work (src/bg) – null until the harness has an adapter there (Hermes e4, Antigravity e5)
  // history(run, events) – the tasks of a history entry that has ended (D15)
  bg: { nullable: true, functions: ['session', 'tasks', 'history'] },
});

/** An id of the registry as given (no fallback to Claude): checks of what a caller asked for. */
export const isAgentId = (a) => typeof a === 'string' && ADAPTER_IDS.includes(a);
/** Agents with a chat mode (chat.js) / that can run check domek, in the registry's order. */
export const chatAgentIds = () => ADAPTER_IDS.filter((id) => ADAPTERS[id].chat);
export const reviewAgentIds = () => ADAPTER_IDS.filter((id) => ADAPTERS[id].review);
/** "claude, hermes, antigravity" – the ids for an error message. */
export const idList = (ids = ADAPTER_IDS) => ids.join(', ');

/** What the desktop page knows of every agent (it does not import src/ – FORM_OPTIONS.agents). */
export const agentList = () =>
  ADAPTER_IDS.map((id) => {
    const a = ADAPTERS[id];
    return { id, label: a.label, short: a.short, bin: a.bin, tag: a.tag, freeModel: a.freeModel, modelPlaceholder: a.modelPlaceholder, bypassOnly: a.bypassOnly, noCostNote: a.noCostNote, chat: !!a.chat, chatModes: a.chat ? [...a.chat.modes] : [], review: !!a.review, continueAsChat: !!a.external.continueAsChat, messagesSource: a.live.messagesSource };
  });
