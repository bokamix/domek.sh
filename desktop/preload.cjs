// Sandboxed preload (CommonJS): the only bridge between the renderer and the main process.
const { contextBridge, ipcRenderer } = require('electron');

const listen = (channel) => (fn) => {
  const h = (_e, ...args) => fn(...args);
  ipcRenderer.on(channel, h);
  return () => ipcRenderer.removeListener(channel, h);
};

// Only our own page gets the bridge. main.js also blocks navigation and checks every IPC sender – this is the
// second line: a foreign page that somehow loads in this window sees no window.ccs at all.
const ownPage = location.protocol === 'file:' && /\/renderer\/index\.html$/.test(location.pathname);

// 260 e3: the way to another computer (desktop/far.js) – for the page while it works on one (renderer/app/far-link.js)
if (ownPage) contextBridge.exposeInMainWorld('ccsFar', {
  call: (id, name, args) => ipcRenderer.invoke('far:call', id, name, args),
  upload: (id, route, params, bytes, type) => ipcRenderer.invoke('far:upload', id, route, params, bytes, type),
  preview: (id, route, params) => ipcRenderer.invoke('far:preview', id, route, params),
  save: (id, route, params, name) => ipcRenderer.invoke('far:save', id, route, params, name),
  openFile: (id, route, params, name) => ipcRenderer.invoke('far:openFile', id, route, params, name),
  wsOpen: (id, n) => ipcRenderer.send('far:wsOpen', id, n),
  wsSend: (n, text) => ipcRenderer.send('far:wsSend', n, text),
  wsTaken: (n, chars) => ipcRenderer.send('far:wsTaken', n, chars),
  wsClose: (n) => ipcRenderer.send('far:wsClose', n),
  onWs: listen('far:ws'),
});
// This computer: web-api.js makes it window.ccs while the page works on this one (which one it is: renderer/app/machine.js).
if (ownPage) contextBridge.exposeInMainWorld('ccsApp', {
  initial: () => ipcRenderer.invoke('ccs:initial'),
  setTheme: (mode, bg) => ipcRenderer.invoke('ccs:setTheme', mode, bg), // nativeTheme + the window background (bg: a preset's own)
  snapshot: () => ipcRenderer.invoke('ccs:snapshot'),
  startDaemon: () => ipcRenderer.invoke('ccs:startDaemon'), // "Start in background" (desktop only)
  project: (dir) => ipcRenderer.invoke('ccs:project', dir),
  run: (dir, runId) => ipcRenderer.invoke('ccs:run', dir, runId),
  runNow: (dir, id) => ipcRenderer.invoke('ccs:runNow', dir, id),
  prReviews: (dir, opts) => ipcRenderer.invoke('ccs:prReviews', dir, opts), // 220: pull requests waiting for your review
  journalUpdate: (dir) => ipcRenderer.invoke('ccs:journalUpdate', dir), // project journal "Update now"
  journalTimeline: (dir, opts) => ipcRenderer.invoke('ccs:journalTimeline', dir, opts), // 169: the Timeline view, page by page
  journalTimelineAll: (opts) => ipcRenderer.invoke('ccs:journalTimelineAll', opts), // 173: the Inbox's timeline (all projects)
  journalBackfill: (dir, opts) => ipcRenderer.invoke('ccs:journalBackfill', dir, opts), // 169 e2: Build history (start / stop)
  // main agent + check domek
  setMainAgent: (dir, agent) => ipcRenderer.invoke('ccs:setMainAgent', dir, agent),
  reviewStart: (dir) => ipcRenderer.invoke('ccs:reviewStart', dir),
  reviewAct: (dir, proposalId, action) => ipcRenderer.invoke('ccs:reviewAct', dir, proposalId, action),
  setEnabled: (dir, id, enabled) => ipcRenderer.invoke('ccs:setEnabled', dir, id, enabled),
  // task form
  formOptions: () => ipcRenderer.invoke('ccs:formOptions'),
  preview: (text) => ipcRenderer.invoke('ccs:preview', text),
  saveTask: (dir, editId, values) => ipcRenderer.invoke('ccs:saveTask', dir, editId, values),
  newAutomation: (dir, op, arg) => ipcRenderer.invoke('ccs:newAutomation', dir, op, arg),
  deleteTask: (dir, id, opts) => ipcRenderer.invoke('ccs:deleteTask', dir, id, opts),
  cloneForm: (dir, id) => ipcRenderer.invoke('ccs:cloneForm', dir, id),
  cloneSchedule: (dir, id, opts) => ipcRenderer.invoke('ccs:cloneSchedule', dir, id, opts),
  // history
  deleteRun: (dir, runId) => ipcRenderer.invoke('ccs:deleteRun', dir, runId),
  acceptNote: (dir, runId, undo) => ipcRenderer.invoke('ccs:acceptNote', dir, runId, undo),
  renameSession: (dir, ref, name) => ipcRenderer.invoke('ccs:renameSession', dir, ref, name),
  setUnreadMark: (key, on) => ipcRenderer.invoke('ccs:setUnreadMark', key, on), // 183
  usage: (opts) => ipcRenderer.invoke('ccs:usage', opts), // 184: tokens and cost
  stats: (opts) => ipcRenderer.invoke('ccs:stats', opts), // 246: Stats – usage and work hygiene
  stopRun: (dir, runId) => ipcRenderer.invoke('ccs:stopRun', dir, runId),
  copyResume: (dir, runId) => ipcRenderer.invoke('ccs:copyResume', dir, runId),
  rescan: () => ipcRenderer.invoke('ccs:rescan'),
  // projects
  commandInfo: (cmd) => ipcRenderer.invoke('ccs:commandInfo', cmd),
  defaultCommand: () => ipcRenderer.invoke('ccs:defaultCommand'),
  saveProject: (dir, cmd, opts) => ipcRenderer.invoke('ccs:saveProject', dir, cmd, opts),
  hideProject: (dir) => ipcRenderer.invoke('ccs:hideProject', dir),
  configLocation: (dir) => ipcRenderer.invoke('ccs:configLocation', dir), // 112 e2
  moveConfig: (dir, to) => ipcRenderer.invoke('ccs:moveConfig', dir, to),
  unhideProject: (dir) => ipcRenderer.invoke('ccs:unhideProject', dir),
  pendingInfo: (dir) => ipcRenderer.invoke('ccs:pendingInfo', dir),
  approveProject: (dir, sig) => ipcRenderer.invoke('ccs:approveProject', dir, sig),
  pickFolder: () => ipcRenderer.invoke('ccs:pickFolder'),
  // built-in terminal
  sessionAgents: (dir) => ipcRenderer.invoke('ccs:sessionAgents', dir),
  active: (opts) => ipcRenderer.invoke('ccs:active', opts),
  inbox: () => ipcRenderer.invoke('ccs:inbox'),
  // declared inputs / outputs (028)
  answerInput: (runId, rid, answer) => ipcRenderer.invoke('ccs:answerInput', runId, rid, answer),
  answerUpload: (runId, rid, name, bytes, text) => ipcRenderer.invoke('ccs:answerUpload', runId, rid, name, bytes, text),
  markOutputSeen: (runId, name) => ipcRenderer.invoke('ccs:markOutputSeen', runId, name),
  paidApiDecide: (dir, allow) => ipcRenderer.invoke('ccs:paidApiDecide', dir, allow),
  dismissMissing: (runId, name) => ipcRenderer.invoke('ccs:dismissMissing', runId, name),
  outputPreview: (runId, name) => ipcRenderer.invoke('ccs:outputPreview', runId, name),
  outputOpen: (runId, name, how) => ipcRenderer.invoke('ccs:outputOpen', runId, name, how),
  // chat sessions
  chatOptions: () => ipcRenderer.invoke('ccs:chatOptions'),
  chatStart: (dir, opts) => ipcRenderer.invoke('ccs:chatStart', dir, opts),
  chatSend: (dir, chatId, text) => ipcRenderer.invoke('ccs:chatSend', dir, chatId, text),
  chatEvents: (dir, chatId, since) => ipcRenderer.invoke('ccs:chatEvents', dir, chatId, since),
  chatDecide: (dir, chatId, requestId, decision) => ipcRenderer.invoke('ccs:chatDecide', dir, chatId, requestId, decision),
  chatStop: (dir, chatId) => ipcRenderer.invoke('ccs:chatStop', dir, chatId),
  termDecide: (key, requestId, decision) => ipcRenderer.invoke('ccs:termDecide', key, requestId, decision),
  chatEnd: (dir, chatId) => ipcRenderer.invoke('ccs:chatEnd', dir, chatId),
  // the Assistant (168)
  assistantOpen: (opts) => ipcRenderer.invoke('ccs:assistantOpen', opts),
  assistantDrafts: (opts) => ipcRenderer.invoke('ccs:assistantDrafts', opts),
  assistantChats: (opts) => ipcRenderer.invoke('ccs:assistantChats', opts), // 170
  assistantDraftApprove: (id, edits) => ipcRenderer.invoke('ccs:assistantDraftApprove', id, edits),
  assistantDraftEdit: (id, edits) => ipcRenderer.invoke('ccs:assistantDraftEdit', id, edits),
  assistantDraftReject: (id) => ipcRenderer.invoke('ccs:assistantDraftReject', id),
  // 210: the Assistant's panel – pings, quick replies
  assistantPings: (opts) => ipcRenderer.invoke('ccs:assistantPings', opts),
  assistantPingReply: (opts) => ipcRenderer.invoke('ccs:assistantPingReply', opts),
  assistantPingDismiss: (id) => ipcRenderer.invoke('ccs:assistantPingDismiss', id),
  // 228: sessions left alone (waiting > 24 h, finished and idle > 2 days) – the panel's briefing
  assistantStale: (opts) => ipcRenderer.invoke('ccs:assistantStale', opts),
  assistantStaleSnooze: (o) => ipcRenderer.invoke('ccs:assistantStaleSnooze', o),
  assistantStaleReply: (o) => ipcRenderer.invoke('ccs:assistantStaleReply', o),
  assistantStaleEnd: (o) => ipcRenderer.invoke('ccs:assistantStaleEnd', o),
  // sessions of the folder started outside ccs
  externalSession: (dir, agent, id, since) => ipcRenderer.invoke('ccs:externalSession', dir, agent, id, since),
  subagentThread: (dir, kind, ref, agentId) => ipcRenderer.invoke('ccs:subagentThread', dir, kind, ref, agentId),
  externalContinue: (dir, agent, id, text, opts) => ipcRenderer.invoke('ccs:externalContinue', dir, agent, id, text, opts),
  ptyOpen: (dir, kind, ref, size) => ipcRenderer.invoke('pty:open', dir, kind, ref, size),
  ptyWrite: (id, d, now) => ipcRenderer.send('pty:write', id, d, !!now),
  ptyWriteAck: (id, d, key, msg) => ipcRenderer.invoke('pty:writeAck', id, d, key, msg), // a message: confirmed
  ptyResize: (id, cols, rows) => ipcRenderer.send('pty:resize', id, cols, rows),
  ptyKill: (id) => ipcRenderer.send('pty:kill', id),
  // back to a live terminal (after a reload, from the history); detach = hide it, the session keeps running
  ptyAttach: (id, size, from) => ipcRenderer.invoke('pty:attach', id, size, from),
  ptyDetach: (id) => ipcRenderer.send('pty:detach', id),
  ptyMessages: (id, since, sent) => ipcRenderer.invoke('pty:messages', id, since, sent),
  ptySubagent: (id, agentId) => ipcRenderer.invoke('pty:subagent', id, agentId),
  // this page shows the terminal now; the Inbox answers a live session (a reply, a question's options)
  ptyWatch: (id) => ipcRenderer.send('pty:watch', id),
  ptyReply: (id, text, opts) => ipcRenderer.invoke('pty:reply', id, text, opts),
  // the log of messages sent to agents
  messageLog: (opts) => ipcRenderer.invoke('ccs:messageLog', opts),
  messageLogRemove: (id) => ipcRenderer.invoke('ccs:messageLogRemove', id),
  messageReport: (items) => ipcRenderer.invoke('ccs:messageReport', items),
  ptyAnswer: (id, qid, answers) => ipcRenderer.invoke('pty:answer', id, qid, answers),
  onPtyData: listen('pty:data'),
  onPtyExit: listen('pty:exit'),
  onPtyReset: listen('pty:reset'),
  onPtyReady: listen('pty:ready'),
  // update badge
  updateStatus: () => ipcRenderer.invoke('ccs:updateStatus'),
  whatsNew: () => ipcRenderer.invoke('ccs:whatsNew'), // 176: What's new (CHANGELOG.md)
  dismissUpdate: (version) => ipcRenderer.invoke('ccs:dismissUpdate', version),
  runUpdate: () => ipcRenderer.invoke('ccs:runUpdate'),
  restartApp: () => ipcRenderer.invoke('ccs:restartApp'),
  stopOldProcesses: () => ipcRenderer.invoke('ccs:stopOldProcesses'), // 122
  setUpdateMode: (mode) => ipcRenderer.invoke('ccs:setUpdateMode', mode),
  dismissAutoFailure: () => ipcRenderer.invoke('ccs:dismissAutoFailure'),
  rendered: () => ipcRenderer.invoke('ccs:rendered'),
  onCloseTab: listen('ccs:closeTab'), // Cmd/Ctrl+W (main.js before-input-event)
  onAction: listen('ccs:action'), // menu / Tray / OS notification click actions
  setBadge: (inbox, working) => ipcRenderer.invoke('ccs:setBadge', inbox, working),
  // 192: the notch overlay (macOS) – on / off and its state (zbNotch.summarize of the Active list)
  notch: () => ipcRenderer.invoke('ccs:notch'),
  setNotch: (on) => ipcRenderer.invoke('ccs:setNotch', !!on),
  notchData: (d) => ipcRenderer.send('ccs:notchData', d),
  onNotchChanged: listen('ccs:notchChanged'), // turned on / off elsewhere (the menu bar icon's "Show Notch")
  onNotchTick: listen('ccs:notchTick'), // every 5 s while the notch is on and this window is hidden
  notify: (opts) => ipcRenderer.invoke('ccs:notify', opts),
  pairingInfo: () => ipcRenderer.invoke('ccs:pairingInfo'),
  serveAddresses: () => ipcRenderer.invoke('ccs:serveAddresses'), // addresses without a pairing code
  enableTailscaleServe: () => ipcRenderer.invoke('ccs:enableTailscaleServe'), // 115
  // Settings → Computers (260, src/server/computers.js)
  otherInboxes: (o) => ipcRenderer.invoke('ccs:otherInboxes', o),
  computers: () => ipcRenderer.invoke('ccs:computers'),
  computerStatus: (id) => ipcRenderer.invoke('ccs:computerStatus', id),
  computerAdd: (link, name) => ipcRenderer.invoke('ccs:computerAdd', link, name),
  computerRename: (id, name) => ipcRenderer.invoke('ccs:computerRename', id, name),
  computerRemove: (id) => ipcRenderer.invoke('ccs:computerRemove', id),
  onShell: listen('ccs:shell'), // a page file changed on disk (main.js watches desktop/renderer)
  onChanged: (fn) => {
    const h = () => fn();
    ipcRenderer.on('ccs:changed', h);
    return () => ipcRenderer.removeListener('ccs:changed', h);
  },
  // Files / Changes panel (src/files.js): web UI → /api/<same name>, raw files → GET /files/raw
  listDir: (dir, rel) => ipcRenderer.invoke('ccs:listDir', dir, rel),
  listAllFiles: (dir) => ipcRenderer.invoke('ccs:listAllFiles', dir),
  searchFiles: (dir, q) => ipcRenderer.invoke('ccs:searchFiles', dir, q), // 261 e3: the Files panel's search
  readFile: (dir, rel, opts) => ipcRenderer.invoke('ccs:readFile', dir, rel, opts),
  writeFile: (dir, rel, text, opts) => ipcRenderer.invoke('ccs:writeFile', dir, rel, text, opts), // 231: the editor's Save
  // 261 e2: tidying (src/files/ops.js); an upload into a folder: the bytes (web UI → POST /files/project)
  newFile: (dir, rel, text, opts) => ipcRenderer.invoke('ccs:newFile', dir, rel, text, opts),
  newFolder: (dir, rel) => ipcRenderer.invoke('ccs:newFolder', dir, rel),
  moveEntry: (dir, from, to) => ipcRenderer.invoke('ccs:moveEntry', dir, from, to),
  entryInfo: (dir, rel) => ipcRenderer.invoke('ccs:entryInfo', dir, rel),
  deleteEntry: (dir, rel, opts) => ipcRenderer.invoke('ccs:deleteEntry', dir, rel, opts),
  projectFileData: (dir, folder, name, bytes, opts) => ipcRenderer.invoke('ccs:projectFileData', dir, folder, name, bytes, opts),
  gitStatus: (dir) => ipcRenderer.invoke('ccs:gitStatus', dir),
  gitDiff: (dir, rel, opts) => ipcRenderer.invoke('ccs:gitDiff', dir, rel, opts),
  gitStage: (dir, rel) => ipcRenderer.invoke('ccs:gitStage', dir, rel),
  gitUnstage: (dir, rel) => ipcRenderer.invoke('ccs:gitUnstage', dir, rel),
  gitRevert: (dir, rel) => ipcRenderer.invoke('ccs:gitRevert', dir, rel),
  fileData: (dir, rel) => ipcRenderer.invoke('ccs:fileData', dir, rel),
  // a file an agent linked in Messages (src/linked-files.js; src: the session) – preview, data URL, Finder / save
  linkedFile: (src, p, opts) => ipcRenderer.invoke('ccs:linkedFile', src, p, opts),
  linkedData: (src, p) => ipcRenderer.invoke('ccs:linkedData', src, p),
  linkedOpen: (src, p) => ipcRenderer.invoke('ccs:linkedOpen', src, p),
  linkedReveal: (src, p) => ipcRenderer.invoke('ccs:linkedReveal', src, p),
  linkedDownload: (src, p) => ipcRenderer.invoke('ccs:linkedSave', src, p),
  openFile: (dir, rel) => ipcRenderer.invoke('ccs:openFile', dir, rel),
  revealFile: (dir, rel) => ipcRenderer.invoke('ccs:revealFile', dir, rel),
  // "Add folder" search (src/dirsearch.js): folder names inside $HOME only; web UI → /api/<same name>
  listHomeDirs: (p, opts) => ipcRenderer.invoke('ccs:listHomeDirs', p, opts),
  searchDirs: (query) => ipcRenderer.invoke('ccs:searchDirs', query),
  suggestedProjects: () => ipcRenderer.invoke('ccs:suggestedProjects'),
  // "New folder…" in the Add folder dialog → { ok, path } | { ok: false, error }
  createFolder: (parent, name, opts) => ipcRenderer.invoke('ccs:createFolder', parent, name, opts),
  // chat attachments: native dialog / dropped bytes → .domek/uploads/<chat>/; web UI → POST /files/upload
  pickAttachments: (dir, chatId) => ipcRenderer.invoke('ccs:pickAttachments', dir, chatId),
  attachData: (dir, chatId, name, bytes) => ipcRenderer.invoke('ccs:attachData', dir, chatId, name, bytes),
  // an image for the terminal's text field (036) → .domek/uploads/<PTY id>/; web UI → POST /files/upload?term=
  termFileData: (dir, termId, name, bytes) => ipcRenderer.invoke('ccs:termFileData', dir, termId, name, bytes),
  termImageData: (dir, termId, name, bytes) => ipcRenderer.invoke('ccs:termImageData', dir, termId, name, bytes),
  // files pinned to an automation: list / native dialog / dropped bytes → .domek/files/<task>/ / remove
  taskFiles: (dir, id) => ipcRenderer.invoke('ccs:taskFiles', dir, id),
  pickTaskFiles: (dir, id) => ipcRenderer.invoke('ccs:pickTaskFiles', dir, id),
  taskFileData: (dir, id, name, bytes) => ipcRenderer.invoke('ccs:taskFileData', dir, id, name, bytes),
  deleteTaskFile: (dir, id, name) => ipcRenderer.invoke('ccs:deleteTaskFile', dir, id, name),
  // "All projects" overview: { days, historyLimit, filter: all|scheduled|sessions, before }
  overview: (opts) => ipcRenderer.invoke('ccs:overview', opts),
  // Learn – lessons + progress; action: done | skip | undo | auto | dismissHint | showHint
  learnState: () => ipcRenderer.invoke('ccs:learnState'),
  learnMark: (id, action) => ipcRenderer.invoke('ccs:learnMark', id, action),
  // Hermes subagent limit: `hermes config get/set delegation.oneshot_max_children`
  hermesSubagents: () => ipcRenderer.invoke('ccs:hermesSubagents'),
  setHermesSubagents: (n) => ipcRenderer.invoke('ccs:setHermesSubagents', n),
  // Settings → Sessions: { idleMinutes, expireDays }
  sessionSettings: () => ipcRenderer.invoke('ccs:sessionSettings'),
  setSessionSettings: (v) => ipcRenderer.invoke('ccs:setSessionSettings', v),
  // Settings → Phone & Remote → ntfy
  ntfySettings: () => ipcRenderer.invoke('ccs:ntfySettings'),
  setNtfySettings: (v) => ipcRenderer.invoke('ccs:setNtfySettings', v),
  ntfyTest: (v) => ipcRenderer.invoke('ccs:ntfyTest', v),
  // Settings → Phone & Remote → Telegram
  telegramSettings: () => ipcRenderer.invoke('ccs:telegramSettings'),
  setTelegramSettings: (v) => ipcRenderer.invoke('ccs:setTelegramSettings', v),
  telegramPair: () => ipcRenderer.invoke('ccs:telegramPair'),
  telegramUnpair: () => ipcRenderer.invoke('ccs:telegramUnpair'),
  telegramTest: () => ipcRenderer.invoke('ccs:telegramTest'),
  // Settings → Agents: installed / signed in / version of each agent
  agents: () => ipcRenderer.invoke('ccs:agents'),
  agentsCheck: () => ipcRenderer.invoke('ccs:agentsCheck'),
  // the Context screen – what each agent sees in a project (dir) or globally (null)
  contextStatus: (dir) => ipcRenderer.invoke('ccs:contextStatus', dir ?? null),
  // Apply in a project – preview (opts.choice), apply (opts.expect, opts.confirm), undo the last change
  contextPlan: (dir, code, item, opts) => ipcRenderer.invoke('ccs:contextPlan', dir, code, item ?? null, opts ?? {}),
  contextApply: (dir, code, item, opts) => ipcRenderer.invoke('ccs:contextApply', dir, code, item ?? null, opts ?? {}),
  contextUndo: (dir, id) => ipcRenderer.invoke('ccs:contextUndo', dir, id ?? null),
  // local diagnostic logs – Settings → Diagnostics, the page's errors / long tasks (renderer/diag.js)
  diagStatus: () => ipcRenderer.invoke('ccs:diagStatus'),
  diagReport: (events) => ipcRenderer.invoke('ccs:diagReport', events),
  diagExport: () => ipcRenderer.invoke('ccs:diagExport'),
  diagOpenFolder: () => ipcRenderer.invoke('ccs:diagOpenFolder'),
  // Report a bug – the report, the issue link (title/body in the URL), the logs package
  bugReport: (o) => ipcRenderer.invoke('ccs:bugReport', o ?? {}),
  bugReportUrl: (o) => ipcRenderer.invoke('ccs:bugReportUrl', o ?? {}),
  bugSaveDiagnostics: () => ipcRenderer.invoke('ccs:bugSaveDiagnostics'),
  bugSend: (o) => ipcRenderer.invoke('ccs:bugSend', o ?? {}), // 190: "Send to domek.sh" (main process posts it)
  // dictation (057, src/dictation.js): local Whisper – models, settings, a 16 kHz WAV recording → text
  dictationStatus: () => ipcRenderer.invoke('ccs:dictation', 'dictationStatus'),
  dictationSettings: (patch) => ipcRenderer.invoke('ccs:dictation', 'dictationSettings', patch),
  dictationDownload: (id) => ipcRenderer.invoke('ccs:dictation', 'dictationDownload', id),
  dictationCancel: (id) => ipcRenderer.invoke('ccs:dictation', 'dictationCancel', id),
  dictationDelete: (id) => ipcRenderer.invoke('ccs:dictation', 'dictationDelete', id),
  dictationTranscribe: (wav, opts) => ipcRenderer.invoke('ccs:dictationTranscribe', wav, opts ? { partial: !!opts.partial, language: typeof opts.language === 'string' ? opts.language : undefined } : undefined), // opts.partial: 067 live; opts.language: 072
  dictationLive: true, // dictationTranscribe takes { partial } – the page shows the text while the user speaks
});
