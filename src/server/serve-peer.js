// The side of a computer that was added to another domek.sh ("the main computer", 260): /auth/session tells that main
// computer about its own session here, extends it and ends it. Bearer with a device session secret only – no cookie
// (a phone's or browser's page cannot use it), no master token, and never another device's session: the id comes from
// the secret, not from the request. Everything else stays as for any remote device (LOCAL_ONLY in serve.js).
//   GET → { app, version, machineId, name, sessionId, expiresAt, renews }   POST → the same, 30 more days   DELETE → signed out
import { verifySession, renewSession, revokeSession, isComputerSession } from './serve-auth.js';
import { ownVersion, ownMachineId, ownName } from './computers.js';

/** Without it only "already on the list" is weaker – a broken computers.json here must not lock the other computer out. */
const machineId = () => {
  try {
    return ownMachineId();
  } catch {
    return null;
  }
};

export function handlePeerSession(req, res, { sendJson, originOk, onSignOut = () => {} }) {
  req.resume(); // no body is used
  try {
    if (!originOk(req)) return sendJson(res, 403, { error: 'bad origin' });
    const m = /^Bearer (zbs_\S+)$/.exec(String(req.headers.authorization || '').trim());
    const sess = m && verifySession(m[1]);
    if (!sess) return sendJson(res, 401, { error: 'no such session' });
    let expiresAt = sess.expiresAt;
    if (req.method === 'DELETE') {
      revokeSession(sess.id);
      onSignOut();
      return sendJson(res, 200, { ok: true });
    }
    if (req.method === 'POST') {
      const r = renewSession(m[1]);
      if (r.error === 'gone') return sendJson(res, 401, { error: 'no such session' }); // revoked in this very moment
      if (r.error) return sendJson(res, 403, { error: 'only a session made by another domek.sh can be extended' });
      expiresAt = r.expiresAt;
    } else if (req.method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' });
    return sendJson(res, 200, { app: 'domek.sh', version: ownVersion(), machineId: machineId(), name: ownName(), sessionId: sess.id, expiresAt, renews: isComputerSession(sess) });
  } catch (e) {
    return sendJson(res, 500, { error: e.message });
  }
}
