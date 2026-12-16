/**
 * Shared domain types for domek.sh.
 * Describes the core data structures used across src/, bin/, and desktop/.
 */

/** Identifier of a supported AI agent adapter. */
export type AgentId = 'claude' | 'hermes' | 'antigravity' | 'codex';

/** Permission mode for unattended automation runs (`src/config.js`). */
export type PermissionMode =
  | 'auto'
  | 'acceptEdits'
  | 'dontAsk'
  | 'plan'
  | 'default'
  | 'bypassPermissions';

/** Permission mode for interactive chat sessions (`src/chat.js`). */
export type ChatPermissionMode =
  | 'ask'
  | 'acceptEdits'
  | 'auto'
  | 'plan'
  | 'dontAsk'
  | 'bypassPermissions'
  | 'rules'
  | 'yolo';

/** Reasoning effort level (`src/config.js`). */
export type EffortLevel = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

/** Token usage counts normalized across agents (`src/usage.js`). */
export interface UsageTokens {
  input: number;
  output: number;
  cacheRead: number | null;
}

/** Billing classification recorded on a run (`src/billing.js`). */
export interface RunBilling {
  label?: string;
  kind?: string | null;
  paid?: boolean;
  overage?: boolean;
  blocked?: boolean;
}

/** Origin metadata when an agent starts a run or session via MCP. */
export interface RunOrigin {
  by: 'mcp' | string;
  client?: string | null;
  run?: string | null;
  task?: string | null;
}

/** Verifier state attached to an automation run (`src/verify.js`). */
export interface RunVerify {
  state?: 'pending' | 'running' | 'done' | 'error' | string;
  status?: 'done' | 'warning' | 'error' | string;
  summary?: string | null;
  costUsd?: number | null;
}

/** Session recap generated after an interactive session finishes. */
export interface RunRecap {
  state?: 'pending' | 'running' | 'done' | 'error' | string;
  summary?: string | null;
  costUsd?: number | null;
}

/** Declared input type for an automation (`src/config.js`). */
export type TaskInputType = 'file' | 'text' | 'choice';

/** Declared output type for an automation (`src/config.js`). */
export type TaskOutputType = 'file' | 'text' | 'json';

/** Normalized input declaration of an automation (`src/config.js`). */
export interface TaskInputDecl {
  name: string;
  type: TaskInputType;
  required: boolean;
  description: string;
  options?: string[];
  askBeforeStart: boolean;
  value?: string;
  path?: string;
}

/** Normalized output declaration of an automation (`src/config.js`). */
export interface TaskOutputDecl {
  name: string;
  type: TaskOutputType;
  required: boolean;
  description: string;
}

/** Default settings inherited by automations in `domek.json`. */
export interface ProjectDefaults {
  agent?: AgentId;
  permissionMode?: PermissionMode;
  model?: string | null;
  effort?: EffortLevel | null;
  verify?: boolean;
  verifyModel?: string;
  timeoutMin?: number;
  inputWaitMinutes?: number;
  pauseAfterErrors?: number;
  allowAgentFiles?: boolean;
}

/** Guard configuration in `domek.json`. */
export interface ProjectGuardConfig {
  allowPushTo?: string[];
}

/** Raw project configuration stored in `domek.json`. */
export interface ProjectConfig {
  $comment?: string;
  command?: string;
  mainAgent?: AgentId;
  journal?: boolean;
  allowPaidApi?: boolean;
  guard?: ProjectGuardConfig;
  defaults?: ProjectDefaults;
  schedules: Array<Partial<TaskConfig> & Record<string, unknown>>;
  [key: string]: unknown;
}

/** Normalized automation entry returned by `normalize()` in `src/config.js`. */
export interface TaskConfig {
  index: number;
  id: string;
  name: string;
  schedule: string;
  prompt: string;
  timeoutMin: number;
  enabled: boolean;
  model: string | null;
  permissionMode: PermissionMode;
  effort: EffortLevel | null;
  catchUp: boolean;
  verify: boolean;
  verifyModel: string;
  check: string | null;
  cwd: string | null;
  webhook: boolean;
  agent: AgentId;
  command: string;
  claudeCommand: string;
  outputs: TaskOutputDecl[];
  inputs: TaskInputDecl[];
  files: string[];
  inputWaitMinutes: number;
  pauseAfterErrors: number;
  allowAgentFiles: boolean;
  parsed: unknown | null;
  error: string | null;
  warning: string | null;
}

