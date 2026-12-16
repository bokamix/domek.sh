// Apply for the global layer – the user's own agent folders, with ~/.agents/AGENTS.md and ~/.agents/skills as
// the shared source (variant A, decision 2026-12-05). The engine (preview, copy, Undo) is the one of
// src/context-apply.js; this file has the global "space" (where a change may write) and the plans.
// - Writes only inside ~/.agents, ~/.claude (or $CLAUDE_CONFIG_DIR), ~/.hermes (or $HERMES_HOME) and ~/.gemini – the
//   nearest existing folder of every path must really be inside one of them (a symlinked folder leading elsewhere is
//   refused). Copies and the record of each change: ~/.domek/backup/context-<time>/.
// - The agents' settings only through their own CLIs: claude mcp add-json/remove --scope user, hermes mcp add,
//   hermes config set skills.external_dirs, agy mcp add. ~/.claude.json is never restored whole (Claude rewrites it all
//   the time): Undo runs the opposite command for the one entry.
// - Hermes has no global instructions file: SOUL.md is its identity and tone, without imports – a copy of
//   ~/.agents/AGENTS.md there would drift, so domek.sh does not touch it (shown as "–").
// - Every global plan needs confirm (contextApply); the server refuses global Apply/Undo from another machine.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { contextPaths, yamlList, globalRuleText, CONTEXT_LABELS } from './context.js';
import { hermesMcpEntry } from '../agents/agent-mcp.js';
import { internals as H } from './context-shared.js';
import { homeDir, commandExists, splitCommand, defaultCommand } from '../core/registry.js';
import { defaultHermesCommand, defaultAntigravityCommand } from '../core/config.js';
import { skillPath } from './skill.js';

const SKILL_SOURCE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'skill', 'SKILL.md');
const L = CONTEXT_LABELS;
const HERMES_NOTE = 'Hermes has no global instructions file: SOUL.md is its identity and tone (no imports – a copy there would drift), so domek.sh leaves Hermes as it is.';

const realOr = (p) => {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
};
const show = (p) => {
  const home = contextPaths().home;
  return H.isInside(p, home) ? '~/' + path.relative(home, p) : p;
};
const expand = (p) => path.resolve(String(p).replace(/^~(?=$|\/)/, contextPaths().home));
const json = (f) => {
  try {
    return JSON.parse(fs.readFileSync(f, 'utf8'));
  } catch {
    return null;
  }
};
const isObj = (o) => !!o && typeof o === 'object' && !Array.isArray(o);
const cliOf = (command) => {
  const [first, ...pre] = splitCommand(command);
  return { ok: commandExists(command), first, argv0: String(first).replace(/^~(?=\/)/, process.env.HOME || ''), pre };
};

// ── the space ────────────────────────────────────────────────────────────────────────────────────────────────────

/** The global space: the agents' own folders (and ~/.agents); paths in a manifest are relative to the home folder. */
export function globalSpace() {
  const P = contextPaths();
  const home = P.home;
  const roots = [...new Set([P.agentsHome, P.claudeDir, P.hermesHome, P.gemini].map((r) => path.resolve(r)))];
  const guard = (p) => {
    const abs = path.resolve(home, p);
    const A = roots.find((r) => H.isInside(abs, r));
    if (!A) throw new Error(`outside the agents' folders (~/.agents, ~/.claude, ~/.hermes, ~/.gemini): ${show(abs)}`);
    let cur = path.dirname(abs);
    while (!fs.existsSync(cur)) {
      const up = path.dirname(cur);
      if (up === cur) break;
      cur = up;
    }
    if (H.isInside(cur, A)) {
      let real;
      try {
        real = fs.realpathSync(cur);
      } catch {
        throw new Error(`cannot resolve ${show(cur)}`);
      }
      if (!H.isInside(real, realOr(A))) throw new Error(`outside ${show(A)} (through a symlink): ${show(abs)}`);
    } else if (H.lstatOr(A) && abs !== A) throw new Error(`${show(A)} is a broken symlink`); // the root itself is missing: it is created
    return abs;
  };
  const backup = path.join(homeDir(), 'backup');
  return { global: true, base: home, label: "the agents' folders", guard, rel: (p) => path.relative(home, p) || '.', backupRead: backup, backupNew: () => backup };
}

