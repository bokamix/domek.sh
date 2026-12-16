// Inbox of declared inputs / outputs for the page (domek serve, desktop). Only registered projects;
// ids are validated in src/io.js. Approvals of chats (016) have their own API (chatDecide); the merged Inbox list
// (approvals + these) is appdata.inboxView.
import fs from 'node:fs';
import path from 'node:path';
import { inboxItems, readMeta, saveAnswer, markSeen, validRun, readRequest, readAnswer, outputFile, inputsDir, dismissMissing as dismissMissingIO, REQ_ID_RE } from './io.js';
import { saveInto, UPLOAD_MAX } from '../files/uploads.js';
import { readJson, runFile } from '../core/store.js';
import { canon } from '../core/registry.js';

/** Upload limit of an answer file (Inbox "file" input, from a phone or the desktop). */
export const MAX_UPLOAD = UPLOAD_MAX;

// 174: the projects and the Assistant's folder (the Inbox's automations) – hub.allDirs(); an older hub: dirs()
const allDirs = (hub) => (typeof hub.allDirs === 'function' ? hub.allDirs() : hub.dirs());
const knownProject = (hub, dir) => typeof dir === 'string' && allDirs(hub).map((d) => canon(d)).includes(dir);
const inside = (p, dir) => p === dir || p.startsWith(dir + path.sep);

/** Inbox entries (input / missing_output / output) of the hub's projects and of the Inbox's own automations. */
export function inboxIO(hub) {
  return { ok: true, items: inboxItems({ projects: allDirs(hub) }) };
}

function projectOf(hub, runId) {
  if (!validRun(runId)) return { error: 'invalid run id' };
  const meta = readMeta(runId);
  if (!meta || !knownProject(hub, meta.project)) return { error: 'no such run' };
  const dir = allDirs(hub).find((d) => canon(d) === meta.project);
  return { meta, dir };
}

/** After an answer: a run in "waiting_input" is continued (once all its requests are answered); a live one goes on. */
function afterAnswer(hub, p, runId) {
  const run = readJson(runFile(p.dir, runId, 'json'));
  if (run?.status === 'waiting_input') {
    let c = { ok: false };
    try {
      const engine = hub.engineAt?.(p.dir) || hub.engines?.get(p.dir) || hub.engines?.get(p.meta.project);
      c = engine ? engine.continueWaiting(runId) : { ok: false, error: 'project not loaded' };
    } catch (e) {
      c = { ok: false, error: e.message };
    }
    hub.onChange?.();
    return { ok: true, continued: !!c.ok, ...(c.ok ? {} : { note: c.error }) };
  }
  hub.onChange?.();
  return { ok: true, continued: false, live: run?.status === 'running' };
}

/**
 * The answer to an input request: { text } | { choice } | { filePath } (a file inside the project folder; files from
 * the user's device come through uploadAnswer). A run that waits in its process gets it from request_input; a run in
 * "waiting_input" is continued once all its requests are answered. → { ok, continued, live } | { ok:false, error }
 */
export function answerInput(hub, runId, requestId, answer) {
  const p = projectOf(hub, runId);
  if (p.error) return { ok: false, error: p.error };
  const a = answer && typeof answer === 'object' ? { ...answer } : {};
  delete a.files;
  if (a.filePath != null) {
    if (typeof a.filePath !== 'string') return { ok: false, error: 'invalid file path' };
    let real;
    try {
      real = fs.realpathSync.native(path.resolve(p.meta.project, a.filePath));
    } catch {
      return { ok: false, error: 'no such file' };
    }
    if (!inside(real, p.meta.project)) return { ok: false, error: 'the file must be inside the project folder' };
    a.filePath = real;
  }
  const r = saveAnswer(runId, requestId, a);
  if (!r.ok) return r;
  return afterAnswer(hub, p, runId);
}

