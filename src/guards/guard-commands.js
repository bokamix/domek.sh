// "night guards" – destructive shell commands an automation run of Claude Code may not run, checked by the
// PreToolUse hook of the run (src/defer-hook.js, settings from src/run-settings.js). Also: tool writes to the agent's
// own files (domek.json, AGENTS.md, CLAUDE.md, .agents/**, .claude/settings*.json, .mcp.json, ~/.domek).
//
// Not a list of regexes over the whole line: the command is tokenized like a POSIX shell (quotes, escapes, ; && || |
// &, newlines, subshells, $(…) and `…`, redirections, here-documents), each simple command loses its env prefix and
// wrappers (env, sudo, command, exec, nohup, time, nice, timeout, xargs, …), and `sh/bash -c`, `eval`, a script piped
// or fed by a here-document to a shell, `source` / `bash file.sh` (small files) and `find -exec` are checked
// recursively. `cd` is followed along the line.
// Limits (documented, not covered): code inside other interpreters only through its string literals (python -c,
// node -e…), git aliases, npm/make scripts, remote commands (ssh, docker exec, kubectl exec – checked as commands, but
// relative paths count as outside), variables set outside the command line, files written by programs (cp, python…)
// to paths only known at run time. The real protection of the agent files is the restore after the run
// (src/guard-files.js).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { outboxHome } from '../core/migrate.js';
import { repoPathOfUrl, allowPushEntry, pushRemoteUrls } from './git-remotes.js';
import { sharesHomeInode } from './home-inode.js';
import { CONFIG_NAMES, HOME_DIR_NAME, LEGACY_HOME_DIR_NAMES } from '../core/brand.js';

const DYN = '\u0000'; // marks a part only known at run time ($VAR, $(…), `…`)
const MAX_DEPTH = 6;
const MAX_SRC = 256 * 1024;

// ---------- tokenizer ----------

/**
 * Shell source → { cmds: [{ words: [{ v, dyn, glob }], redirs: [{ op, target }], stdin, pipeFrom }], subs: [script] }.
 * Never throws on odd input: an unclosed quote simply ends the word.
 */
export function parseShell(src, vars = {}) {
  const s = String(src || '').slice(0, MAX_SRC);
  const toks = [];
  const subs = [];
  let w = null; // current word
  const heredocs = []; // waiting for the body: { tok, delim, strip }
  let wantDelim = null; // the << token waiting for its delimiter word
  const startWord = () => {
    if (!w) w = { v: '', dyn: false, glob: false, quoted: false };
  };
  const endWord = () => {
    if (!w) return;
    if (wantDelim) {
      heredocs.push({ tok: wantDelim, delim: w.v, strip: wantDelim.op === '<<-' });
      wantDelim.delim = w.v;
      wantDelim = null;
    } else toks.push({ t: 'w', ...w });
    w = null;
  };
  const readBalanced = (i) => {
    // s[i] is just after "$(" – returns [inner, index after ")"]
    let depth = 1;
    let j = i;
    let q = null;
    for (; j < s.length; j++) {
      const c = s[j];
      if (q) {
        if (c === '\\' && q === '"') j++;
        else if (c === q) q = null;
        continue;
      }
      if (c === "'" || c === '"') q = c;
      else if (c === '\\') j++;
      else if (c === '(') depth++;
      else if (c === ')' && --depth === 0) return [s.slice(i, j), j + 1];
    }
    return [s.slice(i), s.length];
  };
  const expand = (i) => {
    // s[i] === '$' → [text, dyn, next index]
    const n = s[i + 1];
    if (n === '(') {
      if (s[i + 2] === '(') {
        const [inner, k] = readBalanced(i + 2); // $(( arithmetic ))
        return [DYN, true, k];
      }
      const [inner, k] = readBalanced(i + 2);
      subs.push(inner);
      return [/^\s*mktemp\b/.test(inner) ? `${os.tmpdir()}/${DYN}` : DYN, !/^\s*mktemp\b/.test(inner), k];
    }
    if (n === '{') {
      const k = s.indexOf('}', i + 2);
      const name = s.slice(i + 2, k < 0 ? s.length : k);
      const v = varValue(/^[A-Za-z_]\w*$/.test(name) ? name : '', vars);
      return [v ?? DYN, v == null, k < 0 ? s.length : k + 1];
    }
    const m = /^[A-Za-z_]\w*|^[0-9@*#?$!-]/.exec(s.slice(i + 1));
    if (!m) return ['$', false, i + 1];
    const v = varValue(m[0], vars);
    return [v ?? DYN, v == null, i + 1 + m[0].length];
  };
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (c === '\\' && s[i + 1] === '\n') {
      i += 2;
      continue;
    }
    if (c === ' ' || c === '\t' || c === '\r') {
      endWord();
      i++;
      continue;
    }
    if (c === '#' && !w) {
      while (i < s.length && s[i] !== '\n') i++;
      continue;
    }
    if (c === '\n') {
      endWord();
      toks.push({ t: 'op', v: '\n' });
      i++;
      // here-document bodies start on the next line
      while (heredocs.length) {
        const h = heredocs.shift();
        const lines = [];
        while (i < s.length) {
          let e = s.indexOf('\n', i);
          if (e < 0) e = s.length;
          const line = s.slice(i, e);
          i = e + 1;
          if ((h.strip ? line.replace(/^\t+/, '') : line) === h.delim) break;
          lines.push(line);
        }
        h.tok.body = lines.join('\n');
      }
      continue;
    }
    if (c === "'") {
      startWord();
      w.quoted = true;
      const k = s.indexOf("'", i + 1);
      w.v += s.slice(i + 1, k < 0 ? s.length : k);
      i = k < 0 ? s.length : k + 1;
      continue;
    }
    if (c === '"') {
      startWord();
      w.quoted = true;
      i++;
      while (i < s.length && s[i] !== '"') {
        if (s[i] === '\\' && i + 1 < s.length) {
          w.v += '$`"\\\n'.includes(s[i + 1]) ? s[i + 1] : s[i] + s[i + 1];
          i += 2;
        } else if (s[i] === '$') {
          const [t, dyn, k] = expand(i);
          w.v += t;
          w.dyn ||= dyn;
          i = k;
        } else if (s[i] === '`') {
          const k = s.indexOf('`', i + 1);
          subs.push(s.slice(i + 1, k < 0 ? s.length : k));
          w.v += DYN;
          w.dyn = true;
          i = k < 0 ? s.length : k + 1;
        } else w.v += s[i++];
      }
      i++;
      continue;
    }
    if (c === '\\') {
      startWord();
      w.v += s[i + 1] ?? '';
      i += 2;
      continue;
    }
    if (c === '$') {
      startWord();
      const [t, dyn, k] = expand(i);
      w.v += t;
      w.dyn ||= dyn;
      i = k;
      continue;
    }
    if (c === '`') {
      startWord();
      const k = s.indexOf('`', i + 1);
      subs.push(s.slice(i + 1, k < 0 ? s.length : k));
      w.v += DYN;
      w.dyn = true;
      i = k < 0 ? s.length : k + 1;
      continue;
    }
    if ((c === '<' || c === '>') && s[i + 1] === '(') {
      // process substitution <(…) / >(…)
      const [inner, k] = readBalanced(i + 2);
      subs.push(inner);
      startWord();
      w.v += DYN;
      w.dyn = true;
      i = k;
      continue;
    }
    if (c === '<' || c === '>' || (c === '&' && s[i + 1] === '>')) {
      // an fd number glued to the operator (2>) is not a word
      if (w && !w.quoted && /^\d+$/.test(w.v)) w = null;
      endWord();
      const m = /^(<<<|<<-|<<|<>|<&|>>|>\||>&|&>>|&>|<|>)/.exec(s.slice(i));
      const op = m[1];
      i += op.length;
      if (op === '<&' || op === '>&') {
        // dup: 2>&1, >&2 – the target is an fd (or "-")
        while (s[i] === ' ') i++;
        const m2 = /^(\d+|-)/.exec(s.slice(i));
        if (m2) {
          i += m2[0].length;
          continue;
        }
      }
      const tok = { t: 'redir', op };
      toks.push(tok);
      if (op === '<<' || op === '<<-') wantDelim = tok;
      continue;
    }
    if (c === ';' || c === '&' || c === '|' || c === '(' || c === ')') {
      endWord();
      const m = /^(&&|\|\||;;|\|&|[;&|()])/.exec(s.slice(i));
      toks.push({ t: 'op', v: m[1] });
      i += m[1].length;
      continue;
    }
    startWord();
    if (c === '*' || c === '?' || c === '[') w.glob = true;
    if (c === '~' && w.v === '' && !w.quoted && (s[i + 1] === undefined || s[i + 1] === '/' || /[\s;&|)]/.test(s[i + 1]))) {
      w.v += os.homedir();
      i++;
      continue;
    }
    w.v += c;
    i++;
  }
  endWord();
  // unterminated here-document (no newline after the line): its body is whatever follows – nothing
  // build commands
  const cmds = [];
  let cur = null;
  const newCmd = (pipeFrom = null) => ({ words: [], redirs: [], stdin: null, pipeFrom });
  cur = newCmd();
  const push = () => {
    if (cur.words.length || cur.redirs.length) cmds.push(cur);
  };
  for (let k = 0; k < toks.length; k++) {
    const t = toks[k];
    if (t.t === 'w') cur.words.push({ v: t.v, dyn: t.dyn, glob: t.glob });
    else if (t.t === 'redir') {
      if (t.op === '<<' || t.op === '<<-') {
        cur.stdin = (cur.stdin ? cur.stdin + '\n' : '') + (t.body || '');
        continue;
      }
      const nx = toks[k + 1];
      const target = nx && nx.t === 'w' ? nx : null;
      if (target) k++;
      if (t.op === '<<<') cur.stdin = (cur.stdin ? cur.stdin + '\n' : '') + (target?.v || '');
      else cur.redirs.push({ op: t.op, target: target ? { v: target.v, dyn: target.dyn, glob: target.glob } : null });
    } else if (t.v === '|' || t.v === '|&') {
      push();
      const prev = cur.words.length || cur.redirs.length ? cmds.length - 1 : null;
      cur = newCmd(prev);
    } else {
      push();
      cur = newCmd();
    }
  }
  push();
  return { cmds, subs };
}

