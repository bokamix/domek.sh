// 192: the notch overlay's bridge (sandboxed, CommonJS) – five calls, nothing else. Only desktop/renderer/notch.html
// gets it; main.js checks every sender as well (trustedNotch).
const { contextBridge, ipcRenderer } = require('electron');

const ownPage = location.protocol === 'file:' && /\/renderer\/notch\.html$/.test(location.pathname);

if (ownPage)
  contextBridge.exposeInMainWorld('zbNotchApi', {
    /** main.js → the page: { data, layout } on every change. */
    onState: (fn) => {
      const h = (_e, st) => fn(st);
      ipcRenderer.on('notch:state', h);
      return () => ipcRenderer.removeListener('notch:state', h);
    },
    /** the mouse came in (true) / left (false) – main.js expands / collapses the window. */
    hover: (inside) => ipcRenderer.send('notch:hover', !!inside),
    /** a session's row clicked – the main window comes up with it open. */
    open: (key) => ipcRenderer.send('notch:open', String(key || '')),
    /** the ✕ in the header – collapse now. */
    collapse: () => ipcRenderer.send('notch:collapse'),
    /** the eye-slash on a row – hide that session until its state changes. */
    dismiss: (key) => ipcRenderer.send('notch:dismiss', String(key || '')),
  });
