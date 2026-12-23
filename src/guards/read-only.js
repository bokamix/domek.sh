// 234: what a "readOnly" automation run of Claude Code may do – checked by the run's PreToolUse hook
// (src/guards/defer-hook.js, --read-only from src/guards/run-settings.js). A hook's "deny" wins over every allow rule
// (the user's own Claude Code settings included), so this – not --allowedTools – is what keeps the run to reading.
//
// An allow list, not a block list: a tool or a command that is not named here is refused.
//   tools    – Read, Grep, Glob, LS, TodoWrite, ToolSearch and domek.sh's own output tools (mcp__domek__*);
//              Bash only with the read-only commands below; everything else (Write, Edit, other MCP servers…) is refused
//   commands – each simple command of the line (; && || | newlines, subshells, $(…), `…`, <(…)) must be on READ_CMDS
//              and pass its own check; no env assignments (GIT_EXTERNAL_DIFF=… runs a program), no wrappers (env, xargs,
//              sh -c, eval, sudo…), no output redirections except to /dev/null.
import { parseShell } from './guard-commands.js';
import { IO_SERVER } from '../mcp/io.js';

const DYN = '\u0000';
export const READ_ONLY_TOOLS_OK = new Set(['Read', 'Grep', 'Glob', 'LS', 'TodoWrite', 'ToolSearch']);
const OWN_MCP = `mcp__${IO_SERVER}__`;

const GIT_SUBS = new Set(['log', 'show', 'diff', 'status', 'blame', 'branch', 'rev-parse', 'ls-files', 'ls-tree', 'shortlog', 'describe', 'cat-file', 'rev-list', 'grep', 'reflog', 'remote', 'tag', 'merge-base', 'name-rev', 'whatchanged', 'count-objects', 'check-ignore', 'for-each-ref', 'show-ref', 'stash']);
// commands that only read (each with its own argument check below, when it has a writing option)
const PLAIN = ['ls', 'cat', 'head', 'tail', 'wc', 'grep', 'egrep', 'fgrep', 'jq', 'pwd', 'stat', 'file', 'du', 'df', 'which', 'echo', 'printf', 'basename', 'dirname', 'realpath', 'readlink', 'nl', 'cut', 'tr', 'diff', 'cmp', 'comm', 'column', 'true', 'false', 'test', '[', 'cd', 'shasum', 'sha1sum', 'sha256sum', 'md5', 'md5sum', 'cksum', 'rev', 'fold', 'expand', 'paste', 'seq', 'whoami', 'uname', 'id', 'type', 'tac', 'od', 'hexdump', 'strings', 'zcat', 'bzcat', 'xzcat'];
export const READ_CMDS = new Set([...PLAIN, 'git', 'find', 'sort', 'uniq', 'rg', 'date', 'tree']);
/** The Bash prefixes of --allowedTools (src/sessions/run-args.js) – from this list, so the two never drift apart. */
export const READ_ONLY_BASH_PREFIXES = [...['log', 'show', 'diff', 'status', 'blame', 'branch', 'rev-parse', 'ls-files', 'shortlog'].map((s) => `git ${s}`), ...[...READ_CMDS].filter((c) => !['git', 'cd', 'true', 'false', 'test', '[', 'type'].includes(c))];
// the Inbox's own control server (src/sessions/assistant-env.js ASSISTANT_CONTROL_SERVER) – only its reading tools
const CONTROL_MCP = 'mcp__domek-control__';
export const CONTROL_READ_TOOLS = new Set(['list_projects', 'list_tasks', 'task_status', 'get_result', 'wait_run', 'list_sessions', 'read_messages', 'search_sessions', 'session_summary', 'project_timeline', 'draft_status']);

const refuse = (label) => ({ label });

/** One tool call of a readOnly run → null (allowed) or { label } (refused). */
export function readOnlyToolCall(tool, input) {
  const t = String(tool || '');
  if (READ_ONLY_TOOLS_OK.has(t) || t.startsWith(OWN_MCP)) return null;
  if (t.startsWith(CONTROL_MCP) && CONTROL_READ_TOOLS.has(t.slice(CONTROL_MCP.length))) return null;
  if (t === 'Bash') return readOnlyCommand(input?.command);
  return refuse(`the ${t || 'unknown'} tool (this automation may only read)`);
}

/** A Bash command line → null (only reading) or { label }. Never throws: what it cannot read is refused. */
export function readOnlyCommand(command) {
  try {
    return checkLine(String(command ?? ''), 0);
  } catch (e) {
    return refuse(`a command the read-only check could not read (${String(e?.message || e).slice(0, 80)})`);
  }
}

function checkLine(src, depth) {
  if (depth > 4) return refuse('a command nested too deep');
  if (!src.trim()) return depth ? null : refuse('an empty command');
  const { cmds, subs } = parseShell(src);
  for (const s of subs) {
    const r = checkLine(s, depth + 1);
    if (r) return r;
  }
  for (const cmd of cmds) {
    const r = checkCmd(cmd);
    if (r) return r;
  }
  return null;
}

