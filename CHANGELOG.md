# Changelog

All notable changes to domek.sh are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/)
and the project uses [Semantic Versioning](https://semver.org/) (while in 0.x: minor = new features, patch = fixes).

## [Unreleased]

## [0.6.1] - 2026-12-30

### Added
- **Edit files in the app.** Open a text file of a project and change it right there – on the desktop, in a browser and on
  your phone, also on another computer you switched to. Save with ⌘S / Ctrl+S or the button. If an agent changed the file
  meanwhile, you choose: Overwrite, Reload from disk or Show diff. Unsaved changes are marked, stay when the connection
  drops, and closing asks first.
- **Create and tidy files in the Files panel.** New file, new folder, rename, move, delete and upload – on a computer and
  on a phone, also on your other computers. A new file opens in the editor, an open tab follows its file with the unsaved
  text, and nothing is ever replaced silently. Delete asks first and uses the system Trash; without one, it says the
  delete is permanent.
- **Folder paths are links.** Click a folder's path in the Terminal or in Messages: when it is in a project you added, it
  opens in the Files panel, unfolded and marked – also in the browser, on the phone and on your other computers.
- **Find by name in the Files panel.** Type a part of a file's or folder's name or path, then Enter or a tap opens it.
- **Type while a session starts.** The window of a new, continued or waking session takes your text from the first moment
  and puts it into the agent once it is ready. Press Enter to have it sent by itself ("Sends when ready", with Undo). A
  failed start, a reload or a lost connection keeps what you typed, and it is held back while the agent asks whether to
  trust the folder.
- **Several computers.** Settings → Computers pairs this computer with your other ones running domek.sh: paste the link
  from `domek serve pair`, see which are online and which need an update, rename or remove them.
- **Work on another computer from here.** In the app, in the browser and on the phone, a switcher at the top of the left
  column opens the projects, sessions, terminals and files of any paired computer. The phone needs to be paired only with
  the main one.
- **One Inbox for all your computers.** What waits for you on any of them shows in the Inbox with the computer's name, and
  one tap opens it there. Counters and notifications cover every computer; ntfy and Telegram stay with their own.

### Changed
- **The side panel is easier to read.** One low row of tabs, compact file rows with indent lines and coloured file types,
  long names shortened in the middle so the ending stays visible, and the file you have open marked in the tree. Search
  highlights what matched, Changes shows each file's folder, and Automations says which run failed and why.

### Fixed
- **Connect phone works in the desktop app when no server runs yet.** It failed with an error before.
- **Ended sessions leave the left column right away**, also when the column is scrolled.
- **Sessions you end are no longer marked as failed** in the history.

## [0.6.0] - 2026-12-23

### Added
- **Colour themes.** Crimson, High contrast and Slate next to Auto, Dark and Light – in Settings → General or ⌘K.
  They cover the terminal too.

### Fixed
- **The open session stands out.** It is violet with a bar on the left, so it no longer blends with sessions that are
  waiting; the left column's scrollbar shows only under the pointer.
- **The context meter in a chat is right for 1M-token models.** It could read 83% when the context was 17% full;
  when a model's window is not known, no percentage is shown.
- **Switching between projects and windows.** What you click shows at once – its own name, then its content, or why it
  cannot be read – never the project you left. A slow project no longer holds up the next one.
- **Back leads to the project.** Back from an open session, run or automation shows that project's Overview, not the
  list of all projects. A session opened in the Inbox still goes back to the Inbox.

### Changed
- **A new left column.** A tree with a coloured rail for each project, a clear frame on the open session, and a
  different shape for every state, so they can be told apart without colour. A project's letter lights up only while
  something in it works or waits for you.
- **Smoother movement.** The drawer and the Assistant's sheet follow your finger's speed and can be caught mid-way,
  screens slide over each other on a phone, and list rows move to their place instead of jumping.
- **A calmer project Overview.** One flat list instead of cards: sessions first, one line per automation, and
  Timeline, Suggestions and Stats folded to a single line you can open.

## [0.5.0] - 2026-12-23

### Added
- **Stats – tokens, cost and how the work goes, for all projects and each one.** A click on the usage line (or ⌘K →
  Stats) shows how long decisions waited for you (median and longest), sessions left idle for more than 2 days, how
  many automation runs finished, had a remark or failed (and which automation fails most), how many hours a day agents
  really worked (from your message to the answer – not how long sessions stood open), and usage by agent, by project
  and the five most expensive entries. Every project's Overview has a compact Stats card.
  **Your rhythm** shows at what hours you answer decisions and how many a day, **Trend** the tokens and cost
  day by day for 30 days, with their totals compared to the 30 days before, and **Export** saves the 30-day table of
  your projects as CSV or JSON – numbers and project names only. The file also says from which day decisions are counted
  and how many sessions are missing from the working hours; what is not known stays empty.
  Counted on your computer from what domek.sh already keeps – no AI calls; one column on a phone, readable offline.
- **New automation is a chat – no terminal.** It opens with 3–4 ideas that fit the project, each with a fact from it
  (“6 commits last week”); one click or **1–4** adds one. Or describe it in one sentence (“every weekday at 9 tell me
  what changed yesterday”). The answer says in one sentence what was saved and when it first runs, with **Run now ·
  Change · Undo**; “make it 8 in the morning” changes it. Ideas and sentences that only read are saved as **only
  reading** – the agent can read files and git history, and domek.sh refuses every edit and every command that would
  write, even where your own Claude Code settings allow it. Anything that would edit files, run commands
  or use the network waits for your **Save**, and a schedule that can't run as asked (“every 45 min”) is not saved –
  you get the nearest ones to pick.
- **Editing an automation is the same chat.** ✎ (its name), **Edit**, **Fix** and the buttons in a run's window open the
  automation in one sentence – when, what, what it may do, the next run – with **Details** (agent, model, time limit, the
  full prompt). Say what to change: “make it 8 in the morning”, “give it 2 hours”, “also list the TODOs”. Only that
  changes, the rest stays as it was, and **Undo** puts it back. **Duplicate** is now a small dialog: the name and the
  project of the copy.
- **Sessions left alone come back to you.** A session that has waited for you for over a day, or finished and sat idle
  for two, gets a row in the list of what waits for you, with a precise summary of what was done, where it stopped and
  what it asks – and **Go to chat**, **Remind me tomorrow** or **Close session** (a second click confirms) right in the row.
- **⌘D – everything that waits for you, and the Assistant, in one window.** The same list as the top of the Inbox,
  handled from the keyboard: ↑↓ to pick, **1–9** to answer, **R** to reply, **G** to go to the chat, **M** to mark as
  read, **T** to remind tomorrow, **D** to dismiss, **X** twice to close the session (Alt+D outside the Mac). The
  Assistant's chat sits under the list, with the same conversation and history – on a computer its panel on the right
  is gone. **Tab** moves between the list and the field, **Esc** in the field goes back to the list; ⌘J and the ✨ button
  open the window with the cursor in the field. Opening it shows what is already known at once and checks for new
  questions right away – new ones are marked **new** without moving your selection. The phone keeps its Assistant
  sheet, which opens with the same list.
- **⌥1–9 jumps between projects** – to the tab you were last in. Hold ⌥ to see the numbers; in the desktop app hold ⌘ to see
  the numbers of the tabs.
- **Menus and tabs work like everywhere else from the keyboard.** In any ⋯ menu type a letter to jump to the item; ↓ on a ⋯
  button opens its menu. Terminal | Messages, Settings categories and Files | Changes switch with ←/→, Home and End.
- **Easier taps on the phone.** Small buttons (Add folder, ⋯ in Files, Copy under messages and code) take a finger-sized
  tap without looking any different.
- **Clearer feedback.** Every finished answer in a chat (and the Assistant's) ends with **Done in …**; Pair / Unpair (Telegram), renaming a
  session and Branch show at once that they are on their way; under the list of what waits for you **Start with …** is
  the one strong button – Send lights up once you type.
- **Errors in plain words in more places.** A missing file, no permission, a full disk, no network, a tool that is not
  installed or a folder that is not a git repository now say so in one sentence with what to do, instead of the raw
  system message.

### Changed
- **One list of sessions in a project.** The project's **Sessions** card now holds everything that ran there: live
  sessions on top, the history under them with a filter – **Sessions / Runs / All** – and **Show more** for older
  ones. The folded “All activity” section, which listed the same sessions a second time, is gone. On a phone, each open
  session of a project shows once: in the sections at the top or, when it has been idle for over a day or there are too
  many to fit there, first in the Sessions card under More – never behind Show more.
- **One place for everything that waits for you: the Inbox.** Its top is now a numbered list – questions, approvals,
  sessions that ask, sessions that finished while you were not looking and sessions left alone, one row per session, the
  newest first – each with one sentence, how long it waits and its actions right in the row (the proposed answers,
  Approve / Deny, Reply, Go to chat, Close session, Remind me tomorrow). Every session marked **waiting** in the left
  column is there; one that only finished sends no notification and leaves the list once you open it or **Mark as read**.
  An approval still shows its command. The ⌘D window, the Assistant's sheet and the phone's Projects tab show the same
  list, and every counter counts the same things. The separate “Needs you” list under the Inbox in the left column is gone.
- **All notifications in one place: Settings → Notifications.** On top what works without setup – notifications on
  this device, Web Push to the phone's Home Screen app and the notch; ntfy and Telegram moved from Phone & Remote under
  **More channels**, unchanged.
- **domek.sh no longer gets in the way of your live sessions.** In a Claude Code session of the app, `domek serve` or
  `domek claude`, `git push` to `main`, `git reset --hard`, `rm -rf` and cloud or database commands are now decided by
  Claude Code's own permissions (its mode and your allow / deny rules), as in a `claude` you start yourself. domek.sh
  still refuses only changes to its own `~/.domek` (approvals, config, tokens). Automation runs keep their night guards.
  `"guard": { "allowPushTo" }` in `domek.json` has no effect any more.
- **The Assistant is quieter.** Its “Earlier” list of answered pings is gone (the Inbox keeps the history); an empty
  conversation offers a few questions to click, and the field looks like the one in Messages.
- **Phone:** a clearer terminal key bar (44 px keys, full labels), the session title fits in two lines, touch targets of at
  least 44 px, readable small texts, the file name visible in a preview, and the Assistant's bubble no longer covers the
  end of a conversation.
- **Phone, round two:** the session header in two rows with 44 px buttons and the agent's avatar back, Settings as a grid of
  all its sections, the Assistant sheet shows a sentence, one main button and **More**, and the decisions window fills the screen.
- **Contrast and focus** of the light theme, focus drawn as a ring, no coloured stripes on the side of cards.

### Removed
- **Active and Conversations in the Timeline.** The Timeline now tells what happened – All / Automations / Commits – and
  no longer lists your sessions a second time; they are in the project's Sessions card.
- **The terminal dashboard.** domek.sh now has one place to work: the app (`domek app`, or `domek serve` in a browser
  and on the phone). Every command line tool stays – `domek` on its own now lists them. Installing is a little
  lighter too (two fewer dependencies).
- **The Classic sessions layout.** Sessions always sit under their project, with the ones that need you on top; the
  flat Active list and its switch in Settings → Appearance are gone.
- **The old chat in New session.** “More… – chat only” is gone: every new session is a live one with Terminal |
  Messages. An old chat from your history opens as its entry, and **Continue** there picks up the same conversation in a
  live session.
- **The message field of a Claude Code session started outside domek.sh.** Such a session now offers
  **Continue in Terminal** – it goes on as a live session with Terminal | Messages, like every other. Hermes Agent
  sessions keep their message field.
- **The automation form, “With Claude” and “Improve with Claude”.** Automations are added and changed in the chat
  instead, without a terminal. What the chat does not change – the agent, the model, inputs and outputs, pinned files,
  the webhook – you change in `domek.json`, a plain file, by hand; `domek add` and the `/domek` skill of your agent
  still work as before.

### Fixed
- Passwords, tokens and keys are now taken out of everything sent to Claude for a summary – also in
  `domek catchup --ai`, a waiting session's last message in the Assistant's pings and the project journal, which sent
  them as they were. All these summaries now come from one place with the same limits as before.
- After closing and reopening the app (or a restart of `serve`), sessions no longer all show as **waiting for you**.
  Only a question the agent asked in the last 24 hours and you have not answered stays in the Inbox – quietly, with no
  new notification – and old messages are no longer sent to the question classifier all at once.
- A Claude session whose sub-agent or background command is still running now stays **working** (left column, notch)
  and no longer pings “waiting for you” too early – the ping comes when that work ends.
- A question an agent asks (and a plan it proposes) shows as the question itself in Messages, not as raw JSON.
- The last tab of each project was forgotten after a page reload, so clicking a project opened its overview instead.
- A session that ends its turn with a question in plain text ("Should I open this as a new task?") now shows as
  **waiting for you** at once – in the left column, the Inbox and ⌘D – and stays there until you answer, even if you already had
  it on screen. Before, it read "done" unless you left it unseen for two minutes. Notifications (phone, Telegram, ntfy)
  still come only when you have not looked at it for a while.
- When the built-in check misses a question in a Claude Code session's last message, a small model (haiku, one cheap
  call per turn) takes a second look. Its calls and cost are in Settings → Diagnostics; `"asksModel": false` in
  `~/.domek/config.json` turns it off.

## [0.4.0] - 2026-12-17

### Added
- **The Assistant is always at hand.** A panel on the right of every view (✨ or ⌘J), a bubble with a sheet on the phone.
  When an agent wants something from you, it says who and what in a sentence or two, with quick replies, your own answer
  and **Go to chat**. A quick reply goes to that session at once. Its conversation starts fresh each day, or when it got long.
- **How full the context is.** Messages of a Claude Code session and the Assistant's conversation show **ctx N%** in the
  header, amber from 60% and red above 85%. Hover it for the tokens and the model.
- **Pull requests waiting for your review.** A project on GitHub shows **Needs your review** while someone waits for you
  (it asks your own `gh`, the GitHub CLI). **Review** starts a session of the project's default agent that reads the pull
  request and tells you what it found – it is told to publish nothing on GitHub and to leave your working copy alone.
- **Active filter in the Timeline.** One click shows only the open sessions and the automations running or waiting for
  you right now – in a project and across all projects in the Inbox. *Now* also lists live sessions first.
- **Not delivered in the Inbox.** A message that did not reach its agent is listed with the reason, a way to its
  conversation (also of an ended session), Send again, Copy and Dismiss. **All messages** shows everything you sent.
- **Claude sessions open in another terminal show as live** – in the project, the Timeline and the left column, also when
  they have been idle since yesterday. Click one to read it or take it over.
- **Switch sessions on the phone.** The header of a session shows **‹ 2/5 ›**: tap the arrows for the previous / next
  session of the same project, or the number for the list. An amber dot means another one is waiting for you.
- **Examples of automations.** A project or an Inbox without automations says what they do in one sentence and offers a
  few ready ideas (a review of pull requests, nightly tests, a morning brief …). A click opens the form filled in;
  nothing runs until you save it. **With Claude** in the form finishes the draft with you in a session.
- **Open in default app** in a file's preview (desktop app), for documents, pictures, audio and video. Scripts and
  programs are never started from there.

### Changed
- **× on a tab ends the session**, the same as × in the left column: an idle one at once (Continue stays in the history); for
  one that is working or waiting for you it asks first, with **Keep in background**. ⌘W and a middle click only hide the tab.
- **Installs and updates use the release archive**, checked against its SHA-256, instead of git. An older git install
  switches over with its next update after this one and stops, touching nothing, if you changed files in it. When
  installing the dependencies fails, the previous version stays in place.
- **The Assistant is a live session.** A new conversation runs like a project's session: **Messages** (as before) or
  **Terminal**, with your permission questions, follow-ups while it works, and sleep and wake. It still sends nothing
  without your OK – also after `/clear`, sleep or a restart. Conversations from before stay chats. The first time the
  agent may ask in Terminal whether you trust the Assistant's own folder.
- **Pick the Assistant's agent**: Claude Code or Hermes Agent (Google Antigravity is not available yet). **New conversation** starts one with
  the agent you used last; the arrow next to it picks another, on the computer and the phone alike. The Assistant's tools
  are added for that conversation only – your agents' own settings stay as they are. An agent that cannot get them on
  this computer says why.
- **A project without automations starts with its sessions.** The Automations card is small and sits under Sessions until
  you add the first one.

### Fixed
- **"Working" means working.** A Claude session is marked as working only while it runs a turn, no longer whenever its
  terminal redraws.
- **Messages do not get lost silently.** When a sleeping session cannot be woken, your message is marked **Not sent**;
  `domek logs --messages` lists what did not arrive. The log stays on your computer.
- **Antigravity limits and model errors show in Messages**, and the session no longer looks busy after one.
- **No blank page after an update.** When a part of the page cannot load, a screen says so and offers the way on.
- Timeline: the dots sit on the line, and the status window in the left column is no longer covered by the page.
- **Links and full paths from an agent open on a click**, in Terminal and in Messages, also on the phone. A web address
  opens in your default browser (no confirmation window; also when it is wrapped over several lines or in code). A full
  path – `/Users/…`, `~/…`, with spaces, non-English letters or `:12` – opens the file's preview; a folder opens in Finder.

## [0.3.0] - 2026-12-14

### Added
- **Notch view (macOS, optional).** Turn it on in Settings → General → Notch: a small overlay at the Mac's notch (or
  a pill at the top of the screen) shows every agent session that is waiting for you, working or newly done. Click a
  row to open that session in the app. Hide it any time with **Show Notch** in the menu bar icon.
