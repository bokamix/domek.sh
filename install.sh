#!/usr/bin/env bash
# domek.sh installer – works on a bare server too (only curl or wget, tar and bash are needed)
#
#   curl -fsSL https://domek.sh | bash
#   curl -fsSL https://domek.sh | bash -s -- --server
#
# On a Mac (and on Linux with a screen) it installs the desktop app too, adds "domek.sh" to ~/Applications (macOS –
# Spotlight, Launchpad, the Dock) and opens the app at the end, where a short first-run guide takes over.
#
# What it does when something is missing:
#   - no Node.js 18+ (or no npm)  → downloads the official Node.js LTS build from nodejs.org, checks its SHA-256 and
#                                   keeps it in ~/.domek/node (no root, no apt); `domek` then runs on it
#   - no `claude`                 → runs the official Claude Code installer (https://claude.ai/install.sh)
#
# Where the code comes from:
#   - npm (once the domek.sh package is published from bokamix/domek.sh): `npm install -g` into ~/.domek/npm – no sudo,
#     the same place `domek update` installs new versions to
#   - otherwise the newest release vX.Y.Z of bokamix/domek.sh (GitHub Releases): always its domek.sh-X.Y.Z.tar.gz,
#     checked against the SHA256SUMS of the release (no git needed; a mismatch stops the install). Earlier git
#     installs of the public repo migrate to the release archive automatically (unless they have local changes
#     outside lockfiles). `domek update` follows the releases the same way.
#   - git / a branch only when you ask for it: DOMEK_INSTALL_METHOD=git, DOMEK_REPO / DOMEK_REF / DOMEK_TARBALL set,
#     a local checkout (bash ./install.sh), or an earlier git install cloned from another repo
#
# Options (environment variables):
#   DOMEK_INSTALL_METHOD  npm | archive | git | auto  (default: auto – npm once published, else release archive)
#   DOMEK_NPM_SPEC  what npm installs               (default: domek.sh; a version, tag or .tgz file works too)
#   DOMEK_UPDATE_CHANNEL  stable | beta            (default: stable – the newest release; beta: pre-releases too)
#   DOMEK_RELEASES_URL    the releases list         (default: the GitHub API of bokamix/domek.sh; a mirror / tests)
#   DOMEK_REPO      git URL to install from        (default: https://github.com/bokamix/domek.sh.git; set = a branch)
#   DOMEK_REF       branch or tag                   (default: the newest release; set = that ref, no release)
#   DOMEK_TARBALL_SHA256  expected SHA-256 of DOMEK_TARBALL (releases bring their own SHA256SUMS)
#   DOMEK_DIR       where the app is kept           (default: ~/.domek/app)
#   DOMEK_BIN_DIR   where the `domek` command goes    (default: /usr/local/bin as root, otherwise ~/.local/bin)
#   DOMEK_HOME      domek.sh data folder        (default: ~/.domek; the downloaded Node.js goes to its node/)
#   DOMEK_TARBALL   install from this .tar.gz (URL or local file) instead of git
#   DOMEK_APPS_DIR  where the macOS launcher "domek.app" goes (default: ~/Applications)
#   DOMEK_NO_SKILL=1   don't install the Claude Code skill
#   DOMEK_NO_CLAUDE=1  don't install Claude Code when it is missing
#   DOMEK_DESKTOP=0    don't install the desktop app (Electron, ~100 MB) – same as --no-app; =1 installs it even
#                         where it is off by default (Linux without a screen, --server)
#   DOMEK_NO_OPEN=1    don't open the app at the end
#   DOMEK_VERBOSE=1    same as --verbose
#   DOMEK_SERVER=1     same as --server
#   DOMEK_UPDATES=auto|manual   updates installed automatically (when nothing runs) or by hand – same as
#                         --auto-updates / --manual-updates; without it the installer asks when run in a terminal
#                         (bash install.sh), and `curl … | bash` leaves the question to the app's first start
#   NO_COLOR=1            no colors (they are off anyway when the output is not a terminal)
#
# An install from before the public release (older names) is upgraded in place: its data folder moves to ~/.domek
# (a symlink stays), its old commands stay as aliases and its old launcher is replaced by "domek.app".
#
#   … | bash -s -- --server      also runs `domek serve` (the UI in a browser) as a systemd service and prints the link
#                                (no desktop app, nothing is opened)
#   … | bash -s -- --no-app      without the desktop app
#   … | bash -s -- --verbose     show every detail (npm output too); otherwise the details go to ~/.domek/install.log
#   … | bash -s -- --uninstall   stops the background daemon, removes the systemd service / launchd agent, the app,
#                                the launcher, the command and the downloaded Node.js (keeps your domek.json files,
#                                ~/.domek/projects.json and history)
#
# Run from inside a checkout (bash ./install.sh) to install that local copy instead of downloading.
set -euo pipefail

# Everything is inside main() so bash reads the whole script before running anything (safe with `… | bash`).
main() {

SERVER="${DOMEK_SERVER:-${ZENOBLUE_SERVER:-${ZENOBOT_SERVER:-${CCS_SERVER:-}}}}"
UNINSTALL=""
NO_APP=""
VERBOSE=""
UPD_ARG=""
BAD_ARG=""
for arg in "$@"; do
  case "$arg" in
    --server) SERVER=1 ;;
    --uninstall) UNINSTALL=1 ;;
    --no-app) NO_APP=1 ;;
    --verbose|-v) VERBOSE=1 ;;
    --auto-updates) UPD_ARG=auto ;;
    --manual-updates) UPD_ARG=manual ;;
    *) BAD_ARG="$arg" ;;
  esac
done

# DOMEK_* settings; the old ZENOBLUE_* (Zeno Blue), ZENOBOT_* (Zeno Bot) and CCS_* (cc-scheduler) names still work
for v in REPO REF DIR BIN_DIR HOME TARBALL TARBALL_SHA256 RELEASES_URL UPDATE_CHANNEL INSTALL_METHOD NPM_SPEC NO_SKILL NO_CLAUDE DESKTOP SERVER LAUNCH_AGENTS_DIR SKILLS_DIR NO_LAUNCHCTL SYSTEMD_DIR NO_SYSTEMCTL NODE_MIRROR NODE_VERSION APPS_DIR NO_OPEN VERBOSE; do
  n="DOMEK_$v"
  for o in "ZENOBLUE_$v" "ZENOBOT_$v" "CCS_$v"; do
    if [ -z "${!n:-}" ] && [ -n "${!o:-}" ]; then export "$n=${!o}"; fi
  done
done
if [ -z "$SERVER" ] && [ -n "${DOMEK_SERVER:-}" ]; then SERVER=1; fi
if [ -n "${DOMEK_VERBOSE:-}" ] && [ "${DOMEK_VERBOSE}" != 0 ]; then VERBOSE=1; fi

# --- how it looks: colors and a spinner only on a terminal (not in CI, not with NO_COLOR) ---
TTY=""
if [ -t 1 ] && [ "${TERM:-}" != dumb ]; then TTY=1; fi
if [ -n "$TTY" ] && [ -z "${NO_COLOR:-}" ]; then
  B=$'\033[1m'; D=$'\033[2m'; G=$'\033[32m'; Y=$'\033[33m'; R=$'\033[31m'; A=$'\033[38;5;33m'; N=$'\033[0m'
else
  B= D= G= Y= R= A= N=
fi
SPIN=""
if [ -n "$TTY" ] && [ -z "$VERBOSE" ]; then SPIN=1; fi
FRAMES=(⠋ ⠙ ⠹ ⠸ ⠼ ⠴ ⠦ ⠧ ⠇ ⠏)
LOG=""
STEP_I=0
STEP_N=0
STEP_T=""
IN_STEP=""
SPIN_PID=""
WARNS=""

