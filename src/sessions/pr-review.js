// 220: "Needs your review" in a project – the list for the page and "Review": a new session of the project's default
// agent (the same plan and permissions as New session) that starts with the fixed prompt of src/files/pulls.js.
import { findPull, listPulls, reviewPrompt } from '../files/pulls.js';
import { adapterOf } from '../agents/index.js';
import { defaultSessionAgent } from './session.js';
import { isKnown, isPending } from '../appdata/guards.js';

const WAITS = 'this project waits for approval – approve it first';

/** The card's data: { ok, prs: [… + prompt], more, agent, at } · { ok: false, reason } (the page shows nothing). */
export async function prReviewsFor(hub, dir, opts) {
  if (!isKnown(hub, dir)) return { ok: false, reason: 'unknown', error: 'unknown project' };
  if (isPending(hub, dir)) return { ok: false, reason: 'pending', error: WAITS };
  const r = await listPulls(dir, { refresh: opts?.refresh === true });
  // the prompt: for a server without a terminal, where the page starts a chat with it
  return r.ok ? { ...r, agent: defaultSessionAgent(dir), prs: r.prs.map((p) => ({ ...p, prompt: reviewPrompt(p) })) } : r;
}

const AGAIN_MS = 3000;

/**
 * ptyOpen(dir, 'pr-review', number): the number must be one of the pull requests waiting for the user in this project
 * (the address comes from that list, never from the page). Asked twice at once, it is one session: the second call
 * gets the terminal of the first. open: the host's own open(); → a Promise of its result.
 */
export function createPrReview(hub, { open, attach, typeWhenReady }) {
  const starting = new Map(); // dir\nnumber → the Promise of the start
  async function start(viewer, send, dir, number, size) {
    if (isPending(hub, dir)) return { ok: false, error: WAITS };
    const pr = await findPull(dir, number);
    if (!pr) return { ok: false, error: `pull request #${number} does not wait for your review any more, or GitHub could not be asked` };
    const agent = defaultSessionAgent(dir);
    const prompt = reviewPrompt(pr);
    const r = await open(viewer, send, dir, 'session', agent, size, { first: { prompt, title: `Review PR #${number}`, run: { name: `Review PR #${number}`, nameLocked: true } } });
    if (r.ok && adapterOf(agent).live.typeFirstMessage) typeWhenReady(r.id, prompt);
    return r;
  }
  return async (viewer, send, dir, ref, size) => {
    const number = Number(ref);
    if (!Number.isSafeInteger(number) || number < 1) return { ok: false, error: 'not a pull request number' };
    const key = `${dir}\n${number}`;
    const first = starting.get(key);
    if (first) {
      const r = await first;
      return r.ok ? { ...attach(viewer, send, r.id, size), runId: r.runId, reused: true } : r;
    }
    const p = start(viewer, send, dir, number, size);
    starting.set(key, p);
    const drop = () => starting.delete(key);
    p.then((r) => (r.ok ? setTimeout(drop, AGAIN_MS).unref?.() : drop()), drop);
    return p;
  };
}
