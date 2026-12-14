# Usage

```bash
domek               # dashboard of all projects
```

Screens: **dashboard** → **project tasks** → **history** → **run details** → session.

## Dashboard

One row per project: active tasks, number of runs, how many ended **done ✓ / warning ⚠ / error ✗**, the last run,
the next run, and who is running the schedule (this window, the daemon or another window). The header shows the
project discovery status (“searching for domek.json…” or “last scan today 09:00 · new: 2”).

| Key | Action |
|---|---|
| ↑↓ / `j` `k` | select |
| enter / → | open the project |
| `a` | add a folder (current one by default) and set its command |
| `f` | rescan the disk for `domek.json` now |
| `x` | hide the project: its schedule stops; the file and history stay on disk. Restore with `a` or `domek init` |
| `q` | quit |

## Project tasks, history, run details

| Key | Task list | History | Run details |
|---|---|---|---|
| ↑↓ | select | select | scroll (PgUp/PgDn, `g`/`G`) |
| enter | task history | details | open session |
| `r` | run now | | |
| `n` / `e` / `d` | new / edit / delete | | |
| `D` | duplicate (see below) | | |
| space | enable/disable | | |
| `h` | all history | | |
| `c` | set the project's CLI command | | |
| `o` | | open session | open session |
| `s` | | | stop a running task |
| `x` | | delete entry | |
| esc | back to dashboard | back | back |

In the task form: tab/↑↓ – field, ←→ – option, ctrl+e – edit the prompt in `$EDITOR`, ctrl+s – save.
In a text field: ctrl+u clears, ctrl+w deletes a word.

Confirmations: `y` yes · `n`/esc no.

## Adding an automation: manually or with Claude

`n` in a project asks how:

1. **manually** (`1`/`m`) – the form above,
2. **with Claude** (`2`/`c`/enter) – Claude Code opens right here, in the project folder, with the `domek.sh`
   skill. It asks in one plain message what the automation should do and when (no multiple-choice dialogs), writes an
   unattended-friendly prompt (with a `check` for the verifier), adds it to `domek.json` and validates it with
   `domek list`. When the entry is saved you are **taken back to domek automatically** (or type `/exit`),
3. **with Claude in a new terminal window** (`3`/`w`) – same, but domek stays open next to it and picks up the new entry
   live. Works with tmux, iTerm, Ghostty and Terminal.app; for other terminals set a template in
   `~/.domek/config.json`, e.g. `"terminal": "wezterm start -- zsh -lc {cmd}"`.

## Duplicating an automation

A copy of a task gets every field of the original (prompt, schedule, agent, model, permissions, verification,
`"webhook": true`, fields domek.sh does not know), a new `id`, the name "<name> (copy)" ("(copy 2)", …) and starts
**disabled**, so the same work never runs twice. Its history is empty and a webhook task gets **no token** – a new address
is made only on request (`domek hook url <id>`). The new `id` is never one used by a deleted task (its history or webhook
token are not inherited).

- **TUI:** `D` on the task list – a disabled copy in the same project (space turns it on).
- **App / browser / phone:** the ⧉ button in a task row (or `D`) opens the form of the copy – change the name, time or
  the **project** it goes to (any registered one) and press *Create copy*.
- **CLI:** `domek clone <id> [--to <dir>] [--name "…"] [--enable] [--dir <source project>]`.

Into another project, values the original takes from its project's `defaults` (agent, permissions, model …) are written
into the copy where the target's defaults differ; the target's own `command` stays. You get a warning when the target runs
a different command, and when the task has its own `"command"` – the target then needs approval again
(`domek projects approve <dir>`) before it runs anything.

History entries in `<project>/.domek/runs/` never decide what runs: the command, permission mode, tools, model,
folder and MCP depth of a run, session or chat are kept in `~/.domek/runmeta/` (0600) when domek.sh creates the entry.
An entry without that copy (put into the project by someone else, or from before this change) is shown and can be
continued with the command of the approved `domek.json` (or `claude`) in the project folder, without a permission mode
of its own – no summary, verification or Inbox continuation runs for it. A project waiting for approval (new, or its
commands changed) has its history only read. The copies are bound to the project's folder: after moving or renaming the
folder, its earlier entries become entries without a copy.

The skill is installed automatically on first use into `~/.claude/skills/domek/` (`domek skill install` does it
by hand; `domek skill status` / `uninstall`). Once installed, you can also just ask Claude in any session – "run this
every weekday at 9" or `/domek` – and it will create the automation.

