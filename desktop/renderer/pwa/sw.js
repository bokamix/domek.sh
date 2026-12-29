// domek.sh service worker (domek serve only – the desktop app never loads it).
// Caches only the static shell (page, scripts, styles, icons), network first: the cache is used only when the
// server cannot be reached. The API, the WebSocket, the token/login page and any address with a query string
// always go to the network and are never stored. domek serve replaces __VERSION__ with a hash of the shell files,
// so a new version installs a new worker and the old cache is deleted.
const CACHE = 'ccs-shell-__VERSION__';
const SHELL = new Set([
  '',
  'index.html',
  'app.js',
  'app/machine-split.js',
  'app/machine.js',
  'app/machines.js',
  'app/far-inbox.js',
  'app/far-link.js',
  'app/main-watch.js',
  'app/ctx.js',
  'app/helpers.js',
  'app/updates-onboarding.js',
  'app/settings.js',
  'app/phone-pairing.js',
  'app/agents-modal.js',
  'app/palette.js',
  'app/right-panel.js',
  'app/panel-model.js',
  'app/panel-rows.js',
  'app/file-editor.js',
  'app/file-manage.js',
  'app/file-search.js',
  'vendor/codemirror.js',
  'app/phone-gestures.js',
  'app/motion.js',
  'app/sidebar.js',
  'app/session-hop.js',
  'app/automation-examples.js',
  'app/overview.js',
  'app/pr-review.js',
  'app/automations.js',
  'app/context-apply.js',
  'app/tabs.js',
  'app/inbox-pilot.js',
  'app/message-log.js',
  'app/not-delivered.js',
  'app/briefing.js',
  'app/brief-list.js',
  'app/assistant-panel.js',
  'app/decisions-model.js',
  'app/decisions.js',
  'app/automation-edit.js',
  'app/projects.js',
  'app/data.js',
  'app/chat.js',
  'app/conversation.js',
  'app/computers.js',
  'app/conversation-files.js',
  'app/term-links.js',
  'app/terminal.js',
  'app/start-input.js',
  'app/terminal-touch.js',
  'app/a11y-keys.js',
  'app/terminal-files.js',
  'app/new-automation.js',
  'web-api.js',
  'offline-store.js',
  'diag.js',
  'term-kit.js',
  'gestures.js',
  'viewport.js',
  'viewer.js',
  'tab-scope.js',
  'project-split.js',
  'notch-model.js',
  'plain-errors.js',
  'timeline.js',
  'whats-new.js',
  'usage.js',
  'assistant.js',
  'msg-out.js',
  'dictation.js',
  'dictation-worklet.js',
  'qr.js',
  'ux-plus.js',
  'icons.js',
  'style.css',
  'styles/01-tokens-layout.css',
  'styles/02-views-terminal-chat.css',
  'styles/03-surface-theme-mobile.css',
  'styles/04-inbox-files-sessions.css',
  'styles/05-sidebar-overview-a11y.css',
  'styles/06-automations-theme-polish.css',
  'styles/07-ux-polish-tree-pilot.css',
  'styles/08-timeline-assistant-features.css',
  'styles/09-assistant-panel.css',
  'styles/10-decisions.css',
  'styles/11-phone-ergonomics.css',
  'styles/11-file-editor.css',
  'styles/12-new-automation.css',
  'styles/13-palettes.css',
  'styles/14-overview-flat.css',
  'styles/15-motion.css',
  'styles/16-side-tree.css',
  'styles/17-computers.css',
  'styles/18-machines.css',
  'styles/19-file-manage.css',
  'styles/20-right-panel.css',
  'styles/21-start-input.css',
  'manifest.webmanifest',
  'icons/icon-192.png',
  'icons/icon-512.png',
  'icons/icon-maskable-512.png',
  'icons/apple-touch-icon.png',
  'icons/favicon.png',
  'node_modules/@xterm/xterm/css/xterm.css',
  'node_modules/@xterm/xterm/lib/xterm.js',
  'node_modules/@xterm/addon-fit/lib/addon-fit.js',
]);
const scope = new URL(self.registration.scope);
const NET_WAIT_MS = 3500;
let slowUntil = 0; // the server just did not answer in time: the next shell files come from the cache at once

/** A real 200 of the shell – never the 401 token page, a redirect or an error. */
const cacheable = (res) => res.status === 200 && !res.redirected && res.type === 'basic';