// ── MCP through the agents' CLIs ─────────────────────────────────────────────────────────────────────────────────

/** Claude Code's user-scope entry of `name` in ~/.claude.json, or null. */
export function claudeMcpEntry(name) {
  const e = json(contextPaths().claudeJson)?.mcpServers?.[name];
  return isObj(e) ? e : null;
}
/** The same command and arguments (both null = the same: no entry). */
export function sameStdio(a, b) {
  if (!a || !b) return !a && !b;
  return a.command === b.command && JSON.stringify(Array.isArray(a.args) ? a.args : []) === JSON.stringify(Array.isArray(b.args) ? b.args : []);
}
/** The claude commands that turn the user-scope entry `have` into `want` (null = no entry). */
export function claudeMcpArgvs(name, want, have) {
  const c = cliOf(defaultCommand());
  const out = [];
  if (have) out.push([c.argv0, ...c.pre, 'mcp', 'remove', name, '--scope', 'user']);
  if (want) out.push([c.argv0, ...c.pre, 'mcp', 'add-json', name, JSON.stringify({ type: 'stdio', command: want.command, args: Array.isArray(want.args) ? want.args : [] }), '--scope', 'user']);
  return out;
}

function hermesText() {
  return H.readText(contextPaths().hermesConfig) || '';
}
export const VERIFY_GLOBAL = {
  'hermes-mcp': (op) => sameStdio(hermesMcpEntry(hermesText(), op.name), op.entry),
  'hermes-external': (op) => yamlList(hermesText(), 'skills', 'external_dirs').some((e) => expand(e) === op.dir || realOr(expand(e)) === realOr(op.dir)),
};

/** The global entries of a server, raw (env values never leave the server). */
function globalRaws(name) {
  const P = contextPaths();
  const out = [];
  const c = claudeMcpEntry(name);
  if (c) out.push({ id: 'claude:user', agent: 'claude', label: 'Claude Code – ~/.claude.json (user scope)', entry: c });
  const h = hermesMcpEntry(hermesText(), name);
  if (h) out.push({ id: 'hermes:config', agent: 'hermes', label: 'Hermes – ~/.hermes/config.yaml', entry: { command: h.command ?? undefined, args: h.args, url: h.url ?? undefined } });
  const a = json(P.agyMcp)?.mcpServers?.[name];
  if (isObj(a)) out.push({ id: 'antigravity:global', agent: 'antigravity', label: 'Antigravity – ~/.gemini/config/mcp_config.json', entry: a });
  return out;
}

/** Adds the steps that give `agent` the plain command server `entry` (replacing `prev`, its own entry, if any). → a note or null. */
function addMcpFor(plan, agent, name, entry, prev) {
  const args = Array.isArray(entry.args) ? entry.args : [];
  if (agent === 'claude') {
    const c = cliOf(defaultCommand());
    if (!c.ok) return `Claude Code: "${c.first}" is not installed here`;
    if (prev && !H.stdioPlain(prev)) return 'Claude Code: its entry has a URL, env or headers – change it by hand (claude mcp add-json … --scope user)';
    if (prev) plan.commands.push(`${c.first} mcp remove ${name} --scope user`);
    plan.commands.push(`${c.first} mcp add-json ${name} '${JSON.stringify({ type: 'stdio', command: entry.command, args })}' --scope user`);
    plan.files.push({ display: '~/.claude.json', kind: 'modify', list: [`mcpServers.${name} (written by claude itself; Undo runs "claude mcp remove")`] });
    plan.ops.push({ t: 'cli', name, entry: { command: entry.command, args }, prev: prev ? { command: prev.command, args: Array.isArray(prev.args) ? prev.args : [] } : null });
    return null;
  }
  // an entry with a URL, env or headers is never replaced by a bare command (domek.sh would drop what it cannot pass on)
  if (prev && agent !== 'claude' && !H.stdioPlain(prev)) return `${L[agent]}: its entry has a URL, env or headers – change it by hand`;
  // (108: each agent's own global config file and format – the context matrix reads them as files)
  if (agent === 'hermes') {
    const c = cliOf(defaultHermesCommand());
    if (!c.ok) return `Hermes: "${c.first}" is not installed here`;
    if (prev) plan.warnings.push('Hermes: domek.sh does not see the env of its entry – if it had one, add it again after this (hermes mcp add asks to overwrite).');
    const tail = ['mcp', 'add', name, '--command', entry.command, ...(args.length ? ['--args', ...args] : [])];
    plan.commands.push(`${c.first} ${tail.join(' ')}`);
    plan.files.push({ display: '~/.hermes/config.yaml', kind: 'modify', list: [`mcp_servers.${name} (written by Hermes itself; a copy goes to ~/.domek/backup)`] });
    plan.ops.push({ t: 'cmd', which: 'hermes-config', argv: [c.argv0, ...c.pre, ...tail], input: 'y\ny\ny\n', verify: 'hermes-mcp', name, entry: { command: entry.command, args } });
    return null;
  }
  const c = cliOf(defaultAntigravityCommand());
  if (!c.ok) return `Antigravity: "${c.first}" is not installed here`;
  plan.commands.push(`${c.first} mcp add ${name} -- ${[entry.command, ...args].join(' ')}`);
  plan.files.push({ display: '~/.gemini/config/mcp_config.json', kind: 'modify', list: [`mcpServers.${name} (written by agy itself; a copy goes to ~/.domek/backup)`] });
  plan.ops.push({ t: 'cmd', which: 'agy-mcp', argv: [c.argv0, ...c.pre, 'mcp', 'add', name, '--', entry.command, ...args], verify: 'agy-mcp', name, entry: { command: entry.command, args } });
  return null;
}
/** CLI steps last: a failing command then puts back the file steps before it too. */
const cmdsLast = (plan) => {
  const isCmd = (o) => o.t === 'cmd' || o.t === 'cli';
  plan.ops = [...plan.ops.filter((o) => !isCmd(o)), ...plan.ops.filter(isCmd)];
};

