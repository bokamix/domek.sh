// Built-in terminal of the desktop window – the shared implementation is ../src/terminal.js (also used by
// `domek serve`). node-pty is a regular dependency of the desktop app. One host per app: PTYs outlive a reload of the
// page (the page attaches again), they end with the app, on "End session", or after terminalIdleMinutes.
import pty from 'node-pty';
import { createTermHost } from '../src/sessions/terminal.js';

let host = null;
export const termHost = (hub) => (host ||= createTermHost(pty, hub));
export const killAll = () => host?.killAll();
