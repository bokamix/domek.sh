// Dictation (057): model catalog, download (local fake server: size + sha256, cancel, delete), settings in
// ~/.domek/config.json, transcription with a fake whisper-cli, POST /dictation/transcribe + the JSON API of
// domek serve, and the page's pure helpers (WAV writer, text insert). No real model, no real whisper.
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import vm from 'node:vm';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-dict-')));
process.env.CCS_HOME = path.join(tmp, 'home');
process.env.CCS_NO_DISCOVERY = '1';
process.env.CCS_NO_PTY = '1';
process.env.CCS_CLAUDE_BIN = path.join(tmp, 'no-claude');
process.env.CLAUDE_CONFIG_DIR = path.join(tmp, 'claude-config');
process.env.HERMES_HOME = path.join(tmp, 'hermes-home');

// fake model files served by a local server
const goodBytes = crypto.randomBytes(300_000);
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
let slow = false;
const srv = http.createServer((req, res) => {
  if (req.url === '/good.bin') {
    res.writeHead(200, { 'Content-Length': goodBytes.length });
    if (!slow) return res.end(goodBytes);
    res.write(goodBytes.subarray(0, 1000)); // then hangs until cancelled
    return;
  }
  if (req.url === '/bad.bin') return res.end(Buffer.alloc(1000, 7));
  res.writeHead(404);
  res.end();
});
await new Promise((ok) => srv.listen(0, '127.0.0.1', ok));
process.env.CCS_MODELS_URL = `http://127.0.0.1:${srv.address().port}/`;
const catalogFile = path.join(tmp, 'catalog.json');
fs.writeFileSync(
  catalogFile,
  JSON.stringify([
    { id: 'good', file: 'good.bin', size: goodBytes.length, sha256: sha(goodBytes), label: 'Good', note: 'test' },
    { id: 'bad', file: 'bad.bin', size: 1000, sha256: 'f'.repeat(64), label: 'Bad', note: 'wrong hash' },
  ]),
);
process.env.CCS_DICTATION_CATALOG = catalogFile;

// fake whisper-cli: prints what it got (language, that the model and the WAV exist) as the "transcript"
const fakeWhisper = path.join(tmp, 'fake-whisper.mjs');
fs.writeFileSync(
  fakeWhisper,
  `#!/usr/bin/env node
import fs from 'node:fs';
const a = process.argv.slice(2);
const arg = (k) => a[a.indexOf(k) + 1];
if (process.env.FAKE_WHISPER_FAIL) { console.error('boom: bad model'); process.exit(3); }
if (process.env.FAKE_WHISPER_SLOW) await new Promise((r) => setTimeout(r, Number(process.env.FAKE_WHISPER_SLOW)));
const wav = fs.readFileSync(arg('-f'));
console.log('[BLANK_AUDIO]');
console.log(' Ala ma kota  lang=' + arg('-l') + ' model=' + fs.existsSync(arg('-m')) + ' riff=' + wav.toString('ascii', 0, 4) + (a.includes('-nt') ? ' nt' : '') + (a.includes('-np') ? ' np' : ''));
if (arg('-l') === 'auto') console.error('whisper_full_with_state: auto-detected language: pl (p = 0.931)');
`,
);
fs.chmodSync(fakeWhisper, 0o755);

