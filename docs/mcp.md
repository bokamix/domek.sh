# Agents driving domek.sh (`domek mcp`)

`domek mcp` is an MCP server (stdio, name `domek-control`) for any MCP client – Claude Code, Hermes Agent, Claude
Desktop. An agent connected to it can read the automations and start them, and start agent sessions in projects,
write to them and answer their questions. It does not create or change automations – you do that.

| Tool | What it does |
|------|--------------|
| `list_projects` | the project of the server (with `--all`: every registered project, with `waitingForApproval`) |
| `list_tasks` | tasks: name, schedule, enabled, runs in progress, last run and its status |
| `task_status(name)` | one task with its last run in full |
| `get_result(run_id \| name)` | a run (or the latest run of a task): status, result text (cut at 4000 characters, `truncated` says how much is left), cost, verifier verdict, `waitingFor` / `missingOutputs`, path to the full log (`.jsonl`) |
| `run_task(name)` | starts a run now – the same as "run now" in the app / `domek run` (normal history, verification, timeout; no lock, so a running daemon is not disturbed) – and returns its `run_id` at once |
| `wait_run(run_id, timeoutSec)` | waits up to `timeoutSec` (default 120, max 300; `0` = just check once) and returns the result, or `{"status":"running"}` – call it again. A finished run whose verifier has not started yet has `verify: {"state":"pending"}` and a `note` (wait_run gives it up to 15 s first) |
| `list_sessions(limit?)` | the agent sessions (Claude Code / Hermes) of the project: live ones and the last `limit` ended ones (default 5) – `session_id`, `agent`, `engine` (`terminal` / `chat`), `title`, `state` (`working` · `waiting` = waits for a message · `question` · `approval` · `ended`), `origin` |
| `start_session(prompt, agent?)` | a new session in the project with this first message – `agent` `claude` or `hermes`, default the project's [main agent](projects.md#check-domek) – and its `session_id` at once. It is a normal session of the app: Active, Messages, Inbox, the history; you can open it and take over |
| `send_message(session_id, text)` | like Send in Messages. Refused while the agent works, asks a question or waits for a permission answer |
| `read_messages(session_id, since?)` | the messages (no reasoning; each tool call as one line, `Bash: npm test – failed: …`), `state`, the open `question` / `approval`; `next` = the `since` of the next read. Long ones are cut at 4000 characters, the whole answer at ~16 000 (older messages first) |
| `wait_reply(session_id, timeoutSec)` | waits (default 120 s, max 300, `0` = check once) until the turn ends, the agent asks or waits for an approval; returns `reply` (the agent's text of that turn) and its messages, or `state: "working"` – call it again |
| `answer(session_id, answers \| decision)` | `answers`: one per question of the open question (Claude's AskUserQuestion, Hermes's clarify) – an option label, your own text, or a list of labels for a multi-select one. `decision`: `allow` / `deny` of a permission question – **only with `"mcpApprovals": true`** in `~/.domek/config.json` (off by default: you answer those); never "always" |

| `search_sessions(query, project?, days?, limit?)` | full-text search in the history – chats, terminal sessions and automation runs of domek.sh and the sessions started outside it in the project folders (Claude Code, Hermes, Antigravity). All words must occur. `days` default 30 (`0` = all), `limit` default 10 (max 30). Each result: `session_id`, `project`, `source` (`domek` / `external`), `agent`, `kind` (`chat` / `session` / `run`), `title`, `at`, `snippet` around the hit; newest first. Stops after ~8 s (`truncated`) |
| `session_summary(session_id)` | one session or run (an id from `search_sessions` / `list_sessions`): its summary when it has one (`from: "summary"` – `summary`, `steps`, `files`, `todo`), otherwise its newest messages up to ~8000 characters (`from: "transcript"`). Never starts a model |
| `project_timeline(project, since?, limit?)` | the project's journal (what happened in it): entries newest first – `from`, `to`, `title`, `summary`, `points` (`written_later` on entries made by Build history). `since`: a date or a number of days; `limit` default 10 (max 50) |
| `draft_status(draft_id, timeoutSec?)` | **the Assistant only** (see below): `pending` · `sent` (with `session_id`) · `rejected`; `lastError` when a Send failed. `timeoutSec` waits while it is pending (max 300) |

- **Scope**: by default one project – the nearest folder with `domek.json` from where the server starts (Claude Code
  starts it in its working folder), or `--project <dir>`. `--all` serves every registered project; then the tools take
  an optional `project` (path or folder name; needed when a task name exists in several projects). Projects waiting for
  approval cannot be run.
- **Sessions – engine**: a live terminal in `domek serve`, started through its local socket (`~/.domek/serve.sock`,
  like `domek claude`) – the engine of "New session" since 039: one session on the Mac and the phone, Messages, Claude's
  questions and permission questions (its hook), Hermes's clarify questions. Claude gets the first message as its
  argument; Hermes has it typed in once its screen is up. `session_id` is the id of the session's history entry.
  Without a running serve (or without node-pty there) the session is a chat (`claude -p` / Hermes `--oneshot` per
  message) – also in the app, with permission questions (mode "ask") but no questions with options.
- **Recursion guard**: a run started over MCP gets `DOMEK_MCP_DEPTH` = the server's depth + 1 (0 for an agent you
  started yourself), and a `domek mcp` started inside it reads it. Hermes Agent starts its MCP servers with a filtered
  environment (only PATH, HOME …), so the server also looks up its process tree: when its agent is a running domek.sh
  run, that run's depth counts (the higher of the two). `run_task` and `start_session` are refused when the new run / session would be
  deeper than the limit – 2 by default (`--max-depth N` or `DOMEK_MCP_MAX_DEPTH`). The run / session record keeps `via: "mcp"`,
  `mcpDepth` and `origin` (a session started over MCP: its agent is found the same way). At most `mcpRunsPerHour` runs
  and sessions per hour (default 20, all projects together). An agent cannot send to the session it runs in.