function checkCmd(cmd) {
  for (const r of cmd.redirs) {
    if (r.op === '<' || r.op === '<<<') continue;
    if (/>/.test(r.op) && r.target && !r.target.dyn && r.target.v === '/dev/null') continue;
    return refuse(`writing to a file (${r.op} ${r.target?.v?.replaceAll(DYN, '…') || ''})`.trim());
  }
  const words = cmd.words.map((w) => w.v);
  if (!words.length) return null;
  const [name, ...args] = words;
  if (/^[A-Za-z_]\w*(\[[^\]]*\])?\+?=/.test(name)) return refuse(`setting a variable before a command (${name.split('=')[0]}=…)`);
  if (name.includes(DYN) || cmd.words[0].glob) return refuse('a command whose name is only known when it runs');
  if (name.includes('/')) return refuse(`running ${name} (only plain read-only commands)`);
  if (!READ_CMDS.has(name)) return refuse(`the command ${name} (not on the read-only list)`);
  const check = CHECKS[name];
  return check ? check(args) : null;
}

const has = (args, re) => args.find((a) => re.test(a));
// a dangerous long option in full or abbreviated (git and GNU tools take any unambiguous prefix: --outp, --open-files)
const longHit = (args, names) =>
  args.find((a) => {
    if (!a.startsWith('--') || a === '--') return false;
    const n = a.slice(2).split('=')[0];
    return n.length >= 2 && names.some((x) => x.startsWith(n));
  });
// a dangerous short option, also inside a cluster (-lOrm, -ao, -nro)
const shortHit = (args, letters) => args.find((a) => /^-[A-Za-z0-9]+$/.test(a) && [...a.slice(1)].some((c) => letters.includes(c)));
const GIT_BAD = ['output', 'ext-diff', 'open-files-in-pager', 'exec', 'upload-pack', 'receive-pack'];
const REF_BAD = ['delete', 'move', 'copy', 'force', 'set-upstream-to', 'unset-upstream', 'edit-description', 'track', 'annotate', 'sign', 'message', 'file', 'create-reflog'];

const CHECKS = {
  git(args) {
    let i = 0;
    // global options: only -C <dir>, --no-pager, -P and the plain ones; -c / --config-env / --exec-path… are refused
    while (i < args.length && args[i].startsWith('-')) {
      const a = args[i];
      if (a === '-C') i += 2;
      else if (a === '--no-pager' || a === '-P' || a === '--no-optional-locks' || a === '--literal-pathspecs' || a === '--no-replace-objects') i++;
      else return refuse(`git option ${a.split('=')[0]}`);
    }
    const sub = args[i];
    if (!sub) return null;
    if (!GIT_SUBS.has(sub)) return refuse(`git ${sub} (not a read-only git command)`);
    const rest = args.slice(i + 1);
    // git grep -O<pager> / --open-files-in-pager runs a program; --output= writes; --ext-diff runs the configured differ
    const bad = longHit(rest, GIT_BAD) || (sub === 'grep' && shortHit(rest, 'O'));
    if (bad) return refuse(`git ${sub} ${bad.split('=')[0]}`);
    const pos = rest.filter((a) => !a.startsWith('-'));
    if (sub === 'branch' || sub === 'tag') {
      const listing = has(rest, /^(-l|--list|--contains|--no-contains|--merged|--no-merged|--points-at)(=|$)/);
      const w = longHit(rest, REF_BAD) || shortHit(rest, sub === 'tag' ? 'asmFfudu' : 'dDmMcCfue');
      if (w) return refuse(`git ${sub} ${w.split('=')[0]}`);
      if (pos.length && !listing) return refuse(`git ${sub} ${pos[0]} (creates a ${sub})`);
    }
    if (sub === 'reflog' && pos.length && pos[0] !== 'show') return refuse(`git reflog ${pos[0]}`);
    if (sub === 'remote' && pos.length && !['show', 'get-url'].includes(pos[0])) return refuse(`git remote ${pos[0]}`);
    if (sub === 'stash' && pos[0] !== 'list' && pos[0] !== 'show') return refuse(`git stash${pos[0] ? ` ${pos[0]}` : ''}`);
    return null;
  },
  find(args) {
    const bad = has(args, /^-(exec|execdir|ok|okdir|delete|fprint|fprint0|fprintf|fls)$/);
    return bad ? refuse(`find ${bad}`) : null;
  },
  sort(args) {
    const bad = longHit(args, ['output', 'compress-program']) || shortHit(args, 'o');
    return bad ? refuse(`sort ${bad.split('=')[0]} (writes a file or runs a program)`) : null;
  },
  uniq(args) {
    // `uniq in out` writes "out"
    return args.filter((a) => !a.startsWith('-') || a === '-').length > 1 ? refuse('uniq with an output file') : null;
  },
  rg(args) {
    const bad = longHit(args, ['pre', 'hostname-bin']);
    return bad ? refuse(`rg ${bad.split('=')[0]} (runs a program)`) : null;
  },
  date(args) {
    // only showing a date: +FORMAT and options; -s / --set and a bare date word (BSD's "date 1230..." sets the clock)
    // are refused – except as the value of an option that takes one (-d "2 days ago", -r file, -v -1d, -f fmt)
    for (let k = 0; k < args.length; k++) {
      const a = args[k];
      if (/^(-s|--set)/.test(a) || /^-[uRjn]+s/.test(a)) return refuse(`date ${a} (sets the clock)`);
      if (/^-(d|r|v|f|z)$/.test(a) || a === '--date' || a === '--reference') {
        k++;
        continue;
      }
      if (!a.startsWith('-') && !a.startsWith('+')) return refuse(`date ${a} (sets the clock)`);
    }
    return null;
  },
  file(args) {
    const bad = longHit(args, ['compile']) || shortHit(args, 'C');
    return bad ? refuse('file -C (writes a file)') : null;
  },
  tree(args) {
    const bad = longHit(args, ['output']) || shortHit(args, 'o');
    return bad ? refuse('tree -o (writes a file)') : null;
  },
};
