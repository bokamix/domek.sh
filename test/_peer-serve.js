// 260: a real domek serve in its own process with its own temporary CCS_HOME – "the other computer". Started with fork();
// { op } messages: pair → a one-time code, phone, sessions, revoke <id>, rotate, expire <ms from now>.
// argv[2]: another checkout to run (an older version). PEER_PROJECT: a folder registered as its project (the hub then runs); PEER_MORE: more
// of them, separated with ":".
import fs from 'node:fs';
import path from 'node:path';

const root = process.argv[2] ? path.resolve(process.argv[2]) : path.resolve(import.meta.dirname, '..');
const { Hub } = await import(`${root}/src/core/hub.js`);
const { startServer } = await import(`${root}/src/server/serve.js`);
const auth = await import(`${root}/src/server/serve-auth.js`);
const hub = new Hub({ mode: 'serve' });
if (process.env.PEER_PROJECT) {
  const { registerProject } = await import(`${root}/src/core/registry.js`);
  const { saveConfig } = await import(`${root}/src/core/config.js`);
  if (!fs.existsSync(path.join(process.env.PEER_PROJECT, 'domek.json'))) saveConfig(process.env.PEER_PROJECT, { schedules: [] });
  registerProject(process.env.PEER_PROJECT, { approve: true });
  for (const d of (process.env.PEER_MORE || '').split(':').filter(Boolean)) (saveConfig(d, { schedules: [] }), registerProject(d, { approve: true }));
  hub.start();
}
const srv = await startServer({ hub, port: Number(process.env.PEER_PORT || 0), token: 'peer-master-token-0123456789', localSocket: false, accessCheckMs: 100, farInboxOpts: { everyMs: 1500, tickMs: 300 } });
const ops = {
  pair: () => auth.createPairCode().code,
  phone: () => auth.createSession({ ua: 'iPhone Safari', remote: true }),
  sessions: () => auth.listSessions(),
  revoke: (id) => auth.revokeSession(id),
  /** A session in a real terminal of this computer. */
  open: async () => {
    const { WebSocket } = await import('ws');
    const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/ws`, { headers: { Authorization: 'Bearer peer-master-token-0123456789' } });
    await new Promise((ok, no) => (ws.once('open', ok), ws.once('error', no)));
    const r = await new Promise((ok) => {
      ws.on('message', (m) => ((x) => x.t === 'reply' && ok(x.result))(JSON.parse(String(m))));
      ws.send(JSON.stringify({ t: 'pty:open', req: 1, args: [process.env.PEER_PROJECT, 'session', 'claude', { cols: 90, rows: 24 }] }));
    });
    ws.close();
    return r;
  },
  // e4: something that waits here ({ pty, command, runId? }) – a permission question of a live terminal · its answer · the
  // other way round: a computer on this one's list · what this one knows of others
  ask: async ({ pty, command, runId, title }) => {
    const a = await import(`${root}/src/guards/approve.js`);
    const key = a.newTerminalKey();
    a.writeTerminalHooks(key, { dir: process.env.PEER_PROJECT, runId: runId || `run-${pty}`, pty, title: title || `On ${pty}` });
    return { key, id: a.createRequest(key, { tool: 'Bash', input: { command } }).id };
  },
  done: async ({ key, id }) => !!(await import(`${root}/src/guards/approve.js`)).finishRequest(key, id, 'allow'),
  add: async ({ link, name }) => (await import(`${root}/src/server/computers.js`)).addComputer(link, name),
  others: async () => (await (await fetch(`http://127.0.0.1:${srv.port}/api/otherInboxes`, { method: 'POST', headers: { Authorization: 'Bearer peer-master-token-0123456789', 'Content-Type': 'application/json' }, body: '[{}]' })).json()).result.computers,
  /** 263: a terminal session goes to sleep now (its process stops, the window stays). */
  sleep: (pty) => (srv.terminals.terms.sleep(pty), true),
  rotate: () => auth.rotateServeToken().revokedSessions,
  expire: (ms) => {
    const f = auth.sessionsFile();
    const s = JSON.parse(fs.readFileSync(f, 'utf8'));
    for (const x of s.sessions) x.expiresAt = new Date(Date.now() + ms).toISOString();
    fs.writeFileSync(f, JSON.stringify(s));
    return true;
  },
};
process.on('message', async ({ n, op, arg }) => process.send({ n, r: await ops[op](arg) }));
process.on('disconnect', () => process.exit(0));
process.send({ ready: srv.port });