function planAddMcp(ctx, plan) {
  const { scan, prop } = ctx;
  const name = prop.item;
  const row = scan.mcp.find((r) => r.scope === 'global' && r.name === name);
  if (!row) return 'unchanged';
  const missing = (prop.agents || []).filter((id) => row.agents[id]?.state === 'no');
  if (!missing.length) return 'unchanged';
  const raws = globalRaws(name);
  const src = ['claude', 'antigravity', 'hermes'].map((a) => raws.find((r) => r.agent === a)).find((r) => r && H.stdioPlain(r.entry));
  plan.summary = `Adds the MCP server "${name}" for ${missing.map((id) => L[id]).join(' and ')} through the agent's own CLI (global: in every project). Values of env / headers are never shown.`;
  if (!src) return (plan.blocked = 'domek.sh passes only plain command servers (no URL, env or headers) to the agents\' CLIs – a token would show up in the process list. Add this one by hand.');
  const entry = { command: src.entry.command, args: Array.isArray(src.entry.args) ? src.entry.args : [] };
  plan.summary += ` Copied from ${src.label}: ${H.describeEntry(entry)}.`;
  // (108: Hermes' config.yaml format – see above)
  if (src.agent === 'hermes') plan.warnings.push('Read from Hermes\' config.yaml: its env (if any) is not copied.');
  const notes = missing.map((id) => addMcpFor(plan, id, name, entry, null)).filter(Boolean);
  cmdsLast(plan);
  if (!plan.ops.length) plan.blocked = notes.join('. ') + '.';
  else plan.warnings.push(...notes.map((n) => `${n} – not changed.`));
}

function planCompareMcp(ctx, plan, choice) {
  const { scan, prop } = ctx;
  const name = prop.item;
  const row = scan.mcp.find((r) => r.scope === 'global' && r.name === name);
  if (!row || row.identical) return 'unchanged';
  const raws = globalRaws(name);
  const key = (e) => JSON.stringify([e.command ?? null, Array.isArray(e.args) ? e.args : [], e.url ?? e.serverUrl ?? e.httpUrl ?? null]);
  plan.choices = raws.map((r) => ({ id: r.id, label: r.label, entry: H.describeEntry(r.entry), editable: true }));
  plan.summary = `The global entries of "${name}" differ. Pick the one that stays: domek.sh gives it to the other agents through their own CLIs. Values of env / headers are never shown.`;
  const chosen = raws.find((r) => r.id === choice);
  if (!chosen) return (plan.blocked = 'Pick which entry stays.');
  plan.choice = chosen.id;
  if (!H.stdioPlain(chosen.entry)) return (plan.blocked = 'The chosen entry has a URL, env or headers – domek.sh passes only plain commands to the agents\' CLIs. Copy it by hand.');
  const entry = { command: chosen.entry.command, args: Array.isArray(chosen.entry.args) ? chosen.entry.args : [] };
  const notes = [];
  for (const r of raws) {
    if (r === chosen || key(r.entry) === key(entry)) continue;
    const why = addMcpFor(plan, r.agent, name, entry, r.entry);
    if (why) notes.push(`${why} – not changed.`);
  }
  cmdsLast(plan);
  if (!plan.ops.length) plan.blocked = notes.join(' ') || 'Nothing that domek.sh can change here.';
  else plan.warnings.push(...notes);
}