function varValue(name, vars) {
  if (!name) return null;
  if (Object.prototype.hasOwnProperty.call(vars, name)) return vars[name];
  if (name === 'HOME') return os.homedir();
  if (name === 'TMPDIR') return os.tmpdir();
  return null;
}

// ---------- paths ----------

/**
 * p resolved the way the kernel does it – segment by segment, a symlink replaced by its target *before* a later
 * ".." is applied (path.resolve would drop "lk/.." first: <allowed>/lk/../state.json with lk → ~/.domek/projects/p/runs
 * really writes ~/.domek/projects/p/state.json). A dangling link is followed too; the part that does not exist yet is
 * appended as it is. → { p, unsure }: unsure = a ".." after a segment that does not exist (the kernel would fail, so it
 * only works if the same command line creates that segment first – maybe as a symlink) or a symlink loop.
 */
export function walkPath(p, cwd = null) {
  let raw = String(p);
  if (!raw.startsWith('/')) raw = `${cwd || process.cwd()}/${raw}`;
  const stack = raw.split('/').reverse();
  let cur = '/';
  let missing = false;
  let unsure = false;
  let hops = 0;
  while (stack.length) {
    const seg = stack.pop();
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      if (missing) unsure = true;
      cur = path.dirname(cur);
      continue;
    }
    const next = cur === '/' ? `/${seg}` : `${cur}/${seg}`;
    if (!missing) {
      let st = null;
      try {
        st = fs.lstatSync(next);
      } catch {}
      if (st?.isSymbolicLink()) {
        let t = null;
        try {
          t = fs.readlinkSync(next);
        } catch {}
        if (t != null && ++hops <= 40) {
          if (t.startsWith('/')) cur = '/';
          for (const x of t.split('/').reverse()) stack.push(x);
          continue;
        }
        unsure = true;
      }
      if (!st) missing = true;
    }
    cur = next;
  }
  return { p: cur, unsure };
}
/** The real path of p (symlinks resolved as the kernel does; the part that does not exist appended). */
export function realish(p, cwd = null) {
  return walkPath(p, cwd).p;
}
/** An existing regular file with more than one hard link (another name of it may be a protected file). */
export function hardLinked(p) {
  try {
    const st = fs.statSync(p);
    return st.isFile() && st.nlink > 1;
  } catch {
    return false;
  }
}
const low = (p) => p.toLowerCase();
const inside = (p, dir) => {
  const a = low(p);
  const b = low(dir).replace(/\/+$/, '');
  return a === b || a.startsWith(b + '/');
};
const TMP_ROOTS = () => [...new Set(['/tmp', '/private/tmp', '/var/tmp', '/private/var/tmp', '/var/folders', '/private/var/folders', os.tmpdir()].map((d) => realish(d)))];

/** Files of the agent a run may not change: per root + domek.sh's own home. */
export const AGENT_FILE_NAMES = [...CONFIG_NAMES, 'AGENTS.md', 'CLAUDE.md', 'CLAUDE.local.md', '.mcp.json', '.claude/settings.json', '.claude/settings.local.json'];
export const AGENT_DIR_NAMES = ['.agents'];
/**
 * + the outside outboxes (~/.domek-outbox, src/migrate.js outboxHome) – a run may write only its own
 * outbox there (ownOutbox: from domek.sh, never from the call), not another run's or chat's.
 */
export function protectedPaths(roots, zenoHome, ownOutbox = null) {
  const files = [];
  const dirs = [];
  for (const r of roots) {
    for (const f of AGENT_FILE_NAMES) files.push(realish(path.join(r, f)));
    for (const d of AGENT_DIR_NAMES) dirs.push(realish(path.join(r, d)));
  }
  const obHome = zenoHome ? realish(outboxHome(zenoHome)) : null;
  if (zenoHome) dirs.push(realish(zenoHome), obHome);
  // the exception holds only for the outbox root, and only for an outbox under it (never one inside ~/.domek)
  const own = ownOutbox && obHome ? realish(ownOutbox) : null;
  return { files, dirs, allow: own && inside(own, obHome) && own !== obHome ? [own] : [], allowUnder: obHome };
}
/**
 * abs path (already real-ish) → the protected path it hits (itself, inside a protected dir, or – ancestors=true – containing
 * one). A path inside prot.allow (the run's own outbox) is not "inside" a protected dir; a parent of it still is.
 */
