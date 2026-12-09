// Attachments of a webhook request. Two body formats, no new dependency:
//   - JSON with "files": [{ "name": "report.pdf", "contentBase64": "…", "input"?: "<declared input>" }, …]
//     (the easiest to send from scripts, Zapier/Make, GitHub Actions: no multipart library needed);
//   - multipart/form-data (curl -F file=@report.pdf, HTML forms): a small Buffer parser of RFC 7578 – parts with a
//     filename are files (the part's name = the input it answers), the others are text fields.
// Limits: at most HOOK_FILES_MAX files, UPLOAD_MAX (25 MB) per file, HOOK_FILES_BODY for the whole request; what is
// left of the body after taking the files out (JSON / text fields) keeps the usual webhook limit (256 KB).
// A malformed body → 400, too large → 413. The files go to <project>/.domek/uploads/<runId>/ (src/runner.js, with
// uploads.saveDataSync: cleanName, O_EXCL, " (2)"); their bytes never reach inputs/<runId>.json or the prompt.
import { UPLOAD_MAX } from './uploads.js';

export const HOOK_FILES_MAX = 10;
export const HOOK_FILES_BODY = 64 * 1024 * 1024; // 25 MB as base64 is ~34 MB; a few smaller files fit too

/** Bodies that may carry files – they get the larger limit while streaming (checked again after parsing). */
export const mayCarryFiles = (contentType) => /^\s*(multipart\/form-data|application\/(?:[\w.+-]*\+)?json)\b/i.test(String(contentType || ''));

const B64_RE = /^[A-Za-z0-9+/\s]*={0,2}\s*$/;
const err = (code, error) => ({ ok: false, code, error });

function fromJson(body, { maxFile, maxFiles, maxBody }) {
  let obj;
  try {
    obj = JSON.parse(body.toString('utf8'));
  } catch {
    // not JSON after all: kept as text (as before) when small enough
    return body.length > maxBody ? err(413, `body too large (limit ${maxBody} bytes)`) : { ok: true, body, files: [] };
  }
  const list = obj && typeof obj === 'object' && !Array.isArray(obj) ? obj.files : undefined;
  const withData = Array.isArray(list) && list.some((f) => f && typeof f === 'object' && 'contentBase64' in f);
  if (!withData) return body.length > maxBody ? err(413, `body too large (limit ${maxBody} bytes)`) : { ok: true, body, files: [] };
  if (list.length > maxFiles) return err(400, `at most ${maxFiles} files per request`);
  const files = [];
  const meta = [];
  for (const [i, f] of list.entries()) {
    if (!f || typeof f !== 'object' || typeof f.contentBase64 !== 'string') return err(400, `files[${i}]: expected { "name": "…", "contentBase64": "…" }`);
    if (typeof f.name !== 'string' || !f.name.trim()) return err(400, `files[${i}]: "name" (the file name) is missing`);
    if (f.input !== undefined && typeof f.input !== 'string') return err(400, `files[${i}]: "input" must be text`);
    if (!B64_RE.test(f.contentBase64)) return err(400, `files[${i}]: contentBase64 is not base64`);
    if (Math.floor((f.contentBase64.replace(/\s/g, '').length * 3) / 4) > maxFile + 2) return err(413, `files[${i}]: file too large (max ${maxFile / 1024 / 1024} MB)`);
    const data = Buffer.from(f.contentBase64, 'base64');
    if (data.length > maxFile) return err(413, `files[${i}]: file too large (max ${maxFile / 1024 / 1024} MB)`);
    files.push({ name: f.name, field: typeof f.input === 'string' ? f.input : null, data });
    const { contentBase64, ...rest } = f;
    meta.push({ ...rest, bytes: data.length });
  }
  obj.files = meta;
  const out = Buffer.from(JSON.stringify(obj));
  if (out.length > maxBody) return err(413, `body too large without the files (limit ${maxBody} bytes)`);
  return { ok: true, body: out, files };
}

