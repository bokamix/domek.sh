---
name: domek
description: Create, edit or remove scheduled agent automations (domek.json) – prompts that Claude Code, Hermes Agent or Google Antigravity run unattended at set times in a project folder. Use when the user wants something to happen "every day at 9", "on weekdays", "every 30 minutes", "once tomorrow at 8", asks to automate/schedule a recurring task for an agent, or mentions domek.sh / domek / zb.
---

# domek.sh automations

domek.sh (`domek`, short `zb`) runs prompts in a coding agent on a schedule – Claude Code by default, or Hermes Agent / Google Antigravity per task
(`agent` field). This skill works the same whichever agent reads it (Claude Code, Hermes, Antigravity). Each project
has a `domek.json`. **Where it is:** by default OUTSIDE the project folder, in
`~/.domek/projects/<name>-<hash>/domek.json` (adding a folder writes nothing into it); only when the user chose to
keep it in the folder (e.g. to commit it to git: `domek init --in-project` / `domek location project`) it is
`<folder>/domek.json`. **Always ask domek.sh for the path: `domek location --path --dir <folder>`** and edit that file –
never create a new `domek.json` in the folder on your own (it would hide the one outside);
`domek` runs them on time (`claude -p`, `hermes chat` or `agy -p` in that folder), keeps a history,
and after each run a small verifier agent marks it **done / warning / error**.

Your job: turn the user's wish into a correct entry in `domek.json`, with a prompt that works
**unattended** (nobody will answer questions or approve tools while it runs).

## Workflow

1. **Understand the goal.** If the user already said what and when, don't re-ask. If the first message asks you to
   propose automations first, look around the project and open with 2–4
   numbered proposals (name, what, when) that don't duplicate existing entries; the user picks one or writes their own.
   Otherwise ask briefly, in one message,
   only for what's missing:
   - what the agent should do (and where results should end up – a file, a commit, a summary in the answer…),
   - when (e.g. "weekdays 9:00"),
   - which folder (default: the current working directory),
   - optional: model (haiku for cheap/simple, sonnet default-quality, opus for hard work), what counts as success.
   Ask in **one plain chat message** (a short list) and wait for the reply – do NOT use a question tool (Claude Code:
   AskUserQuestion) or other multiple-choice dialogs. If the reply still leaves something essential unclear, ask a normal follow-up
   message; otherwise fill the rest with sensible defaults.
2. **Look around** the target folder briefly (README, structure) so the prompt references real paths and commands.
3. **Write the prompt** (see "Writing a good unattended prompt").
4. **Show the entry** you're about to add (name, schedule in words, prompt, permission mode, model, check) and ask for a
   quick OK – unless the user told you to just do it.
5. **Write the file** at the path from `domek location --path --dir <folder>`. Read it first if it exists and
   add/modify only your entry; keep all other fields and entries untouched. If it doesn't exist (the folder is not a
   project yet), run `domek init --dir <folder> --yes` first (add `--in-project` only if the user wants the file in
   the folder), then edit the path it prints – or simply use `domek add --dir <folder> --name … --schedule … --prompt …`.
6. **Validate:** run `domek list --dir <folder>` – every entry must show `●` (enabled) and no error. Fix and re-run if needed.
7. **Hand back to the app.** If the session was opened from the domek.sh app (the environment variable
   `DOMEK_RETURN_FILE` is set – the first message says so), after the summary in step 8 run `touch "$DOMEK_RETURN_FILE"`;
   domek then closes this session and shows the new entry. Do it only after the entry is saved and validated, or when
   the user says they're done / want to cancel.
8. **Tell the user** in 2–3 lines: what was scheduled, the next run time (from `domek list`), and that schedules fire only
   while the domek.sh app, `domek serve` or `domek daemon` is running; `domek run <id> --dir <folder>` runs it right now as a test.
   A `domek.json` changed outside domek.sh (also by you) waits for the user's approval before anything in it runs –
   so does a change of hooks, `env`, helpers or MCP servers in the folder's `.claude/settings*.json` / `.mcp.json`:
   tell them to review and approve it in the app (Projects). Never run `domek projects approve` yourself.

