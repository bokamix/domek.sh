# The app window (desktop app and browser)

The desktop app (`domek app`) and the web UI (`domek serve`) share one layout – a workspace:

- **Left column:** **Inbox** (only what needs you, from all projects: sessions that ask you
  something, approvals, questions of automation runs, missing outputs, messages that did not arrive – see
  [Outputs, inputs and the Inbox](configuration.md#outputs-inputs-and-the-inbox)), **Needs you**, your projects with
  their live sessions under them (what lives right now in every project: terminals, runs in progress and chats that
  are working, waiting for you, open in a tab here or active in the last `chatActiveMinutes` – with the agent, the
  title, the time since it started and its state *working* / *waiting for you* / *open* / *idle*; details below) and
  a folded **Recent** (sessions that ended last, and open chats idle for longer, marked *open – continue*: a message
  continues them as usual). In the **Classic** layout the live sessions are a flat **Active** list under the
  projects instead (`project · title` per row).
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
  `node-pty` keep the chat view (one `claude -p` per message).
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
  of the first version was removed, 2026-12-15; an old `~/.domek/assistant/memory.md` is no longer read). API (desktop IPC and `domek serve`): `assistantPings({ limit?, openOnly? })`,
  `assistantPingReply({ pingId, choice | text })`, `assistantPingDismiss(pingId)`;
  `assistantOpen()` answers `reset` / `previousChatId` when it reset the conversation.
- **Assistant panel** (210 e2): a column on the right of the window, in every view (projects, sessions, Inbox),
  toggled with the ✨ button at the right end of the tab bar or **⌘J** (Ctrl+J); its width is dragged on its left edge
  (double click: default), open / width remembered per browser (`zb.ap`, `zb.apW`). From the top: the **pings** (open
  ones first: kind, time, "*project · session* wants something from you", the summary, quick-reply buttons – a click
  sends at once –, *Your own answer…* when the item takes text, **Go to chat** – the same window a click in the Inbox
  opens – and **Dismiss**; answered / dismissed ones folded under *Earlier*, greyed, with *answered*, *answered
  elsewhere* or *dismissed*), then the **conversation** with the Assistant (the same conversation as its chat tab,
  drawn with the chat's renderer; its drafts Send / Edit / Cancel above the field; ↗ opens it in a tab). Opening the
  panel calls `assistantOpen()`; after a reset a thin *New day – fresh conversation* line shows.
  Closed panel: a dot with the
  number of open pings on its button and, for a new ping, a quiet toast at the right edge (one line; a click opens
  the panel; no sound). With the Files panel open, opening one of them in a window where the main area would drop below
  ~480 px hides the other (a toast says so; the one opened last stays). Also in the ⌘K palette: *Toggle Assistant panel*.
  **Phones and windows ≤ 900 px** (210 e3): a round ✨ bubble at the bottom right with the number of open pings – above
  the tab bar (085) or a session's field, hidden while the keyboard, a dialog, the drawer or the Files view is up. A tap
  opens the same panel as a **sheet from the bottom** (almost the full height; it shrinks with the keyboard): the same
  pings, quick replies, Go to chat, Dismiss, Earlier and conversation. It closes with ×, a tap above it, a drag
  down on its handle / header, Esc, and the phone's Back (one entry of the back stack, 017/074; not in an iPhone
  home-screen app, which has no Back). A new ping while it is closed: a one-line speech bubble by the ✨ for ~5 s (a tap
  opens the sheet at that ping). **Notifications** (091 in the page / the desktop app's, 092 Web Push) of an item that
  has a ping open the panel / sheet with that ping highlighted (`#open/{…target, "ping": id}`); a ping already answered
  or dismissed – or no Assistant on that device – opens the item's window as before. Offline (153): the last pings stay
  readable (kept on the device with `assistantPings`), their buttons are off with "Offline".
  Code: `desktop/renderer/app/assistant-panel.js`, `styles/09-assistant-panel.css`.
- **Inbox automations** (173 e2): the Inbox has its own **Automations** card (under the Assistant's card, above the
  timeline) – the same card as a project's Overview: New automation (the form), the switch, ▶, the last runs, the
  automation's window and its runs. They run in the Assistant's folder (`~/.domek/assistant`, never listed under
  Projects) by the same scheduler as projects, with the Assistant's `domek-control --all`: they read every project, and
  what they send to a session (send_message, answer, start_session) waits in the Inbox as a draft. Only Claude Code
  runs get that MCP server, so the form locks the agent to Claude Code (174). A question (request_input) or a deferred
  approval of their run is in "Needs you" like a project's (*Inbox · Assistant*); a run in progress shows in the left
  column under the Inbox, next to the Assistant's conversations. Their runs show in the Inbox's timeline and in All projects → Next runs (*Inbox ·
  Assistant*). A domek.json of that folder changed outside domek.sh does not run until you approve it in the card
  (*Approve*, on this computer). The API takes the folder like a project's (`project`, `run`, `runNow`, `setEnabled`,
  `taskForm`, `saveTask`, `deleteTask`, `stopRun`, `deleteRun`, `copyResume`); the snapshot names it `homeDir`. CLI:
  `domek add|list|run … --dir @assistant`.
- **Sessions layout – By project (the default):** the live sessions sit under their project's row instead of a
  separate Active list. A project with open sessions (or the selected one) is open; the chevron folds it, folded it
  shows a pill (*1 waiting*, *2 working*, *3 idle*). Every open session stays visible under its project, however
  long idle, in a fixed order – the newest started on top; a change of state only changes the row's look, never its
  place. **Needs you** under the Inbox lists the sessions waiting for your answer or
  approval and terminals whose host was lost, waiting first. When 2+ AI agents (not shells, not automation runs)
  work in one project folder, the project gets a ⚠ N mark – their edits can overwrite each other. Sessions of
  projects not in the list (under Show more or filtered out) show under **Other active**; Recent starts folded.
  **Settings → Appearance → Sessions layout → Classic** brings back the flat Active list (kept per browser / device).
  On a phone the tab bar has **Projects** (its start: Needs you · Working now · Done recently), **Inbox** and **New**.
- **Windows in tabs:** the first tab is the **Overview** of the selected project; every chat, terminal (Claude Code,
  Hermes Agent or a shell), run and the Inbox opens as a full window in its own tab – never twice. A tab keeps its
  state while you switch (the terminal is not redrawn, the chat keeps its scroll and draft). A live session's tab
  is the session: × on the tab (or in the left column) ends it – right away when it is idle, with a choice (Keep in
  background / End session) while the agent works or waits; it stays in the history with Continue. `Cmd/Ctrl+W` and
  the middle click only hide a live session's tab (as Keep in background) and close any other tab. The open tabs
  come back after a reload. `Cmd/Ctrl+1…9` switch tabs (in a browser tab the browser may keep these keys),
  `+` starts a New session. A window whose agent is working glows blue; one waiting for you glows amber.
- **No automations yet** (217): the Automations card is one sentence and up to 4 examples (`src/appdata/examples.js`; some
  come from [recipes/](../recipes/README.md)), and on a project's Overview it sits under Sessions. A click on an example
  opens the New automation form filled in – nothing is saved or run until **Save**. *Review open pull requests* is
  offered only in a repository with a github.com remote and the `gh` command installed; a folder without git gets examples
  about files. **With Claude** in the form of a new automation hands what is filled in to a session that finishes it with
  you (not in the Inbox). After the first automation is added the card stays in place and moves above Sessions the next
  time you open the project.
- **Overview:** **Automations** (each with its schedule, agent, next run, the last runs as dots – click one to open
  that run – and Run now / ✎ / ⧉ / 🗑 / the switch), **Sessions** (chats, terminals and sessions started outside
  domek.sh; live ones on top – also a `claude` open in another terminal, see [install.md](install.md)) and a folded **All activity** (the full timeline with a filter).
- **Side panel** (▥ at the right of the tab bar; the project of the active tab): **Files** – the project's folder
  tree (folders open on a click, `node_modules` only on a click, hidden files dimmed, git marks `M A D R U ?` next to a
  file and a dot on a folder with changes inside; right click / ⋯: Reveal in Finder (a folder: Open in Finder) in the
  desktop app and in a browser on the same machine as `domek serve`, Download in a browser, Copy path; the
  project's ⋯ menu: Open in Finder), **Changes** – branch, ahead/behind and the changed files in Staged / Changes / Untracked (a
  click opens the diff: coloured +/- lines with line numbers, long unchanged parts folded) and **Automations** – the
  project's automations with their last runs as dots and Run now. A file opens as a **preview in a tab**: code with
  line numbers and colours, Markdown rendered (Source shows the text), images, PDF (in a new browser tab / the
  default app), binary files as Download; a file over 1 MB shows its beginning. `r` reloads the preview. Drag the
  panel's left edge to resize it (double click: default width). Everything is read-only.
- **On a phone** (≤ 600 px): the same in one column – ☰ opens the left column (Inbox and Active on top; By project: Inbox,
  Needs you and the projects with their sessions), ⧉ N in the
  top bar lists the open windows; a window is full screen and ‹ Back / a swipe from the left edge returns to the
  Overview (the window stays open). **Files** in the top bar opens the side panel as a full-screen view; a file's
  preview opens over it and ‹ Back returns to the tree.
- **Links from an agent** (Terminal and Messages): a web address opens in the default browser; the path of an existing
  file (`/…`, `~/…`, `src/…`, also with `:12`) opens its preview, a folder opens in Finder (desktop app). A file outside
  the project opens only when this session named or printed its path, and never when it looks like a secret (`.ssh`,
  `.env`, `*key*`…). In the desktop app **Open in default app** hands documents, pictures and media to the system;
  scripts, programs, HTML and SVG can only be revealed in Finder.
- **+ Add folder** (`a`) is a folder search: with an empty field it lists **Recent** projects and **Suggested
  projects** (folders in your home folder with `.git`, `package.json`, `CLAUDE.md` or `domek.json`, not added yet);
  typing a name searches all folders of `$HOME` (matching letters highlighted, tags *project* / *domek.json* /
  *✓ added*); typing a path (`~/`, `/…`) browses it with breadcrumbs. A click enters a folder, **Add** (or Enter on
  the highlighted row) adds it, ↑/↓ move, Tab completes, **Add this folder** adds the folder you are in. The CLI
  command is under *Advanced*; the desktop app also has **Browse…** (the system dialog). Only folders inside your
  home folder can be added this way.
- **Renaming a session:** double-click a window's tab (Enter saves, Esc cancels), or ✎ next to a name (Sessions,
  Active, Recent, All activity, the head of a chat / terminal / run window); on a phone hold a row or tap ✎. The name
  stays: the first prompt, the summary and Continue never change it, and Claude Code gets it too (`--name`) the next
  time domek.sh runs that session (Hermes: `hermes sessions rename`, for domek.sh's own Hermes sessions). An empty
  name brings the automatic one back. Sessions started outside domek.sh keep their own files untouched – their names
  live in `.domek/names.json`. From the shell: `domek rename <runId|sessionId> "<name>"`.

## Notch (macOS)

An optional pill at the top of the screen that shows your sessions of every agent (Claude Code, Hermes Agent,
Antigravity) without opening the app. Its look follows JedeNotch: a black shape glued to the top edge that molds
into the camera on a notched Mac. **Off by default** – turn it on in **Settings → General → Notch** or with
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