say()    { printf '%s\n' "$*"; }
log()    { if [ -n "$LOG" ]; then printf '%s\n' "$*" >>"$LOG" 2>/dev/null || true; fi; }
# a detail: always in the log, on screen only with --verbose
detail() { log "  $*"; if [ -n "$VERBOSE" ]; then printf '      %s%s%s\n' "$D" "$*" "$N"; fi; }
ok()     { if [ -n "$IN_STEP" ]; then detail "$*"; else printf '  %s✓%s %s\n' "$G" "$N" "$*"; fi; }
# a warning inside a step is shown under the step's result line
warn()   { log "warning: $*"; if [ -n "$IN_STEP" ]; then WARNS="${WARNS}$*"$'\n'; else printf '  %s!%s %s\n' "$Y" "$N" "$*"; fi; }
num()    { printf '%s[%d/%d]%s' "$D" "$STEP_I" "$STEP_N" "$N"; }
spin_stop() {
  if [ -n "$SPIN_PID" ]; then
    kill "$SPIN_PID" 2>/dev/null || true
    wait "$SPIN_PID" 2>/dev/null || true
    SPIN_PID=""
    printf '\r\033[K\033[?25h'
  fi
}
spin_start() {
  [ -n "$SPIN" ] || return 0
  printf '\033[?25l'
  (
    trap 'exit 0' TERM
    i=0
    while :; do
      printf '\r\033[K  %s%s%s %s' "$A" "${FRAMES[$i]}" "$N" "$1"
      i=$(( (i + 1) % ${#FRAMES[@]} ))
      sleep 0.1
    done
  ) &
  SPIN_PID=$!
}
# step "What is happening" … done_step "What happened"
step() {
  STEP_I=$((STEP_I + 1)); STEP_T="$1"; IN_STEP=1; WARNS=""
  log ""; log "== [$STEP_I/$STEP_N] $1"
  if [ -n "$SPIN" ]; then spin_start "$(num) $1 …"
  elif [ -n "$VERBOSE" ]; then printf '  %s %s …\n' "$(num)" "$1"; fi
}
done_step() {
  spin_stop
  local mark="${G}✓${N}" w
  if [ -n "$WARNS" ]; then mark="${Y}!${N}"; fi
  printf '  %s %s %s\n' "$mark" "$(num)" "$1"
  log "-> $1"
  while IFS= read -r w; do
    if [ -n "$w" ]; then printf '        %s%s%s\n' "$Y" "$w" "$N"; fi
  done <<EOF
$WARNS
EOF
  IN_STEP=""; WARNS=""
}
die() {
  spin_stop
  log "error: $*"
  if [ -n "$IN_STEP" ]; then
    printf '  %s✗%s %s %s\n' "$R" "$N" "$(num)" "$STEP_T" >&2
    printf '      %s\n' "$*" >&2
    if [ -n "$LOG" ] && [ -s "$LOG" ]; then printf '      %sFull log: %s%s\n' "$D" "$LOG" "$N" >&2; fi
  else
    printf '  %s✗%s %s\n' "$R" "$N" "$*" >&2
  fi
  exit 1
}
# a command whose output only matters when something goes wrong: into the log (and on screen with --verbose)
run_log() {
  if [ -n "$VERBOSE" ]; then "$@" </dev/null 2>&1 | tee -a "$LOG"; else "$@" >>"$LOG" 2>&1 </dev/null; fi
}
TMPD=""
cleanup() { spin_stop; if [ -n "$TMPD" ]; then rm -rf "$TMPD"; fi; }
trap cleanup EXIT
trap 'cleanup; printf "\n"; exit 130' INT TERM

if [ -n "$BAD_ARG" ]; then die "unknown option: $BAD_ARG (use --server, --no-app, --auto-updates, --manual-updates, --verbose or --uninstall)"; fi

IS_ROOT=""
if [ "$(id -u)" = 0 ]; then IS_ROOT=1; fi
SCTL_USER="--user "; if [ -n "$IS_ROOT" ]; then SCTL_USER=""; fi
REPO="${DOMEK_REPO:-https://github.com/bokamix/domek.sh.git}"
REF="${DOMEK_REF:-main}"
APP_DIR="${DOMEK_DIR:-$HOME/.domek/app}"
if [ -n "$IS_ROOT" ]; then BIN_DIR="${DOMEK_BIN_DIR:-/usr/local/bin}"; else BIN_DIR="${DOMEK_BIN_DIR:-$HOME/.local/bin}"; fi
DATA_HOME="${DOMEK_HOME:-$HOME/.domek}"
NODE_DIR="$DATA_HOME/node"
NPM_PREFIX="$DATA_HOME/npm"   # npm install -g --prefix here (src/update.js derives the same prefix from the app folder)
NPM_APP="$NPM_PREFIX/lib/node_modules/domek.sh"   # the npm package is domek.sh (the command: domek)
OLD_NPM_APPS="$NPM_PREFIX/lib/node_modules/domek $NPM_PREFIX/lib/node_modules/zenoblue $NPM_PREFIX/lib/node_modules/zenobot"   # the package names before the renames
LAUNCH_AGENTS="${DOMEK_LAUNCH_AGENTS_DIR:-$HOME/Library/LaunchAgents}"
LABEL="sh.domek.daemon"
OLD_LABELS="com.zenoblue.daemon com.zenobot.daemon com.cc-scheduler.daemon"   # from before the renames (Zeno Blue, Zeno Bot, cc-scheduler)
UNIT="domek.service"
OLD_UNITS="zenoblue.service zenobot.service cc-scheduler.service"
if [ -n "$IS_ROOT" ]; then UNIT_DIR="${DOMEK_SYSTEMD_DIR:-/etc/systemd/system}"; else UNIT_DIR="${DOMEK_SYSTEMD_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user}"; fi
PORT=7788
OS="$(uname -s)"
# macOS launcher: a tiny app bundle that runs `domek app` (Spotlight, Launchpad, the Dock – no terminal)
LAUNCHER="${DOMEK_APPS_DIR:-$HOME/Applications}/domek.app"
LAUNCHER_ID="sh.domek.launcher"
# the launcher of the Zeno Blue era (renamed to domek.sh) – replaced by the new one, removed by --uninstall
OLD_LAUNCHER="${DOMEK_APPS_DIR:-$HOME/Applications}/Zeno Blue.app"
OLD_LAUNCHER_ID="com.zenoblue.launcher"
our_launcher() { [ -f "$LAUNCHER/Contents/Info.plist" ] && grep -q "$LAUNCHER_ID" "$LAUNCHER/Contents/Info.plist"; }
our_old_launcher() { [ -f "$OLD_LAUNCHER/Contents/Info.plist" ] && grep -q "$OLD_LAUNCHER_ID" "$OLD_LAUNCHER/Contents/Info.plist"; }

# systemctl for our unit: the system manager as root, the user manager otherwise (DOMEK_NO_SYSTEMCTL: tests)
have_systemd() { [ -z "${DOMEK_NO_SYSTEMCTL:-}" ] && [ -d /run/systemd/system ] && command -v systemctl >/dev/null 2>&1; }
sctl() {
  [ -z "${DOMEK_NO_SYSTEMCTL:-}" ] && command -v systemctl >/dev/null 2>&1 || return 1
  if [ -n "$IS_ROOT" ]; then systemctl "$@"; else systemctl --user "$@"; fi
}
# is this pid a domek process? (pids get reused; minimal containers have no `ps`)
is_ccs_pid() {
  local cmd=""
  if [ -r "/proc/$1/cmdline" ]; then cmd="$(tr '\0' ' ' < "/proc/$1/cmdline" 2>/dev/null || true)"
  else cmd="$(ps -o command= -p "$1" 2>/dev/null || true)"; fi
  # domek only as our script / command / data folder (as PROCESS_RE in src/brand.js) – not any path with "domek" in it
  case "$cmd" in */domek.js*|*/domek\ *|*/domek|domek\ *|*/.domek/*|*zenoblue*|*zenobot*|*/zb\ *|*/zb|*ccs*|*cc-scheduler*) return 0 ;; esac
  return 1
}

if [ -n "$UNINSTALL" ]; then
  # an older install whose data folder was never moved (no ~/.domek yet): uninstall that one
  if [ -z "${DOMEK_HOME:-}" ] && [ ! -e "$DATA_HOME" ]; then
    for d in "$HOME/.zenoblue" "$HOME/.zenobot" "$HOME/.cc-scheduler"; do
      if [ -d "$d" ] && [ ! -L "$d" ]; then
        DATA_HOME="$d"; NODE_DIR="$d/node"; NPM_PREFIX="$d/npm"; NPM_APP="$NPM_PREFIX/lib/node_modules/domek.sh"
        OLD_NPM_APPS="$NPM_PREFIX/lib/node_modules/domek $NPM_PREFIX/lib/node_modules/zenoblue $NPM_PREFIX/lib/node_modules/zenobot"
        if [ -z "${DOMEK_DIR:-}" ]; then APP_DIR="$d/app"; fi
        break
      fi
    done
  fi
  say ""
  say "  ${A}${B}domek.sh${N} ${D}– uninstall${N}"
  say ""
  # systemd service (domek serve) – also the one from before the rename
  for u in "$UNIT" $OLD_UNITS; do
    if [ -f "$UNIT_DIR/$u" ]; then
      sctl disable --now "$u" >/dev/null 2>&1 || true
      rm -f "$UNIT_DIR/$u"
      sctl daemon-reload >/dev/null 2>&1 || true
      ok "systemd service $u removed"
    fi
  done
  # launchd agent (macOS): unload it first, otherwise launchd restarts the daemon we are about to stop
  for l in "$LABEL" $OLD_LABELS; do
    if [ -f "$LAUNCH_AGENTS/$l.plist" ]; then
      if [ -z "${DOMEK_NO_LAUNCHCTL:-}" ] && command -v launchctl >/dev/null 2>&1; then
        launchctl bootout "gui/$(id -u)" "$LAUNCH_AGENTS/$l.plist" >/dev/null 2>&1 || true
      fi
      rm -f "$LAUNCH_AGENTS/$l.plist"
      ok "launchd agent $l removed"
    fi
  done
  # background daemon – only if the pid really is domek
  if [ -f "$DATA_HOME/daemon.pid" ]; then
    PID="$(cat "$DATA_HOME/daemon.pid" 2>/dev/null || true)"
    if [ -n "$PID" ] && is_ccs_pid "$PID"; then
      kill "$PID" 2>/dev/null || true
      ok "background daemon stopped (pid $PID)"
    fi
    rm -f "$DATA_HOME/daemon.pid"
  fi
  # the launcher – only the one this installer made
  if our_launcher; then rm -rf "$LAUNCHER"; ok "domek.app removed from $(dirname "$LAUNCHER")"; fi
  if our_old_launcher; then rm -rf "$OLD_LAUNCHER"; ok "Zeno Blue.app removed from $(dirname "$OLD_LAUNCHER")"; fi
  rm -f "$BIN_DIR/domek" "$BIN_DIR/zb" "$BIN_DIR/zenoblue" "$BIN_DIR/zenobot" "$BIN_DIR/ccs" "$BIN_DIR/cc-scheduler"
  # the root convenience link to claude made by this installer (Claude Code itself stays in ~/.local/bin)
  if [ -n "$IS_ROOT" ] && [ -L "$BIN_DIR/claude" ] && [ "$(readlink "$BIN_DIR/claude")" = "$HOME/.local/bin/claude" ]; then rm -f "$BIN_DIR/claude"; fi
  if [ -d "$APP_DIR" ]; then rm -rf "$APP_DIR"; fi
  NPM_FOUND=""
  for a in "$NPM_APP" $OLD_NPM_APPS; do if [ -d "$a" ]; then NPM_FOUND=1; fi; done
  if [ -n "$NPM_FOUND" ]; then rm -rf "$NPM_PREFIX"; ok "npm install in $NPM_PREFIX removed"; fi
  if [ -d "$NODE_DIR" ]; then rm -rf "$NODE_DIR"; ok "downloaded Node.js removed"; fi
  SK="${DOMEK_SKILLS_DIR:-${CLAUDE_CONFIG_DIR:-$HOME/.claude}/skills}"
  rm -rf "$SK/domek" "$SK/zenoblue" "$SK/zenobot" "$SK/cc-scheduler"
  ok "domek.sh removed (your domek.json files, $DATA_HOME (projects.json, history) and ${DATA_HOME}-outbox are kept)"
  exit 0
fi

# --- the desktop app: on by default on a Mac and on Linux with a screen; not with --server ---
DESKTOP="${DOMEK_DESKTOP:-}"
if [ -n "$NO_APP" ]; then DESKTOP=0; fi
case "$DESKTOP" in
  0|no|false|off) DESKTOP="" ;;
  "")
    if [ -z "$SERVER" ] && { [ "$OS" = Darwin ] || [ -n "${DISPLAY:-}${WAYLAND_DISPLAY:-}" ]; }; then DESKTOP=auto; fi ;;
  *) DESKTOP=1 ;;
