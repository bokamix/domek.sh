/**
 * Renderer bridge contract (`window.ccs`) shared between Electron (`desktop/preload.cjs`)
 * and the browser/serve client (`desktop/renderer/web-api.js`).
 */

import type {
  AgentId,
  AgentListItem,
  BgPublicTask,
  ChatMessage,
  DiagEntry,
  InboxItem,
  LoggedMessage,
  MessageLogQuery,
  MessagePiece,
  PrReviews,
  ProjectEntry,
  RunRecord,
  SessionSummary,
  TaskConfig,
} from './domain.js';

/** Cleanup callback returned by event subscription methods. */
export type Unsubscribe = () => void;

/** Terminal viewport dimensions. */
export interface PtySize {
  cols: number;
  rows: number;
}

/** Standard `{ ok, error? }` result shape returned by mutating endpoints. */
export interface ActionResult {
  ok: boolean;
  error?: string;
  [key: string]: unknown;
}

/** Snapshot payload returned by `window.ccs.snapshot()`. */
export interface SnapshotPayload {
  now: string;
  daemon: { pid: number | null; running: boolean };
  discovery: {
    disabled: boolean;
    running: boolean;
    lastAt: string | null;
    lastLabel: string | null;
    added: number;
  };
  owned: number;
  others: number;
  active: number;
  canApprove: boolean;
  learnAt: number;
  projects: ProjectEntry[];
  homeDir: string | null;
  cached?: boolean;
}

/** Active sessions + Inbox summary returned by `window.ccs.active()`. */
export interface ActivePayload {
  now: string;
  active: SessionSummary[];
  /** Sessions open in a terminal outside domek.sh (219) – an older server does not send it. */
  external?: SessionSummary[];
  recent: SessionSummary[];
  recentMore: number;
  unreadMarks: Array<Record<string, unknown>>;
  inbox: number;
  inboxDirs: string[];
  /** ids of the messages to agents that did not arrive (an older server: missing) */
  undelivered?: string[];
  newOutputs: number;
  assistantDrafts: number;
  assistant: {
    dir: string;
    current: unknown;
    chats: unknown[];
    more: number;
  } | null;
  cached?: boolean;
}

/** Inbox view payload returned by `window.ccs.inbox()`. */
export interface InboxPayload {
  items: InboxItem[];
  count: number;
  newOutputs: number;
  assistantDrafts: number;
  homeSig: string | null;
  undelivered?: string[];
  cached?: boolean;
}

/** Chat / live terminal messages response shape. */
/** 210: one ping of the Assistant's panel (src/notify/pings.js). */
export interface AssistantPing {
  id: string;
  kind: 'approval' | 'question' | 'waiting' | 'input';
  project: string | null;
  dir: string | null;
  agent: string;
  agentName: string;
  session: string | null;
  runId: string | null;
  target: Record<string, unknown>;
  what: string;
  since: string;
  createdAt: string;
  state: 'open' | 'answered' | 'dismissed';
  closedBy?: 'panel' | 'elsewhere' | 'user';
  closedAt?: string;
  answer?: string;
  summary: { text: string; by: 'model' | 'fallback'; state: 'pending' | 'done'; at: string };
  replies: { id: string; label: string; suggested?: boolean }[];
  freeText: boolean;
}

export interface AssistantPingsPayload extends ActionResult {
  open: number;
  pings: AssistantPing[];
}

/** 228: a session left alone (src/notify/stale.js) – waiting > 24 h or finished and idle > 2 days. */
export interface AssistantStaleItem {
  id: string;
  kind: 'waiting' | 'abandoned';
  project: string | null;
  dir: string | null;
  agent: string;
  agentName: string;
  title: string | null;
  since: string;
  state: 'open' | 'snoozed' | 'closed';
  snoozedUntil?: string;
  waitingFor: { kind: string; text: string } | null;
  canReply: boolean;
  target: { type: 'term'; dir: string | null; pty: string | null; runId: string | null; agent: string; title: string };
  summary: { by?: 'model' | 'fallback'; state: 'pending' | 'done'; text: string; did: string; stopped: string; asks: string; recommendation: 'reply' | 'close' | 'leave' | null; why: string; reply: string; at: string | null; reason?: string; error?: string };
}

