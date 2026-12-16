// Dictation: speech → text locally with Whisper, nothing goes to a cloud.
//
// Engine: whisper.cpp's `whisper-cli` (Homebrew bottle `whisper-cpp` – prebuilt, Metal on Apple Silicon; no compiling
// on the user's machine, no new npm dependency). Models: ggml files from the official whisper.cpp repo on Hugging Face,
// pinned to one revision, checked by size + sha256, downloaded on request into ~/.domek/models/.
// The page records with MediaRecorder / AudioContext and sends 16 kHz mono 16-bit WAV; whisper-cli reads WAV as is
// (no ffmpeg). Settings (chosen model, language) live in ~/.domek/config.json → "dictation".
//
// Environment (tests / power users): DOMEK_WHISPER_BIN (CCS_WHISPER_BIN) – the engine binary (a fake one in tests),
// DOMEK_MODELS_URL – base URL of the model files, DOMEK_DICTATION_CATALOG – a JSON file with the catalog.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { envVar } from '../core/brand.js';
import { homeDir, globalConfig, updateGlobalConfig } from '../core/registry.js';
import { findBin } from '../agents/agents.js';

const HF_REPO = 'ggerganov/whisper.cpp';
const HF_REV = '5359861c739e955e79d9a303bcbc70fb988958b1'; // pinned: the sizes and hashes below belong to it
export const WAV_MAX = 25 * 1024 * 1024; // ~13 min of 16 kHz mono 16-bit audio
const LANGS = ['auto', 'pl', 'en', 'de', 'fr', 'es', 'it', 'uk', 'cs'];

/** Models the user can pick. sha256 + size from the Hugging Face tree of HF_REV. */
const CATALOG = [
  { id: 'base', file: 'ggml-base-q5_1.bin', size: 59707625, sha256: '422f1ae452ade6f30a004d7e5c6a43195e4433bc370bf23fac9cc591f01a8898', label: 'Base', note: 'Fastest and smallest. Fine for English, weak for Polish.' },
  { id: 'small', file: 'ggml-small-q5_1.bin', size: 190085487, sha256: 'ae85e4a935d7a567bd102fe55afc16bb595bdb618e11b2fc7591bc08120411bb', label: 'Small', note: 'Good balance – decent Polish, quick on any computer.' },
  { id: 'turbo', file: 'ggml-large-v3-turbo-q5_0.bin', size: 574041195, sha256: '394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2', label: 'Large v3 Turbo', note: 'Best quality, also in Polish. Fast on Apple Silicon (Metal), slower on a CPU only.' },
];

/** Default model: Large v3 Turbo on Apple Silicon (Metal makes it quick, Polish needs a large model), else Small. */
export const defaultModelId = (platform = process.platform, arch = process.arch) => (platform === 'darwin' && arch === 'arm64' ? 'turbo' : 'small');

export function catalog() {
  const f = envVar('DICTATION_CATALOG');
  if (f) {
    try {
      const list = JSON.parse(fs.readFileSync(f, 'utf8'));
      if (Array.isArray(list) && list.length) return list;
    } catch {}
  }
  return CATALOG;
}

export const modelsDir = () => path.join(homeDir(), 'models');
const modelInfo = (id) => catalog().find((m) => m.id === id) || null;
const modelPath = (m) => path.join(modelsDir(), path.basename(m.file));
const modelUrl = (m) => `${(envVar('MODELS_URL') || `https://huggingface.co/${HF_REPO}/resolve/${HF_REV}/`).replace(/\/?$/, '/')}${encodeURIComponent(m.file)}`;

/** Installed = the file is there with the catalog's size (the hash was checked when it came in). */
function installed(m) {
  try {
    return fs.statSync(modelPath(m)).size === m.size;
  } catch {
    return false;
  }
}

// ---------- settings ----------

export function settings() {
  const d = globalConfig().dictation || {};
  const ids = catalog().map((m) => m.id);
  const fallback = ids.includes(defaultModelId()) ? defaultModelId() : ids[0];
  return { model: ids.includes(d.model) ? d.model : fallback, language: LANGS.includes(d.language) ? d.language : 'auto' };
}

export function setSettings(patch = {}) {
  const cur = settings();
  const next = { ...cur };
  if (patch.model != null) {
    if (!modelInfo(patch.model)) throw new Error(`unknown model "${patch.model}"`);
    next.model = patch.model;
  }
  if (patch.language != null) {
    if (!LANGS.includes(patch.language)) throw new Error(`unknown language "${patch.language}"`);
    next.language = patch.language;
  }
  updateGlobalConfig((cfg) => {
    cfg.dictation = next;
  });
  return status();
}

// ---------- engine ----------

const ENGINE_PLACES = ['/opt/homebrew/bin', '/usr/local/bin', path.join(os.homedir(), '.local', 'bin')];