- **Origin**: a run or session started over MCP has `"origin": { "by": "mcp", "client": "claude-code" }` in its
  history entry (also `run` / `task` when the agent was itself a domek.sh run / session) – the app shows a small
  **agent** label at it (a run: in the history; a live session: in Active and the head of its window).
- **Connecting**: `domek mcp install` adds the entry to `.mcp.json` of the project (other servers stay; running it
  again changes nothing; an invalid `.mcp.json` is left alone); Claude Code asks once to allow it.
  `domek mcp install --global` adds it to Claude Code's user config (`claude mcp add-json --scope user`), so every
  project gets it. `--all` puts `--all` into the entry. The project entry runs `domek mcp` from PATH (so
  a `.mcp.json` committed to the repo works on another Mac; install warns when `domek` is not in PATH); the `--global`
  entry uses absolute paths of node and `domek`. `--global` never removes the old entry before an add was tried: it
  adds, and only when the name is taken removes and adds again (putting the old one back if that fails). Nothing is
  added to the runs of automations by itself.
- **Other agents**: `domek mcp install --agent hermes` runs `hermes mcp add domek-control --command <node> --args
  <domek> mcp` (Hermes has MCP only user-wide), `--agent antigravity` runs `agy mcp add domek-control -- <node>
  <domek> mcp` (`~/.gemini/config/mcp_config.json`); `--agent all` = every installed agent (Claude: this project, or
  with `--global` its user config). An equal entry = nothing is run; before a change the agent's config file is copied
  to `~/.domek/backup/`. Settings → Agents shows per agent whether it has the skill and the server.
- **The Assistant** (168): one global chat in the app (Inbox) over all projects, in `~/.domek/assistant/` (its instructions: `CLAUDE.md` and `AGENTS.md` there). It is a live session of the agent you pick (223; a Claude Code chat where the server has no terminals) with `domek-control --all` for that session only, given again at every start of it – new, resumed, woken – and never written to your agent's own config (marked `DOMEK_ASSISTANT=1`; the read tools are allowed without asking, `run_task` still asks). There `send_message`, `answer` and `start_session` do **not** act: each saves a **draft** and returns `draft_id` – you send it (optionally edited) or cancel it in the app; the agent follows it with `draft_status`. A sent draft runs the same tool from the app (the same checks), its chat message is marked `from: "assistant"` (a live terminal cannot carry the mark) and a started session has `"origin": { "by": "assistant", "draft": … }`. Permission questions (`answer` with `decision`) are refused there. A `domek-control` from your own config inside the Assistant (without the marker) is recognised by its process tree and makes drafts too. Everywhere else the tools act at once, as before. How each agent gets the server (`src/agents/assistant-launch.js`):
  - **Claude Code** – `--mcp-config` and `--allowedTools`.
  - **Hermes Agent** (2026.6.19 or newer) – a managed scope for this process (`HERMES_MANAGED_DIR`: a `config.yaml` with
    this server only, laid over yours; Hermes never saves it), started with `--cli`. `run_task` is left out: Hermes does not
    ask before an MCP tool. Not available when the computer already has a managed scope (`HERMES_MANAGED_DIR`, `/etc/hermes`)
    or your config has a remote `domek-control`.
  - **Google Antigravity** (off until it is confirmed with the real CLI; `DOMEK_ASSISTANT_AGY=1` turns it on; 1.5.24 or newer) – the server `domek-assistant` in `.agents/mcp_config.json` of the Assistant's
    folder, and `--settings` with your permission rules plus: its read tools allowed, the writing tools of your own
    `domek-control` denied. Not available with `AGY_ENABLE_SHARED_SERVER`.
- Not yet: an extra instruction for one run (`run_task` runs the task's own prompt).
