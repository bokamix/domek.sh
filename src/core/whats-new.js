// 176: "What's new" – CHANGELOG.md of the installed copy (it ships in every release, scripts/export-release.mjs ALLOW)
// parsed into data the page renders with the DOM (never HTML): versions newest first, each with its date and its
// sections (Added / Changed / Fixed / …), each point with its bold lead as the title and the rest as the text.
// Inline markdown becomes tokens: text, code, bold, em and links (http(s) only – anything else stays plain text).
// No network: the file on disk is the whole source. A missing or broken file gives an empty list, never an error.
import fs from 'node:fs';
import path from 'node:path';
import { APP_DIR, currentVersion, installKind, releaseMode } from '../server/update.js';

/** The known section kinds (Keep a Changelog) – anything else keeps its own title with kind "other". */
const KINDS = new Set(['added', 'changed', 'fixed', 'removed', 'deprecated', 'security']);

/**
 * Inline markdown → tokens { t: 'text' | 'code' | 'b' | 'em' | 'link', v, href? }.
 * Bold may hold code or a link inside – it is flattened to its text (the card title is plain).
 */
export function inline(src) {
  const s = String(src ?? '');
  const out = [];
  const push = (t, v, extra) => {
    if (!v) return;
    const last = out[out.length - 1];
    if (t === 'text' && last?.t === 'text' && !extra) last.v += v;
    else out.push({ t, v, ...(extra || {}) });
  };
  let i = 0;
  let buf = '';
  const flush = () => {
    push('text', buf);
    buf = '';
  };
  while (i < s.length) {
    const c = s[i];
    if (c === '\\' && i + 1 < s.length && /[\\`*_[\]()]/.test(s[i + 1])) {
      buf += s[i + 1];
      i += 2;
      continue;
    }
    if (c === '`') {
      const end = s.indexOf('`', i + 1);
      if (end > i + 1) {
        flush();
        push('code', s.slice(i + 1, end));
        i = end + 1;
        continue;
      }
    }
    if (c === '*' && s[i + 1] === '*') {
      const end = s.indexOf('**', i + 2);
      if (end > i + 2) {
        flush();
        push('b', plain(s.slice(i + 2, end)));
        i = end + 2;
        continue;
      }
    }
    if ((c === '*' || c === '_') && s[i + 1] !== c && s[i + 1] && !/\s/.test(s[i + 1]) && (i === 0 || /[\s(]/.test(s[i - 1]))) {
      const end = s.indexOf(c, i + 1);
      if (end > i + 1 && !/\s/.test(s[end - 1]) && (end + 1 >= s.length || /[\s.,;:!?)]/.test(s[end + 1]))) {
        flush();
        push('em', plain(s.slice(i + 1, end)));
        i = end + 1;
        continue;
      }
    }
    if (c === '[') {
      const m = /^\[([^\]]+)\]\(([^)\s]+)\)/.exec(s.slice(i));
      if (m) {
        flush();
        const text = plain(m[1]);
        if (/^https?:\/\//i.test(m[2])) push('link', text, { href: m[2] });
        else push('text', text);
        i += m[0].length;
        continue;
      }
    }
    buf += c;
    i++;
  }
  flush();
  return out;
}

