# The app window (desktop app and browser)

The desktop app (`domek app`) and the web UI (`domek serve`) share one layout – a workspace:

- **Left column:** **Inbox** (only what needs you, from all projects: sessions that ask you
  something or finished without you looking, approvals, questions of automation runs, missing outputs, messages that did not arrive – see
  [Outputs, inputs and the Inbox](configuration.md#outputs-inputs-and-the-inbox); the one place of what waits for you –
  see **The Inbox: one list of decisions** below), your projects with
  their live sessions under them (what lives right now in every project: terminals, runs in progress and chats that
  are working, waiting for you, open in a tab here or active in the last `chatActiveMinutes` – with the agent, the
  title, the time since it started and its state *working* / *waiting for you* / *open* / *idle*; details below) and
  a folded **Recent** (sessions that ended last, and open chats idle for longer, marked *open – continue*: a message
  continues them as usual).
  ✕ on a chat or terminal row (on hover; on a phone hold the row → End session) ends it after a confirmation.
  A chat has no process between messages (each message is one `claude -p --resume`), unlike a terminal, whose
  process lives until it ends – so an open chat costs nothing while idle; one idle for `chatAutoEndHours` is
  ended with a summary by the process that runs the project's schedules.
- **Assistant** (168): one chat over all projects and their
  sessions – it lists, searches and summarises them and the projects' journals, and prepares messages to sessions as
  **drafts** you send (or edit, or cancel) with a click; nothing goes to a session by itself. A pinned **Assistant**
  card sits on top of the Inbox (desktop and phone) and opens its conversation, titled *Assistant*,
  with a strip: what it is, **New conversation**, and a note when it runs on another agent than the one it should (with the reason).
  **Which agent** (223 e2): *New conversation* and *What next?* run on the agent picked last – kept by the server
  (`assistant-agent.json` in the Assistant's data folder), so the Mac and the phone share it; before the first pick the
  global main agent, else Claude Code. The arrow next to *New conversation* (the strip, the + at the Inbox, the panel's
  empty conversation, the ⋯ menu) opens the list: an agent that is not installed leads to *Install…*, one that cannot be
  the Assistant here is grey with the reason ([which and why](mcp.md#agents-driving-domeksh-domek-mcp)). The agent of a
  conversation does not change, and the daily reset keeps it. Its name shows in the head and its letter in the list under
  the Inbox as soon as one of the conversations is not Claude's.
  Since 223 a conversation is a **live session** in the Assistant's folder, with the same **Terminal | Messages** switch as
  a project's session: it opens in Messages (with the strip and the drafts; the view picked is kept per window), and in
  Terminal a line *N drafts wait for your OK – Review* leads back to them. Permission questions, the agent's questions,
  messages sent while it works, *Not delivered*, sleep after `terminalIdleMinutes` and waking work as in a project. The
  panel and the phone read and write the same live session; with `domek serve` running the desktop app opens it there.
  After the app or the server stopped under it the conversation resumes; one closed with × stays closed. The first
  start may show the agent's question whether you trust this folder (Claude Code, Antigravity): Messages says so, only Terminal answers it, and a
  message is not sent meanwhile (its Enter would answer "Yes"). Conversations from before 223 and a server without
  `node-pty` keep the chat view (one `claude -p` per message). New session in a project always starts a live one; an
  ended chat of a project opens as its history entry, where **Continue** resumes it in a live session (240 e2).
  Its drafts are cards in the Inbox (*From the Assistant*) and above the Assistant's field: where it goes (project ›
  session, or a new session), the text, **Send** / **Edit** (in place; Cmd/Ctrl+Enter sends, Esc drops the edit) /
  **Cancel**, and the state – sending, sent (Open session), cancelled, not sent (the error + Retry), interrupted.
  Waiting drafts count in the Inbox counter (left column, the phone's tab bar, the window title). A message sent from
  a draft is marked *from Assistant* in its session's chat (a live terminal cannot carry the mark). New drafts show at
  once: the app and `domek serve` watch the drafts folder (`src/assistant-watch.js`) and refresh the page. Attachments
  are off in the Assistant's conversation for now. The number of waiting
  drafts is `assistantDrafts` next to the Inbox counter. API (desktop IPC and `domek serve`): `assistantOpen({ fresh?, agent? })`
  → `{ dir, chatId, agent, pty? }` (`pty`: its terminal – without it the chat view), `assistantDrafts({ all? })` (also `dir` / `chatId` of the current
  conversation, without starting one, and with terminals `agents` / `agent` – the list and the next one), `assistantDraftApprove(id, { text | answers }?)`,
  `assistantDraftEdit(id, …)`, `assistantDraftReject(id)`. Details: [the Assistant](mcp.md#agents-driving-domeksh-domek-mcp).
- **The Inbox: one list of decisions** (241): what waits for you is in one place. The top of the Inbox is a numbered
  list – the open pings (an approval, a question, a session that asks), the finished sessions nobody has looked at (248)
  and the sessions left alone, one row per session, the newest first (by the moment it began to wait for you – the end of
  its turn). While a finger is on the screen or the mouse moves over the list (up to 8 s after its last move) the rows
  keep their places: a new one comes in on top only after you let go, and one that is gone meanwhile stays dimmed with
  its actions off (*No longer on the list.*). A row's own text can still grow (a summary that arrives), and the cards
  under the list are not held. *Three things wait for you. The newest is on top.*, each row its project, one sentence, how long
  and its actions as links (the proposed answers, Approve / Deny, Reply, Go to chat, Close session, Remind me tomorrow /
  Dismiss – the same as below in the panel's briefing; an approval also shows its command and *Always in this
  session*), then **Start with <project>**.
  **Every session marked *waiting* in the left column is here, and the other way round** (248 e2): also one that finished
  its turn, asks nothing and has not been on screen for ~2 min – *Finished “<session>” – you have not looked yet. It
  said: …* (its last sentences, no AI call) with **Go to chat**, **Reply** and **Mark as read** (it stops waiting in both
  places; a sleeping session is not woken). Its row goes when you open the session, answer, a new turn starts or it is
  closed. Such a row counts in the Inbox's number but sends nothing – no system notification, Web Push, ntfy or Telegram,
  no ping or toast of the Assistant – and is no decision in Stats. After a restart of domek.sh older finished turns do not
  come back (239). Server: item type `unseen` (`src/appdata/inbox.js`), in the `active` answer as `unseen`; Mark as read:
  `setUnreadMark(key, false)`. An Inbox item that is a row here has no card below; under the list stays
  what is no decision of a session (missing outputs, a signed-out agent, paid API, messages that did not arrive, new
  outputs) and an item without an open ping (a dismissed one – *Dismiss* takes it out of the list, it still waits as a
  card –, or one the server has not made a ping of yet). There is no separate **Needs you** under the Inbox in the left
  column any more: the Inbox's count says it, and a waiting session is marked in its project's tree. The ⌘D window,
  the Assistant's sheet on a phone and the phone's start screen show the same items with the same actions. One count
  everywhere (the left column, the tab bar, the window title, the palette): the Inbox's items (finished sessions nobody has looked at among them), the Assistant's drafts
  and the sessions left alone that are no item (a finished session lying open); the ✨ button and ⌘D count only the
  list's rows. Code: the model `desktop/renderer/app/decisions-model.js` (pure: the items, their order, which Inbox
  items they cover, the count), loading and actions `briefing.js`, the rows `brief-list.js` (one drawing for the
  Inbox, the sheet and the phone's start). The Notch counts sessions waiting for you (Active), not Inbox items.
- **Assistant pings and quick replies** (210, backend): every Inbox item
  that needs you (an approval, a question, an automation's request, a session whose last message asks something – not
  a plain "done", not "signed out", not paid API) becomes one **ping** for the Assistant: project, session, agent,
  kind, a 1–2 sentence summary (written once by the small model – the journal's `journalModel`, haiku by default;
  without Claude Code the question's own text), quick replies (Approve / Deny, the question's options, or up to 3
  answers the model proposes for a session that waits) and a state (open · answered · dismissed). Pings live in
  `~/.domek/assistant/` (the Assistant's data folder, `pings/<id>.json`, one per Inbox item – the app and `domek serve`
  never make two); a ping closes by itself when its item leaves the Inbox (answered in the terminal, session ended).
  A quick reply is your click, so it goes straight to the session with the Inbox's own calls – no draft.
  The panel's conversation is reset at its first open after 4:00 of a new day or after 40 of your messages: the old
  conversation is ended and stays in the history; the new one starts fresh – nothing is carried over (the short memory
  of the first version was removed, 2026-12-15; an old `~/.domek/assistant/memory.md` is no longer read). API (desktop IPC and `domek serve`): `assistantPings({ limit?, openOnly? })` (each ping with `key` – its Inbox item's key, 241; never the reply's acts),
  `assistantPingReply({ pingId, choice | text })`, `assistantPingDismiss(pingId)`;
  `assistantOpen()` answers `reset` / `previousChatId` when it reset the conversation.
- **Sessions left alone** (228; shown in the Inbox's list and the panel's briefing): the Assistant looks for live terminals of
  agents (awake or asleep, not shells) that **wait for you longer than 24 h** (an approval, a question, a request, a last
  message that asks something) or that **finished and lie open longer than 2 days** (asks nothing – usually "close it?").
  The data is the catch-up's (Active's rows and each session's conversation; a look that could not read a session's
  conversation changes nothing about it). Each such session gets one item in
  `~/.domek/assistant/stale/<id>.json` (id from the project + history entry, else the terminal) with an **exact summary**:
  one call of a better model (`sonnet`, `STALE_MODEL` in `src/notify/stale.js`) on the end of the real conversation
  (secrets redacted) → what was done, where it stopped, what exactly it asks, a recommendation (reply / close / leave)
  with a reason and, to reply, a proposed answer – in the conversation's language. Asked once per conversation (asked
  again only when it changed), one call at a time per host, at most 20 a day (the summaries' ledger, below); no Claude Code, an error
  or the daily limit → a summary from the facts alone (`by: "fallback"`, with `error` / `reason`). Items: open ·
  snoozed ("Remind me tomorrow" – back after 24 h) · closed (the session ran again, was answered or ended, or is gone).
  Nothing is sent or ended by itself (168). The host looks every 10 minutes and at `assistantStale` (at most once a
  minute). API (desktop IPC and `domek serve`): `assistantStale({ all? })` → `{ open, snoozed, items, projects }` (items:
  waiting first, the oldest first; `projects`: `{ project, dir, ids }`), `assistantStaleSnooze({ id, ms? })`,
  `assistantStaleReply({ id, text | suggested: true })` (only where text is an answer – `canReply`; an approval or a
  choice is answered in its ping / Inbox item), `assistantStaleEnd({ id })` (End session of that terminal).
- **One generator of summaries** (242, `src/notify/summaries.js`): the catch-up's **Summarize** ("What's going on"),
  the pings' summaries and the sessions left alone are written by one module – one prompt (a `TASK` line per kind at
  the top of the input), one result (`summary`, `did`, `stopped`, `asks`, `recommendation`, `why`, `reply`, `replies`;
  a plain-text answer is its summary; the journal's entry: `title`, `summary`, `points`), **secrets redacted from every line** right before the call (the catch-up and a
  ping's last message were sent unredacted before; the journal's input is redacted the same way; file paths are kept),
  the conversation's language, at most two background calls at once per process (pings and sessions left alone; the
  latter one at a time; a summary no longer needed when its turn comes is not asked), a click on Summarize with its own
  two slots, and a cache (the same input is never asked twice in a process). Each kind keeps its model
  and cost cap: catch-up haiku / $0.05 a call, pings `journalModel` / $0.05, sessions left alone sonnet / $0.30 and
  at most 20 a day, the [project journal](projects.md#project-journal) `journalModel` / $0.10 – the same prompt, result
  and ledger, but its own detached process (it finishes when the app is closed; outside the two calls at once and the cache). One daily ledger,
  `~/.domek/assistant/summaries-budget.json` (`{ days: { "YYYY-MM-DD": { kind: { calls, usd } } } }`, 14 days),
  counts every call and its cost per kind (the journal's too); the old `stale/budget.json` (`{ day, count }`) is still
  read and written, so a host running older code counts the same day. No Claude Code, an error or the limit → each
  place's summary from the facts alone, as before.
- **Typing while a session starts** (263): the window of a new, continued or waking session has a field from the first
  moment. What you type goes into the program once, whole, when it reads its input. **Enter** = *Sends when ready* (Undo,
  Esc or any edit takes it back), Shift+Enter = a new line; without Enter the text is only pasted. On a phone and in
  Messages the text stays in the bottom field and its Send waits the same way. If the program asks something first (does it trust
  this folder), its screen is shown and the text waits – neither the text nor its Enter answers a question it
  recognises. A failed start, a reload, another tab or a lost connection keep the text; **Try again** brings it back.
  "Ready" = the program turned on bracketed paste, or took over the terminal's keys, and its output settled. After 4 s
  **Show terminal** opens the real one; a program that never says it is ready is shown too, and there the text goes in only
  with **Paste now** (or Enter). In a shell without bracketed paste (macOS bash 3.2) several lines wait for that as well.
- **Assistant panel** (210 e2): a column on the right of the window, in every view (projects, sessions, Inbox),
  toggled with the ✨ button at the right end of the tab bar or **⌘J** (Ctrl+J); its width is dragged on its left edge
  (double click: default), open / width remembered per browser (`zb.ap`, `zb.apW`). From the top the **briefing**
  (228 e2) – what waits for you now: the date, "*Three things wait for you. The newest is on top.*", a numbered list
  with one row per session – the open pings, the finished sessions not looked at and the sessions left alone together (a session with both is one row: the
  exact summary of the session left alone, the answers and the time of its ping), the newest first. A row: **project**, one
  sentence (what it asks / where it stopped, in the conversation's language), how long (*Waiting 2 days.* / *Idle 3
  days.*, from an hour on; *Summary on its way.* while the model writes it – the facts meanwhile), then its actions as
  links: the proposed answers (the ping's, or the summary's proposed reply), Approve / Deny, **Reply** (a field for
  your own answer in the row), **Go to chat** (the same window a click in the Inbox opens), **Close session** (a
  second click within 4 s – *Really close?* – ends it) and, in a dimmer line, **Remind me tomorrow** (the item snoozed
  for a day, its ping dismissed with it) or **Dismiss** (a ping alone). Every action happens only on a click (168); an
  acted-on row goes at once (the history is in the Inbox, 227). Under the list "*The other N projects need nothing from
  you.*" and one button, **Start with <project>** (Go to chat of the first row). The panel shows what the server
  knows at once (`assistantStale({ scan: false })`) and asks for a fresh look when it opens. With an empty
  conversation the briefing takes the panel; with a conversation going on it folds to one line over it (*3 things
  wait for you* – a click unfolds it; it stays open while you type an answer in a row). Nothing waits: *Nothing waits
  for you.*, three example questions (a click puts the text in the field, nothing is sent) and, by the field, *New
  conversations run on* with the agent picker (223). Then the **conversation** with the Assistant (the same
  conversation as its chat tab, drawn with the chat's renderer; its drafts Send / Edit / Cancel above the field; ↗
  opens it in a tab). The field is the same rounded field as a session's Messages. Opening the
  panel calls `assistantOpen()`; after a reset a thin *New day – fresh conversation* line shows.
  The header and the closed panel count the briefing's rows (*N waiting*, a dot with the
  number on its button) and, for a new ping, a quiet toast at the right edge (one line; a click opens
  the panel; no sound). With the Files panel open, opening one of them in a window where the main area would drop below
  ~480 px hides the other (a toast says so; the one opened last stays). Also in the ⌘K palette: *Toggle Assistant panel*.
  **Phones and windows ≤ 900 px** (210 e3): a round ✨ bubble at the bottom right with the number of open pings – above
  the tab bar (085) or a session's field, hidden while the keyboard, a dialog, the drawer or the Files view is up. A tap
  opens the same panel as a **sheet from the bottom** (almost the full height; it shrinks with the keyboard): the same
  briefing (its actions on their own wrapped rows, each a 44 px target) and conversation. It closes with ×, a tap above it, a drag
  down on its handle / header, Esc, and the phone's Back (one entry of the back stack, 017/074; not in an iPhone
  home-screen app, which has no Back). A new ping while it is closed: a one-line speech bubble by the ✨ for ~5 s (a tap
  opens the sheet at that ping). **Notifications** (091 in the page / the desktop app's, 092 Web Push) of an item that
  has a ping open the panel / sheet with that ping highlighted (`#open/{…target, "ping": id}`); a ping already answered
  or dismissed – or no Assistant on that device – opens the item's window as before. Offline (153): the last rows stay
  readable (kept on the device with `assistantPings` / `assistantStale`), their actions are off with "Offline".
  Code: `desktop/renderer/app/assistant-panel.js`, `styles/09-assistant-panel.css`; the briefing's order and
  actions: `desktop/renderer/app/briefing.js` (shared with ⌘D and the Inbox), its rows `brief-list.js` (241: the same
  drawing as the top of the Inbox).
- **Decisions waiting for you – ⌘D** (230; Alt+D off a Mac): a window in the middle, like the ⌘K palette, with the same
  items in the same order as the top of the Inbox (241; open pings, finished sessions not looked at and sessions left
  alone), to answer them with the keyboard. The heading counts them (*3 things wait for you*); the selected item unfolds – project, session, how
  long, its full summary (*Did* / *Stopped* / *Asks*; a summary on its way: what the session said) and its actions
  with their keys –, the others are one sentence. Keys: ↑/↓ or J/K select · 1–9 the n-th proposed answer (Approve /
  Deny) · Enter the first one (none: Go to chat, never Close) · R an own answer (Enter sends, Esc back to the list) ·
  G Go to chat · T Remind me tomorrow · X Close session (a second X within 4 s confirms) · D Dismiss (a ping) · M Mark as
  read (a finished session) · Esc or ⌘D again closes. A key of an action the item has not does nothing; a key held down sends once. After an action the
  next item is selected; none left: *Nothing waits for you.* An error is said in the window and the item stays. The
  shortcut works from the terminal and the fields (the key reaches neither; a browser adds no bookmark); with another
  dialog open it does nothing. The mouse works too; the focus stays in the window and goes back where it was. Offline
  (153): readable, the sending actions off with one line, Go to chat works. The phone: no shortcut. Also in the ⌘K
  palette (*Decisions waiting for you*), the desktop app's View menu (*Decisions Waiting…*) and the "?" list. Code:
  `desktop/renderer/app/decisions.js`, `styles/10-decisions.css`.
  **236 – the Assistant's chat lives here on a computer.** In a window wider than 900 px the panel on the right above is
  gone (a remembered open `zb.ap` is ignored): the ⌘D window holds the decisions on top and the conversation with the
  Assistant under them – the same nodes as the panel's (lent while the window is open, given back as it closes:
  `openModal(dialog, keys, onClose)`), so the same conversation, history, drafts and daily reset. **Tab** in the list
  → the field; **Tab** in the field → the list (Shift+Tab walks back through the conversation); **Esc** in the field →
  the list (nothing waits: it closes); Esc in the list closes. ⌘J, the ✨ button and the palette's *Ask the Assistant*
  open it with the focus in the field (⌘J again closes it); a quiet toast or a notification of a ping opens it with
  that item selected. The conversation is opened (`assistantOpen()`) on the field's first focus, not on every ⌘D.
  On opening it shows what is known at once and looks at the sources right away (`assistantStale()` full scan, the
  pings, a refresh of the Inbox); items that look brings are marked **new**, the selection and the focus stay;
  *Nothing waits for you.* shows only once that look answered (*Looking for what waits…* before). Phones and windows
  ≤ 900 px keep the sheet described above. Pure part: `desktop/renderer/app/decisions-model.js`.
- **Inbox automations** (173 e2): the Inbox has its own **Automations** card (under the Assistant's card, above the
  timeline): New automation and Edit (the chat), the switch, ▶, the last runs, the
  automation's window and its runs. They run in the Assistant's folder (`~/.domek/assistant`, never listed under
  Projects) by the same scheduler as projects, with the Assistant's `domek-control --all`: they read every project, and
  what they send to a session (send_message, answer, start_session) waits in the Inbox as a draft. Only Claude Code
  runs get that MCP server, so they are always saved with Claude Code (174; the chat cannot change it). A question (request_input) or a deferred
  approval of their run is in the Inbox like a project's (*Inbox · Assistant*); a run in progress shows in the left
  column under the Inbox, next to the Assistant's conversations. Their runs show in the Inbox's timeline and in All projects → Next runs (*Inbox ·
  Assistant*). A domek.json of that folder changed outside domek.sh does not run until you approve it in the card
  (*Approve*, on this computer). The API takes the folder like a project's (`project`, `run`, `runNow`, `setEnabled`,
  `saveTask`, `deleteTask`, `stopRun`, `deleteRun`, `copyResume`); the snapshot names it `homeDir`. CLI:
  `domek add|list|run … --dir @assistant`.
- **Sessions layout – By project (the default):** the live sessions sit under their project's row instead of a
  separate Active list. A project with open sessions (or the selected one) is open; the chevron folds it, folded it
  shows a pill (*1 waiting*, *2 working*, *3 idle*). Every open session stays visible under its project, however
  long idle, in a fixed order – the newest started on top; a change of state only changes the row's look, never its
  place. A session waiting for your answer or approval and a terminal whose host was lost are marked in their row (the
  separate **Needs you** under the Inbox was removed in 241 – the Inbox's list holds what waits). When 2+ AI agents (not shells, not automation runs)
  work in one project folder, the project gets a ⚠ N mark – their edits can overwrite each other. Sessions of
  projects not in the list (under Show more or filtered out) show under **Other active**; Recent starts folded.
  The mark at the start of a session's row is its state (the word is in the tooltip and read by screen readers): an
  empty ring = done, a ring with a dot = done and not seen yet, a turning open ring = working, a full amber dot =
  waiting for you, a moon = sleeping, a crossed ring = no terminal, a small window = open in another window. On top:
  the project filter with ⌘K, then **All projects** with *search the disk*, *add a folder* (+) and *fold all projects*.
  This is the only layout (the flat **Classic** Active list was removed in 240 e2; an old saved choice is ignored).
  On a phone the tab bar has **Projects** (on top *Needs you* – the Inbox's list with its actions, 241 – then the
  projects; All projects: Needs you · Working now · Done recently), **Inbox** and **New**.
- **Windows in tabs:** the first tab is the **Overview** of the selected project; every chat, terminal (Claude Code,
  Hermes Agent or a shell), run and the Inbox opens as a full window in its own tab – never twice. A tab keeps its
  state while you switch (the terminal is not redrawn, the chat keeps its scroll and draft). A live session's tab
  is the session: × on the tab (or in the left column) ends it – right away when it is idle, with a choice (Keep in
  background / End session) while the agent works or waits; it stays in the history with Continue. `Cmd/Ctrl+W` and
  the middle click only hide a live session's tab (as Keep in background) and close any other tab. The open tabs
  come back after a reload. `Cmd/Ctrl+1…9` switch tabs (in a browser tab the browser may keep these keys; in the
  app the numbers show on the tabs for as long as `Cmd`/`Ctrl` is held), `Option+1…9` (`Alt+1…9` on Windows/Linux) jumps
  to the project with that number in the left column, straight to the tab you had open there last (a closed one – the
  project's most recent other tab; no tabs – its Overview; the project you are in – nothing changes). The numbers show
  at once and for as long as `Option`/`Alt` is held, so ⌥1, ⌥3, ⌥2 work without letting go; it works in the
  terminal and in text fields too (the digit is not typed), `+` starts a New session. A window whose agent is working glows blue; one waiting for you glows amber.
- **No automations yet** (217): the Automations card is one sentence and up to 4 examples (`src/appdata/examples.js`; some
  come from [recipes/](../recipes/README.md)), and on a project's Overview it always sits under Sessions. A click on an example
  opens the New automation chat with that example as a card – nothing is saved until its **Save** (↵).
  *Review open pull requests* is offered only in a repository with a github.com remote and the `gh` command installed; a
  folder without git gets examples about files. After the first automation is added the card stays in place and moves
  above Sessions the next time you open the project.
- **New automation is a chat** (234; the button on a project and in the Inbox, `n`, the palette): a panel on the right (full
  screen on a phone), no terminal. It opens with 3–4 **ideas for the project** – each with when, what and a fact counted by
  the app from the folder (“6 commits last week”, “2 TODO / FIXME comments in the code”, “package.json has a test
  script”). The ideas come from one call of Claude Code (`claude -p`, sonnet, no tools, a small budget, at most 40 calls a
  day, cached for 6 hours – **More ideas** asks again); until it answers, and without Claude Code, the examples above are
  shown, so the panel is never empty. A click or **1–4** adds an idea at once as **only reading** (`readOnly`: Read, Grep,
  Glob and read-only commands, nothing is asked, every edit or writing command is refused by the run's hook –
  [permissions](verification-and-permissions.md#permissions-for-unattended-runs)). When the model's ideas replace the
  first list, a key or click in the next 0.8 s is ignored and the list says **Updated**, so 1–4 never adds an idea you
  have not seen. **Or describe your own**: one sentence
  (“every weekday at 9 tell me what changed yesterday”) becomes an entry – the model returns its structure, the app checks
  the schedule with its own parser and decides the permissions. The reply is one sentence built from the entry as saved
  (when, what, “Only reading – I change nothing”, the first run) with **Run now · Change · Undo**; a second sentence
  (“make it 8 in the morning”) changes that entry (“Changed: every weekday at ~~9:00~~ 8:00. Everything else stays.”).
  **Nothing that needs more than reading is saved by itself:** an idea or a sentence that edits files, runs commands or
  uses the network (by the model's answer or by your own words) comes back as a card with **Save** (↵) and *Details*
  (what it can do, the model, whether it checks itself, the prompt). A schedule the app cannot run as asked (“every 45
  min” does not divide the hour) is not saved either: the card says why and offers the nearest ones (“Every 30 minutes
  instead · Every hour instead”); picking one saves it and the sentence says what changed. **Undo** (⌘Z with an empty
  field) puts the config back exactly as it was before that save (if something else changed the file meanwhile – only
  that entry). A first run that would start within 10 seconds of the save waits until that window ends (`notBefore`);
  **Run now** (⌘↵) starts it at once. Keys: 1–4, ↑↓ and ↵ on the ideas, typing goes to the field, ↵ sends, Esc closes.
- **Editing an automation is the same chat** (243): ✎ / the automation's name, *Edit…* in its ⋯ menu, `e`, **Fix** (a
  schedule not understood), **Change it…** / **Change the limit…** / **Change the prompt…** in a run's window open it on
  that entry. It starts with the entry in one sentence (when, what, what it may do, the next run) and *Details* (what it
  can do, the agent and model, whether it checks itself, the time limit, the full prompt); a sentence changes it – “make
  it 8 in the morning” → “Changed: every weekday at ~~9:00~~ 8:00. Everything else stays.”, also the name, what it does
  and the time limit (“give it 2 hours”). A new prompt of an entry that may do more than read waits for the card's
  **Save**; the agent, model and permissions stay as they are (also “no checks” on an entry that had it), and the prompt
  is kept byte for byte when only the time changes. **Undo** (⌘Z) puts the entry back. There is no form any more
  (243: the Advanced form, **With Claude** and **Improve with Claude** were removed): the agent, the model, inputs and
  outputs, pinned files, the webhook, the folder and the verifier's model are changed in `domek.json` by hand (a plain
  file, [configuration](configuration.md)); `domek add` and the `/domek` skill of an agent still write it too.
  **Duplicate…** (⋯, `D`) is a small dialog: the name and the project of a paused copy.
- **Overview:** one flat list. **Sessions** – the project's one
  list of what ran in it: live sessions on top in bold with their state (also a `claude` open in another terminal, see
  [install.md](install.md)), under them the history, one line each (its kind and cost are in the tooltip of the time) – with a filter **Sessions / Runs / All** (chats and
  terminals; automation runs; both mixed by time; remembered, Sessions by default) and **Show more** for older rows.
  Runs of `claude -p` started elsewhere (a script, cron) stay folded at its end, grouped by job. A click on an
  automation's row narrows the runs to that automation (*Runs of … only · Show all runs*); sessions stay listed.
  Then **Automations**, a row each: the state of the last run, the name (a click edits it in the chat), the schedule, the next
  run, Run now, ⋯ (Edit / Duplicate / Delete) and the switch. A second line shows only when there is something to say – it
  failed, has a remark, waits for you – with the action that fits. A click on the row opens its window with every run.
  Under them one line each: **Timeline** (its newest entry; a click unfolds it, remembered on this device),
  **Suggestions** (check domek) and **Stats**.
  On a phone the live sessions are in the sections on top (*Needs you · Working now · Done recently*), so the Sessions
  list (under *More*) has only the history; an open session those sections leave out (idle for over a
  day, or more than they hold) comes first there, never behind **Show more**.
- **Side panel** (▥ at the right of the tab bar; the project of the active tab). One row on top: the open tab with its name,
  the other two as icons (Changes with the number of changed files; the names are in the tooltips), then **+** (in Files),
  refresh and close. The project's name is in the field below, its full path in the tooltip.
  - **Files** – the project's folder tree (folders open on a click, `node_modules` only on a click, hidden files dimmed,
    a coloured sign for the file's type, git marks `M A D R U ?` next to a file and a dot on a folder with changes inside).
    A name too long for the panel is shortened in the middle, so its end stays readable. The file of the open tab is marked
    violet. Right click / ⋯: Reveal in Finder (a folder: Open in Finder) in the desktop app and in a browser on the same
    machine as `domek serve`, Download in a browser, Copy path; the project's ⋯ menu: Open in Finder.
  - **Changes** – the branch, ahead/behind and the changed files in Staged / Changes / Untracked, each with its folder
    beside the name; stage, unstage and discard are icons in the row, **Stage all** / **Unstage all** beside the section's
    title. A click opens the diff: coloured +/- lines with line numbers, long unchanged parts folded.
  - **Automations** – how many there are and how many failed, then each with the state of its last run (and why it failed),
    when it runs next, its last runs as bars and Run now (▶).

  A file opens as a **preview in a tab**: code with
  line numbers and colours, Markdown rendered (Source shows the text), images, PDF (in a new browser tab / the
  default app), binary files as Download; a file over 1 MB shows its beginning. `r` reloads the preview. Drag the
  panel's left edge to resize it (double click: default width).
- **Find by name** (the field over the Files tree): files and folders of the project whose name or path has what you typed –
  several words in any order, letter case and accents do not matter; what matched is highlighted. ↑ ↓ and Enter (or a click / tap) open a file in its tab
  and show a folder in the tree; Esc clears. The best 200 are listed, with how many there are in all; `node_modules` and
  `.git` are left out, hidden folders are not. In a very large project only a part is searched (the folders nearest to the
  top first) and the panel says so. ⌘P is still the quick way to open a file from anywhere.
- **Creating and tidying files** (Files panel): **+** at the top of the panel – New file, New folder, Upload files – and
  the same in a folder's ⋯ / right-click menu, with **Rename**, **Move to…** (a folder of the same project) and **Delete**,
  which a file has too (also in the ⋯ of its tab). Enter in the small window creates; a new file opens in the editor; an
  empty folder shows New file / New folder. On a computer also: drag a row onto a folder to move it, drop files from Finder
  onto a folder to upload them, **F2** renames and **Delete** (⌘⌫) deletes the selected row. An open tab follows its file,
  unsaved text included; a rename or a move has **Undo**. **Nothing is replaced:** a taken name is said, an upload then asks
  *Keep both / Skip*. **Delete** asks first – how many things a folder holds, and which open tabs have unsaved changes – and
  moves to the system's **Trash**; a computer without one says that it deletes for good. A link is renamed, moved or deleted
  itself, never what it points to. Uploads: 25 MB per file, no whole folders. Not touched from here: `.git`, domek.sh's
  `.domek/`, the project folder itself and another added project inside it. A file that was deleted while open can be
  created again from its tab (Save asks).
- **Editing a file:** a text file of the project opens **in an editor** (colours for Markdown, JS/TS, JSON, YAML, HTML,
  CSS, Python, shell, TOML; other files as plain text). **Save** with the button or ⌘S / Ctrl+S (in a browser too);
  undo / redo ⌘Z / ⇧⌘Z, find ⌘F. Markdown has **Edit | Preview**. Unsaved edits show a dot on the tab and beside the file
  name; closing the tab, switching to another computer, reloading, restarting or quitting asks first. The file keeps its
  line endings (CRLF / LF), its final newline and its permissions, and is written whole or not at all. **Nothing is
  overwritten silently:** if the file changed on disk since you opened it (an agent edited it), a bar offers **Overwrite /
  Reload from disk / Show diff**. A file that changes while you have no edits comes in by itself (the cursor stays). When a
  save fails, the connection is lost or the file is deleted meanwhile, your text stays in the tab. Only shown, with one
  sentence why: files over 512 KB, binary files, text that is not UTF-8, domek.sh's own data folder (`.domek/`), files
  opened while offline and files on a computer with an older domek.sh. On a phone Undo / Redo / Find / **Save** sit in a
  bar at the bottom, above the keyboard.
- **On a phone** (≤ 600 px): the same in one column – ☰ opens the left column (Inbox and Active on top; By project: Inbox
  and the projects with their sessions; the Projects tab shows the Inbox's list on top as *Needs you*), ⧉ N in the
  top bar lists the open windows; a window is full screen and ‹ Back returns to the Overview of its project –
  opened in the Inbox: to the Inbox (the window stays open). **Files** in the top bar opens the side panel as a full-screen view; a file's
  preview opens over it and ‹ Back returns to the tree.
- **Links from an agent** (Terminal and Messages): a web address opens in the default browser; the path of an existing
  file (`/…`, `~/…`, `src/…`, also with `:12`) opens its preview. A folder of an added project
  (`…/.claude/worktrees/x/img/`, hidden ones too) opens in the **Files** panel of its project – the innermost one, when
  projects are nested – unfolded and marked; in a browser and on a phone too, where ‹ Back returns to the session.
  *Open in Finder* is in its ⋯ menu. A folder outside the projects opens in Finder in the desktop app and is plain text
  elsewhere. A folder of another project than the session's is a link only when the session named or printed it. A file
  outside the project opens only when this session named or printed its path, and never when it looks like a secret
  (`.ssh`, `.env`, `*key*`…). In the desktop app **Open in default app** hands documents, pictures and media to the
  system; scripts, programs, HTML and SVG can only be revealed in Finder.
- **+ Add folder** (`a`) is a folder search: with an empty field it lists **Recent** projects and **Suggested
  projects** (folders in your home folder with `.git`, `package.json`, `CLAUDE.md` or `domek.json`, not added yet);
  typing a name searches all folders of `$HOME` (matching letters highlighted, tags *project* / *domek.json* /
  *✓ added*); typing a path (`~/`, `/…`) browses it with breadcrumbs. A click enters a folder, **Add** (or Enter on
  the highlighted row) adds it, ↑/↓ move, Tab completes, **Add this folder** adds the folder you are in. The CLI
  command is under *Advanced*; the desktop app also has **Browse…** (the system dialog). Only folders inside your
  home folder can be added this way.
- **Renaming a session:** double-click a window's tab (Enter saves, Esc cancels), or ✎ next to a name (Sessions,
  Active, Recent, the head of a chat / terminal / run window); on a phone hold a row or tap ✎. The name
  stays: the first prompt, the summary and Continue never change it, and Claude Code gets it too (`--name`) the next
  time domek.sh runs that session (Hermes: `hermes sessions rename`, for domek.sh's own Hermes sessions). An empty
  name brings the automatic one back. Sessions started outside domek.sh keep their own files untouched – their names
  live in `.domek/names.json`. From the shell: `domek rename <runId|sessionId> "<name>"`.

## Stats

The line at the bottom of the left column shows today's tokens and cost; a click opens **Stats** (also ⌘K → *Stats*,
*Stats of &lt;project&gt;*, and Settings → General → Stats – the way in on a phone). Everything is counted on your
computer from what domek.sh and the agents already keep – no AI calls, no estimates.

- **How the work goes** – four measures, all projects or one:
  - *Waiting for you* – how long decisions (approvals, questions, requests, a session asking you something) waited
    from appearing to your answer: the median and the longest of the last 30 days, how many waited over an hour / a
    day, and how many wait right now.
  - *Sessions left alone* – sessions open and idle for more than 2 days (the same ones the Assistant asks about).
  - *Automation runs · 30 days* – done / with a verifier remark / failed, missed runs apart, and the automation that
    fails most.
  - *Agent working time · 7 d* – hours per day agents really worked: automation runs from start to end, and in
    sessions the time from your message to the agent's answer. Waiting for your next message or for your answer to a
    question is not work, and a gap over 10 minutes inside a turn is left out; a permission you answer sooner than that
    still counts. Background agents of a session count too, but several at once in one session count once; sessions
    working at the same time add up. Read from the conversation files Claude Code, Hermes Agent, Antigravity and Codex
    keep anyway, so it also covers days before the update. *Sessions open* below is only context: how long the
    sessions stood open (since their last start).
  - *Your rhythm* – at what hours of the day you answer decisions (30 days, the time zone of the computer domek.sh runs
    on) and how many a day (7 days). Needs at least 5 decisions. A decision that went away while domek.sh was not
    running has no known hour and is left out; only the newest 100 closed decisions are kept, and the tile says since
    when if they do not reach back 30 days.
- **Usage & cost** – Today / 7 days / 30 days (whole days, today included): tokens, billed amounts and the plan's API
  equivalent (never added into one amount), by agent.
- **Trend · 30 days** – tokens and cost per day, all projects or one, billed and plan amounts apart. The total is the sum
  of the bars; its arrow compares it with the 30 days before, up to the same time of day. No arrow when that earlier
  period has nothing, lacks the data, or is not recorded in full – domek.sh's history has to reach back to its first day
  (59 days ago). The cost has arrows only when, in both periods, at most 5% of the tokens belong to entries that report no
  cost of their own (Claude Code terminal sessions report none; what their summary or a verifier cost is in the total, but
  does not count as theirs) and at most 5% of the entries report neither.
- **Projects · 30 days** (all projects) – tokens, cost, median wait, failed runs; a row opens that project's Stats.
- **Most expensive · 30 days** – the five costliest entries; an automation run opens on a click. Claude Code terminal
  sessions report no cost, so they are counted in the notes, not here.

**Export** (bottom of the screen) saves the last 30 days as **CSV** or **JSON**, a row per project (in a project's Stats
only that one): input / output / cache tokens, cost (billed, plan equivalent, billing unknown), decisions, automation
runs and errors, agent working hours. Two columns say what is counted only in part: `decisions_since` – the day decisions
are counted from (later than 30 days ago when older ones are no longer among the newest 100 kept), and
`sessions_without_times` – how many sessions are missing from `agent_hours` because their times cannot be read. Only
numbers and project names – no paths, no titles, no conversations. An empty cell means "not known": also `decisions` of a
project with none since that later day. A single project's file has its name in the file name. It needs a connection.

A project's Overview has one **Stats** line (30-day cost, median wait, failed runs) and **Open stats**. On a phone the screen is
one column; without a connection it shows the last answer it had, marked *Offline*.

## Other computers

With at least one computer under **Settings → Computers** ([how to add one](server-and-phone.md#several-computers)), its
name and a menu to switch stand at the top of the left column, and ⌘K has *Switch to …*. The window then works on that
computer: its projects, sessions, terminals, files and Inbox. Sessions and terminals of this Mac go on while you are away.

- **Files.** Download asks where to save on this Mac; nothing is opened or run after it. Open works for images and PDF;
  other types are saved with Download. Attach by dropping or pasting a file, or with the paperclip – it is sent there.
- **Not there:** Reveal in Finder, picking a folder of this Mac, starting the background scheduler.
- **Of all computers:** the Inbox, the Dock number, system notifications and what waits in the notch, whichever one the window
  works on ([more](server-and-phone.md#several-computers)). A click leads to the computer it is about. The notch lists sessions at
  work only of this Mac, and **Open Inbox** in the menu bar opens the Inbox on this Mac.
- The app connects to the other computer itself, with the access kept in `~/.domek/computers.json`; the window never gets
  that access. Removing a computer cuts its open terminals here and deletes what the window kept of it.

## Themes

Settings → General → Appearance: **Auto** (the system's light or dark), **Dark**, **Light**, and three colour presets –
**Crimson** (black and deep red), **High contrast** (white on pure black, text at least 7:1) and **Slate** (grey-blue,
softer than black). Also in ⌘K: type *theme* or a preset's name. The choice is kept per device (`zb.theme` in the
browser's storage), covers the built-in terminal too and changes colours only. The notch stays black – it blends into
the camera. A new preset: `PRESETS` in `icons.js`, its tokens in `styles/13-palettes.css`, its terminal in
`XTERM_PRESETS` (`app/terminal.js`); `test/palettes.test.js` checks that they agree and counts the contrast.

## Notch (macOS)

An optional pill at the top of the screen that shows your sessions of every agent (Claude Code, Hermes Agent,
Antigravity) without opening the app. Its look follows JedeNotch: a black shape glued to the top edge that molds
into the camera on a notched Mac. **Off by default** – turn it on in **Settings → Notifications → Notch** or with
**Show Notch** in the menu of the domek icon in the menu bar (the two follow each other); the change applies at once
and is remembered by the desktop app (`notch.json` in its own data folder).

- **Collapsed, notched Mac:** a belt at menu-bar height flanking the camera (84 pt each side) – on the left a status
  icon in the colour of the most important state and the number of live sessions, on the right the number of
  sessions that want you (waiting for you + done but not seen yet). **No notch** (a plain Mac, an external screen):
  a 210 × 34 pill in the middle of the top edge – the icon, the count (or "N waiting") and a status dot.
- Colours: waiting for you orange, working green, done but not seen yet blue, the rest grey.
- **Hover** it: the shape grows down from the top edge into a 380-wide list – project, session name, agent and
  state; waiting for you first, then working, then finished turns (new ones first, read ones for 2 hours after
  their last activity). Up to 7 rows, then "+N more". ✕ collapses it; the eye button hides a session until its
  state changes.
- **Click** a session (or its ↗): the main window comes to the front with that session open (the same as its row
  in the left column).
- With no live sessions it still shows (the count is 0, grey), as JedeNotch does.
- It runs while the desktop app runs (no separate process) and shows what the app already knows – no extra hooks,
  no transcripts read. It sits over the menu bar on every desktop and over full-screen apps, never takes the focus
  and has no Dock icon of its own. Sleeping terminals, plain shells and sessions held by another window are not
  listed. Antigravity has no "waiting for you" state (only working / done).
- The notch is found from the built-in screen's shape (a notched panel is 16:10 plus the notch strip) or its menu
  bar height, so a menu bar set to hide automatically does not hide it. With several screens it sits on the
  notched built-in one, else on the main one.

## Dictation

The mic button next to Send (chat, Messages and the terminal's text field; **⌘⇧M** / **Ctrl+Shift+M** in the field)
records your voice; **Done** stops it, **Cancel** / Esc drops it. The speech is turned into text **on the Mac that runs
the app / `domek serve`** with Whisper (whisper.cpp) – nothing goes to a cloud – and the text lands in the field at
the cursor; you check it and send it yourself. The page records with MediaRecorder and converts the audio to 16 kHz
mono WAV itself (no ffmpeg).

**Live text:** while you speak, about once a second the recording so far is transcribed again and the field shows it
dimmed (the working text) – each update replaces only that part, so text you typed before stays as it is. **Done**
replaces the working text with the transcript of the whole recording; **Cancel** takes it out. One preview at a time:
when the engine is still busy (a large model, a second page dictating) the next update is skipped, never queued, and
Done stops a running preview. In a terminal the working text shows only in the Listening… bar – the PTY gets the final
text alone. (`POST /dictation/transcribe?partial=1` in `domek serve`.)

- **Engine:** `whisper-cli` from whisper.cpp – `brew install whisper-cpp` (a ready-made build with Metal on Apple
  Silicon; no compiling). Found on PATH or in Homebrew's folders; `DOMEK_WHISPER_BIN` points to another binary.
- **Model:** downloaded once from **Settings → Dictation** (or when you first press the mic) into
  `~/.domek/models/`, from the official whisper.cpp repository on Hugging Face (a pinned revision), with a progress
  bar, checked by size and SHA-256 before use; **Delete** removes it. Base (60 MB, fast, weak in Polish), Small
  (190 MB, good balance), Large v3 Turbo (574 MB, best – also in Polish; the default on Apple Silicon).
- **Language:** detected automatically, or fixed in Settings → Dictation.
- **Phone:** a browser allows the microphone only over HTTPS – open the page through `tailscale serve` (see below);
  over plain http the mic shows how. The transcription still runs on the Mac.
