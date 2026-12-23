# Verification and permissions

## Verification: done / warning / error

When a task finishes, a small agent (`haiku` by default; read-only tools only: Read, Glob, Grep – no shell; domek.sh
itself collects `git status`, the commits made since the run started and `git diff --stat` and hands them over;
no CLAUDE.md, MCP or hooks; $0.10 budget cap) reviews the changed files and git history to summarize what happened and
confirm the run status. Result:

- **done** – done and confirmed,
- **warning** – partially done, with caveats, unconfirmed, or there were permission denials,
- **error** – not done / failed / off-topic answer (interrupted runs get `error` right away, without the agent).

The status and the reasoning show up in the app (task list, history and run details) (`domek history` too).
A typical check costs about $0.002. Tasks that finished while no window was open are verified the next time the
scheduler runs (up to 48 h later).

The verifier also writes down, for every run:

- **steps** – 3–8 points: what the agent actually did, in order (top of the run details; `domek history --steps`),
- **suggestions** – 0–3 concrete improvements for next time (prompt, check, permission mode, model, schedule), e.g.
  "name the output language", "the agent re-read its own summary.md as input – exclude it".

A run with a remark has **Change the prompt…** in its window: it opens the automation in the *New automation* chat, where
one sentence (“also name the output language”) changes the prompt – more than reading waits for the card's **Save**.
(The app's terminal session *Improve with Claude* was removed in 243; the `/domek` skill still does the same for an agent
you ask yourself.)

## Permissions for unattended runs

A scheduled run has no one to ask for approval. The default `auto` mode lets Claude judge tool risk itself. Denied
tool calls are listed in the run details (“permission denials”). If a task needs them, change `permissionMode` or add
`permissions.allow` rules to the project's `.claude/settings.json`.

**What the guards cover – and what they do not.** The night guards below protect **automation runs of Claude Code
only**. Hermes Agent and Google Antigravity runs get no night guards (only the restore of the agent files after the
run), so give them tasks and permissions you would accept unattended. Live sessions get only the *session guard* of
`~/.domek` described under “Live sessions: only `~/.domek` is guarded” – everything else there is up to the agent's own
permissions. If a guard itself fails on a call (an internal error), the call is
refused, never let through unchecked.

**Only reading (`readOnly: true`, Claude Code runs).** The *New automation* chat saves every idea or sentence that only
reads with `readOnly` (its *Details* in the chat say “read files and git history; no edits”). Such a run gets only the Read, Grep,
Glob and Bash tools, asks nothing (`dontAsk`), and its PreToolUse hook (`src/guards/read-only.js`) refuses every call that
is not reading – before any allow rule, so your own Claude Code `permissions.allow` (even `Bash` or `Write`) cannot open it
up. Allowed: Read / Grep / Glob, domek.sh's own output tools (`submit_output`…), and Bash lines made only of read-only
commands – `git log/show/diff/status/blame/branch/rev-parse/ls-files…` (no `--output=`, `--ext-diff`, `-c`, no
creating branches or tags), `ls`, `cat`, `head`, `tail`, `wc`, `grep`, `rg` (no `--pre`), `find` (no `-delete`, `-exec`,
`-fprint`), `sort` (no `-o`), `uniq` (no output file), `jq`, `date` (no setting the clock), `pwd`, `stat`, `du`, `tree`
(no `-o`) and a few more – with no redirection to a file (only `/dev/null`), no variable assignments, no wrappers
(`sh -c`, `eval`, `env`, `xargs`, `sudo`), every part of `;` `&&` `|` `$(…)` checked. Everything else is refused –
Write / Edit / MultiEdit / NotebookEdit (also by deny rules), other MCP servers (Slack, Gmail… from your own Claude Code
setup), `npm`, `node`, `python`, `curl`, `sed`, `awk`… A refused call is listed with the run like a night guard's. A task
with `readOnly` and its own `--settings` / `--bare` in `command` is rejected (the hook could not be added), and if the
per-run settings cannot be written the run does not start. Checked with a real `claude -p` run (Claude Code 2.1):
`git log --output=…` and `echo … > file` were refused by the hook with a project `.claude/settings.local.json` that
allowed `Bash` and `Write`, `Write` was not available at all, read-only git worked and the result reached the run's
outputs through `submit_output`. Abbreviated long options (`--outp=`, `--open-files=`) and short clusters
(`git grep -lOrm`) are refused too; an Inbox automation keeps only the reading tools of `domek-control`. Not covered:
reading itself – a read-only command can read any file you can read.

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

**Live sessions: only `~/.domek` is guarded.** A Claude Code session in a terminal of the app or of `domek serve`
(Open session, New session, `domek claude`, the Assistant) does **not** get the command guard above: what the
agent may do there – `git push` to `main`, `git reset --hard`, `rm -rf`, cloud and database commands – is decided by
Claude Code's own permissions (its permission mode and the allow / deny rules in your and the project's settings), as in
a plain `claude` you start yourself. domek.sh adds one PreToolUse hook (the *session guard*) that refuses only a change
to its own home `~/.domek` (also under an old name such as `~/.zenoblue`) and its outbox: approvals, config and tokens
live there, and an agent that could write them could approve its own project. Covered: the file tools (Write, Edit…),
shell writes (`>`, `tee`, `sed -i`, `cp`, `mv`, `ln`), deletes that would take `~/.domek` with them (`rm -rf ~/.domek`,
`rm -rf ~`, `rm -rf /`, `find ~ -delete`, inline `shutil.rmtree` of a home folder), and the same ways around it as
in automation runs (symlinks, `cd`, `$(…)`, `sh -c`, here-documents). A refused call says "domek.sh session guard:
blocked … ~/.domek holds domek.sh's approvals and tokens and stays protected." A session also cannot run
`domek projects approve`. Nothing is refused “just in case”: a command the guard cannot read, a path it cannot resolve,
a path known only at run time or an unclear inline delete passes unless the line names `~/.domek`, and a write to a
hard-linked file is refused only when it is another name of a file in `~/.domek`. Reading `~/.domek` is not refused. The project's own agent files (`CLAUDE.md`,
`.claude/settings.json`…) stay editable: you are at the keyboard. `"guard": { "allowPushTo": … }` in `domek.json` is no
longer used (live sessions leave pushes to Claude Code; automation runs never used the list).
`DOMEK_NO_SESSION_GUARD=1` turns the session guard off.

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