esac
STEP_N=5
if [ -n "$DESKTOP" ]; then STEP_N=$((STEP_N + 1)); fi
if [ -n "$SERVER" ]; then STEP_N=$((STEP_N + 1)); fi

if [ -n "$TTY" ]; then
  say ""
  say "  ${A}${B}◆ domek.sh${N}"
  say "    ${D}A home for your AI agents${N}"
  say ""
else
  say "domek.sh installer"
fi

# renamed three times (cc-scheduler → Zeno Bot → Zeno Blue → domek.sh): move the newest old data folder (~/.zenoblue,
# else ~/.zenobot, else ~/.cc-scheduler – data, and the app installed there) to ~/.domek once and leave a symlink in the
# old place; an old name that was a symlink to it is pointed at ~/.domek too – the same move the app itself does on its
# first start (src/migrate.js; it moves ~/.zenoblue-outbox → ~/.domek-outbox as well)
MOVED=""
OLD_HOME=""
for d in "$HOME/.zenoblue" "$HOME/.zenobot" "$HOME/.cc-scheduler"; do
  if [ -d "$d" ] && [ ! -L "$d" ]; then OLD_HOME="$d"; break; fi
done
if [ -z "${DOMEK_HOME:-}" ] && [ -n "$OLD_HOME" ] && [ ! -e "$DATA_HOME" ] && [ ! -L "$DATA_HOME" ]; then
  if [ -f "$OLD_HOME/daemon.pid" ]; then
    OLD_PID="$(cat "$OLD_HOME/daemon.pid" 2>/dev/null || true)"
    if [ -n "$OLD_PID" ] && is_ccs_pid "$OLD_PID"; then kill "$OLD_PID" 2>/dev/null || true; sleep 1; fi
  fi
  if mv "$OLD_HOME" "$DATA_HOME" && ln -s .domek "$OLD_HOME"; then
    MOVED="$OLD_HOME"
    for d in "$HOME/.zenoblue" "$HOME/.zenobot" "$HOME/.cc-scheduler"; do
      if [ -L "$d" ] && [ "$(readlink "$d")" = "$(basename "$OLD_HOME")" ]; then ln -sfn .domek "$d"; fi
    done
  fi
  OLD_HOME=""
fi
if [ -n "${DOMEK_DIR:-}" ] || [ -e "$APP_DIR" ]; then :; elif [ -n "$OLD_HOME" ] && [ -d "$OLD_HOME/app" ]; then APP_DIR="$OLD_HOME/app"; fi
# owner-only from the start: approvals, tokens and the env file live here
if [ ! -e "$DATA_HOME" ]; then (umask 077 && mkdir -p "$DATA_HOME"); fi
mkdir -p "$DATA_HOME"
# the env file (keys for the server's claude): created empty and 0600, an existing one keeps its content
if [ ! -e "$DATA_HOME/env" ] && [ ! -L "$DATA_HOME/env" ]; then (umask 077 && : > "$DATA_HOME/env"); fi
if [ -f "$DATA_HOME/env" ] && [ ! -L "$DATA_HOME/env" ] && [ -O "$DATA_HOME/env" ]; then chmod 600 "$DATA_HOME/env" 2>/dev/null || true; fi
TMPD="$(mktemp -d "$DATA_HOME/.install.XXXXXX")"
LOG="$DATA_HOME/install.log"
: > "$LOG"
log "domek.sh installer – $(date 2>/dev/null || true)"
if [ -n "$MOVED" ]; then ok "your data moved from $MOVED to $DATA_HOME (the old path is a symlink now)"; fi

# --- downloads: curl or wget ---
if command -v curl >/dev/null 2>&1; then fetch() { case "$1" in https://*) curl -fsSL --proto '=https' --tlsv1.2 --retry 2 -o "$2" "$1" ;; *) curl -fsSL --retry 2 -o "$2" "$1" ;; esac; }
elif command -v wget >/dev/null 2>&1; then fetch() { case "$1" in https://*) wget -q --https-only --secure-protocol=TLSv1_2 -O "$2" "$1" ;; *) wget -q -O "$2" "$1" ;; esac; }
else die "curl or wget is required – install one of them and run this installer again"; fi
command -v tar >/dev/null 2>&1 || die "tar is required – install it and run this installer again"

# --- Node.js 18+ (the system one, or the official build kept in $NODE_DIR) ---
node_ok() { "$1" -e 'process.exit(+process.versions.node.split(".")[0] >= 18 ? 0 : 1)' >/dev/null 2>&1 </dev/null; }
sha256() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then shasum -a 256 "$1" | awk '{print $1}'
  elif command -v openssl >/dev/null 2>&1; then openssl dgst -sha256 "$1" | awk '{print $NF}'
  else return 1; fi
}
# verify_sha256 <file> <expected hex> <name> – stops the install on a mismatch (nothing is installed)
verify_sha256() {
  local got want
  want="$(printf '%s' "$2" | tr 'A-F' 'a-f')"
  got="$(sha256 "$1")" || die "no sha256sum/shasum/openssl to check $3"
  [ "$got" = "$want" ] || die "SHA-256 mismatch for $3 (expected $want, got $got) – the download is corrupt or was changed; nothing was installed"
}
# the official Linux builds need libatomic.so.1, which minimal images (e.g. ubuntu arm64) do not have
node_runs() {
  local err
  err="$("$1" -v 2>&1 >/dev/null </dev/null)" && return 0
  case "$err" in
    *libatomic*)
      if [ -n "$IS_ROOT" ] && command -v apt-get >/dev/null 2>&1; then
        detail "installing libatomic1 (needed by Node.js)"
        { apt-get install -y -qq libatomic1 || { apt-get update -qq && apt-get install -y -qq libatomic1; }; } >>"$LOG" 2>&1 </dev/null || die "could not install libatomic1 (needed by Node.js)"
      elif [ -n "$IS_ROOT" ] && command -v dnf >/dev/null 2>&1; then
        detail "installing libatomic (needed by Node.js)"
        dnf install -y -q libatomic >>"$LOG" 2>&1 </dev/null || die "could not install libatomic (needed by Node.js)"
      else
        die "Node.js needs libatomic – install it (sudo apt install -y libatomic1, or sudo dnf install -y libatomic) and run this installer again"
      fi
      "$1" -v >/dev/null 2>&1 </dev/null && return 0
      ;;
  esac
  die "the downloaded Node.js does not start: $err"
}
download_node() {
  local os arch dist ver ext file sum got
  case "$OS" in Linux) os=linux ;; Darwin) os=darwin ;; *) die "Node.js 18+ is required – no prebuilt Node.js for $OS; install it yourself (https://nodejs.org)" ;; esac
  case "$(uname -m)" in x86_64|amd64) arch=x64 ;; aarch64|arm64) arch=arm64 ;; *) die "Node.js 18+ is required – no prebuilt Node.js for $(uname -m); install it yourself (https://nodejs.org)" ;; esac
  if [ "$os" = linux ] && { [ -f /etc/alpine-release ] || ldd --version 2>&1 | grep -qi musl; }; then
    die "Node.js 18+ is required – on Alpine/musl install it with: apk add nodejs npm"
  fi
  dist="${DOMEK_NODE_MIRROR:-https://nodejs.org/dist}"
  ver="${DOMEK_NODE_VERSION:-}"
  if [ -z "$ver" ] && fetch "$dist/index.json" "$TMPD/index.json" 2>/dev/null; then
    # one release per line, newest first; the first one with "lts":"<codename>" is the current LTS
    ver="$(sed -n 's/^.*"version":"\(v[0-9][0-9.]*\)".*"lts":"[^"]*".*$/\1/p' "$TMPD/index.json" | sed -n 1p)"
  fi
  if [ -z "$ver" ]; then   # index unavailable – the newest 24.x
    fetch "$dist/latest-v24.x/SHASUMS256.txt" "$TMPD/latest.txt" || die "could not reach $dist – check the network (or install Node.js 18+ yourself)"
    ver="$(sed -n 's/^.*node-\(v[0-9][0-9.]*\)-.*$/\1/p' "$TMPD/latest.txt" | sed -n 1p)"
  fi
  [ -n "$ver" ] || die "could not find a Node.js version on $dist"
  ext=gz; command -v xz >/dev/null 2>&1 && ext=xz
  file="node-$ver-$os-$arch.tar.$ext"
  detail "downloading Node.js $ver ($os-$arch) from $dist"
  fetch "$dist/$ver/SHASUMS256.txt" "$TMPD/SHASUMS256.txt" || die "could not download $dist/$ver/SHASUMS256.txt – check the network"
  sum="$(awk -v f="$file" '$2 == f { print $1 }' "$TMPD/SHASUMS256.txt")"
  [ -n "$sum" ] || die "$file is not listed in $dist/$ver/SHASUMS256.txt"
  fetch "$dist/$ver/$file" "$TMPD/$file" || die "could not download $dist/$ver/$file – check the network"
  verify_sha256 "$TMPD/$file" "$sum" "$file"
  mkdir "$TMPD/node"
  tar -xf "$TMPD/$file" -C "$TMPD/node" || die "could not unpack $file"
  [ -x "$TMPD/node/node-$ver-$os-$arch/bin/node" ] || die "$file has no bin/node"
  node_runs "$TMPD/node/node-$ver-$os-$arch/bin/node"
  rm -rf "$NODE_DIR"
  mv "$TMPD/node/node-$ver-$os-$arch" "$NODE_DIR"
  ok "node $ver downloaded (SHA-256 verified) → $NODE_DIR"
}

