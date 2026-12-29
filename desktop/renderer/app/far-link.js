// 260 e3: the desktop app's page works on another computer: web-api.js as in a browser, but its calls, files and
// WebSocket go over IPC to the app's main process (desktop/far.js), which connects – no domek serve is needed here.
// zbFarLink(bridge, id) → what web-api.js uses instead of fetch / WebSocket; zbFarLink.api(…) → the methods of
// window.ccs that differ from a browser's. A classic script: window.zbFarLink; tested in test/machines.test.js.
(function (root) {
  const reply = (r) => ({ status: r.status, ok: r.status === 200, statusText: '', json: async () => (r.text != null ? JSON.parse(r.text) : r.body), clone: () => reply(r) });

  function link(bridge, id) {
    const socks = new Map(); // n → Socket
    let n = Math.floor(Math.random() * 1e9); // a reloaded page never takes the old one's messages for its own
    bridge.onWs((k, what, v) => socks.get(k)?._heard(what, v));

    /** As much of a WebSocket as web-api.js uses. Text = from the other computer, bytes = from this one (as from serve). */
    class Socket {
      constructor() {
        this.readyState = 0;
        this._n = ++n;
        socks.set(this._n, this);
        bridge.wsOpen(id, this._n);
      }
      send(text) {
        if (this.readyState === 1) bridge.wsSend(this._n, text);
      }
      close() {
        if (this.readyState === 3) return;
        bridge.wsClose(this._n);
        this._end(1000);
      }
      _end(code) {
        this.readyState = 3;
        socks.delete(this._n);
        setTimeout(() => this.onclose?.({ code }), 0);
      }
      _heard(what, v) {
        if (what === 'close') return this._end(v);
        if (what === 'open') {
          this.readyState = 1;
          return this.onmessage?.({ data: new TextEncoder().encode('{"t":"main","args":[{}]}').buffer });
        }
        try {
          this.onmessage?.({ data: v });
        } finally {
          bridge.wsTaken(this._n, v.length); // the next ones may come
        }
      }
    }
    const aborted = (signal) => new Promise((_ok, no) => signal.addEventListener('abort', () => no(new Error('aborted')), { once: true }));
    return {
      Socket,
      post(name, args, signal) {
        const p = bridge.call(id, name, args).then(reply);
        return signal ? Promise.race([p, aborted(signal)]) : p;
      },
      upload: async (route, params, body, type) => reply(await bridge.upload(id, `/${route}`, Object.fromEntries(params), body instanceof Blob ? await body.arrayBuffer() : body, type)),
      file: async (how, rest, params, name) => reply(await bridge[how](id, rest, params, name)),
    };
  }

  /**
   * desk: a link; app: the preload's own methods (this computer); web: window.ccs as made for a browser; seen(reply) →
   * reply: web-api.js notes the computer's state in it. → window.ccs of a page that works on another computer.
   */
  link.api = ({ desk, app, web, split, machine, seen }) => {
    const file = async (how, rest, params, name) => {
      const r = await seen(await desk.file(how, rest, params, name));
      const j = await r.json();
      return r.ok ? j.result : { ok: false, error: j?.error || `error ${r.status}` };
    };
    const at = (dir, rel) => ['/files/raw', { dir, path: rel }, rel];
    const linked = (src, p) => ['/files/linked', { src: JSON.stringify(src), path: p }, p];
    const output = (runId, name) => [`/output/${encodeURIComponent(runId)}/${encodeURIComponent(name)}`, {}, name];
    const image = async (where) => {
      const r = await file('preview', ...where);
      return !r.ok || r.url ? r : { ok: false, error: r.error || 'only images have a preview' };
    };
    const out = { ...web };
    // always this computer's: exactly what the app itself has of them (no Web Push…)
    for (const k of split.HOME) {
      if (k in app) out[k] = app[k];
      else delete out[k];
    }
    for (const k of split.DEVICE) if (k in app) out[k] = app[k];
    // a browser's addresses of files: the page asks for the bytes instead (fileData / linkedData)
    delete out.fileUrl;
    delete out.linkedUrl;
    return Object.assign(out, {
      onShell: app.onShell, // the page's files are this app's
      fileData: (dir, rel) => image(at(dir, rel)),
      linkedData: (src, p) => image(linked(src, p)),
      // no progress over IPC: half way while it is on its way
      uploadFile: async (kind, dir, ref, f, onProgress, opts) => {
        onProgress?.(0.5);
        const r = await seen(await desk.upload(split.uploadRoute(kind), split.uploadQuery(kind, dir, ref, f, opts), f, 'application/octet-stream'));
        const j = await r.json().catch(() => null);
        return r.ok ? j?.result || { ok: false, error: 'no answer' } : { ok: false, error: j?.error || `error ${r.status}` };
      },
      openFile: (dir, rel) => file('openFile', ...at(dir, rel)),
      downloadFile: (dir, rel) => file('save', ...at(dir, rel)),
      linkedDownload: (src, p) => file('save', ...linked(src, p)),
      outputPreview: async (runId, name) => {
        const r = await file('preview', ...output(runId, name));
        return r.ok && r.kind === 'image' ? { ...r, src: r.url } : r;
      },
      outputOpen: (runId, name, how) => (how === 'reveal' ? web.outputOpen(runId, name, how) : file(how === 'save' ? 'save' : 'openFile', ...output(runId, name))),
      // a click on a notification, in the notch or in the menu bar's icon is about the main computer: it leads there – but
      // for a link that names its computer (#at/<id>/…, e4: openLink)
      onAction: (fn) => app.onAction((act) => (act && typeof act === 'object' && act.focusTag && !String(act.focusTag).startsWith('#at/') ? machine.go(null, '', act) : fn(act))),
    });
  };
  root.zbFarLink = link;
})(window);