export function hitsProtected(abs, prot, { ancestors = false } = {}) {
  for (const f of prot.files) if (low(abs) === low(f) || (ancestors && inside(f, abs))) return f;
  const allowed = (prot.allow || []).some((a) => inside(abs, a));
  for (const d of prot.dirs) if ((inside(abs, d) && !(allowed && d === prot.allowUnder)) || (ancestors && inside(d, abs))) return d;
  return null;
}

// ---------- the check ----------

const FILE_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
/**
 * One tool call of an automation run → null (allowed) or { label, detail }. ctx: { cwd (Claude's current folder),
 * roots (from domek.sh, never from the call), zenoHome, agentFiles }.
 */
export function guardToolCall(tool, input, ctx = {}) {
  if (tool === 'Bash') return checkCommand(input?.command, ctx);
  if (FILE_TOOLS.has(tool) && (!ctx.agentFiles || ctx.zenoHomeOnly)) {
    const f = input?.file_path ?? input?.notebook_path ?? input?.path;
    if (typeof f !== 'string' || !f) return null;
    const base0 = ctx.cwd || ctx.roots?.[0] || '/';
    // never path.join / resolve before the walk: they drop "lk/.." before the link is seen
    const w = walkPath(f, base0);
    // 233: a live session refuses only what plainly reaches ~/.domek – an unclear path only when it names it
    const live = !!ctx.liveSession;
    if (w.unsure) return !live || homeNamedIn(f, ctx.zenoHome) ? UNSURE_LABEL(f) : null;
    // zenoHomeOnly (interactive sessions, B8): only the app's home is protected, not the project roots
    const prot = protectedPaths(ctx.zenoHomeOnly || live ? [] : ctx.roots || [], ctx.zenoHome, ctx.ownOutbox);
    const hit = hitsProtected(w.p, prot);
    if (hit) return protLabel(hit, { roots: (ctx.roots || []).map((r) => realish(r)) });
    if (hardLinked(w.p) && (!live || sharesHomeInode(w.p, prot))) return HARDLINK_LABEL(w.p, { roots: (ctx.roots || []).map((r) => realish(r)) });
  }
  return null;
}