/** RFC 7578 parts of a body: [{ head, data }] | null (malformed). Works on the Buffer (binary-safe). */
export function multipartParts(buf, boundary) {
  const delim = Buffer.from(`--${boundary}`);
  const sep = Buffer.from(`\r\n--${boundary}`);
  let pos = buf.indexOf(delim);
  if (pos < 0) return null;
  const parts = [];
  for (;;) {
    pos += delim.length;
    if (buf[pos] === 0x2d && buf[pos + 1] === 0x2d) return parts; // closing "--"
    while (buf[pos] === 0x20 || buf[pos] === 0x09) pos++; // transport padding
    if (buf[pos] !== 0x0d || buf[pos + 1] !== 0x0a) return null;
    pos += 2;
    const hEnd = buf.indexOf('\r\n\r\n', pos);
    if (hEnd < 0) return null;
    const next = buf.indexOf(sep, hEnd + 4);
    if (next < 0) return null;
    parts.push({ head: buf.subarray(pos, hEnd).toString('utf8'), data: buf.subarray(hEnd + 4, next) });
    if (parts.length > 200) return null;
    pos = next + 2;
  }
}

function dispositionOf(head) {
  const line = head.split('\r\n').find((l) => /^content-disposition\s*:/i.test(l));
  if (!line || !/:\s*form-data\b/i.test(line)) return null;
  const name = /;\s*name="([^"]*)"/i.exec(line)?.[1] ?? /;\s*name=([^;\s]+)/i.exec(line)?.[1] ?? '';
  let filename = /;\s*filename="([^"]*)"/i.exec(line)?.[1] ?? /;\s*filename=([^;\s]+)/i.exec(line)?.[1] ?? null;
  const star = /;\s*filename\*=(?:UTF-8|utf-8)''([^;\s]+)/.exec(line)?.[1];
  if (star) {
    try {
      filename = decodeURIComponent(star);
    } catch {}
  }
  return { name, filename };
}

function fromMultipart(body, contentType, { maxFile, maxFiles, maxBody }) {
  const m = /boundary=(?:"([^"]{1,70})"|([^;\s]{1,70}))/i.exec(contentType);
  if (!m) return err(400, 'multipart/form-data without a boundary');
  const parts = multipartParts(body, m[1] || m[2]);
  if (!parts) return err(400, 'malformed multipart/form-data body');
  const fields = {};
  const files = [];
  const meta = [];
  for (const p of parts) {
    const d = dispositionOf(p.head);
    if (!d) return err(400, 'malformed multipart/form-data part (no Content-Disposition: form-data)');
    if (d.filename != null) {
      if (!d.filename && !p.data.length) continue; // an empty file input of a form
      if (files.length >= maxFiles) return err(400, `at most ${maxFiles} files per request`);
      if (p.data.length > maxFile) return err(413, `${d.filename || d.name}: file too large (max ${maxFile / 1024 / 1024} MB)`);
      files.push({ name: d.filename || d.name || 'file', field: d.name || null, data: Buffer.from(p.data) });
      meta.push({ field: d.name || null, name: d.filename, bytes: p.data.length });
    } else {
      const v = p.data.toString('utf8');
      if (Object.hasOwn(fields, d.name)) fields[d.name] = [].concat(fields[d.name], v);
      else fields[d.name] = v;
    }
  }
  const out = Buffer.from(JSON.stringify({ ...fields, ...(meta.length ? { files: meta } : {}) }));
  if (out.length > maxBody) return err(413, `body too large without the files (limit ${maxBody} bytes)`);
  return { ok: true, body: out, contentType: 'application/json', format: 'multipart', files };
}

/**
 * Takes the files out of a webhook body. → { ok, body (Buffer: JSON without file bytes, or the original),
 * contentType? (when it changed), files: [{ name, field, data }] } | { ok: false, code: 400|413, error }
 */
export function extractFiles(body, contentType, { maxFile = UPLOAD_MAX, maxFiles = HOOK_FILES_MAX, maxBody = 256 * 1024 } = {}) {
  const ct = String(contentType || '');
  const opts = { maxFile, maxFiles, maxBody };
  if (/^\s*multipart\/form-data\b/i.test(ct)) return fromMultipart(body, ct, opts);
  if (mayCarryFiles(ct)) return fromJson(body, opts);
  return body.length > maxBody ? err(413, `body too large (limit ${maxBody} bytes)`) : { ok: true, body, files: [] };
}

/**
 * Which declared "file" input a webhook file answers: its explicit key (multipart part name / JSON "input") when it
 * names a declared input, else the file name without extension (e.g. "invoice.pdf" → input "invoice").
 */
export function matchInput(inputs, file) {
  const fileInputs = (inputs || []).filter((i) => i.type === 'file');
  const byName = (n) => fileInputs.find((i) => i.name === n);
  if (file.field && byName(file.field)) return file.field;
  const stem = String(file.name || '').replace(/\.[^.]*$/, '').toLowerCase();
  return byName(stem) ? stem : null;
}
