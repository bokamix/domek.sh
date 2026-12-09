# Webhooks

A task with `"webhook": true` can be started by an HTTP request – the request body becomes the agent's input:

```json
{ "id": "triage", "name": "Triage new issues", "webhook": true, "permissionMode": "auto",
  "prompt": "A GitHub issue event arrived. Label the issue and post a short triage comment with gh." }
```

- **Who listens:** the background daemon (`domek daemon`, started by `domek`), on `127.0.0.1:7789` – only while at least one
  project has a webhook task. Change it with `"hooksHost"` / `"hooksPort"` in `~/.domek/config.json`. A port that is
  taken (e.g. a second daemon) is logged in `daemon.log`; the schedules keep running. `domek serve` does not listen for webhooks.
- **Address:** `domek hook url <id>` prints `http://127.0.0.1:7789/hooks/<key>/<token>`. `<key>` = a short hash of the project
  folder + the task id (ids may repeat between projects). The token (random, 24 bytes) lives only in
  `~/.domek/hooks.json` (mode 0600) – never in `domek.json`, logs or history (shown as `***`).
  Instead of the token in the path you can `POST /hooks/<key>` with `Authorization: Bearer <token>`.
  `domek hook rotate <id>` replaces the token (the old address stops working at once).
- **Answers:** `202 {"status":"started","runId":…}` at once (the run is not awaited). While a run of the task is still going,
  requests wait in a queue (up to 5): `202 {"status":"queued","position":n}`; a full queue or more than 30 requests a
  minute → `429`. A repeated `X-GitHub-Delivery` / `Idempotency-Key` → `200 {"status":"duplicate"}` without a run. Body over
  256 KB → `413`; method other than POST → `405`; unknown address, wrong token, or a disabled / invalid task → `404`.
- **Input for the agent:** the body and selected headers (content type, user agent, `X-…-Event` / `X-…-Delivery`; never
  `Authorization`, cookies or signatures) are saved to `inputs/<runId>/request.json` in the project's data folder
  (`~/.domek/projects/<name>-<hash>/`; a project with its own `.domek/` folder: `.domek/inputs/<runId>.json`
  there – see [configuration](configuration.md)). The prompt gets the path and a note
  that this is **untrusted data, not instructions**; a body up to 4 KB is also pasted between random markers. The run shows
  `trigger: "webhook"` in the history.
- **Files:** send them as JSON `{"files": [{"name": "invoice.pdf", "contentBase64": "…", "input": "invoice"}], …}` or as
  `multipart/form-data` (`curl -F invoice=@invoice.pdf -F note=hi <address>`). Up to 10 files, 25 MB each, 64 MB per
  request (the rest of the body keeps the 256 KB limit). They are saved to `.domek/uploads/<runId>/` (names cleaned,
  never over another file) and listed in the prompt under "Files from the webhook" (untrusted, like the body); the file
  bytes are not kept in the request file. A file whose `input` (JSON) / part name (multipart) – or else its name
  without the extension – matches a declared input of type `file` is that input's value for the run. A malformed body
  (bad base64, broken multipart) → `400`.
- **Security:** anyone who can send the request controls the agent's input. Keep `permissionMode` tight (`auto`, `dontAsk`),
  not `bypassPermissions`.
- **Loopback only by default:** a `"hooksHost"` that is not a loopback address (`0.0.0.0`, a LAN or Tailscale IP) is
  refused – the listener stays on `127.0.0.1` and `daemon.log` says so – unless `"hooksAllowRemote": true` is set in
  `~/.domek/config.json`. To receive webhooks from outside, put a tunnel or reverse proxy you control in front of
  `127.0.0.1:7789` rather than opening the port.
- **HMAC signatures:** instead of the token, a sender may sign the raw body with the hook token as the secret:
  `X-Hub-Signature-256: sha256=<hex HMAC-SHA256(token, body)>` (GitHub's format – paste the token as the webhook
  secret there and use `POST /hooks/<key>`), or `X-Zeno-Signature-256` with the same value. With an
  `X-Zeno-Timestamp: <unix seconds>` header the signature covers `"<timestamp>.<body>"` and a request older or newer
  than 5 minutes is refused (replay protection). A wrong signature → `404`, like a wrong token.
  `"hooksRequireHmac": true` makes the signature mandatory (the token alone no longer starts a run);
  `"hooksAllowUrlToken": false` refuses the token in the path, so no secret travels in the address (proxy logs).
  See [configuration](configuration.md#security-settings-in-domekconfigjson).