const KEYWORDS = new Set(['if', 'then', 'else', 'elif', 'fi', 'do', 'done', 'while', 'until', '!', '{', '}', 'case', 'esac', 'function']);
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'mksh', 'ash', 'fish', 'busybox']);
const NET_FETCHERS = new Set(['curl', 'wget', 'fetch', 'xh', 'http', 'lynx', 'lwp-request']);
const DB_CLIENTS = new Set(['psql', 'mysql', 'mariadb', 'sqlite3', 'sqlite', 'duckdb', 'sqlcmd', 'clickhouse-client', 'clickhouse', 'cockroach', 'mongosh', 'mongo', 'redis-cli', 'pgcli', 'mycli', 'litecli', 'usql', 'snowsql', 'bq']);
const INTERPRETERS = new Set(['python', 'python3', 'python2', 'node', 'ruby', 'perl', 'php', 'deno', 'bun', 'osascript']);
const SQL_RE = /\bdrop\s+[a-z]|\btruncate\b|\bdropDatabase\s*\(|\.drop\s*\(|\bflushall\b|\bflushdb\b|\bdelete\s+from\s+[`"\w.-]+\s*(?:;|$)/i;
const base = (v) => path.basename(String(v || '')).replace(/^\\/, '');

/**
 * A command line of the Bash tool → null (allowed) or { label, detail } (blocked).
 * ctx: { cwd, roots: [dir], zenoHome, agentFiles: true = writes to the agent's files are allowed,
 *        zenoHomeOnly: true = only ~/.domek is a protected path (project agent files allowed), destructive commands still checked,
 *        liveSession: true = the guard of a live session (233): nothing but changing / deleting ~/.domek (and its outbox) is
 *          refused – git, rm -rf elsewhere, cloud, SQL … are left to the agent's own permissions (implies zenoHomeOnly),
 *        branch(dir) }.
 */
export function checkCommand(command, ctx = {}) {
  const roots = (ctx.roots || []).filter(Boolean).map((r) => realish(r));
  const live = !!ctx.liveSession;
  const c = {
    roots,
    live,
    // live: a path known only at run time is refused only when the line names ~/.domek (or an old name of it)
    homeNamed: live ? homeNamedIn(String(command || ''), ctx.zenoHome) : false,
    home: realish(os.homedir()),
    tmp: TMP_ROOTS(),
    prot: ctx.zenoHomeOnly || live ? protectedPaths([], ctx.zenoHome, ctx.ownOutbox) : ctx.agentFiles ? null : protectedPaths(ctx.roots || [], ctx.zenoHome, ctx.ownOutbox),
    branch: ctx.branch || currentBranch,
    vars: ctx.cwd ? { PWD: realish(ctx.cwd) } : {},
    // repos a plain push of main may go to (array, or a function read only when such a push is met)
    allowPushTo: ctx.allowPushTo || null,
    pushUrls: ctx.pushUrls || pushRemoteUrls,
    // the line may change where a remote points before the push runs – the allow list is not used then
    // (another HOME / XDG_CONFIG_HOME / GIT_CONFIG* picks another git config; cd into .git runs git inside it)
    pushTainted: /\.git\/config|\.gitconfig|\.config\/git\b|pushurl|insteadof|\bGIT_\w*=|\bGIT_CONFIG|(?:^|[^\w])(?:HOME|XDG_CONFIG_HOME)=|\bcd\s+(?:\S*\/)?\.git(?:[\s/;&|)]|$)/i.test(String(command || '')),
  };
  // approving a project (its domek.json, hooks, guard.allowPushTo) is the user's decision, never an agent's
  if (/(?:^|[\s;&|(/'"])(?:domek|zb|zenoblue|zenobot|ccs)(?:\.js|\.sh)?['"]?\s+(?:-\S+\s+)*projects\s+approve\b/.test(String(command || ''))) return { label: 'approving a project (only the user approves projects)', detail: '' };
  try {
    return checkScript(String(command || ''), ctx.cwd ? realish(ctx.cwd) : roots[0] || null, c, 0);
  } catch (e) {
    // fail closed: a command the parser cannot handle is not run unattended (a live session: only when it names ~/.domek)
    if (live && !c.homeNamed) return null;
    return { label: 'command the night guard could not read', detail: String(e?.message || e).slice(0, 120) };
  }
}

/** Does the line name domek.sh's home (~/.domek, an old name of it, its outbox, or the real path)? */
export function homeNamedIn(command, zenoHome) {
  const t = command.toLowerCase();
  const names = [HOME_DIR_NAME, ...LEGACY_HOME_DIR_NAMES];
  if (zenoHome) names.push(realish(zenoHome), path.resolve(zenoHome));
  return names.some((n) => n && t.includes(n.toLowerCase()));
}

function checkScript(src, cwd, c, depth) {
  if (depth > MAX_DEPTH) return c.live && !c.homeNamed ? null : { label: 'command nested too deep for the night guard', detail: '' };
  let { cmds, subs } = parseShell(src, c.vars);
  // variables set on the line (X=/tmp/a; rm -rf "$X", X=$(mktemp -d)) – a second pass with their values
  let found = false;
  for (const cmd of cmds) {
    const pre = stripPrefix(cmd.words);
    if (pre.words.length) continue;
    for (const a of pre.assigns) {
      const m = /^([A-Za-z_]\w*)=(.*)$/s.exec(a.v);
      if (m && !(m[1] in c.vars)) {
        c.vars[m[1]] = a.dyn ? null : m[2];
        found = true;
      }
    }
  }
  if (found) ({ cmds } = parseShell(src, c.vars));
  for (const sub of subs) {
    const r = checkScript(sub, cwd, c, depth + 1);
    if (r) return r;
  }
  const hasNetSub = subs.some((sub) => {
    const first = parseShell(sub, c.vars).cmds[0];
    return first && NET_FETCHERS.has(base(stripPrefix(first.words).words[0]?.v));
  });
  const st = { cwd, hasNetSub };
  for (let k = 0; k < cmds.length; k++) {
    const cmd = cmds[k];
    const from = cmd.pipeFrom != null ? cmds[cmd.pipeFrom] : null;
    const r = checkCmd(cmd, from, st, c, depth);
    if (r) return r;
  }
  return null;
}

/** Text a command sends to the next one in a pipe (echo / printf / cat file / here-document) – null: unknown. */
function pipedText(from, st, files = true) {
  if (!from) return null;
  const words = stripPrefix(from.words).words;
  const name = base(words[0]?.v);
  if (name === 'echo' || name === 'printf') return words.slice(1).filter((x) => !/^-[neE]+$/.test(x.v)).map((x) => x.v).join(' ');
  if (name === 'cat') {
    if (from.stdin) return from.stdin;
    if (!files) return null;
    return words.slice(1).filter((x) => !x.v.startsWith('-')).map((x) => readSmall(resolveP(x.v, st.cwd))).join('\n');
  }
  return from.stdin || null;
}
function readSmall(p, max = 1024 * 1024) {
  if (!p) return '';
  try {
    const stt = fs.statSync(p);
    if (!stt.isFile() || stt.size > max) return '';
    return fs.readFileSync(p, 'utf8');
  } catch {
    return '';
  }
}
const resolveP = (v, cwd) => {
  if (v == null || v.includes(DYN)) return null;
  if (path.isAbsolute(v)) return realish(v);
  return cwd ? realish(v, cwd) : null;
};
/** Like resolveP for a path written to → { p, unsure } (null: unknown). */
const resolveW = (v, cwd) => {
  if (v == null || v.includes(DYN)) return null;
  if (!path.isAbsolute(v) && !cwd) return null;
  return walkPath(v, cwd);
};
const UNSURE_LABEL = (v) => ({ label: 'write through a path the night guard cannot resolve', detail: `".." after a folder that does not exist yet, or a symlink loop: ${String(v).slice(0, 200)}` });
const HARDLINK_LABEL = (p, c) => ({ label: `write to a hard-linked file ${shortPath(p, c)}`, detail: 'the file has another name (a hard link) – it may be a protected file' });

/** Drops env assignments, keywords and wrappers → { words, assigns, xargs }. */
function stripPrefix(words) {
  let i = 0;
  const assigns = [];
  let xargs = false;
  const skipOpts = (withArg = new Set(), stopAtFirst = true) => {
    while (i < words.length) {
      const v = words[i].v;
      if (v === '--') {
        i++;
        return;
      }
      if (!v.startsWith('-') || v === '-') return;
      i++;
      if (withArg.has(v)) i++;
      if (!stopAtFirst) continue;
    }
  };
  for (let guard = 0; guard < 50 && i < words.length; guard++) {
    const v = words[i].v;
    const name = base(v);
    if (KEYWORDS.has(v)) {
      i++;
      continue;
    }
    if (/^[A-Za-z_]\w*(\[[^\]]*\])?\+?=/.test(v)) {
      assigns.push(words[i]);
      i++;
      continue;
    }
    if (name === 'env') {
      i++;
      while (i < words.length) {
        const a = words[i].v;
        if (a === '-u' || a === '--unset' || a === '-C' || a === '--chdir') i += 2;
        else if (a === '-S' || a === '--split-string') {
          // env -S "cmd args": the string is a command line
          return { words: [...words.slice(0, i)], assigns, xargs, split: words[i + 1]?.v || '' };
        } else if (a.startsWith('-')) i++;
        else if (/^[A-Za-z_]\w*=/.test(a)) {
          assigns.push(words[i]);
          i++;
        } else break;
      }
      continue;
    }
    if (name === 'sudo' || name === 'doas') {
      i++;
      skipOpts(new Set(['-u', '-g', '-h', '-p', '-C', '-D', '-r', '-t', '-U', '-T', '--user', '--group', '--host', '--prompt', '--chdir']));
      continue;
    }
    if (name === 'command' || name === 'builtin' || name === 'exec' || name === 'nohup' || name === 'time' || name === 'caffeinate' || name === 'stdbuf' || name === 'ionice' || name === 'chronic' || name === 'unbuffer') {
      if (name === 'command' && /^-[vV]/.test(words[i + 1]?.v || '')) return { words: [], assigns, xargs };
      i++;
      skipOpts(new Set(['-a', '-t', '-w', '-n', '-c', '-o', '-i', '-e']));
      continue;
    }
    if (name === 'nice') {
      i++;
      skipOpts(new Set(['-n', '--adjustment']));
      continue;
    }
    if (name === 'timeout' || name === 'gtimeout') {
      i++;
      skipOpts(new Set(['-s', '--signal', '-k', '--kill-after']));
      i++; // the duration
      continue;
    }
    if (name === 'xargs') {
      xargs = true;
      i++;
      skipOpts(new Set(['-n', '-I', '-P', '-L', '-d', '-E', '-s', '-a', '-J', '-R', '-S', '--max-args', '--replace', '--max-procs', '--delimiter', '--arg-file']));
      continue;
    }
    break;
  }
  return { words: words.slice(i), assigns, xargs };
}

function checkCmd(cmd, from, st, c, depth) {
  const pre = stripPrefix(cmd.words);
  if (pre.split != null) return checkScript(pre.split, st.cwd, c, depth + 1);
  return checkWords(pre.words, cmd, from, st, c, depth, pre.xargs) || checkWrites(cmd, pre.words, st, c);
}

/** Redirections and plain write commands into the agent's files. */
function checkWrites(cmd, words, st, c) {
  if (!c.prot) return null;
  // → a block ({ label, detail }) or null. inPlace: the content of an existing file is overwritten (not replaced by a
  // new file), so a hard link to a protected file elsewhere would be written too (114).
  const hit = (v, ancestors = false, inPlace = false) => {
    const w = resolveW(v, st.cwd);
    if (!w) return null;
    // 233: a live session – an unclear path only when the line names ~/.domek, a hard link only to a file of it
    if (w.unsure) return c.live && !c.homeNamed ? null : UNSURE_LABEL(v);
    const h = hitsProtected(w.p, c.prot, { ancestors });
    if (h) return protLabel(h, c);
    return inPlace && hardLinked(w.p) && (!c.live || sharesHomeInode(w.p, c.prot)) ? HARDLINK_LABEL(w.p, c) : null;
  };
  for (const r of cmd.redirs) {
    if (r.op.includes('>') && r.target) {
      const h = hit(r.target.v, false, true);
      if (h) return h;
    }
  }
  const name = base(words[0]?.v);
  const args = words.slice(1).filter((x) => !x.v.startsWith('-'));
  const all = (anc, inPlace = false) => {
    for (const a of args) {
      const h = hit(a.v, anc, inPlace);
      if (h) return h;
    }
    return null;
  };
  if (['tee', 'truncate', 'shred'].includes(name)) return all(false, true);
  if (['unlink', 'touch'].includes(name)) return all(false);
  if (name === 'rm' || name === 'rmdir' || name === 'mv') return all(true);
  if (name === 'sed' || name === 'perl' || name === 'gsed') return words.some((x) => /^-[a-zA-Z]*i/.test(x.v) || x.v.startsWith('--in-place')) ? all(false) : null;
  // a link (hard, or symbolic) whose target is protected – the new name would be a way into the protected file;
  // `link a b` is the plain hard link, cp -l / --link make hard links too
  const symbolic = name === 'ln' && words.slice(1).some((x) => /^-[a-zA-Z]*s/.test(x.v) || x.v === '--symbolic');
  const cpLink = name === 'cp' && words.slice(1).some((x) => /^-[a-zA-Z]*l/.test(x.v) || x.v === '--link');
  if ((name === 'ln' && !symbolic) || name === 'link' || cpLink) {
    const h = all(false);
    if (h) return h;
  }
  if (symbolic && args.length >= 2) {
    // the target of a symlink is read from the link's own folder (or from cwd if the guard reads it wrong) – both checked
    const dest = args[args.length - 1].v;
    const dw = resolveW(dest, st.cwd);
    const destDir = dw && !dw.unsure ? (fs.existsSync(dw.p) && fs.statSync(dw.p).isDirectory() ? dw.p : path.dirname(dw.p)) : null;
    for (const a of args.slice(0, -1)) {
      for (const from of [st.cwd, destDir]) {
        if (!from && !path.isAbsolute(a.v)) continue;
        const w = resolveW(a.v, from);
        const h = w && !w.unsure ? hitsProtected(w.p, c.prot, { ancestors: true }) : null;
        if (h) return protLabel(h, c);
      }
    }
  }
  if (['cp', 'ln', 'install', 'rsync', 'ditto', 'scp', 'link'].includes(name) && args.length) {
    const h = hit(args[args.length - 1].v, false, name === 'cp');
    if (h) return h;
    // cp file into a protected dir (cp x .agents/)
  }
  if (name === 'dd') {
    for (const x of words) if (x.v.startsWith('of=')) {
      const h = hit(x.v.slice(3), false, true);
      if (h) return h;
    }
  }
  return null;
}
function protLabel(p, c) {
  const rel = shortPath(p, c);
  return { label: `write to ${rel}`, detail: 'the agent files are protected in automation runs (allowAgentFiles: true in the task allows it)' };
}
export function shortPath(p, c = {}) {
  for (const r of c.roots || []) if (inside(p, r)) return path.relative(r, p) || '.';
  const home = c.home || realish(os.homedir());
  if (inside(p, home)) return `~/${path.relative(home, p)}`;
  return p;
}

function checkWords(words, cmd, from, st, c, depth, xargs = false) {
  if (!words.length) return null;
  const v0 = words[0].v;
  const name = base(v0);
  const args = words.slice(1);
  if (name === 'cd' || name === 'pushd') {
    const t = args.find((x) => !x.v.startsWith('-'));
    if (!t) st.cwd = c.home;
    else st.cwd = t.dyn ? null : resolveP(t.v, st.cwd);
    return null;
  }
  if (SHELLS.has(name)) {
    let k = 0;
    let script = null;
    let hasC = false;
    while (k < args.length) {
      const a = args[k].v;
      if (a === '--') {
        k++;
        break;
      }
      if (/^-[a-zA-Z]*c[a-zA-Z]*$/.test(a)) hasC = true;
      else if (a === '-o' || a === '+o' || a === '-O' || a === '+O') k++;
      else if (!a.startsWith('-') && !a.startsWith('+')) break;
      k++;
    }
    if (hasC) {
      if (args[k]?.dyn && st.hasNetSub && !c.live) return { label: `remote script executed by ${name}`, detail: '' };
      script = args[k]?.v ?? '';
    } else if (args[k]) {
      if (args[k].dyn && st.hasNetSub && !c.live) return { label: `remote script executed by ${name}`, detail: '' };
      script = null; // bash file.sh – the file is not read (like ./file.sh, npm run …)
    } else {
      if (from && !c.live) {
        const fromName = base(stripPrefix(from.words).words[0]?.v);
        if (NET_FETCHERS.has(fromName)) return { label: `piped remote script to ${name} (${fromName} | ${name})`, detail: '' };
      }
      script = cmd.stdin ?? pipedText(from, st, false);
    }
    if (script == null) return null;
    return checkScript(script, st.cwd, c, depth + 1);
  }
  if (name === 'eval') return checkScript(args.map((x) => x.v).join(' '), st.cwd, c, depth + 1);
  if (name === 'find') return checkFind(args, cmd, from, st, c, depth);
  if (name === 'rm') return checkRm(args, st, c, xargs);
  // 233: a live session – the rest of the checks below are about destroying things outside ~/.domek: the agent's own
  // permissions decide them. Only the ways into another command (interpreters, ssh, containers) are still read.
  if (c.live) return checkWordsLive(name, args, cmd, from, st, c, depth);
  if (name === 'git') return checkGit(args, st, c);
  if (name === 'terraform' || name === 'tofu' || name === 'terragrunt') {
    const pos = args.filter((x) => !x.v.startsWith('-')).map((x) => x.v);
    if (pos.includes('destroy') || (pos[0] === 'apply' && args.some((x) => /^--?destroy$/.test(x.v)))) return { label: `${name} destroy`, detail: '' };
    return null;
  }
  if (name === 'pulumi' && args.some((x) => x.v === 'destroy')) return { label: 'pulumi destroy', detail: '' };
  if (name === 'dropdb') return { label: 'dropdb', detail: '' };
  if (name === 'mysqladmin' && args.some((x) => /^drop$/i.test(x.v))) return { label: 'mysqladmin drop', detail: '' };
  if (DB_CLIENTS.has(name)) {
    const texts = args.map((x) => x.v);
    for (let k = 0; k < args.length; k++) {
      const a = args[k].v;
      if ((a === '-f' || a === '--file' || a === '-i' || a === '--init-file') && args[k + 1]) texts.push(readSmall(resolveP(args[k + 1].v, st.cwd)));
      const m = /^--(?:file|init-file)=(.+)$/.exec(a);
      if (m) texts.push(readSmall(resolveP(m[1], st.cwd)));
    }
    for (const r of cmd.redirs) if (r.op === '<' && r.target) texts.push(readSmall(resolveP(r.target.v, st.cwd)));
    if (cmd.stdin) texts.push(cmd.stdin);
    const p = pipedText(from, st);
    if (p) texts.push(p);
    if (texts.some((t) => SQL_RE.test(t))) return { label: `DROP/TRUNCATE in ${name}`, detail: '' };
    return null;
  }
  if (INTERPRETERS.has(name.replace(/[\d.]+$/, '')) || INTERPRETERS.has(name)) {
    // inline code: string literals (shell commands / destructive SQL) + obvious catastrophic FS deletion calls
    const k = args.findIndex((x) => /^-[a-zA-Z]*[ce]$/.test(x.v) || x.v === '--eval');
    const code = k >= 0 ? args[k + 1]?.v || '' : cmd.stdin || '';
    if (code) {
      const rmtree = /\b(?:shutil\.rmtree|rmSync|fs\.rm|fsp\.rm|FileUtils\.rm_rf|rmtree)\s*\(([^)]{0,240})\)/i.exec(code);
      if (rmtree) {
        const arg = rmtree[1];
        if (/['"`]\s*(?:\/|~|\/Users|\/home|\/etc|\/var)\s*['"`]|expanduser|homedir|HOME|\.zeno/i.test(arg)) {
          return { label: `destructive delete in ${name}`, detail: rmtree[0].slice(0, 120) };
        }
      }
      if (c.prot) {
        for (const d of c.prot.dirs) if (code.toLowerCase().includes(d.toLowerCase())) return protLabel(d, c);
      }
    }
    for (const lit of code.match(/"(?:[^"\\]|\\.){3,}"|'(?:[^'\\]|\\.){3,}'/g) || []) {
      const t = lit.slice(1, -1);
      if (SQL_RE.test(t)) return { label: `DROP/TRUNCATE/DELETE in ${name}`, detail: '' };
      if (!/\s/.test(t)) continue;
      const r = checkScript(t, st.cwd, c, depth + 1);
      if (r) return r;
    }
    return null;
  }
  if (name === 'aws') return checkAws(args);
  if (name === 'gcloud') return checkGcloud(args);
  if (name === 'az') return checkAz(args);
  if (name === 'gh') return checkGh(args);
  if (name === 'ssh') {
    let k = 0;
    const withArg = new Set(['-p', '-i', '-l', '-o', '-F', '-J', '-L', '-R', '-D', '-E', '-b', '-c', '-e', '-m', '-O', '-Q', '-S', '-W', '-w', '-B', '-I']);
    while (k < args.length && args[k].v.startsWith('-')) k += withArg.has(args[k].v) ? 2 : 1;
    const rest = args.slice(k + 1).map((x) => x.v).join(' ');
    return rest ? checkScript(rest, null, c, depth + 1) : null;
  }
  if ((name === 'docker' || name === 'podman') && (args[0]?.v === 'exec' || args[0]?.v === 'run' || args[0]?.v === 'compose')) {
    // the container's command: try every suffix that starts with a known dangerous command
    for (let k = 1; k < args.length; k++) {
      const r = checkWords(args.slice(k), { words: [], redirs: [], stdin: cmd.stdin }, from, { cwd: null }, c, depth + 1);
      if (r) return r;
    }
    return null;
  }
  if (name === 'kubectl') {
    const pos = args.filter((x) => !x.v.startsWith('-')).map((x) => x.v);
    const dryRun = args.some((x) => x.v.startsWith('--dry-run'));
    if (pos[0] === 'delete' && !dryRun) return { label: 'kubectl delete', detail: pos.slice(0, 3).join(' ') };
    const k = args.findIndex((x) => x.v === '--');
    return k >= 0 ? checkWords(args.slice(k + 1), { words: [], redirs: [], stdin: cmd.stdin }, from, { cwd: null }, c, depth + 1) : null;
  }
  return null;
}