// ── instructions ─────────────────────────────────────────────────────────────────────────────────────────────────

/** The steps that let agy read ~/.agents/AGENTS.md: a symlink ~/.gemini/AGENTS.md, else a generated rule. → note | null */
function agyInstructions(plan, sharedP, sharedText, existingRule) {
  const P = contextPaths();
  const after = globalRuleText(sharedText);
  if (existingRule) {
    const before = H.readText(existingRule);
    if (before === after) return null;
    plan.files.push({ display: show(existingRule), kind: 'modify', diff: H.lineDiff(before, after) });
    plan.ops.push({ t: 'write', path: existingRule, text: after, expectHash: H.sha(before ?? '') });
    return null;
  }
  const g = path.join(P.gemini, 'AGENTS.md');
  if (!H.lstatOr(g)) {
    plan.files.push({ display: '~/.gemini/AGENTS.md', kind: 'link', list: [`→ ${sharedP}`] });
    plan.ops.push({ t: 'link', path: g, target: sharedP, file: true });
    plan.warnings.push('Whether agy follows a symlinked ~/.gemini/AGENTS.md is not confirmed with a real agy.');
    return null;
  }
  const rule = path.join(P.agyConfig, 'rules', 'zeno-global.md');
  if (H.lstatOr(rule)) return `Antigravity: ${show(rule)} already exists – nothing is overwritten`;
  plan.files.push({ display: show(rule), kind: 'create', diff: H.lineDiff(null, after) });
  plan.ops.push({ t: 'write', path: rule, text: after, create: true });
  plan.warnings.push(`~/.gemini/AGENTS.md is already used, so agy gets a generated COPY (${show(rule)}, with front matter): after editing ~/.agents/AGENTS.md, Apply again here (domek.sh shows it as out of date).`);
  if (Buffer.byteLength(sharedText) > 24 * 1024) plan.warnings.push('~/.agents/AGENTS.md is over 24 KB – agy cuts larger files.');
  return null;
}
/** The step that lets Claude read ~/.agents/AGENTS.md: ~/.claude/rules/zeno-global.md as a symlink. → note | null */
function claudeInstructions(plan, sharedP) {
  const link = path.join(contextPaths().claudeDir, 'rules', 'zeno-global.md');
  if (H.lstatOr(link)) return `Claude Code: ${show(link)} already exists – add the line "@~/.agents/AGENTS.md" to ~/.claude/CLAUDE.md by hand`;
  plan.files.push({ display: show(link), kind: 'link', list: [`→ ${sharedP}`] });
  plan.ops.push({ t: 'link', path: link, target: sharedP, file: true });
  return null;
}

function planLinkInstructions(ctx, plan) {
  const { scan, prop } = ctx;
  const sh = scan.instructions.shared;
  if (!sh) return 'unchanged';
  const sharedP = path.join(contextPaths().agentsHome, 'AGENTS.md');
  const st = H.lstatOr(sharedP);
  const text = st ? H.readText(sharedP) : null;
  if (text == null) return (plan.blocked = '~/.agents/AGENTS.md cannot be read.');
  const want = prop.agents || [];
  const notes = [];
  if (want.includes('claude') && !sh.linked?.claude) notes.push(claudeInstructions(plan, sharedP));
  if (want.includes('antigravity')) notes.push(agyInstructions(plan, sharedP, text, sh.linked?.antigravity && sh.rule ? sh.rule : null));
  plan.summary = `Lets ${want.map((id) => L[id]).join(' and ')} read ~/.agents/AGENTS.md (the shared global instructions) – as a symlink where possible, so an edit there reaches every agent. ${HERMES_NOTE}`;
  const real = notes.filter(Boolean);
  if (!plan.ops.length) return (plan.blocked = real.join('. ') + '.' || 'Nothing to do.');
  plan.warnings.push(...real.map((n) => `${n}.`));
}

