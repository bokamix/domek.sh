#!/usr/bin/env node
// Headless Electron desktop smoke test runner.
//
//   node scripts/electron-smoke.mjs [--timeout <ms>]
//
// Launches the real Electron binary against desktop/ in an isolated temporary DOMEK_HOME with
// DOMEK_SMOKE_TEST=1, verifies renderer load, preload window.ccs exposure, contextIsolation/sandbox,
// DOM mount, and a live IPC roundtrip, then ensures the process exits cleanly with code 0.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(HERE, '..');
export const SMOKE_PREFIX = 'DOMEK_SMOKE_RESULT: ';
export const DEFAULT_TIMEOUT_MS = 30_000;

const STRIP_ENV_PREFIXES = ['DOMEK_', 'ZENOBLUE_', 'ZENOBOT_', 'CCS_'];

/**
 * Parses stdout captured from an Electron smoke run and validates the `DOMEK_SMOKE_RESULT: {...}` line.
 * @param {string} stdout
 * @returns {{ ok: boolean, result: Record<string, any> | null, error: string | null }}
 */
export function parseSmokeOutput(stdout) {
  const lines = String(stdout || '').split(/\r?\n/);
  let payload = null;
  for (const line of lines) {
    if (line.startsWith(SMOKE_PREFIX)) {
      payload = line.slice(SMOKE_PREFIX.length).trim();
    }
  }
  if (payload === null) {
    return { ok: false, result: null, error: 'Missing DOMEK_SMOKE_RESULT output line' };
  }
  let parsed;
  try {
    parsed = JSON.parse(payload);
  } catch (err) {
    return { ok: false, result: null, error: `Invalid DOMEK_SMOKE_RESULT JSON: ${err.message}` };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, result: null, error: 'Invalid DOMEK_SMOKE_RESULT payload: expected JSON object' };
  }
  if (parsed.ok === true) {
    return { ok: true, result: parsed, error: null };
  }
  const detail =
    Array.isArray(parsed.errors) && parsed.errors.length
      ? parsed.errors.join('; ')
      : typeof parsed.error === 'string' && parsed.error
        ? parsed.error
        : 'Smoke test reported failure';
  return { ok: false, result: parsed, error: detail };
}

/**
 * Builds an isolated environment for the Electron smoke run, stripping any inherited app env vars.
 * @param {Record<string, string | undefined>} baseEnv
 * @param {string} tmpHome
 * @returns {Record<string, string>}
 */
export function buildSmokeEnv(baseEnv, tmpHome) {
  const env = {};
  for (const [k, v] of Object.entries(baseEnv || {})) {
    if (v === undefined) continue;
    if (k === 'ELECTRON_RUN_AS_NODE') continue;
    if (STRIP_ENV_PREFIXES.some((p) => k.startsWith(p))) continue;
    env[k] = v;
  }
  env.DOMEK_HOME = tmpHome;
  env.DOMEK_NO_DISCOVERY = '1';
  env.DOMEK_NO_AUTO_DAEMON = '1';
  env.DOMEK_NO_UPDATE_CHECK = '1';
  env.DOMEK_CLAUDE_BIN = '/usr/bin/false';
  env.DOMEK_SMOKE_TEST = '1';
  return env;
}

/**
 * Returns the CLI arguments to pass to the Electron binary for the given platform.
 * @param {string} desktopDir
 * @param {NodeJS.Platform} [platform]
 * @returns {string[]}
 */
export function electronArgs(desktopDir, platform = process.platform) {
  if (platform === 'linux') {
    return ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', desktopDir];
  }
  return ['--disable-gpu', desktopDir];
}

/**
 * Resolves the local Electron binary inside `desktop/node_modules/.bin`.
 * @param {string} [repoRoot]
 * @param {NodeJS.Platform} [platform]
 * @returns {string}
 */
export function findElectronBin(repoRoot = REPO_ROOT, platform = process.platform) {
  const binName = platform === 'win32' ? 'electron.cmd' : 'electron';
  const binPath = path.join(repoRoot, 'desktop', 'node_modules', '.bin', binName);
  if (!fs.existsSync(binPath)) {
    throw new Error(`Electron binary not found at ${binPath}. Run: npm --prefix desktop install`);
  }
  return binPath;
}

