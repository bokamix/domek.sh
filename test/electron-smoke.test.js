// Unit tests for scripts/electron-smoke.mjs and desktop/smoke.js (no Electron binary required).
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';

import {
  REPO_ROOT,
  SMOKE_PREFIX,
  buildSmokeEnv,
  electronArgs,
  parseSmokeOutput,
} from '../scripts/electron-smoke.mjs';
import { extractConsoleError, isSmokeMode } from '../desktop/smoke.js';

describe('parseSmokeOutput', () => {
  test('parses valid passing smoke result even with surrounding stdout noise', () => {
    const payload = {
      ok: true,
      checks: {
        hasCcs: true,
        ccsKeyCount: 168,
        coreMethods: true,
        isolated: true,
        domMounted: true,
        ipcRoundtrip: true,
      },
      errors: [],
    };
    const stdout = [
      'some startup log line',
      `${SMOKE_PREFIX}${JSON.stringify(payload)}`,
      '',
    ].join('\n');

    const parsed = parseSmokeOutput(stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.error, null);
    assert.equal(parsed.result?.checks?.ccsKeyCount, 168);
  });

  test('reports failure when smoke result has ok: false and errors array', () => {
    const payload = {
      ok: false,
      checks: { hasCcs: false, ccsKeyCount: 0 },
      errors: ['window.ccs is missing in renderer', 'IPC roundtrip failed'],
    };
    const parsed = parseSmokeOutput(`${SMOKE_PREFIX}${JSON.stringify(payload)}\n`);
    assert.equal(parsed.ok, false);
    assert.match(parsed.error || '', /window\.ccs is missing/);
    assert.match(parsed.error || '', /IPC roundtrip failed/);
  });

  test('reports failure when output line is missing', () => {
    const parsed = parseSmokeOutput('plain log without result line\n');
    assert.equal(parsed.ok, false);
    assert.equal(parsed.result, null);
    assert.match(parsed.error || '', /Missing DOMEK_SMOKE_RESULT/);
  });

  test('reports failure on malformed JSON payload', () => {
    const parsed = parseSmokeOutput(`${SMOKE_PREFIX}{not-valid-json\n`);
    assert.equal(parsed.ok, false);
    assert.equal(parsed.result, null);
    assert.match(parsed.error || '', /Invalid DOMEK_SMOKE_RESULT JSON/);
  });
});

describe('smoke environment and args helpers', () => {
  test('buildSmokeEnv strips inherited brand env vars and sets isolated smoke vars', () => {
    const env = buildSmokeEnv(
      {
        PATH: '/usr/bin',
        DOMEK_HOME: '/real/home',
        ZENOBLUE_HOME: '/old/home',
        ZENOBOT_CLAUDE_BIN: '/real/claude',
        CCS_HOME: '/legacy/home',
        ELECTRON_RUN_AS_NODE: '1',
      },
      '/tmp/smoke-home',
    );
    assert.equal(env.PATH, '/usr/bin');
    assert.equal(env.DOMEK_HOME, '/tmp/smoke-home');
    assert.equal(env.DOMEK_NO_DISCOVERY, '1');
    assert.equal(env.DOMEK_NO_AUTO_DAEMON, '1');
    assert.equal(env.DOMEK_NO_UPDATE_CHECK, '1');
    assert.equal(env.DOMEK_CLAUDE_BIN, '/usr/bin/false');
    assert.equal(env.DOMEK_SMOKE_TEST, '1');
    assert.equal('ZENOBLUE_HOME' in env, false);
    assert.equal('ZENOBOT_CLAUDE_BIN' in env, false);
    assert.equal('CCS_HOME' in env, false);
    assert.equal('ELECTRON_RUN_AS_NODE' in env, false);
  });

  test('electronArgs includes Linux container flags on linux', () => {
    assert.deepEqual(electronArgs('/app/desktop', 'linux'), [
      '--no-sandbox',
      '--disable-gpu',
      '--disable-dev-shm-usage',
      '/app/desktop',
    ]);
    assert.deepEqual(electronArgs('/app/desktop', 'darwin'), ['--disable-gpu', '/app/desktop']);
  });
});

describe('desktop/smoke.js helpers', () => {
  test('isSmokeMode only activates for DOMEK_SMOKE_TEST=1', () => {
    assert.equal(isSmokeMode({ DOMEK_SMOKE_TEST: '1' }), true);
    assert.equal(isSmokeMode({ DOMEK_SMOKE_TEST: '0' }), false);
    assert.equal(isSmokeMode({}), false);
  });

  test('extractConsoleError supports both Electron 45 object details and legacy numeric levels', () => {
    assert.equal(extractConsoleError({ level: 'info', message: 'hello' }), null);
    assert.equal(extractConsoleError({ level: 'warning', message: 'warn' }), null);
    assert.match(
      extractConsoleError({ level: 'error', message: 'boom', sourceId: 'file:///app/app.js', lineNumber: 42 }) || '',
      /console error \(app\.js:42\): boom/,
    );
    assert.equal(extractConsoleError({}, 2, 'warn'), null);
    assert.match(extractConsoleError({}, 3, 'legacy boom') || '', /console error: legacy boom/);
  });
});

describe('syntax checks', () => {
  for (const rel of ['desktop/main.js', 'desktop/smoke.js', 'scripts/electron-smoke.mjs']) {
    test(`node --check passes for ${rel}`, () => {
      const res = spawnSync(process.execPath, ['--check', path.join(REPO_ROOT, rel)], { encoding: 'utf8' });
      assert.equal(res.status, 0, res.stderr || `node --check failed for ${rel}`);
    });
  }
});
