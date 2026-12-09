# Verification and permissions

## Verification: done / warning / error

When a task finishes, a small agent (`haiku` by default; read-only tools only: Read, Glob, Grep – no shell; domek.sh
itself collects `git status`, the commits made since the run started and `git diff --stat` and hands them over;
no CLAUDE.md, MCP or hooks; $0.10 budget cap) checks whether the task was **actually** done: it doesn't trust the
agent's claims, it looks at the files and git. Result:

- **done** – done and confirmed,
- **warning** – partially done, with caveats, unconfirmed, or there were permission denials,
- **error** – not done / failed / off-topic answer (interrupted runs get `error` right away, without the agent).

The status and the reasoning show up in the dashboard, task list, history and run details (`domek history` too).
A typical check costs about $0.002. Tasks that finished while no window was open are verified the next time the
scheduler runs (up to 48 h later).

The verifier also writes down, for every run:

- **steps** – 3–8 points: what the agent actually did, in order (top of the run details; `domek history --steps`),
- **suggestions** – 0–3 concrete improvements for next time (prompt, check, permission mode, model, schedule), e.g.
  "name the output language", "the agent re-read its own summary.md as input – exclude it".

Press **`i`** on a task to **improve it with Claude**: Claude opens with the verifier's notes from the last 5 runs,
proposes concrete changes in one message, applies them after your OK (keeping the `id`), validates, and takes you
back to the dashboard automatically.

## Permissions for unattended runs

A scheduled run has no one to ask for approval. The default `auto` mode lets Claude judge tool risk itself. Denied
tool calls are listed in the run details (“permission denials”). If a task needs them, change `permissionMode` or add
`permissions.allow` rules to the project's `.claude/settings.json`.

**What the guards cover – and what they do not.** The night guards below protect **automation runs of Claude Code
only**. Hermes Agent and Google Antigravity runs get no night guards (only the restore of the agent files after the
run), so give them tasks and permissions you would accept unattended. Live sessions get the narrower *session guard*
described under “Live sessions too” – nothing more. If a guard itself fails on a call (an internal error), the call is
refused, never let through unchecked.

**Night guards (Claude Code runs).** Every automation run of Claude Code – in every `permissionMode`, `bypassPermissions`
included – gets a PreToolUse hook (in its per-run `--settings` file) that refuses: `rm -rf` outside the project folder
(and of `/`, `~`, `$HOME` or the whole project; temp folders are fine), `git push --force` / `-f` / `--force-with-lease` /
`+refspec`, a push to `main` / `master` (also a plain `git push` while on it, `--all`, `--mirror`), `git reset --hard`,
`git clean -f` with `-x` / `-X` / `-d`, `DROP …` / `TRUNCATE` sent to a database client (psql, mysql, sqlite3…),
`dropdb`, `terraform` / `tofu destroy`. The command line is parsed like a shell (quotes, `;` `&&` `|`, env prefixes,
`sudo`/`env`/`xargs`…, `sh -c`, `eval`, here-documents, `cd`), so simple wrappers do not get around it. A refused
call is listed with the run ("night guard: blocked: git push --force") and the verifier treats it as at least a warning.
Also refused: a downloaded script run by a shell (`curl … | sh`, `bash -c "$(curl …)"`), destructive cloud calls
(`aws s3 rb`, `aws rds delete-db-instance`, `aws ec2 terminate-instances`…, `gcloud … delete`, `az … delete`),
`gh repo delete` / `gh api -X DELETE`, `kubectl delete` (not with `--dry-run`), `DELETE FROM <table>` without `WHERE`,
and inline `python -c` / `node -e` code that deletes a home or system folder (`shutil.rmtree("/")`) or sends such SQL.
Not covered: what a script or program does on its own (an npm script, a Python `subprocess` call with a list).

**Live sessions too.** A Claude Code session in a terminal of the app or of `domek serve` (Open session, With
Claude, New session) gets the same command guard and the protection of `~/.domek` (approvals, config, tokens) as a
PreToolUse hook – a refused call says "domek.sh session guard: blocked …". The project's own agent files
(`CLAUDE.md`, `.claude/settings.json`…) stay editable there: you are at the keyboard. A project may let its live
sessions push `main` to its own repositories with `"guard": { "allowPushTo": ["owner/repo"] }` in `domek.json` (see
[configuration](configuration.md)): a plain `git push` / `git push origin main` to a remote whose push URL is on the list
goes through; force, delete, mirror, `--all`, `--prune` and a push to any other repository stay refused. The list counts
only while `domek.json` is the approved file – an agent that writes it into the file itself gets nothing until you
approve the project – and a session cannot run `domek projects approve`. Automation runs ignore the list.

**Agent files.** A run may not change `domek.json`, `AGENTS.md`, `CLAUDE.md`, `CLAUDE.local.md`, `.agents/**`,
`.claude/settings*.json`, `.mcp.json` (in the project and the task's `cwd`) or `~/.domek`: deny rules for the file tools,
the hook for shell writes (`>`, `tee`, `sed -i`, `cp`, `mv`, `rm`), and – the real protection – a copy taken before each
run and put back after it: a changed, deleted or new file is restored, the run's version kept in
`~/.domek/guard-backups/<runId>/`, and the run says so ("restored CLAUDE.md changed by the run"). A `domek.json`
changed through domek.sh during the run (a form, auto-pause) is kept. A task meant to edit these files sets
`"allowAgentFiles": true`. A command of your own with `--settings` / `--bare` turns the guards and the deny rules off
(the restore stays). Hermes and Antigravity runs: not yet – Antigravity gets no deny rules, so with `--add-dir` it can
write to its run's folders in the data folder (`inputs/<run>/`, the uploads, the task's pinned files), not only the
outbox. Paths are read the way the system reads them: a symlink is followed before a `..` after it
(`<folder>/link/../state.json` is checked where it really lands), a `..` after a folder that does not exist yet is
refused, and so are links to a protected file (`ln`, `ln -s`, `link`, `cp -l`) and writes into a file that has another
hard link (`>`, `tee`, `cp` onto it, Write/Edit) – that other name may be a protected file.
