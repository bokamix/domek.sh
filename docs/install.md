# Install

```bash
curl -fsSL https://domek.sh | bash
```

On a server (a bare Ubuntu/Debian VPS is enough) – also runs the web UI as a service, see
[On a server](server-and-phone.md#on-a-server--in-a-browser):

```bash
curl -fsSL https://domek.sh | bash -s -- --server
```

The installer needs only `bash`, `curl` (or `wget`) and `tar`. Whatever else is missing it brings itself:

- **Node.js** – without Node ≥ 18 (and npm) it downloads the official Node.js LTS build from nodejs.org, checks its
  SHA-256 against `SHASUMS256.txt` and keeps it in `~/.domek/node` (no root, no apt; the system Node is not
  touched). `domek` then runs on that Node. (On a minimal arm64 image, as root, it also installs `libatomic1`, which
  the Node build needs.)
- **The code** – the newest **release** `vX.Y.Z` of `bokamix/domek.sh` (GitHub Releases), not the `main` branch:
  always its `domek.sh-X.Y.Z.tar.gz`, downloaded and checked against the `SHA256SUMS` file of the same release (no
  `git` required, even when `git` is installed) – a mismatch, or a release without `SHA256SUMS`, stops the install with
  nothing installed. Earlier git installs of `bokamix/domek.sh` migrate to the release archive automatically on
  reinstall or `domek update` (keeping `node_modules` and `desktop/node_modules`; any other local change – edited,
  new or git-ignored files such as `.env`, a commit found only there, a stash; not the lockfiles, `.DS_Store` or
  `*.log` – stops the migration with a
  clear message and nothing is deleted). Git is used only when you explicitly ask for it (`DOMEK_INSTALL_METHOD=git`,
  `DOMEK_REPO`, `DOMEK_REF`, or an existing developer clone from another origin). No release yet, or no answer from
  GitHub → a clear error; install a branch with `DOMEK_REF=main`. See [Updates and releases](#updates-and-releases).
- **Claude Code** – without `claude` it runs the official installer (`curl -fsSL https://claude.ai/install.sh | bash`);
  if that fails you only get a warning. Skip it with `DOMEK_NO_CLAUDE=1` (e.g. when you use another Claude
  Code–compatible CLI, see [Command](configuration.md#command)).

The app goes to `~/.domek/app`, dependencies are installed, `domek` (and the short `zb`) is linked into
`/usr/local/bin` when you run it as root, otherwise into `~/.local/bin` (next to `claude`; you get a hint if that is
not in your `PATH`), and the Claude Code skill is installed. To install from your own fork over SSH set
`DOMEK_REPO=git@github.com:<you>/domek.git`.

**The desktop app comes with it** on a Mac and on Linux with a screen (Electron, ~100 MB; it needs Node.js 22.12+ and
macOS 13+ on a Mac). On macOS the installer also puts **domek.sh** into `~/Applications`, so you open it from
Spotlight, Launchpad or the Dock – no terminal needed. At the end it **opens the app**, where a short intro takes over:
check your agent (install or sign in if needed), add your first project folder, and what to do next (a session, an
automation, the Inbox, your phone). Without the app: `DOMEK_DESKTOP=0` or `--no-app`; with `--server`, over SSH,
without a terminal (CI) or with `DOMEK_NO_OPEN=1` nothing is opened.

**What you see:** numbered steps, each with one line (✓ done, `!` done with a note, ✗ failed with one hint). Colors and
the spinner only on a terminal (and not with `NO_COLOR`); in CI and logs plain lines. Everything else – npm output,
paths, what was found where – goes to `~/.domek/install.log` (the path is printed at the end), or on screen with
`--verbose`.

**Log in to Claude Code** once, as the user that runs domek.sh: `claude auth login` (Claude subscription;
`--console` for API billing), or `claude setup-token` – a long-lived token for a Claude subscription, used as
`CLAUDE_CODE_OAUTH_TOKEN=<token>` – or an `ANTHROPIC_API_KEY=…` (API billing). For the `--server` service put such a variable into `~/.domek/env`
(`KEY=value` lines) and `systemctl restart domek`.

Options (environment variables, put them before `bash`):

| Variable | Default | Meaning |
| --- | --- | --- |
| `DOMEK_INSTALL_METHOD` | `auto` | `npm`, `archive`, `git` or `auto` (`auto`: npm once published, otherwise the verified release `.tar.gz`; `git`: clone/update via git) |
| `DOMEK_UPDATE_CHANNEL` | `stable` | `stable`: the newest release; `beta`: the newest of pre-releases and releases |
| `DOMEK_REF` | the newest release | a branch or tag to install instead (no release lookup, no `SHA256SUMS`; `domek update` then pulls that branch) |
| `DOMEK_DESKTOP=0` | on (Mac, Linux with a screen) | don't install the desktop app (same as `--no-app`); `=1` installs it also where it is off (no screen, `--server`) |
| `DOMEK_NO_OPEN=1` | off | don't open the app at the end |
| `DOMEK_APPS_DIR` | `~/Applications` | where the macOS launcher `domek.app` goes |
| `DOMEK_VERBOSE=1` | off | same as `--verbose`: show every detail (npm output too) instead of only the log |
| `DOMEK_SERVER=1` | off | same as `--server`: run `domek serve` as a systemd service |
| `NO_COLOR=1` | – | no colors (they are off anyway when the output is not a terminal) |
| `DOMEK_REPO` | `https://github.com/bokamix/domek.sh.git` | git URL to install from (set = its `main` branch, or `DOMEK_REF`; no release) |
| `DOMEK_TARBALL` | – | install from this `.tar.gz` (URL or local file) instead of a release |
| `DOMEK_TARBALL_SHA256` | – | the expected SHA-256 of `DOMEK_TARBALL` (a mismatch stops the install) |
| `DOMEK_RELEASES_URL` | GitHub API of `bokamix/domek.sh` | where the releases list is read (a mirror; tests) – also used by `domek update` |
| `DOMEK_DIR` | `~/.domek/app` | where the app is kept |
| `DOMEK_BIN_DIR` | `/usr/local/bin` as root, else `~/.local/bin` | where the `domek` command goes |
| `DOMEK_NO_SKILL=1` | off | don't install the Claude Code skill |
| `DOMEK_NO_CLAUDE=1` | off | don't install Claude Code when `claude` is missing |

Flags (after `bash -s --`): `--server`, `--no-app` (without the desktop app), `--verbose`, `--uninstall`. Example –
without the desktop app:

```bash
curl -fsSL https://domek.sh | bash -s -- --no-app
```

Open the app later with Spotlight → “domek.sh” (macOS) or `domek app` from anywhere (the app opens in its own window and
the command returns at once; output goes to `~/.domek/app.log`, `domek app --foreground` keeps it in the
terminal). Installed without it? `domek app` asks to install the desktop app the first time (`domek app --yes`
installs without asking). On a server without a display use `domek serve` instead (the same UI in a browser). Prefer
the terminal? Every action has a `domek` command (`domek help`).

On macOS `domek app` runs a copy of Electron named “domek.sh” (`~/.domek/desktop-app/domek.sh.app`, made on the
first start and again after an Electron update; ad-hoc signed), so the menu bar, Dock and Cmd+Tab show domek.sh
instead of “Electron”. If the copy cannot be made, the app starts on plain Electron as before.

**Custom sessions.** **⌨ New session** (`t`) in a project starts a session that is not an automation:

- **Chat** – *no longer offered under New session*: a new session is always a live one (Terminal | Messages). The chat
  engine below still runs what starts it by itself – an audit proposal's *Discuss* / *Apply*, the MCP fallback without a
  terminal, a message to a Hermes Agent session started outside domek.sh (a Claude Code one goes on with **Continue
  in Terminal**, a live session) – and an **ended** chat from the history opens as its
  history entry, where **Continue** resumes the same conversation in a live session (`<agent> --resume <session id>`).
  Claude Code as a chat – only the messages are
  shown, the tool calls of each step fold into one grey line "🔧 N tools" (tap to see them, ✗ marks a refused or
  failed one). Every message runs `claude -p --output-format stream-json` in the project folder and the next one
  continues it with `--resume`, so the chat survives a closed page or a restarted server. Its **permission mode** and
  model were picked when it started (no dialog offers that any more; what domek.sh starts by itself uses *ask*):
  - **`ask`** (default): Claude stops before an action that needs a permission and the chat shows a card "Claude
    wants to use: **Bash** – `git push origin main`" (for Edit/Write: the file and a short diff) with **Approve**,
    **Deny** and **Always in this session** (Bash: that exact command, other tools: the tool) – from the desktop app,
    the browser or the phone; the card survives a reload and the tab title shows `(1)`. No answer within 10 minutes =
    denied. Under the hood: `claude -p --permission-mode manual --permission-prompt-tool mcp__ccs__approve
    --mcp-config ~/.domek/approvals/<chat>/mcp.json` – a small stdio MCP server of domek.sh
    (`src/approve-mcp.js`) waits for your answer; your own MCP servers still load. Requests and answers live in
    `~/.domek/approvals/`, never in the project, and a file tool aimed at `~/.domek/` is always asked
    (no "Always" rule covers it) – so Claude cannot answer its own question by editing a file. A broad Bash allow
    (`Bash(*)`, "Always" on a shell that writes anywhere) still could – keep those narrow.
  - `acceptEdits`, `auto`, `plan`, `dontAsk`, `bypassPermissions`: nothing asks, the mode decides.
  - **Allowed tools** (optional, Claude only): a comma-separated list passed as `--allowedTools`, e.g.
    `Read, Grep, Bash(git status), Bash(npm test *)` – those run without asking (also in mode ask). Items are tool
    names with an optional `(pattern)`; nothing starting with `-`, no control characters. The API also takes
    `disallowedTools` (`--disallowedTools`). Both are kept with the chat and used for every message.

  Continuing a Hermes Agent session started outside domek.sh from its message field uses mode `ask` too. **Stop** ends the answer in progress, **End session**
  writes the summary; an ended chat in the history opens as its entry, and **Continue** there goes on in a live session. While the agent
  works, a reply bubble with moving dots shows at once, with the step in progress under it ("Reading src/x.js…",
  "Running npm test…"); the dot in the header pulses (no motion with *reduce motion* on).
  **Hermes Agent** works as a chat too: every message is `hermes chat --query-file - --oneshot --format stream-json`
  (the message on stdin), the next one adds `--resume <Hermes session id>`. Approvals: **Hermes rules** (default – a
  command Hermes flags as dangerous is refused, see `approvals.single_query_mode` in `~/.hermes/config.yaml`) or
  **yolo** (`--yolo`); the model is a Hermes provider name (empty = Hermes default).
  **Files in a chat** (Claude and Hermes): attachments (up to 10 per message, 25 MB each) are saved to
  `<project>/.domek/uploads/<chat>/` (names cleaned, never over an existing file) and listed in the message as
  "Attached files:" with their project-relative paths – the agent opens them with its own Read / read_file. Every
  message gets its own outbox `.domek/outbox/<chat>/<turn>/` (on disk `~/.domek-outbox/<name>-<hash>/<chat>/<turn>/`
  unless the project keeps its own `.domek/`; `$DOMEK_OUTBOX`; its path is also added to the
  message, so the agent knows where files for you go). After the answer, the files it put there and the files it wrote
  or edited (Write / Edit / MultiEdit / NotebookEdit, Hermes write_file / patch) are listed under the answer – only
  files inside the project folder (realpath), never `.git` or domek.sh's own data. Download / preview them through
  `GET /files/raw`. In `domek serve` an attachment is `POST /files/upload?dir=<project>&chat=<chat>&name=<name>`
  with the raw file as the body (token + Origin, like the API); then `chatSend` gets `{ text, attachments: [path…] }`.
  The desktop app picks files with the system dialog. Deleting the chat deletes its uploads and outboxes.
  In the app: 📎 next to the message field (desktop: the system dialog; web / phone: the browser's picker – on a
  phone also photos and the camera), or drop / paste (⌘V) files into the chat. Each file is uploaded at once (a
  progress bar; × removes it before Send); a message may be files only. Images show as thumbnails in your bubble,
  other files as chips; under the answer the files are tiles ("created" = outbox, "edited" = written by the agent).
  A click opens the preview tab (text / code, markdown, images, PDF) with Download and, on the desktop, Reveal in
  Finder – the same tile and preview as outputs in the Inbox and in a run's window.
  **Files of an automation** (editor → Files): pin project files (type a path – suggestions come from the folder –
  or Browse…) and upload files to the task (`.domek/files/<id>/`; in a new task they go up right after the first
  save). Duplicate copies the uploaded files to the clone. Deleting a task asks whether to delete its uploaded files
  too (app: a checkbox). A run's window lists its pinned and webhook files and their warnings.
- **Terminal** (desktop app, and `domek serve` when the server has the built-in terminal): an interactive Claude Code
  or Hermes Agent session (the default is the project's `defaults.agent`) in the built-in terminal.
- **Terminal · shell**: a plain login shell (`$SHELL -l`, else `/bin/zsh`) in the project folder. It is kept in the
  history as *💬 session · shell* but **never summarized** – nothing from it is sent to a model; its output (last
  200 KB) is saved when it ends. There is no Messages view for it.

Both show up in the project history as a *Custom session* with the first prompt; when the session ends, Claude
(haiku) writes a short summary in the background – what was done, changed files, what is left – and **Continue**
(terminal) / **Open chat** resumes it later.

**Terminals keep running when the page goes away.** Hiding the panel (× / ‹ Back, a swipe, the back button), reloading the
page, closing the tab or a phone locking its screen does not end a terminal session: it stays **● live** in the
history with **Open terminal**, and a reloaded page reconnects to it by itself – with the last ~200 KB of its output
replayed, then live. Several pages may show the same terminal (what any of them types goes in; the size follows the
last one resized). **End session** (the ⋯ menu of its header, or the × of its row in Active) ends it for real: its entry
is closed and summarized. Sessions never end on their own – only you end them. If you set `terminalIdleMinutes`
(off by default, Settings → Sessions), a session kept in the history with no input and no output for that long **sleeps**: its process stops (SIGHUP), but the tab, its row in **Active** ("asleep")
and the history entry stay – no summary. Opening it (its tab or window), a message from Messages, a reply from the
Inbox or `send_message` over MCP wakes it by itself in the same terminal: Claude Code / Hermes / Antigravity with
`--resume <its session>`, a shell as a new shell in the same folder; the saved screen stays above a thin "resumed"
line and the message is typed once the agent is up. A session that waits for your approval or asks a question is never
put to sleep. With `sessionExpireDays` set (off by default) a session asleep that long ends for real (summary, Recent). Restarting `domek
serve` keeps its sessions: they come back asleep with their screens (`runs/<id>.term` in the project's `.domek/`).
The desktop app's own terminals (no serve) still end when
idle (only with `terminalIdleMinutes` set) / when the app closes. **Continue** on a closed terminal session runs it again in place – the
same history entry, no duplicate: Claude Code / Hermes with `--resume <its session>` in the same folder (Messages shows
the conversation so far), a shell as a new shell under the saved output of the last one. A crash of `domek serve`
(no clean stop) still closes its live terminals as interrupted. Sessions don't count towards the automations' status, and an empty session (no prompt) leaves no
entry. The Hermes transcript is found after the session with `hermes sessions list/export`.

**Every session of the folder in the history** (desktop app and `domek serve`). The project history also lists the
sessions started *outside* domek.sh in that folder – Claude Code from
`<CLAUDE_CONFIG_DIR or ~/.claude>/projects/<folder>/*.jsonl`, Hermes Agent from `~/.hermes/state.db` (`HERMES_HOME`;
needs Node ≥ 22.5 for `node:sqlite`, read-only), finished ones too – with the first prompt as the title, the last
activity, the number of messages and **● live** when it was active in the last 2 minutes or – Claude Code – is open in
a terminal right now, however long idle (see below). Sub-agent sessions, empty
ones and ones domek already has (same session id) are left out; at most 200, read only while the project is open.
Every row has a source marker: ⏰ scheduled (and catch-up) · ▶ manual · 🔗 webhook · 💬 session – chat, terminal
or external; the **All / Scheduled / Sessions** switch above the list filters them. Clicking an external session
shows its conversation (tool calls folded); a message continues it as a domek.sh chat (`--resume <id>`, the
conversation so far copied into the chat) – Claude's and Hermes' own files are never changed.

**Open in another terminal.** A plain `claude` left open in iTerm, Terminal, tmux… counts as live until it is closed:
it shows in Overview → Sessions, on top with its state (on a phone: in the sections on top of the Overview or, when they leave
it out – idle for over a day, too many –, first in the Sessions card), under its project in the left column (a small ↗; no End – domek.sh never
stops a process it did not start) and as *live* in the Timeline's entries. *done* = open and idle, *working* = a turn runs. It gets
no tab by itself and is not in the Inbox, the notifications or the notch. Opening it shows the conversation; **Take over
here** warns that the terminal will not see what is written here. How it is known: Claude Code keeps
`~/.claude/sessions/<pid>.json` (`CLAUDE_CONFIG_DIR`) for every open session with the conversation it shows, also after
`/clear`; `domek serve` and the app read these every 5 s and check the process with `ps` (it lives, started before the
file, sits in a terminal, is not ours). Left out: `claude -p`, editors and other apps, a claude with no message yet, a
Claude Code too old to keep the file, and one opened in a folder that is not a project. When `ps` does not work, on
Windows, and for Hermes Agent and Antigravity only the 2 minutes count.

- update: `domek update` (the next release – see [Updates and releases](#updates-and-releases); `node_modules` is
  kept) – or run the installer again. `domek update --check` only says whether a newer version is out. Once a day `domek` checks in the
  background (the newest release of your channel; a branch install: the `version` in `package.json` of that branch) and, when there is a newer one, shows a
  single dim line under the keys: `U` updates right there (then restart `domek`), `X` hides it until the next version.
  The desktop app (`domek app`) and the web UI (`domek serve`) show a small "↑ 0.x.y available" badge in the top bar
  instead: click it → **Update now** or **Dismiss**; after the update **Restart** relaunches the app (in the web UI it
  stops the server – start `domek serve` again; under the systemd service the page shows the `systemctl restart …`
  command). The window / server does not respond while the update runs. No pop-ups. Turn the check off with `"updateCheck": false` in `~/.domek/config.json` or `DOMEK_NO_UPDATE_CHECK=1`.
- **automatic updates** – asked once: by the installer when it runs in a terminal (`bash install.sh`; Enter =
  automatic), otherwise (`curl … | bash`) on the first start of the app / the web UI (the last step of the intro, or a
  small card). **Automatically** (preselected): the daemon (or `domek serve` where no daemon runs) installs a
  newer release by itself once nothing works – no run, no session that printed or got input in the last 10 minutes –
  then every process moves onto it as after any update (the daemon restarts when idle, an auto-started serve without
  live sessions too, the app shows **Restart**); afterwards a quiet "Updated to X". If it fails, the old version stays,
  the chip says "update failed" (details, **Try now**) and it tries again the next day. **Manually**: the badge and
  **Update now** above. Change it in Settings → General → Updates, with `domek update --mode auto|manual`, or with
  `DOMEK_UPDATES=auto|manual` / `--auto-updates` / `--manual-updates` for the installer. Only an install that follows
  the releases (SHA-256 checked) or npm updates itself – a developer checkout on a branch never does (git pull it).
  The setting is changed only on the computer that runs domek.sh (a paired phone sees it read-only).
- after a successful update (terminal, app, web UI) every domek.sh daemon and `domek serve` still on the old
  code is stopped and listed – also a serve on another port, one you started by hand and an older one without a version
  record ("version unknown" in `domek daemon status`); they start again with the app (a serve you started yourself: start it again). A
  serve on current code puts its live sessions to sleep first (they wake in the new one). An old serve without a
  version record and with live sessions or runs may end them instead – the terminal asks `[y/N]`, the app shows **Stop old server**
  with a warning. A systemd service is left alone (restart it with the shown command). `domek daemon stop` stops
  such "version unknown" processes too.
- uninstall: `curl -fsSL https://domek.sh | bash -s -- --uninstall`
  – stops the background daemon, removes the systemd service / launchd agent (macOS), the app, the `domek.app`
  launcher (only the one the installer made), the command, the skill and the downloaded Node.js; your `domek.json` files and history stay
- from a local checkout: `bash install.sh` inside it (links that copy instead of cloning)

## Updates and releases

Installs and updates take a **release**, never the moving `main` branch:

| How it was installed | What `domek update` does |
| --- | --- |
| `install.sh` (default release archive) | downloads `domek.sh-X.Y.Z.tar.gz` of the newest release and its `SHA256SUMS`, checks the sum, runs `npm install` in a staging copy and swaps the app folder atomically (a checksum mismatch, a missing `SHA256SUMS`, or a failing `npm install` keeps the previous version intact) |
| earlier `install.sh` with git (detached release tag) | migrates to the verified release archive automatically (preserving `node_modules` and `desktop/node_modules`, refusing – with nothing deleted – if there are other local changes, ignored files like `.env` included; a rewritten lockfile does not count); with `DOMEK_INSTALL_METHOD=git`, fetches and checks out the new release tag via git instead |
| npm (`npm i -g domek.sh`) | unchanged: `npm install -g domek.sh@<version>` from the npm dist-tags |
| your own clone on a branch (development), `DOMEK_REPO` / `DOMEK_REF` set | unchanged: `git pull` of that branch |

How a copy is recognised: a release archive install has `"release": true` in `.domek-install.json` (no `.git` folder);
an earlier git checkout follows the releases only with a **detached** HEAD that `install.sh` marked or that sits
exactly on a `vX.Y.Z` tag – a checked-out branch always means "developer clone" and keeps `git pull`. An older git
install of `bokamix/domek.sh` on `main` moves to the verified release archive the next time you run the installer (or
stays on git with `DOMEK_INSTALL_METHOD=git`); an older archive install without `"release": true` keeps downloading its
branch until you run the installer again.

The **channel**: `"updateChannel": "beta"` in `~/.domek/config.json` (or `DOMEK_UPDATE_CHANNEL=beta`) also takes
pre-releases (`v1.2.0-beta.1`, marked as a pre-release on GitHub); a stable release newer than the last beta still
wins. No release published, a private repo or no network → the check stays silent and `domek update` says there is
nothing to update.

**Making a release** (maintainers; nothing here pushes, tags or publishes by itself):

1. `node scripts/bump-version.mjs <patch|minor|major|beta|X.Y.Z> --write` – the version and the CHANGELOG section
   (without `--write` a dry run); commit.
2. `node scripts/release-archive.mjs --ref main --out <empty folder>` – exports the ref (allowlist + secret scan, like
   `scripts/export-release.mjs`; any finding aborts) and writes `domek.sh-X.Y.Z.tar.gz` (one top folder
   `domek.sh-X.Y.Z/`), a compatibility copy for installs from before the public release and `SHA256SUMS`. It prints
   the next steps.
3. The same tree goes to the public repo `bokamix/domek.sh` (`scripts/export-release.mjs --out …`), committed; tag it
   `vX.Y.Z` and push the tag.
4. Create the GitHub release `vX.Y.Z` (a `-beta`/`-rc` version: tick "pre-release") and attach the files it listed, e.g.
   `gh release create vX.Y.Z --repo bokamix/domek.sh domek.sh-X.Y.Z.tar.gz … SHA256SUMS`.

Until the first release exists, `curl … | bash` stops with "no stable release of domek.sh found" (use
`DOMEK_REF=main` for a branch install).