step "Node.js"
BUNDLED=""
if command -v node >/dev/null 2>&1 && node_ok node && command -v npm >/dev/null 2>&1; then
  NODE="$(command -v node)"
  detail "node $(node -v) ($NODE)"
else
  if command -v node >/dev/null 2>&1; then
    if node_ok node; then detail "npm not found next to $(command -v node) – using a separate Node.js"; else detail "node $(node -v 2>/dev/null) is too old (18+ needed) – using a separate Node.js"; fi
  fi
  if [ -x "$NODE_DIR/bin/node" ] && node_ok "$NODE_DIR/bin/node" && [ -x "$NODE_DIR/bin/npm" ]; then
    detail "node $("$NODE_DIR/bin/node" -v) ($NODE_DIR)"
  else
    download_node
  fi
  NODE="$NODE_DIR/bin/node"
  BUNDLED=1
  export PATH="$NODE_DIR/bin:$PATH"   # npm (and its scripts) run on this node
fi
if [ -n "$BUNDLED" ]; then done_step "Node.js $("$NODE" -v) ${D}(own copy for domek.sh)${N}"; else done_step "Node.js $("$NODE" -v)"; fi

# --- Claude Code ---
step "Claude Code"
CLAUDE=""
NEW_CLAUDE=""
find_claude() { CLAUDE="$(command -v claude 2>/dev/null || true)"; [ -n "$CLAUDE" ] || { [ -x "$HOME/.local/bin/claude" ] && CLAUDE="$HOME/.local/bin/claude"; } || true; }
find_claude
if [ -n "$CLAUDE" ]; then
  detail "claude found ($CLAUDE)"
  done_step "Claude Code ready"
elif [ -n "${DOMEK_NO_CLAUDE:-}" ]; then
  warn "not installed because DOMEK_NO_CLAUDE=1 – the app can install an agent later (Settings → Agents)"
  done_step "Claude Code skipped"
else
  detail "installing Claude Code with the official installer (https://claude.ai/install.sh)"
  if fetch https://claude.ai/install.sh "$TMPD/claude-install.sh" && run_log bash "$TMPD/claude-install.sh"; then :; fi
  find_claude
  if [ -n "$CLAUDE" ]; then
    NEW_CLAUDE=1
    detail "Claude Code installed ($CLAUDE)"
    done_step "Claude Code installed"
  else
    warn "could not install it – the app can do it later (Settings → Agents), or: curl -fsSL https://claude.ai/install.sh | bash"
    done_step "Claude Code not installed"
  fi
fi

# --- get the code ---
# Plain git first. Only if that fails and the GitHub CLI is logged in, retry with `gh auth git-credential`
# (e.g. a fork that needs a login); the helper is then kept in the checkout's local config only, so `domek update`
# works – your global git config is not touched. Without git (or with DOMEK_TARBALL) the code comes as a .tar.gz.
GIT_GH=()
GH_HELPER=""
use_gh_for() {   # $1 = git URL; sets GH_HELPER / GIT_GH when it is a GitHub HTTPS URL and gh is logged in
  GIT_GH=(); GH_HELPER=""
  case "$1" in
    https://github.com/*)
      if command -v gh >/dev/null 2>&1 && gh auth status >/dev/null 2>&1 </dev/null; then
        GH_HELPER="!'$(command -v gh)' auth git-credential"
        GIT_GH=(-c credential.helper= -c "credential.helper=$GH_HELPER")
        return 0
      fi
      ;;
  esac
  return 1
}
set_local_helper() {
  [ -n "$GH_HELPER" ] || return 0
  git -C "$APP_DIR" config --local --replace-all credential.helper ""
  git -C "$APP_DIR" config --local --add credential.helper "$GH_HELPER"
}
# 198: an earlier `npm install` (without --no-save) may have rewritten the lockfiles of a git checkout, and git then
# refuses the checkout. Only these two files are put back as committed; any other local change still stops the update.
restore_lockfiles() {
  local f
  for f in package-lock.json desktop/package-lock.json; do
    if git -C "$APP_DIR" ls-files --error-unmatch -- "$f" >/dev/null 2>&1 </dev/null \
      && ! git -C "$APP_DIR" diff --quiet HEAD -- "$f" </dev/null 2>/dev/null; then
      git -C "$APP_DIR" checkout -q HEAD -- "$f" </dev/null 2>>"$LOG" && detail "restored $f (rewritten by npm)"
    fi
  done
  return 0
}
# 208: before replacing an old public git checkout with the release archive, make sure there are no local changes
# outside lockfiles. Ignored files count too (a .env or a domek.json is the user's), except node_modules and
# desktop/node_modules (moved into the new version), .DS_Store and *.log. Same list as src/server/update.js.
git_has_non_lock_changes() {
  local status_out line p
  status_out="$(git -C "$APP_DIR" -c core.fileMode=false status --porcelain --untracked-files=normal --ignored </dev/null 2>>"$LOG")" || return 2
  # commits that exist only here (on no remote branch, under no tag) and a stash would go with .git
  local ahead
  ahead="$(git -C "$APP_DIR" rev-list --count HEAD --not --remotes --tags </dev/null 2>>"$LOG")" || return 2
  [ "$ahead" = 0 ] || return 0
  if git -C "$APP_DIR" rev-parse -q --verify refs/stash >/dev/null 2>&1 </dev/null; then return 0; fi
  while IFS= read -r line; do
    [ -n "$line" ] || continue
    p="${line#???}"
    case "$p" in
      package-lock.json|desktop/package-lock.json|node_modules/|desktop/node_modules/|.DS_Store|*/.DS_Store|*.log) ;;
      *) return 0 ;;
    esac
  done <<EOF