/** whisper-cli (or the old name whisper-cpp): env override, PATH, Homebrew places (an app started from the Dock). */
export function findEngine() {
  const own = envVar('WHISPER_BIN');
  if (own) {
    const f = findBin(own);
    return f ? { ok: true, path: f.path, name: path.basename(f.path) } : { ok: false, error: `${own} not found` };
  }
  for (const name of ['whisper-cli', 'whisper-cpp']) {
    const f = findBin(name, ENGINE_PLACES.map((d) => path.join(d, name)));
    if (f) return { ok: true, path: f.path, name };
  }
  return { ok: false };
}

/** How to get the engine – shown when it is missing. */
export function engineHint(platform = process.platform) {
  if (platform === 'darwin') return { text: 'Install whisper.cpp with Homebrew (a ready-made build with Metal for Apple Silicon), then come back here.', command: 'brew install whisper-cpp' };
  if (platform === 'linux') return { text: 'Install whisper.cpp from your package manager (e.g. Homebrew on Linux) or build it from github.com/ggml-org/whisper.cpp – the app needs the whisper-cli command on PATH.', command: 'brew install whisper-cpp' };
  return { text: 'Install whisper.cpp (github.com/ggml-org/whisper.cpp) so that whisper-cli is on PATH.', command: '' };
}

// ---------- download ----------

const downloads = new Map(); // id -> { received, total, error, abort, done }

export function status() {
  const s = settings();
  const eng = findEngine();
  return {
    ok: true,
    engine: eng.ok ? { ok: true, path: eng.path, name: eng.name } : { ok: false, error: eng.error || 'whisper-cli not found', hint: engineHint() },
    model: s.model,
    language: s.language,
    languages: LANGS,
    recommended: defaultModelId(),
    dir: modelsDir(),
    models: catalog().map((m) => {
      const d = downloads.get(m.id);
      return {
        id: m.id,
        label: m.label,
        note: m.note,
        size: m.size,
        file: m.file,
        installed: installed(m),
        download: d ? { active: !d.done, received: d.received, total: d.total, error: d.error || null } : null,
      };
    }),
    ready: eng.ok && installed(modelInfo(s.model)),
  };
}

/** Starts the download of a model (in the background); progress comes with status(). */
export function download(id) {
  const m = modelInfo(id);
  if (!m) throw new Error(`unknown model "${id}"`);
  if (installed(m)) return status();
  const cur = downloads.get(id);
  if (cur && !cur.done) return status();
  const st = { received: 0, total: m.size, error: null, done: false, abort: new AbortController() };
  downloads.set(id, st);
  fetchModel(m, st)
    .then(() => {
      st.done = true;
      downloads.delete(id);
    })
    .catch((e) => {
      st.done = true;
      st.error = st.abort.signal.aborted ? 'cancelled' : e.message;
      if (st.abort.signal.aborted) downloads.delete(id);
    });
  return status();
}

async function fetchModel(m, st) {
  fs.mkdirSync(modelsDir(), { recursive: true });
  const dest = modelPath(m);
  const part = `${dest}.part`;
  const res = await fetch(modelUrl(m), { signal: st.abort.signal, redirect: 'follow' });
  if (!res.ok || !res.body) throw new Error(`download failed: HTTP ${res.status}`);
  const hash = crypto.createHash('sha256');
  const out = fs.createWriteStream(part);
  // a write error (disk full, or a write still in flight when Cancel destroys the stream) must not become an
  // uncaught 'error' event – that crashed the process (058); it fails this download instead
  let writeError = null;
  out.on('error', (e) => (writeError ||= e));
  try {
    for await (const chunk of res.body) {
      if (writeError) throw writeError;
      hash.update(chunk);
      st.received += chunk.length;
      if (st.received > m.size) throw new Error('the file is larger than expected');
      if (!out.write(chunk))
        await new Promise((r) => {
          const done = () => (out.off('drain', done), out.off('close', done), r());
          out.on('drain', done);
          out.on('close', done);
        });
    }
    if (writeError) throw writeError;
    await new Promise((resolve, reject) => out.end((e) => (e ? reject(e) : resolve())));
    if (st.received !== m.size) throw new Error(`incomplete download (${st.received} of ${m.size} bytes)`);
    if (hash.digest('hex') !== m.sha256) throw new Error('checksum mismatch – the file was not saved');
    fs.renameSync(part, dest);
  } catch (e) {
    // closed before the .part is removed: a pending open/write could otherwise re-create it after rmSync
    if (!out.closed) await new Promise((r) => (out.once('close', r), out.destroy()));
    fs.rmSync(part, { force: true });
    throw e;
  }
}

export function cancelDownload(id) {
  const d = downloads.get(id);
  if (d && !d.done) d.abort.abort();
  else downloads.delete(id);
  return status();
}

export function deleteModel(id) {
  const m = modelInfo(id);
  if (!m) throw new Error(`unknown model "${id}"`);
  cancelDownload(id);
  fs.rmSync(modelPath(m), { force: true });
  fs.rmSync(`${modelPath(m)}.part`, { force: true });
  downloads.delete(id);
  return status();
}

// ---------- transcription ----------

/** A 16 kHz mono 16-bit PCM WAV? (what the page sends; anything else is refused before it reaches the engine) */
export function checkWav(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 44) return 'no audio';
  if (buf.length > WAV_MAX) return `the recording is too long (max ${WAV_MAX / 1024 / 1024} MB)`;
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') return 'not a WAV file';
  return null;
}

