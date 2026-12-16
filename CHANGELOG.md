# Changelog

All notable changes to domek.sh are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/)
and the project uses [Semantic Versioning](https://semver.org/) (while in 0.x: minor = new features, patch = fixes).

## [Unreleased]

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

[Unreleased]: https://github.com/bokamix/domek.sh/compare/v0.4.0...HEAD
[0.4.0]: https://github.com/bokamix/domek.sh/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/bokamix/domek.sh/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/bokamix/domek.sh/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/bokamix/domek.sh/compare/v0.0.2...v0.1.0
[0.0.2]: https://github.com/bokamix/domek.sh/releases/tag/v0.0.2