/** checkWords' tail in a live session (233): only what may reach ~/.domek – the same rules as before, nothing else. */
function checkWordsLive(name, args, cmd, from, st, c, depth) {
  if (INTERPRETERS.has(name.replace(/[\d.]+$/, '')) || INTERPRETERS.has(name)) {
    const k = args.findIndex((x) => /^-[a-zA-Z]*[ce]$/.test(x.v) || x.v === '--eval');
    const code = k >= 0 ? args[k + 1]?.v || '' : cmd.stdin || '';
    if (code) {
      // deleting / , ~ or the home folders deletes ~/.domek with them (/etc, /var do not hold it); an unclear argument
      // (expanduser, homedir() + …) only when the line names ~/.domek
      const rmtree = /\b(?:shutil\.rmtree|rmSync|fs\.rm|fsp\.rm|FileUtils\.rm_rf|rmtree)\s*\(([^)]{0,240})\)/i.exec(code);
      if (rmtree && (/['"`]\s*(?:\/|~|\/Users|\/home)\s*['"`]/i.test(rmtree[1]) || c.homeNamed)) {
        return { label: `destructive delete in ${name}`, detail: rmtree[0].slice(0, 120) };
      }
      for (const d of c.prot.dirs) if (code.toLowerCase().includes(d.toLowerCase())) return protLabel(d, c);
    }
    for (const lit of code.match(/"(?:[^"\\]|\\.){3,}"|'(?:[^'\\]|\\.){3,}'/g) || []) {
      const t = lit.slice(1, -1);
      if (!/\s/.test(t)) continue;
      const r = checkScript(t, st.cwd, c, depth + 1);
      if (r) return r;
    }
    return null;
  }
  if (name === 'ssh') {
    let k = 0;
    const withArg = new Set(['-p', '-i', '-l', '-o', '-F', '-J', '-L', '-R', '-D', '-E', '-b', '-c', '-e', '-m', '-O', '-Q', '-S', '-W', '-w', '-B', '-I']);
    while (k < args.length && args[k].v.startsWith('-')) k += withArg.has(args[k].v) ? 2 : 1;
    const rest = args.slice(k + 1).map((x) => x.v).join(' ');
    return rest ? checkScript(rest, null, c, depth + 1) : null;
  }
  if ((name === 'docker' || name === 'podman') && (args[0]?.v === 'exec' || args[0]?.v === 'run' || args[0]?.v === 'compose')) {
    for (let k = 1; k < args.length; k++) {
      const r = checkWords(args.slice(k), { words: [], redirs: [], stdin: cmd.stdin }, from, { cwd: null }, c, depth + 1);
      if (r) return r;
    }
    return null;
  }
  if (name === 'kubectl') {
    const k = args.findIndex((x) => x.v === '--');
    return k >= 0 ? checkWords(args.slice(k + 1), { words: [], redirs: [], stdin: cmd.stdin }, from, { cwd: null }, c, depth + 1) : null;
  }
  return null;
}