self.addEventListener('install', (e) => {
  self.skipWaiting();
  // fill the cache right away (the page that registered us is signed in); a file that fails is just skipped
  e.waitUntil(
    caches.open(CACHE).then((c) =>
      Promise.all(
        [...SHELL].map(async (rel) => {
          try {
            const res = await fetch(new URL(rel, scope), { cache: 'no-store', credentials: 'same-origin' });
            if (cacheable(res)) await c.put(new URL(rel, scope), res);
          } catch {}
        }),
      ),
    ),
  );
});
self.addEventListener('activate', (e) => {
  e.waitUntil(
    (async () => {
      for (const k of await caches.keys()) if (k.startsWith('ccs-shell-') && k !== CACHE) await caches.delete(k);
      await self.clients.claim();
    })(),
  );
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== scope.origin || !url.pathname.startsWith(scope.pathname) || url.search) return;
  const rel = url.pathname.slice(scope.pathname.length);
  if (!SHELL.has(rel)) return; // api/…, ws, anything else: the browser handles it, no cache
  e.respondWith(
    (async () => {
      const net = fetch(req).then((res) => {
        // 153: the token was refused (rotated – the phone unpaired): the state web-api.js kept here goes too
        if (res.status === 401 && (rel === '' || rel === 'index.html')) {
          try {
            const name = `domek-offline:${scope.pathname}`;
            self.indexedDB?.deleteDatabase(name);
            // 260: and what was kept of the computers behind it
            self.indexedDB?.databases?.().then((l) => l.forEach((d) => d.name?.startsWith(`${name}@`) && self.indexedDB.deleteDatabase(d.name)), () => {});
          } catch {}
        }
        if (cacheable(res)) {
          const copy = res.clone();
          e.waitUntil(caches.open(CACHE).then((c) => c.put(req, copy)));
        }
        return res;
      });
      // a server that cannot be reached often does not fail – it just never answers (a phone away from Tailscale):
      // after a few seconds the cached copy is used (the network answer, if it still comes, refreshes the cache)
      const late = new Promise((ok) => setTimeout(() => ok(null), Date.now() < slowUntil ? 0 : NET_WAIT_MS));
      try {
        const first = await Promise.race([net, late]);
        if (first) {
          slowUntil = 0;
          return first;
        }
        slowUntil = Date.now() + 15000;
        const hit = await caches.match(req, { cacheName: CACHE });
        if (hit) {
          e.waitUntil(net.catch(() => {}));
          return hit;
        }
        return await net;
      } catch (err) {
        const hit = await caches.match(req, { cacheName: CACHE });
        if (hit) return hit;
        throw err;
      }
    })(),
  );
});

// Web Push (src/webpush.js). The message is Declarative Web Push JSON (web_push 8030): iOS 18.4+ shows it on its
// own (navigate + app_badge); here, or when iOS wakes us anyway, we show the same notification and set the badge.
// Always show one: a push with no notification gets the site's push permission taken away.
self.addEventListener('push', (e) => {
  let m = null;
  try {
    m = e.data ? e.data.json() : null;
  } catch {}
  const n = (m && m.notification) || {};
  const zb = (m && m.zb) || {};
  const badge = Number.isInteger(m && m.app_badge) ? m.app_badge : n.app_badge != null && /^\d+$/.test(String(n.app_badge)) ? Number(n.app_badge) : null;
  e.waitUntil(
    (async () => {
      try {
        if (badge != null && self.navigator.setAppBadge) await (badge ? self.navigator.setAppBadge(badge) : self.navigator.clearAppBadge());
      } catch {}
      // the tag of 091's in-page notification for the same item: it replaces it, never shows twice
      await self.registration.showNotification(n.title || 'domek.sh', {
        body: n.body || (m ? '' : 'An agent is waiting for you'),
        tag: n.tag || 'zenobot',
        icon: new URL('icons/icon-192.png', scope).href,
        badge: new URL('icons/icon-192.png', scope).href,
        data: { href: typeof zb.href === 'string' ? zb.href : '#inbox', navigate: n.navigate || null },
      });
    })(),
  );
});

// A click opens what the notification is about: an open domek.sh window is focused and told the #open/… link (web-api.js
// sets it as its hash); with none, a new window at that link. 091's notifications carry no href: just focus.
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const href = (e.notification.data && e.notification.data.href) || '';
  const safe = /^#(at\/cmp_[a-f0-9]+\/)?(open\/|inbox$)/.test(href) ? href : ''; // at/<id>/: on another computer (260)
  e.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(async (list) => {
      const mine = list.filter((c) => c.url.startsWith(scope.href));
      const c = mine.find((x) => x.focused) || mine.find((x) => x.visibilityState === 'visible') || mine[0] || list[0];
      if (c && 'focus' in c) {
        if (safe) c.postMessage({ type: 'zb-open', href: safe });
        return c.focus();
      }
      return self.clients.openWindow?.(scope.href + safe);
    }),
  );
});
