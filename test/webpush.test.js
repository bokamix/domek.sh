// Web Push – RFC 8291 encryption (the RFC's own example), VAPID JWT, the device store and delivery to a fake
// push service, the Declarative Web Push payload, and the wiring to the Inbox events (src/inbox-events.js).
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { encrypt, vapidAuthorization, generateVapidKeys, pushPayload, createWebPush, b64u, unb64u, subscriptionId } from '../src/notify/webpush.js';
import { createInboxEvents } from '../src/notify/inbox-events.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zb-webpush-'));

/** The browser's side: decrypt an aes128gcm body with the subscription's private key and auth secret. */
function decrypt(body, uaPrivate, authSecret) {
  const salt = body.subarray(0, 16);
  const rs = body.readUInt32BE(16);
  const idlen = body[20];
  const asPublic = body.subarray(21, 21 + idlen);
  const ct = body.subarray(21 + idlen);
  const ua = crypto.createECDH('prime256v1');
  ua.setPrivateKey(uaPrivate);
  const hm = (k, d) => crypto.createHmac('sha256', k).update(d).digest();
  const kdf = (s, ikm, info, n) => hm(hm(s, ikm), Buffer.concat([info, Buffer.from([1])])).subarray(0, n);
  const ikm = kdf(authSecret, ua.computeSecret(asPublic), Buffer.concat([Buffer.from('WebPush: info\0'), ua.getPublicKey(), asPublic]), 32);
  const cek = kdf(salt, ikm, Buffer.from('Content-Encoding: aes128gcm\0'), 16);
  const nonce = kdf(salt, ikm, Buffer.from('Content-Encoding: nonce\0'), 12);
  const d = crypto.createDecipheriv('aes-128-gcm', cek, nonce);
  d.setAuthTag(ct.subarray(ct.length - 16));
  const plain = Buffer.concat([d.update(ct.subarray(0, ct.length - 16)), d.final()]);
  assert.equal(plain[plain.length - 1], 2, 'last-record delimiter');
  assert.equal(rs, 4096);
  return plain.subarray(0, -1).toString();
}

/** A browser subscription: keys as PushSubscription.toJSON() gives them + the private half for decrypt(). */
function fakeBrowser(endpoint) {
  const ua = crypto.createECDH('prime256v1');
  ua.generateKeys();
  const auth = crypto.randomBytes(16);
  return { sub: { endpoint, keys: { p256dh: b64u(ua.getPublicKey()), auth: b64u(auth) } }, priv: ua.getPrivateKey(), auth };
}