The same skill works in Hermes Agent and Google Antigravity: `domek skill install --agent hermes|antigravity|all`
copies it into `~/.hermes/skills/domek/` and `~/.gemini/config/skills/domek/` (`all` = every installed agent;
without `--agent`: Claude Code only). Running it again changes nothing; a copy that differs (e.g. edited by hand) is
saved to `~/.domek/backup/` before it is replaced. `domek skill status` lists every agent.

## Opening a session

`o` (or enter in run details) opens a menu:

1. **here** (or enter) – runs `claude --resume <session>` in this terminal; exiting Claude (`/exit`) brings you back
   to domek.sh in the same place (meanwhile a temporary daemon keeps the schedules running),
2. **new terminal window** (or `n`) – a new tmux window, iTerm tab or Terminal.app window,
3. **copy the resume command** (or `c`) – `cd <folder> && claude --resume <session>` to the clipboard.

From the shell: `domek resume last` (or a run id), `domek resume last --print` just prints the command.

## Commands

```
domek                      UI: dashboard of all projects → tasks → history → session
domek init [--command …]   create domek.json in the current folder (with a disabled sample task) and add it to the list
domek projects             list all projects with stats (runs discovery first; ⏸ = waiting for approval)
domek projects approve <dir>   approve a project found automatically (or whose domek.json changed outside domek.sh)
domek list                 list the tasks of the current project
```

Approval (075): a `domek.json` domek.sh did not write – found on disk, in a folder you add (`domek` in the folder,
`init`, `add`, `--dir`, “Add folder”), or changed by hand / by an agent / by `git pull` – runs nothing until you approve
it. The window (app, dashboard `y`, CLI `[y/N]`, `--yes` for scripts) lists every task with its permission mode,
command, `cwd`, webhook and other fields, dangerous ones flagged; the approval covers exactly that content. Changes made
in domek.sh itself (forms, toggles, `domek add`) keep the approval. An empty or new file is approved right away.

