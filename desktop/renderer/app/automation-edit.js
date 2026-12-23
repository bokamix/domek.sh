// Edit, Duplicate and Delete of an automation (243). Edit is the new-automation chat opened on the entry – the old
// form, "With Claude" and "Improve with Claude" are gone; what the chat does not say can still be written in
// domek.json by hand. Duplicate is a small dialog (the project it goes to), Delete a confirmation.
import { ctx } from './ctx.js';
import { h, toast } from './helpers.js';
import { newAutomation } from './new-automation.js';

/**
 * The one entry point the app's buttons, menus and keys use (✎, Edit, Fix, e, D).
 * id null → New automation; { clone: true } → Duplicate; otherwise the chat on that entry.
 */
export function taskDialog(id, { clone = false, dir = ctx.state.dir } = {}) {
  const proj = ctx.projOf(dir); // 173 e2: also the Inbox's automations (the Assistant's folder)
  if (!proj || proj.missing) return;
  if (clone && id) return duplicateDlg(id, dir);
  return newAutomation(dir, { editId: id || null });
}

/** Duplicate: a paused copy ("… (copy)") here or in another project – the copy is edited in the chat afterwards. */
async function duplicateDlg(id, dir) {
  const v = await window.ccs.cloneForm(dir, id).catch((e) => ({ ok: false, error: e.message }));
  if (!v || v.ok === false) return toast(`✗ ${v?.error || 'automation not found'}`, 'err');
  const src = ctx.projOf(dir)?.schedules.find((s) => s.id === id)?.name || id;
  const name = h('input', { type: 'text', class: 'dup-name', value: v.name, 'aria-label': 'Name of the copy' });
  const target = h('select', { class: 'clone-target', 'aria-label': 'Project' }, (v.targets || []).map((t) => h('option', { value: t.dir }, t.dir === dir ? `${t.name} (this project)` : t.name)));
  target.value = dir;
  let busy = false;
  const go = async () => {
    if (busy) return;
    busy = true;
    const r = await window.ccs.cloneSchedule(dir, id, { toDir: target.value, ...(name.value.trim() && name.value.trim() !== v.name ? { name: name.value.trim() } : {}) }).catch((e) => ({ ok: false, error: e.message }));
    busy = false;
    if (!r?.ok) return toast(`✗ ${r?.error || 'could not copy'}`, 'err');
    ctx.closeModal();
    const where = r.dir && r.dir !== dir ? ` in ${(v.targets || []).find((t) => t.dir === r.dir)?.name || r.dir}` : '';
    toast(`✓ copied as “${r.name}”${where}${r.enabled ? '' : ' (paused)'}${r.files ? ` · ${r.files} file${r.files === 1 ? '' : 's'} copied` : ''}${r.warnings?.length ? ` · ${r.warnings.join(' · ')}` : ''}`, r.warnings?.length ? 'warn' : 'ok');
    ctx.state.sig = null;
    await ctx.refresh();
  };
  const body = h(
    'div',
    { class: 'dlg-body dup-body' },
    h('p', { class: 'dim' }, 'A paused copy of ', h('b', {}, src), ' – turn it on when it is ready; ✎ changes it.'),
    h('div', { class: 'field' }, h('label', {}, 'Name'), name),
    (v.targets || []).length > 1 ? h('div', { class: 'field' }, h('label', {}, 'Project'), target) : null,
  );
  const dlg = ctx.dialogBox('Duplicate', body, [h('span', { class: 'spacer' }), h('button', { class: 'btn', type: 'button', onclick: ctx.closeModal }, 'Cancel'), h('button', { class: 'btn primary save', type: 'button', onclick: go }, 'Create copy')], 'small dup-dlg');
  dlg.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.isComposing && e.target.tagName !== 'BUTTON') e.preventDefault(), go();
  });
  ctx.openModal(dlg);
}

export async function deleteTaskDlg(s, dir = ctx.state.dir) {
  // files uploaded to the task (022): only with the box ticked – they may be needed elsewhere
  const tf = window.ccs.taskFiles ? await window.ccs.taskFiles(dir, s.id).catch(() => null) : null;
  const n = tf?.ok ? (tf.uploaded || []).length : 0;
  const box = n ? h('input', { type: 'checkbox', class: 'del-files' }) : null;
  const text = h('span', {}, 'Delete automation ', h('b', {}, `"${s.name}"`), ' from domek.json? The history of its runs stays.', box ? h('label', { class: 'check del-files-l' }, box, ` also delete its ${n} uploaded file${n === 1 ? '' : 's'} (.domek/files/${s.id}/)`) : null);
  ctx.confirmDlg(text, 'Delete automation', async () => {
    const r = await window.ccs.deleteTask(dir, s.id, box?.checked ? { deleteFiles: true } : undefined);
    if (!r.ok) return toast(`✗ ${r.error}`, 'err');
    if (ctx.state.task === s.id) ctx.state.task = null;
    toast(`✓ deleted "${s.name}"`, 'ok');
    ctx.state.sig = null;
    ctx.refresh();
    if (ctx.projOf(dir)?.home) ctx.inboxPoll(); // 173 e2
  });
}
