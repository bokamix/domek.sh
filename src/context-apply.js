// Apply in a project – the proposals of the context scan (src/context.js) as changes the user previews and
// applies by a click, with a copy before every write and an Undo (variant A, decision 2026-12-05: AGENTS.md,
// .agents/skills, .mcp.json; nothing is overwritten).
// - The server works everything out from a FRESH scan: code + item from the client only pick one of its (project)
//   proposals – an item never becomes a path. No proposal any more = 'unchanged' (a second Apply does nothing).
// - Every write: the target's real parent folder must be inside the project, the target is lstat-ed (a symlink is
//   never written through), new files are created with 'wx'.
// - Copies: project files go to ~/.domek/backup/projects/<hash of the project>/context-<time>/ with manifest.json
//   describing what was done (075 e2: before, they were in <project>/.domek/backup – a planted manifest there made
//   Undo run `claude mcp add-json --scope user`; old records in the project are ignored). Files of an agent changed
//   by its own CLI (Hermes' config.yaml, agy's mcp_config.json) are copied to ~/.domek/backup/ by backupFile, as in M0.
// - Undo: only the last change that is not undone, only while every touched file is still as Apply left it. Each
//   path in the manifest is still checked like a write, and copies are read only through real paths inside the folder.
// - The CLIs of the agents (hermes skills trust, agy mcp add) run only on Apply with confirm: true – never in a preview.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { scanContext, contextApi, importsAgentsMd, frontMatter, contextPaths, yamlList } from './context.js';
import { hermesMcpEntry } from './agent-mcp.js';
import { backupFile } from './skill.js';
import { homeDir, commandExists, splitCommand } from './registry.js';
import { defaultHermesCommand, defaultAntigravityCommand } from './config.js';
import { globalSpace, GLOBAL_HANDLERS, VERIFY_GLOBAL, claudeMcpEntry, claudeMcpArgvs, sameStdio, planCompareSkill } from './context-global.js';

/** Proposal codes with an Apply in a project (the others stay as text). */
export const APPLY_CODES = ['move-claude-to-agents', 'fill-agents-md', 'import-agents-in-claude', 'add-agents-md', 'move-skill-to-agents', 'link-skill-for-claude', 'fix-skill-front-matter', 'compare-skill', 'hermes-trust', 'add-mcp', 'compare-mcp'];
/** proposal codes with an Apply in the global layer (every one needs confirm: it changes every project). */
export const GLOBAL_APPLY_CODES = ['link-global-instructions', 'shared-global-instructions', 'share-global-skill', 'replace-imported-copy', 'compare-skill', 'install-zenobot-skill', 'add-mcp', 'compare-mcp'];
const ID_RE = /^context-[\w-]+$/;
const MAX_IMPORT_DEPTH = 4;

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex').slice(0, 16);
const isInside = (p, root) => p === root || p.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
const lstatOr = (p) => {
  try {
    return fs.lstatSync(p);
  } catch {
    return null;
  }
};
const readText = (p) => {
  try {
    return fs.readFileSync(p, 'utf8');
  } catch {
    return null;
  }
};
const fileHash = (p) => {
  try {
    return sha(fs.readFileSync(p));
  } catch {
    return null;
  }
};
const listDir = (d) => {
  try {
    return fs.readdirSync(d);
  } catch {
    return [];
  }
};
/** A folder's content (paths, file bytes, link targets) as one hash – Undo of a copied skill folder checks it. */
function treeHash(d) {
  const h = crypto.createHash('sha256');
  if (lstatOr(d)?.isFile()) return sha(fs.readFileSync(d)); // a linked file copied (no symlinks possible)
  const walk = (p, r) => {
    for (const n of listDir(p).sort()) {
      const q = path.join(p, n);
      const st = lstatOr(q);
      if (!st) continue;
      const k = path.join(r, n);
      if (st.isSymbolicLink()) h.update(`l\0${k}\0${fs.readlinkSync(q)}\0`);
      else if (st.isDirectory()) {
        h.update(`d\0${k}\0`);
        walk(q, k);
      } else h.update(`f\0${k}\0`).update(fs.readFileSync(q));
    }
  };
  walk(d, '');
  return h.digest('hex').slice(0, 16);
}
const safeName = (n) => typeof n === 'string' && n !== '' && n !== '.' && n !== '..' && !/[/\\\0]/.test(n);

/** A path to write inside the project: its nearest existing folder must really be inside `root`. → abs or throws. */
function guard(root, p) {
  const abs = path.resolve(root, p);
  if (!isInside(abs, root)) throw new Error(`outside the project: ${p}`);
  let cur = path.dirname(abs);
  while (!fs.existsSync(cur)) {
    const up = path.dirname(cur);
    if (up === cur) break;
    cur = up;
  }
  let real;
  try {
    real = fs.realpathSync(cur);
  } catch {
    throw new Error(`cannot resolve ${cur}`);
  }
  if (!isInside(real, root)) throw new Error(`outside the project (through a symlink): ${path.relative(root, abs)}`);
  return abs;
}
const rel = (root, p) => path.relative(root, p) || '.';

// ── a small line diff (preview) ───────────────────────────────────────────────────────────────────────────────────

/** Unified-like diff of two texts: lines "+ ", "- ", "  " with 2 lines of context; "…" between hunks. */
export function lineDiff(a, b, ctx = 2) {
  const A = a == null ? [] : String(a).replace(/\n$/, '').split('\n');
  const B = String(b ?? '').replace(/\n$/, '').split('\n');
  if (a == null || a === '') return B.map((l) => `+ ${l}`).join('\n');
  const ops = [];
  if (A.length * B.length > 4_000_000) {
    for (const l of A) ops.push(['-', l]);
    for (const l of B) ops.push(['+', l]);
  } else {
    const n = A.length;
    const m = B.length;
    const L = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i][j] = A[i] === B[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (A[i] === B[j]) ops.push([' ', A[i++]]), j++;
      else if (L[i + 1][j] >= L[i][j + 1]) ops.push(['-', A[i++]]);
      else ops.push(['+', B[j++]]);
    }
    while (i < n) ops.push(['-', A[i++]]);
    while (j < m) ops.push(['+', B[j++]]);
  }
  const keep = ops.map((o, k) => o[0] !== ' ' || ops.slice(Math.max(0, k - ctx), k + ctx + 1).some((x) => x[0] !== ' '));
  const out = [];
  let skipped = false;
  ops.forEach((o, k) => {
    if (keep[k]) {
      if (skipped) out.push('…');
      skipped = false;
      out.push(`${o[0]} ${o[1]}`);
    } else skipped = true;
  });
  if (skipped) out.push('…');
  return out.join('\n');
}

// ── backups and the manifest ──────────────────────────────────────────────────────────────────────────────────────

/**
 * Where a change may write and where its copies go: the project (M3) or the user's agent folders (M4, see
 * src/context-global.js). base = what the paths in a manifest are relative to.
 */