/** Lifecycle status of a run or session record (`src/runner.js`, `src/store.js`, `src/session.js`). */
export type RunStatus =
  | 'running'
  | 'success'
  | 'error'
  | 'warning'
  | 'stopped'
  | 'interrupted'
  | 'missed'
  | 'waiting_input'
  | 'waiting_approval';

/** Persisted metadata for an automation run, chat, or terminal session (`runs/<id>.json`). */
export interface RunRecord {
  id: string;
  kind?: 'session' | 'run';
  mode?: 'chat' | null;
  scheduleId?: string | null;
  name?: string;
  nameLocked?: boolean;
  autoName?: string | null;
  nameRev?: number;
  prompt?: string;
  schedule?: string;
  model?: string | null;
  effort?: EffortLevel | null;
  permissionMode?: PermissionMode | ChatPermissionMode;
  verifyCfg?: {
    enabled: boolean;
    model: string;
    check: string | null;
  };
  trigger?: string | null;
  origin?: RunOrigin | null;
  via?: string | null;
  inputFile?: string;
  webhookFiles?: Array<Record<string, unknown>>;
  scheduledFor?: string | null;
  cwd?: string;
  project?: string;
  agent?: AgentId | 'shell';
  command?: string;
  claudeCommand?: string;
  verifyCommand?: string;
  timeoutMin?: number | null;
  allowAgentFiles?: boolean;
  sessionId?: string | null;
  sessionIds?: string[];
  sessionSources?: Record<string, string | null>;
  parentRunId?: string | null;
  parentSessionId?: string | null;
  parentName?: string | null;
  startedAt: string | null;
  finishedAt?: string | null;
  resumedAt?: string | null;
  status: RunStatus;
  pid?: number | null;
  hostPid?: number | null;
  detached?: boolean | Record<string, unknown>;
  timedOut?: boolean;
  stoppedBy?: string;
  stoppedAt?: string;
  pendingStart?: boolean;
  waitingFor?: string[];
  taskFiles?: string[];
  fileWarnings?: string[];
  outputsDeclared?: string[];
  inputsDeclared?: string[];
  costUsd?: number | null;
  costBefore?: number | null;
  tokens?: UsageTokens | null;
  billing?: RunBilling | null;
  result?: string | null;
  error?: string | null;
  hint?: string | null;
  verify?: RunVerify | null;
  recap?: RunRecap | null;
  chat?: {
    open?: boolean;
    resumable?: boolean;
    mids?: string[];
    [key: string]: unknown;
  };
  turn?: {
    pid?: number | null;
    startedAt?: string | null;
    errAt?: number;
    stopping?: boolean;
  } | null;
  [key: string]: unknown;
}

/** Project summary entry returned by `snapshot().projects` (`src/appdata.js`). */
export interface ProjectEntry {
  dir: string;
  name: string;
  exists: boolean;
  hasConfig: boolean;
  configError: string | null;
  pending: boolean;
  schedules: number;
  enabled: number;
  invalid: number;
  runs: number;
  done: number;
  warning: number;
  error: number;
  missed: number;
  stopped?: number;
  active: number;
  recent?: {
    warning: number;
    error: number;
  };
  lastProblem?: unknown | null;
  lastActivity?: string | null;
  addedAt?: string | null;
  owner: string | null;
  next: string | null;
  nextLabel: string | null;
  last: SessionSummary | null;
}

/** Unified display state of a session in the UI (`src/appdata.js`). */
export type SessionState =
  | 'working'
  | 'waiting'
  | 'idle'
  | 'open'
  | 'sleeping'
  | 'detached'
  | 'elsewhere'
  | 'done';

/** Kind of session or activity row across history and active views. */
export type SessionKind = 'session' | 'chat' | 'term' | 'run' | 'external' | 'shell';

