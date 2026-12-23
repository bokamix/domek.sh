# Projects, journal and review

## Projects and discovery

Projects are kept in a global registry, `~/.domek/projects.json` (or `$DOMEK_HOME`). **A project needs no config file** –
a folder without `domek.json` is a project with no automations (sessions, history and chat work; adding an automation
creates its config in `~/.domek/projects/`). Folders get there:

- from the agents' history – every folder Claude Code (`~/.claude/projects/*/*.jsonl`, the `cwd` in the transcript),
  Hermes Agent (`~/.hermes/state.db`) or Google Antigravity worked in, also before domek.sh was installed (at start,
  every 5 minutes and on rescan). A subfolder is not a project of its own: a session in `~/code/app/src` counts for
  the nearest project above it – a folder already on the list or the git repository root (`.git`; a `.git` file = a
  worktree, its own project); only a folder with neither above it (up to your home directory) becomes a project
  itself. Skipped: folders outside your home directory, temporary ones, hidden ones and anything inside them
  (`~/.claude`, `.claude/worktrees/…` checkouts), `node_modules`, `~/Library` (also iCloud Drive's
  `~/Library/Mobile Documents`) and `~/Downloads` unless the folder is a git repository, folders that no longer exist
  and folders you hid. Such a folder is ready at once; one with hooks / MCP servers (`.claude/settings*.json`, `.mcp.json`) or its
  own `domek.json` waits for approval like any folder found automatically. Its newest session counts as the
  project's last activity (the app's left column shows the projects active in the last 7 days, the rest under **Show more**,
  both alphabetical; `domek projects` is ordered by last activity, newest first),
- automatically – domek.sh searches for `domek.json` with Spotlight (macOS, every minute) and by walking
  your home directory (depth 5, every 10 minutes, skipping `node_modules`, `Library`, build folders and dot-folders);
  only files that look like ours (an object with a `"schedules"` array) count,
- explicitly – Add folder in the app, `domek init` or `domek add`.

