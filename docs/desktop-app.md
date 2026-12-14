# The app window (desktop app and browser)

The desktop app (`domek app`) and the web UI (`domek serve`) share one layout – a workspace:

- **Left column:** **Inbox** (only what needs you, from all projects: sessions that ask you
  something, approvals, questions of automation runs, missing outputs – see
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
  card sits on top of the Inbox (desktop and phone) and opens its chat (the ordinary chat view, titled *Assistant*,
  with a strip: what it is, **New conversation**, and a note when it runs on Claude Code instead of your main agent).
  Its drafts are cards in the Inbox (*From the Assistant*) and above the Assistant's field: where it goes (project ›
  session, or a new session), the text, **Send** / **Edit** (in place; Cmd/Ctrl+Enter sends, Esc drops the edit) /
  **Cancel**, and the state – sending, sent (Open session), cancelled, not sent (the error + Retry), interrupted.
  Waiting drafts count in the Inbox counter (left column, the phone's tab bar, the window title). A message sent from
  a draft is marked *from Assistant* in its session's chat (a live terminal cannot carry the mark). New drafts show at
  once: the app and `domek serve` watch the drafts folder (`src/assistant-watch.js`) and refresh the page. Attachments
  are off in the Assistant's chat for now. The number of waiting
  drafts is `assistantDrafts` next to the Inbox counter. API (desktop IPC and `domek serve`): `assistantOpen({ fresh? })`
  → `{ dir, chatId }` for the chat view, `assistantDrafts({ all? })` (also `dir` / `chatId` of the current
  conversation, without starting one), `assistantDraftApprove(id, { text | answers }?)`,
  `assistantDraftEdit(id, …)`, `assistantDraftReject(id)`. Details: [the Assistant](mcp.md#agents-driving-domeksh-domek-mcp).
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
  state while you switch (the terminal is not redrawn, the chat keeps its scroll and draft). × closes the window
  only: a chat or a terminal keeps running and stays in Active (End session ends it). The open tabs come back after
  a reload. `Cmd/Ctrl+1…9` switch tabs, `Cmd/Ctrl+W` closes one (in a browser tab the browser may keep these keys),
  `+` starts a New session. A window whose agent is working glows blue; one waiting for you glows amber.
- **Overview:** **Automations** (each with its schedule, agent, next run, the last runs as dots – click one to open
  that run – and Run now / ✎ / ⧉ / 🗑 / the switch), **Sessions** (chats, terminals and sessions started outside
  domek.sh; live ones on top) and a folded **All activity** (the full timeline with a filter).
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
