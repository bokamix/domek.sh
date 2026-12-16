// `domek claude [args]`, `domek hermes [args]`, `domek shell`, `domek attach [id]` (036): this terminal becomes one more viewer
// of a PTY owned by `domek serve` (session-host.js) – like `tmux attach`: raw mode, the window size follows this
// terminal, every key goes to the program (Ctrl-C too). Ctrl-\ detaches (like dtach); the session lives on and the
// phone (or `domek attach` later) can take it over.
import { WebSocket } from 'ws';
import { findServer } from './session-host.js';

export const DETACH_KEY = '\x1c'; // Ctrl-\ (dtach's default)
// the same key when the program turned on an extended keyboard protocol (kitty CSI u / xterm modifyOtherKeys)
const DETACH_SEQS = ['\x1b[92;5u', '\x1b[27;5;92~'];
// what a full-screen program may leave on: alt screen, hidden cursor, bracketed paste, mouse / focus reports,
// the kitty keyboard protocol, modifyOtherKeys – all reset when this terminal leaves the session
export const RESTORE = '\x1b[?1049l\x1b[?25h\x1b[?2004l\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?1004l\x1b[<u\x1b[>4;0m\x1b[0m';

/** Where the detach key is in a chunk of input: { index, length } or null. */
export function findDetach(s) {
  let best = null;
  for (const seq of [DETACH_KEY, ...DETACH_SEQS]) {
    const i = s.indexOf(seq);
    if (i >= 0 && (!best || i < best.index)) best = { index: i, length: seq.length };
  }
  return best;
}

/** Connects to the local socket of the serve that owns the shared sessions (or throws a readable error). */
export function connect(server = findServer()) {
  if (!server) {
    const e = new Error('no domek.sh server is running');
    e.code = 'NO_SERVER';
    throw e;
  }
  const ws = new WebSocket(`ws+unix:${server.sock}:/ws`);
  let seq = 0;
  const waiting = new Map();
  const listeners = new Set();
  ws.on('message', (raw) => {
    let m;
    try {
      m = JSON.parse(String(raw));
    } catch {
      return;
    }
    if (m.t === 'reply' && waiting.has(m.req)) {
      waiting.get(m.req)(m.result);
      waiting.delete(m.req);
    } else for (const fn of listeners) fn(m);
  });
  ws.on('close', () => {
    for (const ok of waiting.values()) ok({ ok: false, error: 'the connection to domek serve closed' });
    waiting.clear();
  });
  const opened = new Promise((ok, fail) => {
    ws.once('open', ok);
    ws.once('error', fail);
  });
  return {
    ws,
    server,
    opened,
    on: (fn) => listeners.add(fn),
    send: (t, extra = {}) => ws.readyState === 1 && ws.send(JSON.stringify({ t, ...extra })),
    request(t, args, extra = {}) {
      const req = ++seq;
      return new Promise((ok) => {
        if (ws.readyState !== 1) return ok({ ok: false, error: 'not connected' });
        waiting.set(req, ok);
        ws.send(JSON.stringify({ ...extra, t, req, args }));
      });
    },
    close: () => ws.close(),
  };
}

