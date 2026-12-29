// The notification channels of domek serve that work with no page open, fed by its Inbox events (src/notify/inbox-events.js).
//  - ntfy and Telegram: this computer's own Inbox only (260) – they carry buttons that act on a session HERE, and another
//    computer has its own ntfy / Telegram settings
//  - Web Push: also what waits on the other computers (events with `computer`) – the link in it leads there
import path from 'node:path';
import { envVar } from '../core/brand.js';
import { homeDir } from '../core/registry.js';
import { createNtfy } from '../notify/ntfy.js';
import { createTelegram } from '../notify/telegram.js';
import { createWebPush } from '../notify/webpush.js';
import { logWarn } from './diag.js';

/** opts: what ntfy and Telegram act with ({ getItem, deps, onChange }); badge() → the number on the app's icon. */
export function createChannels({ inboxEvents, opts, badge }) {
  const own = (fn) => (ev) => (ev.computer ? null : fn(ev));
  const ntfy = createNtfy(opts);
  inboxEvents.subscribe(own((ev) => ntfy.onEvent(ev)));
  // long polling of getUpdates from here (no webhook); idle while no bot token
  const telegram = createTelegram(opts);
  telegram.start();
  inboxEvents.subscribe(own((ev) => telegram.onEvent(ev)));
  const webpush = createWebPush({ file: path.join(homeDir(), 'webpush.json'), allowHttp: envVar('WEBPUSH_INSECURE') === '1', onError: (e) => logWarn('webpush', e.message) });
  inboxEvents.subscribe((ev) => (webpush.count() ? webpush.send(ev, { badge: badge() }) : null));
  return { ntfy, telegram, webpush };
}
