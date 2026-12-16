// Pure event-to-entry formatting for chat and Messages views.
// Extracted below src/agents/* and *-live.js so live readers do not import src/chat.js.
import { AGENT_TOOL } from '../agents/meta.js';
import { BG_TEXT_RE, monitorOf, cronOf } from './transcript-utils.js';
import { budgetHintFor } from '../agents/hermes-config.js';
import { toolArg, short, systemMark } from './transcript.js';
import { delegateAgent, DELEGATE_TOOL } from '../agents/hermes-subagents.js';
import { backgroundCall } from '../bg/hermes.js';
import { conversationMark } from './live-session.js';

const oneLine = (s, n) => {
  const t = String(s || '').replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n - 1) + '…' : t;
};

/** A background command's card – its description (else the command, shortened) and the command. */
const shellOf = (b) => ({ id: b.id, description: oneLine(b.description || b.command, 160), command: String(b.command).slice(0, 4000) });

/** "Command running in background with ID: X. Output is being written to: P" – a stream without toolUseResult. */
function bgFromText(content) {
  const m = BG_TEXT_RE.exec(String(content || ''));
  return m ? { taskId: m[1], ...(m[2] ? { outputPath: m[2] } : {}) } : null;
}

/**
 * Stream events → simple entries for the chat / Messages view (thinking dropped, tool calls paired with their results):
 * { role:'user'|'assistant', text } · { type:'tool', name, summary, ok (null = no result yet), error? } ·
 * { type:'result', ok, costUsd, durationMs, error? } · { type:'note', kind:'stopped'|'error'|'hint', text }
 */
