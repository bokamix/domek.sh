# Development & Architecture

This guide covers running **domek.sh** from a local clone, how the codebase is structured, the transport and security boundaries, and how to run and write tests.

## 1. Running from a clone

Requirements: **Node.js ≥ 18** (native ESM via `"type": "module"`). There is **no build step** — no bundler, transpiler, or compile pipeline. Edits to `src/`, `bin/`, or `desktop/renderer/` take effect immediately on reload or restart.

```bash
# Install root dependencies (optional native `node-pty` is used for embedded PTYs;
# installation still succeeds on machines without a C++ compiler)
npm install

# Run the CLI (no arguments: the list of commands)
npm start

# Run the web & PWA server (binds 127.0.0.1:7788 by default, token-protected)
node bin/domek.js serve

# Run the Electron desktop app (first time: install desktop dependencies once)
npm --prefix desktop install
npm run app
```

When testing CLI, `serve`, or the desktop app manually, isolate your dev run from your real `~/.domek` directory and avoid spawning background daemons:

```bash
DOMEK_HOME=/tmp/domek-local \
DOMEK_NO_DISCOVERY=1 \
DOMEK_NO_AUTO_DAEMON=1 \
node bin/domek.js serve --port 7899
```

## 2. Architecture overview

domek.sh exposes **four user-facing surfaces** backed by a single Node.js core (`src/`) and a single shared browser UI (`desktop/renderer/`):

```text
                                        ┌──────────────────────────────────────────────────┐
                                        │    Shared UI: desktop/renderer/ (window.ccs)     │
                                        └────────┬───────────────────────────┬─────────────┘
                                       HTTP + WS │                           │ preload.cjs + IPC
  ┌──────────────┐   ┌──────────────────┐        ▼                           ▼
  │     CLI      │   │      Daemon      │ ┌───────────────────┐ ┌───────────────────────────┐
  │ bin/domek.js │   │src/server/daemon │ │  Web / PWA (serve)│ │ Electron Desktop + Notch  │
  │              │   │       .js        │ │src/server/serve.js│ │ desktop/main.js + notch-* │
  └──────┬───────┘   └────────┬─────────┘ └─────────┬─────────┘ └─────────────┬─────────────┘
         │                    │                     └────────────┬────────────┘
         │                    │                                  ▼
         │                    │                           src/appdata.js
         └────────────────────┴─────────────────┬────────────────┘
                                                ▼
                                   Node.js Core (src/<domain>/*)
              core · sessions · agents · bg · appdata · mcp · files · server · guards · notify
```

- **CLI** (`bin/domek.js`): command-line interface (every action of the app as a `domek` command; there is no terminal dashboard).
- **Daemon** (`src/server/daemon.js`, `src/core/hub.js`, `src/core/engine.js`): long-running background scheduler that fires due automations, catches up missed runs after sleep, and hosts webhook triggers.
- **Web / PWA (`serve`)** (`src/server/serve.js`): HTTP + WebSocket server exposing the browser and mobile PWA UI (`desktop/renderer/`) and hosting live PTY sessions.
- **Desktop app + Notch** (`desktop/main.js`, `desktop/notch-window.js`): Electron shell and macOS Notch overlay rendering the exact same `desktop/renderer/` frontend over IPC.

## 3. Directory & module map

Top-level `src/` keeps only the surface entry point `src/appdata.js`; all domain modules live in 10 focused domain directories under `src/`. Four one-line stubs also stay there (`approve-hook.js`, `defer-hook.js`, `approve-mcp.js`, `io-mcp.js`): 0.3.0 wrote these paths into the hook and MCP settings of sessions and runs that may still be alive after an update, so do not move or delete them:

