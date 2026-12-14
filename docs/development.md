# Development & Architecture

This guide covers running **domek.sh** from a local clone, how the codebase is structured, the transport and security boundaries, and how to run and write tests.

## 1. Running from a clone

Requirements: **Node.js ≥ 18** (native ESM via `"type": "module"`). There is **no build step** — no bundler, transpiler, or compile pipeline. Edits to `src/`, `bin/`, or `desktop/renderer/` take effect immediately on reload or restart.

```bash
# Install root dependencies (optional native `node-pty` is used for embedded PTYs;
# installation still succeeds on machines without a C++ compiler)
npm install

# Run the CLI / Ink terminal UI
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
  ┌──────────────┐   ┌──────────────┐            ▼                           ▼
  │  CLI / TUI   │   │    Daemon    │   ┌──────────────────┐   ┌───────────────────────────┐
  │ bin/domek.js │   │ src/daemon.js│   │ Web / PWA (serve)│   │ Electron Desktop + Notch  │
  │  src/tui.js  │   │              │   │   src/serve.js   │   │ desktop/main.js + notch-* │
  └──────┬───────┘   └──────┬───────┘   └────────┬─────────┘   └─────────────┬─────────────┘
         │                  │                    └─────────────┬─────────────┘
         │                  │                                  ▼
         │                  │                           src/appdata.js
         └──────────────────┴─────────────────┬────────────────┘
                                              ▼
                                    Node.js Core (src/*)
                  scheduling · persistence · sessions · agents · bg · guards
```

- **CLI / TUI** (`bin/domek.js`, `src/tui.js`): command-line interface and an Ink/React terminal dashboard.
- **Daemon** (`src/daemon.js`, `src/hub.js`, `src/engine.js`): long-running background scheduler that fires due automations, catches up missed runs after sleep, and hosts webhook triggers.
- **Web / PWA (`serve`)** (`src/serve.js`): HTTP + WebSocket server exposing the browser and mobile PWA UI (`desktop/renderer/`) and hosting live PTY sessions.
- **Desktop app + Notch** (`desktop/main.js`, `desktop/notch-window.js`): Electron shell and macOS Notch overlay rendering the exact same `desktop/renderer/` frontend over IPC.

## 3. Directory & module map

| Path | Responsibility |
|---|---|
| `bin/domek.js` | CLI entry point, subcommand dispatch, and TUI launcher (`domek` / `zb`). |
| `src/` — **Scheduling** | `engine.js` (single-project scheduler & run lifecycle), `hub.js` (multi-project coordinator), `schedule.js` (schedule expression parser), `daemon.js` (background daemon lifecycle). |
| `src/` — **Persistence & config** | `store.js` (run history, JSONL streams, atomic writes, locks), `registry.js` (global project list & approvals), `config.js` (`domek.json` loading & field normalization), `migrate.js` (data path resolution & migrations), `brand.js` (app names, env vars, paths). |
| `src/` — **Execution & sessions** | `runner.js` (scheduled/headless execution & `--resume`), `session.js` (live interactive sessions), `chat.js` (structured message-stream chat), `terminal.js` (PTY management), `verify.js` (post-run verifier). |
| `src/` — **Shared UI backend** | `appdata.js` (unified read/write facade consumed by both Electron and `serve`), `serve.js` (HTTP API, WebSocket push/PTY bridge, static asset serving), `serve-auth.js` (hashed session store, one-time pairing codes, hardened cookies). |
| `src/agents/` | Pluggable agent adapters (`claude.js`, `hermes.js`, `antigravity.js`) registered in `index.js` and validated against `ADAPTER_CONTRACT` by `test/agent-adapters.test.js`. |
| `src/bg/` | Unified background-work model (`core.js` state machine & reducer) with per-harness parsers (`claude.js`, `hermes.js`, `antigravity.js`) exposed through `index.js`. |
| `src/` — **Security & guards** | `guard-commands.js` (command guard rules), `guard-files.js` (protected agent files), `session-guard.js` (session safety hooks). |
| `src/` — **Diagnostics** | `diag.js` (local structured error and timing logs under `~/.domek/logs/`). |
| `desktop/` | Electron main process (`main.js`), sandboxed preloads (`preload.cjs`, `notch-preload.cjs`), `data.js` (re-exports `src/appdata.js`), `terminal.js`, and macOS notch window (`notch-window.js`, `notch-geometry.js`). |
| `desktop/renderer/` | Shared frontend loaded by both Electron and `serve`: `index.html`, `web-api.js` (browser `window.ccs`), `offline-store.js` (IndexedDB offline snapshot/message cache), `app.js` (main shell), plus focused feature modules (`timeline.js`, `assistant.js`, `usage.js`, `whats-new.js`, `viewer.js`, `dictation.js`, `gestures.js`, `qr.js`, etc.). |
| `types/` & `jsconfig.json` | TypeScript `.d.ts` definitions for domain models (`types/domain.d.ts`) and the `window.ccs` bridge (`types/window-ccs.d.ts`), wired via `jsconfig.json` for IDE autocompletion and type navigation — purely additive, zero runtime build step. |
| `scripts/` | Release and quality checks: `export-release.mjs` (allowlist export + leak scan), `pack-check.mjs` (pack + clean install smoke test), `arch-check.mjs` (architectural invariants), `bump-version.mjs`, `release-archive.mjs`. |
| `test/` | Automated `node:test` suite covering core engine, adapters, UI helpers, server API, and security invariants. |
| `skill/`, `docs/`, `recipes/` | Agent skill prompt (`skill/SKILL.md`), user documentation (`docs/`), and sample `domek.json` recipes. |