export function chatEntries(events) {
  const out = [];
  const tools = new Map();
  const pending = []; // calls without an id, waiting for their result
  let hinted = false; // one hint per turn
  let hbg = null;
  const hint = (text) => {
    const h = !hinted && budgetHintFor(text);
    if (h) {
      hinted = true;
      out.push({ type: 'note', kind: 'hint', text: h });
    }
  };
  for (const ev of events) {
    if (!ev || typeof ev !== 'object') continue;
    if (ev.parent_tool_use_id) continue; // a sub-agent's own messages and tools – folded into its Task call
    if (ev.type === 'zenobot' && ev.subtype === 'hint') {
      if (!hinted) out.push({ type: 'note', kind: 'hint', text: String(ev.text || '') });
      hinted = true;
    } else if (ev.type === 'user' && ev.ccsPrompt && !ev.zenobotContinue && systemMark((ev.message?.content || []).find((c) => c?.type === 'text')?.text)) {
      const t = (ev.message?.content || []).filter((c) => c?.type === 'text').map((c) => c.text).join('\n').trim();
      out.push({ type: 'mark', kind: systemMark(t), text: t });
    } else if (ev.type === 'user' && ev.ccsPrompt) {
      hinted = false;
      const t = (ev.message?.content || []).filter((c) => c?.type === 'text').map((c) => c.text).join('\n');
      const att = Array.isArray(ev.attachments) ? ev.attachments.filter((f) => f && typeof f.path === 'string').map(({ name, path: p, size, kind }) => ({ name: String(name || ''), path: p, size: size ?? null, kind: kind || 'file' })) : [];
      const imgs = Array.isArray(ev.images) ? ev.images.filter((x) => x && typeof x.path === 'string').map(({ n, path: p }) => ({ n: Number(n), path: p })) : [];
      out.push({ role: 'user', text: t, ...(ev.from === 'assistant' ? { from: 'assistant' } : {}), ...(att.length ? { attachments: att } : {}), ...(imgs.length ? { images: imgs } : {}) });
    } else if (ev.type === 'zenobot' && ev.subtype === 'files' && Array.isArray(ev.files)) {
      const files = ev.files.filter((f) => f && typeof f.path === 'string').map(({ path: p, name, size, kind, source }) => ({ path: p, name: String(name || ''), size: size ?? null, kind: kind || 'file', source: source === 'outbox' ? 'outbox' : 'edited' }));
      const prev = out.findLastIndex((x, i) => x.type === 'files' && !out.slice(i).some((y) => y.role === 'user'));
      if (prev >= 0) out.splice(prev, 1);
      if (files.length) out.push({ type: 'files', files });
    } else if (ev.type === 'assistant' && Array.isArray(ev.message?.content)) {
      for (const c of ev.message.content) {
        if (c?.type === 'text' && typeof c.text === 'string' && c.text.trim()) out.push({ role: 'assistant', text: c.text.trim() });
        else if (c?.type === 'tool_use' && c.name === 'SubagentHandback' && typeof c.input?.message === 'string' && c.input.message.trim()) {
          out.push({ role: 'assistant', text: c.input.message.trim() });
        } else if (c?.type === 'tool_use') {
          const e = { type: 'tool', name: String(c.name || 'tool'), summary: toolArg(c.input), ok: null };
          if (AGENT_TOOL.test(e.name) && c.id) e.agent = { id: String(c.id), type: oneLine(c.input?.subagent_type || 'general-purpose', 60), description: oneLine(c.input?.description || '', 160) };
          else if (e.name === DELEGATE_TOOL && c.id) e.agent = delegateAgent(c.id, c.input) || undefined;
          else if (c.id && (hbg = backgroundCall(e.name, c.input))) e.shell = { id: String(c.id), command: hbg.command, description: '', hermes: true };
          else if (c.ccsAgent && c.id) e.agent = { id: String(c.id), type: oneLine(c.ccsAgent.type || 'subagent', 60), description: oneLine(c.ccsAgent.description || '', 160), background: true };
          else if ((e.name === 'Bash' || c.ccsShell === true) && c.id && typeof c.input?.command === 'string') {
            Object.defineProperty(e, 'bash', { value: { id: String(c.id), command: c.input.command, description: typeof c.input.description === 'string' ? c.input.description : '' }, enumerable: false, writable: true });
            if (c.input.run_in_background === true) e.shell = shellOf(e.bash);
          } else if (e.name === 'Monitor' && c.id) {
            const cmd = typeof c.input?.command === 'string' ? c.input.command : '';
            Object.defineProperty(e, 'mon', { value: { id: String(c.id), command: cmd.slice(0, 4000), description: oneLine(c.input?.description || cmd, 160) }, enumerable: false, writable: true });
          } else if (e.name === 'CronCreate' && c.id) {
            Object.defineProperty(e, 'cronIn', { value: { id: String(c.id), prompt: oneLine(c.input?.prompt || '', 300), cron: oneLine(c.input?.cron || '', 60) }, enumerable: false, writable: true });
          } else if ((e.name === 'TaskStop' || e.name === 'KillShell' || e.name === 'CronDelete') && c.id) {
            const t = c.input?.task_id ?? c.input?.shell_id ?? (e.name === 'CronDelete' ? c.input?.id : undefined);
            if (typeof t === 'string' && t) e.stopTask = oneLine(t, 60);
          }
          if (c.id) tools.set(c.id, e);
          else pending.push(e);
          out.push(e);
        }
      }
    } else if (ev.type === 'user' && Array.isArray(ev.message?.content)) {
      for (const c of ev.message.content) {
        if (c?.type !== 'tool_result') continue;
        let e = c.tool_use_id ? tools.get(c.tool_use_id) : null;
        if (!e && !c.tool_use_id) {
          let i = pending.length - 1;
          while (i >= 0 && c.name && pending[i].name !== c.name) i--;
          if (i < 0) i = pending.length - 1;
          if (i >= 0) e = pending.splice(i, 1)[0];
        }
        const content = Array.isArray(c.content) ? c.content.map((x) => x?.text || '').join(' ') : c.content;
        if (e) {
          e.ok = !c.is_error;
          if (e.agent && c.ccsAsync) {
            e.agent.background = true;
            if (c.ccsAgentId) e.agent.agentId = c.ccsAgentId;
          }
          if (e.agent?.hermes && /"mode"\s*:\s*"background"/.test(String(content || ''))) e.agent.background = true;
          if (e.bash && !c.is_error) {
            const bg = c.ccsBg === false ? null : c.ccsBg || bgFromText(content);
            if (bg?.taskId) e.shell = { ...(e.shell || shellOf(e.bash)), taskId: oneLine(bg.taskId, 40), ...(bg.outputPath ? { outputPath: String(bg.outputPath) } : {}), ...(bg.at ? { startedAt: bg.at } : {}) };
            else delete e.shell;
          }
          if (e.mon && !c.is_error) {
            const m = c.ccsMon || monitorOf(null, content);
            if (m) e.shell = { ...e.mon, kind: 'monitor', taskId: oneLine(m.taskId, 40), timeoutMs: m.timeoutMs ?? null, persistent: !!m.persistent, ...(m.at ? { startedAt: m.at } : {}) };
          }
          if (e.cronIn && !c.is_error) {
            const j = c.ccsCron || cronOf(null, content);
            if (j) e.cron = { ...e.cronIn, taskId: oneLine(j.taskId, 40), schedule: oneLine(j.schedule || e.cronIn.cron, 120), recurring: j.recurring !== false, durable: !!j.durable, ...(j.maxAgeMs ? { maxAgeMs: j.maxAgeMs } : {}), ...(j.nextFireAt ? { nextFireAt: j.nextFireAt } : {}), ...(j.at ? { startedAt: j.at } : {}) };
          }
          if (e.shell && c.is_error) delete e.shell;
          if (e.shell?.hermes && !/Background process started/i.test(String(content || ''))) delete e.shell;
          if (c.is_error) e.error = short(content || 'error', 200);
        }
        hint(content);
      }
    } else if (ev.type === 'result') {
      hint(ev.error || ev.result);
      const ok = !ev.is_error && ev.subtype === 'success';
      out.push({ type: 'result', ok, costUsd: ev.total_cost_usd ?? null, durationMs: ev.duration_ms ?? null, ...(ok ? {} : { error: short(ev.error || ev.result || ev.subtype || 'error', 300) }) });
    } else if (ev.type === 'zenobot' && (ev.subtype === 'compact' || ev.subtype === 'interrupted')) {
      out.push({ type: 'mark', kind: ev.subtype, text: String(ev.text || '') });
    } else if (ev.type === 'zenobot' && ev.subtype === 'session') {
      out.push(conversationMark(ev.source || null));
    } else if (ev.type === 'zenobot' && (ev.subtype === 'stopped' || ev.subtype === 'error')) {
      if (ev.subtype === 'stopped' && out.at(-1)?.type === 'result' && !out.at(-1).ok) out.pop();
      out.push({ type: 'note', kind: ev.subtype, text: String(ev.text || ev.subtype) });
    }
  }
  return out;
}

/**
 * A terminal session gives no "busy" signal: its turn is in progress while the last entry is the user's message or a
 * tool call (no answer text after it yet). The chat view uses run.status instead.
 */
export function turnInProgress(entries) {
  const last = entries[entries.length - 1];
  return !!last && (last.role === 'user' || last.type === 'tool');
}