$status_out
EOF
  return 1
}
check_git_clean_for_migration() {
  local rc=0
  git_has_non_lock_changes || rc=$?
  if [ "$rc" = 0 ]; then
    die "cannot update $APP_DIR to $REF: it has local changes (see: git -C \"$APP_DIR\" status, git log --branches --not --remotes --tags, git stash list) and the installer replaces the git copy with the release archive – nothing was changed. Move your changes out of $APP_DIR (or drop them) and run this installer again; or keep git with DOMEK_INSTALL_METHOD=git"
  elif [ "$rc" != 1 ]; then
    die "could not check local changes in $APP_DIR (see: git -C \"$APP_DIR\" status) – nothing was changed"
  fi
}
clone_failed() {
  detail "to install your own fork over SSH: … | DOMEK_REPO=git@github.com:<you>/zenoblue.git bash"
  die "$1 – check your network and that $REPO ($REF) exists"
}
tarball_source() {   # where the .tar.gz of $REPO at $REF is
  if [ -n "${DOMEK_TARBALL:-}" ]; then printf '%s\n' "$DOMEK_TARBALL"; return 0; fi
  local r="${REPO%.git}"
  case "$r" in
    https://github.com/*) r="${r#https://github.com/}" ;;
    git@github.com:*) r="${r#git@github.com:}" ;;
    *) return 1 ;;
  esac
  printf 'https://codeload.github.com/%s/tar.gz/%s\n' "$r" "$REF"
}
install_tarball() {   # (re)places $APP_DIR with the archive, keeping node_modules (faster, keeps a built node-pty)
  local src expect="" name
  if [ -n "$RELEASE" ]; then
    # the release's own archive, checked against the SHA256SUMS of the same release
    [ -n "$REL_ARCHIVE_URL" ] || die "release $REL_TAG has no $REL_ARCHIVE – nothing was installed"
    [ -n "$REL_SUMS_URL" ] || die "release $REL_TAG has no SHA256SUMS – refusing to install code that cannot be checked"
    src="$REL_ARCHIVE_URL"
    name="$REL_ARCHIVE"
    fetch "$REL_SUMS_URL" "$TMPD/SHA256SUMS" || die "could not download SHA256SUMS of $REL_TAG ($REL_SUMS_URL) – check the network"
    expect="$(awk -v f="$REL_ARCHIVE" '{ n = $2; sub(/^\*/, "", n); if (n == f) print $1 }' "$TMPD/SHA256SUMS" | sed -n 1p)"
    [ -n "$expect" ] || die "$REL_ARCHIVE is not listed in SHA256SUMS of $REL_TAG – refusing to install code that cannot be checked"
  else
    src="$(tarball_source)" || die "git is required to install from $REPO (or set DOMEK_TARBALL=<URL of a .tar.gz>)"
    name="$(basename "$src")"
    expect="${DOMEK_TARBALL_SHA256:-}"
  fi
  detail "downloading $src"
  case "$src" in
    *://*) fetch "$src" "$TMPD/app.tar.gz" || clone_failed "could not download $src" ;;
    *) cp "$src" "$TMPD/app.tar.gz" || die "could not read $src" ;;
  esac
  SUM_OK=""
  if [ -n "$expect" ]; then
    verify_sha256 "$TMPD/app.tar.gz" "$expect" "$name"
    # a release with DOMEK_TARBALL_SHA256 set too: both must match
    if [ -n "$RELEASE" ] && [ -n "${DOMEK_TARBALL_SHA256:-}" ]; then verify_sha256 "$TMPD/app.tar.gz" "$DOMEK_TARBALL_SHA256" "$name (DOMEK_TARBALL_SHA256)"; fi
    SUM_OK="$(sha256 "$TMPD/app.tar.gz")"
    detail "SHA-256 verified: $SUM_OK"
  fi
  rm -rf "$TMPD/app" "$TMPD/old"
  mkdir "$TMPD/app"
  tar -xzf "$TMPD/app.tar.gz" -C "$TMPD/app" --strip-components=1 || die "could not unpack $src"
  grep -q -E '"name": "(domek\.sh|domek|zenoblue|zenobot|cc-scheduler)"' "$TMPD/app/package.json" 2>/dev/null || die "$src is not a domek.sh archive"
  if [ -n "$RELEASE" ]; then
    # `domek update` follows the releases too (src/server/update.js releaseMode)
    printf '{ "source": "%s", "ref": "%s", "release": true, "sha256": "%s" }\n' "$src" "$REF" "$SUM_OK" > "$TMPD/app/.domek-install.json"
  else
    printf '{ "source": "%s", "ref": "%s" }\n' "$src" "$REF" > "$TMPD/app/.domek-install.json"
  fi
  rm -f "$TMPD/app/.zenoblue-install.json" "$TMPD/app/.zenobot-install.json" "$TMPD/app/.ccs-install.json"
  local moved_nm="" moved_desk_nm="" had_old=""
  mkdir -p "$(dirname "$APP_DIR")"
  if [ -e "$APP_DIR" ]; then
    mv "$APP_DIR" "$TMPD/old" || die "could not back up $APP_DIR before replacing it"
    had_old=1
    if [ -d "$TMPD/old/node_modules" ] && mv "$TMPD/old/node_modules" "$TMPD/app/node_modules"; then moved_nm=1; fi
    if [ -d "$TMPD/old/desktop/node_modules" ] && [ -d "$TMPD/app/desktop" ] && mv "$TMPD/old/desktop/node_modules" "$TMPD/app/desktop/node_modules"; then moved_desk_nm=1; fi
  fi
  if ! mv "$TMPD/app" "$APP_DIR" 2>>"$LOG"; then
    if [ -n "$had_old" ]; then
      if [ -n "$moved_desk_nm" ] && [ -d "$TMPD/app/desktop/node_modules" ]; then
        mv "$TMPD/app/desktop/node_modules" "$TMPD/old/desktop/node_modules" 2>/dev/null || true
      fi
      if [ -n "$moved_nm" ] && [ -d "$TMPD/app/node_modules" ]; then
        mv "$TMPD/app/node_modules" "$TMPD/old/node_modules" 2>/dev/null || true
      fi
      if [ -e "$APP_DIR" ] || ! mv "$TMPD/old" "$APP_DIR" 2>/dev/null; then
        # never let the exit trap delete the only copy of the previous version
        local keep="$TMPD"
        TMPD=""
        die "could not move the new version into $APP_DIR, nor put the previous one back – it is kept in $keep/old"
      fi
    fi
    die "could not move the new version into $APP_DIR – the previous version is kept"
  fi
  if [ -n "$had_old" ]; then rm -rf "$TMPD/old"; fi
}

SCRIPT_DIR=""
if [ -n "${BASH_SOURCE[0]:-}" ] && [ -f "${BASH_SOURCE[0]}" ]; then SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"; fi
LOCAL_COPY=""
if [ -n "$SCRIPT_DIR" ] && [ -f "$SCRIPT_DIR/package.json" ] && grep -q -E '"name": "(domek\.sh|domek|zenoblue|zenobot|cc-scheduler)"' "$SCRIPT_DIR/package.json"; then LOCAL_COPY=1; fi
# an earlier install without git (install.sh wrote one of these next to the code; the newest name first)
has_install_file() { [ -f "$APP_DIR/.domek-install.json" ] || [ -f "$APP_DIR/.zenoblue-install.json" ] || [ -f "$APP_DIR/.zenobot-install.json" ] || [ -f "$APP_DIR/.ccs-install.json" ]; }

# npm, archive or git? (npm only for a package published from our repo – the name alone could belong to anyone)
METHOD="${DOMEK_INSTALL_METHOD:-auto}"
NPM_READY=0   # 1 from the release that first publishes domek.sh to npm; until then auto = release archive
NPM_SPEC="${DOMEK_NPM_SPEC:-domek.sh}"
want_npm() {
  case "$METHOD" in
    npm) return 0 ;;
    archive|git) return 1 ;;
    auto) ;;
    *) die "DOMEK_INSTALL_METHOD must be npm, archive, git or auto (got: $METHOD)" ;;
  esac
  [ -z "$LOCAL_COPY" ] || return 1
  [ -z "${DOMEK_REPO:-}${DOMEK_REF:-}${DOMEK_TARBALL:-}" ] || return 1
  if [ -d "$APP_DIR/.git" ] || has_install_file; then return 1; fi
  [ -z "${DOMEK_NPM_SPEC:-}" ] || return 0
  [ "$NPM_READY" = 1 ] || return 1
  case "$(npm view "$NPM_SPEC" repository.url 2>/dev/null </dev/null || true)" in
    *github.com/bokamix/domek.sh.git|*github.com/bokamix/domek.sh|*github.com/bokamix/zenoblue.git|*github.com/bokamix/zenoblue|*github.com/bokamix/zenobot.git|*github.com/bokamix/zenobot) return 0 ;;
  esac
  return 1
}
# a release (vX.Y.Z of the public repo) unless a branch was asked for – see the header
RELEASE=""
REL_TAG=""; REL_ARCHIVE=""; REL_ARCHIVE_URL=""; REL_SUMS_URL=""
RELEASES_URL="${DOMEK_RELEASES_URL:-https://api.github.com/repos/bokamix/domek.sh/releases?per_page=30}"
CHANNEL="${DOMEK_UPDATE_CHANNEL:-stable}"
release_wanted() {
  [ -z "$LOCAL_COPY" ] || return 1
  [ -z "${DOMEK_REPO:-}${DOMEK_REF:-}${DOMEK_TARBALL:-}" ] || return 1
  if [ -d "$APP_DIR/.git" ]; then   # an earlier git install: only a clone of the public repo moves to the releases
    case "$(git -C "$APP_DIR" config --get remote.origin.url 2>/dev/null || true)" in
      https://github.com/bokamix/domek.sh|https://github.com/bokamix/domek.sh.git|git@github.com:bokamix/domek.sh.git) return 0 ;;
      https://github.com/bokamix/zenoblue|https://github.com/bokamix/zenoblue.git|git@github.com:bokamix/zenoblue.git) return 0 ;;
      https://github.com/bokamix/zenobot|https://github.com/bokamix/zenobot.git|git@github.com:bokamix/zenobot.git) return 0 ;;
    esac
    return 1
  fi
  return 0
}
# the newest release of $CHANNEL from the GitHub releases list → REL_TAG, REL_ARCHIVE(_URL), REL_SUMS_URL
# (the same choice as src/release.js pickRelease: vX.Y.Z tags, no drafts; stable skips pre-releases)
resolve_release() {
  local rc=0
  fetch "$RELEASES_URL" "$TMPD/releases.json" || die "could not read the domek.sh releases ($RELEASES_URL) – check the network (a branch instead: … | DOMEK_REF=main bash)"
  "$NODE" -e '
    const fs = require("fs");
    const [file, channel] = process.argv.slice(1);
    let j;
    try { j = JSON.parse(fs.readFileSync(file, "utf8")); } catch (e) { process.exit(3); }
    const T = /^v(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;
    const cmp = (a, b) => {
      const x = T.exec(a), y = T.exec(b);
      for (let i = 1; i < 4; i++) { const d = x[i] - y[i]; if (d) return d; }
      if (!x[4] || !y[4]) return x[4] ? -1 : y[4] ? 1 : 0;
      const p = x[4].split("."), q = y[4].split(".");
      for (let i = 0; i < Math.max(p.length, q.length); i++) {
        if (p[i] === undefined) return -1;
        if (q[i] === undefined) return 1;
        const m = /^\d+$/.test(p[i]), n = /^\d+$/.test(q[i]);
        if (m && n) { const d = p[i] - q[i]; if (d) return d; }
        else if (m !== n) return m ? -1 : 1;
        else if (p[i] !== q[i]) return p[i] > q[i] ? 1 : -1;
      }
      return 0;
    };
    let best = null;
    for (const r of Array.isArray(j) ? j : [j]) {
      if (!r || r.draft || typeof r.tag_name !== "string" || !T.test(r.tag_name)) continue;
      if (channel !== "beta" && (r.prerelease || T.exec(r.tag_name)[4])) continue;
      if (!best || cmp(r.tag_name, best.tag_name) > 0) best = r;
    }
    if (!best) process.exit(4);
    const url = (n) => ((Array.isArray(best.assets) ? best.assets : []).find((a) => a && a.name === n) || {}).browser_download_url || "";
    // domek.sh-X.Y.Z.tar.gz; a release from before the rename (or its bridge copy) has zenoblue-X.Y.Z.tar.gz
    const names = ["domek.sh", "zenoblue"].map((p) => p + "-" + best.tag_name.slice(1) + ".tar.gz");
    const name = names.find((n) => url(n)) || names[0];
    console.log([best.tag_name, name, url(name), url("SHA256SUMS")].join("\n"));
  ' "$TMPD/releases.json" "$CHANNEL" > "$TMPD/release.txt" 2>>"$LOG" </dev/null || rc=$?
  case "$rc" in
    0) ;;
    3) die "the releases list at $RELEASES_URL is not valid JSON (a branch instead: … | DOMEK_REF=main bash)" ;;
    *) die "no $CHANNEL release of domek.sh found at $RELEASES_URL (a branch instead: … | DOMEK_REF=main bash)" ;;
  esac
  { read -r REL_TAG; read -r REL_ARCHIVE; read -r REL_ARCHIVE_URL; read -r REL_SUMS_URL; } < "$TMPD/release.txt" || true
  [ -n "$REL_TAG" ] || die "no $CHANNEL release of domek.sh found at $RELEASES_URL"
}
case "$CHANNEL" in stable|beta) ;; *) die "DOMEK_UPDATE_CHANNEL must be stable or beta (got: $CHANNEL)" ;; esac

