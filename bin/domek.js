#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Engine } from '../src/core/engine.js';
import { findProjectDir, loadConfig, saveConfig, emptyConfig, configPath, upsertSchedule, CONFIG_NAME, isKnownModel, MODEL_ALIASES, moveConfig, configLocation } from '../src/core/config.js';
import { listRuns, dataDir, dataPath, listGlobalRuns } from '../src/core/store.js';
import { resumeSession, resumeCommand, commandParts, noSessionReason } from '../src/sessions/runner.js';
import { installSkill, uninstallSkill, skillStatus, skillPath, addWithClaudePrompt, ADD_WITH_CLAUDE_ARGS } from '../src/guards/skill.js';
import { Hub, projectStats, sortByActivity } from '../src/core/hub.js';
import { assistantDir } from '../src/sessions/assistant-env.js';
import { registerProject, listProjects, defaultCommand, commandExists, homeDir, canon, approveProject, projectApproval, fileConfig } from '../src/core/registry.js';
import { approvalView, approvalLines } from '../src/guards/approval-view.js';
import { PERMISSION_MODES, EFFORTS, TASK_AGENTS, AGENT_LABELS } from '../src/core/config.js';
import { adoptAgentPaths } from '../src/agents/agents.js';
import { adapterOf } from '../src/agents/index.js';
import { discoverProjects } from '../src/core/discover.js';
import { ensureDaemon, daemonPid, claimDaemon, releaseDaemon, stopDaemon, ensureServe, stopAutoServe, autoServePidFile } from '../src/server/daemon.js';
import { watchCode, recordProcess, runningProcesses, supervised, respawnSelf, startStamp, diskStamp, codeStale } from '../src/server/codestamp.js';
import { startAutoUpdates } from '../src/server/auto-update.js';
import { servePort, turnOffAutoEndOnce } from '../src/core/config.js';
import { findServer } from '../src/sessions/session-host.js';
import { describeSchedule, formatWhen, nextRun, parseSchedule } from '../src/core/schedule.js';
import { cloneSchedule } from '../src/core/clone.js';
import { envVar, envPair, APP_NAME, CMD, LAUNCHD_LABEL, LEGACY_LAUNCHD_LABELS, PROJECT_DIRS } from '../src/core/brand.js';
import { migrationNotes } from '../src/core/migrate.js';
import { cleanAgentEnv } from '../src/agents/agent-env.js';
import { initDiag } from '../src/server/diag.js';

// Flags that take a value always consume the next argument (so --prompt "--verbose please" stays text);
// --key=value splits on the FIRST "=" only (values may contain "=").
const VALUE_FLAGS = new Set(['name', 'schedule', 'prompt', 'agent', 'model', 'permission-mode', 'effort', 'command', 'dir', 'n', 'port', 'host', 'token', 'to', 'file', 'choice', 'item', 'days', 'filter', 'project', 'max-depth', 'since', 'out', 'title', 'what', 'repro']);
function parseArgs(argv) {
  const flags = {};
  const pos = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') {
      pos.push(...argv.slice(i + 1));
      break;
    }
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      const k = eq < 0 ? a.slice(2) : a.slice(2, eq);
      if (eq >= 0) flags[k] = a.slice(eq + 1);
      else if (VALUE_FLAGS.has(k) && i + 1 < argv.length) flags[k] = argv[++i];
      else flags[k] = true; // boolean flags (--all, --no-wait, --quiet …) never swallow the next word
    } else pos.push(a);
  }
  return { flags, pos };
}
const { flags, pos } = parseArgs(process.argv.slice(2));
const cmd = pos[0] || 'tui';
// local diagnostic logs (~/.domek/logs) – errors of every command, timings and memory of the long-lived ones
if (cmd !== 'logs') {
  const longLived = { daemon: !pos[1], serve: true, tui: true, mcp: !pos[1] };
  initDiag({ proc: ['daemon', 'serve', 'tui', 'mcp'].includes(cmd) ? cmd : 'cli', memory: !!longLived[cmd] });
}

/** Prints an error and sets a failing exit code (the process still ends normally). */
function fail(msg) {
  console.error(msg);
  process.exitCode = 1;
}
if (flags.dir === true) {
  console.error('✖ --dir needs a path');
  process.exit(1);
}
// 173 e2: --dir @assistant = the Assistant's folder (the Inbox's automations; never a registered project)
const projectDir = flags.dir === '@assistant' ? assistantDir() : path.resolve(flags.dir || findProjectDir());

const hasConfig = (dir) => fs.existsSync(configPath(dir));

function projectCommand(dir) {
  return loadConfig(dir).config?.command || defaultCommand();
}

function checkCommand(dir) {
  const c = projectCommand(dir);
  if (!commandExists(c)) {
    console.error(`✖ Command "${c}" not found in PATH. Change the "command" field in ${CONFIG_NAME} or install Claude Code: domek agents install claude`);
    process.exit(1);
  }
}

function findRun(ref) {
  const runs = listRuns(projectDir);
  if (!ref || ref === 'last') return runs.find((r) => r.sessionId);
  return runs.find((r) => r.id === ref || r.id.startsWith(ref) || r.sessionId === ref || r.sessionId?.startsWith(ref));
}

/**
 * a folder with its own domek.json is added (domek in the folder, add, init, daemon/serve --dir). A file domek.sh did
 * not write (tasks, its own command…) is never approved in the dark: the tasks are listed and the user is asked
 * [y/N] (--yes approves – for scripts). Without a terminal (daemon/serve --dir, pipes) nothing is asked: the project
 * waits for approval. → true when the project may run.
 */
async function reviewFolder(dir, { interactive = !!(process.stdin.isTTY && process.stdout.isTTY) } = {}) {
  registerProject(dir);
  if (projectApproval(dir, fileConfig(dir).config).approved) return true;
  const v = approvalView(dir);
  console.log(`\n${CONFIG_NAME} in ${dir} was not written by domek.sh (or changed outside it) – its automations wait for your approval:`);
  for (const l of approvalLines(v, { full: true })) console.log(l);
  let yes = flags.yes === true;
  if (!yes && interactive) {
    const rl = (await import('node:readline/promises')).createInterface({ input: process.stdin, output: process.stdout });
    yes = /^(y|yes|t|tak)$/i.test((await rl.question('Approve these automations? [y/N] ')).trim());
    rl.close();
  }
  if (!yes) {
    console.log(`○ not approved – nothing in it runs until you approve it in the app or: domek projects approve "${dir}"`);
    return false;
  }
  try {
    approveProject(dir, v.sig);
    console.log(`✔ approved${flags.yes === true ? ' (--yes)' : ''}`);
    return true;
  } catch (e) {
    console.log(`✖ ${e.message}`);
    return false;
  }
}

async function tui() {
  if (!process.stdin.isTTY) {
    console.error('✖ The TUI needs a terminal. For background use: domek daemon');
    process.exit(1);
  }
  await askUpdateModeOnce();
  const { showTui } = await import('../src/tui.js');
  // the current folder with domek.json is registered and preselected on the dashboard (075 e2: tasks domek.sh did not
  // write are listed for approval first)
  if (hasConfig(projectDir)) await reviewFolder(projectDir);
  // background daemon keeps the schedules running after this window is closed
  ensureDaemon(fileURLToPath(import.meta.url));
  turnOffAutoEndOnce(); // sessions end only by hand
  const hub = new Hub({ mode: 'tui' }).start();
  const cleanup = () => hub.stop();
  process.on('exit', cleanup);
  process.on('SIGTERM', () => process.exit(0));
  process.on('SIGHUP', () => process.exit(0));

  // During a Claude / editor session (spawnSync blocks the event loop) a temporary daemon takes over the schedule.
  const withHandoff = (fn) => {
    hub.stop();
    const helper = spawn(process.execPath, [fileURLToPath(import.meta.url), "daemon", "--quiet"], { detached: true, stdio: "ignore" });
    helper.unref();
    try {
      return fn();
    } finally {
      try {
        process.kill(helper.pid, "SIGTERM");
      } catch {}
      hub.start();
    }
  };

  const idx = listProjects().indexOf(canon(projectDir));
  let ui = { screen: 'projects', psel: 0, ...(idx >= 0 ? { pdir: canon(projectDir) } : {}) }; // the list is sorted by activity – the cursor finds the folder by path
  for (;;) {
    const action = await showTui(hub, ui);
    if (action.type === 'resume') {
      ui = action.ui;
      process.stdout.write(`\x1b[2J\x1b[H▶ Opening session "${action.run.name}" (${action.run.sessionId}). Exiting Claude returns to domek.sh.\n\n`);
      withHandoff(() => resumeSession(action.run));
      process.stdout.write('\x1b[2J\x1b[H');
      continue;
    }
    if (action.type === 'claude') {
      ui = action.ui;
      const [bin, ...pre] = commandParts(action.command);
      process.stdout.write(`\x1b[2J\x1b[H▶ Claude (domek skill) in ${action.dir}. When the automation is saved you'll be taken back to domek automatically (or type /exit).\n\n`);
      // Async spawn: the schedules keep running in this process; Claude signals "done" by creating DOMEK_RETURN_FILE.
      const retDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-return-'));
      const returnFile = path.join(retDir, 'done');
      const returned = await new Promise((resolve) => {
        const child = spawn(bin, [...pre, ...ADD_WITH_CLAUDE_ARGS, action.prompt || addWithClaudePrompt(action.dir)], { cwd: action.dir, stdio: 'inherit', env: cleanAgentEnv(process.env, envPair('RETURN_FILE', returnFile)) });
        let signalled = false;
        const poll = setInterval(() => {
          if (!signalled && fs.existsSync(returnFile)) {
            signalled = true;
            setTimeout(() => child.kill('SIGTERM'), 3000); // let Claude finish printing the summary
          }
        }, 500);
        child.on('error', () => {
          clearInterval(poll);
          resolve(false);
        });
        child.on('exit', () => {
          clearInterval(poll);
          resolve(signalled);
        });
      });
      fs.rmSync(retDir, { recursive: true, force: true });
      try {
        hub.get(action.dir).reload();
      } catch {}
      ui = { ...ui, notice: returned ? { text: action.prompt ? '✓ back from Claude – the automation was updated' : '✓ back from Claude – the new automation is on the list', color: 'green' } : null };
      process.stdout.write('\x1b[2J\x1b[H');
      continue;
    }
    if (action.type === 'editor') {
      ui = action.ui;
      // private temp dir (0700) – the prompt may be sensitive and a fixed name in /tmp could be pre-created
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-prompt-'));
      const tmp = path.join(tmpDir, 'prompt.md');
      fs.writeFileSync(tmp, ui.form.values.prompt || '', { mode: 0o600 });
      const editor = process.env.VISUAL || process.env.EDITOR || 'nano';
      withHandoff(() => spawnSync(editor, [tmp], { stdio: 'inherit', shell: /\s/.test(editor) }));
      try {
        ui = { ...ui, form: { ...ui.form, values: { ...ui.form.values, prompt: fs.readFileSync(tmp, 'utf8').trim() } } };
      } catch {}
      fs.rmSync(tmpDir, { recursive: true, force: true });
      process.stdout.write('\x1b[2J\x1b[H');
      continue;
    }
    if (action.type === 'update') {
      // Ink is gone: git/npm print straight to this terminal, then domek ends (the new code needs a fresh start).
      hub.stop();
      process.stdout.write('\x1b[2J\x1b[H▶ Updating domek.sh …\n\n');
      const { runUpdate } = await import('../src/server/update.js');
      const r = await runUpdate({ dir: appDir() });
      console.log(`\n${r.message}`);
      // every daemon / serve still on the old code is stopped; the next domek / the app starts fresh ones
      if (r.ok) await stopOldCli();
      process.exit(r.ok ? 0 : 1);
    }
    break;
  }
  hub.stop();
  process.exit(0);
}

