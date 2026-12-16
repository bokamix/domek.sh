// the context scanner – READ ONLY. For a project (and the user's home with `global`) it works out what each
// agent (Claude Code, Hermes Agent, Antigravity/agy) sees: the instruction files and their order, skills with their
// source, MCP servers, the divergences between agents and – in words only – what M3 could do about them.
// Rules: each agent's own documentation and, for Hermes, its own source v0.23.5
// (agent/prompt_builder.py, agent/skill_utils.py). Facts the report marks as not confirmed carry `uncertain: true`.
// Nothing here writes, spawns an agent or reads a secret value: of an MCP server only its name, transport, command
// name, URL origin, the NAMES of env/header keys and a short hash (to tell "same name, other content") come out.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { indentOf, blank, scalar, flowList, hermesMcpEntry } from '../agents/agent-mcp.js';
import { SKILL_NAME } from '../core/brand.js';

export const SCHEMA = 1;
export const CONTEXT_AGENTS = ['claude', 'hermes', 'antigravity'];
export const CONTEXT_LABELS = { claude: 'Claude Code', hermes: 'Hermes', antigravity: 'Antigravity' };
/** agy cuts each rule file above this size (and all rules above 20 000 tokens) [report: Instrukcje, Limity]. */
export const AGY_FILE_LIMIT = 24 * 1024;
const READ_CAP = 512 * 1024;
const SKILL_DEPTH = 4;

const nonEmpty = (v) => typeof v === 'string' && v.trim() !== '';
const hash = (s) => crypto.createHash('sha1').update(String(s)).digest('hex').slice(0, 12);
const isInside = (p, root) => !!root && (p === root || p.startsWith(root.endsWith(path.sep) ? root : root + path.sep));
const realOr = (p) => {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
};
const listDir = (d) => {
  try {
    return fs.readdirSync(d).sort();
  } catch {
    return [];
  }
};
/** Exact-case existence (macOS is case-insensitive: "agents.md" must not match AGENTS.md). */
const hasEntry = (dir, name) => listDir(dir).includes(name);

/**
 * One file, without following it blindly → { info, text } or null when there is nothing at `p`.
 * info: { path, bytes, empty, link: { target, real, broken, loop, outside } | null, error }
 */
function readFileInfo(p, root = null) {
  let lst;
  try {
    lst = fs.lstatSync(p);
  } catch {
    return null;
  }
  const info = { path: p, bytes: 0, empty: true, link: null, error: null };
  if (lst.isSymbolicLink()) {
    let target = null;
    let real = null;
    let broken = false;
    let loop = false;
    try {
      target = fs.readlinkSync(p);
    } catch {}
    try {
      real = fs.realpathSync(p);
    } catch (e) {
      if (e.code === 'ELOOP') loop = true;
      else broken = true;
    }
    info.link = { target, real, broken, loop, outside: !!(real && root && !isInside(real, root)) };
    if (!real) {
      info.error = loop ? 'symlink loop' : 'broken symlink';
      return { info, text: '' };
    }
  }
  try {
    const st = fs.statSync(p);
    if (!st.isFile()) {
      info.error = 'not a file';
      return { info, text: '' };
    }
    info.bytes = st.size;
    const fd = fs.openSync(p, 'r');
    try {
      const buf = Buffer.alloc(Math.min(st.size, READ_CAP));
      fs.readSync(fd, buf, 0, buf.length, 0);
      const text = buf.toString('utf8');
      info.empty = !text.replace(/^﻿/, '').trim();
      return { info, text };
    } finally {
      fs.closeSync(fd);
    }
  } catch (e) {
    info.error = `unreadable (${e.code || e.message})`;
    return { info, text: '' };
  }
}

/** Nearest folder (or `start`) holding `.git` (a folder, or a worktree's file) – null outside a repository. */
export function gitRootOf(start) {
  let cur = realOr(start);
  for (let i = 0; i < 64; i++) {
    if (fs.existsSync(path.join(cur, '.git'))) return cur;
    const up = path.dirname(cur);
    if (up === cur) return null;
    cur = up;
  }
  return null;
}
/** Folders from `from` down to `to` (to = a descendant of from), or [to] when it is not one. */
function chainDown(from, to) {
  if (!from || from === to || !isInside(to, from)) return [to];
  const parts = path.relative(from, to).split(path.sep);
  return [from, ...parts.map((_, i) => path.join(from, ...parts.slice(0, i + 1)))];
}
/** `dir` and every folder above it, outermost first. */
function ancestorsDown(dir) {
  const out = [];
  let cur = dir;
  for (let i = 0; i < 64; i++) {
    out.unshift(cur);
    const up = path.dirname(cur);
    if (up === cur) break;
    cur = up;
  }
  return out;
}

/** The front matter of a SKILL.md / rule (first lines only) → { has, name, description } – no YAML dependency. */
export function frontMatter(text) {
  const t = String(text || '').replace(/^﻿/, '');
  if (!t.startsWith('---')) return { has: false, name: null, description: false, keys: [] };
  const end = t.indexOf('\n---', 3);
  if (end < 0) return { has: false, name: null, description: false, keys: [] };
  const lines = t.slice(t.indexOf('\n') + 1, end).split('\n');
  const out = { has: true, name: null, description: false, keys: [] };
  for (let i = 0; i < lines.length; i++) {
    const m = /^([\w-]+)\s*:\s*(.*)$/.exec(lines[i]);
    if (!m) continue;
    out.keys.push(m[1]);
    const v = m[2].trim();
    if (m[1] === 'name') out.name = scalar(v) || null;
    if (m[1] === 'description') {
      if (/^[|>][+-]?$/.test(v) || v === '') out.description = lines.slice(i + 1).some((l, k, a) => /^\s+\S/.test(l) && a.slice(0, k).every((x) => /^\s+\S|^\s*$/.test(x)));
      else out.description = !!scalar(v).trim();
    }
  }
  return out;
}

/** Does a CLAUDE.md import AGENTS.md (`@AGENTS.md`, `@./AGENTS.md`)? Lines inside ``` fences do not count. */
export function importsAgentsMd(text) {
  let fence = false;
  for (const l of String(text || '').split('\n')) {
    if (/^\s*(```|~~~)/.test(l)) fence = !fence;
    else if (!fence && /(^|\s)@(\.\/)?AGENTS\.md(\s|$)/.test(l)) return true;
  }
  return false;
}

/** Does ~/.claude/CLAUDE.md import the shared global file (`@~/.agents/AGENTS.md` or its absolute path)? */
export function importsSharedAgents(text, home = os.homedir()) {
  const abs = path.join(home, '.agents', 'AGENTS.md');
  let fence = false;
  for (const l of String(text || '').split('\n')) {
    if (/^\s*(```|~~~)/.test(l)) fence = !fence;
    else if (!fence && l.split(/\s+/).some((w) => w === '@~/.agents/AGENTS.md' || w === `@${abs}`)) return true;
  }
  return false;
}

/** agy's global rule generated from ~/.agents/AGENTS.md carries this line (with the hash of the source); the older
 * "zenobot:" mark is still recognized and replaced on the next Apply. */
export const GLOBAL_RULE_MARK = /<!--\s*(?:domek|zenobot):global-instructions sha=([0-9a-f]{12})\s*-->/;
export const textHash = hash;
/** The text of that rule: front matter agy needs, the mark, then ~/.agents/AGENTS.md as it is now. */
export function globalRuleText(shared) {
  const body = String(shared).replace(/^﻿/, '');
  return `---\ntrigger: always_on\ndescription: Global instructions shared by all agents (copied from ~/.agents/AGENTS.md by domek.sh)\n---\n<!-- domek:global-instructions sha=${hash(shared)} -->\n<!-- Generated – edit ~/.agents/AGENTS.md instead, then Apply again in domek.sh (Global context). -->\n\n${body}${body.endsWith('\n') ? '' : '\n'}`;
}

// ── small YAML readers for Hermes' config.yaml (what Hermes itself writes) ─────────────────────────────────────────