test('encrypt: byte for byte the example of RFC 8291 (section 5)', () => {
  const body = encrypt('When I grow up, I want to be a watermelon', { p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4', auth: 'BTBZMqHH6r4Tts7J_aSIgg' }, { salt: unb64u('DGv6ra1nlYgDCS1FRnbzlw'), asPrivate: unb64u('yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw') });
  assert.equal(b64u(body), 'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN');
  // and a random key / salt decrypts on the browser side
  const b = fakeBrowser('https://push.example/x');
  assert.equal(decrypt(encrypt('zażółć {"a":1}', b.sub.keys), b.priv, b.auth), 'zażółć {"a":1}');
  assert.throws(() => encrypt('x', { p256dh: 'AAAA', auth: b.sub.keys.auth }), /p256dh/);
});

test('VAPID: ES256 JWT (r‖s), aud = origin of the endpoint, exp ≤ 24 h, k = the public key', () => {
  const v = generateVapidKeys();
  assert.equal(unb64u(v.publicKey).length, 65);
  const now = Date.parse('2026-12-06T12:00:00Z');
  const h = vapidAuthorization('https://web.push.apple.com/QGuQyavXutnMH?x=1', v, { now });
  const m = /^vapid t=([^.]+)\.([^.]+)\.([^,]+), k=(.+)$/.exec(h);
  assert.ok(m, h);
  assert.equal(m[4], v.publicKey);
  const claims = JSON.parse(unb64u(m[2]).toString());
  assert.equal(claims.aud, 'https://web.push.apple.com');
  assert.ok(claims.exp > now / 1000 && claims.exp <= now / 1000 + 24 * 3600);
  assert.match(claims.sub, /^(https:|mailto:)/);
  assert.doesNotMatch(claims.sub, /localhost/);
  const sig = unb64u(m[3]);
  assert.equal(sig.length, 64);
  const pub = unb64u(v.publicKey);
  const key = crypto.createPublicKey({ format: 'jwk', key: { kty: 'EC', crv: 'P-256', x: b64u(pub.subarray(1, 33)), y: b64u(pub.subarray(33)) } });
  assert.ok(crypto.verify('sha256', Buffer.from(`${m[1]}.${m[2]}`), { key, dsaEncoding: 'ieee-p1363' }, sig));
});

test('pushPayload: Declarative Web Push (web_push 8030, absolute navigate, app_badge), our fields for the worker', () => {
  const ev = { id: 'approval:t1:a1', kind: 'approval', title: 'Claude in shop is waiting for you', body: 'Approval: Bash: ' + 'x'.repeat(5000), href: '#open/%7B%22type%22%3A%22term%22%7D' };
  const p = JSON.parse(pushPayload(ev, { base: 'https://mac.tail1234.ts.net/', badge: 3 }));
  assert.equal(p.web_push, 8030);
  assert.equal(p.notification.title, ev.title);
  assert.equal(p.notification.navigate, `https://mac.tail1234.ts.net/${ev.href}`);
  assert.equal(p.notification.tag, 'inbox:approval:t1:a1'); // the same tag as 091's notification: never twice
  assert.equal(p.notification.app_badge, '3');
  assert.equal(p.app_badge, 3);
  assert.ok(p.notification.body.length <= 300);
  assert.equal(p.zb.href, ev.href);
  assert.ok(pushPayload(ev, { base: 'https://a.b/', badge: 1 }).length < 3000);
  assert.equal(JSON.parse(pushPayload(ev, {})).app_badge, undefined);
  // 210 e3: an item with an Assistant ping – the click opens the ping (its #open/ link carries the id)
  const pinged = JSON.parse(pushPayload({ ...ev, pingHref: '#open/%7B%22ping%22%3A%22p-1%22%7D' }, { base: 'https://a.b/' }));
  assert.equal(pinged.zb.href, '#open/%7B%22ping%22%3A%22p-1%22%7D');
  assert.equal(pinged.notification.navigate, 'https://a.b/#open/%7B%22ping%22%3A%22p-1%22%7D');
});

/** A push service on 127.0.0.1: records requests, answers with the status of `answer(endpointPath)`. */
async function fakePushService(answer = () => 201) {
  const got = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      got.push({ path: req.url, headers: req.headers, body: Buffer.concat(chunks) });
      res.writeHead(answer(req.url));
      res.end();
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { got, url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) };
}

test('createWebPush: keys kept (0600), subscribe, send to every device but a focused one, 410 forgets, test()', async () => {
  const svc = await fakePushService((p) => (p === '/gone' ? 410 : 201));
  const file = path.join(tmp, 'a', 'webpush.json');
  let t = 1_000_000;
  const wp = createWebPush({ file, allowHttp: true, now: () => t, activeMs: 10_000 });
  const key = wp.publicKey();
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(createWebPush({ file, now: () => t }).publicKey(), key, 'same key after a restart');
  // https only (http just with allowHttp – tests)
  assert.equal(createWebPush({ file, now: () => t }).subscribe(fakeBrowser(`${svc.url}/x`).sub).ok, false);
  assert.equal(wp.subscribe({ endpoint: 'https://p.example/x', keys: { p256dh: 'bad', auth: 'bad' } }).ok, false);

  const phone = fakeBrowser(`${svc.url}/phone`);
  const laptop = fakeBrowser(`${svc.url}/laptop`);
  const gone = fakeBrowser(`${svc.url}/gone`);
  const r1 = wp.subscribe(phone.sub, { base: 'https://mac.ts.net/zb/index.html?x=1', ua: 'iPhone' });
  assert.equal(r1.ok, true);
  assert.equal(r1.id, subscriptionId(phone.sub.endpoint));
  wp.subscribe(laptop.sub, { base: 'https://mac.ts.net/' });
  wp.subscribe(gone.sub, { base: 'https://mac.ts.net/' });
  assert.equal(wp.status(r1.id).subscribed, true);
  assert.equal(wp.count(), 3);
  assert.ok(!JSON.stringify(wp.devices()).includes(svc.url), 'endpoints are not handed to pages');

  wp.markActive(subscriptionId(laptop.sub.endpoint)); // a focused Zeno window on the laptop
  const ev = { id: 'input:run9:q1', kind: 'input', title: 'Hermes in blog is waiting for you', body: 'Question: Which topic?', href: '#open/x' };
  const res = await wp.send(ev, { badge: 2 });
  assert.deepEqual(res.map((r) => [r.ok, !!r.gone]).sort(), [[false, true], [true, false]]);
  assert.deepEqual(svc.got.map((g) => g.path).sort(), ['/gone', '/phone']);
  const g = svc.got.find((x) => x.path === '/phone');
  assert.equal(g.headers['content-encoding'], 'aes128gcm');
  assert.match(g.headers.authorization, /^vapid t=.+, k=/);
  assert.ok(Number(g.headers.ttl) > 0);
  const msg = JSON.parse(decrypt(g.body, phone.priv, phone.auth));
  assert.equal(msg.notification.navigate, 'https://mac.ts.net/zb/index.html#open/x');
  assert.equal(msg.app_badge, 2);
  assert.equal(wp.count(), 2, '410 Gone: the device is forgotten');
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).subs.length, 2);

  // the focus mark runs out
  t += 11_000;
  svc.got.length = 0;
  await wp.send(ev);
  assert.deepEqual(svc.got.map((g2) => g2.path).sort(), ['/laptop', '/phone']);

  // test(): only the asking device, even when focused
  svc.got.length = 0;
  wp.markActive(r1.id);
  assert.deepEqual(await wp.test(r1.id, { badge: 0 }), { ok: true });
  assert.deepEqual(svc.got.map((g2) => g2.path), ['/phone']);
  assert.equal(JSON.parse(decrypt(svc.got[0].body, phone.priv, phone.auth)).zb.test, true);
  assert.equal((await wp.test('nope')).ok, false);
  assert.equal(wp.unsubscribe(r1.id).removed, 1);
  assert.equal(wp.status(r1.id).subscribed, false);
  await svc.close();
});