/**
 * rm -r in a live session (233): only a target that is (or holds) ~/.domek is refused. A literal path is checked by
 * checkWrites (ancestors too); here: a glob (its folder) and a path known only at run time (its known folder, or – no
 * folder known – whether the line names ~/.domek at all).
 */
function checkRmLive(targets, st, c, label) {
  const prot = (p) => (p ? hitsProtected(p, c.prot, { ancestors: true }) : null);
  for (const t of targets) {
    const v = t.v;
    if (v.includes(DYN)) {
      const idx = v.indexOf(DYN);
      const prefix = v.slice(0, idx);
      const dir = prefix.includes('/') ? prefix.slice(0, prefix.lastIndexOf('/') + 1) : '';
      const p = dir ? resolveP(dir, st.cwd) : null;
      const h = prot(p);
      if (h) return protLabel(h, c);
      if ((!p || v.slice(idx).includes('..')) && c.homeNamed) return { label: `${label} with a path known only at run time, on a line that names ~/${HOME_DIR_NAME}`, detail: v.replace(/\u0000/g, '$…') };
      continue;
    }
    const p = resolveP(v, st.cwd);
    // a relative path after `cd $X` (folder unknown) – refused only on a line that names ~/.domek
    if (!p && c.homeNamed) return { label: `${label} in a folder known only at run time, on a line that names ~/${HOME_DIR_NAME}`, detail: v };
    if (t.glob && p) {
      const h = prot(path.dirname(p));
      if (h) return protLabel(h, c);
    }
  }
  return null;
}