export interface AssistantStalePayload extends ActionResult {
  open: number;
  snoozed: number;
  items: AssistantStaleItem[];
  projects: { project: string | null; dir: string | null; ids: string[] }[];
}

export interface MessagesPayload {
  ok: boolean;
  entries?: ChatMessage[];
  bg?: BgPublicTask[];
  subagents?: Array<Record<string, unknown>>;
  shells?: Array<Record<string, unknown>>;
  total?: number;
  error?: string;
  cached?: boolean;
  [key: string]: unknown;
}

/** Web Push helper exposed on `window.ccs.webPush` in browser mode. */
export interface WebPushApi {
  id(): string | null;
  blocker(): 'needs-https' | 'ios-home-screen' | 'unsupported' | null;
  status(): Promise<{
    blocker: string | null;
    permission?: 'default' | 'denied' | 'granted';
    on: boolean;
    devices?: number;
    publicKey?: string | null;
  }>;
  enable(publicKey?: string | null): Promise<ActionResult & { id?: string }>;
  disable(): Promise<ActionResult>;
  test(): Promise<ActionResult>;
}

/** Offline cache controls exposed on `window.ccs.offline` in browser mode. */
export interface OfflineCacheApi {
  asOf(): number;
  clear(): Promise<void> | undefined;
}

/**
 * Full renderer API contract for `window.ccs`.
 * - Common properties (147) are required and available in both Electron and Web (`domek serve`).
 * - Electron-only properties (21) are optional and marked `Electron only`.
 * - Web-only properties (13) are optional and marked `Web / serve only`.
 */
export interface WindowCcsApi {
  // --- Initial / Shell / Snapshot ---
  initial(): Promise<Record<string, unknown>>;
  snapshot(): Promise<SnapshotPayload>;
  rendered(): Promise<void>;
  onChanged(fn: (kinds?: string[]) => void): Unsubscribe;
  onShell(fn: (version: string) => void): Unsubscribe;

  /** Electron only */
  setTheme?(mode: 'system' | 'light' | 'dark' | string, bg?: string): Promise<unknown>;
  /** Electron only */
  startDaemon?(): Promise<ActionResult>;
  /** Electron only */
  onCloseTab?(fn: () => void): Unsubscribe;
  /** Electron only */
  onAction?(fn: (action: unknown) => void): Unsubscribe;
  /** Electron only */
  setBadge?(inbox: number, working: number): Promise<void>;
  /** Electron only */
  notch?(): Promise<Record<string, unknown>>;
  /** Electron only */
  setNotch?(on: boolean): Promise<Record<string, unknown>>;
  /** Electron only */
  notchData?(d: unknown): void;
  /** Electron only */
  onNotchChanged?(fn: (on: boolean) => void): Unsubscribe;
  /** Electron only */
  onNotchTick?(fn: () => void): Unsubscribe;
  /** Electron only */
  notify?(opts: Record<string, unknown>): Promise<unknown>;

  // --- Projects & Discovery ---
  project(dir: string): Promise<Record<string, unknown>>;
  rescan(): Promise<Record<string, unknown>>;
  commandInfo(cmd: string): Promise<Record<string, unknown>>;
  defaultCommand(): Promise<string>;
  saveProject(dir: string, cmd?: string, opts?: Record<string, unknown>): Promise<ActionResult>;
  hideProject(dir: string): Promise<ActionResult>;
  unhideProject(dir: string): Promise<ActionResult>;
  configLocation(dir: string): Promise<Record<string, unknown>>;
  moveConfig(dir: string, to: 'project' | 'external' | string): Promise<ActionResult>;
  pendingInfo(dir: string): Promise<Record<string, unknown>>;
  approveProject(dir: string, sig?: string | null): Promise<ActionResult>;
  listHomeDirs(p?: string, opts?: Record<string, unknown>): Promise<Record<string, unknown>>;
  searchDirs(query: string): Promise<Record<string, unknown>>;
  suggestedProjects(): Promise<Array<Record<string, unknown>>>;
  createFolder(parent: string, name: string, opts?: Record<string, unknown>): Promise<ActionResult & { path?: string }>;
  overview(opts?: { days?: number; historyLimit?: number; filter?: 'all' | 'scheduled' | 'sessions' | string; before?: string }): Promise<Record<string, unknown>>;

