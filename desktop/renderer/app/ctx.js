// Shared state and function registry for split renderer modules under desktop/renderer/app/.
export const ctx = {};

/**
 * Registers shared references (state, render callbacks, helpers) for cross-module access.
 * @param {Record<string, unknown>} map
 * @returns {Record<string, unknown>}
 */
export function register(map) {
  Object.defineProperties(ctx, Object.getOwnPropertyDescriptors(map));
  return ctx;
}
