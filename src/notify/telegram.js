// Telegram as a channel of Inbox events (src/inbox-events.js) – stage 1: one bot of the user, paired with ONE
// Telegram account. Every new Inbox item that needs the user becomes a message in that private chat: an approval with
// Approve / Deny buttons, a question with a button per option, a link to the PWA (when the address of this server is
// set) and – for questions, sessions that ask something and automations' requests – a text answer by replying to the
// message. The text, the buttons and what they do are ntfy's (src/ntfy.js: buildMessage / itemButtons / one-time tokens /
// performAction / performText): only the transport differs.
//
// Transport: long polling of getUpdates from `domek serve` (no webhook, no public address). Only that process polls.
// Pairing: Settings shows a code; the user sends /start <code> to the bot (a deep link does it) in a private chat → the
// chat id and the sender's user id are saved. From then on a button or a reply counts only when its sender is that user
// in that chat; everything else is refused (a callback) or ignored (a message).
//
// Settings: ~/.domek/config.json → telegram: { token, bot, enabled, chatId, userId, name, baseUrl, pairing:{code,exp,tries} }
// (0600; never a project's domek.json). The bot token never goes back to a page and never into an error text.
// The API's address: https://api.telegram.org, or $DOMEK_TELEGRAM_API (tests: a local fake) – never from a page.
import crypto from 'node:crypto';
import { globalConfig, updateGlobalConfig } from '../core/registry.js';
import { envVar } from '../core/brand.js';
import { buildMessage, itemButtons, createActionTokens, performAction, acceptsText, cleanUrl } from './ntfy.js';

export const TELEGRAM_API = 'https://api.telegram.org';
export const PAIR_TTL_MS = 10 * 60_000;
export const BUTTON_TTL_MS = 24 * 60 * 60_000; // a callback counts only from the paired user – a long life is fine
export const MAX_PAIR_TRIES = 5;
const MAX_OPTIONS = 8;
const BOT_TOKEN_RE = /^\d{5,15}:[A-Za-z0-9_-]{30,64}$/;
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 32 letters: no 0/O, 1/I
const CODE_LEN = 8;

const apiBase = () => cleanUrl(envVar('TELEGRAM_API')) || TELEGRAM_API;
const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const isId = (v) => Number.isSafeInteger(v) && v !== 0;

/** A pairing code: 8 letters / digits nobody guesses within its 10 minutes and 5 tries (40 bits). */
export function pairCode() {
  const b = crypto.randomBytes(CODE_LEN);
  return Array.from(b, (x) => CODE_ALPHABET[x & 31]).join('');
}

function stored() {
  let c = {};
  try {
    c = globalConfig().telegram;
  } catch {}
  return c && typeof c === 'object' && !Array.isArray(c) ? c : {};
}
function save(fn) {
  updateGlobalConfig((g) => {
    const t = g.telegram && typeof g.telegram === 'object' && !Array.isArray(g.telegram) ? { ...g.telegram } : {};
    fn(t);
    g.telegram = t;
    return g;
  });
}

/** The saved settings (the poller reads them again for every update – Settings may change them from another process). */
export function telegramConfig() {
  const c = stored();
  const token = typeof c.token === 'string' && BOT_TOKEN_RE.test(c.token) ? c.token : '';
  const chatId = isId(c.chatId) ? c.chatId : null;
  const userId = isId(c.userId) ? c.userId : null;
  const paired = !!(token && chatId && userId);
  const p = c.pairing;
  const pairing = p && typeof p.code === 'string' && Number.isFinite(p.exp) ? { code: p.code, exp: p.exp, tries: Number.isInteger(p.tries) ? p.tries : 0 } : null;
  return {
    token,
    bot: typeof c.bot === 'string' ? c.bot : '',
    paired,
    chatId: paired ? chatId : null,
    userId: paired ? userId : null,
    name: typeof c.name === 'string' ? c.name : '',
    enabled: paired && c.enabled !== false,
    baseUrl: cleanUrl(c.baseUrl) || '',
    pairing: token ? pairing : null,
  };
}
/** What Settings shows: never the bot token – only whether there is one and the bot's @name. */
export function telegramSettings({ now = Date.now() } = {}) {
  const c = telegramConfig();
  const pairing = c.pairing && c.pairing.exp > now && c.pairing.tries < MAX_PAIR_TRIES ? { code: c.pairing.code, expiresAt: new Date(c.pairing.exp).toISOString(), link: c.bot ? `https://t.me/${c.bot}?start=${c.pairing.code}` : null } : null;
  return { ok: true, hasToken: !!c.token, bot: c.bot, paired: c.paired ? { name: c.name } : null, enabled: c.enabled, baseUrl: c.baseUrl, pairing };
}

