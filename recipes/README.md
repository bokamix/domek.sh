# Recipes

Ready-made `domek.json` files. Each one is a complete, valid config – copy it into a project folder as
`domek.json`, or paste its entry into the `"schedules"` of the file you already have. Every recipe has a `check`
for the [verifier](../docs/verification-and-permissions.md#verification-done--warning--error) and declares its
[outputs](../docs/configuration.md#outputs-inputs-and-the-inbox), so a run that did not deliver shows up as
⚠ / ✗ instead of a cheerful "Done!".

| Recipe | When | What the agent does |
|---|---|---|
| [morning-pr-review.json](morning-pr-review.json) | weekdays 9:00 | reviews open pull requests with `gh` and writes `reports/pr-review-<date>.md` – no comments, approvals or merges |
| [nightly-tests.json](nightly-tests.json) | daily 2:00 (+ catch-up) | runs the test suite, explains every failure and flags flaky tests in `reports/nightly-tests.md` |
| [issue-triage-webhook.json](issue-triage-webhook.json) | on a webhook | labels a newly opened GitHub issue and posts one triage comment |
| [weekly-dependency-audit.json](weekly-dependency-audit.json) | Mondays 8:00 (+ catch-up) | security advisories and outdated packages, with an upgrade plan – nothing is installed |
| [docs-freshness.json](docs-freshness.json) | Fridays 16:00 | compares this week's commits with the docs and lists what is stale or missing |

## Use one

```bash
cp recipes/nightly-tests.json ~/code/my-app/domek.json
cd ~/code/my-app
domek list                # validates the file and shows the next run
domek run nightly-tests   # try it once now (waits for the result and the verification)
```

Then adjust the prompt to your project (paths, test command, report language) – or press `i` on the task in the
dashboard to **improve it with Claude** after a few runs.

Notes:

- The recipes run on Claude Code (the default agent) with `permissionMode: "auto"` and the `sonnet` model. Set
  `"agent": "hermes"` or `"antigravity"` to run one on another agent – see [Agents](../docs/configuration.md#agents).
- `morning-pr-review` and `issue-triage-webhook` need the GitHub CLI (`gh auth login`).
- `issue-triage-webhook` has no schedule: it starts when an HTTP request reaches the local daemon. Get its address
  with `domek hook url issue-triage`. The daemon listens on `127.0.0.1` only, so to receive GitHub events you need
  your own way to forward them to this machine – see [Webhooks](../docs/webhooks.md#webhooks). The request body is
  treated as untrusted data; keep `permissionMode` at `auto` or `dontAsk`.
- Reports go to `reports/` in the project. Add it to `.gitignore` if you don't want them in the repository.

Full field reference: [docs/configuration.md](../docs/configuration.md).