/** Summary row representing a run, chat, terminal, or external session. */
export interface SessionSummary {
  id?: string;
  runId?: string | null;
  pty?: string;
  dir?: string;
  project?: string;
  kind?: SessionKind | string | null;
  type?: 'chat' | 'session' | 'run' | 'term' | string;
  mode?: 'chat' | null;
  chatOpen?: boolean | null;
  open?: boolean;
  source?: string | null;
  scheduleId?: string | null;
  name?: string;
  title?: string;
  named?: boolean;
  nameLocked?: boolean;
  promptTitle?: boolean;
  outcome?: string;
  status?: RunStatus;
  state?: SessionState;
  trigger?: string | null;
  origin?: RunOrigin | null;
  home?: boolean;
  approvals?: number;
  detached?: boolean | Record<string, unknown>;
  startedAt: string | null;
  finishedAt?: string | null;
  lastAt?: string | null;
  when?: string | null;
  agent: AgentId | 'shell';
  costUsd?: number | null;
  billing?: RunBilling;
  summary?: string;
  facts?: Record<string, unknown> | null;
  parent?: {
    runId: string;
    title: string;
  };
  canBranch?: boolean;
}

/** Uploaded file attachment metadata on a user chat message (`src/chat.js`). */
export interface ChatAttachment {
  name: string;
  path: string;
  size: number | null;
  kind: string;
}

/** Image reference inside a user prompt (`src/chat.js`). */
export interface ChatImageRef {
  n: number;
  path: string;
}

/** File produced or edited during a turn (`src/chat.js`). */
export interface ChatOutputFile {
  path: string;
  name: string;
  size: number | null;
  kind: string;
  source: 'outbox' | 'edited';
}

/** Sub-agent reference attached to a tool entry in Messages (`src/chat.js`). */
export interface ChatToolAgentRef {
  id: string;
  type?: string;
  description?: string;
  background?: boolean;
  agentId?: string;
  hermes?: boolean;
  tasks?: Array<Record<string, unknown>>;
}

/** Background shell reference attached to a tool entry in Messages (`src/chat.js`). */
export interface ChatToolShellRef {
  id: string;
  command: string;
  description: string;
  hermes?: boolean;
}

/** Normalized entry in a chat or live session Messages stream (`chatEntries` in `src/chat.js`). */
export type ChatMessage =
  | {
      role: 'user';
      text: string;
      from?: 'assistant';
      attachments?: ChatAttachment[];
      images?: ChatImageRef[];
    }
  | {
      role: 'assistant';
      text: string;
    }
  | {
      type: 'tool';
      name: string;
      summary: string;
      ok: boolean | null;
      agent?: ChatToolAgentRef;
      shell?: ChatToolShellRef;
      stopTask?: string;
    }
  | {
      type: 'note';
      kind: string;
      text: string;
    }
  | {
      type: 'mark';
      kind: string;
      text: string;
    }
  | {
      type: 'files';
      files: ChatOutputFile[];
    };

/** Category of an Inbox item (`src/appdata.js`, `src/io.js`, `src/billing.js`). */
export type InboxItemType =
  | 'approval'
  | 'input'
  | 'missing_output'
  | 'question'
  | 'waiting'
  | 'agent'
  | 'paid_api'
  | 'not_delivered'
  | 'output';

/** Source descriptor for an Inbox item. */
export interface InboxSource {
  kind: 'chat' | 'run' | 'terminal' | 'agent' | string;
  runId?: string | null;
  pty?: string | null;
  title: string;
  agent: AgentId | 'shell' | string;
}

/** Structured question payload for interactive session prompts in Inbox. */
export interface InboxQuestion {
  id: string;
  questions: Array<{
    question: string;
    header?: string;
    options?: Array<{ label: string; description?: string }>;
    multiSelect?: boolean;
  }>;
  since?: string | null;
}

/** Permission approval payload attached to an Inbox approval card. */
export interface InboxApproval {
  id: string;
  tool: string;
  title?: string;
  detail?: string;
  at?: string | null;
  [key: string]: unknown;
}

/** Item displayed in the cross-project Inbox (`inboxView` in `src/appdata.js`). */
export interface InboxItem {
  type: InboxItemType;
  key: string;
  dir: string | null;
  project: string | null;
  home?: boolean;
  source: InboxSource;
  what: string;
  since: string | null;
  chatId?: string;
  runId?: string;
  termKey?: string;
  requestId?: string;
  deferRun?: boolean;
  automation?: string | null;
  agent?: AgentId | string;
  reason?: string | null;
  checkedAt?: string | null;
  text?: string;
  approval?: InboxApproval;
  question?: InboxQuestion;
  /** not_delivered: the message (a long text cut – `more`) */
  message?: LoggedMessage;
  [key: string]: unknown;
}

