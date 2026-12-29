// 260 e3: the desktop app's window works on another computer – the number in the Dock, the notch and the system
// notifications are of all computers, as when the page works on this one (e4). The page shows the other one's sessions, so what these need is
// asked of this computer here; a click on them leads to the computer they are about (far-link.js onAction, machines.js openLink). Nothing of it runs in a browser
// (Web Push does it there) or while the page works on the main computer (chat.js updateTitle, data.js syncNotch).
import { ctx } from './ctx.js';
import { farRows, inboxCount, mergeItems } from './decisions-model.js';

const EVERY_MS = 5000;

/** @param {any} [app] the preload's methods of this computer */
export function initMainWatch(app = window.ccsApp) {
  if (!app || !window.zbMachine?.app || !window.zbMachine.id) return null;
  const cursor = { since: undefined, boot: undefined };
  const unread = new Set(); // as data.js trackBackgroundAttention: finished since we look, plus the marks kept by hand
  const states = new Map();
  let left = []; // the sessions left alone – part of the Inbox's count (they change slowly: asked once a minute)
  let leftAt = 0;
  let notchOn = false;
  let sig = '';
  let busy = false;

  async function look() {
    if (busy) return;
    busy = true;
    try {
      const a = await app.active({ inboxSince: cursor.since, inboxBoot: cursor.boot });
      if (!a) return;
      const far = farRows(await app.otherInboxes?.({}).catch(() => null), null);
      if (Date.now() - leftAt > 60_000) {
        leftAt = Date.now();
        const [p, s] = await Promise.all([app.assistantPings({ openOnly: true }), app.assistantStale({ scan: false })]).catch(() => []);
        left = mergeItems(p?.pings || [], (s?.items || []).filter((x) => x.state === 'open'), undefined, []);
      }
      const active = a.active || [];
      app.setBadge(inboxCount({ inbox: a.inbox || 0, drafts: a.assistantDrafts || 0, items: [...left, ...mergeItems([], [], undefined, [], far)] }), active.filter((x) => x.state === 'working').length);
      window.zbSideTree?.trackUnread?.(unread, states, { active });
      if (notchOn && window.zbNotch) {
        const marks = a.unreadMarks || [];
        const d = window.zbNotch.summarize(active, { unreadOf: (x) => unread.has(window.zbSideTree?.tabKeyOf(x) || '') || marks.includes(window.zbSideTree?.markKeyOf(x)), far });
        const next = JSON.stringify(d);
        if (next !== sig) (sig = next), app.notchData(d);
      }
      const ev = a.inboxEvents;
      if (!ev) return;
      cursor.since = ev.seq ?? cursor.since;
      cursor.boot = ev.boot ?? cursor.boot;
      for (const e of Array.isArray(ev.events) ? ev.events : []) {
        if (ctx.ux.getPref?.('sound')) ctx.ux.playChime?.('inbox');
        if (ctx.ux.notifyOn?.(false)) app.notify({ title: e.title, body: e.body || '', tag: e.pingHref || e.href || 'inbox' })?.catch?.(() => {});
      }
    } catch {
      // the next look tries again
    } finally {
      busy = false;
    }
  }
  const notch = (r) => {
    notchOn = !!r?.enabled;
    sig = '';
    if (notchOn) look();
  };
  app.notch().then(notch, () => {});
  app.onNotchChanged(notch);
  app.onNotchTick(look); // a hidden window's own timers are throttled
  app.onChanged(look);
  setInterval(look, EVERY_MS);
  look();
  return look;
}
