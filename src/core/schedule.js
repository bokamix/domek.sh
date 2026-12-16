// @ts-check
// Parsing and describing schedules.
// Supported forms of the "schedule" field (local time). Polish aliases are accepted too.
//   5-field cron:            "0 9 * * 1-5"
//   daily:                   "daily 9:00", "daily at 09:00"          (pl: "codziennie 9:00")
//   weekdays:                "weekdays 8:30"                         (pl: "dni robocze 8:30")
//   weekend:                 "weekend 10:00", "weekends 10:00"
//   selected days:           "mon,wed,fri 9:00"                      (pl: "pn,śr,pt 9:00")
//   interval:                "every 30m", "every 2h", "hourly"       (pl: "co 30m", "co godzinę")
//   one-off:                 "once 2026-12-01 09:00"                 (pl: "raz 2026-12-01 09:00")

const DAY_ALIASES = {
  nd: 0, ndz: 0, niedz: 0, niedziela: 0, sun: 0, sunday: 0,
  pn: 1, pon: 1, poniedzialek: 1, mon: 1, monday: 1,
  wt: 2, wto: 2, wtorek: 2, tue: 2, tues: 2, tuesday: 2,
  sr: 3, sro: 3, sroda: 3, wed: 3, wednesday: 3,
  cz: 4, czw: 4, czwartek: 4, thu: 4, thur: 4, thurs: 4, thursday: 4,
  pt: 5, pia: 5, piatek: 5, fri: 5, friday: 5,
  so: 6, sb: 6, sob: 6, sobota: 6, sat: 6, saturday: 6,
};
const DAY_NAMES = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

/** Lowercase and strip diacritics (so Polish aliases like "śr" or "godzinę" match). */
function stripPl(s) {
  return s
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/ł/g, 'l')
    .trim();
}

function parseTime(t) {
  const m = /^(\d{1,2})(?::(\d{2}))?$/.exec(t);
  if (!m) return null;
  const h = Number(m[1]);
  const min = m[2] ? Number(m[2]) : 0;
  if (h > 23 || min > 59) return null;
  return { h, min };
}

function parseField(field, lo, hi, isDow = false) {
  const set = new Set();
  for (const part of field.split(',')) {
    let [range, stepStr] = part.split('/');
    const step = stepStr === undefined ? 1 : Number(stepStr);
    if (!Number.isInteger(step) || step < 1) throw new Error(`bad step "${part}"`);
    let a, b;
    if (range === '*') {
      a = lo;
      b = hi;
    } else if (range.includes('-')) {
      [a, b] = range.split('-').map(Number);
    } else {
      a = Number(range);
      b = stepStr === undefined ? a : hi;
    }
    if (!Number.isInteger(a) || !Number.isInteger(b) || a < lo || b > hi || a > b) {
      throw new Error(`value "${part}" out of range ${lo}-${hi}`);
    }
    for (let v = a; v <= b; v += step) set.add(isDow && v === 7 ? 0 : v);
  }
  return set;
}

export function parseCron(expr) {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) throw new Error('cron needs 5 fields: minute hour day-of-month month day-of-week');
  const [mi, ho, dom, mon, dow] = parts;
  return {
    minute: parseField(mi, 0, 59),
    hour: parseField(ho, 0, 23),
    dom: parseField(dom, 1, 31),
    month: parseField(mon, 1, 12),
    dow: parseField(dow, 0, 7, true),
    domAny: dom === '*',
    dowAny: dow === '*',
    expr: parts.join(' '),
  };
}

function dayMatches(c, d) {
  const domOk = c.dom.has(d.getDate());
  const dowOk = c.dow.has(d.getDay());
  if (!c.month.has(d.getMonth() + 1)) return false;
  // cron semantics: when both fields are restricted -> OR
  if (c.domAny && c.dowAny) return true;
  if (c.domAny) return dowOk;
  if (c.dowAny) return domOk;
  return domOk || dowOk;
}