The approval also covers what Claude Code itself runs in the folder with every automation (088): `hooks`, `env`,
credential and other helpers (`apiKeyHelper`, `awsAuthRefresh`, `otelHeadersHelper`, `statusLine`, `processWrapper`…),
plugins and marketplaces, MCP enabling, `sandbox`, `permissions.defaultMode` and `permissions.additionalDirectories`
from `.claude/settings.json` and `.claude/settings.local.json`, and every server in `.mcp.json` – in the project folder,
each task's `cwd` and the folders up to the git root. A change there (a `git pull`, an agent, by hand) pauses the project
like a changed `domek.json`; the window lists these entries with `[new]` / `[changed]` / `[removed]`. Permission rules
(`permissions.allow` / `ask` / `deny` – Claude Code writes them on “don't ask again”), theme, model and other plain
settings are not part of the approval. A folder with its own hooks or MCP servers is never approved right away, even
with an empty `domek.json`. Projects approved before this check keep running: their current files are taken as
approved once. `domek mcp install` re-pins `.mcp.json` of an approved project.

```
domek add --name "…" --schedule "daily 9:00" --prompt "…" [--agent claude|hermes|antigravity] [--model haiku] [--permission-mode auto] [--effort …]
domek clone <id> [--to <dir>] [--name "…"] [--enable]   copy a task (disabled, no webhook token), here or into another registered project
domek run <id> [--no-wait] run a task now (waits for the result and the verification)
domek history [n]          recent runs
domek overview [n] [--days N] [--filter all|scheduled|sessions] [--json]   all projects at a glance (below)
domek catchup [--ai] [--json]   what is going on in every active session (below)
domek resume [runId|last] [--print]   open a run's session in Claude Code (or print the command)
domek rename <runId|sessionId> "<name>" [--dir …]   a name that stays for a session / run ("" = automatic again)
domek daemon [--dir …]     run the schedules of all projects without a UI (--dir: just one project) + the webhook listener
domek files <id> [add <file> [--copy] | rm <name|path>]   files pinned to a task: a project file is pinned by its
                             path ("files"), a file from outside (or --copy) is copied to .domek/files/<id>/
domek hook url <id>        webhook address of a task with "webhook": true (creates its token)
domek hook rotate <id>     new webhook token – the old address stops working at once
domek hook test <id> [file.json]   send a test POST (body from the file, default {"test":true}) to the running daemon
domek agents               which agents (Claude Code, Hermes Agent) are installed / signed in: version, path, how to install
domek agents install <agent> [--yes]   show the official installer of claude | hermes and run it after a yes
domek agents login <agent> sign in to the agent in this terminal (claude; hermes setup)
domek hermes subagents [N] Hermes Agent: print / set the subagent limit of one-shot runs (0–50, 0 = no limit; global for Hermes)
domek launchd install      background daemon via launchd (macOS): starts at login, restarted after a crash
domek launchd uninstall | status   (uninstall also stops the running daemon)
domek app [--foreground] [--yes]   the desktop app (asks to install it the first time; detached from the terminal)
domek serve [--port 7788] [--host 127.0.0.1] [--token …]   the app UI in a browser + the schedules (see below)
domek serve --show-token   print the access token
domek claude [claude args] Claude Code here as a shared session of domek serve – the same live session in this
                             terminal and on the phone (see "One session on the Mac and the phone"); Ctrl-\ detaches
domek hermes [args] | domek shell   the same for Hermes Agent / your login shell
domek attach [n|id]        attach this terminal to a live session (no argument: the list)
domek mcp [--all] [--project <dir>] [--max-depth N]   MCP server for agents (see "Agents driving domek.sh")
domek mcp install [--global] [--all]   add that server to .mcp.json of the project (--global: Claude Code user config)
domek mcp install --agent hermes|antigravity|claude|all   the same for another agent (Hermes, agy: user-wide)
domek mcp status           which agents have the server
domek context status [--json] [--global]   what Claude Code, Hermes and agy see here: instruction files (which one
                             wins), skills, MCP servers, where they differ and possible fixes – read only
domek context apply <code> [--item X] [--choice id] [--yes]   preview a possible fix (a diff / the files);
                             --yes applies it – a copy goes to .domek/backup/ first (in the app: Context → Preview…)
domek context apply --global <code> [--item X] [--choice id] [--yes]   the same for your home layer: ~/.agents/AGENTS.md
                             and ~/.agents/skills as the shared source, linked for Claude / agy / Hermes; MCP through
                             the agents' own CLIs; copies in ~/.domek/backup/ (in the app only on this computer, not
                             from a phone)
domek context undo [--global]   put back the last applied fix (only while nobody changed those files since)
domek bug [--title …] [--what …] [--repro …] [--no-errors] [--print|--send]   report a bug: a masked report
                             (version, system, agent versions, recent errors) saved in ~/.domek/reports and opened as a
                             new GitHub issue in the browser – you review and submit it; --print: only print it and the
                             link; --send: print it and send it privately to the domek.sh team (bugs.domek.sh)
                             (alias: domek report; see docs/data-and-logs.md#reporting-bugs)
domek feature --idea "…" [--title …] [--print]   request a feature: your idea (no logs, no system details) opened
                             as a new GitHub issue in the browser – you review and submit it
```

`--dir <path>` selects the project folder (default: the nearest folder upwards with `domek.json`, or the
current one).

**What's going on?** (`domek catchup`; for scripts and agents also the serve API calls `catchup` and `catchupAi` –
the app itself has no such panel, the Inbox and the left column cover it): one card per active
session – the same list as **Active** (live and sleeping terminals, open chats, runs in progress) – with its state in
words and since when, your last message, the first line of the agent's last answer, its last tool and what it waits
for (an approval, a question, a reply); a plain shell shows the last lines of its screen. A line on top sums it up
("2 working, 1 waits for you, 1 idle since 2 h"). Sessions idle or asleep for over a day are marked (`suggestEnd`) –
nothing ends on its own. `--ai` (API: `catchupAi`) adds 2–3 sentences per session written by Claude haiku
(`claude -p` without tools, like the journal); the summary is kept per session and asked again only when the
conversation changed, at most two at a time, 90 s each; a failure keeps the data card. A shell's screen is never sent
to a model.

**All projects** (`domek overview`, in the app the API call `overview`): the next runs of every approved project
(today and tomorrow by default, `--days 1–14`; two tasks of one project at the same minute are flagged ⚠), per project
the enabled / all tasks, runs of the last 24 h and 7 days by result (✓ success · ⚠ warning · ✗ error · ? waiting for
input; sessions are not counted), the cost of 7 days (runs and sessions), the last run and the next one, plus the
counters of Active and the Inbox, then the last `n` entries of one shared history of all projects (`--filter`; the API
pages with `before` = `history.nextBefore`). It is read at most every ~2 s and never scans sessions started outside
domek.sh (that happens only in a project's own view).
