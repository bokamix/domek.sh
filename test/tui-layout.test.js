// the dashboard header and table rows must fit the window (no wrapping) – otherwise Ink's frame gets taller than it
// counts and the header is drawn several times.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-tui-layout-'));
process.env.CCS_HOME = home;
after(() => fs.rmSync(home, { recursive: true, force: true }));
process.env.CCS_NO_DISCOVERY = '1';
const { dashboardLayout, daemonLine } = await import('../src/tui.js');

test('dashboard row fits the window from 60 to 200 columns', () => {
  for (let cols = 60; cols <= 200; cols++) {
    const l = dashboardLayout(cols);
    assert.ok(l.total <= cols - 2, `cols ${cols}: row ${l.total} > ${cols - 2}`);
    assert.ok(l.wName >= 8 && l.wName <= 30, `cols ${cols}: name ${l.wName}`);
    assert.ok(l.wOwner >= 'HANDLED BY'.length, `cols ${cols}: owner ${l.wOwner}`);
  }
  // 80×24 terminal: no ✓ ⚠ ✗ counters, but a readable folder name and "tomorrow 09:00" in NEXT
  const l80 = dashboardLayout(80);
  assert.equal(l80.counts, false);
  assert.ok(l80.wName >= 14);
  assert.ok(l80.wNext - 1 >= 'tomorrow 09:00'.length);
  // wide terminals keep all columns
  assert.equal(dashboardLayout(140).counts, true);
  assert.equal(dashboardLayout(140).runs, true);
});

test('daemon line is one line inside the header box', () => {
  for (const cols of [60, 78, 100, 140]) {
    const inner = Math.min(cols - 2, 140) - 4;
    for (const pid of [null, 12345]) {
      const s = daemonLine(pid, inner);
      assert.ok(s.length <= inner, `cols ${cols} pid ${pid}: ${s.length} > ${inner}`);
      assert.match(s, pid ? /daemon running/ : /daemon not running/);
    }
  }
  // wide enough: the full explanation
  assert.match(daemonLine(null, 136), /schedules stop when you close domek/);
});