  /** Electron only */
  pickFolder?(): Promise<string | null>;

  // --- Automations / Schedules / Journal / Review ---
  run(dir: string, runId: string): Promise<Record<string, unknown>>;
  runNow(dir: string, id: string): Promise<ActionResult & { run?: RunRecord }>;
  setEnabled(dir: string, id: string, enabled: boolean): Promise<ActionResult>;
  formOptions(): Promise<{ agents: AgentListItem[]; [key: string]: unknown }>;
  preview(text: string): Promise<Record<string, unknown>>;
  saveTask(dir: string, editId: string | null, values: Partial<TaskConfig> & Record<string, unknown>): Promise<ActionResult>;
  /** 234: the new-automation chat – op: ideas | ideasWait | save | describe | undo | runNow. */
  newAutomation(dir: string, op: string, arg?: Record<string, unknown>): Promise<Record<string, unknown>>;
  deleteTask(dir: string, id: string, opts?: Record<string, unknown>): Promise<ActionResult>;
  cloneForm(dir: string, id: string): Promise<Record<string, unknown>>;
  cloneSchedule(dir: string, id: string, opts?: Record<string, unknown>): Promise<ActionResult>;
  /** 220: pull requests that wait for the user's review (the local gh); refresh: ask GitHub again now. */
  prReviews(dir: string, opts?: { refresh?: boolean }): Promise<PrReviews>;
  journalUpdate(dir: string): Promise<ActionResult>;
  journalTimeline(dir: string, opts?: Record<string, unknown>): Promise<Record<string, unknown>>;
  journalTimelineAll(opts?: Record<string, unknown>): Promise<Record<string, unknown>>;
  journalBackfill(dir: string, opts?: Record<string, unknown>): Promise<ActionResult>;
  setMainAgent(dir: string, agent: AgentId | null): Promise<ActionResult>;
  reviewStart(dir: string): Promise<ActionResult>;
  reviewAct(dir: string, proposalId: string, action: string): Promise<ActionResult>;

  // --- History, Usage & Unread Marks ---
  deleteRun(dir: string, runId: string): Promise<ActionResult>;
  acceptNote(dir: string, runId: string, undo?: boolean): Promise<ActionResult>;
  renameSession(dir: string, ref: unknown, name: string): Promise<ActionResult>;
  setUnreadMark(key: string, on: boolean): Promise<ActionResult>;
  usage(opts?: { fresh?: boolean }): Promise<Record<string, unknown>>;
  /** 246: Stats – usage and work hygiene, all projects or one; export: the file to save instead (src/core/stats.js). */
  stats(opts?: { project?: string | null; fresh?: boolean; export?: 'csv' | 'json' }): Promise<Record<string, unknown>>;
  stopRun(dir: string, runId: string): Promise<ActionResult>;
  copyResume(dir: string, runId: string): Promise<ActionResult & { command?: string; copied?: boolean }>;

  // --- Active, Inbox & Declared I/O ---
  sessionAgents(dir: string): Promise<Record<string, unknown>>;
  active(opts?: Record<string, unknown>): Promise<ActivePayload>;
  inbox(): Promise<InboxPayload>;
  answerInput(runId: string, rid: string, answer: unknown): Promise<ActionResult>;
  answerUpload(runId: string, rid: string, name: string, bytes: ArrayBuffer | Uint8Array | Blob, text?: string): Promise<ActionResult>;
  markOutputSeen(runId: string, name: string): Promise<ActionResult>;
  paidApiDecide(dir: string, allow: boolean): Promise<ActionResult>;
  dismissMissing(runId: string, name: string): Promise<ActionResult>;
  outputPreview(runId: string, name: string): Promise<Record<string, unknown>>;
  outputOpen(runId: string, name: string, how?: 'open' | 'save' | 'reveal' | string): Promise<ActionResult>;

