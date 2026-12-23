// 234: the new-automation chat's words – a schedule and a next run said the way a person says them ("Every weekday at
// 9:00", "First run tomorrow, Mon 21 Dec at 9:00"), the fix of an interval that does not divide the hour / day, and the
// risk words of a description. Pure functions (no files, no model) – the sentence after a save is built from these and
// the entry as it was saved.
import { parseSchedule, describeSchedule } from '../core/schedule.js';

const DAYS = ['Sundays', 'Mondays', 'Tuesdays', 'Wednesdays', 'Thursdays', 'Fridays', 'Saturdays'];
const SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const pad = (n) => String(n).padStart(2, '0');
const clock = (h, m) => `${Number(h)}:${pad(m)}`;

/** "Every weekday at 9:00" · "Every 30 minutes" · "Mondays at 8:00" · "Once on Mon 21 Dec at 9:00" (parsed schedule). */
export function humanWhen(parsed) {
  if (!parsed) return '';
  if (parsed.type === 'once') return `Once on ${dayLabel(parsed.at)} at ${clock(parsed.at.getHours(), parsed.at.getMinutes())}`;
  const [mi, ho, dom, mon, dow] = parsed.cron.expr.split(' ');
  if (dom === '*' && mon === '*') {
    if (/^\d+$/.test(mi) && /^\d+$/.test(ho)) {
      const t = clock(ho, mi);
      if (dow === '*') return `Every day at ${t}`;
      if (dow === '1-5') return `Every weekday at ${t}`;
      if (dow === '0,6') return `Weekends at ${t}`;
      if (/^\d$/.test(dow)) return `${DAYS[Number(dow)]} at ${t}`;
      if (/^[\d,]+$/.test(dow)) return `${[...parsed.cron.dow].sort().map((d) => SHORT[d]).join(', ')} at ${t}`;
    }
    if (dow === '*') {
      if (mi === '*' && ho === '*') return 'Every minute';
      if (ho === '*' && /^\*\/\d+$/.test(mi)) return `Every ${mi.slice(2)} minutes`;
      if (ho === '*' && mi === '0') return 'Every hour';
      if (/^\*\/\d+$/.test(ho) && mi === '0') return `Every ${ho.slice(2)} hours`;
    }
  }
  const d = describeSchedule(parsed);
  return d.charAt(0).toUpperCase() + d.slice(1);
}

/** "Mon 21 Dec" */
export const dayLabel = (d) => `${SHORT[d.getDay()]} ${d.getDate()} ${MONTHS[d.getMonth()]}`;

/** "today at 13:00" · "tomorrow, Mon 21 Dec at 9:00" · "Mon 28 Dec at 9:00" · "in 1 min" (Date | null). */
export function nextLabel(d, now = new Date()) {
  if (!d) return null;
  const mins = Math.round((d.getTime() - now.getTime()) / 60000);
  const t = clock(d.getHours(), d.getMinutes());
  if (mins < 60) return mins <= 1 ? 'in a minute' : `in ${mins} min`;
  const day0 = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const diff = Math.round((new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime() - day0) / 86400000);
  if (diff === 0) return `today at ${t}`;
  if (diff === 1) return `tomorrow, ${dayLabel(d)} at ${t}`;
  return `${dayLabel(d)} at ${t}`;
}

const MIN_STEPS = [1, 2, 3, 4, 5, 6, 10, 12, 15, 20, 30, 60];
const HOUR_STEPS = [1, 2, 3, 4, 6, 8, 12, 24];

/**
 * A schedule that does not parse only because its interval does not divide the hour / the day ("every 45m") →
 * { suggest, also, why } – the nearest even interval below (and the one above as the second choice). Else null.
 */
export function intervalFix(text) {
  const m = /^\s*(?:co|every)\s*(\d+)\s*(m|min|mins|minutes?|h|hr|hrs|hours?)\s*$/i.exec(String(text || ''));
  if (!m) return null;
  const n = Number(m[1]);
  const hours = /^h/i.test(m[2]);
  const steps = hours ? HOUR_STEPS : MIN_STEPS;
  if (steps.includes(n) || n < 1) return null;
  const below = [...steps].reverse().find((s) => s < n) ?? steps[0];
  const above = steps.find((s) => s > n) ?? null;
  const say = (s) => (hours ? (s === 24 ? 'daily 0:00' : `every ${s}h`) : s === 60 ? 'hourly' : `every ${s}m`);
  const why = hours ? `a schedule has to divide the day evenly, and ${n} hours doesn’t` : `a schedule has to divide the hour evenly, and ${n} doesn’t`;
  return { suggest: say(below), also: above ? say(above) : null, why };
}

/** parseSchedule without a throw → { parsed } | { error } */
export function tryParse(text) {
  try {
    return { parsed: parseSchedule(String(text || '')) };
  } catch (e) {
    return { error: e.message };
  }
}

// A description that asks for more than reading. Checked on the user's own words (the model's "access" may be wrong):
// any hit sends the entry to the card with Save – nothing above "only reading" is written without a click.
const RISKY_RE =
  /\b(edit|edits|modify|change the code|fix|fixes|refactor|rewrite|write (?:to|into|a|the)|create (?:a |the )?(?:file|pr|pull request|branch|issue)|commit|push|merge|deploy|release|delete|remove|rename|install|upgrade|update (?:the )?(?:deps|dependencies|packages)|run (?:the )?(?:tests?|build|script|command|npm|yarn|pnpm|make|lint)|npm|yarn|pnpm|pytest|cargo|docker|curl|wget|https?|webhook|email|e-mail|slack|telegram|post (?:to|on)|tweet|download|upload|comment on)\b/i;
export const soundsRisky = (text) => RISKY_RE.test(String(text || ''));

/** What a permission level lets the agent do, in words (the card's "Can" line). */
export function canWords(readOnly, permissionMode) {
  if (readOnly) return 'read files and git history; no edits, no commands that change anything';
  if (permissionMode === 'bypassPermissions') return 'anything, with no checks';
  if (permissionMode === 'plan') return 'only plan – nothing runs';
  return 'read and edit files and run commands (Claude Code’s auto mode decides what is safe)';
}