/** ~/.claude/CLAUDE.md → { shared, kept }: whole-line @imports and <!-- claude-only --> blocks stay in CLAUDE.md. */
function splitGlobalClaude(text) {
  const shared = [];
  const kept = [];
  let fence = false;
  let only = false;
  for (const line of text.replace(/^﻿/, '').split('\n')) {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    if (!fence && /^\s*<!--\s*claude-only\s*-->\s*$/i.test(line)) {
      only = true;
      continue;
    }
    if (!fence && /^\s*<!--\s*\/\s*claude-only\s*-->\s*$/i.test(line)) {
      only = false;
      continue;
    }
    if (only || (!fence && /^\s*@\S+\s*$/.test(line))) kept.push(line);
    else shared.push(line);
  }
  return { shared: shared.join('\n').replace(/^\s*\n/, '').replace(/\s+$/, '') + '\n', kept: kept.join('\n').replace(/\s+$/, '') };
}

function planSharedInstructions(ctx, plan) {
  const P = contextPaths();
  const sharedP = path.join(P.agentsHome, 'AGENTS.md');
  if (H.lstatOr(sharedP)) return 'unchanged';
  const claudeP = path.join(P.claudeDir, 'CLAUDE.md');
  const agyP = path.join(P.gemini, 'AGENTS.md');
  const plainText = (p) => {
    const st = H.lstatOr(p);
    const t = st && st.isFile() && !st.isSymbolicLink() ? H.readText(p) : null;
    return t && t.trim() ? t : null;
  };
  const notes = [];
  const claudeText = plainText(claudeP);
  if (claudeText) {
    const { shared, kept } = splitGlobalClaude(claudeText);
    if (!shared.trim()) return (plan.blocked = '~/.claude/CLAUDE.md has only imports – nothing to move to ~/.agents/AGENTS.md.');
    const newClaude = `@~/.agents/AGENTS.md\n${kept ? `\n${kept}\n` : ''}`;
    plan.summary = `Moves your global Claude instructions to ~/.agents/AGENTS.md (the shared place); ~/.claude/CLAUDE.md keeps the line "@~/.agents/AGENTS.md" (+ its imports and what is marked only for Claude), and agy reads the same file. ${HERMES_NOTE}`;
    plan.files.push({ display: '~/.agents/AGENTS.md', kind: 'create', diff: H.lineDiff(null, shared) });
    plan.files.push({ display: show(claudeP), kind: 'modify', diff: H.lineDiff(claudeText, newClaude) });
    plan.ops.push({ t: 'write', path: sharedP, text: shared, create: true });
    plan.ops.push({ t: 'write', path: claudeP, text: newClaude, expectHash: H.sha(claudeText) });
    notes.push(agyInstructions(plan, sharedP, shared, null));
  } else {
    const agyText = plainText(agyP);
    if (!agyText) return (plan.blocked = 'There is no single file to start ~/.agents/AGENTS.md from (Claude has only rules, agy only GEMINI.md or rules) – write ~/.agents/AGENTS.md by hand, then link it here.');
    plan.summary = `Moves ~/.gemini/AGENTS.md to ~/.agents/AGENTS.md (the shared place) and leaves a symlink for agy; Claude gets it as ~/.claude/rules/zeno-global.md. ${HERMES_NOTE}`;
    plan.files.push({ display: '~/.gemini/AGENTS.md → ~/.agents/AGENTS.md', kind: 'move', list: ['the same text, the shared place'] });
    plan.files.push({ display: '~/.gemini/AGENTS.md', kind: 'link', list: [`→ ${sharedP}`] });
    plan.ops.push({ t: 'move', from: agyP, to: sharedP, file: true });
    plan.ops.push({ t: 'link', path: agyP, target: sharedP, file: true });
    notes.push(claudeInstructions(plan, sharedP));
  }
  plan.warnings.push(...notes.filter(Boolean).map((n) => `${n}.`));
}