/** Turns schedule text into {type:'cron', cron} or {type:'once', at: Date}. Throws an Error with a readable message. */
export function parseSchedule(input) {
  if (typeof input !== 'string' || !input.trim()) throw new Error('empty schedule');
  const raw = input.trim();
  const s = stripPl(raw).replace(/\s+/g, ' ');

  // one-off
  let m = /^(?:raz|once|jednorazowo|o|on|at)?\s*(\d{4}-\d{2}-\d{2})[ t](\d{1,2}:\d{2})$/.exec(s);
  if (m) {
    const [y, mo, d] = m[1].split('-').map(Number);
    const t = parseTime(m[2]);
    if (!t) throw new Error('invalid time');
    const at = new Date(y, mo - 1, d, t.h, t.min, 0, 0);
    if (isNaN(/** @type {any} */ (at)) || at.getMonth() !== mo - 1) throw new Error('invalid date');
    return { type: 'once', at };
  }

  // intervals
  if (/^(hourly|every hour|co godzine|co godz)$/.test(s)) return cronResult('0 * * * *');
  m = /^(?:co|every)\s*(\d+)\s*(m|min|mins|minut|minuty|minutes?|h|hr|hrs|godz|godzin|godziny|hours?)$/.exec(s);
  if (m) {
    const n = Number(m[1]);
    const unit = m[2].startsWith('m') ? 'm' : 'h';
    // "*/45" in cron restarts every hour (:00, :45, :00 …), so only divisors give an even interval
    if (unit === 'm') {
      if (n === 60) return cronResult('0 * * * *');
      if (n < 1 || n > 59) throw new Error('minute interval: 1-59');
      if (60 % n) throw new Error(`every ${n}m does not divide the hour evenly (runs would be uneven) – use one of 1, 2, 3, 4, 5, 6, 10, 12, 15, 20, 30 or a cron expression, e.g. "0,45 * * * *"`);
      return cronResult(n === 1 ? '* * * * *' : `*/${n} * * * *`);
    }
    if (n === 24) return cronResult('0 0 * * *');
    if (n < 1 || n > 23) throw new Error('hour interval: 1-23');
    if (24 % n) throw new Error(`every ${n}h does not divide the day evenly (runs would be uneven) – use one of 1, 2, 3, 4, 6, 8, 12 or a cron expression, e.g. "0 9,16 * * *"`);
    return cronResult(n === 1 ? '0 * * * *' : `0 */${n} * * *`);
  }

  // day + time
  m = /^(.+?)\s+(?:o\s+|at\s+)?(\d{1,2}(?::\d{2})?)$/.exec(s);
  if (m) {
    const t = parseTime(m[2]);
    const what = m[1].trim();
    if (t) {
      let dow = null;
      if (/^(codziennie|codzien|co dzien|co dziennie|daily|every day|kazdego dnia|dzien)$/.test(what)) dow = '*';
      else if (/^(dni robocze|robocze|weekdays|pn-pt|mon-fri)$/.test(what)) dow = '1-5';
      else if (/^(weekend|weekends)$/.test(what)) dow = '0,6';
      else {
        const days = what.split(/[ ,]+/).filter(Boolean);
        if (days.length && days.every((d) => d in DAY_ALIASES)) {
          dow = [...new Set(days.map((d) => DAY_ALIASES[d]))].sort().join(',');
        }
      }
      if (dow !== null) return cronResult(`${t.min} ${t.h} * * ${dow}`);
    }
  }

  // cron
  if (/^[\d*/,\- ]+$/.test(s) && s.split(' ').length === 5) return cronResult(s);

  throw new Error('not understood – try "daily 9:00", "weekdays 8:30", "mon,fri 10:00", "every 30m", "once 2026-12-01 09:00" or cron "0 9 * * *"');
}

function cronResult(expr) {
  return { type: 'cron', cron: parseCron(expr) };
}

/** Next run strictly after `after` (Date), or null. */
export function nextRun(parsed, after = new Date()) {
  if (parsed.type === 'once') return parsed.at > after ? parsed.at : null;
  const c = parsed.cron;
  const d = new Date(after.getTime());
  d.setSeconds(0, 0);
  d.setMinutes(d.getMinutes() + 1);
  const limit = after.getTime() + 366 * 24 * 3600 * 1000 * 5;
  while (d.getTime() < limit) {
    if (!dayMatches(c, d)) {
      d.setDate(d.getDate() + 1);
      d.setHours(0, 0, 0, 0);
      continue;
    }
    if (!c.hour.has(d.getHours())) {
      d.setHours(d.getHours() + 1, 0, 0, 0);
      continue;
    }
    if (!c.minute.has(d.getMinutes())) {
      d.setMinutes(d.getMinutes() + 1, 0, 0);
      continue;
    }
    return new Date(d.getTime());
  }
  return null;
}

/** All run times in the interval (from, to], at most `max`. */
export function runsBetween(parsed, from, to, max = 50) {
  const out = [];
  let cur = from;
  while (out.length < max) {
    const n = nextRun(parsed, cur);
    if (!n || n > to) break;
    out.push(n);
    cur = n;
  }
  return out;
}

const pad = (n) => String(n).padStart(2, '0');

/** Human-readable description in English. */
export function describeSchedule(parsed) {
  if (parsed.type === 'once') return `once ${formatDateTime(parsed.at)}`;
  const c = parsed.cron;
  const [mi, ho, dom, mon, dow] = c.expr.split(' ');
  const simpleTime = /^\d+$/.test(mi) && /^\d+$/.test(ho);
  if (dom === '*' && mon === '*') {
    if (simpleTime) {
      const t = `${pad(ho)}:${pad(mi)}`;
      if (dow === '*') return `daily at ${t}`;
      if (dow === '1-5') return `weekdays at ${t}`;
      if (dow === '0,6') return `weekends at ${t}`;
      if (/^[\d,]+$/.test(dow)) return `${[...c.dow].sort().map((d) => DAY_NAMES[d]).join(', ')} at ${t}`;
    }
    if (dow === '*') {
      if (ho === '*' && mi === '*') return 'every minute';
      // raw cron "*/45" is not "every 45 min" (it restarts each hour) – only divisors are described as intervals
      if (ho === '*' && /^\*\/\d+$/.test(mi) && 60 % Number(mi.slice(2)) === 0) return `every ${mi.slice(2)} min`;
      if (ho === '*' && /^\d+$/.test(mi)) return mi === '0' ? 'hourly' : `hourly (:${pad(mi)})`;
      if (/^\*\/\d+$/.test(ho) && /^\d+$/.test(mi) && 24 % Number(ho.slice(2)) === 0) return `every ${ho.slice(2)} h (:${pad(mi)})`;
    }
  }
  return `cron ${c.expr}`;
}

export function formatDateTime(d) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** Short, relative description of a time: "today 09:00", "tomorrow 09:00", "mon 01.12 09:00". */
export function formatWhen(d, now = new Date()) {
  if (!d) return '—';
  const t = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const day0 = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const diffDays = Math.round((new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime() - day0) / 86400000);
  if (diffDays === 0) return `today ${t}`;
  if (diffDays === 1) return `tomorrow ${t}`;
  if (diffDays === -1) return `yesterday ${t}`;
  const sameYear = d.getFullYear() === now.getFullYear();
  return `${DAY_NAMES[d.getDay()]} ${pad(d.getDate())}.${pad(d.getMonth() + 1)}${sameYear ? '' : '.' + d.getFullYear()} ${t}`;
}