const d = await import('../src/server/dictation.js');
const keep = setInterval(() => {}, 1000);
after(() => {
  clearInterval(keep);
  srv.close();
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const waitFor = async (fn, ms = 30000) => {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error('timeout');
    await new Promise((ok) => setTimeout(ok, 20));
  }
};

// the page's helpers (classic script, like term-kit.js)
const ctx = { module: { exports: {} } };
vm.runInNewContext(fs.readFileSync(new URL('../desktop/renderer/dictation.js', import.meta.url), 'utf8'), ctx);
const kit = ctx.module.exports;
const wav = Buffer.from(kit.wavBytes(new Float32Array(1600).fill(0.25), 16000));

test('default catalog: pinned Hugging Face revision, three sizes, a sensible default per machine', async () => {
  delete process.env.CCS_DICTATION_CATALOG;
  try {
    const ids = d.catalog().map((m) => m.id);
    assert.deepEqual(ids, ['base', 'small', 'turbo']);
    for (const m of d.catalog()) assert.match(m.sha256, /^[0-9a-f]{64}$/);
    assert.equal(d.defaultModelId('darwin', 'arm64'), 'turbo');
    assert.equal(d.defaultModelId('linux', 'x64'), 'small');
  } finally {
    process.env.CCS_DICTATION_CATALOG = catalogFile;
  }
});

test('helpers: engine output cleaned, WAV checked', () => {
  assert.equal(d.cleanText('[BLANK_AUDIO]\n Hello  world.\n[00:00:01.000 --> 00:00:02.000]  Second line\n(music)\n'), 'Hello world. Second line');
  assert.equal(d.checkWav(Buffer.from('nope')), 'no audio');
  assert.equal(d.checkWav(Buffer.alloc(100)), 'not a WAV file');
  assert.equal(d.checkWav(wav), null);
  assert.equal(wav.toString('ascii', 8, 12), 'WAVE');
  assert.equal(wav.readUInt32LE(24), 16000);
  assert.equal(wav.readUInt16LE(22), 1);
  assert.equal(wav.length, 44 + 1600 * 2);
});

test('page helpers: text inserted at the cursor with spaces, shortcut, clock', () => {
  assert.deepEqual({ ...kit.insertAt('', 0, 0, ' hi ') }, { value: 'hi', caret: 2 });
  assert.equal(kit.insertAt('Fix the', 7, 7, 'bug please').value, 'Fix the bug please');
  assert.equal(kit.insertAt('ab', 1, 1, 'X').value, 'a X b');
  assert.equal(kit.insertAt('a  b', 2, 2, 'X').value, 'a X b');
  assert.equal(kit.insertAt('keep', 4, 4, '   ').value, 'keep');
  assert.equal(kit.clock(65000), '1:05');
  assert.equal(kit.isShortcut({ metaKey: true, shiftKey: true, code: 'KeyM', key: 'M' }), true);
  assert.equal(kit.isShortcut({ ctrlKey: true, shiftKey: false, code: 'KeyM', key: 'm' }), false);
});

test('067 live text: working text replaced in place, typed text kept, edits rebased', () => {
  // before · working · after – each partial replaces only the working part
  let v = 'Fix the';
  let span = { start: 7, end: 7 };
  let r = kit.liveReplace(v, span, 'bug');
  assert.equal(r.value, 'Fix the bug');
  assert.deepEqual({ ...r.span }, { start: 7, end: 11 }); // the space it added belongs to the working part
  r = kit.liveReplace(r.value, r.span, 'bug in the');
  assert.equal(r.value, 'Fix the bug in the');
  r = kit.liveReplace(r.value, r.span, 'bug in the parser please');
  assert.equal(r.value, 'Fix the bug in the parser please');
  // cleared (Cancel / nothing heard) → the field exactly as before
  assert.equal(kit.liveReplace(r.value, r.span, '').value, 'Fix the');
  // in the middle of text: spaces on both sides, the text after stays
  v = 'Hello world';
  r = kit.liveReplace(v, { start: 5, end: 5 }, 'big');
  assert.equal(r.value, 'Hello big world');
  r = kit.liveReplace(r.value, r.span, 'big round');
  assert.equal(r.value, 'Hello big round world');
  assert.equal(kit.liveReplace(r.value, r.span, '').value, 'Hello world');
  // a selection is replaced (as in 057)
  r = kit.liveReplace('a XX b', { start: 2, end: 4 }, 'YY');
  assert.equal(r.value, 'a YY b');
  // rebase: typed before the working text → shifted; after → unchanged; inside → given up (null)
  const base = 'Fix the bug!';
  span = { start: 7, end: 11 };
  assert.deepEqual({ ...kit.rebase(span, base, 'Now fix the bug!') }, { start: 11, end: 15 });
  assert.deepEqual({ ...kit.rebase(span, base, 'Fix the bug!!') }, { start: 7, end: 11 });
  assert.equal(kit.rebase(span, base, 'Fix the bXg!'), null);
  assert.equal(kit.rebase(span, base, ''), null); // sent / cleared
  assert.deepEqual({ ...kit.rebase(span, base, base) }, span);
  // typed right before it (at its start) counts as before
  assert.deepEqual({ ...kit.rebase({ start: 3, end: 3 }, 'abc', 'abcd') }, { start: 4, end: 4 });
  // downsample 48 kHz → 16 kHz: a third of the samples, averaged
  const ds = kit.downsample(new Float32Array([0, 0.3, 0.6, 0.9, 0.9, 0.9]), 48000, 16000);
  assert.equal(ds.length, 2);
  assert.ok(Math.abs(ds[0] - 0.3) < 1e-6 && Math.abs(ds[1] - 0.9) < 1e-6);
  assert.equal(kit.downsample(new Float32Array(10), 16000).length, 10);
});

test('no engine → needEngine with the Homebrew hint; no model → needModel', async () => {
  process.env.CCS_WHISPER_BIN = path.join(tmp, 'missing-whisper');
  const st = d.status();
  assert.equal(st.engine.ok, false);
  assert.equal(st.ready, false);
  assert.match(d.engineHint('darwin').command, /brew install whisper-cpp/);
  const r1 = await d.transcribe(wav);
  assert.equal(r1.needEngine, true);
  process.env.CCS_WHISPER_BIN = fakeWhisper;
  const r2 = await d.transcribe(wav);
  assert.equal(r2.needModel, true);
  assert.equal(r2.model, 'good');
  assert.equal((await d.transcribe(Buffer.from('xx'))).error, 'no audio');
});

test('download: progress, sha256 checked, a bad file is never kept; settings; delete', async () => {
  d.download('bad');
  const bad = await waitFor(() => d.status().models.find((m) => m.id === 'bad' && m.download?.error));
  assert.match(bad.download.error, /checksum/);
  assert.equal(bad.installed, false);
  assert.equal(fs.existsSync(path.join(d.modelsDir(), 'bad.bin')), false);
  assert.equal(fs.existsSync(path.join(d.modelsDir(), 'bad.bin.part')), false);

  d.download('good');
  await waitFor(() => d.status().models.find((m) => m.id === 'good').installed);
  assert.equal(d.status().models.find((m) => m.id === 'good').download, null);
  assert.equal(d.modelsDir(), path.join(process.env.CCS_HOME, 'models'));

  assert.throws(() => d.setSettings({ model: 'nope' }), /unknown model/);
  assert.throws(() => d.setSettings({ language: 'xx' }), /unknown language/);
  const st = d.setSettings({ model: 'good', language: 'pl' });
  assert.equal(st.model, 'good');
  assert.equal(st.language, 'pl');
  assert.equal(st.ready, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(process.env.CCS_HOME, 'config.json'), 'utf8')).dictation, { model: 'good', language: 'pl' });

  const r = await d.transcribe(wav);
  assert.equal(r.ok, true, r.error);
  assert.equal(r.text, 'Ala ma kota lang=pl model=true riff=RIFF nt np');
  assert.equal(r.lang, 'pl');
  assert.equal(r.langP, undefined); // a fixed language: nothing detected
  process.env.FAKE_WHISPER_FAIL = '1';
  const f = await d.transcribe(wav);
  delete process.env.FAKE_WHISPER_FAIL;
  assert.equal(f.ok, false);
  assert.match(f.error, /boom: bad model/);

  d.deleteModel('good');
  assert.equal(d.status().models.find((m) => m.id === 'good').installed, false);
  assert.equal(d.status().ready, false);
});