/**
 * whisper-cli with `-l auto` names the language it heard on stderr (`auto-detected language: pl (p = 0.99)`) →
 * { lang, p } or null. The page fixes the language of a dictation from it once (short previews guess badly).
 */
export function detectedLang(stderr) {
  const m = /auto-detected language:\s*([a-z]{2,3})\s*\(p\s*=\s*([\d.]+)\)/i.exec(String(stderr || ''));
  return m ? { lang: m[1].toLowerCase(), p: Number(m[2]) } : null;
}

/** The language for one run: a fixed setting wins; with Auto the page's language of this dictation (072), else auto. */
export function runLanguage(setting, asked) {
  if (setting && setting !== 'auto') return setting;
  return asked && asked !== 'auto' && LANGS.includes(asked) ? asked : 'auto';
}

/** Engine output → plain text: no timestamps, no [BLANK_AUDIO] / (music) markers, one paragraph. */
export function cleanText(out) {
  return String(out || '')
    .split(/\r?\n/)
    .map((l) => l.replace(/^\s*\[\d[^\]]*-->[^\]]*\]\s*/, '').replace(/\[[A-Z_ ]+\]|\((?:music|muzyka|applause|silence)[^)]*\)/gi, '').trim())
    .filter(Boolean)
    .join(' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

let queue = Promise.resolve(); // one transcription at a time (a large model takes the whole GPU / CPU)
let pending = 0; // runs queued or running
const partials = new Set(); // the engine processes of live (partial) runs – a final kills them

/**
 * WAV bytes → { ok, text, ms } · { ok:false, error, needEngine?, needModel? }
 * opts.partial (067, live dictation): the recording so far, while the user still speaks – never queued: when the engine
 * is busy (another partial, a final, another page's dictation) → { ok:true, skipped:true } at once, and a final that
 * comes kills a running partial (Stop does not wait for a stale preview).
 * opts.language (072): the language the page fixed for this dictation – used only when the setting is Auto.
 * The result names the language of the run (lang; with Auto the detected one + langP, its probability).
 */
export function transcribe(wav, opts = {}) {
  const partial = !!opts?.partial;
  const buf = Buffer.isBuffer(wav) ? wav : wav ? Buffer.from(wav.buffer ? new Uint8Array(wav.buffer, wav.byteOffset, wav.byteLength) : wav) : null;
  const bad = checkWav(buf);
  if (bad) return Promise.resolve({ ok: false, error: bad });
  const eng = findEngine();
  if (!eng.ok) return Promise.resolve({ ok: false, needEngine: true, error: 'whisper.cpp is not installed', hint: engineHint() });
  const s = settings();
  const m = modelInfo(s.model);
  if (!installed(m)) return Promise.resolve({ ok: false, needModel: true, model: m.id, size: m.size, error: `the ${m.label} model is not downloaded` });
  if (partial && pending > 0) return Promise.resolve({ ok: true, skipped: true, partial: true });
  if (!partial) for (const c of partials) c.kill('SIGKILL');
  pending++;
  const run = () => runEngine(eng.path, modelPath(m), buf, runLanguage(s.language, opts?.language), partial);
  const p = queue.then(run, run).finally(() => pending--);
  queue = p.catch(() => {});
  return p;
}

function runEngine(bin, model, buf, language, partial = false) {
  const wavFile = path.join(os.tmpdir(), `domek-dictation-${crypto.randomUUID()}.wav`);
  fs.writeFileSync(wavFile, buf, { mode: 0o600 });
  const t0 = Date.now();
  const threads = String(Math.max(1, Math.min(8, os.cpus().length - 1)));
  // -np hides the detected language too: only with a fixed one (072)
  const args = ['-m', model, '-f', wavFile, '-l', language, '-nt', ...(language === 'auto' ? [] : ['-np']), '-t', threads];
  return new Promise((resolve) => {
    const child = execFile(bin, args, { timeout: 5 * 60_000, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      partials.delete(child);
      fs.rmSync(wavFile, { force: true });
      if (err && partial && child.killed) return resolve({ ok: true, skipped: true, partial: true }); // a final took over
      if (err) return resolve({ ok: false, error: `whisper failed: ${(String(stderr || '').trim().split('\n').pop() || err.message).slice(0, 300)}` });
      const det = language === 'auto' ? detectedLang(stderr) : null;
      resolve({ ok: true, text: cleanText(stdout), ms: Date.now() - t0, lang: det ? det.lang : language, ...(det ? { langP: det.p } : {}), ...(partial ? { partial: true } : {}) });
    });
    if (partial) partials.add(child);
  });
}

/** One object for the API maps (serve.js, desktop/main.js): the same names as window.ccs. */
export const api = {
  dictationStatus: () => status(),
  dictationSettings: (patch) => setSettings(patch || {}),
  dictationDownload: (id) => download(id),
  dictationCancel: (id) => cancelDownload(id),
  dictationDelete: (id) => deleteModel(id),
};