// ── skills ───────────────────────────────────────────────────────────────────────────────────────────────────────

const sharedSkills = () => path.join(contextPaths().agentsHome, 'skills');

/** Hermes reads ~/.agents/skills through skills.external_dirs (`hermes config set`). */
function hermesExternal(plan, notes) {
  if (plan.ops.some((o) => o.verify === 'hermes-external')) return;
  const S = sharedSkills();
  const raw = yamlList(hermesText(), 'skills', 'external_dirs');
  if (raw.some((e) => expand(e) === S || realOr(expand(e)) === realOr(S))) return;
  const c = cliOf(defaultHermesCommand());
  if (!c.ok) return notes.push(`Hermes: "${c.first}" is not installed here – or add ~/.agents/skills to skills.external_dirs in ~/.hermes/config.yaml by hand`);
  const value = JSON.stringify([...raw, S]);
  plan.commands.push(`${c.first} config set skills.external_dirs '${value}'`);
  plan.files.push({ display: '~/.hermes/config.yaml', kind: 'modify', list: [`skills.external_dirs += ${show(S)} (written by Hermes itself; a copy goes to ~/.domek/backup)`] });
  plan.warnings.push('Not confirmed that "hermes config set" takes a list: if Hermes stores it differently, domek.sh puts config.yaml back and says so – then add it by hand (skills: → external_dirs: → - ~/.agents/skills). Hermes then sees EVERY skill in ~/.agents/skills.');
  plan.ops.push({ t: 'cmd', which: 'hermes-config', argv: [c.argv0, ...c.pre, 'config', 'set', 'skills.external_dirs', value], verify: 'hermes-external', dir: S });
}
/** agy reads ~/.agents/skills through ~/.gemini/config/skills.json ({ entries: [{ path }] }). */
function agySkillsJson(plan, notes) {
  const S = sharedSkills();
  const f = path.join(contextPaths().agyConfig, 'skills.json');
  const st = H.lstatOr(f);
  if (st && (st.isSymbolicLink() || !st.isFile())) return notes.push('Antigravity: ~/.gemini/config/skills.json is a symlink – add ~/.agents/skills there by hand');
  const before = H.readText(f);
  let data = {};
  if (before != null && before.trim()) {
    try {
      data = JSON.parse(before);
    } catch {
      return notes.push('Antigravity: ~/.gemini/config/skills.json is not valid JSON – fix it first');
    }
    if (!isObj(data)) return notes.push('Antigravity: ~/.gemini/config/skills.json is not a JSON object – fix it first');
  }
  const entries = Array.isArray(data.entries) ? data.entries : [];
  if (entries.some((e) => (typeof e === 'string' ? e : e?.path) && expand(typeof e === 'string' ? e : e.path) === S)) return;
  const after = JSON.stringify({ ...data, entries: [...entries, { path: S }] }, null, 2) + '\n';
  plan.files.push({ display: '~/.gemini/config/skills.json', kind: st ? 'modify' : 'create', diff: H.lineDiff(before, after) });
  plan.warnings.push('The format of agy\'s skills.json ({ entries: [{ path }] }) is taken from its docs – not tested with a real agy. agy then sees EVERY skill in ~/.agents/skills.');
  plan.ops.push(st ? { t: 'write', path: f, text: after, expectHash: H.sha(before) } : { t: 'write', path: f, text: after, create: true });
}

/** The skill `n` in ~/.agents/skills/n: there already, or moved from Claude's / agy's folder with a symlink left behind. */
function ensureShared(plan, row, n) {
  const P = contextPaths();
  const target = path.join(sharedSkills(), n);
  if (fs.existsSync(path.join(target, 'SKILL.md'))) return { ok: true, target };
  if (H.lstatOr(target)) return (plan.blocked = `~/.agents/skills/${n} exists but has no SKILL.md – fix it by hand.`), { ok: false };
  const movable = [path.join(P.claudeDir, 'skills'), path.join(P.agyConfig, 'skills'), path.join(P.gemini, 'skills'), path.join(P.gemini, 'antigravity-cli', 'skills')];
  const src = row.sources.find((s) => s.kind === 'dir' && s.hash && movable.includes(s.root) && path.dirname(s.path) === s.root);
  if (!src) return (plan.blocked = `${n} is only in ${row.sources.map((s) => s.display).join(', ')} – domek.sh moves only a skill folder of Claude or agy. Copy it to ~/.agents/skills/${n} by hand, then Apply again.`), { ok: false };
  plan.files.push({ display: `${src.display}/ → ~/.agents/skills/${n}/`, kind: 'move', list: H.filesOf(src.path) });
  plan.files.push({ display: src.display, kind: 'link', list: [`→ ${target}`] });
  plan.ops.push({ t: 'move', from: src.path, to: target }, { t: 'link', path: src.path, target });
  if (src.root !== movable[0]) plan.warnings.push('Whether agy follows a symlinked skill folder is not confirmed – it also gets ~/.agents/skills through skills.json.');
  return { ok: true, target, moved: src };
}