/** Kind of background work tracked by `src/bg/`. */
export type BgTaskKind = 'subagent' | 'shell' | 'monitor' | 'cron' | 'process' | 'task';

/** State of a background task in `src/bg/core.js`. */
export type BgTaskState =
  | 'running'
  | 'waiting'
  | 'done'
  | 'error'
  | 'stopped'
  | 'unknown'
  | 'scheduled';

/** Adapter event fed into `src/bg/core.js` (`reduce` / `fold`). */
export type BgEvent =
  | {
      type: 'start';
      taskId: string;
      kind?: BgTaskKind;
      alias?: string | null;
      seq?: number;
      at?: string | null;
      title?: string | null;
      description?: string;
      command?: string;
      background?: boolean;
      endless?: boolean;
      scheduled?: boolean;
    }
  | {
      type: 'alias';
      taskId: string;
      alias: string;
      seq?: number;
      at?: string | null;
    }
  | {
      type: 'waiting';
      taskId: string;
      alias?: string | null;
      seq?: number;
      at?: string | null;
      outputFile?: string | null;
    }
  | {
      type: 'end';
      taskId: string;
      status?: 'done' | 'error' | 'stopped';
      alias?: string | null;
      seq?: number;
      at?: string | null;
      exitCode?: number | null;
      outputFile?: string | null;
      weak?: boolean;
      by?: string;
    }
  | {
      type: 'resume';
      taskId: string;
      alias?: string | null;
      seq?: number;
      at?: string | null;
      outputFile?: string | null;
    }
  | {
      type: 'progress';
      taskId: string;
      alias?: string | null;
      seq?: number;
      at?: string | null;
      outputFile?: string | null;
    }
  | {
      type: 'fire';
      taskId: string;
      alias?: string | null;
      seq?: number;
      at?: string | null;
      outputFile?: string | null;
    };

/** Settling policy passed to `settle()` in `src/bg/core.js`. */
export interface BgSettlePolicy {
  live?: boolean;
  now?: number;
  movedAt?: number | null;
  liveMs?: number;
  waitLiveMs?: number;
  staleMs?: number;
  liveWithoutSign?: boolean;
  quietLive?: 'stopped' | 'unknown';
}

/** Internal background task model produced by `src/bg/core.js`. */
export interface BgTask {
  key: string;
  harness: AgentId | string | null;
  kind: BgTaskKind;
  taskId: string;
  aliases: string[];
  anchor: string | null;
  parentKey: string | null;
  title: string | null;
  description: string;
  command: string;
  background: boolean;
  endless: boolean;
  state: BgTaskState;
  fires: number;
  lastFireAt: string | null;
  ended: boolean;
  startedAt: string | null;
  lastSignalAt: string | null;
  endedAt: string | null;
  exitCode: number | null;
  outputFile: string | null;
  why: string;
  type?: string | null;
  steps?: number | null;
  view?: string | null;
  agentId?: string | null;
  expiresAt?: string | null;
  schedule?: string;
}

/** Sanitized background task card exposed to UI clients (`bgPublic` in `src/bg/index.js`). */
export interface BgPublicTask {
  key: string;
  harness: AgentId | string;
  kind: BgTaskKind;
  taskId: string | null;
  anchor: string | null;
  aliases: string[];
  parentKey: string | null;
  type: string | null;
  description: string;
  command: string;
  state: BgTaskState;
  background: boolean;
  endless: boolean;
  startedAt: string | null;
  endedAt: string | null;
  steps: number | null;
  exitCode: number | null;
  view: string | null;
  expiresAt?: string | null;
  schedule?: string;
  fires?: number;
  lastFireAt?: string | null;
}

/** Adapter contract for external session discovery and import (`src/agents/index.js`). */
export interface AgentExternalAdapter {
  idOk(id: unknown): boolean;
  list(dir: string, opts?: Record<string, unknown>): Array<Record<string, unknown>>;
  view(dir: string, id: string, now?: Date): Record<string, unknown> | null;
  importEvents(dir: string, id: string): Array<Record<string, unknown>>;
  continueAsChat: boolean;
}