/**
 * Runs the Electron smoke test and returns the structured outcome.
 * @param {{ repoRoot?: string, timeoutMs?: number }} [opts]
 */
export async function runElectronSmoke({ repoRoot = REPO_ROOT, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const electronBin = findElectronBin(repoRoot);
  const desktopDir = path.join(repoRoot, 'desktop');
  const tmpHome = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'domek-electron-smoke-')));
  const env = buildSmokeEnv(process.env, tmpHome);
  const args = electronArgs(desktopDir);
  const startedAt = Date.now();

  try {
    const run = await new Promise((resolve) => {
      const child = spawn(electronBin, args, {
        cwd: repoRoot,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      let timedOut = false;
      let killTimer = null;

      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        stdout += chunk;
      });
      child.stderr.on('data', (chunk) => {
        stderr += chunk;
      });

      const timer = setTimeout(() => {
        timedOut = true;
        try {
          child.kill('SIGTERM');
        } catch {}
        killTimer = setTimeout(() => {
          try {
            child.kill('SIGKILL');
          } catch {}
        }, 2000);
        killTimer.unref?.();
      }, timeoutMs);
      timer.unref?.();

      const done = (payload) => {
        clearTimeout(timer);
        clearTimeout(killTimer);
        resolve(payload);
      };

      child.on('error', (err) => {
        done({ code: 1, signal: null, stdout, stderr, timedOut, spawnError: err.message });
      });
      child.on('close', (code, signal) => {
        done({ code, signal, stdout, stderr, timedOut, spawnError: null });
      });
    });

    const durationMs = Date.now() - startedAt;
    if (run.spawnError) {
      return { ok: false, exitCode: 1, durationMs, result: null, stdout: run.stdout, stderr: run.stderr, error: `Failed to spawn Electron: ${run.spawnError}` };
    }
    if (run.timedOut) {
      return { ok: false, exitCode: run.code ?? 1, durationMs, result: null, stdout: run.stdout, stderr: run.stderr, error: `Electron smoke test timed out after ${timeoutMs} ms` };
    }

    const parsed = parseSmokeOutput(run.stdout);
    if (!parsed.ok) {
      return { ok: false, exitCode: run.code ?? 1, durationMs, result: parsed.result, stdout: run.stdout, stderr: run.stderr, error: parsed.error };
    }
    if (run.code !== 0) {
      const why = run.signal ? `terminated by signal ${run.signal}` : `exited with code ${run.code}`;
      return { ok: false, exitCode: run.code ?? 1, durationMs, result: parsed.result, stdout: run.stdout, stderr: run.stderr, error: `Electron ${why}` };
    }

    return { ok: true, exitCode: 0, durationMs, result: parsed.result, stdout: run.stdout, stderr: run.stderr, error: null };
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
}

function parseTimeoutArg(argv) {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--timeout' && argv[i + 1]) {
      const ms = Number(argv[i + 1]);
      if (Number.isFinite(ms) && ms > 0) return ms;
    }
  }
  return DEFAULT_TIMEOUT_MS;
}

export async function main(argv = process.argv.slice(2)) {
  try {
    const res = await runElectronSmoke({ timeoutMs: parseTimeoutArg(argv) });
    if (res.ok) {
      const keys = res.result?.checks?.ccsKeyCount ?? '?';
      console.log(`✓ Electron smoke test passed (${res.durationMs} ms, window.ccs: ${keys} keys, isolated, IPC ok)`);
      return 0;
    }
    console.error(`✗ Electron smoke test failed (${res.durationMs} ms, exit ${res.exitCode}): ${res.error}`);
    const stderrTail = String(res.stderr || '').trim().split('\n').slice(-20).join('\n');
    if (stderrTail) console.error(stderrTail);
    return 1;
  } catch (err) {
    console.error(`✗ ${err.message}`);
    return 1;
  }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  main().then((code) => {
    process.exitCode = code;
  });
}
