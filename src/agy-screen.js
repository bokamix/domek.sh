// Antigravity (`agy`) asks for a permission or a choice in its own terminal UI only – its transcript shows
// nothing (the last step is the model's tool call, status DONE, without a result). So the question is read from the
// screen of its PTY: the end of the raw output replayed on a small virtual screen (agy redraws its live area with
// cursor-up + erase, and clears the whole screen now and then), then the bottom block is matched:
//
//   Command                                          ← header (above a ──── rule)
//   ───────────────
//   Reason: Merging a pull request …                 ← body (Reason: … / Requesting permission for: <command>)
//   Requesting permission for:
//      gh pr merge 1 --repo acme/widgets
//   --squash --delete-branch                         ← wrapped by agy at the terminal width
//
//   Run this command?                                ← the question
//   > 1. Yes, run command                            ← options, ">" = the highlighted one (wrapped lines joined)
//     2. Yes, and always allow …
//     4. No, cancel
//
//   ↑/↓ Navigate · tab Amend · ctrl+g edit/expand …  ← the footer: only a live picker has it
//   esc to cancel           auto · Gemini 4 Neon · high
//
// Answering = arrows from the highlighted option to the picked one, then Enter (a separate write); Esc cancels.

import crypto from 'node:crypto';

const TAIL = 64 * 1024; // the end of the output looked at

/**
 * Raw PTY output → the lines of its current screen (trailing spaces removed). Starts at the last full clear in the
 * tail; cursor moves (A B C D G H d), erase (J K), \r \n \b \t, save / restore; other sequences are skipped.
 * Lines are not wrapped at a width (agy wraps its text itself).
 */
export function screenOf(raw) {
  let s = String(raw || '');
  if (s.length > TAIL) {
    s = s.slice(-TAIL);
    const nl = s.indexOf('\n');
    s = nl >= 0 ? s.slice(nl + 1) : s;
  }
  const clear = Math.max(s.lastIndexOf('\x1b[2J'), s.lastIndexOf('\x1bc'));
  if (clear > 0) s = s.slice(clear);
  const lines = [[]];
  let row = 0;
  let col = 0;
  let saved = [0, 0];
  const line = () => {
    while (lines.length <= row) lines.push([]);
    return lines[row];
  };
  const chars = Array.from(s);
  for (let i = 0; i < chars.length; i++) {
    const c = chars[i];
    if (c === '\x1b') {
      const n = chars[i + 1];
      if (n === '[') {
        let j = i + 2;
        let params = '';
        while (j < chars.length && /[0-?]/.test(chars[j])) params += chars[j++];
        while (j < chars.length && /[ -/]/.test(chars[j])) j++;
        const fin = chars[j];
        i = j;
        if (fin == null) break;
        if (/^[<=>?]/.test(params)) continue; // private modes, kitty keyboard flags…
        const p = params.split(';').map((x) => (x === '' ? NaN : Number(x)));
        const n1 = Number.isFinite(p[0]) && p[0] > 0 ? p[0] : 1;
        if (fin === 'A') row = Math.max(0, row - n1);
        else if (fin === 'B' || fin === 'e') row += n1;
        else if (fin === 'C' || fin === 'a') col += n1;
        else if (fin === 'D') col = Math.max(0, col - n1);
        else if (fin === 'E') (row += n1), (col = 0);
        else if (fin === 'F') (row = Math.max(0, row - n1)), (col = 0);
        else if (fin === 'G' || fin === '`') col = n1 - 1;
        else if (fin === 'd') row = n1 - 1;
        else if (fin === 'H' || fin === 'f') {
          row = n1 - 1;
          col = Number.isFinite(p[1]) && p[1] > 0 ? p[1] - 1 : 0;
        } else if (fin === 'J') {
          const m = Number.isFinite(p[0]) ? p[0] : 0;
          if (m === 2 || m === 3) lines.splice(0, lines.length, []);
          else if (m === 0) {
            line().length = Math.min(line().length, col);
            lines.length = row + 1;
          }
        } else if (fin === 'K') {
          const m = Number.isFinite(p[0]) ? p[0] : 0;
          const l = line();
          if (m === 0) l.length = Math.min(l.length, col);
          else if (m === 2) l.length = 0;
          else for (let k = 0; k <= col && k < l.length; k++) l[k] = ' ';
        } else if (fin === 's') saved = [row, col];
        else if (fin === 'u') [row, col] = saved;
        continue;
      }
      if (n === ']' || n === 'P' || n === '^' || n === '_' || n === 'X') {
        // OSC / DCS / PM / APC: up to BEL or ESC \
        let j = i + 2;
        while (j < chars.length && chars[j] !== '\x07' && !(chars[j] === '\x1b' && chars[j + 1] === '\\')) j++;
        i = chars[j] === '\x07' ? j : j + 1;
        continue;
      }
      if (n === '(' || n === ')' || n === '*' || n === '+' || n === '#' || n === '%') {
        i += 2;
        continue;
      }
      if (n === '7') saved = [row, col];
      else if (n === '8') [row, col] = saved;
      else if (n === 'M') row = Math.max(0, row - 1);
      else if (n === 'E') (row += 1), (col = 0);
      else if (n === 'D') row += 1;
      i += 1;
      continue;
    }
    if (c === '\r') col = 0;
    else if (c === '\n') row++;
    else if (c === '\b') col = Math.max(0, col - 1);
    else if (c === '\t') col = (Math.floor(col / 8) + 1) * 8;
    else if (c < ' ' || c === '\x7f') continue;
    else {
      const l = line();
      while (l.length < col) l.push(' ');
      l[col++] = c;
    }
  }
  const out = lines.map((l) => Array.from(l, (x) => x ?? ' ').join('').replace(/\s+$/, ''));
  while (out.length && !out.at(-1)) out.pop();
  return out;
}