| Path | Responsibility |
|---|---|
| `bin/domek.js` | CLI entry point, and subcommand dispatch (`domek` / `zb`). |
| `src/appdata.js` | Top-level surface entry point: unified read/write facade for Electron + `serve`. |
| `src/core/` | Core scheduling, config, storage, and state: `engine.js`, `hub.js`, `schedule.js`, `store.js`, `store-io.js`, `store-runs.js`, `registry.js`, `config.js`, `migrate.js`, `brand.js`, `runmeta.js`, `limits.js`, `billing.js`, `usage.js`, `names.js`, `unread-marks.js`, `whats-new.js`, `learn.js`, `overview.js`, `release.js`, `autostate.js`, `clone.js`, `discover.js`. |
| `src/sessions/` | Execution, live terminals, chats, transcripts, and reviews: `runner.js`, `run-args.js`, `session.js`, `session-host.js`, `session-guard.js`, `chat.js`, `chat-entries.js`, `transcript.js`, `transcript-utils.js`, `terminal.js`, `remote-terms.js`, `live-session.js`, `live-watch.js`, `external.js`, `external-readers.js`, `external-live.js` (which Claude Code sessions are open in other terminals), `history-folders.js`, `history-search.js`, `shells.js`, `shell-watch.js`, `verify.js`, `journal.js`, `review.js`, `assistant.js`, `assistant-term.js` (223: the Assistant as a live session), `pty-support.js` (loading node-pty, the sleep settings), `assistant-watch.js`, `assistant-env.js`, `assistant-reset.js`, `assistant-model.js`, `attach-cli.js`, `catchup.js`, `message-log.js` (the log of messages sent to agents), `message-track.js` (follows each until the conversation shows it), `write-keys.js`. |
| `src/agents/` | Pluggable agent adapters (`claude.js`, `hermes.js`, `antigravity.js`, `meta.js`) registered in `index.js` and validated against `ADAPTER_CONTRACT` by `test/agent-adapters.test.js`, plus live status/subagent/env/MCP helpers (`agents.js`, `agent-env.js`, `agent-mcp.js`, `claude-live.js`, `hermes-config.js`, `hermes-live.js`, `hermes-subagents.js`, `antigravity-live.js`, `agy-screen.js`, `codex-live.js`, `subagents.js`). |
| `src/bg/` | Unified background-work model (`core.js` state machine & reducer) with per-harness parsers (`claude.js`, `hermes.js`, `antigravity.js`) exposed through `index.js`. |
| `src/appdata/` | Slice modules backing `src/appdata.js`: `projects.js`, `tasks.js`, `runs.js`, `sessions.js`, `inbox.js`, `assistant.js`, `assistant-live.js` (223: opens and reads its live session), `review.js`, `guards.js`. |
| `src/mcp/` | MCP servers and declared run I/O: `io.js`, `io-api.js`, `io-mcp.js`, `control-mcp.js`, `session-mcp.js`, `approve-mcp.js`, `mcp-stdio.js`, `asks.js`. |
| `src/files/` | Project file browsing, uploads, task/webhook/linked files, folder search, and rename/reveal helpers: `files.js`, `uploads.js`, `taskfiles.js`, `webhookfiles.js`, `linked-files.js`, `dirsearch.js`, `reveal.js`, `rename.js`. |
| `src/server/` | HTTP/WS server, daemon, webhooks, updates, diagnostics, and local dictation: `serve.js`, `serve-auth.js`, `daemon.js`, `hooks.js`, `tailscale.js`, `oldprocs.js`, `wake.js`, `app.js`, `update.js`, `update-actions.js`, `auto-update.js`, `codestamp.js`, `diag.js`, `bugreport.js`, `dictation.js`. |
| `src/guards/` | Safety guards, approvals, preflight, context management, and agent skill: `guard-commands.js`, `git-remotes.js` (push URLs of a remote), `guard-files.js`, `preflight.js`, `run-settings.js`, `secret.js`, `approval-view.js`, `approve.js`, `approve-hook.js`, `defer-hook.js`, `context.js`, `context-apply.js`, `context-global.js`, `context-shared.js`, `skill.js`. |
| `src/notify/` | Inbox event stream and notification channels: `inbox-events.js`, `inbox-wait.js`, `pings.js` (210: the Assistant's pings), `stale.js` (228: sessions left alone – waiting > 24 h, idle > 2 days, with exact summaries), `ntfy.js`, `telegram.js`, `webpush.js`. |
| `desktop/` | Electron main process (`main.js`), sandboxed preloads (`preload.cjs`, `notch-preload.cjs`), `data.js` (re-exports `src/appdata.js`), `terminal.js`, and macOS notch window (`notch-window.js`, `notch-geometry.js`). |
| `desktop/renderer/` | Shared native-ESM frontend loaded by both Electron and `serve`: `index.html` loads `<script type="module" src="app.js">` (thin shell + registry), split into focused modules under `desktop/renderer/app/*.js` (sharing state via `app/ctx.js` and `app/helpers.js`), layered stylesheets in `desktop/renderer/styles/*.css` imported by `style.css`, plus `web-api.js`, `offline-store.js`, and standalone helpers (`timeline.js`, `assistant.js`, `usage.js`, `whats-new.js`, `viewer.js`, `dictation.js`, `gestures.js`, `qr.js`, etc.). |
| `types/` & `jsconfig.json` | TypeScript `.d.ts` definitions for domain models (`types/domain.d.ts`) and the `window.ccs` bridge (`types/window-ccs.d.ts`), wired via `jsconfig.json` for IDE autocompletion and type navigation — purely additive, zero runtime build step. |
| `scripts/` | Release and quality checks: `export-release.mjs` (allowlist export + leak scan), `pack-check.mjs` (pack + clean install smoke test), `arch-check.mjs` (architectural invariants), `bump-version.mjs`, `release-archive.mjs`. |
| `test/` | Automated `node:test` suite covering core engine, adapters, UI helpers, server API, and security invariants. |
| `skill/`, `docs/`, `recipes/` | Agent skill prompt (`skill/SKILL.md`), user documentation (`docs/`), and sample `domek.json` recipes. |

## 4. Data & transport boundary (`window.ccs`)

`desktop/renderer/` never talks directly to Node APIs, Electron IPC, or HTTP endpoints. Every backend action and event subscription goes through a single global bridge: **`window.ccs`**.

1. **Electron (`desktop/`)**:
   - `desktop/preload.cjs` checks that the loaded page is the app's own `file://…/renderer/index.html` and exposes `window.ccsApp` (this computer) and `window.ccsFar` (another one) via `contextBridge.exposeInMainWorld`.
   - `desktop/renderer/web-api.js` makes `window.ccs` of them: `ccsApp` itself on the main computer; on another one its own web client over `ccsFar` (`app/far-link.js` → `desktop/far.js` → `src/server/peer-link.js`, shared with `src/server/forward.js`). `app/machine-split.js` lists where every method acts; a new method must be put there (`test/machines.test.js`).
   - Methods call `ipcRenderer.invoke('ccs:<method>', …)` and event listeners subscribe via `ipcRenderer.on(channel, …)`.
   - `desktop/main.js` validates the IPC sender and project scope on every handler, then delegates to `src/appdata.js` (via `desktop/data.js`). Live terminal sessions run through a local `domek serve` instance on `127.0.0.1` so the same session can be shared across desktop, browser, and CLI.
2. **Browser / PWA (`domek serve`)**:
   - `desktop/renderer/web-api.js` installs a browser implementation of `window.ccs` backed by `fetch('api/<method>')` (JSON argument arrays returning `{ result }`) and a single WebSocket carrying real-time push updates and PTY I/O.
   - `src/server/serve.js` authenticates each request/socket and delegates to the same `src/appdata.js` layer.
   - `desktop/renderer/offline-store.js` caches recent snapshots, inbox items, and messages in IndexedDB so mobile/PWA users can still inspect the last known state while offline.

## 5. Security invariants

- **Electron renderer isolation:** both the main `BrowserWindow` (`desktop/main.js`) and the notch panel (`desktop/notch-window.js`) enforce:
  - `contextIsolation: true`
  - `nodeIntegration: false`
  - `sandbox: true`
- **Electron navigation & IPC checks:** `will-navigate` is blocked, `setWindowOpenHandler` denies untrusted windows, `desktop/preload.cjs` only exposes its bridge on the bundled `renderer/index.html`, and every `ipcMain.handle` / `ipcMain.on` verifies the sender and ensures project-scoped calls target a registered project.
- **`domek serve` network & auth model:**
  - Binds `127.0.0.1` (default port `7788`) unless `--host` is explicitly configured.
  - Requires an auth token even on loopback (`--no-token` is rejected for non-loopback hosts).
  - Session secrets and single-use 10-minute pairing codes are stored only as SHA-256 hashes in `~/.domek/serve-sessions.json` (mode `0600`) under a file lock; browser sessions use `HttpOnly` cookies.
  - A paired remote device has full interactive access to the host account (equivalent to SSH). Revoke or rotate access with `domek serve rotate-token`.
- **Project approval & guards:** files inside a project directory cannot silently dictate commands, permission modes, or arbitrary host paths; approvals, command guards, file guards, and session guards are enforced in `src/core/registry.js`, `src/guards/guard-commands.js`, `src/guards/guard-files.js`, and `src/sessions/session-guard.js`.
- **Security test suite:** regressions are guarded by `test/security-agent-files.test.js`, `test/security-approval.test.js`, `test/security-audit-2026-12.test.js`, and `test/security-records.test.js`. See [SECURITY.md](../SECURITY.md) for vulnerability reporting.

## 6. Testing & quality checks

Run the full test suite (Node's built-in test runner; CI executes on Node 18, 20, and 22, plus a `node:22-slim` clean-install check with no C++ compiler):

```bash
# Full test suite
npm test

# Single test file
node --test test/engine.test.js

# Architectural invariants (syntax, cycle & size ratchets, window.ccs parity, Electron sandbox)
npm run check:arch

# Static typecheck (TypeScript --noEmit on types/*.d.ts and // @ts-check modules)
npm run typecheck

# Linter (Biome correctness, suspicious, and security checks)
npm run lint

# Headless Electron desktop smoke test (requires `npm --prefix desktop install`; on Linux wrap with `xvfb-run`)
npm run test:electron

# Public release export dry run + leak/secret scan (must end with "✓ scan clean")
npm run release:export

# Full export → npm pack → clean global install smoke check
npm run release:check
```

### Writing isolated tests

Follow the conventions in `test/engine.test.js` and `test/_agy-home.js`:

- **Never call a real agent binary** (`claude`, `hermes`, `agy`). Write a small temporary Node script, `chmod 0o755`, and pass it via `CCS_CLAUDE_BIN` (or the relevant agent override env var).
- **Never touch the real `~/.domek` or `~/.gemini` directories.** Point `DOMEK_HOME` (or `CCS_HOME`) to a `fs.realpathSync(fs.mkdtempSync(…))` directory (`realpathSync` avoids `/var` vs `/private/var` mismatches on macOS), and import `./_agy-home.js` when exercising Antigravity paths.
- **Disable host discovery, auto-daemon, and update checks:** set `DOMEK_NO_DISCOVERY=1`, `DOMEK_NO_AUTO_DAEMON=1`, and `DOMEK_NO_UPDATE_CHECK=1`.
- **Keep the event loop alive for detached children:** spawned agent processes are `unref()`'d so the scheduler can exit cleanly. Tests awaiting a run's `done` promise should hold a lightweight `setInterval` (cleared in `finally`) so Node does not terminate early with a cancelled-test error.
- **Clean up** temporary directories, servers, and child processes in `after()` hooks.

## 7. Guidelines for changes

- **Keep `window.ccs` in sync:** whenever you add, rename, or remove a method on `window.ccs`, update both `desktop/preload.cjs` (+ `desktop/main.js`) and `desktop/renderer/web-api.js` (+ `src/server/serve.js`), as well as `types/window-ccs.d.ts`. Intentionally Electron-only or Web-only methods should be clearly documented on both sides.
- **Avoid new circular imports in `src/`:** keep shared primitives and metadata in lower-level modules rather than importing high-level orchestrators from leaf utilities. Run `npm run check:arch` to verify you have not expanded any import cycle.
- **Keep the renderer modular (`desktop/renderer/`):** `index.html` loads `<script type="module" src="app.js">` with zero bundler. Add new UI code in focused ES modules under `desktop/renderer/app/*.js` (importing only `./ctx.js` and `./helpers.js` to keep a flat, cycle-free graph) or standalone helpers under `desktop/renderer/`, and layer new CSS into `desktop/renderer/styles/*.css`. Every new renderer module must be imported from `desktop/renderer/app.js` and listed in `SHELL` in `desktop/renderer/pwa/sw.js` (`npm run check:arch` enforces both). A running `serve` picks up new files in `app/` (`.js`) and `styles/` (`.css`) without a restart: they are looked up when requested (flat names, that folder's extension, plain files only – no symlinks or sub-folders) and the file watcher adds them to the shell version, so open pages reload into the new code. A new top-level renderer file (next to `app.js`) still needs an entry in `staticFiles()` in `src/server/serve.js` and a restart of `serve`; `domek daemon status` does not flag renderer changes as "old code". If a module of `app.js` still fails to load (missing or throwing), the boot guard at the end of `icons.js` shows a "was updated – Reload" screen instead of a blank page (or "Restart", when the server process is still 0.3.0, which does not serve `app/*.js`); it keys off `window.zbBooted`, set first thing in `app.js`'s start-up function.
- **Adding a configuration field:** update all three places in the same change:
  1. `src/core/config.js` (normalization and defaults),
  2. [docs/configuration.md](configuration.md) (field reference table),
  3. [skill/SKILL.md](../skill/SKILL.md) (agent skill instructions).
- **Adding or extending an agent adapter:** implement the adapter under `src/agents/`, register it in `src/agents/index.js`, satisfy `ADAPTER_CONTRACT` (`node --test test/agent-adapters.test.js`), and wire background-task parsing in `src/bg/` if the agent reports background work.
- **General contribution rules:** see [CONTRIBUTING.md](../CONTRIBUTING.md).