async function daemon() {
  const sub = pos[1];
  adoptAgentPaths(); // an agent in ~/.local/bin (official installers) runs even when PATH lacks that folder
  if (sub === 'stop') {
    // the serve the daemon keeps running goes with it (a serve you started yourself stays)
    const daemonWas = daemonPid();
    const s = stopAutoServe();
    const done = [daemonWas, s ? findServer()?.pid : null]; // signalled here – not reported twice below
    console.log(stopDaemon() ? `✓ background daemon stopped${s ? ' (and its domek serve)' : ''}` : s ? '✓ background domek serve stopped' : '○ background daemon is not running');
    // a daemon / serve from before 120 (no record in ~/.domek/running – "version unknown") goes too
    await stopOldCli({ filter: (p) => !p.recorded && !done.includes(p.pid), indent: '' });
    return;
  }
  if (sub === 'status') {
    const srv = findServer();
    if (srv) console.log(`● domek serve hosts the shared sessions (pid ${srv.pid}, ${srv.host}:${srv.port})`);
    const pid = daemonPid();
    console.log(pid ? `● background daemon running (pid ${pid}), log: ${path.join(homeDir(), 'daemon.log')}` : '○ background daemon is not running (it starts with domek, or: domek daemon --background)');
    return printProcessVersions([pid, srv?.pid]);
  }
  // without --dir: all registered projects (new ones are picked up on the fly); only one such daemon per user
  if (!flags.dir) {
    if (!claimDaemon()) {
      if (!flags.quiet) console.log(`○ a background daemon is already running (pid ${daemonPid()})`);
      return process.exit(0);
    }
    process.on('exit', releaseDaemon);
  }
  if (flags.dir && hasConfig(projectDir)) await reviewFolder(projectDir, { interactive: false }); // never asks here
  turnOffAutoEndOnce(); // sessions end only by hand
  const hub = new Hub({ mode: 'daemon', echo: !flags.quiet, only: flags.dir ? projectDir : null }).start();
  if (!flags.quiet) {
    console.log(`domek.sh daemon · projects: ${hub.engines.size}`);
    for (const e of hub.engines.values()) console.log(`  ${e.isOwner ? '●' : '○'} ${e.projectDir}${e.isOwner ? '' : e.lockInfo ? ` (handled by another process, pid ${e.lockInfo.pid})` : e.idle?.() ? ' (no automations)' : ''}`);
  }
  // the shared sessions (PTYs of the app, `domek claude`, the phone) live in domek serve – keep one running;
  // checked again every minute (a serve that was stopped comes back), backing off while it cannot start (port in use)
  let serveTimer = null;
  if (!flags.dir) {
    const me = fileURLToPath(import.meta.url);
    const MIN = 60 * 1000;
    let wait = MIN;
    let spawned = false;
    const keepServe = () => {
      try {
        const up = !!findServer();
        // the serve started last time is not there: it did not come up (port in use…) – try less often
        wait = up ? MIN : spawned ? Math.min(wait * 2, 30 * MIN) : wait;
        spawned = !up && !!ensureServe(me);
      } catch {}
      serveTimer = setTimeout(keepServe, wait);
      serveTimer.unref?.();
    };
    keepServe();
  }
  // the code on disk changed (an update, git pull / merge) – the daemon goes onto it once nothing runs: started in
  // the background → it starts itself again; under launchd / systemd → a non-zero exit and the supervisor restarts it;
  // in a terminal (or --dir, the TUI's helper) → only a note
  let stopWatch = () => {};
  let stopAuto = () => {};
  if (!flags.dir) {
    recordProcess('daemon');
    // automatic updates (when chosen): once nothing works – then the watcher below moves this daemon onto the new code
    stopAuto = startAutoUpdates({ activity: () => ({ busy: hub.busy() }), onLog: (l) => console.log(`${new Date().toISOString()} ${l}`) });
    let told = false;
    stopWatch = watchCode({
      onStale: (s) => {
        const sup = supervised();
        if (!sup && !flags.background) {
          if (!told && !flags.quiet) console.log(`\n○ domek.sh was updated (${s.version || 'new code'}) – restart this daemon to use it`);
          told = true;
          return;
        }
        if (hub.busy()) return; // a run is going – checked again next minute
        console.log(`${new Date().toISOString()} code updated (${s.startedWith || '?'} → ${s.version || '?'}) – ${sup ? `exiting for ${sup} to restart` : 'restarting'}`);
        clearTimeout(serveTimer);
        stopWatch();
        hub.stop();
        releaseDaemon(); // the new one must be able to claim the pid file
        if (sup) process.exit(75);
        respawnSelf('daemon.log');
        process.exit(0);
      },
    });
  }
  const bye = () => {
    clearTimeout(serveTimer);
    stopWatch();
    hub.stop();
    process.exit(0);
  };
  process.on('SIGINT', bye);
  process.on('SIGTERM', bye);
}

/** which code the running daemon / serve / app run – "old code" when the disk has newer (they restart onto it). */
function printProcessVersions(pids = []) {
  const recs = runningProcesses();
  const disk = diskStamp();
  console.log(`  code on disk: ${disk?.version || '?'} (${disk?.hash || '?'})`);
  for (const r of recs) console.log(`  ${r.stale ? '⚠' : '✓'} ${r.kind.padEnd(6)} pid ${r.pid}  ${r.version || '?'}  started ${r.startedAt}${r.stale ? '  – runs OLD code (restarts onto the new one when idle, or use Restart in the app)' : ''}`);
  for (const pid of pids) if (pid && !recs.some((r) => r.pid === pid)) console.log(`  ⚠ pid ${pid}: version unknown – started before this check existed (older code); restart it: domek daemon stop, then domek`);
}

