# Configuration

`domek.json` is a plain file you may edit by hand – that is also the way to change what the app's *New automation* chat
does not (agent, model, inputs and outputs, pinned files, webhook, the folder, the verifier's model); the app picks the
change up on its own. Where the file is: the table below (by default under `~/.domek/`, not in the folder).

## When do schedules run?

**Closing the `domek` window does not stop your automations.** When you open `domek`, it starts a background daemon
(one per user, `~/.domek/daemon.pid`) that keeps running after you close the terminal and takes over all
projects within ~10 s. `domek daemon status` / `domek daemon stop`; disable the auto-start with `"autoDaemon": false` in
`~/.domek/config.json`. The daemon does not survive a reboot or logout – for that use launchd (below).

Tasks fire while **some** domek.sh process is running:

- an open `domek` window – it runs the schedules of all projects (header: “this window runs the schedules of N projects”), or
- the background daemon (`domek daemon`) – all projects, new ones are picked up on the fly, or
- `domek launchd install` (macOS) – a launchd agent that starts the daemon at login and restarts it only if it crashes
  (`KeepAlive` on unsuccessful exit, so a clean exit does not loop). It runs with the `PATH` you had when installing;
  the end-to-end flow (a real `claude` logged in under launchd) has not been verified on many machines yet – after
  installing check `domek launchd status` and `~/.domek/daemon.log`. On Linux use a systemd user service that runs
  `domek daemon`.

Only one process per project fires tasks (a lock in the project's data folder – see *Where it is* below); the others just show the state.
Runs that were due while nothing was running (e.g. the Mac was asleep at 9:00) go to the history as **missed** – they
are not caught up, unless the task has `"catchUp": true` (then it runs once, as soon as the computer is fully awake).
A missed run and its catch-up are one entry in the app's history.

Sleep of the computer (macOS): a Mac asleep wakes for a few seconds every ~15 min in the background ("DarkWake", no
display) – a catch-up started then would freeze with the Mac and die at its time limit. So a catch-up waits until the
system is fully awake (`pmset -g systemstate` lists Graphics; where that cannot be asked: ticks on time for 3 minutes
after the last sleep; whatever it says: ticks on time for 15 minutes), and a run in progress does not count the time the computer slept towards its `timeoutMin` (the
run records it as `sleptMs`). A run that is on time is not held back.

**Stop** in the app ends a run as **stopped** (grey) – not an error: it is not verified, does not count towards
the failure counters, trends or the auto-pause.

A run lives independently of the window: closing `domek` does not stop a working Claude; the result shows up in the
history.

## The `domek.json` file (edit it by hand or ask Claude)

### Where it is (and where the history is)

Adding a folder (Add folder in the app, `domek init`, `domek add`) writes **nothing into the
folder**. The project's `domek.json` and its data (history `runs/`, `state.json`, the lock, uploads, webhook
requests `inputs/<run>/request.json`, logs) live in `~/.domek/projects/<name>-<hash>/` – `<hash>` comes from the
folder's full path, `project.json` there names the folder. The files the agent gives back (the outbox of runs and chat
turns) go to `~/.domek-outbox/<name>-<hash>/`: every automation run of Claude is denied writes to `~/.domek/`,
so the outbox has to be elsewhere – a run may write only its own outbox there (the night guard blocks the rest). In the
app and the API these files keep their `.domek/uploads/…` / `.domek/outbox/…` names. A run gets `--add-dir` only
on its own folders there (outbox, uploads, `inputs/<run>/`, the task's pinned files) – Claude Code and Antigravity alike.
Antigravity has no deny rules, so it can write to all of these folders, not only the outbox.
Once the outside folder holds data, a `.domek/` that appears in the project later (a checkout) does not take over.

| You want | How |
|---|---|
| `domek.json` in the folder (to commit it, share it with the team) | the app: tick **Keep automations in the project folder** in *Add a folder*; the CLI: `domek init --in-project` (or `domek add … --in-project`) for a new project. An existing one: the app's **Project settings** (`c`, or the project menu) – the same box moves the file; the CLI: `domek location project` |
| move it back out of the folder | untick the box in **Project settings**, or `domek location home` |
| see where it is | **Project settings** in the app, or `domek location` (`--path`: only the path – for scripts and agents) |

Moving copies the file as it is: its approval stays, nothing has to be approved again. `location home` also removes the
copy left in the folder (it would win again) and warns when git tracks the removed
file (commit the removal, or the next checkout brings it back). A `domek.json` in the folder
always wins over the one outside. Projects from before this change keep working unchanged: an existing
`domek.json` and an existing `.domek/` data folder in the project
are used where they are – nothing is moved automatically. A file outside the folder is out of reach of `git` and of
the agent working in the project, but it is still approval-checked: changed by anything other than domek.sh, its
tasks wait for your approval. The outside folder is tied to the path – after moving or renaming the project folder on
disk, add it again (the old history stays in the old `~/.domek/projects/…` folder).

```json
{
  "command": "claude",
  "defaults": { "permissionMode": "auto" },
  "schedules": [
    {
      "id": "morning-review",
      "name": "Morning review",
      "schedule": "weekdays 9:00",
      "prompt": "Review the changes from the last 24 hours (git log) and write a summary plus a to-do list.",
      "permissionMode": "auto",
      "model": "sonnet",
      "enabled": true
    }
  ]
}
```

| Field | Required | Description |
|---|---|---|
| `name` | yes | display name (and the session name `⏰ name` in `/resume`) |
| `schedule` | yes* | see below; *optional when `"webhook": true` (a task started only by HTTP requests) |
| `prompt` | yes | prompt sent to Claude Code |
| `id` | no | stable identifier (derived from the name by default); history is tied to the `id`; only `a-z 0-9 . _ -` – anything else marks the task invalid ✗ |
| `enabled` | no | `false` disables (default `true`) |
| `agent` | no | `claude` (default, Claude Code), `hermes` ([Hermes Agent](https://hermes-agent.nousresearch.com)) `antigravity` ([Google Antigravity CLI](https://antigravity.google/docs/cli/headless/), `agy`; automations and live sessions) – see [Agents](#agents); also settable in `"defaults"` |
| `permissionMode` | no | `auto` (default), `acceptEdits`, `dontAsk`, `plan`, `default`, `bypassPermissions` (Hermes: n/a, except `bypassPermissions` → `--yolo`; Antigravity: `auto`/`acceptEdits`/`plan` → `--mode auto`/`accept-edits`/`plan`, `bypassPermissions` → `--dangerously-skip-permissions`, `default`/`dontAsk` → agy's own settings) |
| `model` | no | `haiku`, `sonnet`, `opus`, `fable` or a full `claude-…` name; an unknown name (e.g. the typo `heiku`) marks the task as invalid ✗ and it does not fire. For `hermes`: a provider model name, e.g. `anthropic/claude-sonnet-4.6`; for `antigravity`: a slug from `agy models` (Claude names are skipped) |
| `effort` | no | `low`, `medium`, `high`, `xhigh` or `max` (Hermes: passed as `--reasoning`; Antigravity: `--effort`) |
| `command` | no | per-task CLI override; for a `hermes` task the Hermes CLI (default `hermes`), for `antigravity` the Antigravity CLI (default `agy`, tests: `$DOMEK_AGY_BIN`) |
| `timeoutMin` | no | minutes after which a run is stopped and marked as an error (default `60`, `0` = no limit) |
| `catchUp` | no | `true` – catch up one missed run after startup (once the computer is fully awake) |
| `readOnly` | no | `true` – **only reading** (Claude Code only): the run gets just the Read, Grep, Glob and Bash tools, `permissionMode` is replaced by `dontAsk`, and the run's hook refuses every call that is not reading – Bash only with read-only commands (`git log` / `show` / `diff` / `status`…, `ls`, `cat`, `grep`, `find`… with no writing to files), no Write / Edit, no other MCP servers – whatever your own Claude Code settings allow ([details](verification-and-permissions.md#permissions-for-unattended-runs)). Cannot be combined with your own `--settings` / `--bare` in `command`. Written by the app's *New automation* chat for every idea or sentence that needs nothing more; default `false` |
| `notBefore` | no | a date and time (ISO, e.g. `"2026-12-20T12:01:05.000Z"`): scheduled runs due before it are skipped (not counted as missed). The *New automation* chat sets it when the first run would fall inside the 10-second undo window; Run now ignores it |
| `allowAgentFiles` | no | `true` – the task may change the agent's files (`domek.json`, `AGENTS.md`, `CLAUDE.md`, `.agents/`, `.claude/settings*.json`, `.mcp.json`); default `false`: they are protected and put back after a Claude run (see *Permissions for unattended runs*). Also in `"defaults"` |
| `pauseAfterErrors` | no | turn the task off after this many failures in a row (default `5`, `0` = never; also in `"defaults"` and `~/.domek/config.json`). A failure = the run did not deliver (error, time limit, the verifier found it not done); a verifier remark ⚠, your Stop, missed and skipped runs do not count, and neither do transient failures – the plan's usage limit / 429, the API down or overloaded (5xx), no network, the agent logged out (shown as "the agent is logged out"), a run interrupted by a restart or sleep, a start that failed for a system reason (these neither count nor reset the streak). The reason is kept in `.domek/state.json` and shown with the task; turning the task on again resumes it and counts from zero |
| `verify` | no | `false` turns off post-run verification (on by default) |
| `check` | no | success criteria for the verifier, e.g. `"report.md with today's date exists"` |
| `verifyModel` | no | verifier model (default `haiku`) |
| `cwd` | no | project subfolder to run Claude in |
| `webhook` | no | `true` – the task can also be started by an HTTP request to the daemon (see [Webhooks](webhooks.md#webhooks)); `schedule` then becomes optional. With `permissionMode: "bypassPermissions"` `domek list` and the daemon log warn (prompt injection) |
| `outputs` | no | what a run must deliver: `[{ "name", "type": "file" \| "text" \| "json", "required" (default `true`), "description" }]` (a plain string = a required file). See [Outputs, inputs and the Inbox](#outputs-inputs-and-the-inbox) |
| `inputs` | no | what a run needs from a human: `[{ "name", "type": "text" \| "choice" \| "file", "required", "description", "options" (for `choice`), "askBeforeStart", "value" / "path" (given up front) }]` |
| `files` | no | files pinned to the task: `["templates/report.docx", "docs/brief.md"]` – paths relative to the project (no absolute paths, no `..`; a symlink out of the project is refused when saved from the app / CLI). Every run gets "Files for this task:" with their full paths (and the files uploaded to `.domek/files/<id>/` through the app or `domek files <id> add`); a missing file is a warning in the run, not an error |
| `inputWaitMinutes` | no | how long `request_input` waits for an answer before the run ends as `waiting_input` (default `10`; also in `"defaults"` and `~/.domek/config.json`) |

Top-level `"command"` – see below; `"defaults"` sets defaults for all tasks; `"journal": false` turns off the
[project journal](projects.md#project-journal) for this folder.
`"mainAgent"`: `"claude"` | `"hermes"` | `"antigravity"` – the agent [check domek](projects.md#check-domek), Apply and Discuss use (Antigravity: they run on Claude Code) (default: `mainAgent` in
`~/.domek/config.json`, else `"claude"`).
`"guard": { "allowPushTo": ["owner/repo"] }` – **not used any more** (since 233). It let live sessions push `main` /
`master` past the session guard; now the [session guard](verification-and-permissions.md#permissions-for-unattended-runs)
protects only `~/.domek` and leaves `git push` to Claude Code's own permissions (permission mode, allow / deny rules),
and automation runs never used the list (they never push `main`). The field is still read and validated, so an existing
`domek.json` with it keeps working; it simply has no effect. To keep an agent from pushing `main` in a live session, use
Claude Code's own rules, e.g. `"permissions": { "deny": ["Bash(git push:*)"] }` in `.claude/settings.json`.
`"allowPaidApi": true` – Claude automations of this project may be billed to an API key (`ANTHROPIC_API_KEY`,
`apiKeyHelper`, a Console `/login` key) or use extra usage (paid credits beyond the plan). Without it (the default) such
a run is stopped as soon as its first line shows the source, ends as an error that does not count toward the auto-pause,
and the Inbox asks **Allow paid API for <project>?** (Approve sets this field, Deny keeps blocking). Every Claude run
shows who paid: `subscription`, `API key (ANTHROPIC_API_KEY)`, `extra usage` … ("billed to" in the run's details).

### Outputs, inputs and the Inbox

Names in `outputs` / `inputs`: `a-z 0-9 _ -`, unique. When a task declares any, its prompt gets a short note listing
them (tasks without declarations pay no extra tokens). Every Claude run gets the MCP server `domek`
(`--mcp-config`, your own MCP servers still load) with three tools, pre-allowed with `--allowedTools`:

- `submit_output(name, path | value)` – marks a file (inside the project, not in `.domek/` – or in `$DOMEK_OUTBOX`,
  i.e. `.domek/outbox/<runId>/` – on disk `~/.domek-outbox/<name>-<hash>/<runId>/` unless the project keeps its
  own `.domek/`) or a value as an output. An undeclared name is saved with a warning.
- `request_input(name?, question, type, options?)` – asks you in the Inbox and waits up to `inputWaitMinutes`. An answer in
  time goes straight back to the agent; otherwise the agent ends its turn, the run gets the status **`waiting_input`**
  (not an error) and your answer continues it (`--resume`, the same history entry, with "Input <name>: …").
- `get_inputs()` – inputs given up front (`value`, `path`) and answers from the Inbox.

A required input with `"askBeforeStart": true` that is not given up front: the agent does not start – the run waits in
the Inbox (`waiting_input`) and starts once answered; the next scheduled run of that task is skipped meanwhile. After the
run, every required output must exist (submitted, or a file `<name>.*` in the outbox; not empty) – otherwise the verdict is
a **warning** "missing output: <name>". Hermes has no per-run MCP config: it gets the convention instead (files
`<name>.<ext>` in `$DOMEK_OUTBOX`, questions in `$DOMEK_OUTBOX/needs-input.json` as
`{ "requests": [{ "name", "question", "type", "options" }] }`). Both are read when Hermes exits; a question puts the run
in `waiting_input`, and your answer resumes the latest Hermes session (`--resume <id>` – Hermes names a new session on
every resume) with "Input <name>: …". State: `~/.domek/io/<runId>/`;
answer files: `.domek/inputs/<runId>/`.

**The Inbox** (app and web UI, left column; ☰ on a phone) lists only what needs you. On top a numbered list of the
decisions – approvals, questions and sessions that ask, with the Assistant's one-sentence summary and quick replies, and
sessions left alone (see [the app](desktop-app.md), 241); what is not in that list keeps its card, grouped: *Sessions ask* (a question
with options), *Needs your answer* (questions of runs – a text field, one button per option, or a file from your
phone/computer, uploaded up to 25 MB), *Approvals*, *Asks you* (a live session finished its turn and its
last message asks you something – a question, "which option…", "please confirm…"; a plain report like "Done, the tests
pass." that nobody has looked at for ~2 min is a row of the list too, without any notification), *Missing outputs* (Run again /
Dismiss) and *Not delivered* (a message of yours that did not reach its agent: Send again to the same conversation, Open
conversation, Copy, Dismiss – see [Messages sent to agents](data-and-logs.md#messages-sent-to-agents)). New outputs are not in the Inbox – the run's window shows them. The counter (left column, ☰, the tab title
`(N)`, the PWA badge) counts every item. A run waiting for you is amber ("waiting for you", not an error) in Active, the history and its window,
which also lists its **Outputs** (delivered ✓ / missing ✗) and **Inputs** (your answers). Outputs and inputs are edited
in the task editor ("Outputs & inputs"). From a terminal: `domek inbox` lists the items, `domek answer <runId>
<requestId|name> "<text>"` (or `--choice <option>`, `--file <path>`) answers a question – a run in `waiting_input` is then
continued by the scheduler (daemon or open app).

### Command

Each project can use any **Claude Code–compatible CLI** – it must accept Claude Code's flags (`-p`,
`--output-format stream-json`, `--session-id`, `--resume`, …). Default: `claude` (or `"command"` in
`~/.domek/config.json`, or `$DOMEK_CLAUDE_BIN`). Examples: `claude`, your own wrapper script or alias,
`npx @anthropic-ai/claude-code`. Set it with `domek init --command "…"`, in the `a` (add folder) form, with `c` inside a
project, or by editing `"command"` in the file.

### Agents

Each task picks the agent that runs it with `"agent"` in `domek.json` (or `domek add --agent`; the app's chat keeps the
agent an automation has – change it here by hand):

- **`claude`** (default) – Claude Code, `claude -p` with the project's `"command"`.
- **`hermes`** – [Hermes Agent](https://hermes-agent.nousresearch.com) by Nous Research, run as
  `hermes chat --query-file - --oneshot --format stream-json` in the project folder (the prompt goes in on stdin).
  The CLI is `hermes` from `PATH`, or the task's own `"command"` (e.g. `"hermes -p work"` for a Hermes profile).
  History records status, answer, duration, tokens, the Hermes session id and the estimated cost from Hermes' usage
  report (`--usage-file`; empty if Hermes doesn't provide one). **Open session** / `domek resume` runs `hermes --resume <session id>` in the run's folder (the id is known once
  the run ends). Claude-only settings: `model` takes a Hermes model name (Claude aliases like `sonnet` are skipped),
  `effort` → `--reasoning`, `permissionMode` does not apply – Hermes uses its own approval rules (a command it flags
  as dangerous is denied in an unattended run unless `approvals.single_query_mode: approve` is set in
  `~/.hermes/config.yaml`), and only `bypassPermissions` maps to `--yolo`.
- **Hermes subagents** – a one-shot run (every Hermes task and chat message) may start only
  `delegation.oneshot_max_children` subagents in total (Hermes' default **2**, `0` = no limit); a `delegate_task`
  call whose subagents don't fit is refused as a whole ("Delegation budget for this one-shot run is exhausted").
  `domek hermes subagents` prints the limit, `domek hermes subagents 5` sets it (0–50, through
  `hermes config get/set` – the value is global for Hermes, there is no per-run setting; each subagent costs about as
  much as a run). When a run or a chat hits the limit, its history entry / chat shows
  "Hermes subagent limit reached (N) – raise it: domek hermes subagents <N>". The web/desktop API has the same as
  `hermesSubagents` / `setHermesSubagents`.
- **`antigravity`** – [Google Antigravity CLI](https://antigravity.google/docs/cli/headless/) (`agy`), headless:
  `agy --output-format stream-json [--conversation <id>] [--mode …] [--model …] [--effort …] -p "<prompt>"` in the
  project folder (the prompt goes in as the `-p` argument). Sign in once by running `agy` in a terminal – a headless
  run uses the saved sign-in; without it the run fails with "authentication required" and a hint how to sign in.
  The CLI is `agy` from `PATH`, or the task's own `"command"`. History records status, answer, duration, tokens
  (input / output / thinking / cache – Antigravity reports no cost) and the conversation id. **Open session** /
  `domek resume` runs `agy --resume <conversation id>` in the run's folder; an answer to a request for input
  continues the same conversation (`--conversation <id>`). A headless run never asks: an action that needs approval is
  skipped (the run still succeeds; what agy printed on stderr is shown as a note on the run). `permissionMode`:
  `auto` → `--mode auto` (agy falls back to its default mode where auto is unavailable), `acceptEdits` →
  `--mode accept-edits`, `plan` → `--mode plan`, `bypassPermissions` → `--dangerously-skip-permissions`, `default` /
  `dontAsk` → no flag (agy's `agentMode` and `permissions.allow` rules in `~/.gemini/antigravity-cli/settings.json`).
  `timeoutMin` stops it like any other run. Declared outputs use the outbox convention (as for Hermes).
  **Live sessions** (New session → Google Antigravity, desktop / web / phone): `agy --log-file <project>/.domek/runs/<id>.agylog`
  in a terminal; agy creates its conversation with the first message and names it in that log ("Created conversation
  <id>"), so the history entry learns the conversation id then (the log is removed when the session ends). **Messages**
  reads the conversation from `~/.gemini/antigravity-cli/brain/<id>/.system_generated/logs/transcript_full.jsonl` (your
  messages, its answers, tool calls with their results; its reasoning is not shown) – or from `transcript.jsonl` next
  to it when there is no full one; Antigravity cuts long answers there, and Messages shows such a cut as a note
  ("… N bytes cut by Antigravity …"), with a table or code block around it kept whole; what you send there is typed into
  its terminal. agy asks for permissions in its own terminal UI – Messages shows a note to answer them in Terminal.
  Stop sends Esc. **Continue** runs `agy --resume <conversation id>`. A session an agent starts over MCP
  (`start_session` with `agent: "antigravity"`) gets its first message as `--prompt-interactive=<prompt>`; without a
  running `domek serve` with terminals it fails (Antigravity has no chat engine). The summary at the end runs on
  Claude Code, as for the other agents. Tests point at a fake home with `DOMEK_AGY_HOME`.

The **verifier always runs on Claude Code** (the project's `"command"`), whatever agent ran the task. Without Claude
Code installed, verification is skipped and the run gets a ⚠ warning saying so. The app's *New automation* chat (which
also edits automations) asks Claude too – it only writes `domek.json`.

### Schedule format (local time)

| Example | Meaning |
|---|---|
| `daily 9:00` | every day |
| `weekdays 8:30` | Mon–Fri |
| `weekend 10:00` | Sat, Sun |
| `mon,wed,fri 9:00` | selected days (`sun mon tue wed thu fri sat`) |
| `every 30m`, `every 2h`, `hourly` | interval – must divide the hour (`1 2 3 4 5 6 10 12 15 20 30` min) or the day (`1 2 3 4 6 8 12` h); e.g. `every 45m` is rejected – use cron |
| `once 2026-12-01 09:00` | one-off |
| `0 9 * * 1-5` | cron (minute hour day-of-month month day-of-week) |

Polish aliases work too: `codziennie 9:00`, `dni robocze 8:30`, `pn,śr,pt 9:00`, `co 30m`, `co godzinę`,
`raz 2026-12-01 09:00`.

Changes to the file are picked up live. Invalid JSON doesn't break the schedule – the last valid version keeps
running and the UI shows the error.

## Updates in `~/.domek/config.json`

| Field | Default | What it does |
|---|---|---|
| `updateCheck` | `true` | `false` = no daily check for a new version (and no automatic update). Same as `DOMEK_NO_UPDATE_CHECK=1`. |
| `updateChannel` | `"stable"` | `"beta"` = also beta / pre-releases. |
| `updateMode` | not set | `"auto"` = new versions install by themselves when nothing runs (only an install that follows the releases or npm – never a developer checkout); `"manual"` = the badge and **Update now**. Not set = not asked yet (behaves as manual; the app asks once). Also `domek update --mode auto\|manual`, Settings → General → Updates. See [automatic updates](install.md). |

## Project journal in `~/.domek/config.json`

The [project journal and its timeline](projects.md#project-journal) are written by each project's main agent (`"mainAgent"`):
Claude Code, or Hermes Agent in its one-shot mode; a Google Antigravity project is written up by Claude Code.

| Field | Default | What it does |
|---|---|---|
| `journalHours` | `3` | a new entry at most this often (hours); `0` = the journal is off in every project. |
| `journalModel` | `"haiku"` | the Claude model that writes the entries (`sonnet`, `opus`, … or a full `claude-…` name; an unknown name → `haiku`). Hermes Agent writes with its own default model. |

## Question check in `~/.domek/config.json`

| Field | Default | What it does |
|---|---|---|
| `asksModel` | `true` | when a live Claude Code session ends its turn and the built-in check does not see a question in its last message, a small model (`journalModel`, `haiku` by default; only the last ~1500 characters, at most one call per turn, at most 2 at a time, `--max-budget-usd 0.05`) decides whether it waits for your decision. If it does, the session shows as **waiting for you** in Active, the Inbox and ⌘D. `false` = only the built-in check (also `DOMEK_NO_ASKS_MODEL=1`). A failed call counts as "asks nothing". Calls and cost: **Settings → Diagnostics**. Hermes Agent and Antigravity sessions use only the built-in check. |

## Security settings in `~/.domek/config.json`

App-wide, never in `domek.json`. All of them are off by default; turn one on only when you need it.

| Field | Default | What it does |
|---|---|---|
| `allowInsecureLan` | `false` | `true` = **Connect phone** also offers plain `http://<Wi-Fi IP>:<port>` addresses (only for a `domek serve` listening on that interface). Same as `domek serve --allow-insecure-lan`. Over plain HTTP anyone on the network can read the traffic – prefer `tailscale serve` (HTTPS). See [server and phone](server-and-phone.md). |
| `hooksAllowRemote` | `false` | the webhook listener binds only to a loopback address; a non-loopback `hooksHost` (e.g. `0.0.0.0`) is refused and `127.0.0.1` used instead unless this is `true`. See [webhooks](webhooks.md). |
| `hooksRequireHmac` | `false` | `true` = every webhook request must carry an HMAC-SHA256 signature of the body (`X-Hub-Signature-256` or `X-Zeno-Signature-256`); the token alone (in the path or `Authorization: Bearer`) is not enough. |
| `hooksAllowUrlToken` | `true` | `false` = the token in the address (`/hooks/<key>/<token>`) is rejected (404); only `Authorization: Bearer` or an HMAC signature work – the address then carries no secret that could land in proxy logs. |