/** Adapter contract for unattended automation runs (`src/agents/index.js`). */
export interface AgentRunAdapter {
  args(opts: {
    projectDir: string;
    run: RunRecord;
    resume: boolean;
    io?: unknown;
    prompt?: string;
    pre?: string[];
  }): string[];
  io: boolean;
  promptOnStdin: boolean;
  stderrPerLeg: boolean;
  noSessionReason(run?: RunRecord): string;
}

/** Adapter contract for project review (`src/review.js`). */
export interface AgentReviewAdapter {
  args(run: RunRecord, usageFile?: string | null, pre?: string[]): string[];
  inlineFiles: boolean;
  stderrPerLeg: boolean;
}

/** Adapter contract for session branching. */
export interface AgentBranchAdapter {
  args(parentSessionId: string): string[];
}

/** Adapter contract for headless chat sessions (`src/chat.js`). */
export interface AgentChatAdapter {
  readonly modes: readonly string[];
  readonly defaultMode: string;
  toolLists: boolean;
  approvals: boolean;
  subagents: boolean;
  checkCommandAtStart: boolean;
}

/** Adapter contract for live PTY session messages and sub-agents. */
export interface AgentLiveAdapter {
  messagesSource: string;
  needsSessionId: boolean;
  typeFirstMessage: boolean;
  idWhileRunning: boolean;
  screenQuestions: boolean;
  messages(info: Record<string, unknown>, since?: number): unknown;
  subagentThread(info: Record<string, unknown>, agentId: string): unknown;
  firstPromptArgs(prompt: string): string[];
}

/** Adapter contract for session background work (`src/bg/`). */
export interface AgentBgAdapter {
  session(
    entries: ChatMessage[],
    opts?: Record<string, unknown>,
  ): { bg: BgPublicTask[]; subagents: Array<Record<string, unknown>>; shells?: Array<Record<string, unknown>> };
  tasks(entries: ChatMessage[], opts?: Record<string, unknown>): BgTask[];
  history(run: RunRecord, events?: Array<Record<string, unknown>>): BgPublicTask[];
}

/** Full agent adapter contract verified by `ADAPTER_CONTRACT` in `src/agents/index.js`. */
export interface AgentAdapter {
  id: AgentId;
  label: string;
  short: string;
  bin: string;
  tag: string;
  modelPlaceholder: string;
  freeModel: boolean;
  bypassOnly: boolean;
  noSessionIdMessage: string;
  noCostNote: string;
  logFile?: string | null;
  taskOnly?: boolean;
  defaultCommand(): string;
  newSessionCommand(projectCommand?: string | null): string;
  sessionCommand(run: RunRecord, projectCommand?: string | null): string;
  startArgs(opts: { parts: string[]; extra: string[] }): { argv: string[]; sessionId: string | null };
  continueArgs(opts: { parts: string[]; run: RunRecord }): string[];
  wakeArgs(opts: { parts: string[]; run: RunRecord }): string[];
  nameArgs(run: RunRecord): string[];
  readTranscript(opts: { run: RunRecord; projectDir?: string }): Promise<{ t: Record<string, unknown> | null }> | { t: Record<string, unknown> | null };
  transcriptFile(sessionId: string | null | undefined): string | null;
  storedEvents(sessionId: string | null | undefined): Array<Record<string, unknown>>;
  liveFirstPrompt(sessionId: string | null | undefined): string;
  modelLabel(model: string | null | undefined): string | null;
  external: AgentExternalAdapter;
  run: AgentRunAdapter;
  review: AgentReviewAdapter | null;
  branch: AgentBranchAdapter | null;
  chat: AgentChatAdapter | null;
  live: AgentLiveAdapter;
  bg: AgentBgAdapter | null;
}

/** Renderer-safe agent metadata item returned by `agentList()` (`src/agents/index.js`). */
export interface AgentListItem {
  id: AgentId;
  label: string;
  short: string;
  bin: string;
  tag: string;
  freeModel: boolean;
  modelPlaceholder: string;
  bypassOnly: boolean;
  noCostNote: string;
  chat: boolean;
  chatModes: string[];
  review: boolean;
  continueAsChat: boolean;
  messagesSource: string;
}

/** One write of a message from a send field (`text` with the first piece of every attempt; `more`: the piece goes on). */
export interface MessagePiece {
  id: string;
  i: number;
  of: number;
  text?: string;
  sent?: string;
  at?: number;
  via?: string;
  more?: boolean;
}

