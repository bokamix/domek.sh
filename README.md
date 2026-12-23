# domek.sh

<img src="desktop/renderer/brand/domek-app-icon.svg" alt="domek.sh logo" width="64" height="64">

**A home for your AI agents. Headspace for you.**

Running several agents at once wears you down – not because they're weak, but because you're the one keeping track of
everything: which session is waiting, what's done, what broke, where that question from an hour ago went. domek.sh
carries that load. It watches, remembers and keeps things in order, and only brings you what truly needs your decision.

- **You don't have to watch.** The Inbox calls you only for real decisions; everything else just happens.
- **You don't have to remember.** The Project Timeline and session history keep track of what happened day by day.
- **You don't have to guess.** See usage & cost split into plan vs paid API, branch sessions, and ask the Assistant *"What next?"*.
- **You don't have to switch.** One live session on every screen, all your agents in one place.

domek.sh is a local workspace where Claude Code, Hermes Agent and Google Antigravity live next to your projects, share
live sessions across your Mac, terminal and phone, keep a daily Project Timeline, and call you only when a decision is needed.

It is not another agent harness: domek.sh doesn't replace Claude Code, Hermes or Antigravity. It takes your agents
as they are, from any vendor, and gives them one home – shared projects, one Inbox, the same session on every screen –
so working with them side by side is effortless. When a better agent comes along, it moves into the same home.

<p align="center">
  <img src="docs/img/app.png" alt="The domek.sh app: Inbox, projects and active sessions on the left, project overview and automations on the right" width="900">
</p>

```bash
curl -fsSL https://domek.sh | bash
```

Mac or Linux, no root needed. The installer brings Node.js and Claude Code if they are missing, and on a Mac (or Linux
with a screen) **the domek.sh app opens when it is done** – a short intro checks your agent, adds your first project
folder and shows what to do next. Later: Spotlight → “domek.sh”, or `domek app`. Prefer the terminal? Every action has a
`domek` command (`domek help`). Details and options (`--no-app`, `--server`, `--verbose`): [docs/install.md](docs/install.md).