export function projectSpace(root) {
  // the manifest and the copies live in ~/.domek/backup/projects/<hash of the project>/ – never in the
  // project, where anything that writes files (a cloned repo, an agent) could plant a "change" for Undo to "revert"
  const trusted = projectBackupDir(root);
  return { global: false, base: root, label: 'the project', guard: (p) => guard(root, p), rel: (p) => rel(root, p), backupRead: trusted, backupNew: () => trusted };
}
/** Where Apply in a project keeps its records (the folder name never matches ID_RE, so the global list skips it). */
export function projectBackupDir(root) {
  return path.join(homeDir(), 'backup', 'projects', crypto.createHash('sha256').update(root).digest('hex').slice(0, 24));
}
const spaceOf = (dir) => (dir === null ? globalSpace() : projectSpace(fs.realpathSync(dir)));
function newBackupDir(sp) {
  const base = sp.backupNew();
  fs.mkdirSync(base, { recursive: true, mode: 0o700 });
  const stamp = `context-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  let id = stamp;
  for (let k = 2; fs.existsSync(path.join(base, id)); k++) id = `${stamp}-${k}`;
  fs.mkdirSync(path.join(base, id, 'files'), { recursive: true, mode: 0o700 });
  return { id, dir: path.join(base, id) };
}
function readManifest(sp, id) {
  if (typeof id !== 'string' || !ID_RE.test(id)) return null;
  try {
    const m = JSON.parse(fs.readFileSync(path.join(sp.backupRead, id, 'manifest.json'), 'utf8'));
    return m && typeof m === 'object' && Array.isArray(m.ops) ? { ...m, id } : null;
  } catch {
    return null;
  }
}
const writeManifest = (dir, m) => fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(m, null, 2) + '\n', { mode: 0o600 });

/** The newest change of the Context screen in this project (null = the global layer) that is not undone → { id, code, item, title, at } | null. */
export function lastChange(dir) {
  let sp;
  try {
    sp = spaceOf(dir);
  } catch {
    return null;
  }
  const ids = listDir(sp.backupRead).filter((n) => ID_RE.test(n)).sort().reverse();
  for (const id of ids) {
    const m = readManifest(sp, id);
    if (!m || m.failed || !!m.global !== sp.global) continue; // a project at $HOME: its .domek may be ~/.domek
    if (m.undone) return null; // the newest one is undone: older ones are not offered (only the last change)
    return { id, code: m.code, item: m.item ?? null, title: m.title || m.code, at: m.at || null, shared: m.ops.some((o) => o && (o.t === 'external' || o.t === 'cli')) };
  }
  return null;
}

// ── the plans (one per proposal code) ─────────────────────────────────────────────────────────────────────────────

/**
 * A plan: { code, item, title, summary, files: [{ display, kind, diff?, list? }], commands: [string], warnings: [string],
 * blocked: string|null, needsConfirm, choices?, choice?, hash } and, internal only, ops (what apply does).
 */
function newPlan(code, item, title) {
  return { code, item: item ?? null, title, summary: '', files: [], commands: [], warnings: [], blocked: null, needsConfirm: false, ops: [] };
}

/** Lines of CLAUDE.md → { shared, claudeOnly, warnings }: whole-line @imports inside the project are expanded. */
function splitClaudeMd(root, text) {
  const warnings = [];
  const claudeOnly = [];
  const expand = (t, from, depth, seen) => {
    const out = [];
    let fence = false;
    let only = false;
    for (const line of t.split('\n')) {
      if (/^\s*(```|~~~)/.test(line)) fence = !fence;
      if (!fence && /^\s*<!--\s*claude-only\s*-->\s*$/i.test(line)) {
        only = true;
        continue;
      }
      if (!fence && /^\s*<!--\s*\/\s*claude-only\s*-->\s*$/i.test(line)) {
        only = false;
        continue;
      }
      if (only) {
        if (depth === 0) claudeOnly.push(line);
        continue;
      }
      const m = !fence && /^\s*@(\S+)\s*$/.exec(line);
      if (m) {
        const ref = m[1];
        if (/^(\.\/)?AGENTS\.md$/.test(ref)) continue; // the new CLAUDE.md imports it anyway
        const target = ref.startsWith('~') || path.isAbsolute(ref) ? null : path.resolve(from, ref);
        const st = target && isInside(target, root) ? lstatOr(target) : null;
        let real = null;
        try {
          real = st ? fs.realpathSync(target) : null;
        } catch {}
        if (real && isInside(real, root) && fs.statSync(real).isFile() && depth < MAX_IMPORT_DEPTH && !seen.has(real)) {
          const inner = readText(real) ?? '';
          warnings.push(`@${ref} is copied into AGENTS.md (Hermes and agy do not follow @imports) – later changes of ${rel(root, real)} will not reach AGENTS.md.`);
          out.push(...expand(inner.replace(/\n$/, ''), path.dirname(real), depth + 1, new Set([...seen, real])));
        } else {
          if (depth === 0) claudeOnly.push(line);
          warnings.push(`@${ref} stays in CLAUDE.md only (${!target ? 'outside the project – private content does not go into a file of the repo' : !st ? 'not found' : 'outside the project or too deep'}).`);
        }
        continue;
      }
      out.push(line);
    }
    return out;
  };
  const shared = expand(text.replace(/^﻿/, ''), root, 0, new Set());
  if (claudeOnly.length) warnings.push('Kept only in CLAUDE.md: what is between <!-- claude-only --> and <!-- /claude-only -->, and the imports above.');
  return { shared: shared.join('\n').replace(/\s+$/, '') + '\n', claudeOnly, warnings };
}

