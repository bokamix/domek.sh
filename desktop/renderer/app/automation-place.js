// Where the Automations card stands on a project's Overview (217). No DOM and no imports – tested in Node.
/**
 * Automations above Sessions (a project that has some) or under them (none yet). prev: the place decided at the last
 * render – kept while the same project stays on the screen, so the first automation added (or the last one deleted)
 * does not move the cards under the user's finger; they move the next time the Overview is opened
 * (overviewShown in overview.js forgets prev).
 */
export function automationsPlace(prev, { dir, count }) {
  return prev && prev.dir === dir ? prev : { dir, first: count > 0 };
}
