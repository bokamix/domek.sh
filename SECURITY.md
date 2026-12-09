# Security policy

## Reporting a vulnerability

Please **do not open a public issue** for a security problem. Report it privately through GitHub's
[Private Vulnerability Reporting](https://github.com/bokamix/domek.sh/security/advisories/new) (the **Security** tab of
this repository → **Report a vulnerability**).

Include what you found, how to reproduce it and which version you use (`domek --version`). You will get an answer as
soon as possible; once a fix is released, the advisory is published with credit to you unless you prefer otherwise.

## Supported versions

Only the newest release gets security fixes. `domek update` brings you to it.

## Scope

domek.sh runs coding agents on your own machine with your permissions. Of particular interest:

- `domek serve` – the web UI, its token, pairing links and the WebSocket API;
- anything that lets a file inside a project, a webhook or a web page choose a command, a permission mode or a path;
- leaks of secrets into logs, bug reports or the release archive.
