// "Update available" badge + one-click update for the desktop app (IPC) and `domek serve` (HTTP API) – one
// implementation for both, so the renderer (desktop/renderer, shared by the two) sees the same answers.
//   updateStatus()          → { check, running, result, restart }   check = checkForUpdate() (null: off / failed)
//   dismissUpdate(version)  → { ok }                                 hides the badge until a newer version
//   runUpdate()             → { ok, message, version?, log, restart } the whole log at the end (spawnSync – no stream)
//   restartApp()            → { ok } | { ok: false, command }        desktop: relaunch; serve: stop the process
//   codeUpdate()            → null | { version, startedWith, since, restart }   120: the code on disk is newer than
//                             this process runs (git pull / merge, an update elsewhere) – the page shows “domek.sh was
//                             updated – Restart”; restartApp() then works without an update done here
//   stopOldProcesses()      → { ok, log, risky }   122: stops the old serve(s) the update left running because they
//                             have live sessions and older code may end them (the button with the warning)
//   updateStatus().auto     → { mode, eligible, reason, ask, updated, failed, runs }   automatic updates (auto-update.js);
//                             runs = the version this process runs ("Updated to X" once it equals updated.to)
//   setUpdateMode(mode)     → { ok, mode } | { ok: false, error }    "auto" | "manual" (the first-start question, Settings)
//   dismissAutoFailure()    → { ok }                                 hides the "update failed" chip of an automatic update
// The app folder is a server-side option (never a client argument).
import { checkForUpdate, dismissUpdate, runUpdate, isVersion, serviceRestartCommand, APP_DIR } from './update.js';
import { stopOldProcesses as stopOldDefault, stopLines } from './oldprocs.js';
import { supervised, startStamp } from './codestamp.js';
import { autoUpdateStatus, setUpdateMode, clearAutoFailure, hideAutoFailure } from './auto-update.js';

const brief = (p) => ({ pid: p.pid, kind: p.kind, port: p.port ?? null, version: p.version ?? null, children: p.children ?? null });

/**
 * @param {{ dir?: string, mode: 'app' | 'serve', restart?: () => void, env?: object }} opts
 *   restart: what "Restart" does (desktop: relaunch the app; serve: stop the server). Without it there is no button.
 */
export function updateActions({ dir = APP_DIR, mode, restart = null, env = process.env, staleInfo = () => null, restartStale = null, staleKind = null, stopOld = stopOldDefault, bySystemd = null, runsVersion = () => startStamp().version } = {}) {
  let running = false;
  let result = null; // the last successful update (kept so a reloaded page still offers "Restart")

  /** How this process gets onto the new code once the update is done. */
  function restartInfo() {
    // a systemd service only when systemd started this process (126: INVOCATION_ID alone may be inherited)
    if (mode === 'serve' && supervised(env, bySystemd ? { bySystemd } : undefined) === 'systemd') {
      // a systemd service: stopping it from the page would only work with Restart=always – say the command instead
      return { kind: 'command', command: serviceRestartCommand() || 'systemctl restart <the domek.sh service>' };
    }
    if (!restart) return { kind: 'none' };
    return { kind: mode === 'serve' ? 'exit' : 'relaunch' };
  }
  /** restarting onto code that changed on disk – staleKind 'respawn' (the auto-started serve starts itself again). */
  function staleRestartInfo() {
    const info = restartInfo();
    if (info.kind === 'command' || !(restartStale || restart)) return info;
    return staleKind ? { kind: staleKind } : info;
  }
  const stale = () => {
    try {
      return staleInfo() || null;
    } catch {
      return null;
    }
  };

  return {
    async updateStatus() {
      const check = running || result ? null : await checkForUpdate({ dir });
      let auto = null;
      try {
        auto = { ...autoUpdateStatus(dir), runs: runsVersion() };
      } catch {}
      return { check, running, result, restart: restartInfo(), auto };
    },

    setUpdateMode(mode) {
      return setUpdateMode(mode);
    },

    dismissAutoFailure() {
      hideAutoFailure(); // the next automatic try still waits a day
      return { ok: true };
    },

    dismissUpdate(version) {
      if (!isVersion(version)) return { ok: false, error: 'not a version' };
      dismissUpdate(String(version).trim().replace(/^v/, ''));
      return { ok: true };
    },

    async runUpdate() {
      if (running) return { ok: false, message: 'an update is already running', log: '', restart: restartInfo() };
      if (result) return { ...result, restart: restartInfo() };
      running = true;
      const log = [];
      try {
        const r = await runUpdate({ dir, inherit: false, onLog: (l) => log.push(String(l)) });
        // every daemon / serve still on the old code is stopped (they start again with the app / domek) – never
        // this process; a serve from before 120 with live sessions waits for the button (risky)
        let risky = [];
        if (r.ok) {
          try {
            const st = await stopOld();
            log.push(...stopLines(st));
            risky = st.risky.map(brief);
          } catch (e) {
            log.push(`⚠ old processes: ${e.message}`);
          }
        }
        const out = { ...r, log: log.join('\n'), risky };
        if (r.ok) {
          result = out;
          clearAutoFailure();
        }
        return { ...out, restart: restartInfo() };
      } finally {
        running = false;
      }
    },

    /** the button "Stop old server" – the risky ones the update left (sessions may end: the page warns first). */
    async stopOldProcesses() {
      const pids = (result?.risky || []).map((p) => p.pid);
      if (!pids.length) return { ok: true, log: '', risky: [] };
      try {
        const st = await stopOld({ force: true, pids });
        const risky = st.stillRunning.map(brief);
        if (result) result = { ...result, risky, log: [result.log, ...stopLines(st)].filter(Boolean).join('\n') };
        return { ok: !risky.length, log: stopLines(st).join('\n'), risky };
      } catch (e) {
        return { ok: false, log: e.message, risky: result?.risky || [] };
      }
    },

    /** null, or what the "domek.sh was updated – Restart" bar needs (not while an update done here waits). */
    codeUpdate() {
      if (result || running) return null;
      const s = stale();
      return s ? { ...s, restart: staleRestartInfo() } : null;
    },

    /**
     * 127 (P2-6): the one restart a phone may ask for – onto code already on disk (the 120 bar), when it brings the
     * app back by itself (sessions sleep and wake). Stopping the server ("exit"), a service command or a restart after
     * an update made here stay on the computer → { ok: false, local: true }.
     */
    restartStaleRemote() {
      const here = { ok: false, local: true, error: 'restart it on the computer that runs domek.sh' };
      if (result || running || !stale()) return here;
      const info = staleRestartInfo();
      if (info.kind === 'command' || info.kind === 'exit' || info.kind === 'none') return here;
      const fn = restartStale || restart;
      if (!fn) return here;
      setTimeout(fn, 150);
      return { ok: true, kind: info.kind };
    },

    restartApp() {
      if (!result && !running && stale()) {
        const info = staleRestartInfo();
        if (info.kind === 'command') return { ok: false, command: info.command };
        const fn = restartStale || restart;
        if (!fn) return { ok: false, error: 'restart is not available here' };
        setTimeout(fn, 150);
        return { ok: true, kind: info.kind };
      }
      const info = restartInfo();
      if (!result) return { ok: false, error: 'nothing to restart – update first' };
      if (info.kind === 'command') return { ok: false, command: info.command };
      if (!restart) return { ok: false, error: 'restart is not available here' };
      setTimeout(restart, 150); // answer first, then go
      return { ok: true, kind: info.kind };
    },
  };
}
