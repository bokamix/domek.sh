// Files pinned to an automation. Two kinds, both listed in the prompt of every run ("Files for this
// task:", absolute paths – Claude reads them with Read, Hermes with read_file):
//   - "files": ["templates/report.docx", …] in domek.json – paths relative to the project (config.js checks them:
//     no absolute paths, no "..", realpath inside the project when written from the app / CLI);
//   - files uploaded through the app / API / CLI: <project>/.domek/files/<taskId>/<clean name> (src/uploads.js
//     saveInto – the same rules as chat uploads: cleanName, O_EXCL with " (2)", 25 MB).
// At run time every path is checked again (realpath inside the project): a missing or escaping one is a warning in
// the run (run.fileWarnings + a line in the prompt), never an error.
import fs from 'node:fs';
import path from 'node:path';
import { projectDataPath, projectRelPath, insideProjectOrData } from '../core/migrate.js';
import { loadConfig, ID_RE } from '../core/config.js';
import { saveInto, cleanName, fileKind, mimeOf, UPLOAD_MAX } from './uploads.js';

export const TASK_FILES_MAX = 50; // uploaded files per task

export const taskFilesDir = (dir, taskId) => path.join(projectDataPath(dir), 'files', taskId);

const realOf = (p) => {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return null;
  }
};
const inside = (p, dir) => p === dir || p.startsWith(dir + path.sep);
const relOf = (root, real) => path.relative(root, real).split(path.sep).join('/');

/** The task (normalized) of the project's config, or null. */
export function findTask(dir, taskId) {
  if (typeof taskId !== 'string' || !ID_RE.test(taskId) || /^\.+$/.test(taskId)) return null;
  const { schedules } = loadConfig(dir);
  return schedules.find((s) => s.id === taskId) || null;
}

/** Uploaded files of a task: [{ name, path (project-relative), size, kind, type }] (regular files only, sorted). */
export function uploadedFiles(dir, taskId) {
  const root = realOf(dir);
  const folder = realOf(taskFilesDir(dir, taskId));
  if (!root || !folder || !insideProjectOrData(dir, folder)) return [];
  let names = [];
  try {
    names = fs.readdirSync(folder, { withFileTypes: true }).filter((e) => e.isFile()).map((e) => e.name).sort((a, b) => a.localeCompare(b));
  } catch {
    return [];
  }
  const out = [];
  for (const name of names) {
    try {
      const st = fs.statSync(path.join(folder, name));
      out.push({ name, path: projectRelPath(dir,path.join(folder, name)), size: st.size, kind: fileKind(name), type: mimeOf(name) });
    } catch {}
  }
  return out;
}

/** Pinned paths of domek.json with their state: [{ path, exists, size?, kind, outside? }]. */
function pinnedState(dir, task) {
  const root = realOf(dir);
  return (task.files || []).map((p) => {
    const real = realOf(path.resolve(dir, p));
    if (!real) return { path: p, exists: false, kind: fileKind(p) };
    if (!root || !inside(real, root)) return { path: p, exists: false, outside: true, kind: fileKind(p) };
    let size = null;
    let isDir = false;
    try {
      const st = fs.statSync(real);
      size = st.isFile() ? st.size : null;
      isDir = st.isDirectory();
    } catch {}
    return { path: p, exists: true, ...(size != null ? { size } : {}), ...(isDir ? { dir: true } : {}), kind: isDir ? 'folder' : fileKind(p) };
  });
}

/** Everything pinned to a task (app / API / CLI). → { ok, pinned: [...], uploaded: [...] } | { ok:false, error } */
export function taskFiles(dir, taskId) {
  const task = findTask(dir, taskId);
  if (!task) return { ok: false, error: 'no such task' };
  return { ok: true, pinned: pinnedState(dir, task), uploaded: uploadedFiles(dir, taskId) };
}

/** One upload into .domek/files/<taskId>/ (source as uploads.saveUpload). → { ok, file } | { ok:false, error, tooLarge? } */
export async function saveTaskFile(dir, taskId, name, src = {}, { max = UPLOAD_MAX } = {}) {
  if (!findTask(dir, taskId)) return { ok: false, error: 'no such task' };
  if (uploadedFiles(dir, taskId).length >= TASK_FILES_MAX) return { ok: false, error: `at most ${TASK_FILES_MAX} files per task` };
  const r = await saveInto(dir, taskFilesDir(dir, taskId), name, src, { max });
  if (r.ok) delete r.file.abs;
  return r;
}

/** Removes one uploaded file (by its name in .domek/files/<taskId>/). */
export function deleteTaskFile(dir, taskId, name) {
  if (!findTask(dir, taskId)) return { ok: false, error: 'no such task' };
  if (typeof name !== 'string' || !name || cleanName(name) !== name) return { ok: false, error: 'invalid file name' };
  const root = realOf(dir);
  const folder = realOf(taskFilesDir(dir, taskId));
  if (!folder) return { ok: false, error: 'no such file' };
  if (!root || !insideProjectOrData(dir, folder) || folder === root) return { ok: false, error: 'not allowed: the folder is outside the project' };
  const file = path.join(folder, name);
  let st;
  try {
    st = fs.lstatSync(file);
  } catch {
    return { ok: false, error: 'no such file' };
  }
  if (!st.isFile() && !st.isSymbolicLink()) return { ok: false, error: 'not a file' };
  fs.unlinkSync(file);
  try {
    if (!fs.readdirSync(folder).length) fs.rmdirSync(folder);
  } catch {}
  return { ok: true };
}

/** Deleting a task with its files (API flag deleteFiles; the app asks first). Only the task's own folder. */
export function removeTaskFiles(dir, taskId) {
  if (typeof taskId !== 'string' || !ID_RE.test(taskId) || /^\.+$/.test(taskId)) return { ok: false, error: 'invalid task id' };
  try {
    fs.rmSync(taskFilesDir(dir, taskId), { recursive: true, force: true });
  } catch (e) {
    return { ok: false, error: e.message };
  }
  return { ok: true };
}

/**
 * Files for one run: pinned paths (re-checked: exist, realpath inside the project) + the uploaded ones.
 * → { files: [absolute paths – for the prompt], paths: [project-relative – for the run record], warnings: [text] }
 */
export function runFiles(dir, schedule) {
  const root = realOf(dir);
  const files = [];
  const warnings = [];
  if (!root) return { files, warnings };
  for (const p of schedule.files || []) {
    const real = realOf(path.resolve(dir, p));
    if (!real) warnings.push(`pinned file not found: ${p}`);
    else if (!inside(real, root)) warnings.push(`pinned file leads outside the project – skipped: ${p}`);
    else if (!files.includes(real)) files.push(real);
  }
  const folder = realOf(taskFilesDir(dir, schedule.id));
  if (folder && insideProjectOrData(dir, folder)) for (const f of uploadedFiles(dir, schedule.id)) files.push(path.join(folder, f.name));
  return { files, paths: files.map((f) => projectRelPath(dir,f)), warnings };
}

/** The prompt's part (empty when there is nothing). */
export function runFilesText({ files, warnings }) {
  if (!files.length && !warnings.length) return '';
  const lines = ['', '', '---'];
  if (files.length) lines.push('Files for this task (pinned in domek.sh – read them with your file tools when needed):', ...files.map((f) => `- ${f}`));
  if (warnings.length) lines.push('Warning – some pinned files are not available:', ...warnings.map((w) => `- ${w}`));
  return lines.join('\n');
}