- **Send to domek.sh** in Report a bug: send the report privately to the domek.sh team, no GitHub account needed. You
  see and can edit the exact text first; nothing is ever sent in the background. In the terminal: `domek bug --send`.

### Changed
- **Antigravity Messages show full replies.** They are read from Antigravity's complete transcript, so long answers,
  tables and code blocks are no longer cut off with `<truncated N bytes>`.
- **The "What's going on" window is gone** – the Inbox covers it. On the phone the tabs are now Projects, Inbox and
  New. `domek catchup` in the terminal stays.
- The Settings icon is now a gear.

### Fixed
- **Closed terminal tabs stay closed** – they no longer come back on their own a moment later.
- **No more false "working" or unread dots** when you switch, resize or close terminal tabs; only a real reply from
  the agent marks a session.
- **Reinstalling or `domek update` no longer fails** when npm has rewritten `package-lock.json` in the install folder.

### For contributors
- Architecture guide in `docs/development.md`, type definitions for the main boundaries and `npm run check:arch` (also
  run in CI).

## [0.2.0] - 2026-12-13

### Added
- **Mark as unread / Mark as read.** Flag a session to come back to it later – from its row in the left column, its
  tab, the ⋯ menu or your phone. The flag is shared by the desktop app and the browser/phone view.
