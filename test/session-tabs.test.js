// 207 (Variant 1): live session tab = live session (1:1 with left column).
// Tests the real ESM modules desktop/renderer/app/{tabs,sidebar,terminal-files,conversation-files}.js
// inside a minimal DOM harness + source-level wiring assertions.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

// ---- Minimal DOM & browser globals so real ESM renderer modules can be imported ----
class MockClassList {
  constructor(el) {
    this.el = el;
    this.set = new Set();
  }
  _syncFrom(cls) {
    this.set = new Set(String(cls || '').split(/\s+/).filter(Boolean));
  }
  _syncTo() {
    this.el._className = [...this.set].join(' ');
  }
  add(...xs) {
    for (const x of xs) if (x) this.set.add(x);
    this._syncTo();
  }
  remove(...xs) {
    for (const x of xs) this.set.delete(x);
    this._syncTo();
  }
  toggle(x, force) {
    const on = force === undefined ? !this.set.has(x) : !!force;
    if (on) this.set.add(x);
    else this.set.delete(x);
    this._syncTo();
    return on;
  }
  contains(x) {
    return this.set.has(x);
  }
}

class MockEl {
  constructor(tag = 'div') {
    this.tagName = tag.toUpperCase();
    this.attrs = Object.create(null);
    this.dataset = Object.create(null);
    this.style = Object.create(null);
    this.children = [];
    this.listeners = new Map();
    this.parentNode = null;
    this._className = '';
    this.classList = new MockClassList(this);
    this._text = '';
    this.value = '';
    this.disabled = false;
    this.scrollTop = 0;
    this.scrollLeft = 0;
    this.scrollWidth = 0;
    this.clientWidth = 100;
    this.clientHeight = 100;
    this.scrollHeight = 100;
  }
  get className() {
    return this._className;
  }
  set className(v) {
    this._className = String(v || '');
    this.classList._syncFrom(this._className);
  }
  get id() {
    return this.attrs.id || '';
  }
  set id(v) {
    this.attrs.id = String(v);
  }
  get title() {
    return this.attrs.title || '';
  }
  set title(v) {
    this.attrs.title = String(v);
  }
  get textContent() {
    if (!this.children.length) return this._text;
    return this.children.map((c) => (typeof c === 'string' ? c : c.textContent)).join('');
  }
  set textContent(v) {
    this.children = [];
    this._text = String(v ?? '');
  }
  get outerHTML() {
    const attrs = Object.entries(this.attrs)
      .map(([k, v]) => `${k}="${String(v)}"`)
      .join(' ');
    const cls = this._className ? ` class="${this._className}"` : '';
    const inner = this.children.length ? this.children.map((c) => (typeof c === 'string' ? c : c.outerHTML)).join('') : this._text;
    return `<${this.tagName.toLowerCase()}${cls}${attrs ? ` ${attrs}` : ''}>${inner}</${this.tagName.toLowerCase()}>`;
  }
  setAttribute(k, v) {
    this.attrs[k] = String(v);
    if (k === 'class') this.className = v;
    if (k.startsWith('data-')) {
      const key = k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      this.dataset[key] = String(v);
    }
  }
  getAttribute(k) {
    return k in this.attrs ? this.attrs[k] : null;
  }
  removeAttribute(k) {
    delete this.attrs[k];
  }
  hasAttribute(k) {
    return k in this.attrs;
  }
  addEventListener(ev, fn) {
    if (!this.listeners.has(ev)) this.listeners.set(ev, []);
    this.listeners.get(ev).push(fn);
  }
  removeEventListener(ev, fn) {
    if (!this.listeners.has(ev)) return;
    this.listeners.set(ev, this.listeners.get(ev).filter((f) => f !== fn));
  }
  append(...nodes) {
    for (const n of nodes) {
      if (n == null || n === false) continue;
      if (Array.isArray(n)) {
        this.append(...n);
        continue;
      }
      if (typeof n === 'string') this.children.push(n);
      else {
        n.parentNode = this;
        this.children.push(n);
      }
    }
  }
  prepend(...nodes) {
    const list = [];
    for (const n of nodes) {
      if (n == null || n === false) continue;
      if (typeof n !== 'string') n.parentNode = this;
      list.push(n);
    }
    this.children.unshift(...list);
  }
  replaceChildren(...nodes) {
    this.children = [];
    this._text = '';
    this.append(...nodes);
  }
  insertBefore(node, ref) {
    if (node.parentNode) node.remove();
    node.parentNode = this;
    const i = ref ? this.children.indexOf(ref) : -1;
    if (i < 0) this.children.push(node);
    else this.children.splice(i, 0, node);
    return node;
  }
  replaceChild(next, prev) {
    const i = this.children.indexOf(prev);
    if (i < 0) return prev;
    if (next.parentNode) next.remove();
    next.parentNode = this;
    prev.parentNode = null;
    this.children.splice(i, 1, next);
    return prev;
  }
  replaceWith(next) {
    this.parentNode?.replaceChild(next, this);
  }
  get childNodes() {
    return this.children;
  }
  get firstChild() {
    return this.children[0] || null;
  }
  get nextSibling() {
    if (!this.parentNode) return null;
    const i = this.parentNode.children.indexOf(this);
    return i >= 0 ? this.parentNode.children[i + 1] || null : null;
  }
  remove() {
    if (!this.parentNode) return;
    this.parentNode.children = this.parentNode.children.filter((c) => c !== this);
    this.parentNode = null;
  }
  before() {}
  after() {}
  focus() {}
  select() {}
  scrollIntoView() {}
  trigger(ev, e = {}) {
    const evt = { stopPropagation() {}, preventDefault() {}, currentTarget: this, target: this, ...e };
    const results = [];
    if (typeof this[`on${ev}`] === 'function') results.push(this[`on${ev}`](evt));
    for (const fn of this.listeners.get(ev) || []) results.push(fn(evt));
    return results.at(-1);
  }
  click() {
    return this.trigger('click');
  }
  getBoundingClientRect() {
    return { left: 0, top: 0, width: 100, height: 20 };
  }
  _matches(sel) {
    const s = sel.trim();
    if (s.startsWith('.')) return this.classList.contains(s.slice(1));
    if (s.startsWith('#')) return this.id === s.slice(1);
    return this.tagName.toLowerCase() === s.toLowerCase();
  }
  querySelectorAll(sel) {
    const out = [];
    const walk = (n) => {
      for (const c of n.children) {
        if (typeof c === 'string') continue;
        if (c._matches(sel)) out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
  }
  querySelector(sel) {
    return this.querySelectorAll(sel)[0] || null;
  }
  closest(sel) {
    for (let cur = this; cur; cur = cur.parentNode) if (cur._matches?.(sel)) return cur;
    return null;
  }
  contains(node) {
    for (let cur = node; cur; cur = cur.parentNode) if (cur === this) return true;
    return false;
  }
}

const domEls = new Map();
const getEl = (id) => {
  if (!domEls.has(id)) {
    const el = new MockEl('div');
    el.id = id;
    domEls.set(id, el);
  }
  return domEls.get(id);
};

const storage = new Map();
const localStorageMock = {
  getItem: (k) => (storage.has(k) ? storage.get(k) : null),
  setItem: (k, v) => storage.set(k, String(v)),
  removeItem: (k) => storage.delete(k),
  clear: () => storage.clear(),
};

let ptyExitCb = null;
const calls = {
  ptyAttach: [],
  ptyKill: [],
  ptyDetach: [],
  chatEnd: [],
  toasts: [],
  modals: [],
  ctxMenus: [],
  refresh: 0,
  mobGo: [],
};

let ptyAttachResult = { ok: true };
let chatEndResult = { ok: true };

const ccsMock = {
  onPtyData: () => {},
  onPtyReset: () => {},
  onPtyExit: (cb) => {
    ptyExitCb = cb;
  },
  ptyAttach: async (id, sz, from) => {
    calls.ptyAttach.push({ id, sz, from });
    return typeof ptyAttachResult === 'function' ? ptyAttachResult(id, sz, from) : ptyAttachResult;
  },
  ptyKill: (id) => {
    calls.ptyKill.push(id);
    // simulate async pty:exit unless overridden
    if (ccsMock._autoExit !== false) {
      queueMicrotask(() => ptyExitCb?.(id, ccsMock._exitInfo || { exitCode: 0, signal: null }));
    }
  },
  ptyDetach: (id) => calls.ptyDetach.push(id),
  chatEnd: async (dir, id) => {
    calls.chatEnd.push({ dir, id });
    return typeof chatEndResult === 'function' ? chatEndResult(dir, id) : chatEndResult;
  },
  _autoExit: true,
  _exitInfo: null,
};

const ASST_DIR = '/u/me/.domek/assistant';
const PROJ_A = '/u/me/alpha';

// Install browser globals BEFORE importing renderer ESM modules
globalThis.window = {
  ccs: ccsMock,
  icon: (name) => {
    const s = new MockEl('svg');
    s.dataset.ic = String(name || '');
    return s;
  },
  localStorage: localStorageMock,
  sessionStorage: localStorageMock,
  matchMedia: () => ({ matches: false }),
  addEventListener: () => {},
  zbAssistant: { dir: () => ASST_DIR, isDir: (d) => d === ASST_DIR },
  ccsTermKit: { quotePath: (p) => p, imageLabel: (n) => `[Image #${n}]`, fileLabel: (n) => `[File: ${n}]`, pasteText: (t) => t },
  zbView: { linkedPaths: () => [] },
  zbViewport: { on: () => {}, state: () => ({ height: 800 }) },
  zbDictation: null,
};
globalThis.localStorage = localStorageMock;
globalThis.sessionStorage = localStorageMock;
Object.defineProperty(globalThis, 'navigator', { value: { platform: 'MacIntel' }, configurable: true });
globalThis.ResizeObserver = class {
  observe() {}
};
globalThis.MutationObserver = class {
  observe() {}
};
globalThis.Element = MockEl;
globalThis.Node = MockEl;
globalThis.getComputedStyle = () => ({ animationDuration: '0s', transitionDuration: '0s', getPropertyValue: () => '' });
// Keep toast auto-dismiss timers from holding the Node event loop open for 6 s after tests finish
const origSetTimeout = globalThis.setTimeout;
const trackedTimers = new Set();
globalThis.setTimeout = (fn, ms, ...args) => {
  const t = origSetTimeout(() => {
    trackedTimers.delete(t);
    fn(...args);
  }, ms);
  t.unref?.();
  trackedTimers.add(t);
  return t;
};
after(() => {
  for (const t of trackedTimers) clearTimeout(t);
  trackedTimers.clear();
  globalThis.setTimeout = origSetTimeout;
});
globalThis.requestAnimationFrame = (fn) => fn();
globalThis.document = {
  body: new MockEl('body'),
  documentElement: new MockEl('html'),
  activeElement: null,
  hidden: false,
  getElementById: (id) => getEl(id),
  createElement: (tag) => new MockEl(tag),
  createTextNode: (t) => String(t),
  querySelector: () => null,
  querySelectorAll: () => [],
  addEventListener: () => {},
  removeEventListener: () => {},
};
// Pre-populate elements referenced at module top-level
for (const id of ['tabs', 'tabbar', 'topbar', 'toast', 'modal', 'main', 'detail', 'term', 'termBody', 'termMsgs', 'termJump', 'termAttach', 'termFile', 'termInput', 'termAtt', 'termWake', 'termStopBtn', 'termSendBtn', 'termMic', 'termDictBar', 'chat', 'chatLog', 'chatJump', 'chatAttach', 'chatFile', 'chatInput', 'chatForm', 'chatStopBtn', 'chatSendBtn', 'chatMore', 'winBtn', 'tabListBtn', 'sidebar', 'inbox', 'fview', 'allp']) {
  getEl(id);
}

// Load pure classic helpers into globalThis.window
for (const rel of ['../desktop/renderer/tab-scope.js', '../desktop/renderer/project-split.js', '../desktop/renderer/ux-plus.js']) {
  const code = fs.readFileSync(new URL(rel, import.meta.url), 'utf8');
  vm.runInNewContext(code, { window: globalThis.window, localStorage: localStorageMock, console, Date, Set, Map, Math, JSON, Object, Array, Number, String, Boolean, RegExp, Error, Promise });
}

// Import the real ESM modules under test
const { ctx, register } = await import('../desktop/renderer/app/ctx.js');
const tabsMod = await import('../desktop/renderer/app/tabs.js');
const sidebarMod = await import('../desktop/renderer/app/sidebar.js');
await import('../desktop/renderer/app/terminal-files.js');
const convFilesMod = await import('../desktop/renderer/app/conversation-files.js');
// chat.js starts a queue-flush interval at import – unref it so the test process can end
const origSetInterval = globalThis.setInterval;
globalThis.setInterval = (...a) => {
  const t = origSetInterval(...a);
  t.unref?.();
  return t;
};
const chatMod = await import('../desktop/renderer/app/chat.js');
globalThis.setInterval = origSetInterval;

const closedStack = globalThis.window.zbUx.createClosedStack();
let activeModal = null;
let phoneMode = false;

function resetHarness() {
  storage.clear();
  calls.ptyAttach.length = 0;
  calls.ptyKill.length = 0;
  calls.ptyDetach.length = 0;
  calls.chatEnd.length = 0;
  calls.toasts.length = 0;
  calls.modals.length = 0;
  calls.ctxMenus.length = 0;
  calls.refresh = 0;
  calls.mobGo.length = 0;
  ptyAttachResult = { ok: true };
  chatEndResult = { ok: true };
  ccsMock._autoExit = true;
  ccsMock._exitInfo = null;
  activeModal = null;
  phoneMode = false;
  while (closedStack.size()) closedStack.pop();
  tabsMod.tabs.list = [{ key: 'all', type: 'all' }, { key: 'overview', type: 'overview' }];
  tabsMod.tabs.active = 'overview';
  tabsMod.tabs.shown = 'overview';
  tabsMod.tabs.last = {};
  tabsMod.renderTabbar.sig = null;
  for (const k of Object.keys(sidebarMod.tabDismissed)) delete sidebarMod.tabDismissed[k];
  sidebarMod.exitWaiters.clear();
  sidebarMod.userEndingPtys.clear();
  ctx.terms.clear();
  ctx.unreadTabs.clear();
  ctx.state.dir = PROJ_A;
  ctx.state.proj = { dir: PROJ_A, name: 'alpha' };
  ctx.state.snap = { projects: [{ dir: PROJ_A, name: 'alpha' }] };
  ctx.state.act = { active: [], recent: [], assistant: { dir: ASST_DIR, chats: [] } };
  ctx.state.actReqSeq = 1;
  ctx.state.actDoneSeq = 1;
  ctx.state.screenshot = false;
  getEl('toast').replaceChildren();
  getEl('modal').replaceChildren();
  getEl('modal').className = 'hidden';
}

register({
  state: { dir: PROJ_A, proj: { dir: PROJ_A, name: 'alpha' }, snap: { projects: [{ dir: PROJ_A, name: 'alpha' }] }, act: { active: [], recent: [] }, actReqSeq: 1, actDoneSeq: 1 },
  terms: new Map(),
  term: { id: null, ended: true },
  chatV: { dir: null, id: null, open: false, entries: [] },
  unreadTabs: new Set(),
  closedStack,
  fv: { data: new Map(), source: new Map() },
  chatQStore: { set: () => {}, get: () => [], scopes: () => [] },
  chatQScope: (d, i) => `${d}\n${i}`,
  ux: { getPref: () => null, setPref: () => {} },
  // tabs & sidebar real exports
  ...tabsMod,
  ...sidebarMod,
  afterChatEnd: convFilesMod.afterChatEnd,
  // lightweight stubs for sibling modules
  isPhone: () => phoneMode,
  isByProject: () => true,
  isMarkedUnread: () => false,
  setMarkedUnread: () => {},
  setDrawer: () => {},
  syncSideSel: () => {},
  renderLive: () => {},
  paintHop: () => {}, // 221
  overviewShown: () => {}, // 217
  setDir: (d) => (ctx.state.dir = d), // 253
  selName: () => ctx.state.snap?.projects.find((p) => p.dir === ctx.state.dir)?.name || '',
  renderDetail: () => {},
  refresh: () => {
    calls.refresh++;
  },
  rpVisible: () => false,
  rpEnsure: () => {},
  showAll: () => {},
  showChat: () => {},
  hideChat: () => {},
  showTerm: () => {},
  hideTerm: () => {},
  showInbox: () => {},
  showFview: () => {},
  plainTitle: (s) => String(s || ''),
  sessDisplay: (s) => String(s || ''),
  endIfEmpty: () => {},
  paintTermHead: () => {},
  updateTermBar: () => {},
  setTermState: (txt, inst) => {
    if (inst) inst.stateText = txt;
  },
  agentSetupEnded: () => {},
  branchItem: () => null,
  markUnreadItem: () => null,
  attachTerm: (pty, extra = {}) => tabsMod.openTab({ type: 'term', pty, ...extra }),
  disposeTerm: (pty, { kill = false } = {}) => {
    const inst = ctx.terms.get(pty);
    if (!inst) return;
    ctx.terms.delete(pty);
    if (!inst.ended && inst.id) {
      if (kill) ccsMock.ptyKill(inst.id);
      else ccsMock.ptyDetach(inst.id);
    }
  },
  mobTrack: () => {},
  mobBackTarget: () => 'projects',
  mobGo: (tg) => calls.mobGo.push(tg),
  openModal: (dlg) => {
    activeModal = dlg;
    getEl('modal').className = '';
    getEl('modal').replaceChildren(dlg);
    calls.modals.push(dlg);
  },
  closeModal: () => {
    activeModal = null;
    getEl('modal').className = 'hidden';
    getEl('modal').replaceChildren();
  },
  modalOpen: () => !!activeModal,
  dialogBox: (title, body, foot, cls = '') => {
    const box = new MockEl('div');
    box.className = `dialog ${cls}`;
    const hEl = new MockEl('div');
    hEl.className = 'dlg-head';
    hEl.textContent = title;
    const bEl = new MockEl('div');
    bEl.className = 'dlg-body';
    for (const x of Array.isArray(body) ? body : [body]) bEl.append(x);
    const fEl = new MockEl('div');
    fEl.className = 'dlg-foot';
    for (const x of Array.isArray(foot) ? foot : [foot]) fEl.append(x);
    box.append(hEl, bEl, fEl);
    return box;
  },
  confirmDlg: (text, yesLabel, onYes) => {
    const cancel = new MockEl('button');
    cancel.className = 'btn';
    cancel.textContent = 'Cancel';
    cancel.onclick = () => ctx.closeModal();
    const yes = new MockEl('button');
    yes.className = 'btn primary danger-bg confirm-yes';
    yes.textContent = yesLabel;
    yes.onclick = async () => {
      ctx.closeModal();
      await onYes();
    };
    const body = new MockEl('div');
    body.className = 'confirm-text';
    body.textContent = typeof text === 'string' ? text : text?.textContent || '';
    ctx.openModal(ctx.dialogBox('Are you sure?', body, [cancel, yes], 'small'));
  },
  ctxMenu: (e, items) => calls.ctxMenus.push(items),
  backBtn: () => null,
  sessionDlg: () => {},
});

const modalButtons = () => activeModal?.querySelectorAll('button') || [];
const modalBtn = (label) => modalButtons().find((b) => b.textContent.trim() === label);
const lastToastText = () => {
  const kids = getEl('toast').children;
  return kids.length ? kids[0].textContent : '';
};
const J = (x) => JSON.parse(JSON.stringify(x));

test('Plain Shell: idle shell ends immediately without modal, closes tab, pushes history run to closedStack', async () => {
  resetHarness();
  const row = { type: 'term', pty: 'sh1', dir: PROJ_A, runId: 'r-sh1', agent: 'shell', title: 'Shell · 10:00', state: 'idle' };
  ctx.state.act.active = [row];
  ctx.terms.set('sh1', { id: 'sh1', ended: false, dir: PROJ_A, runId: 'r-sh1', agent: 'shell', head: { title: 'Shell · 10:00' } });
  tabsMod.openTab({ type: 'term', pty: 'sh1', dir: PROJ_A, runId: 'r-sh1', agent: 'shell', title: 'Shell · 10:00' });

  const res = tabsMod.closeTab('term:sh1');
  assert.notEqual(res, 'asked', 'idle shell does not show a modal');
  assert.equal(activeModal, null);
  await res;

  assert.deepEqual(calls.ptyKill, ['sh1']);
  assert.equal(tabsMod.tabOf('term:sh1'), null, 'tab closed');
  assert.equal(tabsMod.tabOf(`run:${PROJ_A}:r-sh1`), null, 'no unsolicited run tab opened');
  assert.match(lastToastText(), /shell ended/);
  assert.deepEqual(J(closedStack.peek()), { key: `run:${PROJ_A}:r-sh1`, type: 'run', dir: PROJ_A, runId: 'r-sh1', title: 'Shell · 10:00', agent: 'shell' });
});

test('Plain Shell: working shell asks "This shell is still running a command. End it?" (Cancel / End shell)', async () => {
  resetHarness();
  const row = { type: 'term', pty: 'sh2', dir: PROJ_A, runId: 'r-sh2', agent: 'shell', title: 'Shell · 10:05', state: 'working' };
  ctx.state.act.active = [row];
  ctx.terms.set('sh2', { id: 'sh2', ended: false, dir: PROJ_A, runId: 'r-sh2', agent: 'shell', head: { title: 'Shell · 10:05' } });
  tabsMod.openTab({ type: 'term', pty: 'sh2', dir: PROJ_A, runId: 'r-sh2', agent: 'shell', title: 'Shell · 10:05' });

  const res = tabsMod.closeTab('term:sh2');
  assert.equal(res, 'asked');
  assert.ok(activeModal);
  assert.match(activeModal.textContent, /This shell is still running a command\. End it\?/);
  assert.ok(modalBtn('Cancel'));
  assert.ok(modalBtn('End shell'));

  // Cancel keeps it alive
  modalBtn('Cancel').click();
  assert.equal(calls.ptyKill.length, 0);
  assert.ok(tabsMod.tabOf('term:sh2'));

  // Confirm ends it and closes tab
  tabsMod.closeTab('term:sh2');
  await modalBtn('End shell').click();
  assert.deepEqual(calls.ptyKill, ['sh2']);
  assert.equal(tabsMod.tabOf('term:sh2'), null);
});

test('Unattached / sleeping PTY: closeTab & endRow call ptyAttach(..., 0) before ptyKill and close tab', async () => {
  resetHarness();
  const row = { type: 'term', pty: 'sleep1', dir: PROJ_A, runId: 'r-s1', agent: 'claude', title: 'Fix bug', state: 'sleeping' };
  ctx.state.act.active = [row];
  // Not in ctx.terms (unattached auto-tab / sleeping terminal)
  tabsMod.openTab({ type: 'term', pty: 'sleep1', dir: PROJ_A, runId: 'r-s1', agent: 'claude', title: 'Fix bug' }, { activate: false, auto: true });

  await tabsMod.closeTab('term:sleep1');
  assert.equal(calls.ptyAttach.length, 1);
  assert.equal(calls.ptyAttach[0].id, 'sleep1');
  assert.equal(calls.ptyAttach[0].from, 0, 'attaches with from=0 so sleeping session is not woken');
  assert.deepEqual(calls.ptyKill, ['sleep1']);
  assert.equal(tabsMod.tabOf('term:sleep1'), null);
  assert.match(lastToastText(), /session ended – Continue from history/);
});

test('Agent session (working / waiting): 3-button modal — Keep in background vs End session & reopenClosedTab (⌘⇧T)', async () => {
  resetHarness();
  const row = { type: 'term', pty: 'ag1', dir: PROJ_A, runId: 'r-ag1', agent: 'claude', title: 'Refactor', state: 'working' };
  ctx.state.act.active = [row];
  ctx.terms.set('ag1', { id: 'ag1', ended: false, dir: PROJ_A, runId: 'r-ag1', agent: 'claude', head: { title: 'Refactor' } });
  tabsMod.openTab({ type: 'term', pty: 'ag1', dir: PROJ_A, runId: 'r-ag1', agent: 'claude', title: 'Refactor' });

  const res = tabsMod.closeTab('term:ag1');
  assert.equal(res, 'asked');
  assert.ok(modalBtn('Cancel'));
  assert.ok(modalBtn('Keep in background'));
  assert.ok(modalBtn('End session'));

  // 1) Keep in background: hides tab without killing PTY, remembers in tabDismissed, pushes live tab to closedStack
  modalBtn('Keep in background').click();
  assert.equal(calls.ptyKill.length, 0);
  assert.deepEqual(calls.ptyDetach, ['ag1']);
  assert.equal(tabsMod.tabOf('term:ag1'), null);
  assert.ok(Object.keys(sidebarMod.tabDismissed).length > 0, 'remembered in tabDismissed');
  assert.equal(closedStack.peek()?.type, 'term');
  assert.equal(closedStack.peek()?.pty, 'ag1');

  // Reopen (⌘⇧T) brings back the live terminal tab and clears dismissed
  tabsMod.reopenClosedTab();
  assert.ok(tabsMod.tabOf('term:ag1'), 'live tab reopened');
  assert.equal(Object.keys(sidebarMod.tabDismissed).length, 0, 'undismissed on reopen');

  // 2) Sidebar endRow on waiting session opens the same 3-button modal; End session kills PTY & pushes run history entry
  row.state = 'waiting';
  ctx.terms.set('ag1', { id: 'ag1', ended: false, dir: PROJ_A, runId: 'r-ag1', agent: 'claude', head: { title: 'Refactor' } });
  const r2 = sidebarMod.endRow(row);
  assert.equal(r2, 'asked');
  assert.ok(modalBtn('Keep in background'));
  assert.ok(modalBtn('End session'));
  await modalBtn('End session').click();

  assert.deepEqual(calls.ptyKill, ['ag1']);
  assert.equal(tabsMod.tabOf('term:ag1'), null);
  assert.equal(tabsMod.tabOf(`run:${PROJ_A}:r-ag1`), null, 'no ghost run tab opened automatically');
  assert.deepEqual(J(closedStack.peek()), { key: `run:${PROJ_A}:r-ag1`, type: 'run', dir: PROJ_A, runId: 'r-ag1', title: 'Refactor', agent: 'claude' });
  // ⌘⇧T now opens the history entry (run), NOT a dead term:ag1
  tabsMod.reopenClosedTab();
  assert.ok(tabsMod.tabOf(`run:${PROJ_A}:r-ag1`));
  assert.equal(tabsMod.tabOf('term:ag1'), null);
});

test('Agent session (chat & Assistant chat): idle ends immediately, working opens 3-button modal, afterChatEnd opens no run tab', async () => {
  resetHarness();
  const chatRow = { type: 'chat', dir: PROJ_A, runId: 'c1', agent: 'claude', title: 'Chat 1', state: 'open' };
  const asstRow = { type: 'chat', dir: ASST_DIR, runId: 'a1', agent: 'claude', title: 'Assistant', state: 'working', open: true };
  ctx.state.act.active = [chatRow];
  ctx.state.act.assistant = { dir: ASST_DIR, chats: [asstRow] };

  tabsMod.openTab({ type: 'chat', dir: PROJ_A, id: 'c1', agent: 'claude', title: 'Chat 1' });
  tabsMod.openTab({ type: 'chat', dir: ASST_DIR, id: 'a1', agent: 'claude', title: 'Assistant' });

  // Idle project chat ends immediately without modal
  await tabsMod.closeTab(`chat:${PROJ_A}:c1`);
  assert.deepEqual(calls.chatEnd, [{ dir: PROJ_A, id: 'c1' }]);
  assert.equal(tabsMod.tabOf(`chat:${PROJ_A}:c1`), null);
  assert.equal(tabsMod.tabOf(`run:${PROJ_A}:c1`), null, 'afterChatEnd does not open a run tab');
  assert.deepEqual(J(closedStack.peek()), { key: `run:${PROJ_A}:c1`, type: 'run', dir: PROJ_A, runId: 'c1', title: 'Chat 1', agent: 'claude' });

  // Working Assistant chat asks 3-button modal
  const res = tabsMod.closeTab(`chat:${ASST_DIR}:a1`);
  assert.equal(res, 'asked');
  assert.ok(modalBtn('Keep in background'));
  assert.ok(modalBtn('End session'));
  await modalBtn('End session').click();
  assert.equal(calls.chatEnd.length, 2);
  assert.deepEqual(calls.chatEnd[1], { dir: ASST_DIR, id: 'a1' });
  assert.equal(tabsMod.tabOf(`chat:${ASST_DIR}:a1`), null);
  assert.equal(tabsMod.tabOf(`run:${ASST_DIR}:a1`), null, 'no run tab for Assistant');
});

test('Terminal without runId (setup / installer): always asks confirmation and never pushes dead term to closedStack', async () => {
  resetHarness();
  ctx.terms.set('setup1', { id: 'setup1', ended: false, dir: null, runId: null, agent: 'shell', setup: 'claude', head: { title: 'Install Claude' } });
  tabsMod.openTab({ type: 'term', pty: 'setup1', dir: null, runId: null, agent: 'shell', title: 'Install Claude' });

  const res = tabsMod.closeTab('term:setup1');
  assert.equal(res, 'asked', 'setup terminal without runId always confirms even though agent=shell and state=idle');
  assert.ok(modalBtn('End and close'));
  await modalBtn('End and close').click();
  assert.deepEqual(calls.ptyKill, ['setup1']);
  assert.equal(tabsMod.tabOf('term:setup1'), null);
  assert.equal(closedStack.size(), 0, 'no dead term pushed to closedStack');
});

test('Close other tabs & Close tabs to the right: single batch confirmation when live sessions are included', async () => {
  resetHarness();
  ctx.state.act.active = [
    { type: 'term', pty: 'p1', dir: PROJ_A, runId: 'r1', agent: 'claude', title: 'One', state: 'idle' },
    { type: 'term', pty: 'p2', dir: PROJ_A, runId: 'r2', agent: 'claude', title: 'Two', state: 'working' },
  ];
  ctx.terms.set('p1', { id: 'p1', ended: false, dir: PROJ_A, runId: 'r1', agent: 'claude' });
  ctx.terms.set('p2', { id: 'p2', ended: false, dir: PROJ_A, runId: 'r2', agent: 'claude' });
  const t1 = tabsMod.openTab({ type: 'term', pty: 'p1', dir: PROJ_A, runId: 'r1', agent: 'claude', title: 'One' });
  tabsMod.openTab({ type: 'file', dir: PROJ_A, path: 'README.md', title: 'README.md' });
  tabsMod.openTab({ type: 'term', pty: 'p2', dir: PROJ_A, runId: 'r2', agent: 'claude', title: 'Two' });

  // Open context menu on t1 and run "Close tabs to the right" (1 file + 1 live session p2)
  tabsMod.renderTabbar();
  const tabEl = getEl('tabs').querySelectorAll('.tab').find((el) => el.dataset.key === t1.key);
  tabEl.trigger('contextmenu');
  const menu = calls.ctxMenus.at(-1);
  assert.ok(menu.some(([lbl]) => lbl.textContent.includes('End session')), 'context menu says End session for live tab');
  assert.ok(menu.some(([lbl]) => lbl.textContent.includes('Keep in background')), 'context menu offers Keep in background');
  const closeRight = menu.find(([lbl]) => lbl.textContent.includes('Close tabs to the right'));
  closeRight[1]();

  assert.ok(activeModal, 'batch confirmation shown before killing live session');
  assert.ok(modalBtn('End 1 session and close'));
  assert.equal(calls.ptyKill.length, 0, 'not killed before confirmation');

  await modalBtn('End 1 session and close').click();
  assert.deepEqual(calls.ptyKill, ['p2']);
  assert.equal(tabsMod.tabOf('term:p2'), null);
  assert.equal(tabsMod.tabOf(`file:${PROJ_A}:README.md`), null);
  assert.ok(tabsMod.tabOf('term:p1'), 'kept tab remains open');
});

test('onPtyExit: normal exit closes tab; info.lost and active non-zero exitCode keep tab open', () => {
  resetHarness();
  // 1) Normal exit (exitCode 0) closes active tab automatically
  ctx.terms.set('ok1', { id: 'ok1', ended: false, dir: PROJ_A, runId: 'rok1', agent: 'claude', head: { title: 'Done' }, t: { write: () => {} } });
  tabsMod.openTab({ type: 'term', pty: 'ok1', dir: PROJ_A, runId: 'rok1', agent: 'claude', title: 'Done' });
  ptyExitCb('ok1', { exitCode: 0, signal: null, lost: false });
  assert.equal(tabsMod.tabOf('term:ok1'), null, 'normal exit closes tab');
  assert.deepEqual(J(closedStack.peek()), { key: `run:${PROJ_A}:rok1`, type: 'run', dir: PROJ_A, runId: 'rok1', title: 'Done', agent: 'claude' });

  // 2) info.lost keeps tab open and sets inst.lost
  const lostInst = { id: 'lost1', ended: false, dir: PROJ_A, runId: 'rlost1', agent: 'claude', head: { title: 'Lost' }, t: { write: () => {} } };
  ctx.terms.set('lost1', lostInst);
  tabsMod.openTab({ type: 'term', pty: 'lost1', dir: PROJ_A, runId: 'rlost1', agent: 'claude', title: 'Lost' });
  ptyExitCb('lost1', { exitCode: null, lost: true });
  assert.ok(tabsMod.tabOf('term:lost1'), 'lost tab stays open for re-attach');
  assert.equal(lostInst.lost, true);

  // 3) Non-zero exitCode on active tab keeps tab open so user sees error; clicking × then closes cleanly without modal
  const errInst = { id: 'err1', ended: false, dir: PROJ_A, runId: 'rerr1', agent: 'shell', head: { title: 'Crash' }, t: { write: () => {} } };
  ctx.terms.set('err1', errInst);
  tabsMod.openTab({ type: 'term', pty: 'err1', dir: PROJ_A, runId: 'rerr1', agent: 'shell', title: 'Crash' });
  ptyExitCb('err1', { exitCode: 1, signal: null, lost: false });
  assert.ok(tabsMod.tabOf('term:err1'), 'non-zero exitCode in active tab stays open');
  assert.equal(errInst.keepEnded, true);
  // Closing this ended tab now simply detaches without ptyKill or modal
  tabsMod.closeTab('term:err1');
  assert.equal(tabsMod.tabOf('term:err1'), null);
  assert.equal(calls.ptyKill.length, 0);

  // 4) Non-zero exitCode on a background tab closes automatically
  const bgInst = { id: 'bg1', ended: false, dir: PROJ_A, runId: 'rbg1', agent: 'shell', head: { title: 'Bg' }, t: { write: () => {} } };
  ctx.terms.set('bg1', bgInst);
  tabsMod.openTab({ type: 'term', pty: 'bg1', dir: PROJ_A, runId: 'rbg1', agent: 'shell', title: 'Bg' }, { activate: false });
  ptyExitCb('bg1', { exitCode: 2, signal: null, lost: false });
  assert.equal(tabsMod.tabOf('term:bg1'), null, 'background non-zero exit closes tab');
});

test('onPtyExit: a message the conversation did not show keeps the window; once it is known to have arrived the window closes', async () => {
  resetHarness();
  const before = ctx.termOutsEnded;
  try {
    for (const [pty, left] of [['msg1', true], ['msg2', false]]) {
      ctx.termOutsEnded = async () => left;
      const inst = { id: pty, ended: false, dir: PROJ_A, runId: `r${pty}`, agent: 'claude', head: { title: 'Msg' }, t: { write: () => {} }, mOut: [{ id: 'm1', text: 'hi', state: 'sent' }] };
      ctx.terms.set(pty, inst);
      tabsMod.openTab({ type: 'term', pty, dir: PROJ_A, runId: inst.runId, agent: 'claude', title: 'Msg' });
      ptyExitCb(pty, { exitCode: null, signal: null, lost: false });
      assert.ok(tabsMod.tabOf(`term:${pty}`), 'open until it is known');
      await new Promise((ok) => setImmediate(ok)); // setTimeout is a stub here
      assert.equal(!!tabsMod.tabOf(`term:${pty}`), left);
    }
  } finally {
    ctx.termOutsEnded = before;
  }
});

test('pruneTabs: removes dead term & chat tabs (even active/non-auto), preserves history chats, lost/keepEnded, and bornSeq guard', () => {
  resetHarness();
  ctx.state.actReqSeq = 5;
  ctx.state.actDoneSeq = 5;
  // Dead active term (restored or ended from phone, not in act.active, not in ctx.terms)
  tabsMod.tabs.list.push({ key: 'term:dead1', type: 'term', pty: 'dead1', dir: PROJ_A, runId: 'rdead', title: 'Ghost' });
  tabsMod.tabs.active = 'term:dead1';
  // Dead chat (ended from phone)
  tabsMod.tabs.list.push({ key: `chat:${PROJ_A}:deadc`, type: 'chat', dir: PROJ_A, id: 'deadc', title: 'Old chat' });
  // History chat opened intentionally from Recent
  tabsMod.tabs.list.push({ key: `chat:${PROJ_A}:histc`, type: 'chat', dir: PROJ_A, id: 'histc', title: 'History chat', history: true });
  // Freshly opened chat during an in-flight refresh (bornSeq === actDoneSeq)
  tabsMod.tabs.list.push({ key: `chat:${PROJ_A}:freshc`, type: 'chat', dir: PROJ_A, id: 'freshc', title: 'Fresh', bornSeq: 5 });
  // Locally lost term (must be kept for re-attach)
  ctx.terms.set('kept1', { id: 'kept1', ended: true, lost: true });
  tabsMod.tabs.list.push({ key: 'term:kept1', type: 'term', pty: 'kept1', dir: PROJ_A, runId: 'rkept', title: 'Kept' });

  tabsMod.pruneTabs();

  assert.equal(tabsMod.tabOf('term:dead1'), null, 'dead active term tab pruned');
  assert.equal(tabsMod.tabOf(`run:${PROJ_A}:rdead`), null, 'not converted into a ghost run tab');
  assert.equal(tabsMod.tabOf(`chat:${PROJ_A}:deadc`), null, 'dead chat tab pruned');
  assert.ok(tabsMod.tabOf(`chat:${PROJ_A}:histc`), 'intentional history chat kept');
  assert.ok(tabsMod.tabOf(`chat:${PROJ_A}:freshc`), 'brand-new chat protected from stale in-flight refresh');
  assert.ok(tabsMod.tabOf('term:kept1'), 'lost terminal kept for re-attach');
});

test('renderTabbar: tab-x tooltip reflects Variant 1 (never says "the session keeps running")', () => {
  resetHarness();
  ctx.state.act.active = [
    { type: 'term', pty: 'sh1', dir: PROJ_A, runId: 'r1', agent: 'shell', title: 'Shell', state: 'idle' },
    { type: 'term', pty: 'cl1', dir: PROJ_A, runId: 'r2', agent: 'claude', title: 'Claude', state: 'working' },
  ];
  tabsMod.openTab({ type: 'term', pty: 'sh1', dir: PROJ_A, runId: 'r1', agent: 'shell', title: 'Shell' });
  tabsMod.openTab({ type: 'term', pty: 'cl1', dir: PROJ_A, runId: 'r2', agent: 'claude', title: 'Claude' });
  tabsMod.openTab({ type: 'file', dir: PROJ_A, path: 'a.js', title: 'a.js' });
  tabsMod.renderTabbar();

  const xBtns = getEl('tabs').querySelectorAll('.tab-x');
  assert.equal(xBtns.length, 3);
  for (const b of xBtns) {
    assert.ok(!/keeps running/i.test(b.title), `tooltip must not say keeps running: ${b.title}`);
  }
  assert.equal(xBtns[0].title, 'End shell');
  assert.equal(xBtns[1].title, 'End session or keep in background');
  assert.equal(xBtns[2].title, 'Close');
});

test('windowsDlg (phone): closing a working session opens modal instead of overwriting with windowsDlg; idle session ends cleanly', async () => {
  resetHarness();
  phoneMode = true;
  ctx.state.act.active = [
    { type: 'term', pty: 'p-work', dir: PROJ_A, runId: 'rw', agent: 'claude', title: 'Working', state: 'working' },
    { type: 'term', pty: 'p-idle', dir: PROJ_A, runId: 'ri', agent: 'shell', title: 'Shell', state: 'idle' },
  ];
  ctx.terms.set('p-work', { id: 'p-work', ended: false, dir: PROJ_A, runId: 'rw', agent: 'claude' });
  ctx.terms.set('p-idle', { id: 'p-idle', ended: false, dir: PROJ_A, runId: 'ri', agent: 'shell' });
  tabsMod.openTab({ type: 'term', pty: 'p-work', dir: PROJ_A, runId: 'rw', agent: 'claude', title: 'Working' });
  tabsMod.openTab({ type: 'term', pty: 'p-idle', dir: PROJ_A, runId: 'ri', agent: 'shell', title: 'Shell' });

  // Open windowsDlg and click × on working session → 3-button modal replaces windowsDlg (not overwritten!)
  tabsMod.windowsDlg();
  assert.ok(activeModal.classList.contains('windows-dlg'));
  const xBtns = activeModal.querySelectorAll('.x');
  assert.equal(xBtns.length, 2);
  xBtns[0].click(); // p-work
  assert.ok(!activeModal.classList.contains('windows-dlg'), 'confirmation modal replaced windowsDlg');
  assert.ok(modalBtn('Keep in background'));
  assert.ok(modalBtn('End session'));
  modalBtn('Cancel').click();

  // Open windowsDlg again and click × on idle shell → ends immediately and refreshes windowsDlg
  tabsMod.windowsDlg();
  const xBtns2 = activeModal.querySelectorAll('.x');
  xBtns2[1].click(); // p-idle
  await new Promise((ok) => origSetTimeout(ok, 10));
  assert.deepEqual(calls.ptyKill, ['p-idle']);
  assert.equal(tabsMod.tabOf('term:p-idle'), null);
  assert.ok(activeModal.classList.contains('windows-dlg'), 'windowsDlg refreshed with remaining tab');
  assert.equal(activeModal.querySelectorAll('.x').length, 1);
});

test('wiring: overview.js detaches Assistant tabs (does not closeTab), phone Back uses mobBack (not closeTab)', () => {
  const ov = fs.readFileSync(new URL('../desktop/renderer/app/overview.js', import.meta.url), 'utf8');
  assert.match(ov, /opts\.fresh \|\| opts\.preset[\s\S]*?ctx\.detachTab\(t\.key/);
  assert.doesNotMatch(ov, /opts\.fresh \|\| opts\.preset[\s\S]*?ctx\.closeTab\(/);
  const pg = fs.readFileSync(new URL('../desktop/renderer/app/phone-gestures.js', import.meta.url), 'utf8');
  assert.match(pg, /ctx\.mobBack\(\)/);
  assert.doesNotMatch(pg, /closeTab/);
});

test('240 e2: a chat the server says has ended turns into its history entry; open, busy, new and the Assistant’s keep the chat window', () => {
  resetHarness();
  ctx.state.actReqSeq = 3;
  ctx.state.actDoneSeq = 3;
  const ENDED = { ok: true, open: false, busy: false };
  // not in Active (e.g. just created by an audit proposal / PR review, or an idle open one): the chat window first
  chatMod.openChat(PROJ_A, 'ended1');
  const key = `chat:${PROJ_A}:ended1`;
  const tab = tabsMod.tabOf(key);
  assert.equal(tab?.type, 'chat', 'openChat never decides on a stale Active list');
  tab.chat = { dir: PROJ_A, id: 'ended1' };
  // the server says: still open (an idle open chat, a new one) / working → nothing changes
  assert.equal(chatMod.endedChatToRun(tab.chat, { ok: true, open: true, busy: false }), null);
  assert.equal(chatMod.endedChatToRun(tab.chat, { ok: true, open: false, busy: true }), null);
  assert.equal(chatMod.endedChatToRun({ ...tab.chat, sending: true }, ENDED), null, 'a message on its way');
  assert.equal(chatMod.endedChatToRun(tab.chat, { ok: false, error: 'x' }), null);
  assert.ok(tabsMod.tabOf(key));
  // ended → the run tab takes its place (and the screen)
  const run = chatMod.endedChatToRun(tab.chat, ENDED);
  const runKey = `run:${PROJ_A}:ended1`;
  assert.equal(run?.key, runKey);
  assert.equal(tabsMod.tabOf(key), null, 'the chat window is gone');
  assert.equal(tabsMod.tabOf(runKey)?.type, 'run', 'its history entry instead (transcript + Continue)');
  assert.equal(tabsMod.tabs.active, runKey);

  // the Assistant's conversation keeps its chat window, ended or not
  ctx.state.act.assistant = { dir: ASST_DIR, chats: [] };
  chatMod.openChat(ASST_DIR, 'as-old');
  const at = tabsMod.tabOf(`chat:${ASST_DIR}:as-old`);
  at.chat = { dir: ASST_DIR, id: 'as-old' };
  assert.equal(chatMod.endedChatToRun(at.chat, ENDED), null, 'the Assistant is not the old view');
  assert.ok(tabsMod.tabOf(`chat:${ASST_DIR}:as-old`));
  // an external session's window (ext) is not touched
  assert.equal(chatMod.endedChatToRun({ dir: PROJ_A, id: null, ext: { agent: 'claude', id: 'e1' } }, ENDED), null);

  // live chat opened the same way is not a history tab – and goes away once it is gone from Active
  ctx.state.act.active = [{ type: 'chat', dir: PROJ_A, runId: 'live1', state: 'open' }];
  chatMod.openChat(PROJ_A, 'live1');
  assert.equal(tabsMod.tabOf(`chat:${PROJ_A}:live1`)?.history, undefined);
  tabsMod.tabs.ready = true; // app.js sets it after restoring the saved tabs (229 e2)
  tabsMod.saveTabs();
  const saved = tabsMod.loadTabs();
  assert.equal(saved.list.find((t) => t.key === runKey)?.runId, 'ended1', 'the history entry is saved like any run tab');
  tabsMod.tabs.list = [{ key: 'all', type: 'all' }, { key: 'overview', type: 'overview' }, ...saved.list];
  ctx.state.act.active = [];
  tabsMod.pruneTabs();
  assert.ok(tabsMod.tabOf(runKey), 'kept after reload + pruneTabs');
  assert.equal(tabsMod.tabOf(`chat:${PROJ_A}:live1`), null, 'chat that ended elsewhere is pruned');
});

test('207 e2: ⌘W / middle click (hideTab) hide a live session like Keep in background, never end it', () => {
  resetHarness();
  const row = { type: 'term', pty: 'w1', dir: PROJ_A, runId: 'r-w1', agent: 'claude', title: 'Work', state: 'idle' };
  const shellRow = { type: 'term', pty: 'sh1', dir: PROJ_A, runId: 'r-sh1', agent: 'shell', title: 'Shell', state: 'idle' };
  const chatRow = { type: 'chat', dir: PROJ_A, runId: 'cw', agent: 'claude', title: 'Chat', state: 'open' };
  ctx.state.act.active = [row, shellRow, chatRow];
  ctx.terms.set('w1', { id: 'w1', ended: false, dir: PROJ_A, runId: 'r-w1', agent: 'claude' });
  ctx.terms.set('sh1', { id: 'sh1', ended: false, dir: PROJ_A, runId: 'r-sh1', agent: 'shell' });
  tabsMod.openTab({ type: 'term', pty: 'w1', dir: PROJ_A, runId: 'r-w1', agent: 'claude', title: 'Work' });
  tabsMod.openTab({ type: 'term', pty: 'sh1', dir: PROJ_A, runId: 'r-sh1', agent: 'shell', title: 'Shell' });
  tabsMod.openTab({ type: 'chat', dir: PROJ_A, id: 'cw', agent: 'claude', title: 'Chat' });
  tabsMod.openTab({ type: 'run', dir: PROJ_A, runId: 'old', title: 'Old run' });

  for (const k of ['term:w1', 'term:sh1', `chat:${PROJ_A}:cw`]) {
    assert.equal(tabsMod.hideTab(k), true);
    assert.equal(tabsMod.tabOf(k), null, `${k} hidden`);
  }
  assert.equal(activeModal, null, 'no confirmation – nothing ends');
  assert.equal(calls.ptyKill.length, 0, 'no PTY killed');
  assert.equal(calls.chatEnd.length, 0, 'no chat ended');
  assert.deepEqual(calls.ptyDetach.sort(), ['sh1', 'w1']);
  assert.ok(Object.keys(sidebarMod.tabDismissed).length >= 3, 'remembered as Keep in background');
  assert.equal(closedStack.peek()?.type, 'chat', 'live tab on ⌘⇧T stack');

  // any other tab simply closes
  assert.equal(tabsMod.hideTab(`run:${PROJ_A}:old`), true);
  assert.equal(tabsMod.tabOf(`run:${PROJ_A}:old`), null);

  // a terminal started a moment ago (not in Active yet) with a history entry: hidden, never killed
  ctx.state.act.active = [];
  ctx.terms.set('new1', { id: 'new1', ended: false, dir: PROJ_A, runId: 'r-new1', agent: 'shell' });
  tabsMod.openTab({ type: 'term', pty: 'new1', dir: PROJ_A, agent: 'shell', title: 'Shell' });
  assert.equal(tabsMod.hideTab('term:new1'), true);
  assert.equal(tabsMod.tabOf('term:new1'), null);
  assert.equal(calls.ptyKill.length, 0, 'fresh terminal not killed by ⌘W');
  assert.equal(activeModal, null);
  // a terminal without a history entry (setup / installer): asks like ×, kills nothing by itself
  ctx.terms.set('setup1', { id: 'setup1', ended: false, dir: PROJ_A, agent: 'claude' });
  tabsMod.openTab({ type: 'term', pty: 'setup1', dir: PROJ_A, agent: 'claude', title: 'Setup' });
  assert.equal(tabsMod.hideTab('term:setup1'), 'asked');
  assert.ok(modalBtn('End and close'));
  assert.equal(calls.ptyKill.length, 0);
  assert.ok(tabsMod.tabOf('term:setup1'), 'still open until confirmed');
  ctx.closeModal();

  // wiring: ⌘W (palette, both paths) and the middle click go through hideTab; × stays closeTab
  const pal = fs.readFileSync(new URL('../desktop/renderer/app/palette.js', import.meta.url), 'utf8');
  assert.equal((pal.match(/ctx\.hideTab\(ctx\.curTab\(\)\.key\)/g) || []).length, 2);
  assert.doesNotMatch(pal, /ctx\.closeTab\(ctx\.curTab\(\)/);
  const tb = fs.readFileSync(new URL('../desktop/renderer/app/tabs.js', import.meta.url), 'utf8');
  assert.match(tb, /onauxclick: \(e\) => e\.button === 1 && hideTab\(t\.key\)/);
});

test('253: refresh – the project clicked last wins, a late answer about another one changes nothing, an error is told per project', async () => {
  resetHarness();
  const data = await import('../desktop/renderer/app/data.js');
  const B = '/tmp/zb253-b';
  const snap = { projects: [{ dir: PROJ_A, name: 'alpha' }, { dir: B, name: 'beta' }] };
  const waits = {};
  const asked = [];
  const ccs = window.ccs;
  const keep = { state: { ...ctx.state }, tabs: ctx.tabs };
  window.ccs = {
    ...ccs,
    snapshot: async () => snap,
    project: (dir) => (asked.push(dir), new Promise((ok, no) => (waits[dir] = { ok: () => ok({ dir, name: dir, schedules: [], runs: [] }), no: (m) => no(new Error(m)) }))),
    active: undefined,
  };
  const drawn = [];
  register({
    setDir: data.setDir, selName: data.selName,
    loadAgentInfo: async () => {}, renderCodeUpdate: () => {}, onbSync: () => {}, learnLoad: () => {}, learnV: {}, pruneTabs: () => {}, syncTabTitles: () => {}, syncMobNav: () => {},
    gestureHeld: () => false, liveSig: () => '', render: () => drawn.push([ctx.state.dir, ctx.state.proj?.dir || null, ctx.state.projErr?.text || null]), renderMain: () => {},
  });
  Object.assign(ctx.state, { dir: PROJ_A, proj: null, projErr: null, runId: null, run: null, busy: false, sig: null });
  data.projCache.clear();
  const tick = () => new Promise((r) => origSetTimeout(r, 5)); // setTimeout is a stub here
  try {
    const first = data.refresh();
    await tick();
    data.setDir(B);
    assert.equal(ctx.state.proj, null, 'nothing of the last project is left');
    assert.equal(data.selName(), 'beta', 'its name is known at once');
    const second = data.refresh();
    await tick();
    assert.deepEqual(asked, [PROJ_A, B], 'the second project does not wait for the first answer');
    waits[B].ok();
    await second;
    waits[PROJ_A].ok();
    await first;
    assert.equal(ctx.state.proj.dir, B);
    assert.deepEqual(drawn, [[B, B, null]], 'only the clicked project was drawn');
    assert.equal(ctx.state.busy, false);
    // back to A, which cannot be read
    data.setDir(PROJ_A);
    const third = data.refresh();
    await tick();
    waits[PROJ_A].no('EACCES');
    await third;
    assert.deepEqual(drawn.at(-1), [PROJ_A, null, 'EACCES']);
    // B again: its last answer at once
    data.setDir(B);
    assert.equal(ctx.state.proj?.dir, B);
    assert.equal(ctx.state.projErr, null);
  } finally {
    window.ccs = ccs;
    Object.assign(ctx.state, keep.state);
  }
});
