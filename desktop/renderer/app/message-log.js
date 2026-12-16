// The page's side of the message log (src/sessions/message-log.js on the server): what never reached the server is kept
// in localStorage and told once the connection is back; the bubbles of an ended session ask what became of them.
import { ctx } from './ctx.js';
import { offline } from './helpers.js';

const reports = window.zbMsgOut.store(window.localStorage, 'zb.msgreport.v1'); // message id -> [report]
const canReport = () => typeof window.ccs.messageReport === 'function';

/** A message that was not sent: { id, text, at?, kind, via, dir, runId, agent, title, reason } → the log, now or later. */
export function reportMsg(item) {
  if (!canReport() || !item?.id || !item.dir || !item.text) return;
  reports.set(item.id, [{ at: Date.now(), ...item }]);
  flushMsgReports();
}
let flying = false;
export async function flushMsgReports() {
  if (flying || !canReport() || offline() || window.ccs.connected?.() === false) return;
  flying = true;
  try {
    const list = reports.scopes().map((id) => reports.get(id)[0]).filter(Boolean).slice(0, 50);
    if (list.length && (await window.ccs.messageReport(list))?.ok) for (const it of list) reports.set(it.id, []);
    await reportLeft();
  } catch {
    // no connection / an older server: next time
  } finally {
    flying = false;
  }
}
/**
 * Messages kept on this device for a session nobody opened again here (its window closed, the session ended): nothing on
 * the screen shows them, so the log does. Told once – dismissed there, they do not come back.
 */
async function reportLeft() {
  const shown = new Set([...ctx.terms.values()].flatMap((t) => (t.mOut || []).map((o) => o.id)));
  for (const scope of ctx.outStore.scopes()) {
    const saved = ctx.outStore.get(scope);
    const left = saved.filter((s) => s?.ref?.dir && !s.reported && !s.sentAt && !shown.has(s.id));
    if (!left.length) continue;
    const r = await window.ccs.messageReport(left.map((s) => ({ ...s.ref, id: s.id, text: s.text, at: s.at, via: 'messages', reason: s.queued ? 'no connection – it still waits on that device, open the conversation there to send it' : s.error || 'not sent' })));
    if (!r?.ok) return;
    const ids = new Set(left.map((s) => s.id));
    ctx.outStore.set(scope, ctx.outStore.get(scope).map((s) => (ids.has(s.id) ? { ...s, reported: true } : s)));
  }
}
/** { <id>: { state, reason } } of these messages from the log; null: an older server / no answer. */
export async function msgStates(ids) {
  try {
    const r = await window.ccs.messageLog({ ids });
    return r?.ok ? Object.fromEntries([...r.messages.filter((m) => m.state !== 'pending').map((m) => [m.id, { state: m.state, reason: m.reason }]), ...(r.removed || []).map((id) => [id, { state: 'removed' }])]) : null;
  } catch {
    return null;
  }
}
/** Removed / taken back by the user. */
export function forgetMsg(id) {
  reports.set(id, []);
  window.ccs.messageLogRemove?.(id)?.catch?.(() => {});
}
/** Its text was edited and goes out as another message: what did not arrive is replaced; one that did (only the answer got lost) stays. */
export async function replaceMsg(id) {
  reports.set(id, []);
  if ((await msgStates([id]))?.[id]?.state === 'failed') forgetMsg(id);
}
// ---------- a chat's text that was not sent and came back to its field: sent again it keeps its id, also after a reload ----------
const retries = window.zbMsgOut.store(window.localStorage, 'zb.chatretry.v1'); // "<dir>\n<chat id>" -> [{ text, mid }]
const retryScope = (dir, id) => `${dir}\n${id}`;
export const chatRetry = (dir, id) => (dir && id && retries.get(retryScope(dir, id))[0]) || null;
export const setChatRetry = (dir, id, r) => dir && id && retries.set(retryScope(dir, id), r ? [r] : []);
setTimeout(flushMsgReports, 12_000); // the windows of the last visit are open again by then