- **Cost and tokens at a glance.** A line at the bottom of the left column shows today's usage; click it for
  **Usage & cost** – today, 7 and 30 days, per project and per agent, split into subscription plan and paid API. On
  the phone it lives in Settings.
- **Branch a Claude session.** Start a new branch of a conversation – chat or terminal – that carries the parent's
  history; it sits indented under its parent in the left column, and its Messages show the parent's history up to the
  branch point.

### Changed
- **Projects with open sessions come first** in the left column (alphabetically), then the rest (alphabetically). A
  project changes group only when its first session opens or its last one closes, so the list does not jump around.

## [0.1.0] - 2026-12-13

### Added
- **The Assistant in the Inbox.** One chat that sees every project and its sessions: ask what is going on, search past
  sessions, get a session summarized or have a message written to it. Nothing reaches a session on its own – messages,
  answers and new sessions wait as drafts you Send, Edit or Cancel. Its conversations sit under the Inbox in the left
  column and close like a project's sessions.
- **"What next?"** – one click starts a new Assistant conversation that sums up your open sessions and recent runs and
  suggests the next 3–5 steps.
- **Project timeline.** The project's Overview now shows what happened day by day – conversations, automation runs
  and commits, written up by the project's default agent. "Build history" fills in up to 30 days back, with a cost
  limit and a Stop button.