test('wiring: a new Inbox item → one push per device (the shape serve.js uses)', async () => {
  const svc = await fakePushService();
  const wp = createWebPush({ file: path.join(tmp, 'b', 'webpush.json'), allowHttp: true });
  const phone = fakeBrowser(`${svc.url}/phone`);
  wp.subscribe(phone.sub, { base: 'https://mac.ts.net/' });
  const events = createInboxEvents();
  let badge = 0;
  const sent = [];
  events.subscribe((ev) => wp.send(ev, { badge }).then((r) => sent.push(...r)));
  const item = { type: 'approval', key: 'approval:c7:a2', dir: '/p/shop', project: 'shop', source: { kind: 'chat', runId: 'c7', title: 'Chat', agent: 'claude' }, chatId: 'c7', what: 'Edit' };
  events.observe([]); // baseline
  badge = 1;
  events.observe([item]);
  events.observe([item]); // the same item again: nothing
  const keep = setInterval(() => {}, 50);
  for (let i = 0; i < 100 && sent.length < 1; i++) await new Promise((r) => setTimeout(r, 20));
  clearInterval(keep);
  assert.equal(sent.length, 1);
  assert.equal(svc.got.length, 1);
  const msg = JSON.parse(decrypt(svc.got[0].body, phone.priv, phone.auth));
  assert.equal(msg.notification.title, 'Claude in shop is waiting for you');
  assert.match(msg.notification.navigate, /^https:\/\/mac\.ts\.net\/#open\//);
  assert.equal(msg.app_badge, 1);
  await svc.close();
});