const ago = (ms) => {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.round(s / 60)}m` : `${Math.round(s / 3600)}h`;
};

/** The list of `domek attach` (no id): one line per live session. */
export function formatList(sessions, now = Date.now()) {
  if (!sessions.length) return 'No live sessions. Start one: domek claude   (or domek hermes / domek shell)';
  const lines = sessions.map((s, i) => `  ${String(i + 1).padStart(2)}  ${s.id}  ${(s.agent || 'claude').padEnd(6)}  ${s.title || 'Terminal'} · ${s.dir}  (started ${ago(now - s.startedAt)} ago${s.viewers ? `, ${s.viewers} attached` : ''})`);
  return ['Live sessions (domek serve):', ...lines, '', 'Attach: domek attach <number|id>'].join('\n');
}

/** `domek attach <ref>`: a number from the list, a whole id or its unique beginning. */
export function pickSession(sessions, ref) {
  const r = String(ref || '').trim();
  if (/^\d+$/.test(r) && Number(r) >= 1 && Number(r) <= sessions.length) return sessions[Number(r) - 1];
  const exact = sessions.find((s) => s.id === r);
  if (exact) return exact;
  const pre = sessions.filter((s) => r && s.id.startsWith(r));
  return pre.length === 1 ? pre[0] : null;
}

/**
 * Runs this terminal as a viewer of one PTY until it ends or the user detaches. how = { start: { cwd, agent, args } }
 * or { id }. Resolves with { code, detached, ended, id }. io = { stdin, stdout, stderr } (tests pass their own).
 */
export async function runViewer(conn, how, io = process) {
  const { stdin, stdout, stderr } = io;
  const size = () => ({ cols: stdout.columns || 100, rows: stdout.rows || 30 });
  await conn.opened;
  const r = how.start ? await conn.request('pty:start', [{ ...how.start, ...size() }]) : await conn.request('pty:attach', [how.id, size()]);
  if (!r?.ok) return { code: 1, error: r?.error || 'the server did not answer' };
  const id = r.id;
  const label = `${r.title || 'Terminal'} · ${r.dir || r.cwd || ''}`;
  stderr.write(`zb: ${how.start ? 'started' : 'attached to'} ${label} – shared through domek serve (port ${conn.server.port}, pid ${conn.server.pid}); visible on your phone in Active.\n`);
  stderr.write(`zb: detach: Ctrl-\\ (the session keeps running – domek attach ${id})${r.added ? `\nzb: ${r.dir} was added to your domek.sh projects` : ''}\n`);
  const raw = !!stdin.isTTY && typeof stdin.setRawMode === 'function';
  if (raw) stdin.setRawMode(true);
  // what the session already printed (a full-screen program redraws on the size change right after)
  if (r.buffer) stdout.write(`${how.start ? '' : '\x1b[2J\x1b[H'}${r.buffer}`);

  return await new Promise((resolve) => {
    let done = false;
    const finish = (out, msg) => {
      if (done) return;
      done = true;
      stdin.off('data', onInput);
      stdout.off?.('resize', onResize);
      process.off('SIGWINCH', onResize);
      if (raw) {
        try {
          stdin.setRawMode(false);
        } catch {}
        stdout.write(RESTORE);
      }
      stdin.pause?.();
      if (msg) stderr.write(`\r\n${msg}\n`);
      conn.close();
      resolve({ id, ...out });
    };
    const onInput = (b) => {
      const s = typeof b === 'string' ? b : b.toString('utf8');
      const d = findDetach(s);
      if (!d) return conn.send('pty:write', { id, d: s });
      if (d.index > 0) conn.send('pty:write', { id, d: s.slice(0, d.index) });
      conn.send('pty:detach', { id });
      finish({ code: 0, detached: true }, `zb: detached – the session keeps running. Back: domek attach ${id}`);
    };
    const onResize = () => conn.send('pty:resize', { id, ...size() });
    conn.on((m) => {
      if (m.t !== 'pty:data' && m.t !== 'pty:exit') return;
      const [mid, payload] = m.args || [];
      if (mid !== id) return;
      if (m.t === 'pty:data') stdout.write(payload);
      else {
        const code = Number.isInteger(payload?.exitCode) ? payload.exitCode : 0;
        finish({ code, ended: true }, `zb: the session ended${payload?.idle ? ' (idle limit)' : ''}${code ? ` (exit code ${code})` : ''}`);
      }
    });
    conn.ws.on('close', () => finish({ code: 1, lost: true }, 'zb: the connection to domek serve was lost (the session may still be running: domek attach)'));
    stdin.on('data', onInput);
    stdin.resume?.();
    stdout.on?.('resize', onResize);
    process.on('SIGWINCH', onResize);
  });
}

/** The CLI entry: argv after the command. agent = claude | hermes | shell | attach. Returns the exit code. */
export async function sessionCommand(agent, argv, { cwd = process.cwd(), io = process } = {}) {
  let conn;
  try {
    conn = connect();
    await conn.opened;
  } catch (e) {
    // `command claude` – also past a shell shortcut claude → domek claude (offered by the app, 039 e3)
    const plain = agent === 'attach' ? '' : `\n  Without sharing: run ${agent === 'shell' ? 'your shell' : `command ${agent}`} directly.`;
    io.stderr.write(
      e.code === 'NO_SERVER'
        ? `✖ no domek.sh server is running – shared sessions (Mac terminal + phone) live in domek serve.\n  Start it first, e.g. in another window or as a service: domek serve   (see README: "One session on the Mac and the phone").${plain}\n`
        : `✖ could not reach domek serve (${e.message}) – is it still running?${plain}\n`,
    );
    return 1;
  }
  if (agent === 'attach') {
    const l = await conn.request('pty:list', []);
    const sessions = l?.sessions || [];
    if (!argv[0]) {
      conn.close();
      io.stdout.write(formatList(sessions) + '\n');
      return 0;
    }
    const s = pickSession(sessions, argv[0]);
    if (!s) {
      conn.close();
      io.stderr.write(`✖ no live session "${argv[0]}"\n${formatList(sessions)}\n`);
      return 1;
    }
    const r = await runViewer(conn, { id: s.id }, io);
    if (r.error) io.stderr.write(`✖ ${r.error}\n`);
    return r.code;
  }
  const r = await runViewer(conn, { start: { cwd, agent, args: agent === 'shell' ? [] : argv } }, io);
  if (r.error) {
    conn.close();
    io.stderr.write(`✖ ${r.error}\n`);
  }
  return r.code;
}
