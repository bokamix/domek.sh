# Changelog

All notable changes to domek.sh are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/)
and the project uses [Semantic Versioning](https://semver.org/) (while in 0.x: minor = new features, patch = fixes).

## [Unreleased]

## [0.0.2] - 2026-12-09

### Added
- **The first public release of domek.sh** – a home for your AI agents.
- **Automatic updates, your choice.** Asked once (the installer in a terminal, else the app's first start):
  new releases install by themselves when nothing runs, or by hand with the Update button. A failed update keeps the
  old version. Change it in Settings → General or with `domek update --mode auto|manual`.
- **Scheduled automations for coding agents.** Each project keeps its automations in `domek.json` (by default outside
  the project folder, in `~/.domek`): a name, when it runs and a prompt. Claude Code, Hermes Agent or Google
  Antigravity runs it unattended in the project folder; the run history, the agent's session (`claude --resume`) and a
  **verifier** that checks the files and `git` before a run counts as done. Missed runs catch up after sleep, repeated
  errors pause an automation, webhooks can start a task, declared outputs and inputs bring a human into the loop.
- **One session, many screens.** `domek serve` keeps the agent's terminal alive, so the same Claude Code, Hermes or
  Antigravity session can be watched and answered from the Mac, the desktop app and the phone (`domek claude`,
  `domek hermes`, `domek shell`, `domek attach`). Idle sessions fall asleep and wake up in place when you open them –
  they only end when you end them.
- **Messages view for live sessions.** A chat-style view next to the terminal: approvals (Approve / Deny / Always),
  questions with options, sub-agent cards, attached files and images, markdown tables.
- **Inbox only when an agent really needs you** – permission requests, questions and requests from automations; plain
  "done" messages stay out. A "What's going on?" panel summarizes every active session in one place.
- **Desktop app, web app and terminal UI** over the same projects: the desktop app (macOS, Linux), `domek serve` for
  the browser and the phone (pairing link, Tailscale, web push notifications) and a terminal dashboard (`domek`).
- **Agents.** The Agents screen detects, installs and signs in to Claude Code, Hermes Agent and Google Antigravity.
- **Shared agent context.** `domek context status` and a Context screen show which instructions, skills and MCP
  servers each agent sees (AGENTS.md, `.agents/skills`, `.mcp.json`), with previewed fixes, backups and Undo.
- **MCP servers.** `domek mcp` lets agents list projects and automations, start runs and work with sessions; the
  domek skill and the MCP server can be installed for Claude Code, Hermes and Antigravity.
- **Project journal** with a periodic summary of what happened, and a review of a project's automations.
- **Local dictation** with Whisper (models downloaded on demand and checked with SHA-256).
- **Installs and updates from releases, checked with SHA-256.** `install.sh` and `domek update` take the newest
  release `vX.Y.Z` of `bokamix/domek.sh`: the release archive is checked against the release's `SHA256SUMS` (a mismatch
  stops with nothing changed). Beta channel = pre-releases too. Also on npm as `domek.sh`.
- **Report a bug** builds a report locally (secrets and paths masked), lets you review it and opens a GitHub issue –
  nothing is sent by the app. Local diagnostic logs in `~/.domek/logs` (no message content).

[Unreleased]: https://github.com/bokamix/domek.sh/compare/v0.0.2...HEAD
[0.0.2]: https://github.com/bokamix/domek.sh/releases/tag/v0.0.2
