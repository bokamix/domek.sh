# domek.sh documentation

Start with the [README](../README.md) for the short version. Everything in detail:

| Page | What's inside |
|---|---|
| [Overview](overview.md) | how an automation works: `domek.json` → scheduled run → verification → `--resume` |
| [Install](install.md) | the installer, its options, the desktop app, updating, uninstalling |
| [Usage](usage.md) | the terminal UI (dashboard, keys, adding and duplicating automations, sessions) and **all CLI commands** |
| [Agents driving domek.sh](mcp.md) | `domek mcp` – an MCP server so agents can run tasks and talk to other agents |
| [Agents](agents.md) | Claude Code, Hermes Agent, Google Antigravity: install and sign in |
| [The app window](desktop-app.md) | desktop app and web UI layout: Inbox, Active, tabs, files, changes; dictation |
| [On a server / in a browser](server-and-phone.md) | `domek serve`, one-command server install, the phone (PWA over Tailscale), ntfy, Telegram, one live session on the Mac and the phone (`domek claude`) |
| [Projects, journal and review](projects.md) | project discovery and approval, project journal, check domek |
| [Configuration](configuration.md) | when schedules run, **the full `domek.json` field reference**, outputs / inputs / Inbox, command, agents, schedule format |
| [Verification and permissions](verification-and-permissions.md) | the verifier (done / warning / error), permissions for unattended runs, night guards, protected agent files |
| [Webhooks](webhooks.md) | start a task with an HTTP request |
| [Data](data-and-logs.md) | where history and settings live; diagnostic logs |
| [Development](development.md) | running the tests |
| [Recipes](../recipes/README.md) | five ready-made `domek.json` files |

Messages in the app that say "see README" point here: the background daemon on Linux (systemd) is in
[When do schedules run?](configuration.md#when-do-schedules-run), the server service in
[On a server / in a browser](server-and-phone.md#on-a-server--in-a-browser),
"One session on the Mac and the phone" in [server-and-phone.md](server-and-phone.md#one-session-on-the-mac-and-the-phone-domek-claude),
the automation state (`.domek/state.json`, auto-pause) under `pauseAfterErrors` in the
[`domek.json` reference](configuration.md#the-domekjson-file-edit-it-by-hand-or-ask-claude).