  // --- Chat Sessions ---
  chatOptions(): Promise<Record<string, unknown>>;
  chatStart(dir: string, opts?: Record<string, unknown>): Promise<ActionResult>;
  chatSend(dir: string, chatId: string, text: string | { text: string; attachments?: string[]; mid?: string; via?: string }): Promise<ActionResult>;
  chatEvents(dir: string, chatId: string, since?: number): Promise<MessagesPayload>;
  chatDecide(dir: string, chatId: string, requestId: string, decision: unknown): Promise<ActionResult>;
  chatStop(dir: string, chatId: string): Promise<ActionResult>;
  termDecide(key: string, requestId: string, decision: unknown): Promise<ActionResult>;
  chatEnd(dir: string, chatId: string): Promise<ActionResult>;

  // --- Assistant ---
  /** 223: pty – its live terminal session; without it the conversation is a chat. */
  assistantOpen(opts?: Record<string, unknown>): Promise<ActionResult & { dir?: string; chatId?: string; pty?: string; agent?: string }>;
  assistantDrafts(opts?: Record<string, unknown>): Promise<Record<string, unknown>>;
  assistantChats(opts?: Record<string, unknown>): Promise<Record<string, unknown>>;
  assistantDraftApprove(id: string, edits?: Record<string, unknown>): Promise<ActionResult>;
  assistantDraftEdit(id: string, edits?: Record<string, unknown>): Promise<ActionResult>;
  assistantDraftReject(id: string): Promise<ActionResult>;
  // 210: the Assistant's panel – pings of Inbox events, quick replies (a click = consent, no draft)
  assistantPings(opts?: { limit?: number; openOnly?: boolean }): Promise<AssistantPingsPayload>;
  assistantPingReply(opts: { pingId: string; choice?: string | number; text?: string }): Promise<ActionResult & { ping?: AssistantPing; gone?: boolean }>;
  assistantPingDismiss(pingId: string): Promise<ActionResult>;
  assistantStale(opts?: { all?: boolean; scan?: boolean }): Promise<AssistantStalePayload>;
  assistantStaleSnooze(o: { id: string; ms?: number }): Promise<ActionResult & { item?: AssistantStaleItem }>;
  assistantStaleReply(o: { id: string; text?: string; suggested?: boolean }): Promise<ActionResult & { item?: AssistantStaleItem; gone?: boolean }>;
  assistantStaleEnd(o: { id: string }): Promise<ActionResult & { gone?: boolean }>;

  // --- External Sessions & Sub-agents ---
  externalSession(dir: string, agent: AgentId, id: string, since?: number): Promise<MessagesPayload>;
  subagentThread(dir: string, kind: string, ref: unknown, agentId: string): Promise<Record<string, unknown>>;
  externalContinue(dir: string, agent: AgentId, id: string, text: string, opts?: Record<string, unknown>): Promise<ActionResult>;

  // --- Built-in PTY Terminals ---
  ptyOpen(dir: string | null, kind: string, ref?: unknown, size?: PtySize | null): Promise<ActionResult & { id?: string; total?: number }>;
  ptyWrite(id: string, d: string): void;
  ptyResize(id: string, cols: number, rows: number): void;
  ptyKill(id: string): void;
  ptyAttach(id: string, size?: PtySize | null, from?: number | null): Promise<ActionResult & { buffer?: string; total?: number; reset?: boolean; gone?: boolean; cached?: boolean }>;
  ptyDetach(id: string): void;
  ptyMessages(id: string, since?: number, sent?: string[]): Promise<MessagesPayload>;
  ptySubagent(id: string, agentId: string): Promise<Record<string, unknown>>;
  ptyWatch(id: string): void;
  ptyReply(id: string, text: string, opts?: { mid?: string; via?: string }): Promise<ActionResult>;
  ptyAnswer(id: string, qid: string, answers: unknown): Promise<ActionResult>;
  onPtyData(fn: (id: string, data: string) => void): Unsubscribe;
  onPtyExit(fn: (id: string, info: { exitCode?: number | null; signal?: number | string | null; lost?: boolean }) => void): Unsubscribe;
  onPtyReset(fn: (id: string) => void): Unsubscribe;