function planInstructions(ctx, plan) {
  const { root, code } = ctx;
  const claudeP = path.join(root, 'CLAUDE.md');
  const agentsP = path.join(root, 'AGENTS.md');
  const st = lstatOr(claudeP);
  if (!st) return (plan.blocked = 'There is no CLAUDE.md in the project folder.');
  if (st.isSymbolicLink() || !st.isFile()) return (plan.blocked = 'CLAUDE.md is a symlink or not a file – domek.sh does not change it; do it by hand.');
  const other = listDir(root).find((n) => n.toLowerCase() === 'agents.md' && n !== 'AGENTS.md');
  if (other) return (plan.blocked = `There is "${other}" (other letter case) – rename it to AGENTS.md first.`);
  const text = readText(claudeP) ?? '';
  if (code === 'import-agents-in-claude') {
    if (importsAgentsMd(text)) return 'unchanged';
    const bom = text.startsWith('﻿') ? '﻿' : '';
    const after = `${bom}@AGENTS.md\n\n${text.slice(bom.length)}`;
    plan.summary = 'Adds the line "@AGENTS.md" at the top of CLAUDE.md, so Claude reads AGENTS.md too. The rest of CLAUDE.md stays (it is then only for Claude – remove what AGENTS.md already says).';
    plan.files.push({ display: 'CLAUDE.md', kind: 'modify', diff: lineDiff(text, after) });
    plan.ops.push({ t: 'write', path: claudeP, text: after, expectHash: sha(text) });
    return;
  }
  const ast = lstatOr(agentsP);
  if (code === 'move-claude-to-agents' && ast) return (plan.blocked = 'AGENTS.md already exists – nothing is overwritten.');
  if (code === 'fill-agents-md') {
    if (!ast) return (plan.blocked = 'There is no AGENTS.md.');
    if (ast.isSymbolicLink() || !ast.isFile()) return (plan.blocked = 'AGENTS.md is a symlink or not a file – domek.sh does not change it.');
    if ((readText(agentsP) ?? '').trim()) return (plan.blocked = 'AGENTS.md is not empty any more – nothing is overwritten.');
  }
  const { shared, claudeOnly, warnings } = splitClaudeMd(root, text);
  if (!shared.trim()) return (plan.blocked = 'CLAUDE.md has nothing to move to AGENTS.md.');
  const newClaude = `@AGENTS.md\n${claudeOnly.length ? `\n${claudeOnly.join('\n').replace(/\s+$/, '')}\n` : ''}`;
  plan.summary = 'The content of CLAUDE.md goes to AGENTS.md (read by Claude through the import, by Hermes and agy natively); CLAUDE.md keeps the line "@AGENTS.md" and what is marked only for Claude. Commit both files yourself.';
  plan.files.push({ display: 'AGENTS.md', kind: ast ? 'modify' : 'create', diff: lineDiff(ast ? readText(agentsP) : null, shared) });
  plan.files.push({ display: 'CLAUDE.md', kind: 'modify', diff: lineDiff(text, newClaude) });
  plan.warnings.push(...warnings);
  plan.ops.push(ast ? { t: 'write', path: agentsP, text: shared, expectHash: fileHash(agentsP) } : { t: 'write', path: agentsP, text: shared, create: true });
  plan.ops.push({ t: 'write', path: claudeP, text: newClaude, expectHash: sha(text) });
}

/** add-agents-md – only a rename of the one instruction file that has text (GEMINI.md / .hermes.md); never an
 * empty or partial AGENTS.md (with any text in it Hermes reads ONLY AGENTS.md and drops CLAUDE.md). */
function planAddAgentsMd(ctx, plan) {
  const { root } = ctx;
  const agentsP = path.join(root, 'AGENTS.md');
  if (listDir(root).some((n) => n.toLowerCase() === 'agents.md')) return (plan.blocked = 'There is already an AGENTS.md – nothing is overwritten.');
  const cands = ['GEMINI.md', '.hermes.md', 'HERMES.md'].filter((n) => {
    const st = lstatOr(path.join(root, n));
    return st?.isFile() && !st.isSymbolicLink() && (readText(path.join(root, n)) || '').trim();
  });
  if (cands.length !== 1) return (plan.blocked = cands.length ? `Both ${cands.join(' and ')} have text – merge them into AGENTS.md by hand.` : 'There is no single instruction file domek.sh could turn into AGENTS.md – write AGENTS.md by hand (an empty AGENTS.md is worse than none: Hermes would stop reading CLAUDE.md).');
  const n = cands[0];
  plan.summary = `Renames ${n} to AGENTS.md (the text stays as it is): Claude, Hermes and agy all read AGENTS.md natively. Commit it yourself.`;
  plan.files.push({ display: `${n} → AGENTS.md`, kind: 'move', list: ['the same text, a new name'] });
  if (n === 'GEMINI.md') plan.warnings.push('Gemini CLI (not agy) reads GEMINI.md by default – if you use it here too, set its contextFileName to AGENTS.md.');
  plan.ops.push({ t: 'move', from: path.join(root, n), to: agentsP, file: true });
}

/** Files of a folder (relative, up to `max`) for the preview of a move. */
function filesOf(d, max = 40) {
  const out = [];
  const walk = (p, r) => {
    for (const n of listDir(p).sort()) {
      if (out.length >= max) return;
      const q = path.join(p, n);
      const st = lstatOr(q);
      if (st?.isDirectory()) walk(q, path.join(r, n));
      else out.push(path.join(r, n));
    }
  };
  walk(d, '');
  return out;
}

function planSkill(ctx, plan) {
  const { root, code, prop } = ctx;
  const name = prop.item;
  if (!safeName(name)) return (plan.blocked = 'Not a plain skill folder name.');
  const claudeP = path.join(root, '.claude', 'skills', name);
  const agentsP = path.join(root, '.agents', 'skills', name);
  const target = path.relative(path.dirname(claudeP), agentsP);
  const winNote = 'On Windows (or a git without core.symlinks) the link becomes a small text file – there the skill folder would have to be copied.';
  if (code === 'move-skill-to-agents') {
    const st = lstatOr(claudeP);
    // already done (the scan still proposes it where Hermes cannot see project skills: no git, a subfolder of a repo)
    if (st?.isSymbolicLink() && lstatOr(agentsP)?.isDirectory()) {
      try {
        if (fs.realpathSync(claudeP) === fs.realpathSync(agentsP)) return 'unchanged';
      } catch {}
    }
    if (!st || st.isSymbolicLink() || !st.isDirectory()) return (plan.blocked = `Only a folder in .claude/skills/ can be moved – ${name} is not one here; do it by hand.`);
    if (lstatOr(agentsP)) return (plan.blocked = `.agents/skills/${name} already exists – compare the two by hand; nothing is overwritten.`);
    const files = filesOf(claudeP);
    plan.summary = `Moves the skill to .agents/skills/${name} (read by Hermes and agy) and leaves a symlink in .claude/skills for Claude. Git sees the files as moved – commit it yourself.`;
    plan.files.push({ display: `.claude/skills/${name}/ → .agents/skills/${name}/`, kind: 'move', list: files });
    plan.files.push({ display: `.claude/skills/${name}`, kind: 'link', list: [`→ ${target}`] });
    plan.warnings.push(winNote);
    plan.ops.push({ t: 'move', from: claudeP, to: agentsP });
    plan.ops.push({ t: 'link', path: claudeP, target });
    return;
  }
  // link-skill-for-claude
  const st = lstatOr(agentsP);
  if (!st || st.isSymbolicLink() || !st.isDirectory()) return (plan.blocked = `There is no folder .agents/skills/${name} in this project folder (it may be at the repository root) – link it by hand.`);
  if (lstatOr(claudeP)) return (plan.blocked = `.claude/skills/${name} already exists – nothing is overwritten.`);
  plan.summary = `Creates the symlink .claude/skills/${name} → ${target}, so Claude sees the shared skill.`;
  plan.files.push({ display: `.claude/skills/${name}`, kind: 'link', list: [`→ ${target}`] });
  plan.warnings.push(winNote);
  plan.ops.push({ t: 'link', path: claudeP, target });
}