> [!IMPORTANT]
> **A home, not a cage.** domek.sh gives your agents a place to live – it does not lock them in a sandbox.
>
> - **They work while you're away.** Automations start on their own schedule and nobody approves each step. By default
>   Claude Code decides for itself which tool calls are safe (`auto` mode); with `bypassPermissions` it doesn't ask at all.
> - **They have real hands.** An agent edits files, runs commands and goes online inside your project folders.
> - **The guards catch the worst, not everything.** `rm -rf` outside the project, force pushes and pushes to `main` are
>   refused – but that is a list, not a sandbox, and Hermes and Antigravity runs are not covered yet.
> - **Your phone is a full key.** A paired phone or browser can do anything you can do at your desk.
>
> So: give agents work you'd hand to a capable stranger, keep your projects in `git`, and skim
> [permissions for unattended runs](docs/verification-and-permissions.md#permissions-for-unattended-runs) and
> [SECURITY.md](SECURITY.md) first.

## Why domek.sh

- **All your agents under one roof.** Claude Code, Hermes Agent, Google Antigravity and a plain shell in one
  workspace, per project, on your own machine. Pick the agent per task or per session, no lock-in to one model
  vendor. Sessions you started outside domek.sh show up in the project history too. → [Agents](docs/agents.md)
- **One live session on the Mac and the phone.** `domek claude` starts Claude Code as a shared session: the same
  terminal in your Mac terminal, the desktop app and the phone (a PWA over Tailscale). Switch between the real
  terminal and a clean chat view, approve tool calls and dictate from the couch – speech-to-text runs locally
  (Whisper). Closing a tab or locking the phone doesn't end the session.
  → [On a server and the phone](docs/server-and-phone.md)
- **Project Timeline, Branching & Usage.** Each project's Overview keeps a day-by-day timeline of conversations,
  background runs and commits. Branch a Claude conversation with full parent history, mark sessions unread across
  Mac and phone, and track Usage & cost split into subscription plan vs paid API.
- **Background automations & webhooks.** Schedules in plain words (`weekdays 9:00`, `every 30m`, cron) or
  HTTP webhooks running unattended in your project folders. → [Verification & permissions](docs/verification-and-permissions.md)
- **An Inbox for decisions only + Assistant.** One Inbox for all projects: permission approvals (Approve / Deny / Always – also
  from the phone), questions with options, file requests, and an Assistant (*"What next?"*) that sees every project
  and prepares drafts for your approval. → [The app window](docs/desktop-app.md)
- **Local-first and fair source.** History, configuration and logs stay on your machine. Runs use your own agent
  CLIs and accounts. The config is one plain `domek.json` per project that you can read, diff and commit.
  → [Data](docs/data-and-logs.md)

Also inside: a [project journal and check domek](docs/projects.md) (what happened, where the agents stumbled and what
to change), an [MCP server](docs/mcp.md) so agents can start tasks and talk to other agents, night guards for
unattended runs (no `rm -rf` outside the project, no force-push to `main`), an optional
[notch pill](docs/desktop-app.md#notch-macos) on the Mac with the state of every agent's sessions, and a full CLI.

## Quick start

1. **Install** (above) and sign in to your agent once: `claude auth login`.
   Other agents: `domek agents` shows what is installed, `domek agents install hermes` installs one.
2. **Open the workspace.** `domek app` opens the desktop app (it offers to install it the first time);
   `domek serve` shows the same workspace in a browser. Every folder with a `domek.json` is found automatically.
3. **Add an automation.** In a project press **New automation**: pick one of the ideas for that project (or press 1–4),
   or describe it in one sentence – no terminal, Undo right after (from the terminal: `domek add`), or write it by hand:

   ```json
   {
     "schedules": [
       {
         "id": "morning-review",
         "name": "Morning review",
         "schedule": "weekdays 9:00",
         "prompt": "Summarize the commits from the last 24 hours and write a to-do list to reports/today.md.",
         "check": "reports/today.md exists with today's date"
       }
     ]
   }
   ```

   Check it with `domek list`, try it with `domek run morning-review`.
4. **Keep it running and take it with you.** `domek launchd install` (macOS) keeps the schedules running in the
   background. For the phone: `domek serve` + `tailscale serve --bg 7788`, then **Connect phone** in the app shows
   a QR code to scan. → [Phone setup](docs/server-and-phone.md#on-your-phone-pwa-over-tailscale)
   **A paired phone has full access to your account on the computer – like SSH** (the built-in terminal included).
   Pair only your own devices; lost a phone → `domek serve rotate-token` signs every device out.

On a bare Ubuntu/Debian server, one command installs everything and runs the web UI as a service:

```bash
curl -fsSL https://domek.sh | bash -s -- --server
```

## Recipes

Ready-made automations in [`recipes/`](recipes/README.md), each a complete `domek.json`:

| Recipe | What it does |
|---|---|
| [Morning PR review](recipes/morning-pr-review.json) | reviews open pull requests every weekday and writes a report |
| [Nightly tests](recipes/nightly-tests.json) | runs the test suite at night and explains every failure |
| [Issue triage](recipes/issue-triage-webhook.json) | labels and comments on new GitHub issues, started by a webhook |
| [Weekly dependency audit](recipes/weekly-dependency-audit.json) | security advisories and outdated packages, with an upgrade plan |
| [Docs freshness](recipes/docs-freshness.json) | checks whether the docs still match this week's code changes |

## How it fits together

```
             ┌───────────── domek serve / daemon (your Mac or server) ──────────────┐
 Desktop app │  projects ── domek.json ── schedules · webhooks                      │
 Web UI      │      │                                                              │
 Phone (PWA) │      ├── live sessions (PTY): claude · hermes · agy · shell        │
 CLI · MCP   │      ├── unattended runs  ──►  verifier  ──►  done / warning / error│
             │      └── Inbox: approvals · questions · files · missing outputs    │
             └─────────────────────────────────────────────────────────────────────┘
```

Three interfaces, one engine: the desktop app (Electron), the web UI and phone PWA (`domek serve`) and the CLI all work on the same projects, history and live sessions.

## Documentation

| | |
|---|---|
| [Install](docs/install.md) | installer options, desktop app, updates, uninstall |
| [Usage and CLI](docs/usage.md) | every `domek` command |
| [Configuration](docs/configuration.md) | **the full `domek.json` reference**, schedule format, outputs and inputs |
| [Agents](docs/agents.md) | Claude Code, Hermes Agent, Google Antigravity |
| [The app window](docs/desktop-app.md) | Inbox, Active, tabs, files and changes, dictation |
| [Server and phone](docs/server-and-phone.md) | `domek serve`, PWA over Tailscale, ntfy, Telegram, `domek claude` |
| [Verification and permissions](docs/verification-and-permissions.md) | the verifier, unattended permissions, night guards |
| [Webhooks](docs/webhooks.md) | start tasks with HTTP requests |
| [Projects, journal and review](docs/projects.md) | discovery and approval, project journal, check domek |
| [Agents driving domek.sh](docs/mcp.md) | the `domek mcp` server |
| [Data and logs](docs/data-and-logs.md) | where everything is stored, diagnostic logs |

All pages: [docs/](docs/README.md).

## Reporting bugs

Something broke? Use **Feedback → Report a bug** in the app (bottom of the left column, or ⌘K) or run `domek bug`. It prepares a report
on your machine – version, system, agent versions and recent errors, with tokens and paths masked – shows you the exact
text to edit, then either sends it privately to the domek.sh team (**Send to domek.sh**, no account needed) or opens
it as a new GitHub issue in your browser. Nothing is sent automatically – only when you click. Details: [Data and logs → Reporting bugs](docs/data-and-logs.md#reporting-bugs).

Have an idea? **Feedback → Request a feature** (or `domek feature --idea "…"`) opens it as a GitHub issue the same way –
just your title and text, no logs.

## Development

```bash
npm install
npm test
```

Node.js ≥ 18. More in [docs/development.md](docs/development.md).

## License

[FSL-1.1-ALv2](LICENSE) (Functional Source License). Use it, change it and run it anywhere, at home or at
work, for free. The one thing you may not do is offer it, or a product built on it, as a competing commercial
product or service. Two years after each release, that version becomes Apache-2.0.
