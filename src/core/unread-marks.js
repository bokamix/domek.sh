// @ts-check
// 183: "Mark as unread" – sessions the user marked to come back to later. Kept in the app's home (unread.json), so
// the mark survives a restart and is the same in the desktop app and in `domek serve` (the phone): both read it with
// every `active` poll (appdata.activeView → unreadMarks). Opening the session clears it (the renderer calls
// setUnreadMark(key, false)). The key is the session's stable id (zbSideTree.markKeyOf): "<dir>\n<runId>", or
// "term:<pty>" for a terminal without a history entry (a plain shell – its mark ends with the terminal).
import fs from 'node:fs';
import path from 'node:path';
import { homeDir } from './registry.js';

const FILE = 'unread.json';
const MAX_MARKS = 300;
const MAX_AGE_MS = 30 * 24 * 3600_000; // a mark nobody acted on for 30 days goes away by itself
const RUN_ID = /^[A-Za-z0-9._-]{1,200}$/;

const file = () => path.join(homeDir(), FILE);

/** A key this module accepts: "<absolute dir>\n<runId>" or "term:<pty id>". */
export function validMarkKey(key) {
  if (typeof key !== 'string' || !key || key.length > 2000) return false;
  if (key.startsWith('term:')) return /^term:[A-Za-z0-9._:-]{1,200}$/.test(key);
  const i = key.lastIndexOf('\n');
  if (i <= 0) return false;
  const dir = key.slice(0, i);
  return path.isAbsolute(dir) && !dir.includes('\n') && RUN_ID.test(key.slice(i + 1));
}

function read() {
  try {
    const v = JSON.parse(fs.readFileSync(file(), 'utf8'));
    return v && typeof v.marks === 'object' && v.marks && !Array.isArray(v.marks) ? v.marks : {};
  } catch {
    return {};
  }
}

function fresh(marks, now) {
  const out = {};
  const keep = Object.entries(marks)
    .filter(([k, at]) => validMarkKey(k) && Number.isFinite(Date.parse(at)) && now - Date.parse(at) < MAX_AGE_MS)
    .sort((a, b) => Date.parse(b[1]) - Date.parse(a[1]))
    .slice(0, MAX_MARKS);
  for (const [k, at] of keep) out[k] = at;
  return out;
}

/** The keys marked unread now (newest first). */
export function unreadMarks(now = Date.now()) {
  return Object.keys(fresh(read(), now));
}

/** Marks (on = true) or clears one key. Returns { ok, marks } – marks: the keys after the change. */
export function setUnreadMark(key, on, now = Date.now()) {
  if (!validMarkKey(key)) return { ok: false, error: 'Not a session' };
  const marks = fresh(read(), now);
  const had = Object.prototype.hasOwnProperty.call(marks, key);
  if (on) marks[key] = new Date(now).toISOString();
  else delete marks[key];
  if (on || had) {
    const p = file();
    const tmp = `${p}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ marks: fresh(marks, now) }, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, p);
  }
  return { ok: true, marks: Object.keys(fresh(marks, now)) };
}