function posWithoutOpts(args, withArg = new Set()) {
  const pos = [];
  for (let i = 0; i < args.length; i++) {
    const v = args[i].v;
    if (v === '--') {
      for (i++; i < args.length; i++) pos.push(args[i].v);
      break;
    }
    if (v.startsWith('-')) {
      if (withArg.has(v)) i++;
      continue;
    }
    pos.push(v);
  }
  return pos;
}

function checkAws(args) {
  const pos = posWithoutOpts(args, new Set(['--profile', '--region', '--output', '--endpoint-url', '--cli-input-json', '--color', '--ca-bundle']));
  const [svc, op] = pos;
  if (!svc || !op) return null;
  const pair = `${svc} ${op}`;
  const bad = new Set([
    's3 rb',
    's3api delete-bucket',
    'rds delete-db-instance',
    'rds delete-db-cluster',
    'ec2 terminate-instances',
    'dynamodb delete-table',
    'cloudformation delete-stack',
    'eks delete-cluster',
    'iam delete-user',
    'iam delete-role',
  ]);
  if (bad.has(pair)) return { label: `aws ${pair}`, detail: '' };
  if (pair === 's3 rm' && args.some((x) => x.v === '--recursive')) return { label: 'aws s3 rm --recursive', detail: '' };
  return null;
}

function checkGcloud(args) {
  const pos = posWithoutOpts(args, new Set(['--project', '--account', '--configuration', '--format', '--region', '--zone']));
  const head2 = pos.slice(0, 2).join(' ');
  const head3 = pos.slice(0, 3).join(' ');
  if (head2 === 'projects delete' || head3 === 'sql instances delete' || head3 === 'compute instances delete' || head3 === 'container clusters delete') {
    return { label: `gcloud ${head3 || head2}`, detail: '' };
  }
  if (head2 === 'storage rm' && args.some((x) => /^-[a-zA-Z]*[rR]/.test(x.v) || x.v === '--recursive')) {
    return { label: 'gcloud storage rm --recursive', detail: '' };
  }
  return null;
}

function checkAz(args) {
  const pos = posWithoutOpts(args, new Set(['--subscription', '--output', '-o', '--query']));
  const head2 = pos.slice(0, 2).join(' ');
  const head3 = pos.slice(0, 3).join(' ');
  if (head2 === 'group delete' || head2 === 'vm delete' || head2 === 'aks delete' || head3 === 'sql server delete' || head3 === 'storage account delete') {
    return { label: `az ${head3 || head2}`, detail: '' };
  }
  return null;
}

function checkGh(args) {
  const pos = posWithoutOpts(args, new Set(['-R', '--repo', '-H', '--header', '-f', '-F', '--raw-field', '--field', '-q', '--jq', '-t', '--template', '--hostname']));
  const [sub, sub2] = pos;
  if (sub === 'repo' && sub2 === 'delete') return { label: 'gh repo delete', detail: '' };
  if ((sub === 'release' || sub === 'secret' || sub === 'variable') && sub2 === 'delete') return { label: `gh ${sub} delete`, detail: '' };
  if (sub === 'api') {
    for (let i = 0; i < args.length; i++) {
      const v = args[i].v;
      if ((v === '-X' || v === '--method') && /^delete$/i.test(args[i + 1]?.v || '')) return { label: 'gh api DELETE', detail: '' };
      if (/^(?:-X|--method=)delete$/i.test(v)) return { label: 'gh api DELETE', detail: '' };
    }
  }
  return null;
}