/** A pull request that waits for the user's review (`src/files/pulls.js`); title and author are other people's text. */
export interface PullRequest {
  number: number;
  url: string;
  repo: string;
  title: string;
  author: string;
  createdAt: string | null;
  draft: boolean;
  /** the fixed prompt of "Review" – the number and the address only */
  prompt?: string;
}

/** The "Needs your review" card (`src/sessions/pr-review.js`). */
export type PrReviews =
  | { ok: true; prs: PullRequest[]; more: boolean; agent: AgentId; at: number }
  | { ok: false; reason: string; error?: string; at?: number };

/** An entry of the log of messages sent to agents (`src/sessions/message-log.js`). */
export interface LoggedMessage {
  id: string;
  at: string;
  updatedAt: string;
  state: 'pending' | 'arrived' | 'failed' | 'unconfirmed';
  reason: string | null;
  text: string;
  kind: 'session' | 'chat' | 'assistant';
  via: string | null;
  dir: string | null;
  runId: string | null;
  sessionId: string | null;
  agent: string | null;
  title: string | null;
  attempts: number;
  sent: boolean;
  /** names of attached files (not kept – sent again, they are attached again) */
  files?: string[];
  /** the app's views: its conversation is not in domek.sh any more / was never known */
  gone?: boolean;
  /** the text is cut (the Inbox) – messageLog({ ids }) has all of it */
  more?: boolean;
}

export interface MessageLogQuery {
  ids?: string[];
  states?: LoggedMessage['state'][];
  dir?: string;
  runId?: string;
  since?: number;
  limit?: number;
}

/** WebSocket protocol message exchanged between `src/serve.js` and `desktop/renderer/web-api.js`. */
export type WsEvent =
  | { t: 'shell'; args: [string]; caps?: string[] }
  | { t: 'reply'; req: number; result: unknown }
  | { t: 'changed'; args?: [string[]] }
  | { t: 'pty:data'; args: [string, string] }
  | { t: 'pty:exit'; args: [string, { exitCode?: number | null; signal?: number | string | null; returned?: boolean; lost?: boolean }] }
  | { t: 'pty:returned'; args: [string, ...unknown[]] }
  | { t: 'pty:reset'; args: [string] }
  | { t: 'pty:open'; req?: number; args: [string | null, string, unknown, { cols: number; rows: number } | null] }
  | { t: 'pty:attach'; req?: number; args: [string, { cols: number; rows: number } | null, number | null] }
  | { t: 'pty:detach'; id: string }
  | { t: 'pty:write'; id: string; d: string; req?: number; key?: string; msg?: MessagePiece }
  | { t: 'pty:resize'; id: string; cols: number; rows: number }
  | { t: 'pty:messages'; req?: number; id: string; since?: number; sent?: string[] }
  | { t: 'pty:subagent'; req?: number; id: string; agentId: string }
  | { t: 'pty:watch'; id: string }
  | { t: 'pty:reply'; req?: number; args: [string, string, { mid?: string; via?: string } | null] }
  | { t: 'pty:answer'; req?: number; args: [string, string, unknown] }
  | { t: 'pty:kill'; id: string }
  | { t: 'pty:start'; req?: number; args: [Record<string, unknown>] }
  | { t: 'pty:list'; req?: number; args?: [] }
  | { t: 'pty:rename'; req?: number; args: [string, unknown, string] }
  | { t: 'pty:catchup'; req?: number; args: [string[]] }
  | { t: 'mcp:start'; req?: number; args: [Record<string, unknown>] }
  | { t: 'mcp:messages'; req?: number; id: string; since?: number }
  | { t: 'ping'; req?: number; args?: [] };

/** Diagnostic severity level (`src/diag.js`). */
export type DiagLevel = 'error' | 'warn' | 'slow' | 'info' | 'debug';

/** Single structured diagnostic log line written by `src/diag.js`. */
export interface DiagEntry {
  t: string;
  lvl: DiagLevel;
  proc: string;
  pid: number;
  src: string;
  msg: string;
  ms?: number;
  stack?: string;
  ctx?: Record<string, string | number | boolean | null>;
  repeat?: number;
  v?: string | null;
  os?: string;
}
