// Minimal headless smoke-test harness for the Electron desktop shell.
// Activated exclusively when DOMEK_SMOKE_TEST=1; no effect on normal app launches.
import fs from 'node:fs';
import path from 'node:path';

export const SMOKE_PREFIX = 'DOMEK_SMOKE_RESULT: ';
export const MIN_CCS_KEYS = 150;
export const CORE_CCS_METHODS = Object.freeze(['initial', 'snapshot', 'ptyOpen', 'listDir']);

/** Returns true only when the explicit Electron smoke-test mode is requested. */
export function isSmokeMode(env = process.env) {
  return env?.DOMEK_SMOKE_TEST === '1';
}

/** Keeps Electron's userData inside the isolated temporary DOMEK_HOME during smoke runs. */
export function initSmokeUserData(app, env = process.env) {
  const home = env?.DOMEK_HOME;
  if (!home) return null;
  const userData = path.join(home, 'electron-user-data');
  try {
    fs.mkdirSync(userData, { recursive: true, mode: 0o700 });
    app.setPath('userData', userData);
    return userData;
  } catch {
    return null;
  }
}

/**
 * Extracts a console error message from Electron's `console-message` event arguments.
 * Supports both Electron 35+/45+ object payloads (`details.level === 'error'`) and the legacy
 * positional signature `(event, level >= 3, message)`. Returns null for non-error levels.
 */
export function extractConsoleError(details, legacyLevel, legacyMessage) {
  const isObj = details && typeof details === 'object' && ('level' in details || 'message' in details);
  const level = isObj ? details.level : legacyLevel;
  const isError = level === 'error' || (typeof level === 'number' && level >= 3);
  if (!isError) return null;
  const msg = isObj ? details.message : legacyMessage;
  const source = isObj ? details.sourceId : '';
  const line = isObj ? details.lineNumber : null;
  const loc = source ? ` (${path.basename(String(source))}${line ? `:${line}` : ''})` : '';
  return `console error${loc}: ${String(msg || 'unknown error')}`;
}

/**
 * Builds the JS snippet evaluated inside the renderer after `did-finish-load` to verify preload
 * exposure, context isolation / sandbox, DOM mount, and a live IPC roundtrip through main -> appdata.
 */
export function buildRendererCheckScript() {
  const methodsJson = JSON.stringify(CORE_CCS_METHODS);
  return `(async () => {
    const hasCcs = typeof window.ccs === 'object' && window.ccs !== null;
    const ccsKeyCount = hasCcs ? Object.keys(window.ccs).length : 0;
    const coreMethods = ${methodsJson}.every((k) => typeof window.ccs?.[k] === 'function');
    const isolated = typeof window.require === 'undefined' && typeof window.process === 'undefined';
    const domMounted = Boolean(document.body && document.body.children.length > 0);
    // Wait briefly for the ES module renderer (app.js) to complete its initial render and drop body.booting.
    const bootDeadline = Date.now() + 3000;
    while (document.body?.classList?.contains('booting') && Date.now() < bootDeadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    const appBooted = Boolean(document.body && !document.body.classList.contains('booting'));
    let initialOk = false;
    let snapshotOk = false;
    let ipcError = null;
    if (hasCcs && typeof window.ccs.initial === 'function' && typeof window.ccs.snapshot === 'function') {
      try {
        const init = await window.ccs.initial();
        initialOk = Boolean(init && typeof init === 'object' && typeof init.screenshot === 'boolean');
        const snap = await window.ccs.snapshot();
        snapshotOk = Boolean(snap && typeof snap === 'object' && Array.isArray(snap.projects));
      } catch (err) {
        ipcError = String(err?.message || err);
      }
    }
    return {
      hasCcs,
      ccsKeyCount,
      coreMethods,
      isolated,
      domMounted,
      appBooted,
      initialOk,
      snapshotOk,
      ipcRoundtrip: initialOk && snapshotOk,
      ipcError,
    };
  })()`;
}

/**
 * Attaches smoke-test listeners and renderer verification to the main BrowserWindow.
 * Writes a single `DOMEK_SMOKE_RESULT: {...}` line to stdout and exits cleanly with 0 or 1.
 */
export function attachSmokeTest({ app, win, cleanup, timeoutMs = 20_000 }) {
  const errors = [];
  let finished = false;
  let safetyTimer = null;

  const finish = (result) => {
    if (finished) return;
    finished = true;
    clearTimeout(safetyTimer);
    const code = result.ok ? 0 : 1;
    const line = `${SMOKE_PREFIX}${JSON.stringify(result)}\n`;
    const exitNow = () => {
      try {
        cleanup?.();
      } catch {}
      app.exit(code);
    };
    let exited = false;
    const onceExit = () => {
      if (exited) return;
      exited = true;
      setImmediate(exitNow);
    };
    process.stdout.write(line, onceExit);
    setTimeout(onceExit, 200).unref?.();
  };

  process.on('uncaughtException', (err) => {
    errors.push(`uncaughtException: ${err?.message || String(err)}`);
    finish({ ok: false, checks: null, errors });
  });
  process.on('unhandledRejection', (reason) => {
    errors.push(`unhandledRejection: ${reason?.message || String(reason)}`);
  });

  const wc = win.webContents;
  wc.on('did-fail-load', (_e, code, desc, url) => {
    errors.push(`did-fail-load (${code}): ${desc || 'unknown'}${url ? ` [${url}]` : ''}`);
    finish({ ok: false, checks: null, errors });
  });
  wc.on('render-process-gone', (_e, details) => {
    errors.push(`render-process-gone: ${details?.reason || 'unknown'}`);
    finish({ ok: false, checks: null, errors });
  });
  wc.on('console-message', (details, legacyLevel, legacyMessage) => {
    const err = extractConsoleError(details, legacyLevel, legacyMessage);
    if (err) errors.push(err);
  });

  safetyTimer = setTimeout(() => {
    errors.push(`smoke test timed out after ${timeoutMs} ms`);
    finish({ ok: false, checks: null, errors });
  }, timeoutMs);
  safetyTimer.unref?.();

  wc.once('did-finish-load', async () => {
    try {
      const checks = await wc.executeJavaScript(buildRendererCheckScript(), true);
      if (!checks?.hasCcs) errors.push('window.ccs is missing in renderer');
      if ((checks?.ccsKeyCount ?? 0) < MIN_CCS_KEYS) {
        errors.push(`window.ccs exposed only ${checks?.ccsKeyCount ?? 0} keys (expected >= ${MIN_CCS_KEYS})`);
      }
      if (!checks?.coreMethods) errors.push(`missing core window.ccs methods (${CORE_CCS_METHODS.join(', ')})`);
      if (!checks?.isolated) errors.push('renderer is not isolated (window.require or window.process is defined)');
      if (!checks?.domMounted) errors.push('renderer DOM did not mount');
      if (!checks?.appBooted) errors.push('renderer app.js module did not finish booting');
      if (!checks?.ipcRoundtrip) {
        errors.push(`IPC roundtrip failed${checks?.ipcError ? `: ${checks.ipcError}` : ''}`);
      }
      finish({ ok: errors.length === 0, checks, errors });
    } catch (err) {
      errors.push(`executeJavaScript failed: ${err?.message || String(err)}`);
      finish({ ok: false, checks: null, errors });
    }
  });
}