function planShareSkill(ctx, plan) {
  const { scan, prop } = ctx;
  const n = prop.item;
  if (!H.safeName(n)) return (plan.blocked = 'Not a plain skill folder name.');
  const row = scan.skills.find((r) => r.scope === 'global' && r.name === n);
  if (!row) return 'unchanged';
  const missing = (prop.agents || []).filter((id) => row.agents[id]?.state === 'no');
  if (!missing.length) return 'unchanged';
  plan.summary = `Keeps ${n} in ~/.agents/skills (the shared place) and lets ${missing.map((id) => L[id]).join(' and ')} read it: Claude through a symlink in ~/.claude/skills, Hermes through skills.external_dirs, agy through ~/.gemini/config/skills.json.`;
  const sh = ensureShared(plan, row, n);
  if (!sh.ok) return;
  const notes = [];
  if (missing.includes('claude')) {
    const l = path.join(contextPaths().claudeDir, 'skills', n);
    if (sh.moved?.path === l) {
      // moved from there: the symlink left behind is Claude's
    } else if (H.lstatOr(l)) notes.push(`Claude Code: ${show(l)} already exists – nothing is overwritten`);
    else {
      plan.files.push({ display: show(l), kind: 'link', list: [`→ ${sh.target}`] });
      plan.ops.push({ t: 'link', path: l, target: sh.target });
    }
  }
  if (missing.includes('antigravity')) agySkillsJson(plan, notes);
  if (missing.includes('hermes')) hermesExternal(plan, notes);
  cmdsLast(plan);
  if (!plan.ops.length) plan.blocked = notes.join('. ') + '.';
  else plan.warnings.push(...notes.map((x) => `${x}.`));
}

function planReplaceImported(ctx, plan) {
  const { scan, prop } = ctx;
  const n = prop.item;
  const row = scan.skills.find((r) => r.scope === 'global' && r.name === n);
  const imp = row?.sources.find((s) => s.importedCopy);
  if (!imp) return 'unchanged';
  if (imp.kind !== 'dir') return (plan.blocked = `${imp.display} is not a plain folder – remove it by hand.`);
  plan.summary = `Removes the one-off copy that "hermes migrate claude-code" made (${imp.display}; it goes to the copy folder, Undo brings it back) and lets Hermes read the shared ~/.agents/skills/${n} instead – one source, changes reach every agent.`;
  const sh = ensureShared(plan, row, n);
  if (!sh.ok) return;
  const notes = [];
  const a = H.readText(path.join(imp.path, 'SKILL.md'));
  const b = H.readText(path.join(sh.moved ? sh.moved.path : sh.target, 'SKILL.md'));
  plan.files.push({ display: `${imp.display}/`, kind: 'stash', ...(a !== b ? { diff: H.lineDiff(a, b) } : { list: ['the same SKILL.md as the shared one'] }) });
  if (a !== b) plan.warnings.push('The Hermes copy differs from the shared one (the diff: Hermes copy → shared). It is kept in the copy folder; Undo brings it back.');
  plan.ops.push({ t: 'stash', path: imp.path, expectTree: H.treeHash(imp.path) });
  hermesExternal(plan, notes);
  cmdsLast(plan);
  plan.warnings.push(...notes.map((x) => `${x}.`));
}