// ---------- the Bot API ----------

/** The token out of any text (it is part of every API URL – an error of fetch must never show it). */
const scrub = (s, token) => (token ? String(s).split(token).join('…') : String(s));

/** One Bot API call → { ok, result } | { ok:false, status?, error }. JSON body, plain text (no parse_mode). */
export async function callApi(token, method, body, { fetchImpl = globalThis.fetch, signal = null, timeoutMs = 15_000 } = {}) {
  try {
    const r = await fetchImpl(`${apiBase()}/bot${token}/${method}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}), signal: signal || AbortSignal.timeout(timeoutMs) });
    let j = null;
    try {
      j = await r.json();
    } catch {}
    if (r.ok && j?.ok) return { ok: true, result: j.result };
    return { ok: false, status: r.status, error: scrub(`Telegram answered ${r.status}${j?.description ? `: ${clip(String(j.description), 160)}` : ''}`, token) };
  } catch (e) {
    const aborted = e?.name === 'AbortError' || e?.name === 'TimeoutError';
    return { ok: false, aborted, error: scrub(`Telegram not reached: ${aborted ? 'timed out' : e?.cause?.code || e?.message || e}`, token) };
  }
}

/** A patch from Settings: { token ('' = remove), enabled, baseUrl }. A new token is checked (getMe) and unpairs. */
export async function setTelegramSettings(patch, { fetchImpl = globalThis.fetch } = {}) {
  const p = patch && typeof patch === 'object' ? patch : {};
  const cur = telegramConfig();
  const next = {};
  if (p.token !== undefined) {
    const t = String(p.token ?? '').trim();
    if (t && !BOT_TOKEN_RE.test(t)) return { ok: false, error: 'bot token: the one @BotFather gave you, like 123456789:AAH…' };
    if (t && t !== cur.token) {
      const me = await callApi(t, 'getMe', {}, { fetchImpl });
      if (!me.ok) return { ok: false, error: me.status === 401 || me.status === 404 ? 'Telegram does not know this bot token' : me.error };
      if (!me.result?.is_bot || typeof me.result.username !== 'string') return { ok: false, error: 'this token is not a bot’s' };
      next.token = t;
      next.bot = me.result.username;
    } else if (!t) next.token = '';
  }
  if (p.baseUrl !== undefined) {
    const b = cleanUrl(p.baseUrl);
    if (b === null) return { ok: false, error: 'address of this server: an http(s) address the phone can open, e.g. http://100.64.0.1:7788' };
    next.baseUrl = b;
  }
  try {
    save((t) => {
      if (next.token !== undefined && next.token !== (t.token || '')) {
        // another bot (or none): the pairing was with the old one
        for (const k of ['chatId', 'userId', 'name', 'pairing', 'bot']) delete t[k];
        if (next.token) {
          t.token = next.token;
          t.bot = next.bot;
        } else delete t.token;
      }
      if (next.baseUrl !== undefined) t.baseUrl = next.baseUrl;
      if (p.enabled !== undefined) t.enabled = p.enabled === true;
    });
  } catch (e) {
    return { ok: false, error: e.message };
  }
  return telegramSettings();
}
/** Starts a pairing: a fresh code for 10 minutes (the previous one dies). Pairing again replaces the paired account. */
export function telegramPair({ now = Date.now() } = {}) {
  const c = telegramConfig();
  if (!c.token) return { ok: false, error: 'save the bot token first' };
  try {
    save((t) => (t.pairing = { code: pairCode(), exp: now + PAIR_TTL_MS, tries: 0 }));
  } catch (e) {
    return { ok: false, error: e.message };
  }
  return telegramSettings({ now });
}
/** Unpair: the chat and the account are forgotten – nothing is sent and no answer is taken until the next pairing. */
export function telegramUnpair() {
  try {
    save((t) => {
      for (const k of ['chatId', 'userId', 'name', 'pairing']) delete t[k];
    });
  } catch (e) {
    return { ok: false, error: e.message };
  }
  return telegramSettings();
}

// ---------- the message of one Inbox event ----------

/**
 * Telegram's sendMessage body (without chat_id) for one Inbox event and its live item: ntfy's short, redacted text,
 * inline keyboard (Approve | Deny in a row, one row per option), "Open in domek.sh" (with a base URL) and a hint when a
 * reply answers it. mint(key, act, group) → a one-time token (it is the callback_data – 43 characters, ≤ 64 bytes).
 */
export function buildTelegram(ev, item, { baseUrl = '', mint = null } = {}) {
  const m = buildMessage(ev, item, {}); // { title, message } – no topic, no URLs
  const icon = ev?.kind === 'approval' ? '🔐' : '💬';
  const rows = [];
  const buttons = mint ? itemButtons(item, MAX_OPTIONS) : [];
  if (buttons.length) {
    const group = crypto.randomBytes(8).toString('hex');
    const ib = buttons.map((b) => ({ text: b.label, callback_data: mint(ev.id, b.act, group) }));
    if (item?.type === 'approval') rows.push(ib);
    else for (const b of ib) rows.push([b]);
  }
  const url = baseUrl ? `${baseUrl}/${ev?.href || '#inbox'}` : '';
  if (url) rows.push([{ text: 'Open in domek.sh', url }]);
  const replies = acceptsText(item);
  const hint = replies ? '↩ Reply to this message to answer.' : !buttons.length ? 'Open domek.sh to answer.' : '';
  const text = [`${icon} ${m.title}`, m.message, hint].filter(Boolean).join('\n');
  return { text, url, replies, reply_markup: rows.length ? { inline_keyboard: rows } : undefined };
}

const DONE = { allow: '✓ Approved from Telegram', deny: '✗ Denied from Telegram' };

/**
 * The channel of one server. getItem(key) → the live Inbox item (or null); deps: as ntfy's performAction + ptyReply.
 * → { start(), stop(), onEvent(ev), handleUpdate(u), test(), status(), tokens }
 */
export function createTelegram({ getItem, deps, config = telegramConfig, fetchImpl = globalThis.fetch, now = () => Date.now(), ttlMs = BUTTON_TTL_MS, onChange = null, pollTimeoutSec = 25, idleMs = 5000 } = {}) {
  const tokens = createActionTokens({ ttlMs, now, max: 1000 });
  const sent = new Map(); // message_id of a request → the Inbox item key (a reply to it answers that item)
  let last = null; // { at, ok, error } of the last message sent
  let lastPing = null;
  let pollError = null;
  let running = false;
  let ctrl = null;
  let wake = null;
  let offset = 0;
  let pollToken = '';
  let badToken = '';
  const api = (cfg, method, body, o) => callApi(cfg.token, method, body, { fetchImpl, ...o });
  const remember = (id, key) => {
    sent.set(id, key);
    while (sent.size > 500) sent.delete(sent.keys().next().value);
  };
  const reply = (cfg, chatId, text, replyTo) => api(cfg, 'sendMessage', { chat_id: chatId, text, ...(replyTo ? { reply_parameters: { message_id: replyTo, allow_sending_without_reply: true } } : {}) });
  /** The request's message after an answer: its text + what happened, no buttons left. */
  const closeMessage = (cfg, msg, line) => (msg?.message_id ? api(cfg, 'editMessageText', { chat_id: cfg.chatId, message_id: msg.message_id, text: clip(`${msg.text || ''}\n\n${line}`, 4000) }) : null);

  async function send(cfg, body) {
    const r = await api(cfg, 'sendMessage', { chat_id: cfg.chatId, ...body });
    last = { at: new Date(now()).toISOString(), ok: r.ok, error: r.error || null };
    return r;
  }
  async function onEvent(ev) {
    const cfg = config();
    if (!cfg.enabled || !ev?.id) return null;
    let item = null;
    try {
      item = await getItem(ev.id);
    } catch {}
    const m = buildTelegram(ev, item, { baseUrl: cfg.baseUrl, mint: tokens.mint });
    let r = await send(cfg, { text: m.text, ...(m.reply_markup ? { reply_markup: m.reply_markup } : {}) });
    if (!r.ok && r.status === 400 && m.url) {
      // Telegram refuses some URLs in a button (an IP, a private name): the link goes into the text instead
      const rows = (m.reply_markup?.inline_keyboard || []).filter((row) => !row.some((b) => b.url));
      r = await send(cfg, { text: `${m.text}\n${m.url}`, ...(rows.length ? { reply_markup: { inline_keyboard: rows } } : {}) });
    }
    if (r.ok && r.result?.message_id && m.replies) remember(r.result.message_id, ev.id);
    return r;
  }

  /** The paired account in the paired chat – the only one whose buttons and replies count. */
  const fromOwner = (cfg, from, chat) => cfg.paired && from?.id === cfg.userId && chat?.id === cfg.chatId;

  async function onCallback(cfg, q) {
    const answer = (text, alert = false) => api(cfg, 'answerCallbackQuery', { callback_query_id: q.id, ...(text ? { text: clip(text, 190), show_alert: alert } : {}) });
    if (!fromOwner(cfg, q.from, q.message?.chat)) return answer('Not allowed – this bot answers only the account paired with domek.sh.', true);
    const t = tokens.take(q.data);
    if (!t.ok) return answer(t.error, true);
    if (t.act?.kind === 'ping') {
      lastPing = new Date(now()).toISOString();
      await closeMessage(cfg, q.message, '✓ Test button reached domek.sh');
      return answer('Test button works – domek.sh got it.');
    }
    let item = null;
    try {
      item = await getItem(t.key);
    } catch {}
    let r;
    try {
      r = await performAction(item, t.act, deps);
    } catch (e) {
      r = { ok: false, error: e.message };
    }
    if (!r?.ok) {
      if (!item) await closeMessage(cfg, q.message, '– no longer waiting (answered elsewhere or ended)');
      return answer(r?.error || 'not done', true);
    }
    onChange?.();
    const label = (q.message?.reply_markup?.inline_keyboard || []).flat().find((b) => b.callback_data === q.data)?.text || '';
    const line = t.act.kind === 'decision' ? DONE[t.act.value] : `✓ Answered from Telegram${label ? `: ${label}` : ''}`;
    await closeMessage(cfg, q.message, line);
    return answer(t.act.kind === 'decision' ? (t.act.value === 'allow' ? 'Approved.' : 'Denied.') : 'Answer sent.');
  }

  async function onStart(cfg, m, code) {
    const chat = m.chat || {};
    if (cfg.paired && m.from?.id === cfg.userId && !code) return reply(cfg, chat.id, `Already paired with domek.sh${cfg.enabled ? '' : ' (messages are off in Settings)'}.`);
    const p = cfg.pairing;
    const open = p && p.exp > now() && p.tries < MAX_PAIR_TRIES;
    if (!open) return reply(cfg, chat.id, 'No pairing is open. In domek.sh: Settings → Notifications → More channels → Telegram → Pair, then send the code shown there.');
    if (chat.type !== 'private' || chat.id !== m.from?.id) return reply(cfg, chat.id, 'Pair in a private chat with this bot, not in a group.');
    const given = Buffer.from(String(code || '').toUpperCase());
    const want = Buffer.from(p.code);
    if (given.length !== want.length || !crypto.timingSafeEqual(given, want)) {
      save((t) => {
        if (t.pairing?.code !== p.code) return;
        t.pairing.tries = (t.pairing.tries || 0) + 1;
        if (t.pairing.tries >= MAX_PAIR_TRIES) delete t.pairing;
      });
      return reply(cfg, chat.id, code ? 'Wrong or expired code – send /start followed by the code from domek.sh’s Settings.' : 'Send /start followed by the code from domek.sh’s Settings.');
    }
    const name = m.from.username ? `@${m.from.username}` : clip(String(m.from.first_name || 'Telegram user'), 60);
    save((t) => {
      delete t.pairing;
      t.chatId = chat.id;
      t.userId = m.from.id;
      t.name = name;
      t.enabled = true;
    });
    onChange?.();
    return reply(cfg, chat.id, '✓ Paired with domek.sh. Approvals and questions from the Inbox will come here – tap a button, or reply to a message to answer it.');
  }

  async function onMessage(cfg, m) {
    const text = typeof m.text === 'string' ? m.text : '';
    const start = /^\/start(?:@\w+)?(?:\s+(\S+))?\s*$/.exec(text);
    if (start) return onStart(cfg, m, start[1]);
    if (!fromOwner(cfg, m.from, m.chat)) return null; // a stranger: no answer at all
    const to = m.reply_to_message?.message_id;
    if (!to) return reply(cfg, m.chat.id, 'Requests from domek.sh arrive here. Tap a button, or reply to a request’s message to answer it.');
    const key = sent.get(to);
    if (!key || !text.trim()) return reply(cfg, m.chat.id, key ? 'Send the answer as text.' : 'That message is not an open request (or domek.sh restarted) – open the app to answer.', m.message_id);
    let item = null;
    try {
      item = await getItem(key);
    } catch {}
    let r;
    try {
      r = await performAction(item, { kind: 'text', text }, deps);
    } catch (e) {
      r = { ok: false, error: e.message };
    }
    if (!r?.ok) {
      if (!item) sent.delete(to);
      return reply(cfg, m.chat.id, `Not sent: ${r?.error || 'not done'}`, m.message_id);
    }
    sent.delete(to);
    onChange?.();
    await closeMessage(cfg, m.reply_to_message, '✓ Answered from Telegram');
    return reply(cfg, m.chat.id, '✓ Answer sent.', m.message_id);
  }

  /** One update of getUpdates (exported for tests). Settings are read again – Pair / Unpair may come from another process. */
  async function handleUpdate(u) {
    const cfg = config();
    if (!cfg.token) return null;
    if (u?.callback_query) return onCallback(cfg, u.callback_query);
    if (u?.message) return onMessage(cfg, u.message);
    return null;
  }

  const idle = (ms) =>
    new Promise((res) => {
      const t = setTimeout(res, ms);
      t.unref?.();
      wake = () => (clearTimeout(t), res());
    });
  async function loop() {
    while (running) {
      const cfg = config();
      if (!cfg.token || cfg.token === badToken) {
        await idle(idleMs); // no bot yet: not one request to Telegram
        continue;
      }
      if (cfg.token !== pollToken) {
        pollToken = cfg.token;
        offset = 0;
      }
      ctrl = new AbortController();
      const guard = setTimeout(() => ctrl?.abort(), (pollTimeoutSec + 15) * 1000);
      guard.unref?.();
      const r = await api(cfg, 'getUpdates', { offset, timeout: pollTimeoutSec, allowed_updates: ['message', 'callback_query'] }, { signal: ctrl.signal });
      clearTimeout(guard);
      ctrl = null;
      if (!running) break;
      if (!r.ok) {
        pollError = r.error;
        if (r.status === 401 || r.status === 404) badToken = cfg.token; // until the token changes
        await idle(r.status === 409 ? 30_000 : idleMs);
        continue;
      }
      pollError = null;
      for (const u of Array.isArray(r.result) ? r.result : []) {
        if (Number.isInteger(u?.update_id)) offset = Math.max(offset, u.update_id + 1); // first: a throwing handler never loops
        try {
          await handleUpdate(u);
        } catch {}
      }
    }
  }
  function start() {
    if (running) return stop;
    running = true;
    loop().catch(() => {});
    return stop;
  }
  function stop() {
    running = false;
    ctrl?.abort();
    wake?.();
  }

  /** A test message to the paired chat; button: a test button (only the polling process can answer its tap). */
  async function test({ button = true } = {}) {
    const cfg = config();
    if (!cfg.token) return { ok: false, error: 'save the bot token first' };
    if (!cfg.paired) return { ok: false, error: 'pair your Telegram account first' };
    const rows = button ? [[{ text: 'Test button', callback_data: tokens.mint('test', { kind: 'ping' }) }]] : [];
    if (cfg.baseUrl) rows.push([{ text: 'Open domek.sh', url: `${cfg.baseUrl}/#inbox` }]);
    const text = `✅ domek.sh: test – Telegram works.${button ? ' Tap “Test button” to check that buttons reach domek.sh.' : ''}${cfg.enabled ? '' : '\n(Messages for Inbox requests are off in Settings.)'}`;
    let r = await send(cfg, { text, ...(rows.length ? { reply_markup: { inline_keyboard: rows } } : {}) });
    if (!r.ok && r.status === 400 && cfg.baseUrl) {
      const keep = rows.filter((row) => !row.some((b) => b.url));
      r = await send(cfg, { text: `${text}\n${cfg.baseUrl}/#inbox`, ...(keep.length ? { reply_markup: { inline_keyboard: keep } } : {}) });
    }
    return r.ok ? { ok: true, sentTo: cfg.name || 'your Telegram' } : { ok: false, error: r.error };
  }
  const status = () => ({ last, lastPing, pollError, polling: running });
  /** Settings changed in this process (a new token): poll now instead of after the idle wait. */
  const poke = () => wake?.();
  return { start, stop, poke, onEvent, handleUpdate, test, status, tokens };
}