const OPTION = /^\s{0,6}([>❯›▸▶●]\s*)?(\d{1,2})[.)]\s+(\S.*)$/;
const RULE = /^\s*[─━═—–-]{5,}\s*$/;
const FOOTER = /esc to cancel|↑\/↓.*(navigate|select)|enter to (confirm|select)/i;
const join = (ls) => ls.map((x) => x.trim()).filter(Boolean).join(' ').replace(/\s+/g, ' ');

/**
 * The screen's lines → the open question of agy, or null:
 * { id, header, title, reason, command, text, options: [label], selected: index of the highlighted option }.
 * Only a picker at the bottom of the screen with its footer counts (an answered one is erased / scrolled away; a
 * numbered list in an answer has no footer and no highlighted line).
 */
export function questionOf(lines) {
  const L = Array.isArray(lines) ? lines : [];
  let i = L.length - 1;
  while (i >= 0 && !L[i].trim()) i--;
  // the footer: the last lines (at most 3) – one of them names its keys
  let foot = -1;
  for (let k = i; k >= 0 && k > i - 3; k--) if (FOOTER.test(L[k])) foot = k;
  if (foot < 0) return null;
  while (foot - 1 >= 0 && FOOTER.test(L[foot - 1])) foot--;
  // the options above it (blank lines skipped), up to the one numbered 1
  let k = foot - 1;
  while (k >= 0 && !L[k].trim()) k--;
  const block = [];
  let first = -1;
  for (; k >= 0 && block.length < 40; k--) {
    if (!L[k].trim()) continue;
    block.unshift(L[k]);
    const m = OPTION.exec(L[k]);
    if (m && m[2] === '1') {
      first = k;
      break;
    }
  }
  if (first < 0) return null;
  const options = [];
  let selected = -1;
  for (const l of block) {
    const m = OPTION.exec(l);
    if (m && Number(m[2]) === options.length + 1) {
      if (m[1]) {
        if (selected >= 0) return null; // two highlighted lines: not a picker
        selected = options.length;
      }
      options.push(m[3].trim());
    } else if (options.length) options[options.length - 1] = `${options.at(-1)} ${l.trim()}`;
    else return null;
  }
  if (options.length < 2 || selected < 0) return null;
  // the question: the line(s) right above the options, up to a blank line / a rule
  let t = first - 1;
  while (t >= 0 && !L[t].trim()) t--;
  if (t < 0 || RULE.test(L[t])) return null;
  const titleLines = [];
  for (; t >= 0 && L[t].trim() && !RULE.test(L[t]) && titleLines.length < 3; t--) titleLines.unshift(L[t]);
  // the body above it: up to a rule (the header is the line above that rule), at most 30 lines
  let b = t;
  const body = [];
  let header = null;
  let ruled = false;
  for (; b >= 0 && body.length < 30; b--) {
    if (RULE.test(L[b])) {
      ruled = true;
      let hdr = b - 1;
      while (hdr >= 0 && !L[hdr].trim()) hdr--;
      if (hdr >= 0 && hdr >= b - 2 && L[hdr].trim().length <= 60) header = L[hdr].trim();
      break;
    }
    body.unshift(L[b]);
  }
  let title = join(titleLines);
  // no rule: only the block right above the question (an answer's text above it is not part of the question)
  const own = ruled ? body : body.slice(body.findLastIndex((x) => !x.trim()) + 1);
  if (!ruled && titleLines.length > 1 && !own.length) title = join(titleLines);
  let reason = null;
  let command = null;
  let text = null;
  const reqAt = own.findIndex((x) => /^\s*requesting permission for:?\s*$/i.test(x));
  if (reqAt >= 0) {
    command = join(own.slice(reqAt + 1)) || null;
    const before = own.slice(0, reqAt);
    reason = join(before).replace(/^reason:\s*/i, '') || null;
  } else {
    const paras = [];
    let cur = [];
    for (const l of own) {
      if (!l.trim()) {
        if (cur.length) paras.push(join(cur));
        cur = [];
      } else cur.push(l);
    }
    if (cur.length) paras.push(join(cur));
    const r = paras.findIndex((p) => /^reason:/i.test(p));
    if (r >= 0) reason = paras.splice(r, 1)[0].replace(/^reason:\s*/i, '');
    text = paras.join('\n\n') || null;
  }
  const id = 'agy-' + crypto.createHash('sha1').update(JSON.stringify([header, title, reason, command, text, options])).digest('hex').slice(0, 12);
  return { id, header, title, reason, command, text, options, selected };
}

