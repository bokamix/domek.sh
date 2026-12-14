# Data

`<project>/.domek/` (has its own `.gitignore`):

- `runs/<id>.json` – metadata (status, cost, `sessionId`, result, verification)
- a copy of every run's metadata also goes to `~/.domek/history/` – `domek history --all` lists all projects
- `runs/<id>.verify.json` – the verifier's answer
- `inputs/<id>.json` – the request of a webhook run (body + selected headers); `inputs/<id>/` – files answered in the Inbox
- `outbox/<id>/` – outputs the run's agent wrote there (`$DOMEK_OUTBOX`)
- `uploads/<id>/` – chat attachments and files sent with a webhook request; `files/<task id>/` – files pinned to a task
  (`domek files`, the app); deleting a task keeps them unless you confirm (API: `deleteTask(dir, id, { deleteFiles: true })`)
- `journal.jsonl` – the [project journal](projects.md#project-journal) (one entry per line); `journal-state.json` – its last
  attempt / error, the model call in flight and Build history's progress (`backfill`); `journal.backfill` – a Build
  history start / stop request waiting for the process that owns the project
- `review.json` – [check domek](projects.md#check-domek): the reviews, their proposals and what you did with them, the dismissed ones
- `names.json` – names given by hand to sessions started outside domek.sh (session id → name)
- `runs/<id>.jsonl` – the full `claude -p --output-format stream-json` stream
- `state.json`, `lock`, `scheduler.log`

`~/.domek/` (or `$DOMEK_HOME`): `projects.json` (registry, hidden folders, approvals), `config.json` (global
settings), `hooks.json` (webhook tokens, 0600), `update-check.json` (last new-version check), `daemon.log` (launchd),
`logs/` ([diagnostic logs](#diagnostic-logs-errors-and-performance)).
Both data folders are created private (`0700`).

## Diagnostic logs (errors and performance)

Every domek.sh process (the background daemon, `domek serve`, the desktop app's main process and its window, the
browser / phone page, the TUI and the CLI) writes its errors and slow spots into **`~/.domek/logs/`** (or
`$DOMEK_HOME/logs`). Only on this machine – nothing is sent anywhere, unless you send a bug report yourself (its
summary of recent errors, see [Reporting bugs](#reporting-bugs)).

- `<YYYY-MM-DD>.<process>.jsonl` – one event per line (one file per day and process, a new part `….1.jsonl` past 10 MB):

  ```json
  {"t":"2026-12-05T10:22:01.123Z","lvl":"error","proc":"serve","pid":4121,"src":"api","msg":"ENOENT: no such file …","stack":"Error: …","ctx":{"method":"project"},"v":"0.2.0","os":"darwin-arm64"}
  ```

  `lvl`: `error`, `warn`, `slow` (a call over 300 ms – with `ms`), `info` / `debug` (only with `DOMEK_DEBUG=1`).
  `proc`: `daemon`, `serve`, `desktop-main`, `renderer` (the app window), `web` (a browser / the phone), `tui`, `cli`, `mcp`.
  `src`: where it happened – `api` (a `domek serve` method), `ipc` (a desktop app method), `tick` (the scheduler loop),
  `engine` / `hub`, `spawn` (an agent did not start), `pty` (a terminal), `uncaught` / `unhandledRejection` (a crash),
  `window` / `promise` / `console` / `render` (the page). The same event repeated within a minute is one line with
  `"repeat": N`; at most 120 events a minute per process.
- `summary.<process>.json` – rewritten every minute: per method `n`, `p50`, `p95`, `max`, `err`, `slow` (API calls, IPC,
  scheduler ticks, long tasks of the page > 100 ms) and the process memory (every 5 min).
- Kept 14 days and at most ~50 MB in total (the oldest go first).
- Never logged: prompts, messages, request bodies, tokens. Context is a short whitelist (method, project folder, run /
  session id, agent, sizes); tokens, keys, `Authorization` / cookie values and webhook tokens in messages are masked (`***`).

Reading them:

```
domek logs                      # errors and warnings of the last 24 h
domek logs --slow               # slow calls + the slowest methods (p50 / p95 per process)
domek logs --all --since 2h     # everything of the last 2 hours (--since 30m | 3d | 2026-12-05)
domek logs --follow             # new events as they come (all processes)
domek logs --json -n 200        # raw JSONL (for jq / an agent)
domek logs export [--out f.tar.gz]   # the whole folder packed – to read later or send
domek logs path                 # where the folder is
```

In the app: **Settings → Diagnostics** – errors / warnings / slow calls of the last 24 h, the latest errors, the
slowest methods, **Open logs folder** (desktop app) and **Export** (desktop: a `.tar.gz` in Downloads; browser: a
`.jsonl` download of the last 7 days).

**When fixing a bug with Claude**: point it at `~/.domek/logs/` (or paste `domek logs --json --since 1h`) – the
`stack`, `src` and `ctx.method` say where it broke; `domek logs --slow` says what is slow. More detail:
`DOMEK_DEBUG=1` (also every call ≥ 50 ms and memory samples); `DOMEK_SLOW_MS=500` changes the slow limit;
`DOMEK_NO_DIAG=1` turns logging off.

## Reporting bugs

**Report a bug** (Settings → Diagnostics, ⌘K, or Help → Report a Bug… in the desktop app; also in the browser and on
the phone) builds a report on your machine: the app version and install channel, system and architecture, Node /
Electron, the agents' version numbers, where you use it (desktop / web / phone), the unique errors of the last 7 days
with counts (at most 20) and the slowest calls. Before anything is shown it is masked once more: tokens, keys,
`Authorization` values, `?pair=` / `?token=` links, the app folder (`<app>`), your home folder (`~`) and folder names
under it (`~/…/file.js`). You see the exact text, can edit it and leave the errors out.

- **Send to domek.sh** – sends the report privately to the domek.sh team, no GitHub account needed. What goes out is
  exactly the title and the text in the preview (after your edits, masked once more the same way) plus five short
  facts that are already in that text: app version, install channel, OS with its version, architecture and mode
  (desktop / web / phone / cli). Nothing else – no logs package, no machine id. It goes by HTTPS POST to
  `https://bugs.domek.sh/report` (a Cloudflare Worker that stores it in a database only the team can read; our
  server does not store your IP address – it counts reports per address per hour only as a salted hash, deleted
  within two days). The request comes from domek.sh itself (the desktop app's main process, or the computer
  running `domek serve` when you use a browser or the phone), and **only when you click** – never in the background.
  The app shows `Sent – report #<number>`; quote that number if you write to us. If it fails (offline, too many
  reports in an hour, a report over 64 KB), Open on GitHub and Copy report still work.
- **Open on GitHub** – opens a new public issue on `github.com/bokamix/domek.sh` in your browser, with the title and
  text in the link. This button sends nothing itself – you read it there and press Submit. A report too long for a
  link (~7 KB) is shortened (errors first) and the full text is saved in `~/.domek/reports/`.
- **Copy report** – the whole text on the clipboard.
- **Save full diagnostics…** – the logs folder packed as `.tar.gz` (desktop: Downloads; from a browser or the phone: the
  Downloads folder of the computer running domek.sh). Drag it into the issue to attach it.

In a terminal:

```
domek bug                     # the report on screen, saved in ~/.domek/reports, a new issue opened in the browser
domek bug --print             # only print the report and the link (nothing opened, nothing saved)
domek bug --send              # print the report and send it to the domek.sh team (Send to domek.sh, no browser)
domek bug --what "…" --repro "1. … 2. …" --title "…" [--no-errors]
domek report                  # the same
domek feature --idea "…"      # a feature request: only your text, opened as a new issue (label enhancement)
```

`DOMEK_BUGS_URL` changes where Send to domek.sh posts (default `https://bugs.domek.sh/report`) – for tests or a local
`wrangler dev` of the Worker (`site/bugs-worker/` in the dev repo).