const yamlStr = (s) => (/^[\w][\w .,()/+-]*$/.test(s) && !/:\s|\s#/.test(s) ? s : JSON.stringify(s));
function describeFrom(body, folder) {
  let fence = false;
  for (const l of body.split('\n')) {
    if (/^\s*(```|~~~)/.test(l)) {
      fence = !fence;
      continue;
    }
    const t = l.replace(/^\s*#+\s*/, '').trim();
    if (!fence && t && !/^---/.test(t)) return t.length > 200 ? t.slice(0, 197) + '…' : t;
  }
  return `Skill ${folder}`;
}
/** SKILL.md with name = folder and a description (only the front matter lines change). */
export function fixFrontMatter(text, folder) {
  const bom = text.startsWith('﻿') ? '﻿' : '';
  const t = text.slice(bom.length);
  const fm = frontMatter(t);
  if (!fm.has) return `${bom}---\nname: ${yamlStr(folder)}\ndescription: ${yamlStr(describeFrom(t, folder))}\n---\n\n${t}`;
  const first = t.indexOf('\n') + 1;
  const end = t.indexOf('\n---', 3);
  const head = t.slice(first, end).split('\n');
  const body = t.slice(end + 4);
  const top = (k) => head.findIndex((l) => new RegExp(`^${k}\\s*:`).test(l));
  const nameAt = top('name');
  if (fm.name !== folder) {
    if (nameAt >= 0) head[nameAt] = `name: ${yamlStr(folder)}`;
    else head.unshift(`name: ${yamlStr(folder)}`);
  }
  if (!fm.description) {
    const line = `description: ${yamlStr(describeFrom(body, folder))}`;
    const at = top('description');
    if (at >= 0) {
      // an empty block (">" / "|" without indented lines) or an empty value: replace the line and its blank lines
      let k = at + 1;
      while (k < head.length && /^\s*$/.test(head[k])) k++;
      head.splice(at, k - at, line);
    } else head.splice(top('name') + 1, 0, line);
  }
  return `${bom}${t.slice(0, first)}${head.join('\n')}${t.slice(end)}`;
}

function planFrontMatter(ctx, plan) {
  const { root, scan, prop } = ctx;
  const row = scan.skills.find((r) => r.scope === 'project' && r.name === prop.item);
  const src = row?.sources.find((s) => s.agents.includes('antigravity') && s.hash && !s.agyValid);
  if (!src) return 'unchanged';
  let real;
  try {
    real = fs.realpathSync(path.join(src.path, 'SKILL.md'));
  } catch {
    return (plan.blocked = 'SKILL.md cannot be read.');
  }
  if (!isInside(real, root)) return (plan.blocked = `${src.display}/SKILL.md is outside the project (a symlink) – fix it where it lives.`);
  const text = readText(real) ?? '';
  const after = fixFrontMatter(text, src.folder);
  if (after === text) return 'unchanged';
  plan.summary = `Sets "name: ${src.folder}" (= the folder) and a description in the front matter – agy drops a skill without them. Only the front matter lines change.`;
  plan.files.push({ display: `${rel(root, real)}`, kind: 'modify', diff: lineDiff(text, after) });
  plan.ops.push({ t: 'write', path: real, text: after, expectHash: sha(text) });
}

function planTrust(ctx, plan) {
  const { scan } = ctx;
  if (scan.hermes.trusted) return 'unchanged';
  if (!scan.gitRoot) return (plan.blocked = 'Not a git repository – Hermes trusts only repositories.');
  const command = defaultHermesCommand();
  const [first, ...pre] = splitCommand(command);
  if (!commandExists(command)) return (plan.blocked = `"${first}" is not installed here (Settings → Agents).`);
  plan.summary = `Runs "hermes skills trust" for this repository, so Hermes loads its skills (.agents/skills, .hermes/skills). Do it only for a repository you trust: its skills are instructions for the agent.`;
  plan.commands.push(`${first} skills trust ${scan.gitRoot}`);
  plan.files.push({ display: '~/.hermes/config.yaml', kind: 'modify', list: ['skills.trusted_project_dirs (written by Hermes itself; a copy goes to ~/.domek/backup)'] });
  plan.needsConfirm = true;
  plan.ops.push({ t: 'cmd', which: 'hermes-config', argv: [first.replace(/^~(?=\/)/, process.env.HOME || ''), ...pre, 'skills', 'trust', scan.gitRoot], input: 'y\n', verify: 'hermes-trust' });
}

/** The JSON entries of a server, raw (with env values – these never leave the server). */
function rawMcp(root, name) {
  const P = contextPaths();
  const json = (f) => {
    try {
      return JSON.parse(fs.readFileSync(f, 'utf8'));
    } catch {
      return null;
    }
  };
  const get = (d) => {
    const e = d?.mcpServers?.[name];
    return e && typeof e === 'object' && !Array.isArray(e) ? e : null;
  };
  const cj = json(P.claudeJson);
  const out = [];
  const add = (id, label, file, entry, o = {}) => entry && out.push({ id, label, file, entry, project: !!o.project, writable: !!o.writable });
  add('claude:.mcp.json', 'Claude Code – .mcp.json', path.join(root, '.mcp.json'), get(json(path.join(root, '.mcp.json'))), { project: true, writable: true });
  add('claude:local', 'Claude Code – ~/.claude.json (this project, local scope)', P.claudeJson, get(cj?.projects?.[root]));
  add('antigravity:.agents/mcp_config.json', 'Antigravity – .agents/mcp_config.json', path.join(root, '.agents', 'mcp_config.json'), get(json(path.join(root, '.agents', 'mcp_config.json'))), { project: true, writable: true });
  add('claude:user', 'Claude Code – ~/.claude.json (user scope)', P.claudeJson, get(cj));
  const h = hermesMcpEntry(readText(P.hermesConfig) || '', name);
  if (h) add('hermes:config', 'Hermes – ~/.hermes/config.yaml', P.hermesConfig, { command: h.command ?? undefined, args: h.args, url: h.url ?? undefined });
  add('antigravity:global', 'Antigravity – ~/.gemini/config/mcp_config.json', P.agyMcp, get(json(P.agyMcp)));
  return out;
}
const secretKeys = (e) => [...Object.keys(e.env && typeof e.env === 'object' ? e.env : {}), ...Object.keys(e.headers && typeof e.headers === 'object' ? e.headers : {})];
/** An entry for the preview: env / header VALUES replaced (never shown). */
const masked = (e) => {
  const o = { ...e };
  for (const k of ['env', 'headers']) if (o[k] && typeof o[k] === 'object') o[k] = Object.fromEntries(Object.keys(o[k]).map((x) => [x, '•••']));
  for (const k of ['url', 'serverUrl', 'httpUrl']) if (typeof o[k] === 'string') o[k] = noQuery(o[k]); // a query may hold a token
  return o;
};
const noQuery = (u) => String(u).replace(/[?#].*$/, (m) => (m ? '?…' : ''));
const describeEntry = (e) => (e.url || e.serverUrl || e.httpUrl ? `http ${noQuery(e.url || e.serverUrl || e.httpUrl)}` : `${e.command || '?'} ${(Array.isArray(e.args) ? e.args : []).join(' ')}`.trim()) + (secretKeys(e).length ? ` · keys: ${secretKeys(e).join(', ')}` : '');
const stdioPlain = (e) => !!e.command && !e.url && !e.serverUrl && !e.httpUrl && !secretKeys(e).length && (e.args == null || (Array.isArray(e.args) && e.args.every((a) => typeof a === 'string')));

/** .mcp.json-like file text with mcpServers[name] = entry (null when the file is not valid JSON). */
function withServer(file, name, entry) {
  const before = readText(file);
  let data = {};
  if (before != null && before.trim()) {
    try {
      data = JSON.parse(before);
    } catch {
      return null;
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  }
  const servers = data.mcpServers && typeof data.mcpServers === 'object' && !Array.isArray(data.mcpServers) ? data.mcpServers : {};
  return { before, after: JSON.stringify({ ...data, mcpServers: { ...servers, [name]: entry } }, null, 2) + '\n', previewBefore: before == null ? null : JSON.stringify({ ...data, mcpServers: Object.fromEntries(Object.entries(servers).map(([k, v]) => [k, v && typeof v === 'object' ? masked(v) : v])) }, null, 2) + '\n', previewAfter: JSON.stringify({ ...data, mcpServers: Object.fromEntries(Object.entries({ ...servers, [name]: entry }).map(([k, v]) => [k, v && typeof v === 'object' ? masked(v) : v])) }, null, 2) + '\n' };
}

function agyAdd(plan, name, entry) {
  const command = defaultAntigravityCommand();
  const [first, ...pre] = splitCommand(command);
  if (!commandExists(command)) return `"${first}" is not installed here (Settings → Agents)`;
  if (!stdioPlain(entry)) return 'domek.sh adds only plain command servers (no URL, no env or headers) through "agy mcp add" – add this one in agy by hand';
  const args = Array.isArray(entry.args) ? entry.args : [];
  plan.commands.push(`${first} mcp add ${name} -- ${[entry.command, ...args].join(' ')}`);
  plan.files.push({ display: '~/.gemini/config/mcp_config.json', kind: 'modify', list: [`mcpServers.${name} (written by agy itself; a copy goes to ~/.domek/backup)`] });
  plan.warnings.push('agy has no confirmed per-project MCP file (.agents/mcp_config.json was not read in a test), so the server goes to agy\'s GLOBAL config – it is then there in every project.');
  plan.needsConfirm = true;
  plan.ops.push({ t: 'cmd', which: 'agy-mcp', argv: [first.replace(/^~(?=\/)/, process.env.HOME || ''), ...pre, 'mcp', 'add', name, '--', entry.command, ...args], verify: 'agy-mcp', name, entry: { command: entry.command, args } });
  return null;
}
function projectWrite(ctx, plan, file, name, entry) {
  const w = withServer(file, name, entry);
  if (!w) return `${rel(ctx.root, file)} is not valid JSON – fix it first`;
  const st = lstatOr(file);
  if (st && (st.isSymbolicLink() || !st.isFile())) return `${rel(ctx.root, file)} is a symlink – domek.sh does not change it`;
  plan.files.push({ display: rel(ctx.root, file), kind: st ? 'modify' : 'create', diff: lineDiff(w.previewBefore, w.previewAfter) });
  plan.ops.push(st ? { t: 'write', path: file, text: w.after, expectHash: sha(w.before) } : { t: 'write', path: file, text: w.after, create: true });
  return null;
}

function planAddMcp(ctx, plan) {
  const { root, scan, prop } = ctx;
  const name = prop.item;
  const row = scan.mcp.find((r) => r.scope === 'project' && r.name === name);
  if (!row) return 'unchanged';
  const missing = (prop.agents || []).filter((id) => row.agents[id]?.state === 'no');
  if (!missing.length) return 'unchanged';
  const raws = rawMcp(root, name);
  const notes = [];
  if (missing.includes('antigravity')) {
    const src = raws.find((r) => r.id === 'claude:.mcp.json') || raws.find((r) => r.id === 'claude:local');
    const why = src ? agyAdd(plan, name, src.entry) : 'no Claude entry to copy';
    if (why) notes.push(`Antigravity: ${why}.`);
  }
  if (missing.includes('claude')) {
    const src = raws.find((r) => r.id === 'antigravity:.agents/mcp_config.json');
    const why = src ? projectWrite(ctx, plan, path.join(root, '.mcp.json'), name, src.entry) : 'no project entry to copy';
    if (why) notes.push(`Claude Code: ${why}.`);
  }
  plan.summary = `Adds the MCP server "${name}" for ${missing.map((id) => ({ claude: 'Claude Code (.mcp.json)', antigravity: 'Antigravity', hermes: 'Hermes' })[id]).join(' and ')}. Values of env / headers are not shown.`;
  if (!plan.ops.length) plan.blocked = notes.join(' ') || 'Nothing that domek.sh can add here.';
  else plan.warnings.push(...notes);
}

function planCompareMcp(ctx, plan, choice) {
  const { root, scan, prop } = ctx;
  const name = prop.item;
  const row = scan.mcp.find((r) => r.scope === 'project' && r.name === name);
  if (!row || row.identical) return 'unchanged';
  const raws = rawMcp(root, name);
  const key = (e) => JSON.stringify([e.command ?? null, Array.isArray(e.args) ? e.args : [], e.url ?? e.serverUrl ?? e.httpUrl ?? null]);
  plan.choices = raws.map((r) => ({ id: r.id, label: r.label, entry: describeEntry(r.entry), editable: r.writable || r.id === 'antigravity:global' }));
  plan.summary = `The entries of "${name}" differ. Pick the one that stays: domek.sh copies it to the other project files (.mcp.json, .agents/mcp_config.json) and, for agy's global config, through "agy mcp add". Entries elsewhere are only listed. Values of env / headers are never shown.`;
  const chosen = raws.find((r) => r.id === choice);
  if (!chosen) return (plan.blocked = 'Pick which entry stays.');
  plan.choice = chosen.id;
  const notes = [];
  for (const r of raws) {
    if (r === chosen || key(r.entry) === key(chosen.entry)) continue;
    if (r.writable) {
      if (secretKeys(chosen.entry).length && !chosen.project) notes.push(`${r.label}: not changed – the chosen entry has secret values (env / headers) that would go into a file of the repo; copy it by hand.`);
      else {
        const why = projectWrite(ctx, plan, r.file, name, chosen.entry);
        if (why) notes.push(`${r.label}: ${why}.`);
      }
    } else if (r.id === 'antigravity:global') {
      const why = agyAdd(plan, name, chosen.entry);
      if (why) notes.push(`${r.label}: ${why}.`);
    } else notes.push(`${r.label}: not changed by domek.sh – edit it by hand if it should be the same.`);
  }
  if (!plan.ops.length) plan.blocked = notes.join(' ') || 'Nothing that domek.sh can change here.';
  else plan.warnings.push(...notes);
}

const HANDLERS = {
  'move-claude-to-agents': planInstructions,
  'fill-agents-md': planInstructions,
  'import-agents-in-claude': planInstructions,
  'add-agents-md': planAddAgentsMd,
  'move-skill-to-agents': planSkill,
  'link-skill-for-claude': planSkill,
  'fix-skill-front-matter': planFrontMatter,
  'compare-skill': (ctx, plan, choice) => planCompareSkill(ctx, plan, choice),
  'hermes-trust': planTrust,
  'add-mcp': planAddMcp,
  'compare-mcp': planCompareMcp,
};

/** → { state: 'unchanged' } | { plan, sp } | { error }. dir === null (strictly) = the global layer (070 M4). */
function makePlan(dir, code, item, { choice } = {}) {
  const global = dir === null;
  let sp;
  try {
    if (!global && typeof dir !== 'string') return { error: 'expected a project folder (or null for the global layer)' };
    sp = spaceOf(dir);
  } catch {
    return { error: 'the project folder does not exist' };
  }
  if (typeof code !== 'string' || !code) return { error: 'expected a proposal code' };
  if (item != null && typeof item !== 'string') return { error: 'expected an item name' };
  const scan = global ? scanContext({ global: true }) : scanContext({ projectDir: sp.base });
  const prop = scan.proposals.find((p) => p.global === global && p.code === code && (item == null || p.item === item));
  if (!prop) return { state: 'unchanged' };
  const handlers = global ? GLOBAL_HANDLERS : HANDLERS;
  if (!handlers[code]) return { error: `"${code}" has no Apply yet – do it by hand: ${prop.text}`, manual: true };
  const plan = newPlan(code, prop.item, prop.text);
  const r = handlers[code]({ root: sp.base, scan, prop, code, sp, global }, plan, choice);
  if (r === 'unchanged') return { state: 'unchanged' };
  // a global change touches every project – always an explicit confirmation (also for a plain file write)
  if (global) plan.needsConfirm = true;
  // every path a step would write must be inside the space (also through symlinked folders) – checked before any copy
  for (const op of plan.blocked ? [] : plan.ops) {
    try {
      for (const p of [op.path, op.from, op.to].filter((x) => x && op.t !== 'cmd' && op.t !== 'cli')) sp.guard(p);
    } catch (e) {
      plan.blocked = `Not possible: ${e.message}.`;
      plan.ops = [];
    }
  }
  plan.hash = sha(JSON.stringify([plan.ops, plan.blocked, plan.choice ?? null]));
  return { plan, sp };
}
const publicPlan = (p) => {
  const { ops, ...rest } = p;
  return rest;
};

// ── apply and undo ────────────────────────────────────────────────────────────────────────────────────────────────

/** Creates the missing folders of `d` (inside the space), recording each new one (relative) in `made`. */
function ensureDir(sp, d, made) {
  const missing = [];
  let cur = d;
  while (!fs.existsSync(cur)) {
    missing.unshift(cur);
    cur = path.dirname(cur);
  }
  for (const m of missing) {
    sp.guard(m);
    fs.mkdirSync(m);
    made.push(sp.rel(m));
  }
}

const VERIFY = {
  'hermes-trust': (op) => {
    const P = contextPaths();
    const list = yamlList(readText(P.hermesConfig) || '', 'skills', 'trusted_project_dirs').map((e) => {
      try {
        return fs.realpathSync(e.replace(/^~(?=$|\/)/, P.home));
      } catch {
        return path.resolve(e);
      }
    });
    return list.includes(op.argv[op.argv.length - 1]);
  },
  'agy-mcp': (op) => {
    try {
      const e = JSON.parse(fs.readFileSync(contextPaths().agyMcp, 'utf8'))?.mcpServers?.[op.name];
      return !!e && e.command === op.entry.command && JSON.stringify(e.args || []) === JSON.stringify(op.entry.args || []);
    } catch {
      return false;
    }
  },
  ...VERIFY_GLOBAL,
};
/** The two files of the agents that their CLIs change – the only places outside the project Undo restores. */
const externalFile = (which) => (which === 'hermes-config' ? contextPaths().hermesConfig : which === 'agy-mcp' ? contextPaths().agyMcp : null);
const externalName = (which) => (which === 'hermes-config' ? '~/.hermes/config.yaml' : '~/.gemini/config/mcp_config.json');

/** rename, or copy + delete across file systems (the copy folder and ~/.hermes may differ). */
function moveAny(from, to) {
  try {
    fs.renameSync(from, to);
  } catch (e) {
    if (e.code !== 'EXDEV') throw e;
    fs.cpSync(from, to, { recursive: true, verbatimSymlinks: true, errorOnExist: true, force: false });
    fs.rmSync(from, { recursive: true });
  }
}
const spawnCli = (argv, input = '') => spawnSync(argv[0], argv.slice(1), { input, encoding: 'utf8', timeout: 90_000, env: { ...process.env, NO_COLOR: '1' } });
const cliTail = (r) => String((r.error?.message || '') + '\n' + (r.stderr || '') + '\n' + (r.stdout || '')).replace(/\x1b\[[0-9;]*m/g, '').trim().split('\n').filter(Boolean).slice(-3).join(' | ');

function runOp(sp, op, bdir, rec, opts) {
  if (op.t === 'write') {
    const p = sp.guard(op.path);
    const st = lstatOr(p);
    if (op.create) {
      if (st) throw new Error(`${sp.rel(p)} appeared since the preview – nothing is overwritten`);
      ensureDir(sp, path.dirname(p), rec.made);
      fs.writeFileSync(p, op.text, { flag: 'wx' });
      rec.ops.push({ t: 'write', path: sp.rel(p), existed: false, afterHash: fileHash(p) });
      return;
    }
    if (!st || st.isSymbolicLink() || !st.isFile()) throw new Error(`${sp.rel(p)} is not a plain file`);
    if (fileHash(p) !== op.expectHash) throw new Error(`${sp.rel(p)} changed since the preview`);
    const copy = path.join('files', `${rec.ops.length}-${path.basename(p)}`);
    fs.copyFileSync(p, path.join(bdir, copy));
    fs.writeFileSync(p, op.text);
    rec.ops.push({ t: 'write', path: sp.rel(p), existed: true, backup: copy, afterHash: fileHash(p) });
    return;
  }
  if (op.t === 'move') {
    const from = sp.guard(op.from);
    const to = sp.guard(op.to);
    const st = lstatOr(from);
    if (!st || st.isSymbolicLink() || !(op.file ? st.isFile() : st.isDirectory())) throw new Error(`${sp.rel(from)} is not a ${op.file ? 'file' : 'folder'}`);
    if (lstatOr(to)) throw new Error(`${sp.rel(to)} already exists`);
    ensureDir(sp, path.dirname(to), rec.made);
    moveAny(from, to);
    rec.ops.push({ t: 'move', from: sp.rel(from), to: sp.rel(to), ...(op.file ? { file: true } : {}) });
    return;
  }
  if (op.t === 'stash') {
    // a folder (or file) that is replaced: it goes to the copy folder whole, Undo moves it back
    const p = sp.guard(op.path);
    const st = lstatOr(p);
    if (!st || st.isSymbolicLink()) throw new Error(`${sp.rel(p)} is not there any more`);
    if (op.expectTree && treeHash(p) !== op.expectTree) throw new Error(`${sp.rel(p)} changed since the preview`);
    const copy = path.join('files', `${rec.ops.length}-${path.basename(p)}`);
    moveAny(p, path.join(bdir, copy));
    rec.ops.push({ t: 'stash', path: sp.rel(p), backup: copy });
    return;
  }
  if (op.t === 'link') {
    const p = sp.guard(op.path);
    if (lstatOr(p)) throw new Error(`${sp.rel(p)} already exists`);
    const real = path.resolve(path.dirname(p), op.target);
    sp.guard(real);
    ensureDir(sp, path.dirname(p), rec.made);
    let copied = false;
    try {
      (opts.symlink || fs.symlinkSync)(op.target, p, op.file ? 'file' : 'dir');
    } catch (e) {
      fs.cpSync(real, p, { recursive: true, verbatimSymlinks: true, errorOnExist: true, force: false });
      copied = true;
      rec.warnings.push(`Symlinks are not possible here (${e.code || e.message}) – ${sp.rel(p)} is a COPY of ${sp.rel(real)}: changes in one do not reach the other.`);
    }
    rec.ops.push({ t: 'link', path: sp.rel(p), target: op.target, copied, ...(copied ? { treeHash: treeHash(p) } : {}) });
    return;
  }
  if (op.t === 'cmd') {
    const file = externalFile(op.which);
    const existed = fs.existsSync(file);
    const backup = backupFile(file, op.which);
    const r = spawnCli(op.argv, op.input || '');
    const ok = !r.error && VERIFY[op.verify](op);
    const changed = fileHash(file) !== (backup ? fileHash(backup) : null);
    if (changed) rec.ops.push({ t: 'external', which: op.which, existed, backup, afterHash: fileHash(file) });
    if (!ok) {
      const tail = cliTail(r);
      throw new Error(`${path.basename(op.argv[0])} did not do it${tail ? `: ${tail}` : ` (exit ${r.status})`}`);
    }
    return;
  }
  if (op.t === 'cli') {
    // claude mcp … --scope user: ~/.claude.json is Claude's own busy file (it rewrites it all the time) – never
    // restored whole; the record is the entry, and Undo runs the opposite command (070 M4)
    backupFile(contextPaths().claudeJson, 'claude-json'); // a safety copy only
    let r = null;
    for (const argv of claudeMcpArgvs(op.name, op.entry, op.prev)) {
      r = spawnCli(argv);
      if (r.error || r.status !== 0) break;
    }
    const now = claudeMcpEntry(op.name);
    if (!sameStdio(now, op.prev)) rec.ops.push({ t: 'cli', name: op.name, entry: op.entry, prev: op.prev });
    if (!sameStdio(now, op.entry)) {
      const tail = r ? cliTail(r) : '';
      throw new Error(`claude did not do it${tail ? `: ${tail}` : ''}`);
    }
    return;
  }
  throw new Error(`unknown step ${op.t}`);
}

/** Checks (all first) and then reverts the records of one change, newest first. → [] or the list of problems. */
function revert(sp, recs, made, bdir, { check = true } = {}) {
  const problems = [];
  const inSpace = (p) => {
    try {
      return sp.guard(p);
    } catch (e) {
      problems.push(e.message);
      return null;
    }
  };
  const inCopies = (b) => {
    if (typeof b !== 'string' || !isInside(path.resolve(bdir, b), bdir) || !lstatOr(path.resolve(bdir, b))) return false;
    try {
      const realB = fs.realpathSync(bdir);
      return isInside(fs.realpathSync(path.dirname(path.resolve(bdir, b))), realB); // no way out through a linked folder
    } catch {
      return false;
    }
  };
  if (check) {
    for (const o of recs) {
      if (o.t === 'write') {
        const p = inSpace(o.path);
        const st = p && lstatOr(p);
        if (p && (!st || st.isSymbolicLink() || fileHash(p) !== o.afterHash)) problems.push(`${o.path} changed since the Apply`);
        if (o.existed && !inCopies(o.backup)) problems.push(`the copy of ${o.path} is missing`);
      } else if (o.t === 'move') {
        const to = inSpace(o.to);
        inSpace(o.from);
        const st = to && lstatOr(to);
        if (to && (!st || st.isSymbolicLink() || !(o.file ? st.isFile() : st.isDirectory()))) problems.push(`${o.to} is not there any more`);
      } else if (o.t === 'stash') {
        const p = inSpace(o.path);
        // the place is free, or a link made in the same change stands there (reverted first)
        if (p && lstatOr(p) && !recs.some((x) => x.t === 'link' && x.path === o.path)) problems.push(`${o.path} is in the way`);
        if (!inCopies(o.backup)) problems.push(`the copy of ${o.path} is missing`);
      } else if (o.t === 'link') {
        const p = inSpace(o.path);
        const st = p && lstatOr(p);
        if (p && (!st || (o.copied ? st.isSymbolicLink() || !o.treeHash || treeHash(p) !== o.treeHash : !st.isSymbolicLink() || fs.readlinkSync(p) !== o.target))) problems.push(`${o.path} changed since the Apply`);
      } else if (o.t === 'external') {
        const file = externalFile(o.which);
        if (!file) problems.push('unknown file in the record');
        else if (fileHash(file) !== o.afterHash) problems.push(`${externalName(o.which)} changed since the Apply`);
        if (o.existed && (typeof o.backup !== 'string' || !isInside(path.resolve(o.backup), path.join(homeDir(), 'backup')) || !fs.existsSync(o.backup))) problems.push('the copy of the agent\'s config is missing');
      } else if (o.t === 'cli') {
        if (typeof o.name !== 'string' || !sameStdio(claudeMcpEntry(o.name), o.entry)) problems.push(`the MCP server ${o.name} of Claude Code changed since the Apply`);
      } else problems.push(`unknown step ${o.t}`);
    }
    if (problems.length) return problems;
  }
  for (const o of [...recs].reverse()) {
    try {
      if (o.t === 'write') {
        const p = sp.guard(o.path);
        if (o.existed) fs.writeFileSync(p, fs.readFileSync(path.resolve(bdir, o.backup)));
        else fs.unlinkSync(p);
      } else if (o.t === 'move') {
        const from = sp.guard(o.from);
        if (lstatOr(from)) throw new Error(`${o.from} is in the way`);
        moveAny(sp.guard(o.to), from);
      } else if (o.t === 'stash') {
        const p = sp.guard(o.path);
        if (lstatOr(p)) throw new Error(`${o.path} is in the way`);
        moveAny(path.resolve(bdir, o.backup), p);
      } else if (o.t === 'link') {
        const p = sp.guard(o.path);
        if (o.copied) fs.rmSync(p, { recursive: true });
        else fs.unlinkSync(p);
      } else if (o.t === 'external') {
        const file = externalFile(o.which);
        if (o.existed) fs.copyFileSync(o.backup, file);
        else fs.rmSync(file, { force: true });
      } else if (o.t === 'cli') {
        let r = null;
        // from what is there NOW: after a half-done Apply (remove ok, add-json failed) there is no entry to remove
        for (const argv of claudeMcpArgvs(o.name, o.prev, claudeMcpEntry(o.name))) {
          r = spawnCli(argv);
          if (r.error || r.status !== 0) break;
        }
        if (!sameStdio(claudeMcpEntry(o.name), o.prev)) throw new Error(`claude could not put ${o.name} back${r ? `: ${cliTail(r)}` : ''}`);
      }
    } catch (e) {
      problems.push(e.message);
    }
  }
  for (const m of [...(made || [])].reverse()) {
    try {
      fs.rmdirSync(sp.guard(m)); // only when empty
    } catch {}
  }
  return problems;
}

// ── the API (serve, the desktop app, the CLI) ─────────────────────────────────────────────────────────────────────

/** contextPlan(dir, code, item, { choice }) → { ok, state: 'unchanged' } | { ok, plan } | { ok: false, error }. dir null = global. */
export function contextPlan(dir, code, item = null, opts = {}) {
  try {
    const r = makePlan(dir, code, item, opts || {});
    if (r.error) return { ok: false, error: r.error, manual: !!r.manual };
    if (r.state) return { ok: true, state: r.state };
    return { ok: true, plan: publicPlan(r.plan) };
  } catch (e) {
    return { ok: false, error: e?.message || String(e) };
  }
}

/**
 * contextApply(dir, code, item, { expect, confirm, choice }) → { ok, state: 'applied', id, warnings, plan } |
 * { ok, state: 'unchanged' } | { ok: false, error, changed?, plan? }. expect = the hash of the previewed plan (the
 * files changed in between → changed: true with the new plan). confirm = required when the plan runs an agent's CLI
 * and for every global change. dir null = the global layer (070 M4).
 */
export function contextApply(dir, code, item = null, opts = {}, internal = {}) {
  opts = opts && typeof opts === 'object' ? opts : {};
  let made;
  try {
    made = makePlan(dir, code, item, opts);
  } catch (e) {
    return { ok: false, error: e?.message || String(e) };
  }
  if (made.error) return { ok: false, error: made.error, manual: !!made.manual };
  if (made.state) return { ok: true, state: made.state };
  const { plan, sp } = made;
  if (plan.blocked) return { ok: false, error: plan.blocked, plan: publicPlan(plan) };
  if (opts.expect != null && opts.expect !== plan.hash) return { ok: false, changed: true, error: 'The files changed since the preview – check the new preview.', plan: publicPlan(plan) };
  if (plan.needsConfirm && opts.confirm !== true) return { ok: false, needsConfirm: true, error: plan.commands.length ? `This runs: ${plan.commands.join('; ')} – confirm first.` : 'This changes the agents\' settings for every project – confirm first.', plan: publicPlan(plan) };
  const { id, dir: bdir } = newBackupDir(sp);
  const rec = { ops: [], made: [], warnings: [] };
  const manifest = () => ({ schema: 1, id, code: plan.code, item: plan.item, title: plan.title, at: new Date().toISOString(), dir: sp.global ? null : sp.base, global: sp.global, ops: rec.ops, made: rec.made, warnings: rec.warnings, undone: false });
  try {
    for (const op of plan.ops) runOp(sp, op, bdir, rec, internal);
  } catch (e) {
    const back = revert(sp, rec.ops, rec.made, bdir, { check: false });
    writeManifest(bdir, { ...manifest(), failed: e.message, undone: true });
    return { ok: false, error: e.message + (back.length ? ` – and putting things back failed: ${back.join('; ')}` : ' – nothing was changed (put back)') };
  }
  writeManifest(bdir, manifest());
  return { ok: true, state: 'applied', id, title: plan.title, warnings: [...plan.warnings, ...rec.warnings], backup: bdir };
}

/** the last change of a project also changed the agents' settings shared by every project (Hermes, agy, Claude's MCP). */
export function undoTouchesGlobal(dir) {
  try {
    const last = lastChange(dir);
    const m = last && readManifest(spaceOf(dir), last.id);
    return !!m && m.ops.some((o) => o && (o.t === 'external' || o.t === 'cli'));
  } catch {
    return false;
  }
}

/**
 * contextUndo(dir, id?, { remote }) → { ok, state: 'undone', id } | { ok: false, error }. Only the last change, only
 * unchanged. remote (a phone through serve): a change that touched the agents' shared settings is only previewed there.
 */
export function contextUndo(dir, id = null, { remote = false } = {}) {
  try {
    if (dir !== null && typeof dir !== 'string') return { ok: false, error: 'expected a project folder or null' };
    const sp = spaceOf(dir);
    const last = lastChange(dir);
    if (!last) return { ok: false, error: 'Nothing to undo.' };
    if (id != null && id !== last.id) return { ok: false, error: 'Only the last change can be undone.' };
    const m = readManifest(sp, last.id);
    if (!m) return { ok: false, error: 'The record of the change cannot be read.' };
    if (remote && (dir === null || m.ops.some((o) => o && (o.t === 'external' || o.t === 'cli')))) return { ok: false, error: 'This change also touched the agents\' settings shared by every project – undo it on the computer that runs domek.sh.' };
    const bdir = path.join(sp.backupRead, last.id);
    const problems = revert(sp, m.ops, Array.isArray(m.made) ? m.made.filter((x) => typeof x === 'string') : [], bdir);
    if (problems.length && !m.ops.length) return { ok: false, error: problems.join('; ') };
    if (problems.length) {
      // the checks failed (nothing was touched) or a step failed half-way (reported – the copies stay in the folder)
      return { ok: false, error: `Not undone: ${problems.join('; ')}. The copies are in ${bdir}.` };
    }
    writeManifest(bdir, { ...m, id: undefined, undone: true, undoneAt: new Date().toISOString() });
    return { ok: true, state: 'undone', id: last.id, code: m.code, title: m.title };
  } catch (e) {
    return { ok: false, error: e?.message || String(e) };
  }
}

/** The Context screen's status: the scan (schema 1, unchanged) plus what M3/M4 add next to it. */
export function contextStatusApi(dir) {
  const r = contextApi(dir);
  if (!r.ok) return r;
  return { ...r, apply: { codes: dir == null ? GLOBAL_APPLY_CODES : APPLY_CODES, last: lastChange(dir == null ? null : dir), global: dir == null } };
}

/** Helpers for src/context-global.js (one engine for both layers). */
export const internals = { sha, isInside, lstatOr, readText, fileHash, listDir, treeHash, safeName, filesOf, newPlan, lineDiff, stdioPlain, describeEntry, secretKeys, masked, noQuery };