/** Raw PTY output → its open question (questionOf of screenOf) or null. */
export const agyQuestion = (raw) => questionOf(screenOf(raw));

const DOWN = '\x1b[B';
const UP = '\x1b[A';
/**
 * The keys that answer the question: 'cancel' → Esc; option index → arrows from the highlighted one, then Enter.
 * → [writes] or null (no such option).
 */
export function agyAnswerKeys(q, pick) {
  if (!q) return null;
  if (pick === 'cancel') return ['\x1b'];
  const n = Array.isArray(q.options) ? q.options.length : 0;
  if (!Number.isInteger(pick) || pick < 0 || pick >= n) return null;
  const d = pick - (Number.isInteger(q.selected) ? q.selected : 0);
  return [...Array(Math.abs(d)).fill(d > 0 ? DOWN : UP), '\r'];
}

/**
 * The question in the shape of the session list / Inbox (like Hermes's clarify: { id, questions: [{ question,
 * choices }] }) plus agy: the details for its card. command: the transcript's exact command line when it is the one on
 * the screen (the screen's is wrapped at the terminal width).
 */
export function agyQuestionView(q, { command = null, since = null } = {}) {
  if (!q) return null;
  // the screen's may be cut short (agy collapses a long command: "ctrl+g edit/expand") – a prefix of it counts too
  const flat = (x) => String(x || '').replace(/(…|\.\.\.)\s*$/, '').replace(/\s+/g, '');
  const shown = flat(q.command);
  const cmd = q.command && command && shown.length >= 4 && flat(command).startsWith(shown) ? String(command) : q.command;
  const agy = { header: q.header, title: q.title, reason: q.reason, command: cmd, text: q.text, options: q.options, selected: q.selected };
  return { id: q.id, since: since || new Date().toISOString(), questions: [{ question: q.title || q.header || 'Antigravity asks', ...(q.header ? { header: q.header } : {}), choices: q.options }], agy };
}