test('download can be cancelled (no partial file left)', async () => {
  slow = true;
  try {
    d.download('good');
    await waitFor(() => d.status().models.find((m) => m.id === 'good').download?.received > 0);
    assert.equal(d.status().models.find((m) => m.id === 'good').download.active, true);
    d.cancelDownload('good');
    await waitFor(() => !d.status().models.find((m) => m.id === 'good').download);
    await waitFor(() => !fs.existsSync(path.join(d.modelsDir(), 'good.bin.part')));
    assert.equal(d.status().models.find((m) => m.id === 'good').installed, false);
  } finally {
    slow = false;
  }
});

test('zenobot serve: JSON API + POST /dictation/transcribe behind the token', async () => {
  const { Hub } = await import('../src/core/hub.js');
  const { startServer } = await import('../src/server/serve.js');
  const hub = new Hub({ mode: 'serve' }).start();
  const TOKEN = 'dict-token-1234567890';
  const open = await startServer({ hub, host: '127.0.0.1', port: 0, token: TOKEN });
  const base = `http://127.0.0.1:${open.port}`;
  const AUTH = { Authorization: `Bearer ${TOKEN}` };
  try {
    const api = async (name, args = []) => (await (await fetch(`${base}/api/${name}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...AUTH }, body: JSON.stringify(args) })).json()).result;
    const st = await api('dictationStatus');
    assert.equal(st.ok, true);
    assert.equal(st.engine.ok, true);
    await api('dictationDownload', ['good']);
    await waitFor(async () => (await api('dictationStatus')).ready);
    const post = (body, headers = AUTH) => fetch(`${base}/dictation/transcribe`, { method: 'POST', headers: { 'Content-Type': 'audio/wav', ...headers }, body });
    assert.equal((await post(wav, {})).status, 401);
    assert.equal((await post(wav, { ...AUTH, Origin: 'http://evil.example' })).status, 403);
    const r = await post(wav);
    assert.equal(r.status, 200);
    const j = await r.json();
    assert.equal(j.result.ok, true);
    assert.match(j.result.text, /^Ala ma kota/);
    const bad = await (await post(Buffer.from('not audio at all, really not'))).json();
    assert.equal(bad.result.ok, false);
    // ?partial=1 – the same checks; never queued behind a busy engine; a final kills a running partial
    const postP = (body, headers = AUTH) => fetch(`${base}/dictation/transcribe?partial=1`, { method: 'POST', headers: { 'Content-Type': 'audio/wav', ...headers }, body });
    assert.equal((await postP(wav, {})).status, 401);
    assert.equal((await postP(wav, { ...AUTH, Origin: 'http://evil.example' })).status, 403);
    const p1 = (await (await postP(wav)).json()).result;
    assert.equal(p1.ok, true);
    assert.equal(p1.partial, true);
    assert.match(p1.text, /^Ala ma kota/);
    process.env.FAKE_WHISPER_SLOW = '4000';
    try {
      const t0 = Date.now();
      const slowPartial = postP(wav).then((x) => x.json());
      await waitFor(async () => (await import('node:child_process')).execFileSync('ps', ['-Ao', 'command']).toString().includes(fakeWhisper));
      const skipped = (await (await postP(wav)).json()).result; // busy → answered at once
      assert.deepEqual({ ok: skipped.ok, skipped: skipped.skipped }, { ok: true, skipped: true });
      assert.ok(Date.now() - t0 < 3500, 'the second partial waited for the first');
      delete process.env.FAKE_WHISPER_SLOW;
      const fin = (await (await post(wav)).json()).result; // the final kills the running partial
      assert.equal(fin.ok, true);
      assert.match(fin.text, /^Ala ma kota/);
      assert.equal((await slowPartial).result.skipped, true);
      assert.ok(Date.now() - t0 < 3500, 'the final waited for the stale partial');
    } finally {
      delete process.env.FAKE_WHISPER_SLOW;
    }
    assert.equal((await fetch(`${base}/dictation.js`, { headers: AUTH })).status, 200);
    const del = await api('dictationDelete', ['good']);
    assert.equal(del.ready, false);
  } finally {
    await open.close();
    hub.stop?.();
  }
});

test('072 language: detected on stderr, the page language used only with Auto, a fixed setting wins', async () => {
  assert.deepEqual(d.detectedLang('x\nwhisper_full_with_state: auto-detected language: pl (p = 0.999338)\ny'), { lang: 'pl', p: 0.999338 });
  assert.equal(d.detectedLang('nothing here'), null);
  assert.equal(d.detectedLang(''), null);
  assert.equal(d.runLanguage('auto', 'pl'), 'pl');
  assert.equal(d.runLanguage('auto', undefined), 'auto');
  assert.equal(d.runLanguage('auto', 'xx'), 'auto'); // not on the list → Whisper detects
  assert.equal(d.runLanguage('auto', '-l en'), 'auto');
  assert.equal(d.runLanguage('en', 'pl'), 'en'); // the user's setting wins

  d.download('good');
  await waitFor(() => d.status().models.find((m) => m.id === 'good').installed);
  d.setSettings({ model: 'good', language: 'auto' });
  // Auto, nothing asked: -l auto without -np (the detected language comes on stderr) → lang + langP
  const a = await d.transcribe(wav, { partial: true });
  assert.equal(a.ok, true, a.error);
  assert.match(a.text, /lang=auto .*nt$/);
  assert.deepEqual([a.lang, a.langP], ['pl', 0.931]);
  // the page's fixed language → -l pl (-np again), no detection
  const b = await d.transcribe(wav, { language: 'pl' });
  assert.match(b.text, /lang=pl .*nt np$/);
  assert.deepEqual([b.lang, b.langP], ['pl', undefined]);
  assert.match((await d.transcribe(wav, { language: 'klingon' })).text, /lang=auto/);
  // a fixed setting: the page's language is ignored
  d.setSettings({ language: 'en' });
  assert.match((await d.transcribe(wav, { language: 'pl' })).text, /lang=en /);
  d.setSettings({ language: 'auto' });

  // the same over POST /dictation/transcribe?lang=
  const { Hub } = await import('../src/core/hub.js');
  const { startServer } = await import('../src/server/serve.js');
  const hub = new Hub({ mode: 'serve' }).start();
  const TOKEN = 'dict-token-0987654321';
  const open = await startServer({ hub, host: '127.0.0.1', port: 0, token: TOKEN });
  try {
    const post = (q) => fetch(`http://127.0.0.1:${open.port}/dictation/transcribe${q}`, { method: 'POST', headers: { 'Content-Type': 'audio/wav', Authorization: `Bearer ${TOKEN}` }, body: wav }).then((r) => r.json());
    const p = (await post('?partial=1&lang=pl')).result;
    assert.equal(p.partial, true);
    assert.match(p.text, /lang=pl /);
    const f = (await post('')).result;
    assert.deepEqual([f.lang, f.langP], ['pl', 0.931]);
    assert.match((await post('?lang=evil')).result.text, /lang=auto/);
  } finally {
    await open.close();
    hub.stop?.();
    d.deleteModel('good');
  }
});

test('072 page helpers: sound level for the orb, the language fixed once per dictation', () => {
  assert.equal(kit.levelOf(new Float32Array(512)), 0); // silence
  assert.equal(kit.levelOf([]), 0);
  const tone = (amp) => Float32Array.from({ length: 1024 }, (_, i) => amp * Math.sin(i / 5));
  const quiet = kit.levelOf(tone(0.003));
  const speech = kit.levelOf(tone(0.05));
  const loud = kit.levelOf(tone(0.5));
  assert.ok(quiet < 0.2, `quiet ${quiet}`);
  assert.ok(speech > 0.4 && speech < 1, `speech ${speech}`);
  assert.equal(loud, 1);
  // rises fast, falls slowly
  assert.ok(kit.smoothLevel(0, 1) >= 0.5);
  assert.ok(kit.smoothLevel(1, 0) > 0.7);
  // the lock: sure on ≥ 3 s of voice; never from a fixed setting (no langP) or a skipped run
  assert.equal(kit.langLock({ ok: true, lang: 'pl', langP: 0.9 }, 3.2), 'pl');
  assert.equal(kit.langLock({ ok: true, lang: 'en', langP: 0.9 }, 1.5), null); // too short to trust
  assert.equal(kit.langLock({ ok: true, lang: 'en', langP: 0.3 }, 4), null);
  assert.equal(kit.langLock({ ok: true, lang: 'en', langP: 0.3 }, 6), null); // never on a weak guess
  assert.equal(kit.langLock({ ok: true, lang: 'en', langP: 0.9 }, 1.2), null); // 6 s recorded, 1.2 s of it voice: too little
  assert.equal(kit.langLock({ ok: true, lang: 'pl' }, 8), null);
  assert.equal(kit.langLock({ ok: true, skipped: true }, 8), null);
  assert.equal(kit.langLock({ ok: true, lang: 'auto', langP: 0.9 }, 8), null);
  // what to ask: fixed → it; short and the last dictation's known → that; else Auto (undefined = detect)
  assert.equal(kit.langFor('pl', 'en', 1), 'pl');
  assert.equal(kit.langFor(undefined, 'pl', 1), 'pl');
  assert.equal(kit.langFor(undefined, 'pl', 3.5), undefined);
  assert.equal(kit.langFor(undefined, undefined, 1), undefined);
});

test('082 long dictation: cuts at pauses, silence never sent, pieces joined, 16-bit WAV, resampler', () => {
  const R = kit.RATE;
  // frames of 50 ms (800 samples) with a level each: voice 0.8, pause 0.1
  const frames = (pattern) => {
    const ends = [];
    const lvls = [];
    let at = 0;
    for (const [secs, lvl] of pattern)
      for (let i = 0; i < Math.round(secs / 0.05); i++) {
        at += 800;
        ends.push(at);
        lvls.push(lvl);
      }
    return { ends, lvls };
  };
  // voice 5 s, a pause 0.3 s (before min: no cut), voice 5 s, a pause 0.3 s → cut in the middle of the second pause
  const f = frames([[5, 0.8], [0.3, 0.1], [5, 0.8], [0.3, 0.1], [3, 0.8]]);
  assert.equal(kit.findCut(f.ends, f.lvls, 0, 7 * R), -1); // under min (8 s)
  const cut = kit.findCut(f.ends, f.lvls, 0, 12 * R);
  assert.ok(cut > 10.3 * R && cut < 10.6 * R, `cut ${cut / R}`);
  // a short gap (0.1 s – inside a word) is no pause
  const g = frames([[9, 0.8], [0.1, 0.1], [3, 0.8]]);
  assert.equal(kit.findCut(g.ends, g.lvls, 0, 12 * R), -1);
  // no pause for 25 s → forced at the longest quiet run (or the quietest moment) after min
  const h = frames([[10, 0.8], [0.1, 0.2], [6, 0.8], [0.15, 0.25], [10, 0.8]]);
  const forced = kit.findCut(h.ends, h.lvls, 0, 26.25 * R);
  assert.ok(forced > 16 * R && forced < 16.4 * R, `forced ${forced / R}`);
  assert.equal(kit.findCut(h.ends, h.lvls, 0, 24 * R), -1);
  // from a later start: the cut is searched after start + min only
  assert.equal(kit.findCut(f.ends, f.lvls, 5 * R, 12 * R), -1);
  // voice in a range?
  assert.equal(kit.hasVoice(f.ends, f.lvls, 5.05 * R, 5.25 * R), false); // inside the first pause
  assert.equal(kit.hasVoice(f.ends, f.lvls, 5.05 * R, 6 * R), true);
  assert.equal(kit.hasVoice([], [], 0, R), false);
  // a preview is reused for a piece only when no voice lies between what it heard and the cut – either way
  assert.equal(kit.sameVoice(f.ends, f.lvls, 10.35 * R, 10.45 * R), true); // heard up to the pause, cut in it
  assert.equal(kit.sameVoice(f.ends, f.lvls, 10.5 * R, 10.4 * R), true); // ran 0.1 s past a pause cut
  assert.equal(kit.sameVoice(h.ends, h.lvls, 26 * R, 16.1 * R), false); // ran 10 s past a forced cut: words of the next piece
  assert.equal(kit.sameVoice(f.ends, f.lvls, 9 * R, 10.4 * R), false); // missed the end of the piece
  // joined: a stop before a piece that goes on in lower case goes; a real sentence end stays
  assert.equal(kit.joinText(['Ustawienia języka.', 'które powinny', '', ' Koniec. ', 'Dalej.']), 'Ustawienia języka które powinny Koniec. Dalej.');
  assert.equal(kit.joinText(['Czekaj...', 'dalej']), 'Czekaj... dalej');
  assert.equal(kit.joinText([]), '');
  // 16-bit WAV = the same bytes as from floats
  const fl = Float32Array.from({ length: 300 }, (_, i) => Math.sin(i / 7) * 0.9);
  const a = Buffer.from(kit.wavBytes(fl, R));
  const b = Buffer.from(kit.wav16(kit.toPcm16(fl, new Int16Array(fl.length)), R));
  assert.ok(a.equals(b));
  assert.equal(d.checkWav(b), null);
  assert.equal(Buffer.from(kit.wav16(new Int16Array(0))).length, 44);
  // resampler: 48 kHz and 44.1 kHz in odd-sized pieces → exactly the 16 kHz count, values averaged
  for (const rate of [48000, 44100, 16000]) {
    const rs = kit.makeResampler(rate);
    let n = 0;
    for (let i = 0; i < 100; i++) n += rs(new Float32Array(rate === 16000 ? 160 : 441 + (i % 3) * 128).fill(0.5)).length;
    const total = 100 * (rate === 16000 ? 160 : 441) + (rate === 16000 ? 0 : 128 * 99);
    assert.ok(Math.abs(n - (total * R) / rate) <= 1, `${rate}: ${n} vs ${(total * R) / rate}`);
  }
  assert.ok(Array.from(kit.makeResampler(48000)(new Float32Array(48).fill(0.25))).every((v) => Math.abs(v - 0.25) < 1e-6));
  // the orb's smoothing once a frame: as fast per second as the old 85 ms steps
  let up = 0;
  for (let i = 0; i < 5; i++) up = kit.smoothLevel(up, 1, 17);
  assert.ok(Math.abs(up - kit.smoothLevel(0, 1)) < 0.01, `5 frames ${up}`);
});