/** Checks done before an upload's body is read: the run is of a registered project, the request is open. */
export function checkUpload(hub, runId, requestId, size = null) {
  const p = projectOf(hub, runId);
  if (p.error) return { ok: false, code: 404, error: p.error };
  if (typeof requestId !== 'string' || !REQ_ID_RE.test(requestId)) return { ok: false, code: 400, error: 'invalid request id' };
  const req = readRequest(runId, requestId);
  if (!req) return { ok: false, code: 404, error: 'no such request' };
  if (req.state !== 'open' || readAnswer(runId, requestId)) return { ok: false, code: 409, error: 'this request was already answered' };
  if (size != null && size > MAX_UPLOAD) return { ok: false, code: 413, error: `file too large (max ${MAX_UPLOAD / 1024 / 1024} MB)` };
  return { ok: true, p };
}

/**
 * An answer with a file from the user's device (Inbox upload): bytes (Buffer / Uint8Array / ArrayBuffer) or
 * { stream } (domek serve: the request) → <project>/.domek/inputs/<runId>/<clean name> through the one upload
 * implementation (src/uploads.js saveInto: cleanName, O_EXCL, " (2)" suffix, 25 MB), optional text alongside.
 * → as answerInput, plus tooLarge / code on refusals.
 */
export async function uploadAnswer(hub, runId, requestId, fileName, bytes, text = null) {
  const stream = bytes && typeof bytes === 'object' && bytes.stream ? bytes.stream : null;
  const c = checkUpload(hub, runId, requestId, stream ? null : (bytes?.length ?? bytes?.byteLength ?? 0));
  if (!c.ok) return { ok: false, code: c.code, error: c.error };
  let src;
  if (stream) src = { stream };
  else {
    if (!bytes || !(bytes.length || bytes.byteLength)) return { ok: false, code: 400, error: 'empty file' };
    src = { data: Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes instanceof ArrayBuffer ? new Uint8Array(bytes) : bytes) };
  }
  const s = await saveInto(c.p.meta.project, inputsDir(c.p.meta.project, runId), fileName, src, { max: MAX_UPLOAD, allowEmpty: false });
  if (!s.ok) return { ok: false, code: s.tooLarge ? 413 : 400, error: s.error, ...(s.tooLarge ? { tooLarge: true } : {}) };
  const r = saveAnswer(runId, requestId, { files: [s.file.abs], ...(typeof text === 'string' && text.trim() ? { text } : {}) });
  if (!r.ok) {
    try {
      fs.unlinkSync(s.file.abs); // lost a race ("already answered") – nothing left behind
    } catch {}
    return { ...r, code: /already answered/.test(r.error || '') ? 409 : 400 };
  }
  return afterAnswer(hub, c.p, runId);
}

/** The Inbox's "seen" on an output (name omitted = all outputs of the run). */
export function markOutputSeen(hub, runId, name) {
  const p = projectOf(hub, runId);
  if (p.error) return { ok: false, error: p.error };
  const r = markSeen(runId, name ?? null);
  if (r.ok) hub.onChange?.();
  return r;
}

/** "Dismiss" on a missing output in the Inbox. */
export function dismissMissing(hub, runId, name) {
  const p = projectOf(hub, runId);
  if (p.error) return { ok: false, error: p.error };
  const r = dismissMissingIO(runId, name);
  if (r.ok) hub.onChange?.();
  return r;
}

const INLINE = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.pdf': 'application/pdf' };
const TEXT = { '.txt': 'text/plain', '.md': 'text/markdown', '.markdown': 'text/markdown', '.json': 'application/json', '.csv': 'text/csv', '.log': 'text/plain', '.yaml': 'text/yaml', '.yml': 'text/yaml' };

/**
 * An output's file for preview / download (registered projects only, allowed folders re-checked by io.outputFile).
 * → { ok, path, size, name, mime, inline, kind: image|pdf|text|file }. Only raster images and PDF are ever shown
 * inline; SVG, HTML and everything else are attachments (served with nosniff).
 */
export function outputDownload(hub, runId, name) {
  const p = projectOf(hub, runId);
  if (p.error) return { ok: false, error: p.error };
  const f = outputFile(runId, name);
  if (!f.ok) return f;
  const ext = path.extname(f.name).toLowerCase();
  const mime = INLINE[ext] || TEXT[ext] || 'application/octet-stream';
  const kind = INLINE[ext] ? (ext === '.pdf' ? 'pdf' : 'image') : TEXT[ext] ? 'text' : 'file';
  return { ...f, mime, inline: !!INLINE[ext], kind };
}