/** The children of a top-level mapping `top:` as [{ key, value, line }] (comments skipped), or [] */
function yamlTopBlock(lines, top) {
  const start = lines.findIndex((l) => new RegExp(`^${top}\\s*:\\s*(#.*)?$`).test(l));
  if (start < 0) return { start: -1, end: -1 };
  let end = start + 1;
  for (; end < lines.length; end++) if (!blank(lines[end]) && indentOf(lines[end]) === 0) break;
  return { start, end };
}
/** `top.key` as a list of strings (block list, flow list or one scalar); comments never count. */
export function yamlList(text, top, key) {
  const lines = String(text || '').split('\n');
  const { start, end } = yamlTopBlock(lines, top);
  if (start < 0) return [];
  let childIndent = null;
  for (let i = start + 1; i < end; i++) {
    const l = lines[i];
    if (blank(l)) continue;
    if (childIndent == null) childIndent = indentOf(l);
    if (indentOf(l) !== childIndent) continue;
    const m = /^\s+([\w-]+)\s*:\s*(.*)$/.exec(l);
    if (!m || m[1] !== key) continue;
    const v = m[2].replace(/\s+#.*$/, '').trim();
    if (v.startsWith('[')) return flowList(v);
    if (v) return [scalar(v)].filter(Boolean);
    const out = [];
    for (let k = i + 1; k < end; k++) {
      const li = lines[k];
      if (blank(li)) continue;
      const item = /^(\s*)-\s+(.*)$/.exec(li);
      if (!item || item[1].length < childIndent) break;
      out.push(scalar(item[2]));
    }
    return out.filter(Boolean);
  }
  return [];
}
/** Names of the servers under `mcp_servers:`. */
export function hermesMcpNames(text) {
  const lines = String(text || '').split('\n');
  const { start, end } = yamlTopBlock(lines, 'mcp_servers');
  if (start < 0) return [];
  let childIndent = null;
  const names = [];
  for (let i = start + 1; i < end; i++) {
    const l = lines[i];
    if (blank(l)) continue;
    if (childIndent == null) childIndent = indentOf(l);
    if (indentOf(l) !== childIndent) continue;
    const m = /^\s+(['"]?)([^'":]+)\1\s*:\s*(.*)$/.exec(l);
    if (m) names.push(m[2].trim());
  }
  return names;
}
const expandPath = (p, home, env) =>
  path.resolve(
    String(p)
      .replace(/^~(?=$|\/)/, home)
      .replace(/\$\{(\w+)\}|\$(\w+)/g, (_, a, b) => env[a || b] ?? ''),
  );

// ── the scan ─────────────────────────────────────────────────────────────────────────────────────────────────────

/** Where every agent keeps its things (all from `home` and `env`, so tests use a temporary HOME). */
export function contextPaths({ home = os.homedir(), env = process.env } = {}) {
  const claudeDir = nonEmpty(env.CLAUDE_CONFIG_DIR) ? env.CLAUDE_CONFIG_DIR : path.join(home, '.claude');
  const hermesHome = nonEmpty(env.HERMES_HOME) ? env.HERMES_HOME : path.join(home, '.hermes');
  const gemini = path.join(home, '.gemini');
  return {
    home,
    claudeDir,
    claudeJson: nonEmpty(env.CLAUDE_CONFIG_DIR) ? path.join(env.CLAUDE_CONFIG_DIR, '.claude.json') : path.join(home, '.claude.json'),
    hermesHome,
    hermesConfig: path.join(hermesHome, 'config.yaml'),
    gemini,
    agyConfig: path.join(gemini, 'config'),
    agyMcp: path.join(gemini, 'config', 'mcp_config.json'),
    agentsHome: path.join(home, '.agents'),
  };
}

const cell = (state, o = {}) => ({ state, source: o.source ?? null, path: o.path ?? null, kind: o.kind ?? null, reason: o.reason ?? null, uncertain: !!o.uncertain, uncertainWhy: o.uncertainWhy ?? null });

/**
 * scanContext({ projectDir, global, home, env }) → the stable result described in the 070 M1 report (schema 1).
 * global: only the user's home layer. Otherwise the project layer plus the global layer (rows tagged with `scope`);
 * divergences and proposals are then about the project rows (the global ones: `global: true`).
 */
export function scanContext({ projectDir = process.cwd(), global = false, home = os.homedir(), env = process.env } = {}) {
  const P = contextPaths({ home, env });
  const show = (p, base) => {
    if (!p) return p;
    if (base && isInside(p, base)) return path.relative(base, p) || '.';
    if (isInside(p, home)) return '~/' + path.relative(home, p);
    return p;
  };
  const dir = global ? null : realOr(projectDir);
  const gitRoot = dir ? gitRootOf(dir) : null;
  const base = dir;
  const warnings = [];
  const warned = new Set();
  const warn = (code, p, message) => {
    const k = `${code}\0${p}`;
    if (warned.has(k)) return;
    warned.add(k);
    warnings.push({ code, path: p, display: show(p, base), message });
  };
  const read = (p, root) => {
    const r = readFileInfo(p, root);
    if (r?.info.error) warn(r.info.link?.loop ? 'link-loop' : r.info.link?.broken ? 'broken-link' : 'unreadable', p, `${show(p, base)}: ${r.info.error}`);
    return r;
  };
  const fileOut = (r, extra = {}) => ({ path: r.info.path, display: show(r.info.path, base), bytes: r.info.bytes, empty: r.info.empty, link: r.info.link, ...extra });

  const hermesText = read(P.hermesConfig)?.text || '';
  const hermesTrusted = yamlList(hermesText, 'skills', 'trusted_project_dirs').map((e) => realOr(expandPath(e, home, env)));
  const hermesExternal = yamlList(hermesText, 'skills', 'external_dirs').map((e) => expandPath(e, home, env));
  const trusted = !!gitRoot && hermesTrusted.includes(gitRoot);

  const instructions = dir ? projectInstructions() : globalInstructions();
  const { skills, skillRoots } = scanSkills();
  const mcp = scanMcp();
  const divergences = [];
  const proposals = [];
  findDivergences();

  return {
    schema: SCHEMA,
    scope: global ? 'global' : 'project',
    dir,
    gitRoot,
    home,
    agents: CONTEXT_AGENTS.map((id) => ({ id, label: CONTEXT_LABELS[id] })),
    hermes: { config: P.hermesConfig, trusted, trustedDirs: hermesTrusted, externalDirs: hermesExternal },
    instructions,
    skillRoots,
    skills,
    mcp,
    divergences,
    proposals,
    warnings,
  };

  // ── instructions ──────────────────────────────────────────────────────────────────────────────────────────────

  function projectInstructions() {
    const files = [];
    const seen = new Map();
    const get = (p) => {
      if (!seen.has(p)) {
        const r = read(p, gitRoot || dir);
        seen.set(p, r);
        if (r) files.push(fileOut(r));
      }
      return seen.get(p);
    };
    const ok = (r) => r && !r.info.error;
    const ref = (r, o = {}) => ({ path: r.info.path, display: show(r.info.path, base), bytes: r.info.bytes, empty: r.info.empty, via: o.via || (r.info.link ? 'link' : 'native'), note: o.note || null });
    const rulesIn = (d) => listDir(d).filter((n) => n.endsWith('.md')).map((n) => path.join(d, n));

    // Claude Code: CLAUDE.md / .claude/CLAUDE.md / CLAUDE.local.md in the folder and every folder above; AGENTS.md
    // only when none of those exists anywhere there [report, Instrukcje]
    const claude = { state: 'no', reads: [], ignored: [], reason: null, uncertain: false, uncertainWhy: null };
    const claudeFiles = [];
    const agentsForClaude = [];
    for (const d of ancestorsDown(dir)) {
      for (const n of ['CLAUDE.md', path.join('.claude', 'CLAUDE.md'), 'CLAUDE.local.md']) {
        const p = path.join(d, n);
        if (realOr(path.dirname(p)) === realOr(P.claudeDir)) continue; // ~/.claude/CLAUDE.md = the user's global file
        if (hasEntry(path.dirname(p), path.basename(p)) && ok(get(p))) claudeFiles.push(get(p));
      }
      if (hasEntry(d, 'AGENTS.md') && ok(get(path.join(d, 'AGENTS.md')))) agentsForClaude.push(get(path.join(d, 'AGENTS.md')));
    }
    // .claude/rules/*.md are read too, but do not push AGENTS.md out (only the CLAUDE files do)
    const claudeRules = rulesIn(path.join(dir, '.claude', 'rules')).filter((p) => ok(get(p))).map((p) => get(p));
    claude.reads.push(...claudeRules.map((r) => ref(r)));
    if (claudeFiles.length) {
      claude.reads.unshift(...claudeFiles.map((r) => ref(r)));
      const importing = claudeFiles.some((r) => importsAgentsMd(r.text));
      for (const a of agentsForClaude) {
        if (importing) claude.reads.push(ref(a, { via: 'import', note: '@AGENTS.md in CLAUDE.md' }));
        else claude.ignored.push({ path: a.info.path, display: show(a.info.path, base), reason: 'CLAUDE.md is there – Claude reads AGENTS.md only without CLAUDE.md (unless "Project instructions" is set to read both)' });
      }
      if (agentsForClaude.length && !importing) Object.assign(claude, { uncertain: true, uncertainWhy: 'the Claude setting "Project instructions" = claude-md-and-agents-md (reads both) is not checked' });
      if (claudeFiles.every((r) => r.info.empty) && agentsForClaude.length) Object.assign(claude, { uncertain: true, uncertainWhy: 'whether an EMPTY CLAUDE.md also turns off AGENTS.md is not documented' });
    } else claude.reads.unshift(...agentsForClaude.map((r) => ref(r, { note: 'no CLAUDE.md – read natively (Claude Code ≥ 2.1.277)' })));

    // Hermes (prompt_builder.py v0.23.5): ONE type, first non-empty wins – .hermes.md/HERMES.md (up to the git root)
    // → AGENTS.override.md/AGENTS.md/agents.md (chain git root → folder) → CLAUDE.md/claude.md (folder) →
    // .cursorrules + .cursor/rules/*.mdc (folder). Empty files fall through; a file linking outside the project is skipped.
    const hermes = { state: 'no', reads: [], ignored: [], reason: null, uncertain: false, uncertainWhy: null };
    const hermesOk = (r) => ok(r) && !r.info.empty && !r.info.link?.outside;
    const skipNote = (r) => (r.info.link?.outside ? 'symlink leading outside the project – Hermes skips it' : r.info.empty ? 'empty – Hermes skips it and looks further' : r.info.error);
    const hermesTry = (paths) => {
      const got = [];
      for (const p of paths) {
        const r = get(p);
        if (!r) continue;
        if (hermesOk(r)) got.push(r);
        else hermes.ignored.push({ path: p, display: show(p, base), reason: skipNote(r) });
      }
      return got;
    };
    let hermesType = null;
    const upToRoot = gitRoot ? chainDown(gitRoot, dir).reverse() : [dir];
    for (const d of upToRoot) {
      const n = ['.hermes.md', 'HERMES.md'].find((x) => hasEntry(d, x));
      if (!n) continue;
      const got = hermesTry([path.join(d, n)]);
      if (got.length) {
        hermes.reads.push(ref(got[0]));
        hermesType = '.hermes.md';
      }
      break; // the nearest one only (an empty one falls through to AGENTS.md)
    }
    if (!hermesType) {
      const seenText = new Set();
      for (const d of chainDown(gitRoot, dir)) {
        for (const n of ['AGENTS.override.md', 'AGENTS.md', 'agents.md']) {
          if (!hasEntry(d, n)) continue;
          const [r] = hermesTry([path.join(d, n)]);
          if (!r) continue;
          const t = r.text.trim();
          if (!seenText.has(t)) {
            seenText.add(t);
            hermes.reads.push(ref(r));
          }
          break;
        }
      }
      if (hermes.reads.length) hermesType = 'AGENTS.md';
    }
    if (!hermesType) {
      for (const n of ['CLAUDE.md', 'claude.md']) {
        if (!hasEntry(dir, n)) continue;
        const [r] = hermesTry([path.join(dir, n)]);
        if (r) {
          hermes.reads.push(ref(r));
          hermesType = 'CLAUDE.md';
          break;
        }
      }
    }
    if (!hermesType) {
      const cur = [path.join(dir, '.cursorrules'), ...listDir(path.join(dir, '.cursor', 'rules')).filter((n) => n.endsWith('.mdc')).map((n) => path.join(dir, '.cursor', 'rules', n))];
      const got = hermesTry(cur.filter((p) => hasEntry(path.dirname(p), path.basename(p))));
      if (got.length) {
        hermes.reads.push(...got.map((r) => ref(r)));
        hermesType = '.cursorrules';
      }
    }
    if (hermesType) {
      // what the winning type pushes out (only one type loads)
      const losers = { '.hermes.md': ['AGENTS.md', 'CLAUDE.md'], 'AGENTS.md': ['CLAUDE.md'] }[hermesType] || [];
      for (const n of losers) {
        const p = path.join(dir, n);
        const r = hasEntry(dir, n) ? get(p) : null;
        if (r && ok(r) && !r.info.empty) hermes.ignored.push({ path: p, display: show(p, base), reason: `Hermes loads only one type of file and ${hermesType} wins` });
      }
    }
    hermes.type = hermesType;

    // agy: AGENTS.md, GEMINI.md, .agents/AGENTS.md, .agents/GEMINI.md, .agents/rules/*.md from the folder up to the
    // repo root, all summed; never CLAUDE.md; 24 KB a file [report, Instrukcje]
    const agy = { state: 'no', reads: [], ignored: [], reason: null, uncertain: false, uncertainWhy: null };
    for (const d of gitRoot ? chainDown(gitRoot, dir) : [dir]) {
      const cand = ['AGENTS.md', 'GEMINI.md'].filter((n) => hasEntry(d, n)).map((n) => path.join(d, n));
      cand.push(...['AGENTS.md', 'GEMINI.md'].filter((n) => hasEntry(path.join(d, '.agents'), n)).map((n) => path.join(d, '.agents', n)));
      cand.push(...rulesIn(path.join(d, '.agents', 'rules')));
      for (const p of cand) {
        const r = get(p);
        if (!ok(r)) continue;
        if (r.info.empty) {
          agy.ignored.push({ path: p, display: show(p, base), reason: 'empty – nothing to read' });
          continue;
        }
        agy.reads.push(ref(r, { note: r.info.bytes > AGY_FILE_LIMIT ? `over ${AGY_FILE_LIMIT / 1024} KB – agy cuts it to a pointer to the file` : null }));
        if (r.info.link) Object.assign(agy, { uncertain: true, uncertainWhy: 'whether agy follows a symlinked rule file is not confirmed' });
      }
    }
    if (!gitRoot) Object.assign(agy, { uncertain: true, uncertainWhy: 'no git repository: how far up agy looks without a repo root is not confirmed (only this folder is counted)' });
    for (const n of ['CLAUDE.md', 'CLAUDE.local.md']) if (hasEntry(dir, n)) agy.ignored.push({ path: path.join(dir, n), display: n, reason: 'agy never reads CLAUDE.md' });

    claude.type = null;
    agy.type = null;
    for (const a of [claude, hermes, agy]) {
      const real = a.reads.filter((x) => !x.empty);
      a.state = real.length ? (a.reads.some((x) => x.bytes > AGY_FILE_LIMIT) && a === agy ? 'warn' : 'sees') : 'no';
      if (a.state === 'no') a.reason = a.reads.length || a.ignored.some((x) => /^empty/.test(x.reason)) ? `the instruction file is empty${a === agy && hasEntry(dir, 'CLAUDE.md') ? ' and agy does not read CLAUDE.md' : ''}` : a === agy && hasEntry(dir, 'CLAUDE.md') ? 'only CLAUDE.md here – agy does not read it' : 'no instruction file it reads';
      if (a.state === 'warn') a.reason = `a file over ${AGY_FILE_LIMIT / 1024} KB – agy cuts it`;
    }
    const glob = globalInstructions();
    return { scope: 'project', files, agents: { claude, hermes, antigravity: agy }, global: glob, shared: glob.shared, sharedUncertain: true };
  }

  function globalInstructions() {
    const files = [];
    const ok = (r) => r && !r.info.error;
    const add = (p, o = {}) => {
      const r = read(p);
      if (!r) return null;
      files.push(fileOut(r));
      return ok(r) ? { path: p, display: show(p, base), bytes: r.info.bytes, empty: r.info.empty, via: r.info.link ? 'link' : 'native', note: o.note || null, text: r.text } : null;
    };
    const visited = new Set();
    const mdIn = (d, depth = 0) => {
      const rd = realOr(d);
      if (depth > 3 || visited.has(rd)) return [];
      visited.add(rd);
      const out = [];
      for (const n of listDir(d)) {
        const p = path.join(d, n);
        let st;
        try {
          st = fs.statSync(p);
        } catch {
          if (n.endsWith('.md')) out.push(p); // a broken link: add() records it
          continue;
        }
        if (st.isDirectory()) out.push(...mdIn(p, depth + 1));
        else if (n.endsWith('.md')) out.push(p);
      }
      return out;
    };
    const strip = (x) => {
      delete x.text;
      return x;
    };
    const claude = { state: 'no', reads: [], ignored: [], reason: null, uncertain: false, uncertainWhy: null };
    let claudeImportsShared = false;
    for (const p of [path.join(P.claudeDir, 'CLAUDE.md'), ...mdIn(path.join(P.claudeDir, 'rules'))]) {
      const x = add(p);
      if (x && p === path.join(P.claudeDir, 'CLAUDE.md') && importsSharedAgents(x.text, home)) claudeImportsShared = true;
      if (x) claude.reads.push(strip(x));
    }
    const hermes = { state: 'na', reads: [], ignored: [], reason: 'Hermes has no global instructions file (only SOUL.md = identity/tone, and its own memory)', uncertain: false, uncertainWhy: null };
    const soul = add(path.join(P.hermesHome, 'SOUL.md'));
    if (soul) hermes.reads.push(strip({ ...soul, note: 'SOUL.md – identity and tone, always loaded' }));
    const agy = { state: 'no', reads: [], ignored: [], reason: null, uncertain: false, uncertainWhy: null };
    let agyRule = null;
    for (const p of [path.join(P.gemini, 'AGENTS.md'), path.join(P.gemini, 'GEMINI.md'), path.join(P.agyConfig, 'AGENTS.md'), path.join(P.agyConfig, 'GEMINI.md')]) {
      const x = add(p, {});
      if (x) agy.reads.push(strip({ ...x, note: x.bytes > AGY_FILE_LIMIT ? `over ${AGY_FILE_LIMIT / 1024} KB – agy cuts it` : null }));
    }
    for (const p of mdIn(path.join(P.agyConfig, 'rules'))) {
      const x = add(p);
      if (!x) continue;
      if (!frontMatter(x.text).has) agy.ignored.push({ path: p, display: show(p, base), reason: 'a global agy rule needs front matter (e.g. trigger: always_on)' });
      else {
        const m = GLOBAL_RULE_MARK.exec(x.text);
        if (m) agyRule = { path: p, sha: m[1] };
        agy.reads.push(strip(x));
      }
    }
    const shared = add(path.join(P.agentsHome, 'AGENTS.md'));
    const sharedOut = shared ? strip({ ...shared, note: 'no agent reads ~/.agents/AGENTS.md by itself' }) : null;
    // who already gets ~/.agents/AGENTS.md – a symlink to it (rules / ~/.gemini/AGENTS.md), an import in
    // ~/.claude/CLAUDE.md, or agy's rule generated from it (with the hash of the text it was made from)
    if (sharedOut) {
      const real = realOr(shared.path);
      if (claudeImportsShared) claude.reads.push({ path: shared.path, display: show(shared.path, base), bytes: shared.bytes, empty: shared.empty, via: 'import', note: '@~/.agents/AGENTS.md in ~/.claude/CLAUDE.md' });
      sharedOut.linked = {
        claude: claudeImportsShared || claude.reads.some((x) => realOr(x.path) === real),
        antigravity: !!agyRule || agy.reads.some((x) => realOr(x.path) === real),
      };
      sharedOut.rule = agyRule ? agyRule.path : null;
      sharedOut.ruleStale = !!agyRule && agyRule.sha !== hash(shared.text);
    }
    for (const a of [claude, agy]) {
      a.state = a.reads.some((x) => !x.empty) ? (a === agy && a.reads.some((x) => x.bytes > AGY_FILE_LIMIT) ? 'warn' : 'sees') : 'no';
      if (a.state === 'no') a.reason = 'no global instructions file';
    }
    for (const a of [claude, hermes, agy]) {
      a.type = null;
      const seenReal = new Set(); // the same file twice (a linked rules folder)
      a.reads = a.reads.filter((x) => !seenReal.has(realOr(x.path)) && seenReal.add(realOr(x.path)));
    }
    return { scope: 'global', files, agents: { claude, hermes, antigravity: agy }, global: null, shared: sharedOut, sharedUncertain: true };
  }

  // ── skills ────────────────────────────────────────────────────────────────────────────────────────────────────

  function scanSkills() {
    // roots: { path, origin, scope, agents: { id: { state, reason, uncertain, uncertainWhy } }, recursive }
    const roots = [];
    const root = (p, origin, scope, agents, o = {}) => roots.push({ path: p, display: show(p, base), origin, scope, agents, recursive: !!o.recursive, uncertain: !!o.uncertain, exists: fs.existsSync(p) });
    const sees = { state: 'sees' };
    if (dir) {
      root(path.join(dir, '.claude', 'skills'), '.claude/skills', 'project', { claude: sees });
      const hermesProj = gitRoot
        ? trusted
          ? sees
          : { state: 'warn', reason: `project not trusted by Hermes (hermes skills trust ${gitRoot})` }
        : { state: 'no', reason: 'not a git repository – Hermes looks for project skills only under a git root' };
      if (gitRoot) root(path.join(gitRoot, '.hermes', 'skills'), '.hermes/skills', 'project', { hermes: hermesProj }, { recursive: true });
      const agentsDirs = [...new Set([dir, gitRoot].filter(Boolean))];
      for (const d of agentsDirs) {
        const agents = {};
        if (d === dir) agents.antigravity = sees;
        else agents.antigravity = { state: 'sees', uncertain: true, uncertainWhy: 'whether agy looks for .agents/skills above the folder (at the repo root) is not confirmed' };
        if (d === gitRoot) agents.hermes = hermesProj;
        root(path.join(d, '.agents', 'skills'), d === dir ? '.agents/skills' : `${show(d, base)}/.agents/skills`, 'project', agents, { recursive: d === gitRoot });
      }
      for (const e of agySkillsJson(path.join(dir, '.agents', 'skills.json'), dir)) root(e, '.agents/skills.json', 'project', { antigravity: { state: 'sees', uncertain: true, uncertainWhy: 'the format of .agents/skills.json is taken from the docs, not tested' } });
    }
    root(path.join(P.claudeDir, 'skills'), '~/.claude/skills', 'global', { claude: sees });
    root(path.join(P.hermesHome, 'skills'), '~/.hermes/skills', 'global', { hermes: sees }, { recursive: true });
    for (const e of hermesExternal) root(e, 'Hermes skills.external_dirs', 'global', { hermes: sees }, { recursive: true });
    for (const d of [path.join(P.agyConfig, 'skills'), path.join(P.gemini, 'skills'), path.join(P.gemini, 'antigravity-cli', 'skills')]) root(d, show(d), 'global', { antigravity: sees });
    for (const e of agySkillsJson(path.join(P.agyConfig, 'skills.json'), P.agyConfig)) root(e, '~/.gemini/config/skills.json', 'global', { antigravity: { state: 'sees', uncertain: true, uncertainWhy: 'the format of skills.json is taken from the docs, not tested' } });
    const shared = path.join(P.agentsHome, 'skills');
    if (!roots.some((r) => r.path === shared)) root(shared, '~/.agents/skills', 'global', {}, { uncertain: true });

    // the same folder listed twice (e.g. ~/.agents/skills in external_dirs and skills.json): merge their agents
    const byPath = new Map();
    for (const r of roots) {
      const k = realOr(r.path);
      if (byPath.has(k)) Object.assign(byPath.get(k).agents, r.agents);
      else byPath.set(k, r);
    }
    const uniqRoots = [...byPath.values()];

    // Hermes' own bundled skills (listed in ~/.hermes/skills/.bundled_manifest as "name:hash") – not a divergence
    const bundled = new Set(
      (readFileInfo(path.join(P.hermesHome, 'skills', '.bundled_manifest'))?.text || '')
        .split('\n')
        .map((l) => l.split(':')[0].trim())
        .filter(Boolean),
    );
    const hermesSkills = realOr(path.join(P.hermesHome, 'skills'));
    const rows = new Map();
    for (const r of uniqRoots) {
      for (const s of findSkills(r.path, r.recursive)) {
        const key = `${r.scope}\0${s.name}`;
        if (!rows.has(key)) rows.set(key, { name: s.name, scope: r.scope, sources: [], agents: {} });
        rows.get(key).sources.push({ ...s, origin: r.origin, root: r.path, scope: r.scope, agents: Object.keys(r.agents), importedCopy: /(^|\/)claude-code-imports\//.test(path.relative(r.path, s.path)), bundled: realOr(r.path) === hermesSkills && bundled.has(s.name) });
        s.rootAgents = r.agents;
        s.origin = r.origin; // a project row shows "<origin> (global)" for a global copy of the same name
        s.rootUncertain = r.uncertain;
        rows.get(key).raw = [...(rows.get(key).raw || []), s];
      }
    }
    const list = [...rows.values()].sort((a, b) => (a.scope === b.scope ? a.name.localeCompare(b.name) : a.scope === 'project' ? -1 : 1));
    // per agent: the first visible source (project rows: a global copy of the same name counts, "via global")
    for (const row of list) {
      const candidates = [...row.raw];
      if (row.scope === 'project') for (const g of rows.get(`global\0${row.name}`)?.raw || []) candidates.push({ ...g, viaGlobal: true });
      for (const id of CONTEXT_AGENTS) row.agents[id] = skillCell(id, candidates);
      row.identical = new Set(row.sources.filter((s) => s.hash).map((s) => s.hash)).size <= 1;
      delete row.raw;
      for (const s of row.sources) delete s.rootAgents;
    }
    const skillRoots = uniqRoots.map((r) => ({ path: r.path, display: r.display, origin: r.origin, scope: r.scope, exists: r.exists, agents: Object.keys(r.agents), uncertain: r.uncertain }));
    return { skills: list, skillRoots };
  }

  function skillCell(id, candidates) {
    let best = null;
    for (const s of candidates) {
      const a = s.rootAgents?.[id];
      if (!a) continue;
      let c;
      if (s.kind === 'broken-link' || s.kind === 'link-loop') c = cell('no', { source: s.origin, path: s.path, kind: s.kind, reason: s.kind === 'link-loop' ? 'symlink loop' : 'broken symlink' });
      // (108: the context matrix compares each agent's own config files – per-agent rules of those formats)
      else if (id === 'antigravity' && !s.agyValid) c = cell('no', { source: s.origin, path: s.path, kind: s.kind, reason: `agy drops it: ${s.problems.join(', ')}` });
      else {
        const linkUnsure = s.kind === 'link' && id !== 'claude';
        c = cell(a.state, {
          source: s.viaGlobal ? `${s.origin} (global)` : s.origin,
          path: s.path,
          kind: s.kind,
          reason: a.reason || null,
          uncertain: !!a.uncertain || linkUnsure,
          uncertainWhy: a.uncertainWhy || (linkUnsure ? `whether ${CONTEXT_LABELS[id]} follows a symlinked skill folder is not confirmed` : null),
        });
      }
      const rank = { sees: 3, warn: 2, no: 1, na: 0 };
      if (!best || rank[c.state] > rank[best.state]) best = c;
      if (best.state === 'sees') break;
    }
    return best || cell('no', { reason: 'not in any folder it reads' });
  }

  /** Skill folders (with SKILL.md) in `d`; recursive = Hermes (category folders), else one level. */
  function findSkills(d, recursive) {
    const out = [];
    const visited = new Set();
    const walk = (folder, depth) => {
      const realFolder = realOr(folder);
      if (visited.has(realFolder) || depth > SKILL_DEPTH) return;
      visited.add(realFolder);
      for (const n of listDir(folder)) {
        if (n.startsWith('.')) continue;
        const p = path.join(folder, n);
        let lst;
        try {
          lst = fs.lstatSync(p);
        } catch {
          continue;
        }
        let kind = 'dir';
        let linkTarget = null;
        if (lst.isSymbolicLink()) {
          try {
            linkTarget = fs.readlinkSync(p);
          } catch {}
          try {
            fs.realpathSync(p);
            kind = 'link';
          } catch (e) {
            kind = e.code === 'ELOOP' ? 'link-loop' : 'broken-link';
          }
          if (kind !== 'link') {
            warn(kind, p, `${show(p, base)}: ${kind === 'link-loop' ? 'symlink loop' : 'broken symlink'}`);
            if (depth === 0 || !recursive) out.push({ name: n, folder: n, path: p, display: show(p, base), kind, linkTarget, hash: null, nameInFile: null, description: false, agyValid: false, problems: [kind] });
            continue;
          }
        }
        let st;
        try {
          st = fs.statSync(p);
        } catch {
          continue;
        }
        if (!st.isDirectory()) continue;
        const sk = path.join(p, 'SKILL.md');
        if (fs.existsSync(sk)) {
          const r = readFileInfo(sk);
          const text = r?.text || '';
          const fm = frontMatter(text.slice(0, 16 * 1024));
          const problems = [];
          if (!fm.has) problems.push('no front matter');
          else {
            if (fm.name !== n) problems.push(fm.name ? `name "${fm.name}" ≠ folder "${n}"` : 'no name');
            if (!fm.description) problems.push('no description');
          }
          out.push({ name: n, nameInFile: fm.name, folder: n, path: p, display: show(p, base), kind, linkTarget, hash: hash(text), description: fm.description, agyValid: !problems.length, problems });
        } else if (recursive) walk(p, depth + 1);
      }
    };
    walk(d, 0);
    return out;
  }

  /** Extra skill folders from agy's skills.json ({ entries: [{ path }] }), resolved against `rel`. */
  function agySkillsJson(file, rel) {
    const r = read(file);
    if (!r || r.info.error) return [];
    let data;
    try {
      data = JSON.parse(r.text);
    } catch (e) {
      warn('parse-error', file, `${show(file, base)}: not valid JSON (${r.info.empty ? 'empty file' : e.message.split('\n')[0]})`);
      return [];
    }
    const entries = Array.isArray(data?.entries) ? data.entries : [];
    return entries.map((e) => (typeof e === 'string' ? e : e?.path)).filter(nonEmpty).map((p) => (p.startsWith('~') || path.isAbsolute(p) ? expandPath(p, home, env) : path.resolve(rel, p)));
  }

  // ── MCP ───────────────────────────────────────────────────────────────────────────────────────────────────────

  function readJson(file) {
    const r = read(file);
    if (!r || r.info.error) return null;
    try {
      return JSON.parse(r.text);
    } catch (e) {
      warn('parse-error', file, `${show(file, base)}: not valid JSON (${r.info.empty ? 'empty file' : e.message.split('\n')[0]}) – read as no servers`);
      return null;
    }
  }
  function urlOrigin(u) {
    try {
      return new URL(u).origin;
    } catch {
      return null;
    }
  }
  function fromJson(name, e, src) {
    if (!e || typeof e !== 'object') return null;
    const url = e.url ?? e.serverUrl ?? e.httpUrl ?? null;
    return {
      name,
      ...src,
      uncertain: !!src.uncertain,
      uncertainWhy: src.uncertainWhy ?? null,
      transport: url ? 'http' : 'stdio',
      command: e.command ? path.basename(String(e.command)) : null,
      urlOrigin: url ? urlOrigin(url) : null,
      envKeys: e.env && typeof e.env === 'object' ? Object.keys(e.env).sort() : [],
      headerKeys: e.headers && typeof e.headers === 'object' ? Object.keys(e.headers).sort() : [],
      disabled: e.disabled === true || e.enabled === false,
      hash: hash(JSON.stringify([e.command ?? null, Array.isArray(e.args) ? e.args : [], url])),
    };
  }
  function servers(data) {
    return data && typeof data.mcpServers === 'object' && data.mcpServers && !Array.isArray(data.mcpServers) ? Object.entries(data.mcpServers) : [];
  }

  function scanMcp() {
    const all = []; // { name, scope, agent, file, display, ...entry }
    const push = (name, e, src) => {
      const x = fromJson(name, e, { ...src, display: show(src.file, base) });
      if (x) all.push(x);
    };
    const cj = readJson(P.claudeJson);
    if (dir) {
      for (const [n, e] of servers(readJson(path.join(dir, '.mcp.json')))) push(n, e, { scope: 'project', agent: 'claude', file: path.join(dir, '.mcp.json'), origin: '.mcp.json', uncertain: false });
      const proj = cj?.projects && typeof cj.projects === 'object' ? cj.projects[dir] || cj.projects[projectDir] || cj.projects[path.resolve(projectDir)] : null;
      for (const [n, e] of servers(proj)) push(n, e, { scope: 'project', agent: 'claude', file: P.claudeJson, origin: '~/.claude.json (local scope)', uncertain: false });
      for (const [n, e] of servers(readJson(path.join(dir, '.agents', 'mcp_config.json'))))
        push(n, e, { scope: 'project', agent: 'antigravity', file: path.join(dir, '.agents', 'mcp_config.json'), origin: '.agents/mcp_config.json', uncertain: true, uncertainWhy: 'agy 1.5.25 did not list servers from .agents/mcp_config.json in a test (report, MCP)' });
    }
    for (const [n, e] of servers(cj)) push(n, e, { scope: 'global', agent: 'claude', file: P.claudeJson, origin: '~/.claude.json (user scope)', uncertain: false });
    for (const n of hermesMcpNames(hermesText)) {
      const e = hermesMcpEntry(hermesText, n);
      if (e) push(n, { command: e.command, args: e.args, url: e.url, enabled: e.enabled }, { scope: 'global', agent: 'hermes', file: P.hermesConfig, origin: '~/.hermes/config.yaml', uncertain: false });
    }
    for (const [n, e] of servers(readJson(P.agyMcp))) push(n, e, { scope: 'global', agent: 'antigravity', file: P.agyMcp, origin: '~/.gemini/config/mcp_config.json', uncertain: false });

    const rows = new Map();
    for (const x of all) {
      const key = `${x.scope}\0${x.name}`;
      if (!rows.has(key)) rows.set(key, { name: x.name, scope: x.scope, sources: [], agents: {} });
      rows.get(key).sources.push(x);
    }
    const list = [...rows.values()].sort((a, b) => (a.scope === b.scope ? a.name.localeCompare(b.name) : a.scope === 'project' ? -1 : 1));
    for (const row of list) {
      const globalRow = row.scope === 'project' ? rows.get(`global\0${row.name}`) : null;
      for (const id of CONTEXT_AGENTS) {
        const own = row.sources.find((s) => s.agent === id);
        const viaGlobal = globalRow?.sources.find((s) => s.agent === id);
        const s = own || viaGlobal;
        if (s) {
          row.agents[id] = cell(s.disabled ? 'warn' : 'sees', { source: s === own ? s.origin : `${s.origin} (global)`, path: s.file, kind: s.transport, reason: s.disabled ? 'disabled' : null, uncertain: s.uncertain, uncertainWhy: s.uncertainWhy || null });
        // (108: Hermes keeps MCP servers in one global file – a fact of its config format)
        } else if (id === 'hermes' && row.scope === 'project') row.agents[id] = cell('na', { reason: 'Hermes has MCP only globally (~/.hermes/config.yaml) – a project server would be visible in every project' });
        else row.agents[id] = cell('no', { reason: 'not in its MCP config' });
      }
      const hashes = new Set([...row.sources, ...(globalRow?.sources || [])].map((s) => s.hash));
      row.identical = hashes.size <= 1;
    }
    return list;
  }

  // ── divergences and proposals (words only – M3 does them) ────────────────────────────────────────────────────

  function findDivergences() {
    const div = (code, severity, message, o = {}) => {
      divergences.push({ code, severity, message, agents: o.agents || [], item: o.item || null, path: o.path || null, global: !!o.global, uncertain: !!o.uncertain });
      return divergences.length - 1;
    };
    const prop = (code, text, forDiv, o = {}) => proposals.push({ code, text, divergence: divergences[forDiv]?.code || null, agents: o.agents || [], item: o.item || null, global: !!o.global });
    const L = CONTEXT_LABELS;

    const ins = instructions.agents;
    if (dir) {
      const has = (n) => hasEntry(dir, n);
      const agentsFile = has('AGENTS.md') ? readFileInfo(path.join(dir, 'AGENTS.md'), gitRoot || dir) : null;
      const claudeFile = has('CLAUDE.md') ? readFileInfo(path.join(dir, 'CLAUDE.md'), gitRoot || dir) : null;
      const blind = CONTEXT_AGENTS.filter((id) => ins[id].state === 'no');
      const seeing = CONTEXT_AGENTS.filter((id) => ins[id].state !== 'no');
      if (blind.length && seeing.length) {
        const i = div('instructions-missing', 'warn', `${blind.map((id) => L[id]).join(', ')} ${blind.length > 1 ? 'see' : 'sees'} no project instructions (${blind.map((id) => ins[id].reason).join('; ')})`, { agents: blind });
        if (claudeFile && !agentsFile) prop('move-claude-to-agents', 'Move the content of CLAUDE.md to a new AGENTS.md and leave one line "@AGENTS.md" in CLAUDE.md (plus anything only for Claude): Hermes and agy read AGENTS.md, Claude imports it.', i, { agents: blind, item: 'AGENTS.md' });
        else if (agentsFile?.info.empty && claudeFile) prop('fill-agents-md', 'Fill AGENTS.md with the content of CLAUDE.md and leave "@AGENTS.md" in CLAUDE.md – agy reads only AGENTS.md.', i, { agents: blind, item: 'AGENTS.md' });
        else prop('add-agents-md', 'Write the shared project instructions to AGENTS.md (read by all three agents).', i, { agents: blind, item: 'AGENTS.md' });
      } else if (!seeing.length) div('instructions-none', 'info', 'No agent has project instructions here.', { agents: [...CONTEXT_AGENTS] });
      if (agentsFile?.info.empty) {
        const i = div('agents-md-empty', 'warn', `AGENTS.md is empty: ${claudeFile ? 'Claude reads CLAUDE.md and Hermes 0.23.5 skips the empty file and still reads CLAUDE.md, but agy gets nothing from it' : 'no agent gets anything from it'}. Once it has any text, Hermes reads ONLY AGENTS.md (CLAUDE.md drops out).`, { item: 'AGENTS.md', path: agentsFile.info.path, agents: ['antigravity', 'hermes'] });
        if (!divergences.some((d) => d.code === 'instructions-missing')) prop('fill-agents-md', 'Fill AGENTS.md (move the content of CLAUDE.md there and leave "@AGENTS.md" in CLAUDE.md) or delete it.', i, { item: 'AGENTS.md' });
      }
      const sameFile = agentsFile && claudeFile && (realOr(agentsFile.info.path) === realOr(claudeFile.info.path) || agentsFile.text.trim() === claudeFile.text.trim());
      if (agentsFile && !agentsFile.info.empty && claudeFile && !claudeFile.info.empty && !sameFile && !importsAgentsMd(claudeFile.text)) {
        const i = div('instructions-split', 'warn', 'CLAUDE.md and AGENTS.md both have text and CLAUDE.md does not import AGENTS.md: Claude reads only CLAUDE.md, Hermes and agy only AGENTS.md – the agents follow different instructions.', { agents: ['claude', 'hermes'], item: 'CLAUDE.md', uncertain: true });
        prop('import-agents-in-claude', 'Add the line "@AGENTS.md" at the top of CLAUDE.md (CLAUDE.md keeps only what is just for Claude) – or move what all agents need from CLAUDE.md to AGENTS.md.', i, { agents: ['claude'], item: 'CLAUDE.md' });
      }
      if (ins.hermes.type === '.hermes.md' && (has('AGENTS.md') || has('CLAUDE.md'))) div('hermes-md-override', 'info', '.hermes.md wins for Hermes: it ignores AGENTS.md and CLAUDE.md here.', { agents: ['hermes'], item: '.hermes.md' });
      for (const r of ins.antigravity.reads.filter((x) => x.bytes > AGY_FILE_LIMIT)) {
        const i = div('instructions-too-large', 'warn', `${r.display} is ${Math.round(r.bytes / 1024)} KB – agy cuts files over ${AGY_FILE_LIMIT / 1024} KB to a pointer.`, { agents: ['antigravity'], item: r.display, path: r.path });
        prop('shrink-instructions', `Split ${r.display} (e.g. into .agents/rules/*.md) to stay under ${AGY_FILE_LIMIT / 1024} KB a file.`, i, { agents: ['antigravity'], item: r.display });
      }
      for (const x of ins.hermes.ignored.filter((x) => /outside the project/.test(x.reason))) div('link-outside-project', 'warn', `${x.display} is a symlink to a file outside the project – Hermes skips it.`, { agents: ['hermes'], item: x.display, path: x.path });
    } else {
      const sh = instructions.shared;
      if (sh) {
        const unlinked = ['claude', 'antigravity'].filter((id) => !sh.linked?.[id]);
        if (unlinked.length) {
          const i = div('global-shared-unread', 'info', `~/.agents/AGENTS.md exists, but ${unlinked.map((id) => L[id]).join(' and ')} ${unlinked.length > 1 ? 'do' : 'does'} not read it (no agent reads it by itself – it has to be linked).`, { agents: unlinked, item: '~/.agents/AGENTS.md', global: true, uncertain: true });
          const how = { claude: 'as ~/.claude/rules/zeno-global.md for Claude', antigravity: 'as ~/.gemini/AGENTS.md (or a rule with front matter) for agy' };
          prop('link-global-instructions', `Link ~/.agents/AGENTS.md ${unlinked.map((id) => how[id]).join(' and ')}; Hermes has no place for global instructions.`, i, { agents: unlinked, global: true });
        } else if (sh.ruleStale) {
          const i = div('global-rule-stale', 'warn', `${show(sh.rule)} (agy's copy of ~/.agents/AGENTS.md) is out of date.`, { agents: ['antigravity'], item: '~/.agents/AGENTS.md', path: sh.rule, global: true });
          prop('link-global-instructions', `Generate ${show(sh.rule)} again from ~/.agents/AGENTS.md.`, i, { agents: ['antigravity'], global: true });
        }
      }
      const blind = ['claude', 'antigravity'].filter((id) => ins[id].state === 'no');
      const seeing = ['claude', 'antigravity'].filter((id) => ins[id].state !== 'no');
      if (blind.length && seeing.length) {
        const i = div('instructions-missing', 'warn', `${blind.map((id) => L[id]).join(', ')}: no global instructions, while ${seeing.map((id) => L[id]).join(', ')} has them.`, { agents: blind, global: true });
        prop('shared-global-instructions', 'Keep global instructions in ~/.agents/AGENTS.md and let Claude (an import in ~/.claude/CLAUDE.md or a link in ~/.claude/rules) and agy (~/.gemini/AGENTS.md) read them.', i, { agents: blind, global: true });
      }
    }

    // skills and MCP: rows of the scanned layer only (project rows in a project scan)
    const layer = dir ? 'project' : 'global';
    for (const row of skills.filter((r) => r.scope === layer)) {
      const g = layer === 'global';
      const st = (id) => row.agents[id].state;
      const seeing = CONTEXT_AGENTS.filter((id) => st(id) === 'sees');
      const missing = CONTEXT_AGENTS.filter((id) => st(id) === 'no');
      for (const s of row.sources.filter((s) => s.kind === 'broken-link' || s.kind === 'link-loop')) div('skill-broken-link', 'warn', `skill ${row.name}: ${s.display} is a ${s.kind === 'link-loop' ? 'symlink loop' : 'broken symlink'}.`, { item: row.name, path: s.path, global: g });
      if (st('hermes') === 'warn' && /trust/.test(row.agents.hermes.reason || '')) {
        const i = div('skill-untrusted', 'warn', `skill ${row.name}: Hermes skips project skills until the project is trusted.`, { agents: ['hermes'], item: row.name, global: g });
        if (!proposals.some((p) => p.code === 'hermes-trust')) prop('hermes-trust', `Run "hermes skills trust ${gitRoot}" (domek.sh will ask first – it lets this repo's skills into Hermes).`, i, { agents: ['hermes'] });
      }
      const invalid = row.sources.find((s) => s.agents.includes('antigravity') && s.hash && !s.agyValid);
      if (invalid) {
        const i = div('skill-invalid-agy', 'warn', `skill ${row.name}: agy drops it (${invalid.problems.join(', ')}).`, { agents: ['antigravity'], item: row.name, path: invalid.path, global: g });
        prop('fix-skill-front-matter', `Set "name: ${invalid.folder}" and a non-empty "description" in the front matter of ${invalid.display}/SKILL.md.`, i, { agents: ['antigravity'], item: row.name, global: g });
      }
      if (missing.length && seeing.length && row.sources.every((s) => s.bundled)) {
        div('skill-builtin', 'info', `skill ${row.name}: bundled with Hermes (not shared).`, { agents: missing, item: row.name, global: g });
      } else if (missing.length && seeing.length) {
        const i = div('skill-missing', 'warn', `skill ${row.name}: ${seeing.map((id) => L[id]).join(', ')} ${seeing.length > 1 ? 'see' : 'sees'} it, ${missing.map((id) => L[id]).join(', ')} not.`, { agents: missing, item: row.name, global: g, uncertain: seeing.some((id) => row.agents[id].uncertain) });
        const inClaude = row.sources.find((s) => s.origin === '.claude/skills' && s.kind === 'dir');
        const inAgents = row.sources.find((s) => /\.agents\/skills$/.test(s.origin));
        if (row.name === SKILL_NAME) prop('install-zenobot-skill', `Install the domek skill for ${missing.map((id) => L[id]).join(', ')}: domek skill install --agent ${missing.length > 1 ? 'all' : missing[0]}.`, i, { agents: missing, item: row.name, global: g });
        else if (!g && inClaude && !inAgents) prop('move-skill-to-agents', `Move .claude/skills/${inClaude.folder} to .agents/skills/${inClaude.folder} and leave a symlink in .claude/skills (Claude keeps it, Hermes and agy get it).`, i, { agents: missing, item: row.name });
        else if (!g && inAgents && missing.includes('claude')) prop('link-skill-for-claude', `Create the symlink .claude/skills/${inAgents.folder} → ../../.agents/skills/${inAgents.folder}.`, i, { agents: ['claude'], item: row.name });
        else if (g) {
          const shared = path.join(P.agentsHome, 'skills');
          const fixes = missing.map((id) => ({ claude: `link it into ~/.claude/skills`, hermes: `add ~/.agents/skills to Hermes skills.external_dirs`, antigravity: `add ~/.agents/skills to ~/.gemini/config/skills.json` })[id]);
          prop('share-global-skill', `Keep ${row.name} in ${show(shared)} and ${fixes.join(', ')}.`, i, { agents: missing, item: row.name, global: true });
        } else if (missing.includes('antigravity') || missing.includes('hermes')) prop('move-skill-to-agents', `Put ${row.name} in .agents/skills/ (read by Hermes and agy) and link it for Claude.`, i, { agents: missing, item: row.name });
      }
      if (!row.identical) {
        const i = div('skill-copies-differ', 'warn', `skill ${row.name}: copies with different content (${row.sources.map((s) => s.display).join(', ')}).`, { item: row.name, global: g });
        prop('compare-skill', `Compare the copies of ${row.name} and keep one source (the others as symlinks).`, i, { item: row.name, global: g });
      }
      const imported = row.sources.find((s) => s.importedCopy);
      if (imported) {
        const i = div('skill-imported-copy', 'info', `skill ${row.name}: ${imported.display} is a one-off copy made by "hermes migrate claude-code" – it will not follow changes.`, { agents: ['hermes'], item: row.name, global: g });
        prop('replace-imported-copy', `Replace the Hermes copy of ${row.name} with the shared ~/.agents/skills (skills.external_dirs).`, i, { agents: ['hermes'], item: row.name, global: g });
      }
    }
    for (const row of mcp.filter((r) => r.scope === layer)) {
      const g = layer === 'global';
      const st = (id) => row.agents[id].state;
      const seeing = CONTEXT_AGENTS.filter((id) => st(id) === 'sees' || st(id) === 'warn');
      const missing = CONTEXT_AGENTS.filter((id) => st(id) === 'no');
      if (missing.length && seeing.length) {
        const i = div('mcp-missing', 'warn', `MCP ${row.name}: ${seeing.map((id) => L[id]).join(', ')} ${seeing.length > 1 ? 'have' : 'has'} it, ${missing.map((id) => L[id]).join(', ')} not.`, { agents: missing, item: row.name, global: g, uncertain: seeing.some((id) => row.agents[id].uncertain) });
        const how = {
          claude: g ? 'claude mcp add-json --scope user' : 'an entry in .mcp.json',
          hermes: 'hermes mcp add (global – visible in every project)',
          antigravity: g ? 'agy mcp add' : 'a generated .agents/mcp_config.json (not confirmed that agy reads it) or agy mcp add (global)',
        };
        prop('add-mcp', `Add ${row.name} for ${missing.map((id) => `${L[id]} via ${how[id]}`).join('; ')}.`, i, { agents: missing, item: row.name, global: g });
      }
      if (!g && st('hermes') === 'na' && seeing.length) div('mcp-hermes-global-only', 'info', `MCP ${row.name}: Hermes has no project MCP – it would have to be added globally (decision 3 in the 070 report).`, { agents: ['hermes'], item: row.name });
      if (!row.identical) {
        const i = div('mcp-different', 'warn', `MCP ${row.name}: the entries differ between agents (command, arguments or URL).`, { item: row.name, global: g });
        prop('compare-mcp', `Compare the entries of ${row.name} and pick one – nothing is overwritten without asking.`, i, { item: row.name, global: g });
      }
      for (const id of CONTEXT_AGENTS.filter((id) => st(id) === 'warn')) div('mcp-disabled', 'info', `MCP ${row.name}: disabled in ${L[id]}.`, { agents: [id], item: row.name, global: g });
    }
  }
}

/**
 * the app's Context screen (serve's api.contextStatus, the desktop's ccs:contextStatus). dir = a registered
 * project (the callers check that), null = the global layer. Nothing from the page but the folder: home and env are
 * this process's own. → { ok: true, context } | { ok: false, error }
 */
export function contextApi(dir) {
  try {
    if (dir != null && typeof dir !== 'string') return { ok: false, error: 'expected a project folder or null' };
    return { ok: true, context: dir == null ? scanContext({ global: true }) : scanContext({ projectDir: dir }) };
  } catch (e) {
    return { ok: false, error: e?.message || String(e) };
  }
}

// ── the CLI table ────────────────────────────────────────────────────────────────────────────────────────────────

const MARK = { sees: '✓', warn: '⚠', no: '✗', na: '–' };
const mark = (c) => `${MARK[c.state] || '?'}${c.uncertain ? '?' : ' '}`;
/** `domek context status` as text: instructions, skills and MCP per agent, divergences, proposals. */
export function formatContext(r, applyCodes = null) {
  const out = [];
  const head = (s) => out.push('', s);
  // (108: the CLI table's column names – the short names of the agents' own config files)
  const cols = CONTEXT_AGENTS.map((id) => (id === 'antigravity' ? 'agy' : id === 'claude' ? 'Claude' : 'Hermes').padEnd(8)).join('');
  out.push(r.scope === 'global' ? `Context – global (${r.home})` : `Context – ${r.dir}${r.gitRoot ? (r.gitRoot === r.dir ? '' : `  (git root: ${r.gitRoot})`) : '  (not a git repository)'}`);
  const ins = r.instructions;
  head(r.scope === 'global' ? 'Global instructions' : 'Instructions');
  for (const id of CONTEXT_AGENTS) {
    const a = ins.agents[id];
    const what = a.reads.filter((x) => !x.empty).map((x) => `${x.display}${x.via === 'import' ? ' (import)' : x.via === 'link' ? ' (link)' : ''}`).join(', ');
    out.push(`  ${CONTEXT_LABELS[id].padEnd(12)} ${mark(a)} ${what || a.reason || ''}${a.state === 'warn' && a.reason ? ` – ${a.reason}` : ''}`);
    for (const x of a.ignored) out.push(`  ${''.padEnd(12)}    not read: ${x.display} – ${x.reason}`);
  }
  if (r.scope === 'project') {
    const g = ins.global.agents;
    out.push(`  global: Claude ${mark(g.claude)} Hermes ${mark(g.hermes)} agy ${mark(g.antigravity)}  (domek context status --global)`);
  }
  const table = (title, rows, extra) => {
    const shown = rows.filter((x) => x.scope === r.scope);
    const other = rows.length - shown.length;
    head(`${title} (${shown.length})${other ? ` – plus ${other} global (--global)` : ''}`);
    if (!shown.length) return out.push('  none');
    const w = Math.min(32, Math.max(8, ...shown.map((x) => x.name.length)) + 2);
    out.push(`  ${''.padEnd(w)}${cols}source`);
    for (const x of shown) out.push(`  ${x.name.slice(0, w - 2).padEnd(w)}${CONTEXT_AGENTS.map((id) => mark(x.agents[id]).padEnd(8)).join('')}${extra(x)}`);
  };
  table('Skills', r.skills, (x) => [...new Set(x.sources.map((s) => `${s.origin}${s.kind === 'link' ? ' (link)' : ''}`))].join(', '));
  table('MCP servers', r.mcp, (x) => [...new Set(x.sources.map((s) => s.origin))].join(', '));
  const divs = r.divergences.filter((d) => d.global === (r.scope === 'global'));
  const builtin = divs.filter((d) => d.code === 'skill-builtin');
  head(`Divergences (${divs.length - builtin.length})`);
  if (divs.length === builtin.length) out.push('  none – the agents see the same things');
  for (const d of divs.filter((d) => d.code !== 'skill-builtin')) out.push(`  ${d.severity === 'warn' ? '⚠' : 'i'} ${d.message}${d.uncertain ? ' (not confirmed)' : ''}`);
  if (builtin.length) out.push(`  i ${builtin.length} skills bundled with Hermes – only Hermes has them (${builtin.slice(0, 4).map((d) => d.item).join(', ')}${builtin.length > 4 ? ', …' : ''})`);
  const props = r.proposals.filter((p) => p.global === (r.scope === 'global'));
  if (props.length) {
    head('Possible fixes (nothing was changed – preview one with the command below it, apply with --yes)');
    for (const p of props) out.push(`  • ${p.text}`, applyCodes && !applyCodes.includes(p.code) ? '    (by hand – domek.sh has no Apply for this one)' : `    domek context apply${r.scope === 'global' ? ' --global' : ''} ${p.code}${p.item ? ` --item ${/\s/.test(p.item) ? JSON.stringify(p.item) : p.item}` : ''}`);
  }
  if (r.warnings.length) {
    head(`Warnings (${r.warnings.length})`);
    for (const w of r.warnings) out.push(`  ! ${w.message}`);
  }
  out.push('', 'Legend: ✓ sees  ⚠ divergence / needs trust  ✗ does not see  – not applicable  ? not confirmed');
  return out.join('\n');
}
