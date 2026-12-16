/**
 * Minimal ambient Node.js type declarations for `tsc --noEmit` (`jsconfig.json`)
 * without requiring `@types/node` in dependencies.
 */

declare const process: {
  env: Record<string, string | undefined>;
  pid: number;
  ppid: number;
  argv: string[];
  platform: string;
  arch: string;
  version: string;
  execPath: string;
  exitCode?: number;
  cwd(): string;
  exit(code?: number): never;
  nextTick(cb: (...args: unknown[]) => void, ...args: unknown[]): void;
  [key: string]: unknown;
};

declare module 'node:fs' {
  export interface Dirent {
    name: string;
    isFile(): boolean;
    isDirectory(): boolean;
    isSymbolicLink(): boolean;
  }

  export interface Stats {
    size: number;
    mtimeMs: number;
    mode: number;
    isFile(): boolean;
    isDirectory(): boolean;
    isSymbolicLink(): boolean;
  }

  export function existsSync(path: string | URL): boolean;
  export function readFileSync(path: string | URL, encoding: 'utf8' | 'utf-8'): string;
  export function readFileSync(path: string | URL, options: { encoding: 'utf8' | 'utf-8'; flag?: string }): string;
  export function readFileSync(path: string | URL): Uint8Array;
  export function writeFileSync(
    path: string | URL,
    data: string | Uint8Array,
    options?: string | { encoding?: string; mode?: number; flag?: string },
  ): void;
  export function appendFileSync(
    path: string | URL,
    data: string | Uint8Array,
    options?: string | { encoding?: string; mode?: number; flag?: string },
  ): void;
  export function renameSync(oldPath: string | URL, newPath: string | URL): void;
  export function mkdirSync(path: string | URL, options?: { recursive?: boolean; mode?: number }): string | undefined;
  export function readdirSync(path: string | URL, options: { withFileTypes: true }): Dirent[];
  export function readdirSync(path: string | URL): string[];
  export function statSync(path: string | URL): Stats;
  export function lstatSync(path: string | URL): Stats;
  export function realpathSync(path: string | URL): string;
  export function rmSync(path: string | URL, options?: { recursive?: boolean; force?: boolean }): void;
  export function unlinkSync(path: string | URL): void;
  export function copyFileSync(src: string | URL, dest: string | URL): void;
  export function chmodSync(path: string | URL, mode: number | string): void;
  export function mkdtempSync(prefix: string): string;

  const fs: {
    existsSync: typeof existsSync;
    readFileSync: typeof readFileSync;
    writeFileSync: typeof writeFileSync;
    appendFileSync: typeof appendFileSync;
    renameSync: typeof renameSync;
    mkdirSync: typeof mkdirSync;
    readdirSync: typeof readdirSync;
    statSync: typeof statSync;
    lstatSync: typeof lstatSync;
    realpathSync: typeof realpathSync;
    rmSync: typeof rmSync;
    unlinkSync: typeof unlinkSync;
    copyFileSync: typeof copyFileSync;
    chmodSync: typeof chmodSync;
    mkdtempSync: typeof mkdtempSync;
  };
  export default fs;
}

declare module 'node:path' {
  export const sep: string;
  export const delimiter: string;
  export function join(...paths: string[]): string;
  export function resolve(...paths: string[]): string;
  export function dirname(p: string): string;
  export function basename(p: string, suffix?: string): string;
  export function extname(p: string): string;
  export function relative(from: string, to: string): string;
  export function normalize(p: string): string;
  export function isAbsolute(p: string): boolean;
  export const posix: {
    sep: string;
    join(...paths: string[]): string;
    resolve(...paths: string[]): string;
    dirname(p: string): string;
    basename(p: string, suffix?: string): string;
    extname(p: string): string;
    relative(from: string, to: string): string;
    normalize(p: string): string;
    isAbsolute(p: string): boolean;
  };

  const path: {
    sep: typeof sep;
    delimiter: typeof delimiter;
    join: typeof join;
    resolve: typeof resolve;
    dirname: typeof dirname;
    basename: typeof basename;
    extname: typeof extname;
    relative: typeof relative;
    normalize: typeof normalize;
    isAbsolute: typeof isAbsolute;
    posix: typeof posix;
  };
  export default path;
}

declare module 'node:os' {
  export function homedir(): string;
  export function tmpdir(): string;
  export function platform(): string;
  export function hostname(): string;
  export function userInfo(): { username: string; homedir: string };

  const os: {
    homedir: typeof homedir;
    tmpdir: typeof tmpdir;
    platform: typeof platform;
    hostname: typeof hostname;
    userInfo: typeof userInfo;
  };
  export default os;
}