step "Downloading domek.sh"
VIA_NPM=""
HOW=""
if want_npm; then
  detail "installing $NPM_SPEC from npm"
  NPM_OK=""
  if run_log npm install -g --prefix "$NPM_PREFIX" "$NPM_SPEC" --no-audit --no-fund --loglevel=error; then
    # DOMEK_NPM_SPEC may name a version from before the rename (the zenoblue package)
    if [ ! -f "$NPM_APP/package.json" ] && [ -f "$NPM_PREFIX/lib/node_modules/zenoblue/package.json" ]; then NPM_APP="$NPM_PREFIX/lib/node_modules/zenoblue"; fi
    if [ -f "$NPM_APP/package.json" ]; then NPM_OK=1; fi
  fi
  if [ -n "$NPM_OK" ]; then
    APP_DIR="$NPM_APP"
    VIA_NPM=1
    HOW="npm"
  elif [ "$METHOD" = npm ]; then
    die "npm install -g $NPM_SPEC failed"
  else
    detail "npm install failed – installing from release archive instead"
  fi
fi

if [ -z "$VIA_NPM" ] && release_wanted; then
  RELEASE=1
  resolve_release
  REF="$REL_TAG"
  detail "release $REL_TAG ($CHANNEL) from $RELEASES_URL"
fi

if [ -n "$VIA_NPM" ]; then
  :
elif [ -n "$LOCAL_COPY" ]; then
  APP_DIR="$SCRIPT_DIR"
  HOW="local copy"
elif [ -d "$APP_DIR/.git" ] && [ -z "${DOMEK_TARBALL:-}" ] && [ "$METHOD" != archive ] && { [ -z "$RELEASE" ] || [ "$METHOD" = git ]; }; then
  command -v git >/dev/null 2>&1 || die "git is required to update the checkout in $APP_DIR"
  export GIT_TERMINAL_PROMPT=0   # fail with a clear message instead of waiting for a password
  ORIGIN="$(git -C "$APP_DIR" remote get-url origin 2>/dev/null || true)"
  detail "updating $APP_DIR ($REF)"
  # a release: the tag itself (a detached checkout – `domek update` then moves it to the next release tag)
  FETCH_REF="$REF"
  if [ -n "$RELEASE" ]; then FETCH_REF="+refs/tags/$REF:refs/tags/$REF"; fi
  if ! git -C "$APP_DIR" fetch --depth 1 origin "$FETCH_REF" -q </dev/null 2>>"$LOG"; then
    { use_gh_for "$ORIGIN" && set_local_helper && git -C "$APP_DIR" fetch --depth 1 origin "$FETCH_REF" -q </dev/null 2>>"$LOG"; } || clone_failed "could not fetch $REF from $ORIGIN"
  fi
  restore_lockfiles
  CHECKOUT_FAILED="git checkout $REF failed in $APP_DIR: it has local changes (see: git -C \"$APP_DIR\" status). Commit or drop them, or move $APP_DIR away, then run this installer again"
  if [ -n "$RELEASE" ]; then
    git -C "$APP_DIR" checkout -q --detach "$REF" </dev/null 2>>"$LOG" || die "$CHECKOUT_FAILED"
    git -C "$APP_DIR" config --local zenoblue.release true
    HOW="git $REF"
  else
    git -C "$APP_DIR" checkout -q -B "$REF" FETCH_HEAD </dev/null 2>>"$LOG" || die "$CHECKOUT_FAILED"
    # keep `domek update` (git pull) following this ref
    git -C "$APP_DIR" config --local "branch.$REF.remote" origin
    git -C "$APP_DIR" config --local "branch.$REF.merge" "refs/heads/$REF"
    HOW="git, updated"
  fi
elif [ -e "$APP_DIR" ] && [ ! -d "$APP_DIR/.git" ] && ! has_install_file; then
  die "$APP_DIR exists and is not a domek.sh install – remove it or set DOMEK_DIR"
elif [ -n "$RELEASE" ] && [ "$METHOD" != git ]; then
  if [ -d "$APP_DIR/.git" ]; then
    command -v git >/dev/null 2>&1 || die "git is required to check local changes in $APP_DIR"
    check_git_clean_for_migration
    detail "migrating git install in $APP_DIR to release archive ($REL_TAG)"
  fi
  install_tarball
  HOW="$REL_TAG, SHA-256 verified"
elif [ "$METHOD" = archive ] || [ -n "${DOMEK_TARBALL:-}" ] || { [ "$METHOD" != git ] && { has_install_file || ! command -v git >/dev/null 2>&1; }; }; then
  if [ -d "$APP_DIR/.git" ]; then
    command -v git >/dev/null 2>&1 || die "git is required to check local changes in $APP_DIR"
    check_git_clean_for_migration
  fi
  install_tarball
  HOW="archive"
else
  command -v git >/dev/null 2>&1 || die "git is required when DOMEK_INSTALL_METHOD=git"
  export GIT_TERMINAL_PROMPT=0
  detail "cloning $REPO ($REF)"
  mkdir -p "$(dirname "$APP_DIR")"
  if ! git clone -q --depth 1 --branch "$REF" "$REPO" "$APP_DIR" </dev/null 2>>"$LOG"; then
    rm -rf "$APP_DIR"
    { use_gh_for "$REPO" && git "${GIT_GH[@]}" clone -q --depth 1 --branch "$REF" "$REPO" "$APP_DIR" </dev/null 2>>"$LOG" && set_local_helper; } || clone_failed "could not download $REPO ($REF)"
  fi
  HOW="git"
  # a release tag: mark the checkout, so `domek update` follows the releases (and not a branch)
  if [ -n "$RELEASE" ]; then git -C "$APP_DIR" config --local zenoblue.release true; HOW="git $REF"; fi
fi
detail "code in $APP_DIR"
VERSION="$("$NODE" -p 'require(process.argv[1]).version || ""' "$APP_DIR/package.json" 2>/dev/null </dev/null || true)"
done_step "domek.sh${VERSION:+ $VERSION} ${D}($HOW)${N}"
# the main script: bin/domek.js; a version from before the rename only has bin/zenoblue.js
MAIN_JS="$APP_DIR/bin/domek.js"
if [ ! -f "$MAIN_JS" ] && [ -f "$APP_DIR/bin/zenoblue.js" ]; then MAIN_JS="$APP_DIR/bin/zenoblue.js"; fi

