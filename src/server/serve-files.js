// The file routes of domek serve (261 e2, taken out of serve.js): the Files / Changes panel's methods, uploads
// (POST /files/upload, /files/task, /files/project) and files sent to the page (GET /files/raw, /files/linked).
import fs from 'node:fs';
import * as data from '../appdata.js';
import { revealPath } from '../files/reveal.js';

/** authed(req): is the request signed in? (GET routes are called behind the token gate of serve.js) */
export function createFileRoutes({ hub, ptys, known, onProject, sendJson, headers, originOk, authed }) {
  const api = {
    // Files / Changes panel (src/files.js), inside the project (realpath); images/PDF/downloads: GET /files/raw
    listDir: onProject(async (dir, rel) => (await import('../files/files.js')).listDir(dir, rel)),
    readFile: onProject(async (dir, rel, opts) => (await import('../files/files.js')).readFile(dir, rel, opts)),
    writeFile: onProject(async (dir, rel, text, opts) => (await import('../files/write.js')).writeFile(dir, rel, text, opts)), // 231: the editor's Save
    // 261 e2: new file / folder, rename, move, delete (src/files/ops.js); an upload into a folder: POST /files/project
    ...Object.fromEntries(['newFile', 'newFolder', 'moveEntry', 'entryInfo', 'deleteEntry'].map((m) => [m, onProject(async (...a) => (await import('../files/ops.js'))[m](...a))])),
    gitStatus: onProject(async (dir) => (await import('../files/files.js')).gitStatus(dir)),
    gitDiff: onProject(async (dir, rel, opts) => (await import('../files/files.js')).gitDiff(dir, rel, { staged: !!opts?.staged, context: opts?.context })),
    // Reveal / Open in Finder – only for a browser on this machine (LOCAL_ONLY in serve.js → 403), realpath inside the project
    revealFile: onProject(async (dir, rel) => {
      const r = (await import('../files/files.js')).resolveIn(dir, rel);
      return r.ok ? revealPath(r.real) : r;
    }),
    // a file an agent linked in Messages (src/linked-files.js) – its preview; bytes: GET /files/linked
    linkedFile: async (src, p, opts) => {
      const s = await linkedSession(src, p);
      return s.ok ? (await import('../files/linked-files.js')).linkedInfo(s.links, p, { dir: s.dir, head: opts?.head === true, projects: hub.dirs() }) : s;
    },
    listAllFiles: onProject(async (dir) => (await import('../files/files.js')).listAllFiles(dir)),
    searchFiles: onProject(async (dir, q) => (await import('../files/find.js')).searchFiles(dir, q)), // 261 e3: the Files panel's search
    gitStage: onProject(async (dir, rel) => (await import('../files/files.js')).gitStage(dir, rel)),
    gitUnstage: onProject(async (dir, rel) => (await import('../files/files.js')).gitUnstage(dir, rel)),
    gitRevert: onProject(async (dir, rel) => (await import('../files/files.js')).gitRevert(dir, rel)),
  };

  /**
   * POST /files/upload?dir=<project>&chat=<chatId>&name=<file name> – one chat attachment, the raw file
   * as the body (no multipart, no new dependency; the name in the query: headers cannot carry UTF-8). The same checks
   * as the JSON API: POST, Origin, token; a registered project and an existing chat. At most 25 MB (Content-Length and
   * the bytes read). → 200 { result: { ok, files: [{ name, path, size, kind, type }] } } · 4xx { error }.
   * Saved to <data>/uploads/<chatId>/<clean name> (<data>: the project's data folder, src/migrate.js) (src/uploads.js); then chatSend(…, { text, attachments }).
   *
   * POST /files/task?dir=<project>&task=<taskId>&name=<file name> (kind "task", 022 e2) – a file pinned to an
   * automation: the same checks and limits, an existing task of the project; saved to .domek/files/<taskId>/
   * (src/taskfiles.js). → 200 { result: { ok, files: [file] } }.
   *
   * POST /files/upload?dir=<project>&term=<PTY id>&name=<file name> (036, 134) – any file for a live terminal of the
   * project (Messages field or dropped/pasted into the terminal), saved to <data>/uploads/<PTY id>/ (src/uploads.js
   * saveTermFile); the file has `abs` – the absolute path referenced for the agent.
   *
   * POST /files/project?dir=<project>&folder=<rel, '' = the project folder>&name=<file name>[&both=1] (kind "project",
   * 261 e2) – a file into a folder of the project: the same checks and limits (src/files/ops.js saveProjectFile). A taken
   * name → 200 { result: { ok: false, taken: true } } and nothing is written; both=1 → "name (2).ext".
   */
  async function handleChatUpload(req, res, url, kind = 'chat') {
    const refuse = (code, error) => {
      sendJson(res, code, { error });
      req.resume(); // drain the body – the answer is already out
    };
    if (req.method !== 'POST') return refuse(405, 'POST only');
    if (!originOk(req)) return refuse(403, 'bad origin');
    if (!authed(req)) return refuse(401, 'token needed');
    const dir = url.searchParams.get('dir');
    if (!known(dir)) return refuse(404, 'unknown project');
    const up = await import('../files/uploads.js');
    const len = Number(req.headers['content-length']);
    const heavy = Number.isFinite(len) && len > up.UPLOAD_MAX ? `file too large (max ${up.UPLOAD_MAX / 1024 / 1024} MB)` : null;
    if (kind === 'project') {
      if (heavy) return refuse(413, heavy);
      const q = url.searchParams;
      const { ok, file, ...no } = await (await import('../files/ops.js')).saveProjectFile(dir, q.get('folder') || '', q.get('name') || '', { stream: req }, { keepBoth: q.get('both') === '1' });
      sendJson(res, no.tooLarge ? 413 : 200, no.tooLarge ? { error: no.error } : { result: ok ? { ok, files: [file] } : { ok, ...no } });
      return void req.resume(); // a refusal leaves the body unread
    }
    if (kind === 'chat' && url.searchParams.has('term')) kind = 'term';
    const tf = kind === 'task' ? await import('../files/taskfiles.js') : null;
    const ref = url.searchParams.get(tf ? 'task' : kind) || '';
    // an image for a live terminal of this project (its PTY id); an ended one is no longer in the list
    const liveTerm = () => !!ptys && up.validTermId(ref) && ptys.terms.meta(ref)?.dir === dir;
    if (tf ? !tf.findTask(dir, ref) : kind === 'term' ? !liveTerm() : !up.chatExists(dir, ref)) return refuse(404, tf ? 'no such task' : kind === 'term' ? 'no such terminal session (it has ended?)' : 'no such chat');
    if (heavy) return refuse(413, heavy);
    const name = url.searchParams.get('name') || '';
    const r = tf ? await tf.saveTaskFile(dir, ref, name, { stream: req }) : kind === 'term' ? await up.saveTermFile(dir, ref, name, { stream: req }) : await up.saveUpload(dir, ref, name, { stream: req });
    if (!r.ok) return refuse(r.tooLarge ? 413 : r.notImage ? 415 : 400, r.error);
    hub.onChange?.();
    sendJson(res, 200, { result: { ok: true, files: [r.file] } });
  }

  /**
   * GET /files/raw?dir=<project>&path=<rel>[&download=1] – a project file (already behind the token: cookie or
   * Bearer). Only for a registered project, realpath inside it (src/files.js). Inline only for raster images and
   * PDF; SVG, HTML and the rest go as application/octet-stream attachments (never rendered on this origin).
   */
  async function sendProjectFile(req, res, url) {
    const dir = url.searchParams.get('dir');
    if (!known(dir)) return sendJson(res, 404, { error: 'unknown project' });
    const { rawFile, disposition } = await import('../files/files.js');
    const f = rawFile(dir, url.searchParams.get('path') || '', { download: url.searchParams.get('download') === '1' });
    if (!f.ok) return sendJson(res, /too large/.test(f.error) ? 413 : 404, { error: f.error });
    return streamRaw(req, res, f, disposition);
  }

  /**
   * GET /files/linked?src=<session JSON>&path=<abs or ~/ path>[&download=1] – a file an agent linked in its
   * Messages (src/linked-files.js): served only when the path was linked in an agent message of that session (or
   * lies in the session's project). Inline: raster images, PDF, SVG (image/svg+xml + a sandbox CSP); the rest – HTML
   * too – as an application/octet-stream attachment.
   */
  async function sendLinkedFile(req, res, url) {
    let src = null;
    try {
      src = JSON.parse(url.searchParams.get('src') || 'null');
    } catch {}
    const L = await import('../files/linked-files.js');
    const s = await linkedSession(src, url.searchParams.get('path'));
    if (!s.ok) return sendJson(res, 404, { error: s.error });
    const f = L.linkedRaw(s.links, url.searchParams.get('path') || '', { dir: s.dir, download: url.searchParams.get('download') === '1' });
    if (!f.ok) return sendJson(res, /too large/.test(f.error) ? 413 : /not allowed/.test(f.error) ? 403 : 404, { error: f.error });
    return streamRaw(req, res, f, (await import('../files/files.js')).disposition);
  }
  /** the session a linked file belongs to → { ok, links, dir } (only registered projects / live terminals). */
  async function linkedSession(src, want = null) {
    const L = await import('../files/linked-files.js');
    const ref = L.sessionRef(src);
    if (!ref) return { ok: false, error: 'unknown session' };
    const key = L.sessionKey(ref);
    if (ref.kind === 'chat' || ref.kind === 'ext') {
      if (!known(ref.dir)) return { ok: false, error: 'unknown project' };
      const load = ref.kind === 'chat' ? () => data.chatEventsFor(ref.dir, ref.id, 0) : () => data.externalSessionFor(ref.dir, ref.agent, ref.id, 0);
      return { ok: true, links: await L.sessionLinks(key, load, { want }), dir: ref.dir };
    }
    // a live terminal of this server (any viewer holding the token may attach to it anyway)
    const info = ptys?.terms.info(ref.id);
    if (!info && !(ref.dir && known(ref.dir))) return { ok: false, error: 'the terminal session has ended' };
    if (!info) return { ok: true, links: await L.sessionLinks(key, () => null, { want, output: () => null }), dir: ref.dir }; // 215: ended, still on screen
    const m = ptys.terms.meta(ref.id) || {};
    const dir = [m.dir, ref.dir, m.cwd].find((d) => typeof d === 'string' && known(d)) || null;
    return { ok: true, links: await L.sessionLinks(key, () => data.sessionMessages(info, 0), { want, output: () => L.terminalOutput(ptys.terms, ref.id) }), dir };
  }

  function streamRaw(req, res, f, disposition) {
    // Open once with O_NOFOLLOW + O_NONBLOCK and fstat the fd (prevents TOCTOU symlink swap and FIFO hangs)
    let fd;
    let st;
    try {
      const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);
      fd = fs.openSync(f.path, flags);
      st = fs.fstatSync(fd);
      if (!st.isFile()) {
        fs.closeSync(fd);
        return sendJson(res, 404, { error: 'not a regular file' });
      }
    } catch {
      if (fd !== undefined) {
        try {
          fs.closeSync(fd);
        } catch {}
      }
      return sendJson(res, 404, { error: 'cannot read the file' });
    }
    const size = st.size;
    headers(res, {
      'Content-Type': f.type,
      'Content-Length': String(size),
      'Content-Disposition': disposition(f.name, f.inline),
      'Cross-Origin-Resource-Policy': 'same-origin',
    });
    // a PDF opened inline (its own tab – the page never frames it, X-Frame-Options stays DENY): Chrome's PDF viewer
    // does not render under the page's CSP – as GET /output/ (028 e2). Only application/pdf; nothing else changes.
    if (f.inline && f.type === 'application/pdf') res.removeHeader('Content-Security-Policy');
    else if (f.csp) res.setHeader('Content-Security-Policy', f.csp); // SVG – sandboxed, no scripts, no fetches
    res.writeHead(200);
    if (req.method === 'HEAD' || !size) {
      fs.closeSync(fd);
      return res.end();
    }
    const stream = fs.createReadStream(null, { fd, autoClose: true, end: Math.max(0, size - 1) });
    stream.once('error', () => res.destroy());
    stream.pipe(res);
  }

  const failed = (res, error = null) => (e) => res.headersSent || sendJson(res, 500, { error: error || e.message });
  return {
    api,
    /** The upload routes (they check the method, the origin and the token) → false: not one of them. */
    upload(req, res, url) {
      const kind = { '/files/upload': 'chat', '/files/task': 'task', '/files/project': 'project' }[url.pathname];
      if (kind) handleChatUpload(req, res, url, kind).catch(failed(res));
      return !!kind;
    },
    /** GET /files/raw, /files/linked → false: not one of them. */
    send(req, res, url) {
      const fn = { '/files/raw': sendProjectFile, '/files/linked': sendLinkedFile }[url.pathname];
      if (fn) fn(req, res, url).catch(failed(res, 'cannot send the file'));
      return !!fn;
    },
  };
}