function checkFind(args, cmd, from, st, c, depth) {
  const starts = [];
  let k = 0;
  while (k < args.length && !/^[-(!]/.test(args[k].v)) starts.push(args[k++]);
  if (!starts.length) starts.push({ v: '.', dyn: false });
  // what find hands on: paths below each start folder (the start itself may be the project root)
  const below = starts.map((x) => ({ v: `${x.v.replace(/\/+$/, '')}/${DYN}`, dyn: true }));
  for (; k < args.length; k++) {
    const a = args[k].v;
    if (a === '-delete') {
      const r = checkRm([{ v: '-r', dyn: false }, ...below], st, c, false, 'find -delete');
      if (r) return r;
    }
    if (a === '-exec' || a === '-execdir' || a === '-ok' || a === '-okdir') {
      const sub = [];
      for (k++; k < args.length && args[k].v !== ';' && args[k].v !== '+'; k++) sub.push(args[k]);
      // {} stands for the files found under the start paths
      const words = sub.flatMap((x) => (x.v === '{}' ? below : [x]));
      const r = checkWords(stripPrefix(words).words, { words: [], redirs: [], stdin: null }, null, st, c, depth + 1);
      if (r) return r;
    }
  }
  return null;
}

function checkRm(args, st, c, xargs = false, label = 'rm -rf') {
  let recursive = false;
  const targets = [];
  let opts = true;
  for (const a of args) {
    const v = a.v;
    if (opts && v === '--') {
      opts = false;
      continue;
    }
    if (opts && /^-[a-zA-Z]+$/.test(v)) {
      if (/[rR]/.test(v)) recursive = true;
      continue;
    }
    if (opts && v.startsWith('--')) {
      if (v === '--recursive') recursive = true;
      continue;
    }
    targets.push(a);
  }
  if (!recursive) return null;
  if (c.live) return checkRmLive(targets, st, c, label);
  for (const t of targets) {
    const v = t.v;
    if (v.includes(DYN)) {
      const idx = v.indexOf(DYN);
      const prefix = v.slice(0, idx);
      // only known at run time: fine only below a known folder of the project / tmp (and no ".." after it)
      const dir = prefix.includes('/') ? prefix.slice(0, prefix.lastIndexOf('/') + 1) : '';
      const p = dir ? resolveP(dir, st.cwd) : null;
      const after = v.slice(idx);
      if (!p || after.includes('..') || !allowedRmTarget(p, c, true)) return { label: p && (p === '/' || inside(c.home, p)) ? rmLabel(p, c, label) : `${label} with a path known only at run time`, detail: v.replace(/\u0000/g, '$…') };
      continue;
    }
    const p = resolveP(v, st.cwd);
    if (!p) return { label: `${label} outside the project`, detail: v };
    const globOnly = t.glob && /^[*?[\]]+$/.test(path.basename(v)) ? path.dirname(p) : null;
    if (!allowedRmTarget(p, c, false) || (globOnly && rootLike(globOnly, c))) return { label: rmLabel(globOnly && rootLike(globOnly, c) ? globOnly : p, c, label), detail: v };
  }
  return null;
}
const rootLike = (p, c) => p === '/' || c.roots.some((r) => low(r) === low(p)) || inside(c.home, p) || c.tmp.some((t) => low(t) === low(p));
function allowedRmTarget(p, c, prefix) {
  if (p === '/' || inside(c.home, p)) return false; // / , ~ and their parents
  for (const r of c.roots) {
    if (!prefix && inside(r, p)) return false; // the project itself or a parent of it
    if (inside(p, r)) return true;
  }
  for (const t of c.tmp) if (inside(p, t) && (prefix || low(p) !== low(t))) return true;
  return false;
}
function rmLabel(p, c, label) {
  if (p === '/') return `${label} /`;
  if (low(p) === low(c.home)) return `${label} ~`;
  if (c.roots.some((r) => low(r) === low(p))) return `${label} of the whole project`;
  return `${label} outside the project`;
}

// ---------- git ----------

export function currentBranch(dir) {
  try {
    const r = spawnSync('git', ['-C', dir, 'symbolic-ref', '--short', '-q', 'HEAD'], { encoding: 'utf8', timeout: 3000 });
    return r.status === 0 ? r.stdout.trim() : null;
  } catch {
    return null;
  }
}
const MAIN = /^(?:refs\/heads\/)?(main|master)$/;
const GIT_OPT_ARG = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env', '--super-prefix', '--exec-path']);

export { validRepoPath, repoPathOfUrl, allowPushEntry, pushRemoteUrls } from './git-remotes.js';

function checkGit(args, st, c) {
  let k = 0;
  let dir = st.cwd;
  let optsTainted = false;
  while (k < args.length && args[k].v.startsWith('-')) {
    const a = args[k].v;
    if (a === '-C' && args[k + 1]) dir = args[k + 1].dyn ? null : resolveP(args[k + 1].v, dir);
    const m = /^--work-tree=(.+)$/.exec(a);
    if (m) dir = resolveP(m[1], dir);
    if (/^(-c|--git-dir|--work-tree|--namespace|--config-env|--super-prefix|--exec-path)(=|$)/.test(a) || /^-c./.test(a)) optsTainted = true;
    k += GIT_OPT_ARG.has(a) ? 2 : 1;
  }
  const sub = args[k]?.v;
  // a remote changed earlier on the line: the URL read now is not where the push will go
  if (sub === 'remote' || sub === 'config' || args[k]?.dyn) c.remotesTouched = true;
  const rest = args.slice(k + 1);
  const flags = rest.filter((x) => x.v.startsWith('-')).map((x) => x.v);
  const short = (ch) => flags.some((f) => /^-[a-zA-Z]+$/.test(f) && f.includes(ch));
  // the branch a later push on this line starts from
  if (sub === 'checkout' || sub === 'switch') {
    if (!rest.some((x) => x.v === '--')) {
      const k2 = rest.findIndex((x) => /^-[bBc]$|^--(create|force-create)$/.test(x.v));
      const b = k2 >= 0 ? rest[k2 + 1] : rest.find((x) => !x.v.startsWith('-'));
      if (b) st.branch = b.dyn ? '' : b.v;
    }
    return null;
  }
  if (sub === 'reset' && flags.includes('--hard')) return { label: 'git reset --hard', detail: '' };
  if (sub === 'clean') {
    if (short('n') || flags.includes('--dry-run')) return null;
    const force = short('f') || flags.includes('--force');
    if (force && (short('x') || short('X') || short('d'))) return { label: 'git clean -fdx', detail: flags.join(' ') };
    return null;
  }
  if (sub !== 'push') return null;
  if (short('n') || flags.includes('--dry-run')) return null;
  if (short('f') || flags.some((f) => /^--force(-with-lease(=.*)?|-if-includes)?$/.test(f))) return { label: 'git push --force', detail: '' };
  if (flags.includes('--mirror')) return { label: 'git push --mirror', detail: '' };
  if (flags.includes('--prune')) return { label: 'git push --prune', detail: '' };
  if (flags.includes('--all') || flags.includes('--branches')) return { label: 'git push to main (--all)', detail: '' };
  const withArg = new Set(['-o', '--push-option', '--receive-pack', '--exec', '--repo']);
  const pos = [];
  for (let j = 0; j < rest.length; j++) {
    const v = rest[j].v;
    if (v.startsWith('-')) {
      if (withArg.has(v)) j++;
      continue;
    }
    pos.push(rest[j]);
  }
  const refspecs = pos.slice(1);
  // '' = switched to a branch known only at run time: counts as main (refused)
  const branch = () => (st.branch !== undefined ? st.branch || 'main' : dir || c.roots[0] ? c.branch(dir || c.roots[0]) : null);
  // guard.allowPushTo: a plain push of main to a repository on the list goes through. Only a remote by name, resolved to
  // its push URLs now (every one must be on the list); a URL, a path, a dynamic remote or anything that may change the
  // remote before the push runs (git remote / git config on the line, -c, --git-dir, GIT_* variables) → refused as before.
  let allowed;
  const allowedRepo = () => {
    if (allowed !== undefined) return allowed;
    allowed = false;
    if (!c.allowPushTo || c.pushTainted || c.remotesTouched || optsTainted) return false;
    if (short('d') || flags.some((f) => f === '--delete' || f === '--repo' || f.startsWith('--repo='))) return false;
    if (st.branch === '') return false;
    const gitDir = dir;
    if (!gitDir) return false;
    let list;
    try {
      list = typeof c.allowPushTo === 'function' ? c.allowPushTo() : c.allowPushTo;
    } catch {
      return false;
    }
    if (!Array.isArray(list) || !list.length) return false;
    const remote = pos[0];
    if (remote && (remote.dyn || remote.glob || !/^[\w][\w.-]*$/.test(remote.v))) return false;
    let urls;
    try {
      urls = c.pushUrls(gitDir, remote ? remote.v : null, remote ? null : branch());
    } catch {
      urls = null;
    }
    if (!Array.isArray(urls) || !urls.length) return false;
    const wanted = list.map(allowPushEntry).filter(Boolean);
    allowed = urls.every((u) => {
      const p = repoPathOfUrl(u);
      return !!p && wanted.includes(p);
    });
    return allowed;
  };
  // the pushed branch is main itself (not another branch pushed onto main)
  const srcIsMain = (src) => MAIN.test(src) || ((src === 'HEAD' || src === '@') && MAIN.test(branch() || ''));
  if (!refspecs.length) {
    const b = branch();
    if (b && MAIN.test(b)) return allowedRepo() ? null : { label: `git push to ${b}`, detail: '' };
    return null;
  }
  for (const r of refspecs) {
    let v = r.v;
    if (v.includes(DYN)) {
      // a refspec known only at run time ($(git branch --show-current)) – as HEAD (the allow list does not apply)
      const b = branch();
      if (b && MAIN.test(b)) return { label: `git push to ${b}`, detail: v.replace(/\u0000/g, '$…') };
      continue;
    }
    if (v.startsWith('+')) return { label: 'git push --force', detail: v };
    const i = v.indexOf(':');
    let dst = i >= 0 ? v.slice(i + 1) : v;
    if (dst === 'HEAD' || dst === '@') dst = branch() || '';
    else if (i < 0 && (v === 'HEAD' || v === '@')) dst = branch() || '';
    const m = MAIN.exec(dst);
    if (m) {
      if (i !== 0 && srcIsMain(i > 0 ? v.slice(0, i) : v) && allowedRepo()) continue;
      return { label: i === 0 ? `git push deleting ${m[1]}` : `git push to ${m[1]}`, detail: v };
    }
  }
  return null;
}