# --- dependencies (npm output goes to the log: a failed optional node-pty build is not an error) ---
step "Installing dependencies"
if [ -z "$VIA_NPM" ]; then   # npm install -g brought them already
  # --no-save: package-lock.json stays as checked out (198 – a rewritten lockfile made the next checkout fail)
  if ! ( cd "$APP_DIR" && run_log npm install --no-save --omit=dev --no-audit --no-fund --loglevel=error ); then
    die "npm install failed in $APP_DIR – run this installer again with --verbose to see why"
  fi
  for f in domek.js zenoblue.js zenobot.js ccs.js; do if [ -f "$APP_DIR/bin/$f" ]; then chmod +x "$APP_DIR/bin/$f"; fi; done
fi
if ( cd "$APP_DIR" && "$NODE" -e 'require("node-pty"); require.resolve("@xterm/xterm")' ) >/dev/null 2>&1 </dev/null; then
  detail "terminal in the app: available"
elif [ "$OS" = Linux ]; then
  warn "the terminal inside the app is unavailable (node-pty needs build tools: apt install -y build-essential python3, then run this installer again) – everything else works"
else
  warn "the terminal inside the app is unavailable (node-pty could not be built, see the log) – everything else works"
fi
done_step "Dependencies installed"

# --- desktop app ---
DESKTOP_OK=""
if [ -n "$DESKTOP" ]; then
  step "Installing the desktop app (Electron, ~100 MB)"
  if [ -f "$APP_DIR/desktop/package.json" ] && ! "$NODE" -e 'const [a, b] = process.versions.node.split(".").map(Number); process.exit(a > 22 || (a === 22 && b >= 12) ? 0 : 1)' </dev/null >/dev/null 2>&1; then
    # Electron's downloader needs Node.js 22.12+ (desktop/scripts/postinstall.cjs)
    warn "the desktop app needs Node.js 22.12+ to install (this is $("$NODE" -v)) – update Node.js, then: domek app"
    done_step "Desktop app not installed"
  elif [ -f "$APP_DIR/desktop/package.json" ]; then
    if ( cd "$APP_DIR/desktop" && run_log npm install --no-save --no-audit --no-fund --loglevel=error ); then
      DESKTOP_OK=1
      done_step "Desktop app installed"
    else
      warn "npm install failed in $APP_DIR/desktop (see the log) – the domek command and domek serve still work"
      done_step "Desktop app not installed"
    fi
  else
    if [ "$DESKTOP" = 1 ]; then warn "$REF has no desktop/ app"; fi
    done_step "Desktop app skipped (not in this version)"
  fi
fi

# --- command, skill, launcher ---
step "Finishing setup"
mkdir -p "$BIN_DIR"
# the old command names (zenoblue, zenobot, ccs, cc-scheduler) only for an install from before the renames: an old data
# folder or an old command in BIN_DIR – a new install gets domek and zb only
OLD_NAMES=""
for d in "$HOME/.zenoblue" "$HOME/.zenobot" "$HOME/.cc-scheduler" "$BIN_DIR/zenoblue" "$BIN_DIR/zenobot" "$BIN_DIR/ccs" "$BIN_DIR/cc-scheduler"; do
  if [ -e "$d" ] || [ -L "$d" ]; then OLD_NAMES=1; fi
done
for name in domek zb zenoblue zenobot ccs cc-scheduler; do
  case "$name" in domek|zb) ;; *) if [ -z "$OLD_NAMES" ]; then continue; fi ;; esac
  target="$MAIN_JS"
  # old names: aliases with a notice (zb stays a silent alias of domek)
  case "$name" in zenoblue) target="$APP_DIR/bin/zenoblue.js" ;; zenobot) target="$APP_DIR/bin/zenobot.js" ;; ccs|cc-scheduler) target="$APP_DIR/bin/ccs.js" ;; esac
  if [ ! -f "$target" ]; then continue; fi
  if [ -n "$BUNDLED" ]; then
    # a tiny wrapper: the downloaded node is not in PATH, so the script's `#!/usr/bin/env node` would not find it
    printf '#!/bin/sh\nexec "%s" "%s" "$@"\n' "$NODE" "$target" > "$BIN_DIR/.$name.tmp"
    chmod 755 "$BIN_DIR/.$name.tmp"
    mv -f "$BIN_DIR/.$name.tmp" "$BIN_DIR/$name"
  else
    ln -sf "$target" "$BIN_DIR/$name"
  fi
done
if [ -n "$OLD_NAMES" ]; then detail "command: $BIN_DIR/domek (zb and the old names zenoblue, zenobot, ccs still work)"; else detail "command: $BIN_DIR/domek (short: zb)"; fi
# as root `claude` lands in /root/.local/bin, which is usually not in PATH – link it next to domek
if [ -n "$IS_ROOT" ] && [ -n "$CLAUDE" ] && [ "$CLAUDE" = "$HOME/.local/bin/claude" ] && [ ! -e "$BIN_DIR/claude" ]; then
  ln -s "$CLAUDE" "$BIN_DIR/claude" && detail "command: $BIN_DIR/claude → $CLAUDE"
fi
IN_PATH=""
case ":$PATH:" in *":$BIN_DIR:"*) IN_PATH=1 ;; esac

# Claude Code skill (lets Claude create automations)
if [ -z "${DOMEK_NO_SKILL:-}" ]; then
  if "$NODE" "$MAIN_JS" skill install >/dev/null 2>&1 </dev/null; then detail "Claude Code skill installed (/domek)"; else warn "could not install the Claude Code skill – later: domek skill install"; fi
fi

# updates: automatic (installed when nothing runs) or manual – asked once. A terminal on stdin (bash install.sh) gets
# the question here (Enter = automatic); `curl … | bash` (stdin is the script) leaves it to the app's first start.
# Only an install that follows the releases or npm can update itself. DOMEK_TTY_IN: where the answer is read (tests).
UPD_MODE="${DOMEK_UPDATES:-$UPD_ARG}"
if [ -z "$UPD_MODE" ] && [ -z "$SERVER" ] && { [ -n "$RELEASE" ] || [ -n "$VIA_NPM" ]; }; then
  UPD_IN="${DOMEK_TTY_IN:-}"
  if [ -z "$UPD_IN" ] && [ -t 0 ] && [ -n "$TTY" ]; then UPD_IN=/dev/stdin; fi
  if [ -n "$UPD_IN" ]; then
    case "$("$NODE" "$MAIN_JS" update --mode --quiet 2>/dev/null </dev/null || true)" in
      auto|manual) ;;   # answered before (a reinstall)
      *)
        spin_stop   # inside the "Finishing setup" step – the spinner would overwrite the question
        printf '  %sUpdates%s – install new versions automatically when nothing runs? [Y/n] ' "$B" "$N"
        UPD_ANS=""
        read -r UPD_ANS < "$UPD_IN" || UPD_ANS=""
        if [ -z "$TTY" ] || [ "$UPD_IN" != /dev/stdin ]; then printf '\n'; fi
        if [ -n "$SPIN" ]; then spin_start "$(num) $STEP_T …"; fi
        case "$UPD_ANS" in n|N|no|No|NO|nie|manual) UPD_MODE=manual ;; *) UPD_MODE=auto ;; esac
        ;;
    esac
  fi
fi
if [ -n "$UPD_MODE" ]; then
  case "$UPD_MODE" in
    auto|manual)
      if "$NODE" "$MAIN_JS" update --mode "$UPD_MODE" >>"$LOG" 2>&1 </dev/null; then detail "updates: $UPD_MODE (change: domek update --mode auto|manual)"; else warn "could not save the update setting – later: domek update --mode $UPD_MODE"; fi ;;
    *) warn "DOMEK_UPDATES must be auto or manual (got: $UPD_MODE) – the app asks on its first start" ;;
  esac
fi

# macOS: "domek.app" in ~/Applications – a launcher for `domek app` (Finder starts it with a bare PATH, so
# every path in it is absolute)
LAUNCHER_OK=""
if [ -n "$DESKTOP_OK" ] && [ "$OS" = Darwin ]; then
  if [ -e "$LAUNCHER" ] && ! our_launcher; then
    warn "$LAUNCHER exists and was not made by this installer – left as it is"
  else
    rm -rf "$LAUNCHER"
    # the Zeno Blue launcher of an earlier install – replaced by domek.app (one entry in Spotlight)
    if our_old_launcher; then rm -rf "$OLD_LAUNCHER"; detail "old launcher removed: $OLD_LAUNCHER"; fi
    mkdir -p "$LAUNCHER/Contents/MacOS" "$LAUNCHER/Contents/Resources"
    {
      say '<?xml version="1.0" encoding="UTF-8"?>'
      say '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">'
      say '<plist version="1.0">'
      say '<dict>'
      say '  <key>CFBundleName</key><string>domek.sh</string>'
      say '  <key>CFBundleDisplayName</key><string>domek.sh</string>'
      say "  <key>CFBundleIdentifier</key><string>$LAUNCHER_ID</string>"
      say "  <key>CFBundleShortVersionString</key><string>${VERSION:-1.0}</string>"
      say '  <key>CFBundlePackageType</key><string>APPL</string>'
      say '  <key>CFBundleExecutable</key><string>domek-launcher</string>'
      say '  <key>CFBundleIconFile</key><string>icon</string>'
      say '  <key>LSUIElement</key><true/>'
      say '</dict>'
      say '</plist>'
    } > "$LAUNCHER/Contents/Info.plist"
    {
      say '#!/bin/sh'
      say '# domek.sh launcher (made by install.sh): opens the desktop app'
      say "export PATH=\"$(dirname "$NODE"):$BIN_DIR:\$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:\$PATH\""
      if [ -n "${DOMEK_HOME:-}" ]; then say "export DOMEK_HOME=\"$DOMEK_HOME\""; fi
      say "exec \"$NODE\" \"$MAIN_JS\" app"
    } > "$LAUNCHER/Contents/MacOS/domek-launcher"
    chmod 755 "$LAUNCHER/Contents/MacOS/domek-launcher"
    if [ -f "$APP_DIR/desktop/build/icon.icns" ]; then cp "$APP_DIR/desktop/build/icon.icns" "$LAUNCHER/Contents/Resources/icon.icns"; fi
    touch "$LAUNCHER"
    LAUNCHER_OK=1
    detail "launcher: $LAUNCHER"
  fi