  /** A message typed into a session, confirmed; `again`: the session restarted, send all of it; `done`: it has it already. */
  ptyWriteAck(id: string, d: string, key?: string | null, msg?: MessagePiece | null): Promise<ActionResult & { offline?: boolean; timeout?: boolean; unconfirmed?: boolean; duplicate?: boolean; again?: boolean; done?: boolean }>;

  // --- Log of messages sent to agents ---
  messageLog(opts?: MessageLogQuery): Promise<{ ok: boolean; messages: LoggedMessage[]; undelivered: number; removed?: string[]; error?: string }>;
  messageLogRemove(id: string): Promise<ActionResult>;
  messageReport(items: Partial<LoggedMessage>[]): Promise<{ ok: boolean; states: Record<string, string> }>;

  // --- Files, Git Changes, Linked Files & Task Files ---
  listDir(dir: string, rel?: string): Promise<Record<string, unknown>>;
  listAllFiles(dir: string): Promise<Record<string, unknown>>;
  readFile(dir: string, rel: string): Promise<Record<string, unknown>>;
  gitStatus(dir: string): Promise<Record<string, unknown>>;
  gitDiff(dir: string, rel?: string, opts?: Record<string, unknown>): Promise<Record<string, unknown>>;
  gitStage(dir: string, rel: string): Promise<ActionResult>;
  gitUnstage(dir: string, rel: string): Promise<ActionResult>;
  gitRevert(dir: string, rel: string): Promise<ActionResult>;
  openFile(dir: string, rel: string): Promise<ActionResult>;
  revealFile(dir: string, rel: string): Promise<ActionResult>;
  linkedFile(src: unknown, p: string, opts?: Record<string, unknown>): Promise<Record<string, unknown>>;
  linkedDownload(src: unknown, p: string): Promise<ActionResult>;
  taskFiles(dir: string, id: string): Promise<Record<string, unknown>>;
  deleteTaskFile(dir: string, id: string, name: string): Promise<ActionResult>;

  /** Electron only */
  fileData?(dir: string, rel: string): Promise<Record<string, unknown>>;
  /** Electron only */
  linkedData?(src: unknown, p: string): Promise<Record<string, unknown>>;
  /** Electron only */
  linkedOpen?(src: unknown, p: string): Promise<ActionResult>;
  /** Electron only */
  linkedReveal?(src: unknown, p: string): Promise<ActionResult>;
  /** Electron only */
  pickAttachments?(dir: string, chatId: string): Promise<ActionResult>;
  /** Electron only */
  attachData?(dir: string, chatId: string, name: string, bytes: ArrayBuffer | Uint8Array): Promise<ActionResult>;
  /** Electron only */
  termFileData?(dir: string, termId: string, name: string, bytes: ArrayBuffer | Uint8Array): Promise<ActionResult>;
  /** Electron only */
  termImageData?(dir: string, termId: string, name: string, bytes: ArrayBuffer | Uint8Array): Promise<ActionResult>;
  /** Electron only */
  pickTaskFiles?(dir: string, id: string): Promise<ActionResult>;
  /** Electron only */
  taskFileData?(dir: string, id: string, name: string, bytes: ArrayBuffer | Uint8Array): Promise<ActionResult>;

  /** Web / serve only */
  uploadFile?(kind: 'chat' | 'task' | 'term' | string, dir: string, ref: string, file: Blob & { name?: string }, onProgress?: (fraction: number) => void): Promise<ActionResult & { files?: Array<Record<string, unknown>> }>;
  /** Web / serve only */
  fileUrl?(dir: string, rel: string, opts?: { download?: boolean }): string;
  /** Web / serve only */
  downloadFile?(dir: string, rel: string): Promise<ActionResult>;
  /** Web / serve only */
  linkedUrl?(src: unknown, p: string, opts?: { download?: boolean }): string;
  /** Web / serve only */
  copyText?(text: string): Promise<boolean>;

