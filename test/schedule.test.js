import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseSchedule, nextRun, describeSchedule, runsBetween, formatWhen } from '../src/core/schedule.js';

const D = (s) => new Date(s); // local time: "2026-11-28T08:59:00"
const fmt = (d) => d && `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;

test('daily 9:00 (English and Polish)', () => {
  const p = parseSchedule('daily 9:00');
  assert.equal(p.cron.expr, '0 9 * * *');
  assert.equal(fmt(nextRun(p, D('2026-11-28T08:59:30'))), '2026-11-28 09:00');
  assert.equal(fmt(nextRun(p, D('2026-11-28T09:00:00'))), '2026-11-29 09:00');
  assert.equal(describeSchedule(p), 'daily at 09:00');
  assert.equal(parseSchedule('daily at 9:00').cron.expr, '0 9 * * *');
  assert.equal(parseSchedule('codziennie 9:00').cron.expr, '0 9 * * *');
  assert.equal(parseSchedule('co dzień o 9').cron.expr, '0 9 * * *');
});

test('weekdays skip the weekend', () => {
  const p = parseSchedule('weekdays 8:30');
  // 2026-11-28 is a Saturday
  assert.equal(fmt(nextRun(p, D('2026-11-28T10:00:00'))), '2026-11-30 08:30');
  assert.equal(describeSchedule(p), 'weekdays at 08:30');
  assert.equal(parseSchedule('Dni robocze 8:30').cron.expr, '30 8 * * 1-5');
  assert.equal(describeSchedule(parseSchedule('weekend 10:00')), 'weekends at 10:00');
});

test('selected days in English and Polish', () => {
  assert.equal(parseSchedule('mon,wed 9:00').cron.expr, '0 9 * * 1,3');
  assert.equal(parseSchedule('mon wed 7:05').cron.expr, '5 7 * * 1,3');
  assert.equal(parseSchedule('pn,śr,pt 10:00').cron.expr, '0 10 * * 1,3,5');
  assert.equal(describeSchedule(parseSchedule('pn,śr 10:00')), 'mon, wed at 10:00');
});

test('intervals', () => {
  const p = parseSchedule('every 30m');
  assert.equal(p.cron.expr, '*/30 * * * *');
  assert.equal(fmt(nextRun(p, D('2026-11-28T10:10:00'))), '2026-11-28 10:30');
  assert.equal(parseSchedule('every 2h').cron.expr, '0 */2 * * *');
  assert.equal(parseSchedule('every 30 min').cron.expr, '*/30 * * * *');
  assert.equal(parseSchedule('hourly').cron.expr, '0 * * * *');
  assert.equal(parseSchedule('co 30m').cron.expr, '*/30 * * * *');
  assert.equal(parseSchedule('co 2h').cron.expr, '0 */2 * * *');
  assert.equal(parseSchedule('co godzinę').cron.expr, '0 * * * *');
  assert.equal(describeSchedule(p), 'every 30 min');
  assert.equal(describeSchedule(parseSchedule('hourly')), 'hourly');
  assert.equal(describeSchedule(parseSchedule('every 2h')), 'every 2 h (:00)');
});

test('one-off', () => {
  const p = parseSchedule('once 2026-12-01 09:00');
  assert.equal(p.type, 'once');
  assert.equal(fmt(nextRun(p, D('2026-11-28T10:00:00'))), '2026-12-01 09:00');
  assert.equal(nextRun(p, D('2026-12-02T10:00:00')), null);
  assert.equal(describeSchedule(p), 'once 2026-12-01 09:00');
  assert.equal(parseSchedule('raz 2026-12-01 09:00').type, 'once');
});

test('formatWhen', () => {
  const now = D('2026-11-28T12:00:00');
  assert.equal(formatWhen(D('2026-11-28T09:00:00'), now), 'today 09:00');
  assert.equal(formatWhen(D('2026-11-29T09:00:00'), now), 'tomorrow 09:00');
  assert.equal(formatWhen(D('2026-11-27T09:00:00'), now), 'yesterday 09:00');
  assert.equal(formatWhen(D('2026-12-01T09:00:00'), now), 'tue 01.12 09:00');
  assert.equal(formatWhen(D('2027-01-04T09:00:00'), now), 'mon 04.01.2027 09:00');
});

test('cron and OR semantics for day-of-month/day-of-week', () => {
  const p = parseSchedule('0 9 1 * 1');
  // 1 Dec 2026 is a Tuesday; 30 Nov is a Monday
  assert.equal(fmt(nextRun(p, D('2026-11-28T10:00:00'))), '2026-11-30 09:00');
  assert.equal(fmt(nextRun(p, D('2026-11-30T10:00:00'))), '2026-12-01 09:00');
  assert.equal(parseSchedule('0 9 * * 7').cron.dow.has(0), true);
});

test('runsBetween', () => {
  const p = parseSchedule('daily 9:00');
  const r = runsBetween(p, D('2026-11-25T10:00:00'), D('2026-11-28T09:30:00'));
  assert.deepEqual(r.map(fmt), ['2026-11-26 09:00', '2026-11-27 09:00', '2026-11-28 09:00']);
});

test('errors', () => {
  assert.throws(() => parseSchedule('sometime'), /not understood.*daily 9:00/);
  assert.throws(() => parseSchedule('daily 25:00'));
  assert.throws(() => parseSchedule('61 * * * *'));
  assert.throws(() => parseSchedule(''));
});