## File format

```json
{
  "command": "claude",
  "defaults": { "permissionMode": "auto" },
  "schedules": [
    {
      "id": "morning-review",
      "name": "Morning review",
      "schedule": "weekdays 9:00",
      "prompt": "…",
      "permissionMode": "auto",
      "model": "sonnet",
      "check": "reports/YYYY-MM-DD.md exists and lists today's open PRs",
      "enabled": true
    }
  ]
}
```

| Field | Required | Notes |
|---|---|---|
| `name` | yes | Short human name. |
| `schedule` | yes* | See formats below. Local time. *Optional with `"webhook": true` when the task should run only on HTTP requests. |
| `prompt` | yes | What Claude does on each run. |
| `id` | no | Stable slug: only `a-z 0-9 . _ -` (anything else makes the task invalid). Defaults from name; history is keyed by it – don't change it on existing entries. |
| `enabled` | no | `false` pauses it. |
| `agent` | no | `claude` (default – Claude Code), `antigravity` (see below) or `hermes` (Hermes Agent by Nous Research, CLI `hermes`). Set `hermes` only when the user asks for Hermes. For `hermes`: `model` is a provider model name like `anthropic/claude-sonnet-4.6` (or omit it for Hermes' default), `effort` becomes `--reasoning`, `permissionMode` does not apply (Hermes uses its own approval rules; `bypassPermissions` = `--yolo`). A Hermes run may start only a few subagents (Hermes' `delegation.oneshot_max_children`, default 2, global for Hermes – not a field here); if the task needs more parallel subagents, tell the user to raise it with `domek hermes subagents <N>`. Verification still runs on Claude. `antigravity` = Google Antigravity CLI (`agy`, headless `agy -p`) – set it only when the user asks for Antigravity; the user must have signed in once by running `agy`. For `antigravity`: `model` is a slug from `agy models` (or omit it), `effort` → `--effort`, `permissionMode` maps to `--mode auto` / `accept-edits` / `plan` (`bypassPermissions` = `--dangerously-skip-permissions`, `default`/`dontAsk` = agy's own settings); runs never ask – actions that need approval are skipped. Antigravity also has live sessions (New session in the app). Also allowed in `"defaults"`. |
| `permissionMode` | no | `auto` (default; Claude judges tool risk itself – best for unattended), `acceptEdits` (file edits ok, anything else needing approval is denied), `dontAsk` (deny anything needing approval), `plan` (read-only), `default` (standard Claude Code rules; unattended, anything that would ask is denied), `bypassPermissions` (no limits – only if the user explicitly asks). |
| `model` | no | `haiku`, `sonnet`, `opus`, `fable` or a full `claude-…` id. Anything else is rejected (for `agent: "hermes"` any Hermes model name is accepted, for `agent: "antigravity"` any `agy models` slug). |
| `effort` | no | `low`, `medium`, `high`, `xhigh` or `max`. |
| `timeoutMin` | no | Minutes before a run is stopped and marked as an error. Default `60`; `0` = no limit. Raise it only for long jobs. |
| `check` | no | Success criteria for the verifier – concrete and checkable (a file exists, a commit was made, the answer contains X). |
| `verify` | no | `false` disables verification. |
| `catchUp` | no | `true` = if a run was missed (computer off or asleep), run once when the computer is fully awake again. |
| `readOnly` | no | `true` for a task that only reads and reports (summaries, reviews, digests): Claude Code then gets only Read / Grep / Glob and read-only shell commands (`git log`, `git show`, `git diff`, `git status`, `ls`, `cat`, `grep`, `find`… – no writing to files), nothing is asked and domek.sh's hook refuses anything else, whatever the user's own Claude Code settings allow – `permissionMode` is ignored. Claude Code only (`agent` "claude"); not with its own `--settings` / `--bare` in `command`. Don't set it when the prompt must edit files, run tests or use the network. |
| `notBefore` | no | ISO date and time; scheduled runs due before it are skipped (the app's undo window). You normally don't write it. |
| `allowAgentFiles` | no | `true` only when the task's job is to edit the agent's own files (`CLAUDE.md`, `AGENTS.md`, `.agents/` skills, `.claude/settings*.json`, `.mcp.json`, `domek.json`) – e.g. "update CLAUDE.md every week". Default `false`: Claude runs cannot change them, and any change is put back after the run. Destructive commands (`rm -rf` outside the project, `git push --force`, push to main, `git reset --hard`, DROP/TRUNCATE, `terraform destroy`) are always refused in runs – don't write prompts that need them. |
| `pauseAfterErrors` | no | Turn the task off after this many failed runs in a row (default `5`, `0` = never pause). Verifier warnings, runs the user stopped and transient failures (usage limit, API outage, no network, agent logged out, interrupted run) do not count. Set it only when the user asks (e.g. "never pause it" → `0`). |
| `cwd` | no | Subfolder to run in. |
| `webhook` | no | `true` when the user wants the task started by an HTTP request ("when a webhook comes in…", GitHub/Stripe events). The request body is saved to a file and the agent gets its path with a note that it is untrusted data – write the prompt as "a <kind> event arrived; read it and …". Keep `permissionMode` `auto`/`dontAsk`, never `bypassPermissions` (`domek list` warns). After saving, give the user the address: `domek hook url <id> --dir <folder>` (the token in it is a secret); `domek hook test <id> --dir <folder>` sends a test request. |
| `outputs` | no | What each run must deliver, when the user names a concrete result: `[{"name": "report", "type": "file", "description": "reports/<date>.md"}, {"name": "summary", "type": "text", "required": false}]`. Types `file`, `text`, `json`; names `a-z 0-9 _ -`, unique; `required` defaults to `true`. The agent marks them with the tool `submit_output`; a missing required one turns the verdict into a warning. |
| `inputs` | no | What a run needs from a human: `[{"name": "approve", "type": "choice", "options": ["yes", "no"], "description": "Publish today's post?", "askBeforeStart": true}]`. Types `text`, `choice` (needs `options`), `file`. `askBeforeStart: true` = ask in the Inbox before the agent starts; `value` / `path` = given up front. During a run the agent can also ask with `request_input`. Never put secrets in `value`. |
| `inputWaitMinutes` | no | How long `request_input` waits for an answer (default `10`) before the run pauses as `waiting_input`. |
| `files` | no | Files the agent should have at hand on every run (a template, a style guide, a data sheet): `["templates/report.docx", "docs/brief.md"]` – paths **relative to the project folder** (never absolute, never `..`). Each run's prompt lists them as "Files for this task:" with full paths; a missing one only gives a warning. A file from outside the project: `domek files <id> add <file> --dir <folder>` copies it to `.domek/files/<id>/` (also listed). Don't repeat these paths in the prompt. |
| `journal` (top level) | no | `false` turns off the project journal (a short AI entry every few hours about what happened in the project, from its conversations, runs and commits). On by default; set it only when the user asks. |
| `mainAgent` (top level) | no | `"claude"`, `"hermes"` or `"antigravity"` (its review runs on Claude Code) – the project's main agent: check domek (the "Check domek" button that proposes improvements) and its Apply / Discuss sessions run on it. Missing = the global `mainAgent` in `~/.domek/config.json`, else Claude Code. Set it only when the user asks. |
| `guard` (top level) | no | `{ "allowPushTo": ["owner/repo"] }` – **unused** (no effect since 233: live sessions leave `git push` to Claude Code's own permissions, automation runs never read it). Still accepted in existing files; do not add it. |
| `allowPaidApi` (top level) | no | `true` = this project's Claude automations may be billed to an API key (`ANTHROPIC_API_KEY`, `apiKeyHelper`, Console login) or use extra usage. Missing = such a run is stopped and the Inbox asks the user. Never set it yourself – only when the user explicitly asks to pay per use (changing it pauses the project until approved). |
| `command` (top level) | no | CLI to run; must accept Claude Code flags. Leave as is – changing it pauses the project until the user approves it again in `domek`. |

**Schedule formats:** `daily 9:00`, `weekdays 8:30`, `weekend 10:00`, `mon,wed,fri 9:00`, `every 30m`, `every 2h`,
`hourly`, `once 2026-12-01 09:00`, or 5-field cron `0 9 * * 1-5`. (Polish forms like `codziennie 9:00` also work.)
Minute intervals must divide the hour (1, 2, 3, 4, 5, 6, 10, 12, 15, 20, 30), hour intervals must divide the day
(1, 2, 3, 4, 6, 8, 12); for anything else (e.g. every 45 minutes) use cron.

## Writing a good unattended prompt

The run is a one-shot agent call in the project folder (`claude -p` by default): a fresh session, no chat history, no human. So the prompt must be
self-contained:

- State the goal, the inputs (which files, commands, time window – e.g. "commits from the last 24 h: `git log --since=24.hours`"),
  and the exact output (e.g. "write `reports/<today's date>.md`", "reply with a 5-bullet summary").
- Say what NOT to do when it matters ("don't push", "don't modify source files").
- Never ask the user questions in the text – tell the agent to make reasonable assumptions and note them in the output. If the
  job really needs a human decision or file, declare it in `inputs` (the run asks through the domek.sh Inbox).
- If something can fail (no changes, network down), say what to do then ("if there's nothing new, write 'No changes' and stop").
- Keep it focused; one automation = one job.
- Add a matching `check` so the verifier can confirm the result.

## Improving an automation from its run history

When asked to improve an automation (read the verifier's notes from its recent runs – `domek history --steps`, the rows of that automation:
status, summary, steps the agent took, suggestions):
- Look for patterns: repeated warnings/errors, wasted steps (searching for paths, retrying commands), permission denials,
  outputs in the wrong place, a model that's too weak/expensive for the job.
- Propose specific edits in one plain message (show the new prompt or the changed fields), apply after the user agrees
  (or right away if they said so), keep the `id`, tighten the `check`, validate with `domek list`.
- Per-run details are in `<folder>/.domek/runs/<runId>.json` (fields `verify.steps`, `verify.suggestions`)
  and the full transcript in `<runId>.jsonl` if you need more.

## Editing / removing

- To change an entry: edit its fields in place, keep its `id`.
- To pause: `"enabled": false`. To remove: delete the entry (history stays in `.domek/`).
- Always validate with `domek list --dir <folder>` afterwards.

## Cloning / duplicating

When the user asks to copy, clone or duplicate an automation ("the same but at 18:00", "this one in the other repo too"):

- Prefer the CLI: `domek clone <id> --dir <source folder> [--to <target folder>] [--name "…"]`. It copies every field,
  gives a new unique `id`, names it "<name> (copy)", saves it **disabled** and never copies a webhook token. The target
  must be a registered project (`domek projects`; otherwise `domek init` there first). Then edit the copy (schedule, prompt)
  in the target's `domek.json` and enable it only when the user wants it running (`"enabled": true`, or
  `--enable` on the clone).
- By hand (no CLI): copy the entry, give it a NEW `id` not used in that file (and not used by an old, deleted task – its
  history in `.domek/runs/` would show up), set `"enabled": false`. Into another project also copy values the source
  takes from its `defaults` (agent, permissionMode, model …) if the target's defaults differ. Never copy tokens – they
  live only in `~/.domek/hooks.json`; for a `"webhook": true` copy run `domek hook url <new id> --dir <folder>`.
- Tell the user about warnings `domek clone` prints (another command in the target project, approval needed), then
  validate with `domek list --dir <folder>`.

## Global settings (not in domek.json)

`~/.domek/config.json` holds app-wide settings, never task fields – do not put them into `domek.json`. Among them:
`autoServe` (default `true`: the daemon / desktop app keep a `domek serve` on 127.0.0.1 running for the shared live
sessions; `false` = off), `servePort` (port of `domek serve`, default 7788) and `terminalApprovals` (default `true`:
a live Claude session in a terminal of the app / serve also asks its permission questions in Messages and the Inbox;
`false` = only in the terminal) and `journalHours` (how often the project journal may get a new entry, default 3; `0` = off for all projects), `journalModel` (the Claude model that writes the journal, default `haiku`; the journal is written by the project's main agent – Claude Code, or Hermes in its one-shot mode; Antigravity projects fall back to Claude), `asksModel` (default `true`: a small model checks whether a live Claude Code session's last message asks the user something when the built-in check sees no question; `false` = off), `mcpRunsPerHour` (runs and sessions agents may start over MCP per hour, all projects; default 20, `0` = no limit), `mcpApprovals` (default `false`; `true` = an agent over MCP may Allow / Deny permission questions of the sessions it talks to). `mainAgent` (`"claude"` default or `"hermes"`) is the default main agent of projects without their own `"mainAgent"`. `updateCheck` (default `true`: daily check for a new version) and `updateChannel` (`"stable"` default or `"beta"`: updates also follow beta / pre-releases – npm beta tag or GitHub pre-releases), `updateMode` (`"auto"`: new versions install by themselves when nothing runs; `"manual"`: by hand; not set = not asked yet – change it with `domek update --mode auto|manual`). Security switches, all off by default: `allowInsecureLan` (`true` = "Connect phone" also offers plain-HTTP Wi-Fi addresses), `hooksAllowRemote` (`true` = the webhook listener may bind to a non-loopback `hooksHost`), `hooksRequireHmac` (`true` = webhooks need an HMAC-SHA256 signature, the token alone is not enough), `hooksAllowUrlToken` (default `true`; `false` = no token in the webhook address, only `Authorization: Bearer` or a signature). Change them only when the user asks.

## Useful commands

```
domek list --dir <folder>              entries, next run, errors
domek run <id> --dir <folder>          run now and wait (includes verification)
domek history --dir <folder>           recent runs with done/warning/error
domek hook url <id> --dir <folder>     webhook address of a "webhook": true task (files: JSON
                                         "files": [{"name","contentBase64"}] or multipart/form-data)
domek files <id> [add <file> | rm <name>] --dir <folder>   files pinned to a task
domek clone <id> --dir <folder> [--to <folder>]   disabled copy of a task (new id, no webhook token)
domek app                              the domek.sh app (domek serve: the same in a browser)
domek mcp install [--global]           let agents run tasks and drive agent sessions over MCP
domek mcp install --agent hermes|antigravity|all   the same for Hermes / Antigravity (user-wide)
domek skill install --agent hermes|antigravity|all   install this skill for another agent
```

Where this skill lives: Claude Code `~/.claude/skills/domek/`, Hermes `~/.hermes/skills/domek/`, Antigravity
`~/.gemini/config/skills/domek/` (`domek skill status` shows each).

If the user wants an agent (this one, or an automation acting as an orchestrator) to start other automations and
read their results, or to start agent sessions in projects and talk to them, suggest `domek mcp install` (MCP server
`domek-control`: `list_tasks`, `run_task`, `wait_run`, `get_result`; `list_sessions`, `start_session`,
`send_message`, `read_messages`, `wait_reply`, `answer`). It does not create or change automations – that stays with
the user (and this skill). Runs and sessions started that way are limited in depth (default 2) and to `mcpRunsPerHour`
per hour.