fi

# a service from an earlier install gets the new version (with --server the next step writes it anew)
if [ -z "$SERVER" ]; then
  if [ -f "$UNIT_DIR/$UNIT" ]; then
    sctl restart "$UNIT" >/dev/null 2>&1 && detail "service $UNIT restarted (new version)" || true
  else
    # a service from before the rename keeps working (its old command is an alias) – run with --server to replace it
    for u in $OLD_UNITS; do
      if [ -f "$UNIT_DIR/$u" ]; then
        sctl restart "$u" >/dev/null 2>&1 && detail "service $u restarted (new version; run this installer with --server to rename it to $UNIT)" || true
      fi
    done
  fi
fi
if [ -z "$IN_PATH" ]; then
  RC="$HOME/.bashrc"; case "${SHELL:-}" in */zsh) RC="$HOME/.zshrc" ;; esac
  warn "$BIN_DIR is not in your PATH – add it: echo 'export PATH=\"$BIN_DIR:\$PATH\"' >> $RC && . $RC"
fi
if [ -n "$LAUNCHER_OK" ]; then done_step "Command ${B}domek${N} and ${B}domek.sh${N} in Applications ready"; else done_step "Command ${B}domek${N} ready ${D}(also: zb)${N}"; fi

# --- server: `domek serve` as a systemd service ---
SERVICE_PATH="$(dirname "$NODE"):$HOME/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
SERVER_NOTES=""
if [ -n "$SERVER" ]; then
  step "Starting the web server"
  # the token first, so the service and this link share it
  TOKEN="$("$NODE" "$MAIN_JS" serve --show-token </dev/null 2>/dev/null || true)"
  TOKEN="${TOKEN%%$'\n'*}"
  if have_systemd; then
    mkdir -p "$UNIT_DIR"
    for u in $OLD_UNITS; do
      if [ -f "$UNIT_DIR/$u" ]; then   # from before the renames: stop it, or two servers fight over the port
        sctl disable --now "$u" >/dev/null 2>&1 || true
        rm -f "$UNIT_DIR/$u"
        detail "old service $u stopped and removed (replaced by $UNIT)"
      fi
    done
    {
      say "[Unit]"
      say "Description=domek.sh (domek serve) – scheduled prompts for Claude Code"
      say "After=network-online.target"
      say "Wants=network-online.target"
      say ""
      say "[Service]"
      say "Type=simple"
      say "Environment=HOME=$HOME"
      say "Environment=PATH=$SERVICE_PATH"
      if [ -n "${DOMEK_HOME:-}" ]; then say "Environment=DOMEK_HOME=$DOMEK_HOME"; fi
      say "# ANTHROPIC_API_KEY=… or CLAUDE_CODE_OAUTH_TOKEN=… for claude can go into this file"
      say "EnvironmentFile=-$DATA_HOME/env"
      say "WorkingDirectory=$HOME"
      say "ExecStart=\"$NODE\" \"$MAIN_JS\" serve --port $PORT"
      say "Restart=on-failure"
      say "RestartSec=5"
      say ""
      say "[Install]"
      if [ -n "$IS_ROOT" ]; then say "WantedBy=multi-user.target"; else say "WantedBy=default.target"; fi
    } > "$UNIT_DIR/$UNIT"
    if sctl daemon-reload && sctl enable "$UNIT" >/dev/null 2>&1 && sctl restart "$UNIT"; then
      detail "service $UNIT running ($UNIT_DIR/$UNIT) – logs: journalctl ${SCTL_USER}-u domek -f"
      if [ -z "$IS_ROOT" ]; then SERVER_NOTES="so it keeps running after you log out: ${B}sudo loginctl enable-linger $(id -un)${N}"; fi
      done_step "Web server running ${D}(systemd: $UNIT)${N}"
    else
      warn "could not start $UNIT – see: systemctl ${SCTL_USER}status domek"
      if [ -z "$IS_ROOT" ]; then warn "a user service needs a login session: sudo loginctl enable-linger $(id -un), then log in again"; fi
      done_step "Web server not started"
    fi
  else
    warn "systemd is not available here (a container?) – start it yourself: nohup domek serve --port $PORT > $DATA_HOME/serve.log 2>&1 &"
    done_step "Web server not started"
  fi
fi

# --- the end: how to use it, then open the app ---
ZB="domek"; if [ -z "$IN_PATH" ]; then ZB="$BIN_DIR/domek"; fi
OPEN=""
if [ -n "$DESKTOP_OK" ] && [ -n "$TTY" ] && [ -z "$SERVER" ] && [ -z "${DOMEK_NO_OPEN:-}" ] && [ -z "${SSH_CONNECTION:-}${SSH_TTY:-}" ]; then
  if [ "$OS" = Darwin ] || [ -n "${DISPLAY:-}${WAYLAND_DISPLAY:-}" ]; then OPEN=1; fi
fi
say ""
say "  ${G}${B}domek.sh is ready.${N}"
say ""
if [ -n "$SERVER" ]; then
  # the token only to a terminal – never into cloud-init / CI logs
  if [ -t 1 ] && [ -n "$TOKEN" ]; then
    say "  ${B}Open${N}   http://127.0.0.1:$PORT/?token=$TOKEN"
  else
    say "  ${B}Open${N}   http://127.0.0.1:$PORT/?token=…  ${D}(the token is not printed into a log – get it with: $ZB serve --show-token)${N}"
  fi
  say "         ${D}It listens on 127.0.0.1 only. From your laptop:${N}"
  say "         Tailscale (recommended): ${B}tailscale serve --bg $PORT${N}, then ${B}$ZB serve pair${N} → a one-time link"
  say "                                  https://<machine>.<tailnet>.ts.net/?pair=… (works once, 10 min)"
  say "         or an SSH tunnel:        ssh -L $PORT:127.0.0.1:$PORT $(id -un)@<server>  → the link above"
  say "         ${D}A paired device has full access to this account (like SSH); lost it → domek serve rotate-token${N}"
  say "         ${D}Token later: domek serve --show-token${N}"
  if [ -n "$SERVER_NOTES" ]; then say "         $SERVER_NOTES"; fi
  if [ -z "$UPD_MODE" ]; then say "  ${B}Updates${N} automatic (when nothing runs): ${B}$ZB update --mode auto${N}  ${D}(or manual – the page shows a note)${N}"; fi
elif [ -n "$DESKTOP_OK" ]; then
  if [ -n "$LAUNCHER_OK" ]; then say "  ${B}Open${N}   Spotlight (⌘ Space) → “domek.sh”, or ${B}$ZB app${N}"; else say "  ${B}Open${N}   ${B}$ZB app${N}"; fi
else
  say "  ${B}Open${N}   ${B}$ZB serve${N}, then the link it prints ${D}(the app in a browser)${N}"
fi
say "  ${B}Runs${N}   your automations run in the background, also with the window closed"
say "  ${B}Docs${N}   https://github.com/bokamix/domek.sh#readme  ${D}(prefer the terminal? ${ZB} opens a terminal view)${N}"
if [ -n "$CLAUDE" ] && { [ -n "$NEW_CLAUDE" ] || [ -n "$SERVER" ]; }; then
  say ""
  say "  ${B}Sign in to Claude Code once${N} (as this user – $(id -un)): ${B}claude auth login${N}"
  if [ -n "$SERVER" ] && have_systemd; then
    say "    or: claude setup-token   a long-lived token (Claude subscription) – put CLAUDE_CODE_OAUTH_TOKEN=<token>"
    say "                             into $DATA_HOME/env, or ANTHROPIC_API_KEY=sk-ant-… there (API billing)"
    say "    after editing $DATA_HOME/env: systemctl ${SCTL_USER}restart domek"
  elif [ -n "$SERVER" ]; then
    say "    or: claude setup-token, then export CLAUDE_CODE_OAUTH_TOKEN=<token> (or ANTHROPIC_API_KEY=sk-ant-…)"
  fi
fi
say ""
say "  ${D}Details of this install: $LOG${N}"
if [ -n "$OPEN" ]; then
  say ""
  say "  ${A}Opening domek.sh …${N}"
  log "opening the app: $NODE $MAIN_JS app"
  "$NODE" "$MAIN_JS" app >>"$LOG" 2>&1 </dev/null || say "  ${Y}!${N} could not open the app – run: $ZB app"
fi
say ""
}

main "$@"