/** domek serve – the app UI in a browser + the schedules of all projects (like the daemon, same locks). */
async function serve() {
  adoptAgentPaths(); // 051
  const { startServer, serveToken, isLoopback, tailscaleAddresses, DEFAULT_PORT, listSessions, revokeSession, rotateServeToken } = await import('../src/server/serve.js');
  const { createPairCode } = await import('../src/server/serve-auth.js');
  const sub = pos[1];
  if (sub === 'rotate-token' || flags['rotate-token']) {
    const r = rotateServeToken();
    console.log(`✓ rotated serve token and revoked ${r.revokedSessions} paired device session(s)`);
    console.log('  a running serve (also one started with --token) switches to it; its open connections close within ~10 s');
    if (process.stdout.isTTY) console.log(`  new token: ${r.token}`);
    else console.log(`  run \`${CMD} serve --show-token\` to print it`);
    return;
  }
  if (sub === 'devices' || flags.devices) {
    const list = listSessions();
    if (!list.length) return console.log('No paired devices.');
    for (const d of list) console.log(`${d.id}  ${d.remote ? 'remote' : 'local '}  last=${d.lastSeenAt}  expires=${d.expiresAt}  ${d.ua || ''}`);
    return;
  }
  if (sub === 'revoke' || flags.revoke !== undefined) {
    const target = sub === 'revoke' ? pos[2] || 'all' : typeof flags.revoke === 'string' && flags.revoke ? flags.revoke : 'all';
    const r = revokeSession(target);
    console.log(r.all ? `✓ revoked all paired device sessions (${r.removed}) and pending pairing codes` : r.removed ? `✓ revoked ${target}` : `no active device session "${target}"`);
    if (r.removed) console.log(`  its open connections and push subscriptions end within ~10 s; a lost phone may have copied the token – also run \`${CMD} serve rotate-token\``);
    return;
  }
  // 128 (P2-8): a one-time pairing link for a phone / another computer – the master token never goes into a remote URL
  if (sub === 'pair' || flags.pair) {
    const { pairingInfo } = await import('../src/server/tailscale.js');
    const pHost = typeof flags.host === 'string' ? flags.host : '127.0.0.1';
    const pPort = flags.port === undefined ? servePort() ?? DEFAULT_PORT : Number(flags.port);
    let tok;
    try {
      tok = serveToken(flags.token).token;
    } catch (e) {
      console.error(`✖ ${e.message}`);
      process.exit(1);
    }
    if (!process.stdout.isTTY) return console.log('pairing code not printed (output is not a terminal) – run it in a terminal, or use "Connect phone" in the app');
    const info = await pairingInfo({ port: pPort, host: pHost, token: tok });
    const remote = info.urls.filter((u) => u.kind !== 'local');
    console.log(`One-time pairing code (works once, until ${new Date(info.pairExpiresAt).toLocaleTimeString()}): ${info.pairCode}`);
    for (const u of remote) console.log(`  ${u.label}: ${u.url}`);
    if (!remote.length) console.log(`  open your server's address with ?pair=<code>, e.g. https://<machine>.<tailnet>.ts.net/?pair=${info.pairCode} (after \`tailscale serve --bg ${pPort}\`)`);
    console.log('  a paired device gets full access to this account (terminal included), like SSH – lost it? run `' + CMD + ' serve rotate-token`');
    return;
  }
  const host = typeof flags.host === 'string' ? flags.host : '127.0.0.1';
  const port = flags.port === undefined ? servePort() ?? DEFAULT_PORT : Number(flags.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    console.error(`✖ --port must be a number 0–65535 (got "${flags.port}")`);
    process.exit(1);
  }
  const loopback = isLoopback(host);
  const noToken = !!flags['no-token'];
  if (noToken && !loopback) {
    console.error('✖ --no-token is only allowed on a loopback address (--host 127.0.0.1 / ::1 / localhost)');
    process.exit(1);
  }
  let token = null;
  let source = 'none';
  if (!noToken || flags['show-token']) {
    try {
      ({ token, source } = serveToken(flags.token));
    } catch (e) {
      console.error(`✖ ${e.message}`);
      process.exit(1);
    }
  }
  if (flags['show-token']) return console.log(source === 'flag' ? token : `${token}\n(saved in ${path.join(homeDir(), 'config.json')} as "serveToken")`);
  if (flags.dir && hasConfig(projectDir)) await reviewFolder(projectDir, { interactive: false }); // never asks here
  turnOffAutoEndOnce(); // sessions end only by hand
  const hub = new Hub({ mode: 'serve', echo: !flags.quiet, only: flags.dir ? projectDir : null }).start();
  let srv;
  // "Restart" after an update from the web UI: a plain process stops (a respawned child would lose this terminal
  // and Ctrl+C) – start domek serve again; under systemd the page shows `systemctl restart …` instead
  const onRestart = async () => {
    console.log('\n✓ domek.sh was updated from the web UI – the server stops now; start it again: domek serve');
    await srv?.close();
    process.exit(0);
  };
  // started by the daemon / the app (serve-auto.pid) – it may start itself again onto new code; one you started
  // in a terminal is never respawned (it would lose the terminal): the page shows the bar, Restart stops it
  startStamp();
  let stopWatch = () => {};
  const isAuto = () => {
    try {
      return Number(fs.readFileSync(autoServePidFile(), 'utf8').trim()) === process.pid;
    } catch {
      return false;
    }
  };
  const respawn = async () => {
    console.log(`${new Date().toISOString()} code updated – domek serve starts again (sessions sleep and wake in the new one)`);
    stopWatch();
    await srv?.close(); // live sessions are saved asleep, the new serve adopts them
    const pid = respawnSelf('serve.log');
    try {
      fs.writeFileSync(autoServePidFile(), String(pid));
    } catch {}
    process.exit(0);
  };
  const codeUpdate = { staleInfo: () => codeStale(), staleKind: isAuto() ? 'respawn' : null, restartStale: isAuto() ? respawn : null };
  try {
    srv = await startServer({ hub, host, port, token, tokenFromConfig: source !== 'flag', noToken, allowInsecureLan: !!flags['allow-insecure-lan'], appDir: appDir(), onRestart, codeUpdate });
  } catch (e) {
    hub.stop();
    console.error(e.code === 'EADDRINUSE' ? `✖ port ${port} is already in use – try --port <other>` : `✖ ${e.message}`);
    process.exit(1);
  }
  // the token goes only to a terminal – not into journald / log files when stdout is redirected
  const showSecret = !!process.stdout.isTTY;
  // the master token only in a link to this machine (127.0.0.1): it signs the browser here in as local (a pairing code
  // would mark it a remote device and lock it out of the local-only settings)
  const withToken = (u) => (noToken ? u : showSecret ? `${u}?token=${encodeURIComponent(token)}` : `${u}?token=<token>`);
  // 128 (P2-8): a link for another device carries one single-use pairing code (10 min) – never the master token, which
  // would stay in the phone's browser history and travel over plain HTTP
  let pairQ = null;
  const pairLink = (u) => {
    if (noToken) return u;
    if (!showSecret) return u;
    if (!pairQ) pairQ = `?pair=${encodeURIComponent(createPairCode().code)}`;
    return `${u}${pairQ}`;
  };
  const pairNote = () => {
    if (noToken) return;
    console.log(showSecret ? `          (one pairing code: works once, for 10 min – a new one: \`${CMD} serve pair\` or "Connect phone" in the app)` : `          (pair a device: \`${CMD} serve pair\` in a terminal, or "Connect phone" in the app)`);
  };
  const wildcard = host === '0.0.0.0' || host === '::' || host === '';
  console.log(`domek.sh serve · projects: ${hub.engines.size} · pid ${process.pid}`);
  for (const e of hub.engines.values()) console.log(`  ${e.isOwner ? '●' : '○'} ${e.projectDir}${e.isOwner ? '' : e.lockInfo ? ` (handled by another process, pid ${e.lockInfo.pid})` : e.idle?.() ? ' (no automations)' : ''}`);
  console.log('');
  if (noToken) {
    console.log(`  open:   ${srv.url}`);
    console.log('  ⚠ --no-token: NO access token. Every program on this machine (and every user who can reach 127.0.0.1)');
    console.log('    can run commands as you through this server. Do not put a reverse proxy in front of it.');
  } else if (wildcard) {
    const ts = tailscaleAddresses();
    console.log(`  ⚠ listening on ALL network interfaces (${host || '0.0.0.0'}) – anyone who can reach port ${srv.port} gets the login page; only the token protects it.`);
    console.log('    Prefer --host <Tailscale IP> or tailscale serve, and never forward this port from the internet.');
    for (const a of [...ts, os.hostname()]) console.log(`  open:   ${pairLink(`http://${a}:${srv.port}/`)}`);
    pairNote();
    console.log(`  here:   ${withToken(`http://127.0.0.1:${srv.port}/`)}`);
  } else if (loopback) {
    console.log(`  open:   ${withToken(srv.url)}`);
  } else {
    console.log(`  open:   ${pairLink(srv.url)}`);
    pairNote();
  }
  if (!noToken && !showSecret) console.log('  token:  not printed (output is not a terminal) – run `domek serve --show-token` to see it');
  if (!srv.terminal) console.log('  terminal: off – node-pty / xterm not installed (npm install in the domek folder); everything else works');
  else if (srv.local?.sock) console.log('  shared sessions: domek claude / domek hermes / domek shell in any terminal on this Mac – the same session here and on the phone (domek attach)');
  else if (srv.local?.reason) console.log(`  shared sessions: off – ${srv.local.reason}`);
  console.log('');
  console.log(`  Tailscale: tailscale serve --bg ${srv.port}  → https://<machine>.<tailnet>.ts.net/  (HTTPS inside your tailnet; pair a phone: \`${CMD} serve pair\` or "Connect phone", then add to the home screen)`);
  console.log(`         or: domek serve --host <this machine's 100.x address>${tailscaleAddresses().length ? ` (${tailscaleAddresses().join(', ')})` : ''}`);
  console.log('  stop: Ctrl+C');
  recordProcess('serve', { port: srv.port });
  // automatic updates (when chosen): this serve's sessions and runs count as work; it also updates where no daemon runs
  const stopAuto = flags.dir ? () => {} : startAutoUpdates({ activity: () => ({ busy: hub.busy(), sessions: srv.terminals?.terms?.list?.() || [] }), onLog: (l) => console.log(`${new Date().toISOString()} ${l}`) });
  // new code on disk – an auto-started serve with no live session and nothing running restarts by itself;
  // otherwise the page shows "domek.sh was updated – Restart" (snapshot.codeUpdate)
  let told = false;
  stopWatch = watchCode({
    onStale: (s) => {
      const live = (srv.terminals?.terms?.list?.() || []).filter((t) => !t.sleeping).length;
      const auto = isAuto() && !supervised();
      if (auto && !live && !hub.busy() && srv.updates?.codeUpdate()) return void respawn();
      if (!told) console.log(`\n○ domek.sh was updated (${s.version || 'new code'}) – ${auto ? `restarts once ${live ? 'no session is live' : 'nothing runs'}, or use Restart in the app` : 'restart domek serve to use it (the app shows a Restart bar)'}`);
      told = true;
    },
  });
  const bye = async () => {
    stopWatch();
    stopAuto();
    await srv.close();
    process.exit(0);
  };
  process.on('SIGINT', bye);
  process.on('SIGTERM', bye);
}

function list() {
  const { schedules, error } = loadConfig(projectDir);
  if (error) fail(`✖ ${error}`);
  if (schedules.some((s) => s.error)) process.exitCode = 1; // the skill validates with `domek list`
  if (!schedules.length) return console.log(`No tasks in ${configPath(projectDir)}`);
  for (const s of schedules) {
    const n = s.parsed && s.enabled ? nextRun(s.parsed) : null;
    console.log(
      `${s.error ? '✖' : s.enabled ? '●' : '○'} ${s.id.padEnd(24)} ${(s.parsed ? describeSchedule(s.parsed) + (s.webhook ? ' + webhook' : '') : s.webhook && !s.error ? 'webhook' : String(s.schedule)).padEnd(26)} next: ${n ? formatWhen(n) : '—'}${s.error ? `  (${s.error})` : ''}`,
    );
    if (s.warning) console.log(`  ⚠ ${s.warning}`);
  }
}

function history() {
  // --all: every project, from the global copy in ~/.domek/history
  const runs = (flags.all ? listGlobalRuns() : listRuns(projectDir)).slice(0, Number(flags.n || pos[1] || 20));
  for (const r of runs) {
    if (flags.all) console.log(`[${path.basename(r.project || '?')}]`);
    const v = r.verify?.state === 'done' ? r.verify.status.toUpperCase() : r.verify ? 'checking' : '';
    console.log(`${String(r.status || '?').padEnd(11)} ${v.padEnd(11)} ${formatWhen(new Date(r.startedAt)).padEnd(16)} ${String(r.name || r.scheduleId || '').padEnd(24)} ${r.id}${r.costUsd != null ? `  $${r.costUsd.toFixed(4)}` : ''}`);
    const txt = String((r.status === 'success' ? r.result : r.error || r.result) || '').replace(/\s+/g, ' ').slice(0, 140);
    if (txt) console.log(`            ${txt}`);
    if (r.status === 'waiting_input') console.log(`            waiting for input: ${(r.waitingFor || []).join(', ') || '?'} – answer in the Inbox (app / domek serve)`);
    if (r.missingOutputs?.length) console.log(`            ${r.missingOutputs.map((n) => `missing output: ${n}`).join('; ')}`);
    if (r.verify?.summary) console.log(`            verification: ${r.verify.summary.replace(/\s+/g, ' ').slice(0, 160)}`);
    if (flags.steps && r.verify?.steps?.length) for (const s of r.verify.steps) console.log(`              · ${s}`);
    if (r.verify?.suggestions?.length) for (const s of r.verify.suggestions) console.log(`            💡 ${s}`);
  }
}

async function runCmd() {
  const id = pos[1];
  if (!id) return fail('usage: domek run <task-id>');
  const engine = new Engine(projectDir, { mode: 'cli' });
  const s = engine.schedules.find((x) => x.id === id || x.name === id);
  if (!s) return fail(`✖ no task "${id}". Available: ${engine.schedules.map((x) => x.id).join(', ') || '(none)'}`);
  if (s.agent !== 'claude') {
    // (108: the install hint names Hermes only – kept as it was; AGENT_SETUP has an installer for every agent)
    if (!commandExists(s.command)) return fail(`✖ ${AGENT_LABELS[s.agent]} ("${commandParts(s.command)[0]}") not found in PATH. Install it${s.agent === 'hermes' ? ' (domek agents install hermes)' : ''} or set "command" on the task.`);
  } else checkCommand(projectDir);
  let started;
  try {
    started = engine.runNow(s.id);
  } catch (e) {
    return fail(`✖ ${e.message}`);
  }
  const { run, done } = started;
  console.log(`▶ ${run.id} · ${run.agent !== 'claude' ? `${AGENT_LABELS[run.agent]} (session id when it ends)` : `session ${run.sessionId}`}`);
  if (flags['no-wait']) return process.exit(0);
  setInterval(() => {}, 1000); // the claude process is detached (unref) – keep the event loop alive until it ends
  let r = await done;
  console.log(`${r.status}${r.costUsd != null ? ` · ${r.costUsd.toFixed(4)}` : ''}${r.billing?.label ? ` · billed to ${r.billing.label}` : ''}\n\n${r.result || r.error || ''}`);
  if (r.status === 'waiting_input') {
    // not an error: the run goes on once the Inbox (app / domek serve) has the answers
    console.log(`\nWAITING FOR INPUT: ${(r.waitingFor || []).join(', ')} – answer in the Inbox; the run then continues.`);
    process.exit(0);
  }
  if (r.verify) {
    if (r.verify.state === 'checking') process.stdout.write(`\n… verifying (${r.verify.model})`);
    while (r.verify.state === 'checking') {
      await new Promise((ok) => setTimeout(ok, 1000));
      r = listRuns(projectDir).find((x) => x.id === r.id) || r;
    }
    console.log(`\nVERIFICATION: ${r.verify.status.toUpperCase()} – ${r.verify.summary || r.error || ''}`);
  }
  console.log(`\nOpen the session: domek resume ${r.id}`);
  process.exit(r.status === 'success' && (r.verify?.status ?? 'done') !== 'error' ? 0 : 1);
}

/** domek hook url|rotate|test <id> – the webhook address of a task (token in ~/.domek/hooks.json). */
async function hookCmd() {
  const { ensureHook, rotateHook, hookUrl, hooksAddress, urlHost } = await import('../src/server/hooks.js');
  const [sub, id, file] = [pos[1], pos[2], pos[3]];
  if (!['url', 'rotate', 'test'].includes(sub) || !id) return fail('usage: domek hook url <task-id>          print the webhook address (creates the token)\n       domek hook rotate <task-id>       new token – the old address stops working\n       domek hook test <task-id> [file]  send a test request (file = body, default {"test":true}) to the running daemon');
  const { schedules, config, error } = loadConfig(projectDir);
  if (error) return fail(`✖ ${error}`);
  const s = schedules.find((x) => x.id === id || x.name === id);
  if (!s) return fail(`✖ no task "${id}" in ${configPath(projectDir)}. Available: ${schedules.map((x) => x.id).join(', ') || '(none)'}`);
  const notes = [];
  if (!s.webhook) notes.push(`⚠ the task has no "webhook": true in ${CONFIG_NAME} – requests get 404 until you add it`);
  if (!s.enabled) notes.push('⚠ the task is disabled – requests get 404');
  if (s.error) notes.push(`⚠ the task is invalid (${s.error}) – requests get 404`);
  if (s.warning) notes.push(`⚠ ${s.warning}`);
  if (!projectApproval(projectDir, config).approved) notes.push(`⚠ the project waits for approval – requests get 404 until: domek projects approve ${projectDir}`);
  if (sub === 'url' || sub === 'rotate') {
    const h = sub === 'rotate' ? rotateHook(projectDir, s.id) : ensureHook(projectDir, s.id);
    const { host, port } = hooksAddress();
    console.log(hookUrl(h));
    console.error(`  POST this address (the token is part of it – keep it secret)${sub === 'rotate' ? '; the old address stopped working' : ''}`);
    console.error(`  or: POST http://${urlHost(host)}:${port}/hooks/${h.key} with "Authorization: Bearer <the last part of the address>"`);
    if (!daemonPid()) notes.push('○ the background daemon is not running – webhooks are served by it: domek daemon --background (or just run domek)');
    for (const n of notes) console.error(`  ${n}`);
    return;
  }
  let body = JSON.stringify({ test: true, source: 'domek hook test', at: new Date().toISOString() });
  if (file) {
    try {
      body = fs.readFileSync(path.resolve(file));
    } catch (e) {
      return fail(`✖ cannot read ${file}: ${e.message}`);
    }
  }
  for (const n of notes) console.error(n);
  const h = ensureHook(projectDir, s.id);
  const { host, port } = hooksAddress();
  let res;
  try {
    res = await fetch(hookUrl(h), { method: 'POST', headers: { 'Content-Type': 'application/json', 'User-Agent': 'ccs-hook-test' }, body });
  } catch (e) {
    const why = e.cause?.code || e.code || e.message;
    return fail(
      `✖ no webhook listener on ${urlHost(host)}:${port} (${why}).\n  ${daemonPid() ? `The daemon runs (pid ${daemonPid()}) but does not listen: it starts the listener only when a project has a task with "webhook": true (checked every few seconds), or the port is taken – see ${path.join(homeDir(), 'daemon.log')}` : 'The background daemon is not running – start it: domek daemon --background (or just run domek)'}`,
    );
  }
  const text = (await res.text()).trim();
  console.log(`${res.status} ${text}`);
  if (res.status === 404) console.error('  404: unknown address, wrong token, or the task is disabled / invalid / without "webhook": true');
  if (res.status >= 300) process.exitCode = 1;
}

function resumeCmd() {
  const r = findRun(pos[1]);
  if (!r) return fail('✖ run not found');
  if (noSessionReason(r)) return fail(`✖ ${noSessionReason(r)}`);
  if (flags.print) return console.log(resumeCommand(r));
  console.log(`▶ ${r.name} · ${r.sessionId}`);
  const res = resumeSession(r);
  process.exit(res.status ?? 0);
}

// domek rename <runId|sessionId> "<name>" [--dir <project>]: a name that stays (030); "" = back to the automatic one
async function renameCmd() {
  const usage = `usage: domek rename <runId|sessionId> "<name>" [--dir <project>]
  Gives a history entry (chat, terminal session, run) or a session started outside ${APP_NAME} (Claude Code / Hermes
  session id) a name that stays: the first prompt, the summary and Continue never change it. Claude Code gets it too
  (--name) when ${APP_NAME} runs the session again. An empty name ("") brings the automatic name back.`;
  if (flags.help || flags.h) return console.log(usage);
  const ref = pos[1];
  const name = pos[2];
  if (!ref || name === undefined || pos.length > 3) return fail(usage);
  const { renameSession } = await import('../src/files/rename.js');
  let r;
  try {
    r = renameSession(projectDir, ref, name);
  } catch (e) {
    return fail(`✖ ${e.message}`);
  }
  if (!r.ok) return fail(`✖ ${r.error}`);
  console.log(r.locked ? `✔ "${r.name}" (${r.id}) – the name stays` : `✔ ${r.id}: back to the automatic name "${r.name}"`);
}

// domek inbox: what waits for you across projects – input requests, missing outputs, new outputs (028)
async function inboxCmd() {
  if (flags.help || flags.h) return console.log(`usage: domek inbox [--json]
  Lists what automations wait for: questions (request_input) and required outputs a run did not deliver.
  Answer a question with: domek answer <runId> <requestId|name> "<text>" | --choice <option> | --file <path>
  Chat approvals (mode ask) are answered in the app.`);
  const { inboxItems } = await import('../src/mcp/io.js');
  const items = inboxItems({ projects: listProjects() }).filter((i) => i.type !== 'output'); // only what needs you
  items.unshift(...(await import('../src/core/billing.js')).billingItems(listProjects())); // runs stopped for paid API
  if (flags.json) return console.log(JSON.stringify(items, null, 2));
  if (!items.length) return console.log('✔ Nothing waits for you.');
  const label = { input: '? needs your answer', missing_output: '✗ missing output', output: '● new output', paid_api: '$ paid API stopped' };
  for (const it of items) {
    console.log(`${label[it.type] || it.type} · ${it.project} · ${it.automation || ''} · ${formatWhen(new Date(it.since))}`);
    if (it.type === 'input') {
      console.log(`    ${it.question}${it.inputType === 'choice' ? `  [${(it.options || []).join(' | ')}]` : it.inputType === 'file' ? '  [file]' : ''}`);
      console.log(`    domek answer ${it.runId} ${it.name || it.requestId} ${it.inputType === 'choice' ? '--choice <option>' : it.inputType === 'file' ? '--file <path>' : '"<text>"'}`);
    } else if (it.type === 'paid_api') console.log(`    ${it.question} – the run ${it.runId} was billed to ${it.billing}. Approve in the app (Inbox) or set "allowPaidApi": true in domek.json`);
    else if (it.type === 'output') console.log(`    ${it.name}${it.file ? `: ${it.file}` : it.value ? `: ${it.value.slice(0, 120)}` : ''}  (run ${it.runId})`);
    else console.log(`    run ${it.runId}`);
  }
}

// domek catchup: what is going on in every active session (071, src/catchup.js) – the terminals of a running
// domek serve through its local socket, chats and runs from the projects' files; --ai: 2–3 sentences per session
async function catchupCmd() {
  if (flags.help || flags.h) return console.log(`usage: domek catchup [--ai] [--json]
  Every active session (as in Active of the app): state and since when, your last message, the agent's last answer,
  the last tool, what it waits for; a shell: the last lines of its screen. --ai: a short summary by a small model
  (Claude haiku) per session (shells are never sent to a model).`);
  const c = await import('../src/sessions/catchup.js');
  const { createRemoteTerms } = await import('../src/sessions/remote-terms.js');
  const remote = createRemoteTerms();
  const hub = new Hub({ mode: 'list' });
  hub.sync(); // configs only – nothing starts
  const deps = { hub, liveTerms: await remote.list(), detail: async (ids) => (await remote.call('pty:catchup', [ids]))?.details || [] };
  let b = await c.buildCatchup(deps);
  if (flags.ai) {
    c.startCatchupAi(b, b.view.items.filter((i) => i.ai.sig).map((i) => i.id));
    const end = Date.now() + 3 * 60_000;
    for (;;) {
      await new Promise((ok) => setTimeout(ok, 400));
      b = await c.buildCatchup(deps);
      if (!b.view.items.some((i) => i.ai.state === 'running') || Date.now() > end) break;
    }
  }
  remote.close();
  const v = b.view;
  if (flags.json) return console.log(JSON.stringify(v, null, 2));
  const ago = (t) => {
    const m = Math.max(0, Math.round((Date.now() - Date.parse(t)) / 60_000));
    return !t ? '' : m < 1 ? 'just now' : m < 60 ? `${m} min` : m < 2880 ? `${Math.round(m / 60)} h` : `${Math.round(m / 1440)} days`;
  };
  const mark = { working: '●', waiting: '!', idle: '○', sleeping: 'z' };
  console.log(`${v.line}\n`);
  for (const i of v.items) {
    console.log(`${mark[i.state] || '·'} ${i.stateText}${i.since ? ` (${ago(i.since)})` : ''} · ${i.project} · ${i.title} [${i.agent}]${i.suggestEnd ? '  – idle long: end it?' : ''}`);
    if (i.ai?.text) console.log(`    ${i.ai.state === 'stale' ? '(older) ' : ''}${i.ai.text}`);
    else if (i.ai?.state === 'failed') console.log(`    (no summary: ${i.ai.error})`);
    if (i.waitingFor) console.log(`    waits for: ${i.waitingFor.kind}${i.waitingFor.text ? ` – ${i.waitingFor.text}` : ''}`);
    if (i.lastUser) console.log(`    you:   ${i.lastUser}`);
    if (i.lastAgent) console.log(`    agent: ${i.lastAgent}`);
    if (i.lastTool) console.log(`    tool:  ${i.lastTool.name} ${i.lastTool.summary || ''}`);
    for (const l of i.screen || []) console.log(`    | ${l}`);
  }
}

// domek overview: all projects at a glance – next runs, per-project stats, Active / Inbox counters (026)
async function overviewCmd() {
  if (flags.help || flags.h) return console.log(`usage: domek overview [n] [--days N] [--filter all|scheduled|sessions] [--json]
  All projects at a glance: next runs (today${'/'}tomorrow, --days 1–14), per-project stats (24 h / 7 days, cost),
  what is active and waits in the Inbox, and the last n entries of the shared history (default 10; --json: 50).`);
  const { overviewView } = await import('../src/core/overview.js');
  const hub = new Hub({ mode: 'list' });
  hub.sync(); // engines read the configs only – nothing starts, no lock
  const ov = overviewView(hub, { days: flags.days, filter: flags.filter, historyLimit: flags.n ?? pos[1] ?? (flags.json ? 50 : 10) });
  if (flags.json) return console.log(JSON.stringify(ov, null, 2));
  const c = ov.counts;
  console.log(`${APP_NAME} – all projects   active: ${c.active} · inbox: ${c.inbox}${c.newOutputs ? ` (+${c.newOutputs} new outputs)` : ''}\n`);
  console.log(`Next runs (${ov.days === 1 ? 'today' : `${ov.days} days`}):`);
  if (!ov.upcoming.items.length) console.log('  nothing scheduled');
  let day = null;
  for (const u of ov.upcoming.items) {
    if (u.day !== day) console.log(`  ${(day = u.day)}`);
    const t = new Date(u.at);
    const hm = `${String(t.getHours()).padStart(2, '0')}:${String(t.getMinutes()).padStart(2, '0')}`;
    console.log(`    ${hm}  ${u.project} · ${u.name}${u.agent !== 'claude' ? ` (${u.agent})` : ''}${u.conflict ? `  ⚠ same time as ${u.conflictWith.join(', ')}` : ''}`);
  }
  if (ov.upcoming.more) console.log('    …');
  console.log('\nProjects (runs 24 h / 7 days: ✓ ⚠ ✗ ?):');
  if (!ov.stats.length) console.log('  no projects – in a project folder run: domek init');
  const b = (x) => `✓${x.success} ⚠${x.warning} ✗${x.error}${x.waiting ? ` ?${x.waiting}` : ''}${x.missed ? ` missed ${x.missed}` : ''}`;
  for (const s of ov.stats) {
    if (!s.exists) {
      console.log(`  ✗ ${s.name}  (folder missing)`);
      continue;
    }
    if (s.pending) {
      console.log(`  ⏸ ${s.name}  waiting for approval: domek projects approve ${s.dir}`);
      continue;
    }
    console.log(`  ● ${s.name}  tasks ${s.automations.enabled}/${s.automations.total} · 24 h ${b(s.runs24h)} · 7 d ${b(s.runs7d)} · $${s.cost7d.toFixed(2)} · next: ${s.nextLabel || '—'}${s.last ? ` · last: ${s.last.name} ${s.last.when}` : ''}`);
  }
  if (ov.history.items.length) {
    console.log(`\nRecent (${ov.history.filter}):`);
    for (const r of ov.history.items) console.log(`  ${r.when || ''}  ${r.project} · ${r.name || r.id} · ${r.kind === 'session' ? 'session' : r.outcome}`);
  }
}

// domek answer <runId> <requestId|name> "<text>" | --choice <option> | --file <path>
async function answerCmd() {
  const usage = `usage: domek answer <runId> <requestId|name> "<text>" | --choice <option> | --file <path>
  Answers a question of an automation run (see domek inbox). A run that still waits in its process goes on at once;
  a run in "waiting for you" is continued by the scheduler (daemon / app) with your answer. The file is copied to
  <project>/.domek/inputs/<runId>/.`;
  if (flags.help || flags.h) return console.log(usage);
  const [, runId, ref, text] = pos;
  if (!runId || !ref || pos.length > 4 || (text === undefined && typeof flags.choice !== 'string' && typeof flags.file !== 'string')) return fail(usage);
  const io = await import('../src/mcp/io.js');
  if (!io.validRun(runId) || !io.readMeta(runId)) return fail(`✖ no such run "${runId}" (see domek inbox)`);
  const open = io.listRequests(runId).filter((r) => r.state === 'open' && !io.readAnswer(runId, r.id));
  const req = open.find((r) => r.id === ref) || open.find((r) => r.name === ref);
  if (!req) return fail(`✖ no open question "${ref}" in run ${runId}${open.length ? ` – open: ${open.map((r) => r.name || r.id).join(', ')}` : ''}`);
  const answer = {};
  if (typeof flags.choice === 'string') answer.choice = flags.choice;
  if (typeof flags.file === 'string') {
    const f = path.resolve(flags.file);
    if (!fs.existsSync(f)) return fail(`✖ no such file: ${f}`);
    answer.files = [f];
  }
  if (text !== undefined) answer.text = text;
  if (req.type === 'choice' && answer.choice === undefined && text !== undefined && (req.options || []).includes(text)) {
    answer.choice = text;
    delete answer.text;
  }
  const r = io.saveAnswer(runId, req.id, answer);
  if (!r.ok) return fail(`✖ ${r.error}`);
  const meta = io.readMeta(runId);
  const run = (await import('../src/core/store.js')).readJson(path.join((await import('../src/core/migrate.js')).projectDataPath(meta.project), 'runs', `${runId}.json`));
  console.log(`✔ answered${run?.status === 'waiting_input' ? ' – the scheduler continues the run (daemon or open app)' : run?.status === 'running' ? ' – the run goes on' : ''}`);
}

// domek files <taskId> [add <file> [--copy] | rm <name|path>]: files pinned to an automation
async function filesCmd() {
  const usage = `usage: domek files <task-id>                  list the files pinned to a task
       domek files <task-id> add <file> [--copy]   pin a file: inside the project → by its path ("files" in ${CONFIG_NAME});
                                         outside (or --copy) → copied to .domek/files/<task-id>/
       domek files <task-id> rm <name|path>   unpin (a copied file is deleted, a project file stays)
  Every run of the task gets "Files for this task:" with their paths in its prompt.`;
  if (flags.help || flags.h) return console.log(usage);
  const [, id, sub, arg] = pos;
  if (!id || (sub && !['add', 'rm'].includes(sub)) || (sub && !arg) || pos.length > 4) return fail(usage);
  const tf = await import('../src/files/taskfiles.js');
  if (!tf.findTask(projectDir, id)) return fail(`✖ no task "${id}" in ${configPath(projectDir)}`);
  if (!sub) {
    const r = tf.taskFiles(projectDir, id);
    if (!r.pinned.length && !r.uploaded.length) return console.log(`no files pinned to "${id}" – add one: domek files ${id} add <file>`);
    for (const f of r.pinned) console.log(`  ${f.path}${f.exists ? '' : f.outside ? '   ⚠ leads outside the project' : '   ⚠ not found'}`);
    for (const f of r.uploaded) console.log(`  ${f.path}   (copied, ${f.size} B)`);
    return;
  }
  const { setPinnedFiles, loadConfig: load } = await import('../src/core/config.js');
  const pinned = load(projectDir).schedules.find((s) => s.id === id).files;
  if (sub === 'add') {
    const abs = path.resolve(arg);
    let st;
    try {
      st = fs.statSync(abs);
    } catch {
      return fail(`✖ no such file: ${abs}`);
    }
    let root = projectDir;
    let real = abs;
    try {
      root = fs.realpathSync.native(projectDir);
      real = fs.realpathSync.native(abs);
    } catch {}
    const rel = path.relative(root, real);
    const inProject = rel && !rel.startsWith('..') && !path.isAbsolute(rel) && !rel.split(path.sep).some((s) => PROJECT_DIRS.includes(s));
    if (inProject && !flags.copy) {
      const p = rel.split(path.sep).join('/');
      if (pinned.includes(p)) return console.log(`✔ already pinned: ${p}`);
      try {
        setPinnedFiles(projectDir, id, [...pinned, p]);
      } catch (e) {
        return fail(`✖ ${e.message}`);
      }
      return console.log(`✔ pinned ${p} (by path, in ${CONFIG_NAME})`);
    }
    if (!st.isFile()) return fail('✖ only a file can be copied (pin a folder inside the project by its path)');
    const r = await tf.saveTaskFile(projectDir, id, path.basename(abs), { fromPath: abs });
    if (!r.ok) return fail(`✖ ${r.error}`);
    return console.log(`✔ copied to ${r.file.path}`);
  }
  // rm: a pinned path, a copied file's name, or its project-relative path
  const norm = arg.split(path.sep).join('/').replace(/^\.\//, '');
  if (pinned.includes(norm)) {
    try {
      setPinnedFiles(projectDir, id, pinned.filter((p) => p !== norm));
    } catch (e) {
      return fail(`✖ ${e.message}`);
    }
    return console.log(`✔ unpinned ${norm} (the file stays)`);
  }
  const up = tf.uploadedFiles(projectDir, id).find((f) => f.name === norm || f.path === norm || f.name === path.basename(norm));
  if (!up) return fail(`✖ "${arg}" is not pinned to "${id}" (see domek files ${id})`);
  const r = tf.deleteTaskFile(projectDir, id, up.name);
  if (!r.ok) return fail(`✖ ${r.error}`);
  console.log(`✔ deleted ${up.path}`);
}

async function add() {
  const { name, schedule, prompt } = flags;
  const str = (v) => typeof v === 'string' && v.trim() !== '';
  if (!str(name) || !str(schedule) || !str(prompt)) return fail('usage: domek add --name "…" --schedule "daily 9:00" --prompt "…" [--model …] [--permission-mode auto] [--effort …]');
  try {
    parseSchedule(schedule);
  } catch (e) {
    return fail(`✖ ${e.message}`);
  }
  if (flags.agent !== undefined && !TASK_AGENTS.includes(flags.agent)) return fail(`✖ unknown agent "${flags.agent}" – use: ${TASK_AGENTS.join(', ')}`);
  if (flags.model && !adapterOf(flags.agent).freeModel && !isKnownModel(flags.model)) return fail(`✖ unknown model "${flags.model}" – use: ${MODEL_ALIASES.join(', ')}`);
  if (flags['permission-mode'] && !PERMISSION_MODES.includes(flags['permission-mode'])) return fail(`✖ unknown permission mode "${flags['permission-mode']}" – use: ${PERMISSION_MODES.join(', ')}`);
  if (flags.effort && !EFFORTS.includes(flags.effort)) return fail(`✖ unknown effort "${flags.effort}" – use: ${EFFORTS.join(', ')}`);
  if (!fs.existsSync(configPath(projectDir))) {
    saveConfig(projectDir, emptyConfig(typeof flags.command === 'string' ? flags.command : defaultCommand()), { inProject: flags['in-project'] === true }); // 112
    registerProject(projectDir, { approve: true }); // written by domek.sh just now
  } else await reviewFolder(projectDir); // tasks already in the file are shown for approval first
  upsertSchedule(projectDir, null, { name, schedule, prompt, ...(flags.agent ? { agent: flags.agent } : {}), model: flags.model, permissionMode: flags['permission-mode'], effort: flags.effort });
  console.log(`✔ added to ${configPath(projectDir)}`);
}

// domek clone <id> [--to <dir>] [--name …] [--enable]: a copy of a task – disabled unless --enable, no webhook token
function cloneCmd() {
  const id = pos[1];
  if (!id) return fail('usage: domek clone <id> [--to <project dir>] [--name "…"] [--enable] [--dir <source project>]');
  if (flags.to === true) return fail('✖ --to needs a path');
  if (flags.name === true) return fail('✖ --name needs a value');
  const toDir = typeof flags.to === 'string' ? path.resolve(flags.to) : projectDir;
  if (!hasConfig(projectDir)) return fail(`✖ no ${CONFIG_NAME} in ${projectDir}`);
  // a clone in the source project itself does not need it registered; another project must be on the list
  if (canon(toDir) !== canon(projectDir) && !listProjects().some((p) => canon(p) === canon(toDir))) {
    return fail(`✖ ${toDir} is not a registered project – run "domek init" there first (domek projects lists them)`);
  }
  try {
    const r = cloneSchedule(projectDir, id, { toDir, name: typeof flags.name === 'string' ? flags.name : undefined, enable: flags.enable === true });
    console.log(`✔ cloned "${id}" as "${r.name}" (id ${r.id}${r.enabled ? '' : ', disabled'}) in ${configPath(r.dir)}`);
    for (const w of r.warnings) console.log(`⚠ ${w}`);
  } catch (e) {
    return fail(`✖ ${e.message}`);
  }
}

async function init() {
  const p = configPath(projectDir);
  if (fs.existsSync(p)) {
    // init in a folder with a file = its tasks are listed and approved only after [y/N] (or --yes)
    const ok = await reviewFolder(projectDir);
    return console.log(`${p} already exists (the folder is on the project list${ok ? ' and approved' : ', waiting for approval'})`);
  }
  let command = typeof flags.command === 'string' ? flags.command : null;
  if (!command && process.stdin.isTTY && !flags.yes) {
    const rl = (await import('node:readline/promises')).createInterface({ input: process.stdin, output: process.stdout });
    const ans = (await rl.question(`CLI command to run tasks with (Claude Code–compatible) [${defaultCommand()}]: `)).trim();
    rl.close();
    command = ans || null;
  }
  command = command || defaultCommand();
  if (!commandExists(command)) console.log(`⚠ "${command.split(' ')[0]}" not found in PATH – saving anyway`);
  const c = emptyConfig(command);
  c.schedules.push({
    id: 'morning-review',
    name: 'Morning review',
    schedule: 'weekdays 9:00',
    prompt: 'Review the repository changes from the last 24 hours (git log) and write a short summary plus a to-do list.',
    permissionMode: 'auto',
    enabled: false,
  });
  // by default nothing is written into the folder – the config goes to ~/.domek/projects/<slug>-<hash>/;
  // --in-project puts domek.json into the folder (can be committed to git)
  const inProject = flags['in-project'] === true;
  saveConfig(projectDir, c, { inProject });
  registerProject(projectDir, { approve: true }); // written by domek.sh just now (the sample task is disabled)
  console.log(`✔ created ${configPath(projectDir)} (command: ${command}; the sample task is disabled)`);
  if (!inProject) console.log(`  nothing was written into ${projectDir} – to keep ${CONFIG_NAME} in the folder (e.g. for git): domek location project`);
}

// domek location [project|home] – where the project's config is; moves it into the folder or out of it
function locationCmd() {
  const to = pos[1];
  if (to !== undefined && to !== 'project' && to !== 'home') return fail('usage: domek location [project|home] [--dir <project>]   (--path: print only the path)');
  if (to) {
    if (!registeredOrConfigured(projectDir)) return fail(`✖ ${projectDir} is not a ${APP_NAME} project – add it first: domek init`);
    try {
      const r = moveConfig(projectDir, to);
      console.log(r.moved ? `✔ moved ${r.from} → ${r.to}` : `✔ already there: ${r.to}`);
      if (r.removed?.length > 1) console.log(`  removed from the folder: ${r.removed.map((p) => path.basename(p)).join(', ')}`);
      if (r.warning) console.error(`⚠ ${r.warning}`);
    } catch (e) {
      return fail(`✖ ${e.message}`);
    }
    return;
  }
  const l = configLocation(projectDir);
  if (flags.path === true) return console.log(l.path);
  console.log(`${l.where === 'project' ? 'in the project folder' : `outside the project (~/${path.relative(os.homedir(), path.dirname(l.path)) || '.'})`}: ${l.path}${l.exists ? '' : ' (not created yet)'}`);
  console.log(`data (history, logs, uploads): ${dataPath(projectDir)}`);
}
const registeredOrConfigured = (dir) => hasConfig(dir) || listProjects().some((p) => canon(p) === canon(dir));

// ---- launchd (macOS): schedules run without an open window ----
function launchd() {
  const sub = pos[1] || 'status';
  const label = LAUNCHD_LABEL;
  // DOMEK_LAUNCH_AGENTS_DIR / DOMEK_NO_LAUNCHCTL: for tests – never touch the real launchd there
  const agentsDir = envVar('LAUNCH_AGENTS_DIR') || path.join(os.homedir(), 'Library', 'LaunchAgents');
  const plist = path.join(agentsDir, `${label}.plist`);
  // agents from before the renames (com.zenobot.daemon, com.cc-scheduler.daemon)
  const legacyPlists = LEGACY_LAUNCHD_LABELS.map((l) => [l, path.join(agentsDir, `${l}.plist`)]);
  const bin = fileURLToPath(import.meta.url);
  const uid = process.getuid();
  const launchctl = (args, opts) => (envVar('NO_LAUNCHCTL') ? { status: 0, stderr: '' } : spawnSync('launchctl', args, opts));
  function removeLegacyPlist() {
    for (const [old, file] of legacyPlists) {
      if (!fs.existsSync(file)) continue;
      launchctl(['bootout', `gui/${uid}`, file], { stdio: 'ignore' });
      try {
        fs.unlinkSync(file);
        console.log(`✔ removed the old launchd agent (${old})`);
      } catch {}
    }
  }
  if (process.platform !== 'darwin' && !envVar('NO_LAUNCHCTL')) return fail('✖ launchd is macOS only – on Linux use a systemd user service running `domek daemon` (see README)');
  if (sub === 'install') {
    const logFile = path.join(homeDir(), 'daemon.log');
    const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${label}</string>
  <key>ProgramArguments</key><array>
    <string>${esc(process.execPath)}</string><string>${esc(bin)}</string><string>daemon</string>
  </array>
  <key>WorkingDirectory</key><string>${esc(os.homedir())}</string>
  <key>EnvironmentVariables</key><dict><key>PATH</key><string>${esc(process.env.PATH || '')}</string><key>HOME</key><string>${esc(os.homedir())}</string></dict>
  <key>RunAtLoad</key><true/>
  <!-- restart only after a crash: a clean exit (e.g. another daemon already runs) must not loop -->
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ThrottleInterval</key><integer>30</integer>
  <key>StandardOutPath</key><string>${esc(logFile)}</string>
  <key>StandardErrorPath</key><string>${esc(logFile)}</string>
</dict></plist>
`;
    fs.mkdirSync(path.dirname(plist), { recursive: true });
    removeLegacyPlist();
    fs.writeFileSync(plist, xml);
    launchctl(['bootout', `gui/${uid}`, plist], { stdio: 'ignore' });
    // the auto-started daemon (pid file) would make the launchd one exit at once – hand over to launchd
    stopDaemon();
    const r = launchctl(['bootstrap', `gui/${uid}`, plist], { encoding: 'utf8' });
    if (r.status !== 0) return fail(`✖ launchctl: ${r.stderr}`);
    console.log(`✔ daemon installed (${label}) – starts at login and is restarted if it crashes.\n  log: ${logFile}\n  remove: domek launchd uninstall`);
  } else if (sub === 'uninstall') {
    removeLegacyPlist();
    launchctl(['bootout', `gui/${uid}`, plist], { stdio: 'ignore' });
    try {
      fs.unlinkSync(plist);
    } catch {}
    const stopped = stopDaemon();
    const serveStopped = stopAutoServe();
    console.log(`✔ launchd daemon removed${stopped ? ' and the background daemon stopped' : ''}${serveStopped ? ' (its domek serve too)' : ''}`);
  } else {
    const r = launchctl(['print', `gui/${uid}/${label}`], { encoding: 'utf8' });
    console.log(fs.existsSync(plist) ? `installed: ${plist}\n${r.status === 0 ? '● running' : '○ not running'}` : '○ not installed (domek launchd install)');
    for (const [old, file] of legacyPlists) if (fs.existsSync(file)) console.log(`⚠ the old agent ${old} is still installed – ${CMD} launchd install replaces it`);
  }
}

async function projects() {
  if (pos[1] === 'approve') {
    // domek projects approve <dir> – lets a project found automatically (or with a changed command) run
    if (!pos[2] && !flags.dir) return fail('usage: domek projects approve <dir>');
    const dir = canon(path.resolve(pos[2] || projectDir));
    if (!fs.existsSync(dir)) return fail(`✖ folder does not exist: ${dir}`); // a project without a file can wait too (hooks / MCP servers)
    const { schedules, config, error } = loadConfig(dir);
    if (error) return fail(`✖ ${error}`);
    approveProject(dir);
    const cmds = [...new Set(schedules.map((s) => s.command))];
    console.log(`✔ approved ${dir}\n  command: ${cmds.join(', ') || config.command || defaultCommand()}\n  tasks: ${schedules.length} (${schedules.filter((s) => s.enabled && !s.error).length} enabled)`);
    for (const s of schedules) console.log(`    ${s.enabled && !s.error ? '●' : '○'} ${s.id} – ${s.schedule}`);
    return;
  }
  const added = await discoverProjects({ history: true }); // + the folders the agents worked in
  if (added.length) console.log(`found new: ${added.length}\n`);
  const dirs = listProjects();
  if (!dirs.length) return console.log('No projects. In a project folder run: domek init');
  // the newest activity first, like the app's left column and the TUI
  const all = sortByActivity(dirs.map((d) => projectStats(d, fs.existsSync(d) ? new Engine(d, { mode: 'list' }) : null))); // a config file is optional
  for (const st of all) {
    const d = st.dir;
    if (!st.exists) {
      console.log(`✗ ${d}  (folder missing)`);
      continue;
    }
    const mark = st.pending ? '⏸' : '●';
    console.log(`${mark} ${d}\n    tasks: ${st.enabled}/${st.schedules} · runs: ${st.runs} · done ${st.done} · warning ${st.warning} · error ${st.error}${st.missed ? ` · missed ${st.missed}` : ''} · command: ${(st.commands?.length ? st.commands : [st.command]).join(', ')}`);
    if (st.pending) console.log(`    ⏸ ${st.pendingReason === 'command-changed' ? 'command changed' : st.pendingReason === 'agent-changed' ? 'Claude Code hooks / MCP servers changed' : 'found automatically'} – not running; approve: domek projects approve ${d}`);
  }
}

/** domek skill install|uninstall|status [--agent claude|hermes|antigravity|all] – no --agent: Claude Code (status: all). */
async function skill() {
  const sub = pos[1] || 'status';
  const ag = await import('../src/agents/agents.js');
  const pick = ag.agentsFromFlag(flags.agent);
  if (pick?.error) return fail(`✖ ${pick.error}`);
  const HOW = { claude: 'In Claude Code: /domek, or just ask "run this every weekday at 9".', hermes: 'In Hermes: /domek, or just ask to schedule something.', antigravity: 'In Antigravity (agy): just ask to schedule something – agy loads the skill when it fits.' };
  if (sub === 'install' || sub === 'uninstall') {
    const ids = pick ? pick.ids : ['claude'];
    for (const id of ids) {
      if (pick?.all && !ag.agentState(id, { adoptPath: false }).installed) {
        console.log(`– ${ag.agentLabel(id)}: not installed – skipped`);
        continue;
      }
      if (sub === 'uninstall') {
        uninstallSkill(id);
        console.log(`✓ skill removed (${ag.agentLabel(id)})`);
        continue;
      }
      const before = installSkill(id);
      const backup = installSkill.lastBackup;
      console.log(before === 'current' ? `✓ ${ag.agentLabel(id)}: skill already up to date: ${skillPath(id)}` : `✓ ${ag.agentLabel(id)}: skill ${before === 'missing' ? 'installed' : 'updated'}: ${skillPath(id)}${backup ? `\n  the previous file was copied to ${backup}` : ''}\n  ${HOW[id]}`);
    }
    return;
  }
  for (const id of pick ? pick.ids : ag.AGENT_IDS()) {
    const st = skillStatus(id);
    const name = ag.agentLabel(id).padEnd(20);
    const how = `domek skill install${id === 'claude' ? '' : ` --agent ${id}`}`;
    console.log(st === 'current' ? `● ${name} installed: ${skillPath(id)}` : st === 'outdated' ? `○ ${name} outdated: ${skillPath(id)} (${how})` : `○ ${name} not installed (${how})`);
  }
}

function appDir() {
  return path.resolve(path.dirname(fs.realpathSync(fileURLToPath(import.meta.url))), '..');
}

function version() {
  console.log(JSON.parse(fs.readFileSync(path.join(appDir(), 'package.json'), 'utf8')).version);
}

/** The first start of the TUI on an install that can update itself: automatic or manual updates? (asked once) */
async function askUpdateModeOnce() {
  try {
    if (!process.stdin.isTTY || !process.stdout.isTTY) return;
    const au = await import('../src/server/auto-update.js');
    if (!au.shouldAsk(appDir())) return;
    const rl = (await import('node:readline/promises')).createInterface({ input: process.stdin, output: process.stdout });
    const ans = (await rl.question('Install domek.sh updates automatically (when nothing runs)? [Y/n] – change later: domek update --mode ')).trim().toLowerCase();
    rl.close();
    const mode = ans === 'n' || ans === 'no' || ans === 'nie' || ans === 'manual' ? 'manual' : 'auto';
    au.setUpdateMode(mode);
    console.log(mode === 'auto' ? '✓ automatic updates on' : '✓ manual updates – the TUI and the app show when a new version is out');
  } catch {}
}

/** domek update – update the app; domek update --check – only say whether a newer version is out (no cache). */
async function update() {
  const { runUpdate, checkForUpdate, updateUrl } = await import('../src/server/update.js');
  const au = await import('../src/server/auto-update.js');
  // domek update --mode [auto|manual] – show / set how updates come (asked once at install or the first start)
  if (flags.mode) {
    const want = typeof flags.mode === 'string' ? flags.mode : pos[1];
    if (want) {
      const r = au.setUpdateMode(String(want).toLowerCase());
      if (!r.ok) return fail(`✖ ${r.error}`);
    }
    const mode = au.updateMode();
    const el = au.autoEligible(appDir());
    if (flags.quiet) return console.log(mode || 'unset');
    console.log(`updates: ${mode === 'auto' ? 'automatic' : mode === 'manual' ? 'manual (domek update / the Update button)' : 'not chosen yet (manual until then)'}`);
    if (mode === 'auto' && !el.ok) console.log(`  this copy does not update by itself: ${el.reason === 'dev' ? 'a developer checkout on a branch – git pull it yourself' : el.reason === 'source' ? 'installed from a source archive without a release checksum – reinstall: curl -fsSL https://domek.sh | bash' : 'not an installed copy'}`);
    if (!want) console.log('  change: domek update --mode auto | manual');
    return;
  }
  if (flags.check) {
    const r = await checkForUpdate({ force: true, dir: appDir() });
    if (!r) return fail(`✗ could not check for updates (${updateUrl(appDir())})`);
    return console.log(r.available ? `update available: ${r.current} → ${r.latest} – run: domek update` : `up to date (${r.current})`);
  }
  const r = await runUpdate({ dir: appDir() });
  if (r.ok || r.notInstalled) console.log(r.message);
  else fail(r.message);
  if (r.ok) await stopOldCli(); // 122
}

/**
 * stops the domek.sh processes on older code (src/oldprocs.js) and says which. A serve that may end live sessions
 * (older code, child processes) is asked about in a terminal ([y/N]); without one it is left with a note.
 */
async function stopOldCli({ filter = null, indent = '  ' } = {}) {
  const { stopOldProcesses, stopLines, describeProcess } = await import('../src/server/oldprocs.js');
  const res = await stopOldProcesses({ filter });
  for (const l of stopLines({ ...res, risky: [] })) console.log(indent + l);
  if (res.stopped.some((p) => p.kind === 'daemon')) console.log(`${indent}(the background daemon starts again with domek / the app)`);
  for (const p of res.risky) {
    console.log(`${indent}⚠ ${describeProcess(p)} still runs old code and has ${p.children ?? 'maybe some'} child process${p.children === 1 ? '' : 'es'} (live sessions / runs).`);
    console.log(`${indent}  Its code is older than the sleeping sessions (064) – stopping it may END those sessions.`);
    let yes = false;
    if (process.stdin.isTTY && process.stdout.isTTY) {
      const rl = (await import('node:readline/promises')).createInterface({ input: process.stdin, output: process.stdout });
      const ans = (await rl.question(`${indent}  Stop it now? [y/N] `)).trim().toLowerCase();
      rl.close();
      yes = ans === 'y' || ans === 'yes' || ans === 't' || ans === 'tak';
    }
    if (!yes) {
      console.log(`${indent}  left running – end its sessions, then: kill ${p.pid}`);
      continue;
    }
    const again = await stopOldProcesses({ force: true, pids: [p.pid] });
    for (const l of stopLines(again)) console.log(indent + l);
  }
  return res;
}

/** domek app – start the desktop app (Electron) detached from the terminal; --foreground keeps it attached. */
async function appCmd() {
  const { desktopDir, hasDisplay, electronBin, npmEnv, electronEnv, macBundle } = await import('../src/server/app.js');
  const dir = desktopDir(appDir());
  if (!fs.existsSync(path.join(dir, 'package.json'))) return fail(`✖ no desktop app in ${dir} – update with: domek update`);
  if (!hasDisplay()) return fail('✖ no display (DISPLAY / WAYLAND_DISPLAY not set) – on a server use `domek serve` (the same UI in a browser)');
  let bin = electronBin(dir);
  if (!bin) {
    const installCmd = `cd "${dir}" && npm install`;
    let yes = !!(flags.yes || pos.includes('-y'));
    if (!yes && !process.stdin.isTTY) {
      return fail(`✖ the desktop app is not installed (Electron, ~100 MB). Install it with:\n  domek app --yes\nor: ${installCmd}`);
    }
    if (!yes) {
      const rl = (await import('node:readline/promises')).createInterface({ input: process.stdin, output: process.stdout });
      const ans = (await rl.question('The desktop app is not installed. Install it now (Electron, ~100 MB)? [Y/n] ')).trim().toLowerCase();
      rl.close();
      yes = ans === '' || ans === 'y' || ans === 'yes' || ans === 't' || ans === 'tak';
      if (!yes) return fail(`not installed – later: domek app (or ${installCmd})`);
    }
    console.log(`installing the desktop app in ${dir} …`);
    // --no-save: desktop/package-lock.json stays as checked out, so `domek update` / install.sh can still check out (198)
    const r = spawnSync('npm', ['install', '--no-save', '--no-audit', '--no-fund', '--loglevel=error'], { cwd: dir, stdio: 'inherit', env: npmEnv() });
    if (r.status !== 0) return fail(`✖ npm install failed${r.error ? ` (${r.error.message})` : ''} – try: ${installCmd}`);
    bin = electronBin(dir);
    if (!bin) return fail(`✖ Electron is still missing after npm install – try: ${installCmd}`);
  }
  // the node running domek first in PATH: the app starts the daemon with it and its "Update now" runs npm with it
  // (install.sh may have downloaded a node that is not in PATH)
  const appEnv = electronEnv(npmEnv());
  // macOS: a copy of Electron.app named domek.sh (menu bar, Dock, Cmd+Tab); falls back to plain Electron
  bin = macBundle(bin, { home: homeDir(), iconPath: path.join(dir, 'build', 'icon.icns') });
  if (flags.foreground || pos.includes('-f')) {
    const r = spawnSync(bin, [dir], { stdio: 'inherit', env: appEnv });
    if (r.error) return fail(`✖ could not start ${bin}: ${r.error.message}`);
    process.exitCode = r.status ?? 1;
    return;
  }
  const log = path.join(homeDir(), 'app.log');
  const fd = fs.openSync(log, 'a');
  const child = spawn(bin, [dir], { detached: true, stdio: ['ignore', fd, fd], env: appEnv });
  fs.closeSync(fd);
  const err = await new Promise((resolve) => {
    child.once('error', resolve);
    child.once('spawn', () => resolve(null));
  });
  if (err) return fail(`✖ could not start ${bin}: ${err.message}`);
  child.unref();
  console.log(`✓ ${APP_NAME} app started (log: ${log})`);
}

/** domek hermes subagents [N] – Hermes' subagent limit for one-shot runs (tasks, chats); global for Hermes. */
async function hermesCmd() {
  const usage = 'usage: domek hermes subagents       print the subagent limit of Hermes one-shot runs (tasks, chats)\n       domek hermes subagents <N>   set it (0–50, 0 = no limit; global for Hermes: hermes config set delegation.oneshot_max_children)';
  if (pos[1] !== 'subagents' || pos.length > 3) return fail(usage);
  const { getSubagentLimit, setSubagentLimit, SUBAGENT_KEY } = await import('../src/agents/hermes-config.js');
  if (pos[2] == null) {
    const r = await getSubagentLimit();
    if (!r.ok) return fail(`✖ ${r.error}`);
    const what = r.unlimited ? '0 (no limit)' : String(r.limit);
    console.log(`Hermes subagents per one-shot run (tasks, chats): ${what}${r.default ? ` – Hermes' default, ${SUBAGENT_KEY} not set` : ''}`);
    console.log('Change it: domek hermes subagents <N>   (0 = no limit; each subagent costs about as much as a run)');
    return;
  }
  const r = await setSubagentLimit(pos[2]);
  if (!r.ok) return fail(`✖ ${r.error}`);
  console.log(`✓ Hermes subagents per one-shot run: ${r.unlimited ? '0 (no limit)' : r.limit} (global for Hermes)`);
}

/**
 * domek agents – which agents are installed / signed in (src/agents.js);
 * domek agents install <agent> – its official installer, shown first and run only after a yes (or --yes);
 * domek agents login <agent> – its interactive sign-in in this terminal.
 */
async function agentsCmd() {
  const ag = await import('../src/agents/agents.js');
  const ids = ag.AGENT_IDS();
  const usage = `usage: domek agents                     installed / signed in / version of each agent\n       domek agents install <agent> [--yes]   run the official installer (${ids.join(', ')})\n       domek agents login <agent>       sign in (interactive, in this terminal)`;
  const sub = pos[1] || 'status';
  if (sub === 'status' || sub === 'list') {
    if (pos.length > 2) return fail(usage);
    const list = await ag.agentsStatus();
    for (const a of list) {
      const mark = a.state === 'ready' ? '●' : a.state === 'signed-out' ? '◐' : '○';
      const what = a.state === 'ready' ? 'ready' : a.state === 'signed-out' ? 'installed, not signed in' : 'not installed';
      console.log(`${mark} ${a.label} (${a.id}) – ${what}${a.version ? ` · ${a.version}` : ''}`);
      if (a.path) console.log(`    ${a.path}${a.pathAdded ? '  (not on your PATH – add its folder to PATH so the daemon finds it too)' : ''}`);
      if (a.installed && a.signInHow) console.log(`    sign-in: ${a.signInHow}`);
      if (a.state === 'missing') console.log(`    install: domek agents install ${a.id}   (${a.install.command} · ${a.install.docs})`);
      if (a.state === 'signed-out') console.log(`    sign in: domek agents login ${a.id}   (${a.signIn.command})`);
    }
    if (!ag.anyAgentReady(list)) console.log('\nNo agent is ready – install one to run automations and sessions.');
    return;
  }
  const id = pos[2];
  if (!['install', 'login', 'signin'].includes(sub) || !id || pos.length > 3) return fail(usage);
  if (!ag.AGENT_SETUP[id]) return fail(`✖ unknown agent "${id}" (${ids.join(', ')})`);
  const { spawnSync } = await import('node:child_process');
  if (sub === 'install') {
    const a = ag.AGENT_SETUP[id];
    const st = ag.agentState(id);
    console.log(`${a.label} – official installer (${a.install.docs}):\n\n  ${a.install.command}\n\n${a.install.note}`);
    if (st.installed) console.log(`\nNote: ${a.label} is already installed (${st.path}) – the installer updates / reinstalls it.`);
    let yes = !!flags.yes;
    if (!yes) {
      if (!process.stdin.isTTY) return fail('\n✖ not run – confirm with --yes, or run the command above yourself');
      const rl = (await import('node:readline/promises')).createInterface({ input: process.stdin, output: process.stdout });
      yes = /^y(es)?$/i.test((await rl.question('\nRun it now? [y/N] ')).trim());
      rl.close();
    }
    if (!yes) return fail('✖ not run');
    const r = spawnSync('bash', ['-c', a.install.command], { stdio: 'inherit' });
    ag.forgetVersions();
    const after = ag.agentState(id);
    if (r.status !== 0) return fail(`✖ the installer stopped (exit ${r.status ?? r.signal}) – docs: ${a.install.docs}`);
    if (!after.installed) return fail(`⚠ the installer finished, but "${after.bin}" is still not found – open a new terminal (PATH) and run: domek agents`);
    console.log(`✓ ${a.label} installed: ${after.path}${after.pathAdded ? ` – add ${path.dirname(after.path)} to your PATH` : ''}`);
    if (after.state === 'signed-out') console.log(`Next: sign in – domek agents login ${id}   (${after.signIn.command})`);
    return;
  }
  let plan;
  try {
    plan = ag.setupPlan('login', id);
  } catch (e) {
    return fail(`✖ ${e.message}`);
  }
  if (!process.stdin.isTTY) return fail(`✖ signing in is interactive – run it in a terminal: ${plan.command}`);
  const r = spawnSync(plan.exec.file, plan.exec.args, { stdio: 'inherit', cwd: plan.cwd });
  const after = ag.agentState(id);
  console.log(after.state === 'ready' ? `✓ ${after.label}: signed in (${after.signInHow})` : `○ ${after.label}: still not signed in${r.status ? ` (exit ${r.status})` : ''}`);
}

/** domek mcp [install] – the MCP server that lets agents run automations (src/control-mcp.js). */
async function mcpCmd() {
  if (flags.project === true) return fail('✖ --project needs a path');
  const { mcpCommand } = await import('../src/mcp/control-mcp.js');
  const dir = flags.project ? path.resolve(flags.project) : projectDir;
  process.exitCode = await mcpCommand({ sub: pos[1], flags, projectDir: dir, binPath: fileURLToPath(import.meta.url) });
  if (!pos[1] && !flags.help && !flags.h) setTimeout(() => process.exit(process.exitCode ?? 0), 400).unref(); // the client exited
}

/** domek context status [--json] [--global] – what each agent sees: instructions, skills, MCP (070 M1, read only). */
async function contextCmd() {
  const sub = pos[1] || 'status';
  if (flags.help || flags.h || sub === 'help') {
    return console.log(`domek context status [--json] [--global] [--dir <project>]
  what Claude Code, Hermes and Antigravity (agy) see in this project: instruction files (and which one wins),
  skills, MCP servers, where they differ and what could be done about it. Reads only – changes nothing.
  --global: the user's home layer (~/.claude, ~/.hermes, ~/.gemini, ~/.agents) instead of the project
  --json: the full result (schema 1) for scripts and the app
domek context apply <code> [--item <name>] [--choice <id>] [--yes] [--dir <project>]
  070 M3: shows exactly what a proposed fix would change (a diff or a list of files); with --yes it applies it
  (a copy goes to .domek/backup/ first). Codes: see "Possible fixes" in domek context status --json.
domek context apply --global <code> [--item <name>] [--choice <id>] [--yes]
  070 M4: the same for the global layer – ~/.agents/AGENTS.md and ~/.agents/skills as the shared source, linked
  into ~/.claude, ~/.gemini and Hermes; MCP through the agents' own CLIs. Copies go to ~/.domek/backup/.
domek context undo [--global] [--dir <project>]
  puts back the last change made by apply (only while nobody changed those files since)`);
  }
  if (sub === 'apply' || sub === 'undo') {
    const ca = await import('../src/guards/context-apply.js');
    const where = flags.global ? null : projectDir; // null = the global layer
    if (sub === 'undo') {
      const r = ca.contextUndo(where);
      if (!r.ok) return fail(`✖ ${r.error}`);
      return console.log(`↻ undone: ${r.title}`);
    }
    const code = pos[2];
    if (!code) return fail(`✖ usage: domek context apply ${flags.global ? '--global ' : ''}<code> [--item <name>] [--choice <id>] [--yes]`);
    const item = typeof flags.item === 'string' ? flags.item : null;
    const opts = typeof flags.choice === 'string' ? { choice: flags.choice } : {};
    const p = ca.contextPlan(where, code, item, opts);
    if (!p.ok) return fail(`✖ ${p.error}`);
    if (!p.plan) return console.log('✓ nothing to do – it is already fixed');
    const x = p.plan;
    console.log(`${x.title}\n${x.summary ? `\n${x.summary}\n` : ''}`);
    for (const c of x.choices || []) console.log(`  ${x.choice === c.id ? '●' : '○'} ${c.id}  ${c.label}: ${c.entry}`);
    if (x.blocked) return fail(`✖ ${x.blocked}${x.choices && !x.choice ? ' (--choice <id>)' : ''}`);
    for (const fl of x.files) {
      console.log(`── ${fl.kind}: ${fl.display}`);
      if (fl.diff) console.log(fl.diff);
      for (const l of fl.list || []) console.log(`   ${l}`);
    }
    for (const c of x.commands) console.log(`runs: ${c}`);
    for (const w of x.warnings) console.log(`⚠ ${w}`);
    if (!flags.yes) return console.log('\n(preview only – add --yes to apply)');
    const r = ca.contextApply(where, code, item, { ...opts, expect: x.hash, confirm: true }); // --yes = the confirmation
    if (!r.ok) return fail(`✖ ${r.error}`);
    if (r.state !== 'applied') return console.log('✓ nothing to do – it is already fixed');
    for (const w of r.warnings.filter((w) => !x.warnings.includes(w))) console.log(`⚠ ${w}`);
    return console.log(`✓ applied – a copy is in ${r.backup} (domek context undo${flags.global ? ' --global' : ''} puts it back)`);
  }
  if (sub !== 'status') return fail(`✖ unknown: domek context ${sub} (see domek context --help)`);
  const { scanContext, formatContext } = await import('../src/guards/context.js');
  const r = scanContext({ projectDir, global: !!flags.global });
  const { APPLY_CODES, GLOBAL_APPLY_CODES } = await import('../src/guards/context-apply.js');
  console.log(flags.json ? JSON.stringify(r, null, 2) : formatContext(r, flags.global ? GLOBAL_APPLY_CODES : APPLY_CODES));
}

/**
 * domek bug (alias report) – 137: a bug report built here (version, system, agents, recent errors – masked), the
 * full text saved in ~/.domek/reports and a new GitHub issue opened in the browser with it. --send (190): posted
 * privately to bugs.domek.sh instead (no browser). --print: only print the report and the link; --no-errors: leave the
 * recent errors out; --title / --what / --repro.
 */
async function bugCmd() {
  const br = await import('../src/server/bugreport.js');
  if (flags.help || flags.h) {
    const send = br.sendReady(); // 199: --send is not promised until bugs.domek.sh is deployed
    return console.log(`domek bug [--title "…"] [--what "…"] [--repro "…"] [--no-errors] [--print${send ? ' | --send' : ''}]
  builds a bug report on this machine (version, install, system, agent versions, recent errors from the local logs –
  tokens, keys and paths masked), saves it in ~/.domek/reports and opens a new GitHub issue with it in the browser.
  Nothing is sent in the background: you read and submit the issue yourself${send ? ', or use --send' : ''}. Alias: domek report.
${send ? `  --send        send the report privately to the ${APP_NAME} team (bugs.domek.sh) – the printed text, no browser\n` : ''}  --print       print the report and the link only (no file, no browser)
  --no-errors   leave the recent errors and slow calls out
domek logs export   the full logs as .tar.gz – drag it into the issue to attach it`);
  }
  if (flags.send && !br.sendReady()) return fail(`✖ ${br.SEND_NOT_READY}`); // 199: Worker not deployed yet
  const str = (v) => (typeof v === 'string' ? v : '');
  const r = await br.bugReport({ mode: 'cli', title: str(flags.title), what: str(flags.what), steps: str(flags.repro), includeErrors: !flags['no-errors'] });
  if (!r.ok) return fail(`✖ ${r.error}`);
  if (flags.send) {
    // 190: the report goes privately to bugs.domek.sh (or $DOMEK_BUGS_URL) – no browser, no file
    console.log(`# ${r.title}\n\n${r.body}\n`);
    const s = await br.sendBugReport({ title: r.title, body: r.body, mode: 'cli' });
    if (!s.ok) return fail(`✖ ${s.error}\n  without sending: ${CMD} bug (opens a GitHub issue) or ${CMD} bug --print`);
    return console.log(`✓ Sent – report #${s.id}. Thank you! Only the ${APP_NAME} team can read it.`);
  }
  const link = br.bugReportUrl({ title: r.title, body: r.body });
  if (!link.ok) return fail(`✖ ${link.error}`);
  if (flags.print) {
    console.log(`# ${r.title}\n\n${r.body}\n`);
    return console.log(`${link.shortened ? '(shortened to fit the link) ' : ''}${link.url}`);
  }
  const file = link.file || br.saveReport(r.title, r.body);
  console.log(`# ${r.title}\n\n${r.body}\n`);
  console.log(`✓ report saved: ${file}${link.shortened ? ' (the link carries a shortened copy)' : ''}`);
  const opener = process.platform === 'darwin' ? ['open', [link.url]] : process.platform === 'win32' ? ['cmd', ['/c', 'start', '""', link.url]] : ['xdg-open', [link.url]];
  try {
    const { spawn } = await import('node:child_process');
    const ch = spawn(opener[0], opener[1], { stdio: 'ignore', detached: true });
    ch.on('error', () => console.log(`open this link to file the issue:\n${link.url}`));
    ch.unref();
    console.log('→ opening a new issue in the browser – read it, add details (drag a logs export in with `domek logs export`), then Submit');
  } catch {
    console.log(`open this link to file the issue:\n${link.url}`);
  }
}

/**
 * domek feature – a feature request: the title and the idea (no logs, no system details) opened as a new GitHub issue
 * in the browser (label enhancement). Nothing is sent by us. --print: only print the text and the link.
 */
async function featureCmd() {
  if (flags.help || flags.h) {
    return console.log(`domek feature --idea "…" [--title "…"] [--print]
  opens a new GitHub issue with your idea in the browser (label enhancement) – no logs or system details are added.
  Nothing is sent by ${APP_NAME}: you read and submit the issue yourself.
  --print   print the text and the link only (no browser)`);
  }
  const br = await import('../src/server/bugreport.js');
  const str = (v) => (typeof v === 'string' ? v : '');
  const idea = str(flags.idea) || pos.slice(1).join(' ');
  if (!idea.trim()) return fail(`✖ describe the idea: ${CMD} feature --idea "…" [--title "…"]`);
  const title = br.makeTitle(str(flags.title), idea, 'feature');
  const body = br.composeFeatureBody({ idea });
  const link = br.bugReportUrl({ title, body, kind: 'feature' });
  if (!link.ok) return fail(`✖ ${link.error}`);
  console.log(`# ${link.title}\n\n${link.body}\n`);
  if (flags.print) return console.log(`${link.shortened ? '(shortened to fit the link) ' : ''}${link.url}`);
  const opener = process.platform === 'darwin' ? ['open', [link.url]] : process.platform === 'win32' ? ['cmd', ['/c', 'start', '""', link.url]] : ['xdg-open', [link.url]];
  try {
    const { spawn } = await import('node:child_process');
    const ch = spawn(opener[0], opener[1], { stdio: 'ignore', detached: true });
    ch.on('error', () => console.log(`open this link to file the issue:\n${link.url}`));
    ch.unref();
    console.log('→ opening a new issue in the browser – read it, then Submit');
  } catch {
    console.log(`open this link to file the issue:\n${link.url}`);
  }
}

/** domek logs --messages – what was sent to agents from the app and did not arrive (src/sessions/message-log.js). */
async function messagesCmd() {
  const { messageLog, messageLogRemove } = await import('../src/sessions/message-track.js');
  if (pos[1]) {
    const r = pos[1] === 'rm' && pos[2] ? messageLogRemove(pos[2]) : { error: 'domek logs --messages rm <message id> (ids: --json)' };
    return r.ok ? console.log('✓ removed') : fail(`✖ ${r.error}`);
  }
  const { parseSince } = await import('../src/server/diag.js');
  const since = flags.since ? parseSince(flags.since === true ? '' : flags.since) : null;
  if (flags.since && !since) return fail(`✖ --since: cannot read "${flags.since}" (e.g. 30m, 2h, 3d, 2026-12-05)`);
  const r = await messageLog({ states: flags.all ? null : ['failed', 'unconfirmed', 'pending'], since: since ? since.getTime() : 0, limit: Number(flags.n) > 0 ? Number(flags.n) : 50 });
  if (flags.json) return r.messages.forEach((m) => console.log(JSON.stringify(m)));
  if (!r.messages.length) return console.log(flags.all ? '○ no messages logged' : '○ every message sent to an agent arrived');
  const { formatMessage } = await import('../src/sessions/message-log.js');
  for (const m of r.messages) console.log(formatMessage(m));
}

/** domek logs – local diagnostic logs (055): recent errors, --slow, --follow, --since, --json; export; path. */
async function logsCmd() {
  const diag = await import('../src/server/diag.js');
  const dir = diag.logsDir();
  const sub = pos[1];
  if (flags.help || flags.h) {
    return console.log(`domek logs [--all|--slow] [--since 2h|3d|<date>] [-n 50|--n 50] [--json] [--follow]
  recent errors (and warnings) from ${dir}; --slow: slow calls and the slowest methods (p50/p95);
  --all: every level; --since: from when (default 24 h; with --follow: now)
domek logs --messages [--all] [--since 3d] [-n 50] [--json]   messages sent to agents that did not arrive (--all: every one)
domek logs --messages rm <id>           delete one, with its text
domek logs export [--out file.tar.gz]   pack the logs folder (to read or send it; never the messages)
domek logs path                         print the folder`);
  }
  if (flags.messages) return messagesCmd();
  if (sub === 'path') return console.log(dir);
  if (sub === 'export') {
    const r = diag.exportLogs({ dir, out: typeof flags.out === 'string' ? flags.out : null });
    if (!r.ok) return fail(`✖ ${r.error}`);
    return console.log(`✓ ${r.file} (${Math.max(1, Math.round(r.bytes / 1024))} KB)`);
  }
  if (sub) return fail(`✖ unknown: domek logs ${sub} (see domek logs --help)`);
  if (flags.since === true) return fail('✖ --since needs a value, e.g. 2h, 3d or 2026-12-05');
  const since = flags.since ? diag.parseSince(flags.since) : flags.follow ? new Date() : new Date(Date.now() - 86400000);
  if (flags.since && !since) return fail(`✖ --since: cannot read "${flags.since}" (e.g. 30m, 2h, 3d, 2026-12-05)`);
  const levels = flags.all ? null : flags.slow ? ['slow'] : ['error', 'warn'];
  const n = Number(flags.n) > 0 ? Number(flags.n) : 50;
  const show = (e) => console.log(flags.json ? JSON.stringify(e) : diag.formatEvent(e));
  const events = diag.readEvents({ dir, since, levels, limit: flags.follow ? 0 : n });
  if (!flags.follow) {
    if (flags.slow && !flags.json) {
      const top = diag.slowestMethods(diag.readSummaries(dir), 10);
      if (top.length) {
        console.log('slowest methods (since each process started, by p95):');
        for (const m of top) console.log(`  ${`${m.proc} ${m.kind}:${m.name}`.padEnd(40)} p50 ${String(m.p50).padStart(5)} ms  p95 ${String(m.p95).padStart(5)} ms  max ${String(m.max).padStart(6)} ms  ×${m.n}${m.err ? `  errors ${m.err}` : ''}`);
        console.log('');
      }
    }
    if (!events.length && !flags.json) return console.log(`○ nothing ${flags.slow ? 'slow' : flags.all ? '' : 'wrong'} since ${since.toLocaleString()} – logs: ${dir}`.replace('  ', ' '));
    for (const e of events) show(e);
    return;
  }
  // --follow: poll the files every second for new lines (several processes write their own files)
  const seen = new Map(); // file -> bytes read
  for (const f of diag.logFiles(dir)) seen.set(f.p, f.size);
  if (!flags.json) console.error(`following ${dir} (Ctrl-C to stop)`);
  setInterval(() => {
    for (const f of diag.logFiles(dir)) {
      const from = seen.get(f.p) || 0;
      if (f.size <= from) continue;
      const fd = fs.openSync(f.p, 'r');
      const buf = Buffer.alloc(f.size - from);
      fs.readSync(fd, buf, 0, buf.length, from);
      fs.closeSync(fd);
      const text = buf.toString('utf8');
      const end = text.lastIndexOf('\n') + 1; // a half-written line waits for the next round
      seen.set(f.p, from + Buffer.byteLength(text.slice(0, end)));
      for (const line of text.slice(0, end).split('\n')) {
        if (!line) continue;
        try {
          const e = JSON.parse(line);
          if (!levels || levels.includes(e.lvl)) show(e);
        } catch {}
      }
    }
  }, 1000);
}

function help() {
  console.log(`${APP_NAME} – scheduled prompts for Claude Code   (command: domek, short: zb)

  domek                         UI: dashboard of all projects → tasks → history → session
  domek init [--command …] [--in-project]   add the current folder to the list; its ${CONFIG_NAME} goes to
                               ~/.domek/projects/ (nothing is written into the folder), --in-project: into the folder
  domek location [project|home] [--path]   where the project's ${CONFIG_NAME} is; project / home moves it into the
                               folder (e.g. to commit it) or out of it (approval and history stay)
  domek skill install|uninstall|status [--agent claude|hermes|antigravity|all]   the domek skill: lets an agent
                               create automations (no --agent: Claude Code; all: every installed agent)
  domek update                  update to the latest version (git pull, or a new download without git)
  domek update --check          only check whether a newer version is out
  domek update --mode auto|manual   automatic updates (installed when nothing runs) or manual; no value: show it
  domek --version               print the version
  domek projects                list projects with stats (⏸ = found automatically, waiting for approval)
  domek projects approve <dir>   let a project found on disk (or whose command changed) run its schedule
  domek list                    list tasks
  domek add --name … --schedule … --prompt …  [--agent claude|hermes|antigravity] [--model …] [--permission-mode …] [--effort …]
  domek clone <id> [--to <dir>] [--name …] [--enable]   copy a task (here or into another registered project);
                               the copy is disabled unless --enable and gets no webhook token
  domek run <id> [--no-wait] run a task now
  domek history [n] [--all]     recent runs
  domek resume [runId|last] [--print]   open a session (or print the command)
  domek rename <runId|sessionId> "<name>" [--dir …]   give a session / run a name that stays ("" = automatic again)
  domek inbox [--json]          what automations wait for: questions, missing outputs, new outputs
  domek overview [n] [--days N] [--json]   all projects: next runs, stats (24 h / 7 days, cost), active, inbox
  domek catchup [--ai] [--json]   what is going on in every active session (--ai: a short summary of each)
  domek answer <runId> <requestId|name> "<text>" | --choice <option> | --file <path>   answer a question
  domek files <id> [add <file> [--copy] | rm <name|path>]   files pinned to a task (listed in every run's prompt)
  domek daemon status|stop      background daemon (started automatically by domek; runs after you close it)
  domek daemon [--dir …]        run the schedules of all projects without a UI (+ the webhook listener, 127.0.0.1:7789)
  domek hook url <id>           webhook address of a task with "webhook": true (creates its token)
  domek hook rotate <id>        new webhook token – the old address stops working
  domek hook test <id> [file.json]   send a test request to the running daemon
  domek claude [claude args] Claude Code in this folder as a shared session of domek serve: the same live
                               session in this terminal, the app and on your phone (Active, ● live).
                               Ctrl-\\ detaches – the session keeps running. Needs a running domek serve.
  domek hermes [args] | domek shell   the same for Hermes Agent / a login shell
  domek attach [n|id]           attach this terminal to a live session (without an argument: the list)
  domek agents                  which agents (Claude Code, Hermes Agent) are installed / signed in, with versions
  domek agents install <agent> [--yes]   run its official installer (shown first, asks before running)
  domek agents login <agent> sign in to the agent (interactive)
  domek hermes subagents [N] Hermes Agent: subagent limit of one-shot runs (tasks, chats); without N print it,
                               with N set it (0–50, 0 = no limit; global for Hermes, Hermes' default is 2)
  domek mcp [--all] [--project <dir>]   MCP server (stdio) for agents: list tasks, run one, get its result
  domek mcp install [--global] [--all]  add it to .mcp.json of this project (--global: Claude Code user config)
  domek mcp install --agent hermes|antigravity|claude|all   for that agent (Hermes, agy: user-wide via their CLI)
  domek mcp status              which agents have it
  domek context status [--json] [--global]   what each agent sees here (instructions, skills, MCP) and where
                               they differ – read only
  domek context apply <code> [--item X] [--yes]   preview (and with --yes apply) a proposed fix; context undo
  domek logs [--slow|--all] [--since 2h] [--json] [--follow]   local diagnostic logs: errors, slow calls
  domek logs --messages [--all]   messages sent to agents that did not arrive (--all: every one)
  domek logs export [--out file.tar.gz] | path   pack the logs folder (~/.domek/logs) / print where it is
  domek bug [--print] [--no-errors]   report a bug: a masked report (version, system, recent errors) opened
                               as a new GitHub issue in the browser – you review and submit it (alias: domek report)
  domek feature --idea "…" [--title "…"] [--print]   request a feature: your idea opened as a new GitHub issue
  domek launchd install|uninstall|status  background daemon via launchd (macOS, starts at login)
  domek app [--foreground] [--yes]   the desktop app (asks to install it the first time; --yes: without asking)
  domek serve [--port 7788] [--host 127.0.0.1] [--token …] [--dir …]
                               the app UI in a browser + the schedules (for servers, e.g. over Tailscale);
                               always protected by a token (domek serve --show-token); --no-token only on 127.0.0.1;
                               --allow-insecure-lan adds plain-HTTP Wi-Fi addresses to "Connect phone"
  domek serve pair | devices | revoke [id|all] | rotate-token
                               one-time pairing link for a phone; paired devices (full access, like SSH), sign one or
                               all out, new token (signs everyone out – do this when a paired phone is lost)

  --dir <path>                 project folder (default: nearest with ${CONFIG_NAME}, or the current one);
                               --dir @assistant = the Inbox's automations (the Assistant's folder)

Schedule:  "daily 9:00", "weekdays 8:30", "weekend 10:00", "mon,wed,fri 9:00",
           "every 30m", "every 2h", "hourly", "once 2026-12-01 09:00", cron "0 9 * * 1-5"
           (Polish aliases like "codziennie 9:00" or "co 30m" work too)`);
}

// moving ~/.zenobot (or ~/.cc-scheduler) → ~/.domek (src/migrate.js) happens on first use – say so once, after the command
process.on('exit', () => {
  if (migrationNotes.length) process.stderr.write(migrationNotes.map((l) => `${CMD}: ${l.replace(/^\S+Z /, '')}`).join('\n') + '\n');
});

// the first start after an update by the domek.sh-era updater adds the domek command (once; src/update.js)
if (!fs.existsSync(path.join(homeDir(), '.commands-142'))) (await import('../src/server/update.js')).ensureCommandLinksOnce();

const commands = { tui, projects, skill, update, version, '--version': version, '-v': version, daemon, list, ls: list, history, runs: history, run: runCmd, resume: resumeCmd, rename: renameCmd, inbox: inboxCmd, overview: overviewCmd, catchup: catchupCmd, answer: answerCmd, files: filesCmd, hook: hookCmd, hooks: hookCmd, hermes: hermesCmd, agents: agentsCmd, add, clone: cloneCmd, init, location: locationCmd, launchd, serve, app: appCmd, mcp: mcpCmd, context: contextCmd, logs: logsCmd, bug: bugCmd, report: bugCmd, feature: featureCmd, help, '-h': help, '--help': help };
// `domek claude [claude args]`, `domek hermes [args]`, `domek shell`, `domek attach [id]` (036): the arguments go to the agent
// untouched (never parsed as domek flags – `domek claude --help` is Claude's help); `domek hermes subagents` stays as is
const rawArgs = process.argv.slice(2);
// (108: CLI subcommand names – `domek hermes subagents` is a command of its own)
const sessionCmd = ['claude', 'hermes', 'shell', 'attach'].includes(rawArgs[0]) && !(rawArgs[0] === 'hermes' && rawArgs[1] === 'subagents') ? rawArgs[0] : null;
if (sessionCmd) {
  const { sessionCommand } = await import('../src/sessions/attach-cli.js');
  process.exitCode = await sessionCommand(sessionCmd, rawArgs.slice(1));
  process.exit(process.exitCode); // stdin was put in flowing mode – it would keep the process alive
} else if ((flags.help || flags.h) && ['rename', 'inbox', 'overview', 'answer', 'files', 'mcp', 'context', 'logs', 'bug', 'report', 'feature'].includes(cmd)) await commands[cmd](); // its own usage
else if (flags.help || flags.h) help();
else if (flags.version) version();
else if (commands[cmd]) await commands[cmd]();
else {
  console.error(`unknown command "${cmd}"\n`);
  help();
  process.exit(1);
}
