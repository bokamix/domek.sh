# On a server / in a browser

`domek serve` runs the schedules of all projects (like `domek daemon`, with the same per-project locks) and serves the
same UI as the desktop app on `http://127.0.0.1:7788/`: projects, tasks, history, run details, the task form and the
built-in terminal with Claude Code sessions. Put it on a VPS or a homelab box and open it from a laptop or a phone,
for example over [Tailscale](https://tailscale.com).

**One command on a fresh server** (Ubuntu/Debian, as root or as a normal user):

```bash
curl -fsSL https://domek.sh | bash -s -- --server
```

On top of the normal install (Node.js, Claude Code and the app are fetched when missing, see [Install](install.md#install)) it:

1. creates the systemd service `domek.sh` running `domek serve --port 7788` with `Restart=on-failure` – as root a
   system service (`/etc/systemd/system/domek.service`), as a normal user a user service
   (`~/.config/systemd/user/`; run `sudo loginctl enable-linger <user>` so it keeps running after you log out);
   its `PATH` contains the Node.js it was installed with and `~/.local/bin` (where `claude` lives), and it reads
   `~/.domek/env` (e.g. `ANTHROPIC_API_KEY=…`; the installer creates it empty with mode 0600, in a data folder
   created 0700);
2. enables and starts it, then prints the link with the token for the server itself (`http://127.0.0.1:7788/?token=…`;
   only when the output is a terminal – in cloud-init or CI logs the token is left out, get it with
   `domek serve --show-token`), also what an SSH tunnel `ssh -L 7788:127.0.0.1:7788 <server>` opens) and, for `tailscale serve --bg 7788`
   (recommended), to run `domek serve pair` for a one-time link `https://<machine>.<tailnet>.ts.net/?pair=…` – the token
   never goes into a link for another device.

Then log in to Claude Code on the server once (`claude auth login`, see [Install](install.md#install)). Logs:
`journalctl -u domek -f` (user service: `journalctl --user -u domek -f`). Without systemd (e.g. in a
container) the installer says so and prints the command to start the server yourself. Running the installer again
updates the app and restarts the service; `--uninstall` stops and removes it.

| Command | What it does |
|---|---|
| `domek serve` | listen on `127.0.0.1:7788`, protected by the token |
| `domek serve --port 8080` | another port (`0` = any free one) |
| `domek serve --host 100.x.y.z` | listen on another address (e.g. the machine's Tailscale IP) |
| `domek serve --host 0.0.0.0` | all interfaces – a warning is printed; never forward this port from the internet |
| `domek serve --token <secret>` | use your own token (at least 16 characters) instead of the saved one |
| `domek serve --show-token` | print the saved token |
| `domek serve --no-token` | no token – only with a loopback `--host`; see the warning below |
| `domek serve --allow-insecure-lan` | **Connect phone** also offers plain `http://<Wi-Fi IP>:<port>` (only for a `--host` on that interface; same as `"allowInsecureLan": true`) |
| `domek serve pair` | a one-time pairing link (`?pair=…`, works once, 10 minutes) for the `tailscale serve` / Tailscale / `--host` addresses of this machine – printed only in a terminal |
| `domek serve devices` | list the paired devices (phones, browsers): id, remote/local, last seen, expiry |
| `domek serve revoke <id>` / `revoke all` | sign one device (or all, with pending pairing codes) out – its next request is refused; a running serve closes its open connections (live updates, terminals) within ~10 s and drops the Web Push subscriptions made from it |
| `domek serve rotate-token` | new token in `~/.domek/config.json`; every device is signed out, the old token stops working – also for a serve started with `--token` (it switches to the rotated one); open connections close within ~10 s |
| `domek serve --dir <path>` | only one project |

**Token.** Always required – also on `127.0.0.1`, because anything that can reach the port (every program on the
machine, a reverse proxy) could otherwise run commands as you. Generated on the first start and saved as
`serveToken` in `~/.domek/config.json` (mode 0600; if that file is not valid JSON, `domek serve` stops and asks
you to fix it instead of overwriting it). For `127.0.0.1` `domek serve` prints a link `http://127.0.0.1:<port>/?token=…`
(a browser on this machine – it signs in as local); for any other address (`--host 0.0.0.0`, a Tailscale IP) the link
carries a **single-use pairing code** (`?pair=…`, 10 minutes; a new one: `domek serve pair` or **Connect phone**)
instead, so the token never lands in a phone's history or travels over plain HTTP. Opening a link once
exchanges the token (or code) for a **device session** (its own random secret, stored only as a SHA-256 hash in
`~/.domek/serve-sessions.json`, mode 0600, valid 30 days) in an HttpOnly, SameSite=Strict cookie – `__Host-` and
`Secure` over HTTPS (`tailscale serve`) – and removes the token from the address. Without it the page asks for the
token (the form is sent with POST, so the token never lands in the address or the browser history). Scripts can send
`Authorization: Bearer <token>`. When the output is not a terminal (systemd/journald, a log
file) the token is not printed – run `domek serve --show-token` instead.

`--no-token` turns the token off for a server on `127.0.0.1` only. Then every local program and every user of the
machine can control domek.sh (and run Claude Code as you) – use it only on a single-user machine, and never put
a proxy in front of it.

**Tailscale.** Either `tailscale serve --bg 7788` (HTTPS on `https://<machine>.<tailnet>.ts.net/` inside your tailnet –
sign in with the token or scan **Connect phone** the first time), or `domek serve --host <the machine's 100.x address>`. Either way, everyone in your
tailnet who can reach the machine gets the login page; the token is what protects it.

**⚠ A paired device has full access to your account – like SSH.** A phone (or any browser) signed in with the token
or a pairing code can open a shell in the built-in terminal and run anything as the user that runs domek.sh: read
and change every file that user can, read `~/.domek/config.json` (with the token), start agents in any mode.
There are no access levels. Pair only your own devices, keep the server on a private network (Tailscale) or behind
HTTPS, and when a paired phone is lost or stolen run **`domek serve rotate-token`** (new token, every device
signed out, open connections cut within ~10 s) – `serve revoke <id>` alone is not enough, because a device with a
shell may have copied the token.

**Only on the computer itself.** The rules below protect against a mistaken tap and against changes that would keep
working after a phone is unpaired – they are **not a security boundary** (a paired device can do the same through the
terminal, see above). A phone paired by QR code (even when it later comes through an `ssh -L` tunnel) and
any browser coming through a proxy may use the app, but these need the computer that runs domek.sh (the desktop app, a browser there or the CLI):
approving a project's config, changing a project's command, choosing a permission mode with no checks
(`bypassPermissions`, Hermes chat `yolo`) – for a task, a new chat or continuing a session (a task already set to it
on the computer may be edited) –, updating the app
(and stopping an old server after it), stopping `domek serve`, installing or signing in an agent, turning on
`tailscale serve`, making a pairing code (a phone's **Connect phone** shows the addresses without one), the
paired-device list and revoking / rotating the token, adding, renaming and removing [other computers](#several-computers), the notification channels (ntfy server, Telegram bot and its
pairing – a phone sees them read-only, because they would keep working after the phone is unpaired) and opening files
in Finder. A phone may add a new project with the default command or a bare agent binary (`claude`, `hermes`, `agy`),
subscribe itself to Web Push (the subscription ends when the device is revoked) and take the **domek.sh was updated –
Restart** bar's restart when it brings the app back by itself (sessions sleep and wake); where that restart would stop
the server, the bar says to restart on the computer. A page may open at most 10 terminals a minute; at most 24 terminal
sessions run at once (`DOMEK_MAX_PTYS` changes that).

## On your phone (PWA over Tailscale)

The web UI installs as an app on a phone (a PWA: own icon, full screen, layout for narrow screens). Installing needs
HTTPS, which `tailscale serve` gives you – a plain `http://100.x.y.z:7788` works in the browser but cannot be installed.

1. On the machine: `domek serve` (it stays on `127.0.0.1:7788`), then
   `tailscale serve --bg 7788` (same as `tailscale serve --bg --https=443 http://127.0.0.1:7788`). The first time
   Tailscale asks you to enable HTTPS certificates for your tailnet (MagicDNS must be on). `tailscale serve status`
   shows the address, `tailscale serve --https=443 off` stops it. `--bg` keeps it across reboots.
2. On the phone (Tailscale app connected to the same tailnet): scan **Connect phone** in the app on the computer, or
   open the one-time link from `domek serve pair` (`https://<machine>.<tailnet>.ts.net/?pair=…`). Pasting the token
   (`domek serve --show-token`) on the sign-in page and tapping **Open** works too.
3. Install it: **iOS Safari** – Share → **Add to Home Screen**; **Android Chrome** – ⋮ → **Install app** (or
   **Add to Home screen**).
4. On iOS the installed app has its own cookies, so it asks for the token once more on the first start (on the
   computer the guide offers a single-use sign-in code to copy – it works in the same field; a phone makes no codes
   itself, so there it points to the token or to the computer's **Connect phone**); after that it stays signed in (the
   device session lasts 30 days).

**Connect phone (QR) in the app.** The **Connect phone** button (left column; also Settings → Phone & Remote Access)
reads `tailscale status --json` and `tailscale serve status --json` and puts the `tailscale serve` address that proxies
to this server's port (`https://<machine>.<tailnet>.ts.net/`, or `…:8443/` on another HTTPS port) first in the QR,
with a **single-use pairing code** (`?pair=…`, valid 10 minutes, consumed by the first scan) and the install marker –
the token itself never goes into the QR or a link. The phone gets its own device session (listed by
`domek serve devices`, revocable one by one). While the server listens on `127.0.0.1` (the default – the app and the daemon
start it like that) the QR never offers `http://<Tailscale or Wi-Fi IP>:<port>` – nothing answers there. Those
addresses appear only for a server started with `--host 0.0.0.0` or `--host <that IP>` – the Tailscale ones always
(the tailnet is encrypted), plain Wi-Fi ones only with `--allow-insecure-lan` / `"allowInsecureLan": true`. When there is no such address
yet, the dialog shows one step instead of a QR:

- **no Tailscale** – install it on the computer and the phone (tailscale.com/download), sign in with the same account,
  **Check again**;
- **Tailscale not connected** – open the Tailscale app and sign in, **Check again**;
- **Tailscale running** – **Turn on phone access** runs `tailscale serve --bg <port>` (the command is shown). If HTTPS
  port 443 already serves another local app, it uses the first free one of 8443, 10000, 4443, 9443
  (`tailscale serve --bg --https=8443 <port>`), so an existing share is never replaced. If Serve / HTTPS is still off
  for the tailnet, the dialog links to the Tailscale admin page that turns it on; then press **Turn on** again. The
  QR appears as soon as the address is there.

The button works only from the computer itself (a browser behind a proxy gets 403). The CLI is looked up on `PATH`,
then in `/Applications/Tailscale.app/Contents/MacOS/Tailscale`, `/usr/local/bin`, `/opt/homebrew/bin`;
`DOMEK_TAILSCALE_BIN` sets it explicitly (`none` = act as if Tailscale were not installed – used by the tests).

`tailscale serve` passes the browser's `Host` (`<machine>.<tailnet>.ts.net`) to `domek serve`, so the token and Origin
checks work unchanged (the live updates and the terminal use a WebSocket on `/ws`, which a standard reverse proxy
passes through). The app keeps only its static files (page, scripts, icons) in a cache; tasks, history and the
terminal always come live from the server – with no connection it shows an error instead of old data. Only the
manifest and the icons are served without the token (browsers fetch them without cookies); they contain no data.

**Sessions in the built-in terminal** (Open session, New session) have two views, switched in the
panel's header: **Terminal** (the real terminal) and **Messages** (only the conversation as chat bubbles, tool calls
folded – read from Claude Code's own transcript of that session; for Hermes, which keeps none the app can read, the
terminal's text without frames and colours). Both views are the same live session: what you send goes to the
terminal as text + Enter. Permission questions and menus show only in Terminal. A phone opens in Messages, the
desktop in Terminal; your last pick is remembered. On a phone or tablet the terminal scrolls with a finger (with
momentum; a full-screen app gets wheel events only if it asked for mouse input), tapping it does not bring up the
keyboard, and a bar above the keyboard has a text field (Enter / **Send**) and the keys Esc, Ctrl+C, Tab, ↑ ↓ ← →, ⏎.

**Going back on a phone.** Every full-screen view – run and session details, the chat, the terminal, dialogs, the
update popover – has **‹ Back** in its top left corner and closes with a swipe to the right from the left edge (run
details: from anywhere on them), with Android's / the browser's back and with Esc (not in the terminal, where Esc
goes to the program). Back on a terminal only hides it – the session keeps running (● live); the ■ button ends it.
A swipe to the right on the project page opens the project list.

**Switching sessions on a phone.** With two or more sessions in a project, the header of a session has **‹ 2/5 ›**:
the previous / next session of the same project, in the order of the project list (round the ends). Tap the number for
the list with each session's agent and state. An amber dot on it means another session of the project is waiting for
you. Drafts and the Terminal / Messages view stay with each session, and **‹ Back** goes to the project's Overview (from a
session opened in the Inbox: to the Inbox), not through every session. The Assistant's conversations work the same way within the Inbox.

**⚠ Terminal · shell from a phone = full access to this account.** The shell runs as the user that runs `domek serve`,
with everything that user can read, change or delete – anyone holding the token (or a phone with the token cookie)
has it. Keep the token private, serve it only on a private network (Tailscale) or behind HTTPS. A device is lost:
**`domek serve rotate-token`** (new token, every device signed out); an open page of that device is cut off within
~10 s – the terminals it had open keep running on the computer, detached. `domek serve revoke <id>` (ids from
`domek serve devices`) signs out one device you still trust (an old browser), but a shell on the lost one may have
read the token, so for a lost phone always `rotate-token`. A phone signed in before device sessions existed keeps the token itself in its cookie and is not
listed – only `rotate-token` signs it out. A terminal also keeps running after the page is closed until it ends,
you end it (with `terminalIdleMinutes` set it only sleeps after that long – any message wakes it).

## Several computers

One computer – the **main** one – can be paired with others that run domek.sh (a second Mac, a VPS). In the desktop app,
in a browser and on a phone you then work on any of them from the main one: a phone paired only with the main computer
reaches them all. The desktop app needs no `domek serve` on its own computer for this (more:
[Other computers in the app](desktop-app.md#other-computers)).

**Add one:**

1. On the other computer install domek.sh and keep it running (the app or `domek serve`; on a server: `--server`, see the top of this page).
2. Let it be reached over Tailscale: `tailscale serve --bg 7788`.
3. Run `domek serve pair` there and paste the `https://…/?pair=…` link under **Settings → Computers** on the main one.
   The link works once, for 10 minutes. The address must be `https://`; plain `http://` is accepted only for a
   Tailscale IPv4 address (100.64.0.0/10) and for this machine itself.

**Switch:** the computer's name at the top of the left column (on a phone: the Projects screen), or ⌘K → *Switch to …*. It is
there only when at least one computer was added. The page then shows that computer's projects, sessions, terminals, files
and agents.

**One Inbox for all.** Whichever computer you are on, the Inbox, ⌘D and the phone's *Inbox* list what waits for you on every
computer. An item of another one has that computer's name and one button, **Open on …**: it switches there and opens the
session, the approval or the run; you answer it there. The numbers (Inbox, tab title, app icon) count all of them, and the
switcher shows how many wait on each. A new item takes up to about 10 seconds to show.

- **A computer that is offline** has no rows and is not counted. Under the list it says how many things waited there and when
  that was last known. After it comes back its items return by themselves.
- **Not passed on:** the main computer shows what waits on the computers of *its* list; those do not hand on what they
  collected from others, so two computers may have each other on their lists.
- **Notifications** come from the main computer for all of them: the title starts with the computer's name (none = the main
  one) and a click leads there. More than one new item after a computer was away, or more than three at once, make one
  notification with their number; adding a computer makes none. If you also turned on Web Push on the other computer
  itself for the same phone, you get both – turn one off.
- **ntfy and Telegram** send only what waits on the computer they are set up on: their buttons answer there. Set them up on
  each computer that should send.

- **Which one you are on** is always said: the name at the top is highlighted, and on a phone it is above an open session too.
- **Each computer has its own** open tabs, unsent texts and offline copy on your device, also when both have a project in
  the same folder. Looks (theme, column widths, dictation language) are shared. Removing a computer deletes what was kept of it.
- **Always the main computer's:** the list of computers, app updates, Connect phone, Web Push, Learn, diagnostics and bug
  reports. An `#open/…` link without a computer leads to the main one; `#at/<computer>/open/…` leads to that
  computer, and to nothing when it is no longer on the list.
- **Only on the computer itself:** what a phone cannot do there, you cannot do from the main one either (approving a
  project, changing its command, Reveal in Finder, installing or signing in agents, notification channels).
- **Editing a file:** it is saved on the computer it was opened from. Switching with unsaved changes asks first; a computer
  with an older domek.sh shows its files read-only until you update it.
- **Creating, renaming, moving, deleting, uploading files** (Files panel): on the computer whose files you see, into its
  own Trash – the question names the computer. An older domek.sh there does not show these actions.
- **Folders in Terminal and Messages, Find by name** (Files panel): on the computer whose session you see. With an older
  domek.sh there a folder is plain text and the search field is not shown.
- **It went offline:** the page says which computer it is, shows what was last loaded and offers the way back.
- **An older domek.sh there:** what it cannot do says *Update “name”*. Update both to the same version.
- **How it works.** The page always comes from the main computer, which passes calls, files and terminals on with its own
  access. Pages and scripts of the other computer are never served, and its files open only as images, PDF or plain text;
  everything else is a download. Revoking a phone or `rotate-token` on the main computer also cuts its way to the others.

**⚠ Whoever has access to the main computer has access to every computer on its list.** That includes each phone paired
with the main one: it is full access to those accounts, like SSH (see *A paired device has full access* above), also
when that phone was never paired with them. Add only your own computers. A phone paired with the main computer is
lost → `domek serve rotate-token` on the main one **and** on every computer of its list.

- **What is stored.** The main computer keeps its access to the others in `~/.domek/computers.json` (mode 0600). It is
  never sent to a page or a phone and is left out of logs and bug reports. On the other computer it is one more paired
  device: `domek serve devices` lists it as `domek.sh-computer/…` with the main computer's name.
- **It does not run out.** A phone's session ends after 30 days; this one is extended about once a day while domek.sh
  runs on the main computer (30 days apart from each other still end it). `domek serve revoke <id>` or `rotate-token` on
  the other computer ends it at once and it cannot come back by itself: the list says **Access ended**. A new link brings
  the same entry back.
- **States.** Online; Offline (asleep, no Tailscale, domek.sh not running there); Access ended; and a note when the two
  run different versions. A domek.sh too old to extend the access works for 30 days – update it before that.
- **Remove** deletes the access here and signs the main computer out over there. When the other computer does not answer,
  its entry stays there until it expires – end it with `domek serve devices` and `domek serve revoke <id>` on it.
- **Only on the main computer** (the app, or a browser there): adding, renaming and removing. A phone sees the list.
  To the other computer the main one is a remote device, so what is allowed *only on the computer itself* stays so.

## Notifications

Everything about how a waiting agent (an approval, a question, a request for input) reaches you is in one place:
**Settings → Notifications**. The standard channels need no account and no extra app:

- **On this device** – a system notification when an agent waits for you, not while you are looking at that session
  (the desktop app's own notifications; in a browser the switch asks for the site's permission). A subtle sound chime
  can go with it (**Test** plays it).
- **Push on this device (Web Push)** – in the PWA on a phone (or an installed browser app): the same requests reach the
  device even when domek.sh is closed; a tap opens that session. Needs the https address of `tailscale serve`
  (browsers allow push only there); on iPhone / iPad add domek.sh to the Home Screen first and turn it on from there
  (iOS 16.4+). Not sent while domek.sh is open and focused on that device. **Send test** checks it. The keys and the
  devices' subscriptions stay on this computer (`webpush.json` in the domek.sh data folder) – messages go straight to
  the browser's push service (Apple / Google / Mozilla), no domek.sh server in between. Revoking a device drops its
  subscriptions.
- **Notch** (desktop app on a Mac) – the pill at the camera with working / waiting / done sessions of every agent;
  see [Notch](desktop-app.md#notch-macos).

**More channels** (folded, optional) holds ntfy and Telegram – for a phone without the Home Screen app, or if you
live in Telegram. Both send every new Inbox request with Approve / Deny and option buttons and need `domek serve`
running (the app and the daemon keep one). Set them on the computer that runs domek.sh: from a paired phone they are
read-only.

### ntfy (optional)

Settings → Notifications → More channels → **Push to phone (ntfy)** sends every new Inbox request (an approval, a question, an
automation's question) as a notification of the free [ntfy](https://ntfy.sh) app (iPhone / Android) – while
`domek serve` runs, even with no page open. Set the server (`https://ntfy.sh` or your own), a topic (a random one is
suggested – it works like a password: subscribe to it in the ntfy app), an optional access token for a server with
login, and the **address of this server** the phone can reach (e.g. its Tailscale address; the list offers the pairing
addresses). Then an approval gets **Approve / Deny** buttons and a question with up to 3 options a button per option;
a tap POSTs to `domek serve` at `/ntfy/act/<token>` – a random token of that one request, valid once for 30 minutes
(a restart of serve drops them; open the app instead). Tapping the notification opens that window in the PWA. The text
is short: the tool and the start of its command without `VAR=…` values or things that look like keys. **Send test**
sends a test push with a *Test button* – Settings shows when it reached domek.sh. Saved under `ntfy` in
`~/.domek/config.json` (not in a project's `domek.json`).

**Security of ntfy.** Treat the topic as a password: anyone who knows it receives the notifications – and with them
the Approve / Deny links, so they can **approve or deny your requests** while a link is valid. Keep the random topic,
do not post it anywhere, and on a public server prefer one with login (the access token). The operator of the ntfy
server (ntfy.sh, or whoever runs yours) sees every message, including those links and the short text of the request;
for full control run your own ntfy server.

### Telegram (optional)

Settings → Notifications → More channels → **Telegram** sends every new Inbox request to your own Telegram bot. Create one with
@BotFather (`/newbot`) and paste its token (checked with Telegram, kept in `~/.domek/config.json` – the page only
shows the bot's name). Press **Pair** and send `/start <code>` to the bot (or open the link and tap Start) in a private
chat within 10 minutes; from then on only that Telegram account can answer – taps and replies of anyone else are
refused. An approval arrives with **Approve / Deny**, a single question with a button per option; reply to a question's
message (or to a session that asks something, or an automation's text request) to answer it with text. After an answer
the message is edited ("✓ Approved from Telegram"). With the address of this server set, the message also has **Open in
domek.sh**. `domek serve` (the app starts it) receives the taps by long polling – no webhook and no public address.
**Unpair** forgets the account; **Send test** sends a test message. Only one `domek serve` should run per bot.

## One session on the Mac and the phone (`domek claude`)

A Claude Code session started in Terminal.app / iTerm with plain `claude` belongs to that terminal – the phone can read
its transcript but cannot type into it. Start it through domek.sh instead and it is one live session on both screens:

```
domek serve            # usually not needed: the daemon and the desktop app keep one running (autoServe, below)
cd ~/my-project
domek claude                # any claude arguments work: domek claude --model opus, domek claude --resume <id>, domek claude -c
```

- The session runs in `domek serve` (a PTY, like the built-in terminal); this terminal is attached to it like
  `tmux attach` – the output 1:1, every key goes to Claude (Ctrl-C too), the window size follows. On the phone it is in
  **Active** as a live terminal (● live); open it and type – the text shows in both places at once. The window size is
  the one of the screen that typed last (the other one sees the screen re-wrapped until it types).
- **Ctrl-\ detaches** (as in `dtach`): the session keeps running. `domek attach` lists the live sessions, `domek attach 1` (or
  an id) attaches again and shows what was printed meanwhile. When Claude exits, the attached terminal exits too.
- `domek hermes [args]` and `domek shell` do the same for Hermes Agent and a login shell. `domek hermes subagents` is unchanged.
- A folder that is not a domek.sh project yet is added (like **Add folder** in the app: an empty `domek.json` when it has
  none); the session lands in the project's history like **New session**, with its summary when it ends.
- While a terminal is attached the session never sleeps; once nothing is attached, `terminalIdleMinutes` (when set) applies as
  for every terminal (it sleeps and wakes again when opened). Stopping `domek serve` puts its sessions to sleep.
- How it is found: `domek serve` listens on a local socket (`~/.domek/serve.sock`, mode 0600, and
  `~/.domek/serve.json` with its pid and port) – only your user can connect, no token and no extra TCP port. Starting a
  session with any folder and any arguments is accepted only on that socket, never over the network. With several
  `domek serve` at once the first one hosts the shared sessions. No server running → `domek claude` says so and exits.
- The desktop app joins in too: while a `domek serve` hosts the shared sessions, its New session / Continue terminals
  open there (and the `domek claude` sessions show among its live sessions, under their project), so the app, the phone and `domek attach` see the
  same session. Closing the app leaves them running. Without a serve the app keeps its own terminals, as before.
- **Plain `claude` → `domek claude` (optional):** under a session started with plain `claude` the app offers once the
  line `alias claude='domek claude'` to copy into your shell's startup file (`~/.zshrc`). Nothing is changed for you;
  × hides the offer for good. With it every new `claude` in a terminal is a shared session – it needs a running
  `domek serve`, and `command claude` still starts plain Claude Code (also for `claude -p`, `claude mcp …`).
- **Continue (phone):** the phone's start screen and its Projects screen begin with **Continue: <the last session>** –
  the newest Claude / Hermes session (an asleep one too: it wakes with `--resume` behind the same window), or the
  newest ended one (its entry, with Continue).
- **Keep the computer awake:** while the computer that runs domek.sh sleeps, the phone cannot connect. Settings →
  Phone & Remote says where to change it (on a Mac: System Settings → Battery / Energy → Options, or `caffeinate -is`
  for a while); domek.sh never changes system settings.
- **A serve is always there (039):** the background daemon (also under launchd) and the desktop app start
  `domek serve --host 127.0.0.1 --port <servePort>` in the background when no serve hosts the shared sessions yet –
  token required as always, nothing new on the network (reach it from the phone with `tailscale serve --bg <port>`).
  A serve you started yourself is never doubled; the daemon checks again every minute (less often while the port is
  taken). Log: `~/.domek/serve.log`. An update stops the daemon and this background serve (they run the old code,
  its live sessions end – Continue from the history) – the next `domek` / app start brings both back.
  `domek daemon stop` and `domek launchd uninstall` stop it too. Off: `"autoServe": false` (or `"autoDaemon": false`)
  in `~/.domek/config.json`. Set `servePort` to the port your phone uses (e.g. the one behind `tailscale serve`),
  else the phone and the Mac talk to different servers.
- **New session = one item per agent:** Claude, Hermes or Shell open the live session (one PTY) with the
  **Terminal | Messages** switch – the Mac starts in Terminal, the phone in Messages, then the view you picked last.
  Messages has **Stop** while Claude works (Esc to claude). The old chat (`claude -p` per message) is no longer offered;
  a server without the built-in terminal (no `node-pty`) says so in New session instead of starting a chat.
  One engine at a time per session: a chat message on a session that is live in a terminal is refused (continue in the
  terminal), a terminal on a session whose chat is answering is refused, and opening the same session again attaches
  to its open terminal instead of starting a second claude. An ended chat from the history opens as its entry; **Continue**
  there resumes the same conversation in a live session.

**Files and Changes = the token reads your project files.** The Files / Changes panel lists the folders of a registered
project, previews its files and shows `git status` / `git diff` – so anyone with the token (or a phone with the cookie)
can read every file in your projects, including untracked ones like `.env` – and **change them**, behind the token and
the origin check like every other action:

- `POST /api/writeFile` – an existing text file: never a binary or a file over 512 KB, refused when the file changed on
  disk since it was read;
- `POST /api/newFile`, `newFolder`, `moveEntry` (rename and move) and `POST /files/project?dir=&folder=&name=` (upload,
  25 MB per file; `&both=1` = under a free name) – never over something that is there, also when it appears at the same moment;
- `POST /api/deleteEntry` – to the Trash of the computer with the files (macOS: the system's own call; Linux: `gio trash`
  when installed). Without a Trash nothing is deleted unless the request says `permanent`, after its own question in the app.
  `entryInfo` says beforehand what would go. `DOMEK_TRASH_CMD` = a program to call with the path instead (`none` = no Trash).

`POST /api/searchFiles` finds files and folders of a registered project by name: names and paths only, never content, at most
200 of them; links are not followed, `node_modules` and `.git` are left out. The check of a path in Messages or a terminal
(`POST /api/linkedFile`) also says in which registered project a folder is and where; a folder outside of them is never
listed or sent.

All of it only inside a registered project, never `.git`, domek.sh's data folder, the project folder itself or another
registered project inside it; a symlink is changed itself, not what it points to. Everything else here only reads. Paths are resolved with
realpath and must stay inside the project folder (`..`, absolute paths and symlinks pointing outside are refused;
`.git` is never listed or read), only regular files are opened, a preview is at most 1 MB and a download at most
50 MB, and git runs without changing the repo (no index refresh, no external diff programs). Only raster images and
PDF are shown inline (`GET /files/raw`, behind the token); SVG, HTML and everything else are sent as downloads, never
rendered by the page. A PDF opens in its own browser tab (never in a frame – `X-Frame-Options: DENY` stays); only that
response goes without the page's Content-Security-Policy, because Chrome's PDF viewer does not render under it.
The same token may also **upload** chat attachments (`POST /files/upload`, 25 MB per file), only into
`.domek/uploads/<chat>/` of a registered project and an existing chat.

**"Add folder" search = the token sees folder names in your home folder.** The search in the Add folder dialog
(`src/dirsearch.js`) lists and searches folder **names** inside `$HOME` only – no files, no file contents, just a few
flags per folder (looks like a project: has `.git`, `package.json`, `CLAUDE.md` or `domek.json`; already added).
Paths are resolved with realpath and must stay inside `$HOME` (`/etc`, `..` and symlinks pointing outside are refused
and never looked into); hidden folders only show up when the typed name starts with `.`. Typing a path (`~/…`, `/…`)
lists that folder's subfolders; any other text searches an in-memory index of `$HOME` built in the background (depth
4, at most 20 000 folders / 10 s, refreshed lazily after 5 minutes; skips hidden folders, `node_modules`, `Library`,
`Applications`, `Pictures`, `Movies`, `Music`, `dist`, `build`, `out`, `target`, `vendor`, `Pods`, `DerivedData`,
`venv`, `__pycache__`, `coverage`, `tmp`, `temp`), plus Spotlight (`CLAUDE.md` / `domek.json`, macOS) for projects
deeper down – off together with discovery (`"spotlight": false`, `DOMEK_NO_DISCOVERY`).

**Reverse proxy (nginx, Caddy…).** Keep `domek serve` on `127.0.0.1` and proxy to it; the token still applies to
every request (the proxy rewriting `Host` to `127.0.0.1` does not bypass it). Pass WebSocket upgrades for `/ws`, and
serve it over HTTPS:

```nginx
location / {
  proxy_pass http://127.0.0.1:7788;
  proxy_http_version 1.1;
  proxy_set_header Upgrade $http_upgrade;
  proxy_set_header Connection "upgrade";
  proxy_set_header Host $http_host;   # the browser's host:port – POST and the WebSocket compare it with Origin
}
```

**Terminal.** The built-in terminal needs `node-pty` and `xterm`, installed as optional dependencies. On macOS and
Windows node-pty ships prebuilt binaries; on Linux npm compiles it (needs `python3`, `make`, `g++`:
`apt install -y build-essential python3`, then run the installer again). If that fails, everything except the
terminal still works – the installer prints one line about it (details in `~/.domek/install.log`) and the UI
says why. Sessions end when the page is closed.