**Projects found automatically do not run until you approve them.** A `domek.json` can name any command
(`"command"`), so a file that arrived with a cloned repository or a download must not start running on its own. Such
a project is shown in the app as **◇ needs approval** – its schedule, verification, manual runs and Claude launches from the app are off (an explicit `domek run <id>` in
the folder still works – that is you running it).
Approve it in the app (shows the command and the tasks first), `domek projects approve <dir>` or
`domek init` in the folder. Projects you add explicitly are approved right away. If the command of an approved project
changes later (the top-level `"command"` or a task's own `"command"`), it goes back to **◇ command changed** until you
approve it again; changing it yourself in the app counts as approval. Projects registered before approvals existed
stay approved.

A hidden project (`x`) is not added back by discovery until you add it explicitly. A project whose
folder was deleted drops off the list (one whose `domek.json` was deleted stays, with no automations).

Optional settings in `~/.domek/config.json`:

```json
{ "command": "claude", "scanRoots": ["~/code"], "scanDepth": 5, "spotlight": true, "updateCheck": true, "terminalIdleMinutes": 0, "sessionExpireDays": 0, "chatActiveMinutes": 30, "chatAutoEndHours": 0, "journalHours": 3, "mcpRunsPerHour": 20, "mainAgent": "claude" }
```

`updateCheck: false` turns off the daily check for a new version (same as `DOMEK_NO_UPDATE_CHECK=1`) – and with it
automatic updates. `updateMode` (`"auto"` or `"manual"`; missing = not chosen yet, which behaves as manual): new
versions installed by themselves when nothing runs, or by hand – see [automatic updates](install.md); also
`domek update --mode auto|manual` and Settings → General → Updates.
`updateChannel` (`"stable"` default, or `"beta"`; env `DOMEK_UPDATE_CHANNEL`): for an installation through npm the
check reads the package's npm dist-tags – `latest` on stable, the newer of `beta` and `latest` on beta – and
`domek update` runs `npm install -g domek.sh@<version>` into the same npm prefix. An install made by `install.sh`
follows the GitHub releases `vX.Y.Z` of `bokamix/domek.sh` – the newest release on stable, the newest of pre-releases
and releases on beta – and checks the archive against the release's `SHA256SUMS` (see
[Install → Updates](install.md#updates-and-releases)). A developer checkout on a branch keeps `git pull`.

`autoServe` – `false` stops the daemon and the desktop app from keeping a `domek serve` running in the background
(default `true`: 127.0.0.1 only, token required; it owns the shared sessions of the app, `domek claude` and the phone).
`servePort` – the port of `domek serve` without `--port` and of that background serve (1–65535, default 7788;
`0` = any free port).

`terminalApprovals` – a live Claude Code session in a terminal of the app or of `domek serve` asks its permission
questions ("Claude wants to use: Bash `git push`") also in **Messages** and the **Inbox**, with Approve / Deny /
Always in this session – from the phone too (default `true`). How: the session starts with
`--settings ~/.domek/approvals/<terminal>/settings.json`, a `PermissionRequest` hook (nothing in `~/.claude`
changes). The question stays in the terminal at the same time – whichever answer comes first counts; no answer in
domek.sh within 10 minutes → only the terminal's question is left (never an automatic denial). Menus, the "trust this
folder" question and `AskUserQuestion` stay in the terminal. A session started with your own `--settings` or `--bare`
(`domek claude --settings …`) asks only in the terminal. `false` = only in the terminal.

`terminalIdleMinutes` – a built-in terminal session (desktop app, `domek serve`) with no input and no output for this
many minutes sleeps – its process stops and it resumes by itself when opened or written to (a number 1–1440, `0` =
never; **default `0`** – sessions do not stop on their own, you end them; anything else means the default; Settings →
Sessions). Sessions not kept in the history (agent
installers) are closed instead. Read when a terminal starts and when it wakes. The time counts from the process's first
output (or your first keystroke): until then it gets at least a minute, so a slow start is not taken for idleness.

`sessionExpireDays` – a session asleep this many days ends for real: summarized, it moves from **Active** to **Recent**
and **Continue** still works (a whole number 1–365, `0` = never; **default `0`** – a session ends only when you end it; Settings → Sessions).

Sessions end only when you end them (071): values of `terminalIdleMinutes`, `sessionExpireDays` and
`chatAutoEndHours` written before that change are set to `0` once, when `domek serve`, the daemon or the app
starts (marked by `"autoEndOff"` in `~/.domek/config.json`); a value you set again afterwards (Settings → Sessions or
by hand) is kept.

`chatActiveMinutes` – an open chat stays in **Active** for this many minutes after its last message or answer
(1–1440, default 30; `0` = only while working, waiting for you or open in a tab); after that it is listed in
**Recent** as *open – continue*. A chat differs from a terminal: it has no process between messages, so nothing is
running while it waits.

`chatAutoEndHours` – an open chat with no activity for this many hours is ended like **End session** (summary in the
history; a new message continues it later). **Default `0` = never** (a person ends a chat); never during an answer or while it waits for
your approval. Done by the process that runs the project's schedules (`domek serve`, the daemon, the app) and
logged in `scheduler.log`; at most two chats per check.

`pauseAfterErrors` – an automation that failed this many times in a row is turned off (default 5, `0` = never); a
task's own `pauseAfterErrors` or the project's `"defaults"` win over it. See the `domek.json` table.

**Check before a run** (no model, Claude Code automations): before a scheduled run or a catch-up the process that
runs the schedules asks `claude auth status` (with the task's command, cwd and environment – the daemon may be signed
out while a terminal works) and, when the project has a `.mcp.json`, `claude mcp list`. Asked about 10 minutes ahead
and kept for 15 minutes; a catch-up after a sleep waits for the answer (up to a minute). Signed out, or a server of `.mcp.json` that "Needs authentication" / "Failed to connect" /
waits for approval → the run does not start; its entry has status `blocked_config` with one sentence why ("Not
started" in the app) and it does not count toward `pauseAfterErrors`. Signed out also shows one card in the Inbox for
the agent (not one per automation) and a line in Settings → Agents; **Check for tonight** there asks both now. Only a
clear answer blocks – a timeout, an older `claude` without `auth status` or a server missing from the list lets the
run start. Manual runs and webhooks are not checked. `CLAUDE_CODE_OAUTH_TOKEN` (from `claude setup-token`) reaches
the runs.

`journalHours` – the [project journal](#project-journal) gets a new entry at most this often (hours, default 3,
`0` = off for every project).

`journalModel` – the Claude model that writes the project journal (`haiku` by default; `sonnet`, `opus`, … or a full
`claude-…` name; an unknown name → `haiku`). Used when the project's main agent is Claude Code, or when the journal falls back to it; Hermes Agent writes with its own default model.

`asksModel` – `false` turns off the small model (`journalModel`, haiku) that checks whether the last message of a live
Claude Code session asks you something when the built-in check sees no question (default on; one call per turn, its
calls and cost in Settings → Diagnostics; also `DOMEK_NO_ASKS_MODEL=1`).

`mcpRunsPerHour` – how many runs and sessions agents may start over MCP (`domek mcp`: `run_task`, `start_session`) in
one hour, all projects together (default 20, `0` = no limit). Above it they are refused with a message that says so.

`mcpApprovals` – `true` lets an agent over MCP (`answer`) Allow / Deny the permission questions of the sessions it
talks to; default `false` (only you answer them; questions with options it may always answer). Never "Always".

`dictation` – `{ "model": "base" | "small" | "turbo", "language": "auto" | "pl" | "en" | … }`, set from
**Settings → Dictation** (see [Dictation](desktop-app.md#dictation)). Default model: `turbo` on Apple Silicon, else `small`;
default language `auto`.

`mainAgent` – the default [main agent](#check-domek) of a project: `"claude"` (Claude Code, the default), `"hermes"`
(Hermes Agent) or `"antigravity"` (Google Antigravity – its review runs on Claude Code). A project's own `"mainAgent"` in `domek.json` wins.

Set `DOMEK_NO_DISCOVERY=1` to turn discovery off (it also turns off the daily new-version check in the background).

### Pull requests waiting for your review

A project whose folder has a GitHub repository shows a card **Needs your review** while open pull requests ask you (or a
team you are in) for a review: title, number, author, when it was opened, a link to GitHub and **Review**. The list comes
from the GitHub CLI on the computer that runs domek.sh (`gh`, signed in with `gh auth login`; found on PATH or in
Homebrew's folders, `DOMEK_GH_BIN` points to another one) – domek.sh does not read or keep its token. Only the project on
screen is asked about, at most every 5 minutes; **Refresh** on the card or ⋯ → **Check pull requests** asks now. Nothing
waiting, no `gh`, not signed in, no GitHub repository or no network: no card (the reason is in the diagnostic log).

**Review** starts a new session of the project's default agent, with the same permissions as any new session. Its first
message has the pull request's number and address and asks the agent to read it with `gh pr view` / `gh pr diff`, not to
switch branches in your folder, to tell you its remarks in the conversation and to publish nothing on GitHub until you ask.

### Project journal

Every project keeps a journal: at most every 3 hours (`journalHours`), and only when something happened since the
last entry, the project's **main agent** writes a new entry (Claude Code: a small model – `journalModel`, default `haiku`, `--max-budget-usd 0.10`, no tools; Hermes Agent: its one-shot mode with its default model; Google Antigravity has no such mode – its projects are written up by Claude Code) – each entry says who wrote it – a headline, 1–3
sentences and a few points – about what happened since the previous one. The material: the conversations in the
folder (sessions and chats of domek.sh and Claude Code / Hermes sessions started outside it – their summaries, or the
last prompts and answers, shortened), the automation runs (status, verifier note) and the git commits. Shell
terminals are listed only as a fact: their content is never sent to a model. Secrets (tokens, keys, `NAME=value`) are
taken out of every line of the material first, as in the app's other summaries. The entry is written with their one prompt and result
([one generator of summaries](desktop-app.md)); only the call is the journal's own – a separate process that finishes even
when the app is closed. Each call, also a failed or stopped one, is counted (its cost, else its cap) in the summaries'
daily ledger `~/.domek/assistant/summaries-budget.json` (242). Entries are only added
(`.domek/journal.jsonl`); a failed call writes nothing and is retried after the interval. Written by the process
that runs the project's schedules (`domek serve`, the daemon, the app), never twice. All projects shows the newest
entry's headline on the project's card. The project's Overview shows the journal as its **Timeline**, folded to
the title of its newest entry under the sessions and automations (a click or ⋯ → Timeline unfolds it): days with sticky headers, a *Now* node with what happened since the last entry (and **Update now**), every entry opened to its sources (sessions with one line of their summary – a click opens them –, automation runs with their status, commits with +/− lines), filters (All / Automations / Commits) and older entries loading as you scroll. It is the journal, not a list of sessions:
*Now* only counts the conversations (its rows are runs and commits) – the sessions themselves, live and ended, are in
the **Sessions** card (244).

**Build history** (at the end of a short or empty timeline) writes entries for the days before the journal: at most
the last 30 days, only days with conversations, runs or commits, one model call per day, newest day first, with a
progress bar and **Stop**. Only what lies before the journal's oldest entry is written, and nothing an entry already
links to is told again – entries never overlap and a second run adds nothing new. The cost is capped at $1.00 in all:
each call counts its reported cost, or its whole `--max-budget-usd` (0.10) when it reports none, and no call starts
unless a whole cap still fits under the limit (it stops at the limit; **Continue** writes the older days). Hermes Agent
has no cost flag of its own: as the writer its input is cut shorter (16 000 characters instead of 40 000) and every call
counts as a whole 0.10. Entries written this way are marked in the file (`"backfill": true`) and sorted by their time
like the others. `"journal": false` in `domek.json` turns it off for a folder.

### Check domek

**Check domek** in the project view (the line **Suggestions**, under the Timeline) asks the project's **main agent** – Claude Code
or Hermes Agent (a project whose main agent is Google Antigravity is reviewed by Claude Code: agy has no read-only
mode domek.sh could rely on, and no chat for Apply / Discuss), chosen in the project's **⋯** menu (`"mainAgent"` in `domek.json`, else `"mainAgent"` in
`~/.domek/config.json`, else Claude Code) – where the agents went wrong in this folder and what to improve. Only on a
click, never on its own. domek.sh prepares a digest of what is new since the last successful review (the first one:
the last 14 days, with limits): sessions and chats with problem signals (the user correcting the agent, tool errors,
permission denials, the same call repeated), automation runs that failed or got a ⚠ from the verifier (with its
notes), the [journal](#project-journal) and the automations' prompts – plus the paths of `CLAUDE.md`, `AGENTS.md`,
`.claude/settings.json`, skills, agents and commands, and the proposals you dismissed before (never proposed again).
Shell terminals are never read.

The review is a **read-only** run, listed in the history with its cost (*check domek*): Claude Code gets only the
`Read`, `Grep` and `Glob` tools (`--tools`, `--permission-mode dontAsk`, no MCP servers – `--strict-mcp-config`)
and answers with JSON (`--json-schema`); Hermes Agent has no read-only file tools, so it runs with the `todo` toolset
only (`-t todo`: no terminal, files, web or MCP) and gets the instruction files' content in the input. A run is
stopped after 30 minutes.

Each proposal has a category (instructions, automation, permissions, skill, recurring error, other), a reason, links
to the sessions / runs it is based on and the proposed change (a diff, an automation prompt, a new automation, a
permission rule) – and three buttons, all only on a click: **Apply** starts a normal chat session of the main agent
that makes the change (you see and approve its edits as in any chat; a new automation is asked to be added disabled),
**Discuss** starts a session with the proposal as context and nothing changed, **Dismiss** hides it for good (folded
under *Dismissed*, **Restore** brings it back). Stored in `.domek/review.json`.