/** Inline markdown → its plain text (marks dropped, links → their text). */
export function plain(src) {
  return String(src ?? '')
    .replace(/\\([\\`*_[\]()])/g, '$1')
    .replace(/\[([^\]]+)\]\([^)\s]+\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/(^|[\s(])[*_]([^*_\s][^*_]*?)[*_](?=$|[\s.,;:!?)])/g, '$1$2');
}

/** A point's text → { title, text } – the bold lead (if the point starts with one) is the title. */
export function splitPoint(src) {
  const s = String(src ?? '').trim();
  const m = /^\*\*(.+?)\*\*(.*)$/s.exec(s);
  if (!m) return { title: null, text: inline(s) };
  let title = plain(m[1]).trim();
  const sep = /^\s*[–—:-]\s*/.test(m[2]); // "**Lead** – text" (a new sentence) vs "**Lead** and more" (one sentence)
  let rest = m[2].replace(/^\s*[–—:-]?\s*/, '');
  if (/[.:]$/.test(title) && !/\.\.\.$/.test(title)) title = title.slice(0, -1).trim();
  if (/^["“].*["”]$/.test(title)) title = title.slice(1, -1).trim(); // **"What next?"** → What next?
  rest = rest.trim();
  // "**Lead** – a home for …" → the rest starts with a capital in the card; a sentence that goes on stays as it is
  if (sep && rest && /^[a-z]/.test(rest) && !/^[a-z]+[A-Z]|^[a-z]\.[a-z]/.test(rest)) rest = rest[0].toUpperCase() + rest.slice(1);
  return { title: title || null, text: rest ? inline(rest) : [] };
}

const VERSION_HEAD = /^##\s+\[?([^\]\s]+)\]?(?:\s*[-–—]\s*(.+?))?\s*$/;
const ISO_DATE = /(\d{4}-\d{2}-\d{2})/;

/**
 * CHANGELOG.md text → { versions: [{ version, date, unreleased, sections: [{ kind, title, items: [{ title, text }] }] }] }
 * in the file's order (newest first by convention). Empty versions are kept (the caller decides), empty sections not.
 */
export function parseChangelog(text) {
  const versions = [];
  if (typeof text !== 'string' || !text) return { versions };
  let ver = null;
  let sec = null;
  let item = null; // { lines: [] }
  const endItem = () => {
    if (item && sec) {
      const p = splitPoint(item.lines.join(' ').replace(/\s+/g, ' '));
      if (p.title || p.text.length) sec.items.push(p);
    }
    item = null;
  };
  const endSec = () => {
    endItem();
    if (sec && ver && sec.items.length) ver.sections.push(sec);
    sec = null;
  };
  const openSec = (title) => {
    endSec();
    const t = String(title || '').trim();
    const k = t.toLowerCase();
    sec = { kind: KINDS.has(k) ? k : t ? 'other' : 'notes', title: t || 'Notes', items: [] };
  };
  let fence = false;
  for (const raw of text.replace(/\r\n?/g, '\n').split('\n')) {
    const line = raw.replace(/\s+$/, '');
    if (/^\s*```/.test(line)) {
      fence = !fence;
      continue;
    }
    if (fence) continue;
    if (/^##\s/.test(line) && !/^###/.test(line)) {
      endSec();
      const m = VERSION_HEAD.exec(line);
      const name = m ? m[1] : line.replace(/^##\s+/, '');
      const unreleased = /^unreleased$/i.test(name);
      const d = m?.[2] ? ISO_DATE.exec(m[2]) : null;
      ver = { version: unreleased ? 'Unreleased' : name.replace(/^v(?=\d)/, ''), date: d ? d[1] : null, unreleased, sections: [] };
      versions.push(ver);
      continue;
    }
    if (!ver) continue; // the file's title and intro
    if (/^#\s/.test(line)) continue;
    if (/^###\s/.test(line)) {
      openSec(line.replace(/^###+\s*/, ''));
      continue;
    }
    if (/^\[[^\]]+\]:\s*\S+/.test(line)) {
      endItem(); // link reference definitions at the bottom are no content
      continue;
    }
    const bullet = /^(\s*)[-*+]\s+(.*)$/.exec(line);
    if (bullet) {
      if (!sec) openSec('');
      if (bullet[1].length >= 2 && item) {
        item.lines.push(`· ${bullet[2]}`); // a nested point stays a part of its parent's text
        continue;
      }
      endItem();
      item = { lines: [bullet[2]] };
      continue;
    }
    if (!line.trim()) continue; // a blank line inside a point does not end it (Keep a Changelog wraps)
    if (item && /^\s+\S/.test(line)) {
      item.lines.push(line.trim());
      continue;
    }
    // a paragraph without a bullet – its own point
    if (!sec) openSec('');
    endItem();
    item = { lines: [line.trim()] };
  }
  endSec();
  return { versions };
}

/** "0.1.0" vs "0.0.2": >0 when a is newer (a pre-release is older than its release); null when not comparable. */
export function cmpVer(a, b) {
  const re = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/;
  const x = re.exec(String(a || ''));
  const y = re.exec(String(b || ''));
  if (!x || !y) return null;
  for (let i = 1; i <= 3; i++) if (Number(x[i]) !== Number(y[i])) return Number(x[i]) - Number(y[i]);
  if (x[4] && !y[4]) return -1;
  if (!x[4] && y[4]) return 1;
  return String(x[4] || '').localeCompare(String(y[4] || ''));
}

/** A developer's clone (a branch checked out, not a release) – the only place "Coming next" shows. */
export function isDevCopy(dir = APP_DIR) {
  try {
    return installKind(dir) === 'git' && !releaseMode(dir);
  } catch {
    return false;
  }
}

/**
 * What the page gets: { ok, current, dev, versions, next }.
 *   current – the version this process runs (runs) or, without it, package.json on disk
 *   versions – released versions with content, newest first
 *   next – the [Unreleased] entries (only in a developer's clone and only when there are some), else null
 */
export function whatsNew({ dir = APP_DIR, runs = null, dev = null } = {}) {
  let text = '';
  try {
    text = fs.readFileSync(path.join(dir, 'CHANGELOG.md'), 'utf8');
  } catch {}
  let parsed = { versions: [] };
  try {
    parsed = parseChangelog(text);
  } catch {}
  const current = runs || currentVersion(dir) || null;
  const isDev = dev ?? isDevCopy(dir);
  const released = parsed.versions.filter((v) => !v.unreleased && v.sections.length);
  released.sort((a, b) => cmpVer(b.version, a.version) ?? 0);
  const un = parsed.versions.find((v) => v.unreleased && v.sections.length) || null;
  return { ok: true, current, dev: !!isDev, versions: released, next: isDev && un ? { ...un, version: 'Coming next' } : null };
}