## 4. Data & transport boundary (`window.ccs`)

`desktop/renderer/` never talks directly to Node APIs, Electron IPC, or HTTP endpoints. Every backend action and event subscription goes through a single global bridge: **`window.ccs`**.

1. **Electron (`desktop/`)**:
   - `desktop/preload.cjs` checks that the loaded page is the app's own `file://…/renderer/index.html` and exposes `window.ccs` via `contextBridge.exposeInMainWorld`.
   - Methods call `ipcRenderer.invoke('ccs:<method>', …)` and event listeners subscribe via `ipcRenderer.on(channel, …)`.
   - `desktop/main.js` validates the IPC sender and project scope on every handler, then delegates to `src/appdata.js` (via `desktop/data.js`). Live terminal sessions run through a local `domek serve` instance on `127.0.0.1` so the same session can be shared across desktop, browser, and CLI.
2. **Browser / PWA (`domek serve`)**:
   - `desktop/renderer/web-api.js` exits immediately if `window.ccs` already exists (Electron).
   - Otherwise it installs a browser implementation of `window.ccs` backed by `fetch('api/<method>')` (JSON argument arrays returning `{ result }`) and a single WebSocket carrying real-time push updates and PTY I/O.
   - `src/serve.js` authenticates each request/socket and delegates to the same `src/appdata.js` layer.
   - `desktop/renderer/offline-store.js` caches recent snapshots, inbox items, and messages in IndexedDB so mobile/PWA users can still inspect the last known state while offline.

## 5. Security invariants

- **Electron renderer isolation:** both the main `BrowserWindow` (`desktop/main.js`) and the notch panel (`desktop/notch-window.js`) enforce:
  - `contextIsolation: true`
  - `nodeIntegration: false`
  - `sandbox: true`
- **Electron navigation & IPC checks:** `will-navigate` is blocked, `setWindowOpenHandler` denies untrusted windows, `desktop/preload.cjs` only exposes `window.ccs` on the bundled `renderer/index.html`, and every `ipcMain.handle` / `ipcMain.on` verifies the sender and ensures project-scoped calls target a registered project.
- **`domek serve` network & auth model:**
  - Binds `127.0.0.1` (default port `7788`) unless `--host` is explicitly configured.
  - Requires an auth token even on loopback (`--no-token` is rejected for non-loopback hosts).
  - Session secrets and single-use 10-minute pairing codes are stored only as SHA-256 hashes in `~/.domek/serve-sessions.json` (mode `0600`) under a file lock; browser sessions use `HttpOnly` cookies.
  - A paired remote device has full interactive access to the host account (equivalent to SSH). Revoke or rotate access with `domek serve rotate-token`.
- **Project approval & guards:** files inside a project directory cannot silently dictate commands, permission modes, or arbitrary host paths; approvals, command guards, file guards, and session guards are enforced in `src/registry.js`, `src/guard-commands.js`, `src/guard-files.js`, and `src/session-guard.js`.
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

- **Keep `window.ccs` in sync:** whenever you add, rename, or remove a method on `window.ccs`, update both `desktop/preload.cjs` (+ `desktop/main.js`) and `desktop/renderer/web-api.js` (+ `src/serve.js`), as well as `types/window-ccs.d.ts`. Intentionally Electron-only or Web-only methods should be clearly documented on both sides.
- **Avoid new circular imports in `src/`:** keep shared primitives and metadata in lower-level modules rather than importing high-level orchestrators from leaf utilities. Run `npm run check:arch` to verify you have not expanded any import cycle.
- **Keep `desktop/renderer/app.js` from growing:** extract new UI features into dedicated files in `desktop/renderer/` (following the pattern of `timeline.js`, `assistant.js`, `usage.js`, and `whats-new.js`) and wire them in `desktop/renderer/index.html`.
- **Adding a configuration field:** update all three places in the same change:
  1. `src/config.js` (normalization and defaults),
  2. [docs/configuration.md](configuration.md) (field reference table),
  3. [skill/SKILL.md](../skill/SKILL.md) (agent skill instructions).
- **Adding or extending an agent adapter:** implement the adapter under `src/agents/`, register it in `src/agents/index.js`, satisfy `ADAPTER_CONTRACT` (`node --test test/agent-adapters.test.js`), and wire background-task parsing in `src/bg/` if the agent reports background work.
- **General contribution rules:** see [CONTRIBUTING.md](../CONTRIBUTING.md).
