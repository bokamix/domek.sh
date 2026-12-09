# Agents: install and sign in

domek.sh drives agents installed on the machine: **Claude Code** (`claude`), **Hermes Agent** (`hermes`) and
**Google Antigravity** (`agy`).
**Settings → Agents** (and `domek agents`) shows for each one whether it is installed (version, path), signed in, or
missing. When no agent is ready the app opens this screen on its first start (Not now = ask again in a day).

- **Install…** shows the agent’s official installer and its docs first, then runs it in a terminal window you can
  watch and stop – never in the background. Claude Code: `curl -fsSL https://claude.ai/install.sh | bash`
  ([docs](https://code.claude.com/docs/en/setup)); Hermes Agent:
  `curl -fsSL https://hermes-agent.nousresearch.com/install.sh | bash`
  ([docs](https://hermes-agent.nousresearch.com/docs/getting-started/installation)); Google Antigravity:
  `curl -fsSL https://antigravity.google/cli/install.sh | bash` (puts `agy` in `~/.local/bin`,
  [docs](https://antigravity.google/docs/getting-started?tab=cli)). Without the built-in terminal
  (`domek serve` without node-pty) you get the same steps with the commands to copy.
- **Sign in…** opens the agent’s own sign-in in a terminal: `claude auth login` (in the browser; `/login` in a
  session does the same – [docs](https://code.claude.com/docs/en/authentication)) or `hermes setup` (provider and
  model; `hermes model` switches later) or `agy` itself (Google OAuth or a Google Cloud project, once; quit it when
  it is ready). When the terminal ends the state is checked again.
- How the state is checked – cheaply, without calling a model: the binary on `PATH` (or where the official installer
  puts it, `~/.local/bin` – then that folder is added to domek.sh’s `PATH`), `--version` for the Agents screen;
  Claude Code signed in = `oauthAccount` in `~/.claude.json`, `~/.claude/.credentials.json`, the macOS Keychain item,
  `ANTHROPIC_API_KEY` & co. (also in the `env` of `~/.claude/settings.json`), `apiKeyHelper` or an Anthropic profile
  (`CLAUDE_CONFIG_DIR` respected); Hermes configured = a provider key in
  the environment or `~/.hermes/.env`, a provider in `~/.hermes/auth.json`, or `model.provider` / `base_url` in
  `~/.hermes/config.yaml` (`HERMES_HOME` respected); Antigravity keeps its token in the system keyring, which domek.sh
  does not read – it counts as signed in when it has saved conversations (`~/.gemini/antigravity-cli/brain/`) or
  `GEMINI_API_KEY` with `modelProvider: "gemini"`, otherwise its state is unknown and treated as ready.
- Wherever you pick an agent (New session, the automation form, “⋯” → Main agent) a missing one is greyed out with
  **Install…**; starting a session or a run of a missing agent explains how to install it instead of a bare error.