- **The Inbox is your home project.** A greeting, a timeline across all projects and the Assistant, and automations
  of its own (Claude Code with the domek.sh tools) – e.g. "every day at 9:00, summarize what happened in all
  projects". Their questions and approvals show up in Needs you.
- **What's new** – this page: the app opens it once after an update; it is always one click away.

### Changed
- **Projects in the left column are alphabetical** and stay in place; a project idle for 7 days moves under
  "Show more". Sessions under a project keep a stable order too.
- **macOS: the app is called domek.sh** in the menu bar, the Dock and Cmd+Tab.
- **The Inbox has its own tabs** – the Inbox and your Assistant conversations; a project's tabs stay open in the
  background and come back when you pick the project.
- **Messages follows Claude Code after `/clear`, `/resume` and compaction** – it switches to the current
  conversation with a "New conversation" divider, and a "Working in background" bar shows agents still running after
  the turn ended.
- **One meaning for every state.** A failed run is shown as failed everywhere, even when the verifier passed; a run that
  finished with a warning is "done – check this" (⚠) everywhere.
- **Errors in plain words.** Errors and dialogs say what happened and what to do; the technical details sit under
  "Details". The Agents screen got clearer cards and a "Connect domek.sh tools" button.

### Fixed
- The "was updated – Restart" bar can be clicked in the desktop app (the window's drag area no longer covers it).
- Resizing the left column or a panel always ends cleanly; the terminal resizes once, when you let go.
- End session after a lost connection to the server really ends the session, without a false "ended".
- A sub-agent that has handed back its report no longer hangs as "waiting"; a session silent for 2 hours shows as
  "no news" instead.
- An Assistant draft saved right after the app started watching no longer gets lost on macOS.

## [0.0.2] - 2026-12-09

### Added
- **The first public release of domek.sh** – a home for your AI agents.
- **Automatic updates, your choice.** Asked once (the installer in a terminal, else the app's first start):
  new releases install by themselves when nothing runs, or by hand with the Update button. A failed update keeps the
  old version. Change it in Settings → General or with `domek update --mode auto|manual`.
- **Scheduled automations for coding agents.** Each project keeps its automations in `domek.json` (by default outside
  the project folder, in `~/.domek`): a name, when it runs and a prompt. Claude Code, Hermes Agent or Google
  Antigravity runs it unattended in the project folder; the run history, the agent's session (`claude --resume`) and a
  **verifier** that checks the files and `git` before a run counts as done. Missed runs catch up after sleep, repeated
  errors pause an automation, webhooks can start a task, declared outputs and inputs bring a human into the loop.
- **One session, many screens.** `domek serve` keeps the agent's terminal alive, so the same Claude Code, Hermes or
  Antigravity session can be watched and answered from the Mac, the desktop app and the phone (`domek claude`,
  `domek hermes`, `domek shell`, `domek attach`). Idle sessions fall asleep and wake up in place when you open them –
  they only end when you end them.
- **Messages view for live sessions.** A chat-style view next to the terminal: approvals (Approve / Deny / Always),
  questions with options, sub-agent cards, attached files and images, markdown tables.
- **Inbox only when an agent really needs you** – permission requests, questions and requests from automations; plain
  "done" messages stay out. A "What's going on?" panel summarizes every active session in one place.
- **Desktop app, web app and terminal UI** over the same projects: the desktop app (macOS, Linux), `domek serve` for
  the browser and the phone (pairing link, Tailscale, web push notifications) and a terminal dashboard (`domek`).
- **Agents.** The Agents screen detects, installs and signs in to Claude Code, Hermes Agent and Google Antigravity.
- **Shared agent context.** `domek context status` and a Context screen show which instructions, skills and MCP
  servers each agent sees (AGENTS.md, `.agents/skills`, `.mcp.json`), with previewed fixes, backups and Undo.
- **MCP servers.** `domek mcp` lets agents list projects and automations, start runs and work with sessions; the
  domek skill and the MCP server can be installed for Claude Code, Hermes and Antigravity.
- **Project journal** with a periodic summary of what happened, and a review of a project's automations.
- **Local dictation** with Whisper (models downloaded on demand and checked with SHA-256).
- **Installs and updates from releases, checked with SHA-256.** `install.sh` and `domek update` take the newest
  release `vX.Y.Z` of `bokamix/domek.sh`: the release archive is checked against the release's `SHA256SUMS` (a mismatch
  stops with nothing changed). Beta channel = pre-releases too. Also on npm as `domek.sh`.
- **Report a bug** builds a report locally (secrets and paths masked), lets you review it and opens a GitHub issue –
  nothing is sent by the app. Local diagnostic logs in `~/.domek/logs` (no message content).

[Unreleased]: https://github.com/bokamix/domek.sh/compare/v0.6.1...HEAD
[0.6.1]: https://github.com/bokamix/domek.sh/compare/v0.6.0...v0.6.1
[0.6.0]: https://github.com/bokamix/domek.sh/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/bokamix/domek.sh/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/bokamix/domek.sh/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/bokamix/domek.sh/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/bokamix/domek.sh/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/bokamix/domek.sh/compare/v0.0.2...v0.1.0
[0.0.2]: https://github.com/bokamix/domek.sh/releases/tag/v0.0.2