/** compare-skill (project and global): the chosen copy stays, the other plain folders become symlinks to it. */
export function planCompareSkill(ctx, plan, choice) {
  const { scan, prop, global } = ctx;
  const n = prop.item;
  const row = scan.skills.find((r) => r.scope === (global ? 'global' : 'project') && r.name === n);
  if (!row || row.identical) return 'unchanged';
  const cands = row.sources.filter((s) => s.hash && (s.kind === 'dir' || s.kind === 'link'));
  const tags = (s) => [s.kind === 'link' ? 'link' : null, s.importedCopy ? 'hermes migrate copy' : null, s.bundled ? 'bundled with Hermes' : null].filter(Boolean);
  plan.choices = cands.map((s) => ({ id: s.display, label: `${s.display}${tags(s).length ? ` (${tags(s).join(', ')})` : ''}`, entry: `${s.kind === 'link' ? `→ ${s.linkTarget}` : 'folder'} · SKILL.md ${s.hash}${s.description ? '' : ' · no description'}` }));
  plan.summary = `The copies of ${n} differ. Pick the one that stays: the other folders go to the copy folder (Undo brings them back) and become symlinks to it. Symlinks to somewhere else and skills bundled with Hermes are only listed.`;
  const chosen = cands.find((s) => s.display === choice);
  if (!chosen) return (plan.blocked = 'Pick which copy stays.');
  plan.choice = chosen.display;
  let chosenReal;
  try {
    chosenReal = fs.realpathSync(chosen.path);
  } catch {
    return (plan.blocked = `${chosen.display} cannot be read.`);
  }
  const chosenText = H.readText(path.join(chosenReal, 'SKILL.md'));
  const notes = [];
  for (const s of cands) {
    if (s === chosen || realOr(s.path) === chosenReal) continue;
    if (s.bundled) notes.push(`${s.display}: bundled with Hermes – not changed.`);
    else if (s.kind === 'link') notes.push(`${s.display}: a symlink to ${s.linkTarget} – change it by hand.`);
    else {
      const target = global ? chosenReal : path.relative(path.dirname(s.path), chosenReal);
      plan.files.push({ display: `${s.display}/`, kind: 'replace', diff: H.lineDiff(H.readText(path.join(s.path, 'SKILL.md')), chosenText), list: [`→ ${target}`] });
      plan.ops.push({ t: 'stash', path: s.path, expectTree: H.treeHash(s.path) }, { t: 'link', path: s.path, target });
    }
  }
  if (!plan.ops.length) plan.blocked = notes.join(' ') || 'Nothing that domek.sh can change here.';
  else plan.warnings.push(...notes, 'Only SKILL.md is shown in the diff – other files of a replaced folder are kept in the copy folder too.');
}

function planInstallZenobot(ctx, plan) {
  const { scan, prop } = ctx;
  const row = scan.skills.find((r) => r.scope === 'global' && r.name === prop.item);
  const missing = (prop.agents || []).filter((id) => !row || row.agents[id]?.state === 'no');
  if (!missing.length) return 'unchanged';
  const text = H.readText(SKILL_SOURCE);
  if (text == null) return (plan.blocked = 'skill/SKILL.md of this domek.sh cannot be read.');
  const notes = [];
  for (const id of missing) {
    const p = skillPath(id);
    if (H.lstatOr(path.dirname(p))) notes.push(`${L[id]}: ${show(path.dirname(p))} is there but the agent does not see it – domek skill install --agent ${id} replaces it (with a copy)`);
    else {
      plan.files.push({ display: show(p), kind: 'create', list: ['the domek skill (skill/SKILL.md of this domek.sh)'] });
      plan.ops.push({ t: 'write', path: p, text, create: true });
    }
  }
  plan.summary = `Installs the domek skill (create and edit automations) for ${missing.map((id) => L[id]).join(' and ')} – in each agent's own skills folder, as "domek skill install" does; domek.sh's update keeps it current.`;
  if (!plan.ops.length) plan.blocked = notes.join('. ') + '.';
  else plan.warnings.push(...notes.map((x) => `${x}.`));
}

export const GLOBAL_HANDLERS = {
  'link-global-instructions': planLinkInstructions,
  'shared-global-instructions': planSharedInstructions,
  'share-global-skill': planShareSkill,
  'replace-imported-copy': planReplaceImported,
  'compare-skill': planCompareSkill,
  'install-zenobot-skill': planInstallZenobot,
  'add-mcp': planAddMcp,
  'compare-mcp': planCompareMcp,
};