  // --- Updates, Pairing, Remote & Notifications ---
  updateStatus(): Promise<Record<string, unknown>>;
  whatsNew(): Promise<Record<string, unknown>>;
  dismissUpdate(version: string): Promise<ActionResult>;
  runUpdate(): Promise<ActionResult>;
  restartApp(): Promise<ActionResult>;
  stopOldProcesses(): Promise<ActionResult>;
  setUpdateMode(mode: string): Promise<ActionResult>;
  dismissAutoFailure(): Promise<ActionResult>;
  pairingInfo(): Promise<Record<string, unknown>>;
  serveAddresses(): Promise<Record<string, unknown>>;
  enableTailscaleServe(): Promise<ActionResult>;
  ntfySettings(): Promise<Record<string, unknown>>;
  setNtfySettings(v: Record<string, unknown>): Promise<ActionResult>;
  ntfyTest(v?: Record<string, unknown>): Promise<ActionResult>;
  telegramSettings(): Promise<Record<string, unknown>>;
  setTelegramSettings(v: Record<string, unknown>): Promise<ActionResult>;
  telegramPair(): Promise<ActionResult>;
  telegramUnpair(): Promise<ActionResult>;
  telegramTest(): Promise<ActionResult>;

  /** Web / serve only */
  webPush?: WebPushApi;
  /** Web / serve only */
  pushLive?(): boolean;
  /** Web / serve only */
  onConn?(fn: (connected: boolean) => void): Unsubscribe;
  /** Web / serve only */
  connected?(): boolean;
  /** Web / serve only */
  offline?: OfflineCacheApi;
  /** Web / serve only */
  reconnectNow?(): void;
  /** Web / serve only */
  onOldServer?(fn: (old: boolean) => void): Unsubscribe;

  // --- Learn, Settings, Agents & Context ---
  learnState(): Promise<Record<string, unknown>>;
  learnMark(id: string, action: 'done' | 'skip' | 'undo' | 'auto' | 'dismissHint' | 'showHint' | string): Promise<ActionResult>;
  hermesSubagents(): Promise<Record<string, unknown>>;
  setHermesSubagents(n: number): Promise<ActionResult>;
  sessionSettings(): Promise<Record<string, unknown>>;
  setSessionSettings(v: Record<string, unknown>): Promise<ActionResult>;
  agents(): Promise<Record<string, unknown>>;
  agentsCheck(): Promise<Record<string, unknown>>;
  contextStatus(dir?: string | null): Promise<Record<string, unknown>>;
  contextPlan(dir: string | null, code: string, item?: unknown, opts?: Record<string, unknown>): Promise<Record<string, unknown>>;
  contextApply(dir: string | null, code: string, item?: unknown, opts?: Record<string, unknown>): Promise<ActionResult>;
  contextUndo(dir: string | null, id?: string | null): Promise<ActionResult>;

  // --- Diagnostics & Bug Reporting ---
  diagStatus(): Promise<Record<string, unknown>>;
  diagReport(events: Array<Partial<DiagEntry> & Record<string, unknown>>): Promise<ActionResult>;
  diagExport(): Promise<Record<string, unknown>>;
  diagOpenFolder(): Promise<ActionResult>;
  bugReport(o?: Record<string, unknown>): Promise<Record<string, unknown>>;
  bugReportUrl(o?: Record<string, unknown>): Promise<Record<string, unknown>>;
  bugSaveDiagnostics(): Promise<ActionResult>;
  bugSend(o?: Record<string, unknown>): Promise<ActionResult>;

  // --- Local Dictation ---
  dictationStatus(): Promise<Record<string, unknown>>;
  dictationSettings(patch: Record<string, unknown>): Promise<ActionResult>;
  dictationDownload(id: string): Promise<ActionResult>;
  dictationCancel(id: string): Promise<ActionResult>;
  dictationDelete(id: string): Promise<ActionResult>;
  dictationTranscribe(wav: ArrayBuffer | Uint8Array | Blob, opts?: { partial?: boolean; language?: string }): Promise<ActionResult & { text?: string }>;
  dictationLive: boolean;
}

declare global {
  interface Window {
    ccs?: WindowCcsApi;
  }
}
