// Automation form dialog, declared inputs/outputs and files editors, and delete confirmation.
import { ctx } from './ctx.js';
import { I, OFFLINE_TEXT, fill, h, mark, offline, toast } from './helpers.js';

// ---------- task editor: declared outputs / inputs (028) ----------
/**
 * Rows of outputs (name · type · required · description) and inputs (+ options for "choice", ask before start).
 * values() → { outputs, inputs } for saveTask; rows keep fields the editor does not show (pinned value / path).
 */
function ioEditor(v) {
  const OUT_T = ['file', 'text', 'json'];
  const IN_T = ['text', 'choice', 'file'];
  const rows = { outputs: [], inputs: [] };
  const lists = { outputs: h('div', { class: 'io-rows' }), inputs: h('div', { class: 'io-rows' }) };
  const sel = (opts, val) => {
    const el = h('select', { class: 'io-type' }, opts.map((o) => h('option', { value: o }, o)));
    el.value = opts.includes(val) ? val : opts[0];
    return el;
  };
  function addRow(kind, src = {}) {
    const name = h('input', { type: 'text', class: 'io-name', placeholder: kind === 'outputs' ? 'report' : 'data', value: src.name || '', spellcheck: 'false' });
    const type = sel(kind === 'outputs' ? OUT_T : IN_T, src.type);
    const req = h('input', { type: 'checkbox', class: 'io-req', checked: src.required !== false });
    const desc = h('input', { type: 'text', class: 'io-desc', placeholder: 'description (optional)', value: src.description || '' });
    const opts = h('input', { type: 'text', class: 'io-opts', placeholder: 'options: yes, no', value: (src.options || []).join(', ') });
    const ask = h('input', { type: 'checkbox', class: 'io-ask', checked: !!src.askBeforeStart });
    const extra = kind === 'inputs' ? h('div', { class: 'io-extra' }, opts, h('label', { class: 'check small', title: 'ask in the Inbox before the run starts (no answer → the run does not start)' }, ask, 'ask before start')) : null;
    const showOpts = () => (opts.hidden = type.value !== 'choice');
    type.addEventListener('change', showOpts);
    if (kind === 'inputs') showOpts();
    const row = { src, name, type, req, desc, opts, ask, el: null };
    row.el = h(
      'div',
      { class: 'io-row' },
      h('div', { class: 'io-main' }, name, type, h('label', { class: 'check small' }, req, 'required'), h('button', { class: 'x io-del', type: 'button', title: 'remove', onclick: () => (row.el.remove(), rows[kind].splice(rows[kind].indexOf(row), 1), count()) }, I('close'))),
      desc,
      extra,
    );
    rows[kind].push(row);
    lists[kind].append(row.el);
    count();
    return row;
  }
  const outEl = h('div', { class: 'field io-field', tabindex: '-1' }, h('label', {}, 'Outputs'), h('div', { class: 'hint' }, 'what a run must deliver (submit_output) – missing required ones are flagged'), lists.outputs, h('button', { class: 'btn ghost small add-output', type: 'button', onclick: () => addRow('outputs').name.focus() }, '+ Add output'));
  const inEl = h('div', { class: 'field io-field', tabindex: '-1' }, h('label', {}, 'Inputs'), h('div', { class: 'hint' }, 'what a run needs from you – asked in the Inbox (request_input)'), lists.inputs, h('button', { class: 'btn ghost small add-input', type: 'button', onclick: () => addRow('inputs').name.focus() }, '+ Add input'));
  const sum = h('summary', {}, '');
  const el = h('details', { class: 'io-editor', open: (v.outputs?.length || 0) + (v.inputs?.length || 0) > 0 }, sum, outEl, inEl);
  function count() {
    sum.textContent = `Outputs & inputs (${rows.outputs.length} · ${rows.inputs.length})`;
  }
  for (const o of v.outputs || []) addRow('outputs', o);
  for (const i of v.inputs || []) addRow('inputs', i);
  count();
  const values = () => ({
    outputs: rows.outputs.map((r) => ({ name: r.name.value.trim(), type: r.type.value, required: r.req.checked, description: r.desc.value.trim() })),
    inputs: rows.inputs.map((r) => ({
      ...(typeof r.src.value === 'string' ? { value: r.src.value } : {}),
      ...(r.src.path ? { path: r.src.path } : {}),
      name: r.name.value.trim(),
      type: r.type.value,
      required: r.req.checked,
      description: r.desc.value.trim(),
      ...(r.type.value === 'choice' ? { options: r.opts.value.split(',').map((s) => s.trim()).filter(Boolean) } : {}),
      askBeforeStart: r.ask.checked,
    })),
  });
  return { el, outEl, inEl, values };
}

/**
 * "Files" of the automation editor (022 e3): project paths pinned in domek.json ("files" – typed with suggestions
 * or picked in a small tree) and files uploaded to the task (.domek/files/<id>/ – removed at once; in a new task
 * they wait and go up right after the first save). Every run lists them in its prompt.
 */
function filesEditor(v, dir) {
  const pinned = [...(v.files || [])];
  const queued = [];
  let uploaded = [];
  const pinList = h('div', { class: 'pin-list' });
  const upList = h('div', { class: 'pin-list up-list' });
  const sugg = h('datalist', { id: `pinSugg${Date.now()}` });
  const pathIn = h('input', { type: 'text', class: 'pin-path', placeholder: 'path in the project, e.g. templates/report.docx', list: sugg.id, spellcheck: 'false', autocomplete: 'off' });
  const picker = h('div', { class: 'fpick hidden' });
  const fileIn = h('input', { type: 'file', multiple: true, hidden: true, class: 'task-file-in' });
  const sum = h('summary', {}, '');
  const count = () => (sum.textContent = `Files (${pinned.length + uploaded.length + queued.length})`);
  const row = (name, sub, onDel, src) =>
    h('div', { class: 'pin-row' }, ctx.kindIc(ctx.fileKindOf(name)), src ? h('button', { class: 'pin-name', type: 'button', title: `Open ${name}`, onclick: () => ctx.openFileSrc(src, name) }, name) : h('span', { class: 'pin-name' }, name), sub ? h('span', { class: 'pin-sub dim small' }, sub) : null, h('button', { class: 'x pin-del', type: 'button', title: 'Remove', 'aria-label': `Remove ${name}`, onclick: onDel }, I('close')));
  function render() {
    fill(pinList, pinned.length ? pinned.map((p) => row(p.split('/').pop(), p, () => (pinned.splice(pinned.indexOf(p), 1), render()), { dir, path: p })) : h('div', { class: 'dim small' }, 'nothing pinned'));
    const ups = uploaded.map((f) =>
      row(f.name, ctx.fmtSize(f.size), async () => {
        const r = await window.ccs.deleteTaskFile(dir, v.editId, f.name);
        if (!r?.ok) return toast(`✗ ${r?.error || 'not removed'}`, 'err');
        uploaded = uploaded.filter((x) => x !== f);
        render();
      }, { dir, path: f.path }),
    );
    const qs = queued.map((q) => row(q.file.name, q.error ? mark('error', q.error) : q.progress != null ? `${Math.round(q.progress * 100)}%` : `${ctx.fmtSize(q.file.size)} · uploaded when saved`, () => (queued.splice(queued.indexOf(q), 1), render())));
    fill(upList, ups.length || qs.length ? [ups, qs] : h('div', { class: 'dim small' }, 'no files uploaded'));
    count();
  }
  const addPin = (p) => {
    p = String(p || '').trim().replace(/^\.\/+/, '').replace(/\/+$/, '');
    if (p && !pinned.includes(p)) pinned.push(p);
    pathIn.value = '';
    render();
  };
  let seq = 0;
  pathIn.addEventListener('input', async () => {
    const val = pathIn.value.trim();
    const folder = val.includes('/') ? val.slice(0, val.lastIndexOf('/')) : '';
    const my = ++seq;
    const r = await window.ccs.listDir(dir, folder).catch(() => null);
    if (my !== seq || !r?.ok) return;
    fill(sugg, r.entries.slice(0, 300).map((e) => h('option', { value: e.type === 'dir' ? `${e.path}/` : e.path })));
  });
  pathIn.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.metaKey || e.ctrlKey) return;
    e.preventDefault();
    addPin(pathIn.value);
  });
  // the small picker: one folder at a time, a file click pins it
  async function browse(rel) {
    picker.classList.remove('hidden');
    fill(picker, h('div', { class: 'dim small' }, 'loading…'));
    const r = await window.ccs.listDir(dir, rel).catch((e) => ({ ok: false, error: e.message }));
    const parts = rel ? rel.split('/') : [];
    const crumbs = h('div', { class: 'fpick-crumbs' }, h('button', { type: 'button', class: 'linkish', onclick: () => browse('') }, ctx.state.proj?.name || 'project'), parts.map((p, i) => [' / ', h('button', { type: 'button', class: 'linkish', onclick: () => browse(parts.slice(0, i + 1).join('/')) }, p)]), h('span', { class: 'spacer' }), h('button', { type: 'button', class: 'x', title: 'Close', onclick: () => picker.classList.add('hidden') }, I('close')));
    if (!r?.ok) return fill(picker, crumbs, h('div', { class: 'hint err' }, mark('error', r?.error || 'cannot list the folder')));
    const items = r.entries.filter((e) => e.type === 'dir' || e.type === 'file');
    fill(
      picker,
      crumbs,
      h(
        'div',
        { class: 'fpick-list' },
        items.length
          ? items.map((e) =>
              h('button', { type: 'button', class: `fpick-item${pinned.includes(e.path) ? ' on' : ''}`, 'data-path': e.path, onclick: () => (e.type === 'dir' ? browse(e.path) : (addPin(e.path), browse(rel))) }, ctx.fileIc(e, e.type === 'dir'), h('span', {}, e.name), e.type === 'dir' ? h('span', { class: 'dim' }, ' ›') : pinned.includes(e.path) ? h('span', { class: 'dim small' }, ' pinned') : null),
            )
          : h('div', { class: 'dim small' }, 'empty folder'),
      ),
    );
  }
  fileIn.addEventListener('change', async () => {
    const files = [...fileIn.files];
    fileIn.value = '';
    for (const file of files) {
      if (file.size > ctx.ATT_BYTES) {
        toast(`✗ ${file.name}: too large (max 25 MB)`, 'err');
        continue;
      }
      const q = { file, progress: v.editId ? 0 : null, error: null };
      queued.push(q);
      if (v.editId) send(v.editId, q);
    }
    render();
  });
  async function send(id, q) {
    const r = await ctx.uploadOne('task', dir, id, q.file, (p) => ((q.progress = p), render())).catch((e) => ({ ok: false, error: e.message }));
    if (r?.ok && r.files?.[0]) {
      queued.splice(queued.indexOf(q), 1);
      uploaded.push(r.files[0]);
    } else q.error = r?.error || 'not uploaded';
    render();
    return r;
  }
  if (v.editId)
    window.ccs.taskFiles(dir, v.editId).then((r) => {
      if (r?.ok) uploaded = r.uploaded || [];
      render();
    });
  render();
  const el = h(
    'details',
    { class: 'io-editor files-editor', open: pinned.length > 0 || !!v.editId },
    sum,
    h('div', { class: 'field pin-field', tabindex: '-1' }, h('label', {}, 'Pinned project files'), h('div', { class: 'hint' }, 'listed in the prompt of every run – the agent reads them itself'), pinList, h('div', { class: 'pin-add' }, pathIn, sugg, h('button', { class: 'btn ghost small pin-browse', type: 'button', onclick: () => (picker.classList.contains('hidden') ? browse('') : picker.classList.add('hidden')) }, 'Browse…'), h('button', { class: 'btn ghost small pin-add-btn', type: 'button', onclick: () => addPin(pathIn.value) }, 'Pin')), picker),
    h('div', { class: 'field' }, h('label', {}, 'Uploaded files'), h('div', { class: 'hint' }, v.editId ? 'kept in .domek/files/ of this automation – removing one here deletes it' : 'uploaded right after the automation is saved (max 25 MB each)'), upList, fileIn, h('button', { class: 'btn ghost small task-upload', type: 'button', onclick: () => fileIn.click() }, '+ Upload files')),
  );
  return {
    el,
    pinEl: el.querySelector('.pin-field'),
    values: () => ({ files: [...pinned, ...(pathIn.value.trim() ? [pathIn.value.trim()] : [])] }),
    // a new task: the queued files go up now that it has an id
    async afterSave(id) {
      let bad = 0;
      for (const q of [...queued]) if (!(await send(id, q))?.ok) bad++;
      if (bad) toast(`${bad} file${bad === 1 ? '' : 's'} not uploaded – edit the automation to try again`, 'warn');
    },
  };
}

// ---------- automation form (069 K) ----------
const TF_DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
const TF_EVERY = [1, 2, 3, 4, 5, 6, 10, 12, 15, 20, 30, 60];
const TF_PRESETS = [
  ['daily', 'Every day'],
  ['weekdays', 'Weekdays'],
  ['weekly', 'Some days'],
  ['every', 'Every N min'],
  ['once', 'Once'],
  ['custom', 'Custom'],
];
/** 069 K: which preset a schedule text is (only the forms the chips write; anything else is "custom"). */
function readPreset(text) {
  const t = String(text || '').trim().toLowerCase();
  const tm = '(\\d{1,2}:\\d{2})';
  let m;
  if (!t) return { kind: null };
  if ((m = new RegExp(`^daily(?: at)? ${tm}$`).exec(t))) return { kind: 'daily', time: m[1] };
  if ((m = new RegExp(`^weekdays(?: at)? ${tm}$`).exec(t))) return { kind: 'weekdays', time: m[1] };
  if ((m = new RegExp(`^((?:${TF_DAYS.join('|')})(?:,(?:${TF_DAYS.join('|')}))*)(?: at)? ${tm}$`).exec(t))) return { kind: 'weekly', days: m[1].split(','), time: m[2] };
  if ((m = /^every (\d+)\s*(?:m|min|mins|minutes?)$/.exec(t)) && TF_EVERY.includes(Number(m[1]))) return { kind: 'every', n: Number(m[1]) };
  if ((m = new RegExp(`^once (\\d{4}-\\d{2}-\\d{2}) ${tm}$`).exec(t))) return { kind: 'once', date: m[1], time: m[2] };
  return { kind: 'custom' };
}
const pad2 = (n) => String(n).padStart(2, '0');
const tfTime = (t) => (t && /^\d{1,2}:\d{2}$/.test(t) ? `${pad2(t.split(':')[0])}:${t.split(':')[1]}` : '09:00');
const tfTomorrow = () => {
  const d = new Date(Date.now() + 864e5);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
};

export async function taskDialog(id, { clone = false, focus = null, dir = ctx.state.dir, example = null } = {}) {
  const proj = ctx.projOf(dir); // 173 e2: also the Inbox's automations (the Assistant's folder)
  if (!proj || proj.missing) return;
  ctx.formOpts ||= await window.ccs.formOptions();
  // Duplicate: the form of a clone that is not saved yet (disabled, "… (copy)") + the target project
  const v = clone ? await window.ccs.cloneForm(dir, id) : await window.ccs.taskForm(dir, example ? `example:${example}` : id); // 217: a new one filled in with an example
  if (!v || v.ok === false) return toast(`✗ ${v?.error || 'automation not found'}`, 'err');
  const inh = v.inherited || { timeoutMin: 60, pauseAfterErrors: 5, inputWaitMinutes: 10, verifyModel: 'haiku' };
  const isNew = !v.editId;
  const srcName = clone ? proj.schedules.find((s) => s.id === id)?.name || id : null;
  const cur = v.editId ? proj.schedules.find((s) => s.id === v.editId) : null;
  const target = clone ? h('select', { name: 'toDir', class: 'clone-target' }, (v.targets || []).map((t) => h('option', { value: t.dir }, t.dir === dir ? `${t.name} (this project)` : t.name))) : null;
  const targetHint = h('div', { class: 'hint target-hint' });
  if (target) {
    target.value = dir;
    const showTarget = () => {
      const t = (v.targets || []).find((x) => x.dir === target.value);
      const other = t && t.dir !== dir;
      const srcAgent = (v.targets || []).find((x) => x.dir === dir)?.agent || 'claude';
      const warn = [
        // (a Hermes task keeps its own command – Claude's project command does not apply to it)
        other && v.agent !== 'hermes' && t.command !== v.command ? `this project runs "${t.command}" (source: "${v.command}")` : '',
        other && t.agent !== srcAgent ? `its default agent is ${t.agent} (source: ${srcAgent}) – the copy keeps the agent chosen below` : '',
      ].filter(Boolean).join(' · ');
      targetHint.className = `hint target-hint${warn ? ' warn' : ''}`;
      targetHint.textContent = warn || (other ? t.dir : 'saved paused – turn it on when it is ready') + (v.webhook ? ' · webhook: a new address is made on request (the token is not copied)' : '');
    };
    target.addEventListener('change', showTarget);
    showTarget();
  }
  const err = h('div', { class: 'form-err' });
  const input = (key, attrs = {}) => h('input', { type: 'text', name: key, value: v[key] ?? '', spellcheck: 'false', ...attrs });
  const num = (key, attrs = {}) => input(key, { inputmode: 'numeric', class: 'num', autocomplete: 'off', value: v[key] ?? '', placeholder: String(inh[key] ?? ''), ...attrs });
  const select = (key, opts, labels = {}) => {
    const list = v[key] && !opts.includes(v[key]) ? [...opts, v[key]] : opts; // keep a full model name from the file
    const el = h('select', { name: key }, list.map((o) => h('option', { value: o }, labels[o] ?? (o || '(default)'))));
    el.value = v[key] ?? '';
    return el;
  };
  // one kind of control for yes / no in the form: a checkbox with its explanation under the label
  const check = (key, label, hint) => h('label', { class: 'check' }, h('input', { type: 'checkbox', name: key, checked: !!v[key] }), h('span', { class: 'check-txt' }, label, hint ? h('span', { class: 'hint' }, hint) : null));
  const field = (label, ...kids) => h('div', { class: 'field' }, label ? h('label', {}, label) : null, kids);
  const sec = (cls, title, ...kids) => h('div', { class: `form-sec ${cls}` }, h('div', { class: 'form-sec-title' }, title), kids);
  const grow = (el) => {
    if (!el.isConnected) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight + 2, Math.max(window.innerHeight * 0.6, 200))}px`;
  };

  // ---- What
  const name = input('name', { placeholder: 'e.g. Morning PR review', autofocus: isNew });
  const prompt = h('textarea', { name: 'prompt', rows: '6', class: 'tf-prompt-ta', placeholder: 'What the agent should do – it runs alone, nobody answers its questions', spellcheck: 'true' });
  prompt.value = v.prompt || '';
  prompt.addEventListener('input', () => grow(prompt));
  const fullBtn = h('button', { type: 'button', class: 'btn ghost tiny tf-full', title: 'Write the prompt on the whole screen', onclick: () => setFull(!dlg.classList.contains('prompt-full')) }, 'Full screen');
  const setFull = (on) => {
    dlg.classList.toggle('prompt-full', on);
    fullBtn.textContent = on ? 'Done' : 'Full screen';
    prompt.style.height = on ? '' : 'auto';
    if (!on) grow(prompt);
    prompt.focus();
  };

  // ---- When: presets write the text field; the text field is what is saved
  const sched = input('schedule', { placeholder: ctx.formOpts.schedulePlaceholder, class: 'tf-sched' });
  const prev = h('div', { class: 'hint tf-prev' }, ' ');
  let kind = null;
  const chips = TF_PRESETS.map(([k, label]) => h('button', { type: 'button', class: 'tf-chip', 'data-k': k, 'aria-pressed': 'false', onclick: () => pick(k) }, label));
  const timeEl = h('input', { type: 'time', class: 'tf-time', 'aria-label': 'Time', value: '09:00' });
  const dateEl = h('input', { type: 'date', class: 'tf-date', 'aria-label': 'Date', value: tfTomorrow() });
  const everyEl = h('select', { class: 'tf-every', 'aria-label': 'Every' }, TF_EVERY.map((n) => h('option', { value: String(n) }, n === 60 ? '60 min (hourly)' : `${n} min`)));
  everyEl.value = '30';
  const dayEls = TF_DAYS.map((d) => h('label', { class: 'tf-day' }, h('input', { type: 'checkbox', value: d }), h('span', {}, d)));
  const dayRow = h('div', { class: 'tf-days', role: 'group', 'aria-label': 'Days' }, dayEls);
  const timeWrap = h('label', { class: 'tf-pf' }, h('span', { class: 'tf-pl' }, 'at'), timeEl);
  const dateWrap = h('label', { class: 'tf-pf' }, h('span', { class: 'tf-pl' }, 'on'), dateEl);
  const everyWrap = h('label', { class: 'tf-pf' }, h('span', { class: 'tf-pl' }, 'every'), everyEl);
  const presetRow = h('div', { class: 'tf-preset' }, dateWrap, dayRow, timeWrap, everyWrap);
  const schedField = field('Schedule as text', sched);
  const compose = () => {
    const t = tfTime(timeEl.value);
    if (kind === 'daily') return `daily ${t}`;
    if (kind === 'weekdays') return `weekdays ${t}`;
    if (kind === 'weekly') {
      const days = dayEls.filter((l) => l.firstChild.checked).map((l) => l.firstChild.value);
      return days.length ? `${days.join(',')} ${t}` : null;
    }
    if (kind === 'every') return `every ${everyEl.value}m`;
    if (kind === 'once') return `once ${dateEl.value || tfTomorrow()} ${t}`;
    return null;
  };
  const showKind = () => {
    for (const c of chips) c.setAttribute('aria-pressed', String(c.dataset.k === kind));
    dateWrap.hidden = kind !== 'once';
    dayRow.hidden = kind !== 'weekly';
    timeWrap.hidden = !['daily', 'weekdays', 'weekly', 'once'].includes(kind);
    everyWrap.hidden = kind !== 'every';
    presetRow.hidden = !kind || kind === 'custom';
    schedField.classList.toggle('tf-custom', kind === 'custom' || !kind);
  };
  const fromText = () => {
    const p = readPreset(sched.value);
    kind = p.kind;
    if (p.time) timeEl.value = tfTime(p.time);
    if (p.date) dateEl.value = p.date;
    if (p.n) everyEl.value = String(p.n);
    if (p.days) for (const l of dayEls) l.firstChild.checked = p.days.includes(l.firstChild.value);
    showKind();
  };
  const writeText = () => {
    const t = compose();
    if (t != null && t !== sched.value) {
      sched.value = t;
      preview();
    }
  };
  function pick(k) {
    kind = k;
    if (k === 'weekly' && !dayEls.some((l) => l.firstChild.checked)) dayEls[0].firstChild.checked = true;
    showKind();
    if (k === 'custom') return sched.focus();
    writeText();
  }
  for (const el of [timeEl, dateEl, everyEl, ...dayEls.map((l) => l.firstChild)]) el.addEventListener('change', writeText);
  timeEl.addEventListener('input', writeText);
  const asleep = h(
    'div',
    { class: 'tf-asleep', role: 'radiogroup', 'aria-label': 'If the computer is asleep at that time' },
    h('div', { class: 'tf-q' }, 'If the computer is asleep or off at that time'),
    h('label', { class: 'check' }, h('input', { type: 'radio', name: 'catchUp', value: '1', checked: !!v.catchUp }), h('span', { class: 'check-txt' }, 'Run once when it wakes up')),
    h('label', { class: 'check' }, h('input', { type: 'radio', name: 'catchUp', value: '0', checked: !v.catchUp }), h('span', { class: 'check-txt' }, 'Skip that run')),
  );

  // ---- How
  const mode = select('permissionMode', ctx.formOpts.permissionMode);
  const modeHint = h('div', { class: 'hint' });
  const showMode = () => {
    modeHint.textContent = ctx.formOpts.modeHint[mode.value] || '';
    modeHint.className = `hint${mode.value === 'bypassPermissions' ? ' warn' : ''}`;
  };
  mode.addEventListener('change', showMode);
  const agent = select('agent', ctx.formOpts.agent, ctx.formOpts.agentLabels);
  agent.value = v.agent || 'claude';
  // each agent keeps its own model control, so switching never carries a Hermes / Antigravity model name over to
  // Claude (or from one of them to the other); Hermes and Antigravity (052) take a free model name
  const freeModel = (a) => ctx.agentInfo(a).freeModel;
  const wasFree = freeModel(v.agent);
  const modelSel = wasFree ? (() => { const el = h('select', { name: 'model' }, ctx.formOpts.model.map((o) => h('option', { value: o }, o || '(default)'))); el.value = ''; return el; })() : select('model', ctx.formOpts.model);
  const modelTxt = input('modelText', { placeholder: 'Hermes default', value: wasFree ? v.model || '' : '' });
  const effort = select('effort', ctx.formOpts.effort);
  const agentHint = h('div', { class: 'hint agent-hint' });
  let shownAgent = agent.value;
  // a missing agent is greyed in the list (still kept when the automation already uses it) + Install… under the field
  const agentMiss = h('div', { class: 'hint warn agent-miss', hidden: true });
  const markAgents = () => {
    for (const o of agent.options) {
      const miss = ctx.agentMissing(o.value);
      o.textContent = `${ctx.formOpts.agentLabels?.[o.value] || o.value}${miss ? ' – not installed' : ''}`;
      o.disabled = miss && o.value !== agent.value;
    }
    const miss = ctx.agentMissing(agent.value);
    agentMiss.hidden = !miss;
    if (miss) fill(agentMiss, `${ctx.AGENT_NAMES[agent.value] || agent.value} is not installed here – its runs would fail. `, ctx.installLink(agent.value));
  };
  ctx.loadAgents().then(() => agent.isConnected && markAgents());
  agent.addEventListener('change', () => markAgents());
  // 174: the Inbox's automations run on Claude Code only – domek-control (--all) is given to Claude's runs alone
  const homeAgentNote = proj?.home ? h('div', { class: 'hint home-agent-note' }, 'Inbox automations use Claude Code – they need domek.sh tools') : null;
  if (proj?.home) ((agent.value = 'claude'), (agent.disabled = true));
  const modeField = field('Permissions', mode, modeHint);
  const subHint = h('div', { class: 'hint sub-hint', title: 'delegation.oneshot_max_children – global for Hermes; change it in Settings (the gear at the bottom of the left column)', hidden: true });
  const showAgent = () => {
    // the per-agent notes of the form (FORM_OPTIONS.hermesNotes / antigravityNotes / codexNotes) are keyed by agent id
    const hermes = ctx.agentInfo(agent.value).bypassOnly; // (Hermes: no permission modes)
    // an agent with its own model names (Antigravity, Codex): a text field, never the list of Claude's models
    const an = ctx.formOpts[`${agent.value}Notes`];
    const own = !!ctx.agentInfo(agent.value).tag && !hermes && !!an;
    if (shownAgent !== agent.value && freeModel(shownAgent)) modelTxt.value = '';
    shownAgent = agent.value;
    modelSel.hidden = hermes || own;
    modelTxt.hidden = !(hermes || own);
    modelTxt.placeholder = own && an.placeholder ? an.placeholder : `${ctx.agentInfo(agent.value).short} default`;
    agentHint.textContent = hermes
      ? `Hermes applies its own approval rules. Effort: ${ctx.formOpts.hermesNotes.effort.replace(/^Hermes: /, '')} · Model: ${ctx.formOpts.hermesNotes.model.replace(/^Hermes: /, '')}. The verifier still runs on Claude.`
      : own
        ? `${an.how || ''} Permissions: ${an.permissionMode}. Effort: ${an.effort} · Model: ${an.model}. The verifier still runs on Claude.`.trim()
        : '';
    // 069 K: Hermes has no permission modes – the field is hidden (the saved value stays), not marked "n/a"
    modeField.hidden = hermes;
    // the global subagent budget of Hermes' one-shot runs – read once, set in Settings
    subHint.hidden = !hermes;
    if (hermes && !subHint.dataset.loaded) {
      subHint.dataset.loaded = '1';
      subHint.textContent = 'Subagents per run: …';
      ctx.loadHermesSub().then((r) => (subHint.textContent = r.ok ? `Subagents per run: ${ctx.subLabel(r)} (Settings)` : 'Subagents per run: unknown – Hermes not found (Settings)'));
    }
    summary();
  };
  agent.addEventListener('change', showAgent);
  const timeout = num('timeoutMin');
  const pauseAfter = num('pauseAfterErrors');
  const fine = h(
    'details',
    { class: 'tf-fine', open: !!(v.model || v.effort || (v.permissionMode && v.permissionMode !== 'auto')) },
    h('summary', {}, 'Model, permissions, effort'),
    h('div', { class: 'row3' }, modeField, field('Model', modelSel, modelTxt), field('Effort', effort)),
  );

  // ---- Check
  const crit = h('textarea', { name: 'check', rows: '2', class: 'tf-crit', placeholder: 'optional: what to check, e.g. "report.md with today\'s date exists"', spellcheck: 'true' });
  crit.value = v.check || '';
  crit.addEventListener('input', () => grow(crit));
  const verifyModel = select('verifyModel', ctx.formOpts.model.filter(Boolean));
  verifyModel.value = v.verifyModel || inh.verifyModel;

  // ---- Advanced
  const cwd = input('cwd', { placeholder: 'the project folder' });
  const waitIn = num('inputWaitMinutes');
  const webhookBox = check('webhook', 'Can also be started by a web request (webhook)', 'The schedule may then be empty. The address: domek hook url <id> – the request body goes to the agent as input');
  const io = clone ? null : ioEditor(v);
  const fe = clone ? null : filesEditor(v, dir); // a clone copies the source's files (src/clone.js)

  // ---- Summary (right column on a desktop, the end of the page on a phone)
  const sumWhen = h('div', { class: 'tf-sum-when' });
  const sumNext = h('div', { class: 'tf-sum-next dim' });
  const sumHow = h('div', { class: 'tf-sum-how dim' });
  const sumState = h('div', { class: 'tf-sum-state dim' });
  const enableBox = isNew ? check('enabled', 'Turn it on when saved', 'Runs on its schedule from then on') : null;
  const testBtn = clone ? null : h('button', { type: 'button', class: 'btn tf-test', title: 'Saves the automation and starts one run now – the result shows in its window', onclick: () => save({ test: true }) }, I('play', 12), isNew ? 'Save and run once to test' : 'Save and run once now');
  const tz = (() => {
    try {
      return Intl.DateTimeFormat().resolvedOptions().timeZone || '';
    } catch {
      return '';
    }
  })();
  let lastPrev = null;
  function summary() {
    const p = lastPrev;
    const hook = webhookBox.querySelector('input').checked;
    if (p?.ok) {
      sumWhen.textContent = `${p.label}${tz ? ` (${tz})` : ''}`;
      sumNext.textContent = p.next.length ? `next: ${p.next.join(' · ')}` : 'no next run – the time is in the past';
    } else {
      sumWhen.textContent = hook && !sched.value.trim() ? 'only by its webhook' : 'no schedule yet';
      sumNext.textContent = '';
    }
    const lim = timeout.value.trim() === '' ? inh.timeoutMin : Number(timeout.value);
    const verify = body.querySelector('[name=verify]')?.checked;
    sumHow.textContent = [
      ctx.formOpts.agentLabels?.[agent.value] || agent.value,
      lim === 0 ? 'no time limit' : `limit ${lim} min`,
      asleep.querySelector('input[value="1"]').checked ? 'catches up after sleep' : 'skips missed runs',
      verify ? `verified (${verifyModel.value})` : 'not verified',
    ].join(' · ');
    sumState.textContent = cur ? (cur.enabled ? '' : 'Paused – the switch on its card turns it on') : '';
    sumState.hidden = !sumState.textContent;
  }
  let seq = 0;
  async function preview() {
    const my = ++seq;
    const p = await window.ccs.preview(sched.value);
    if (my !== seq) return;
    lastPrev = p;
    const hook = webhookBox.querySelector('input').checked;
    if (p.ok) {
      prev.className = 'hint ok tf-prev';
      fill(prev, mark('check', `${p.label}  →  ${p.next.join(', ') || 'already in the past'}`));
    } else if (p.empty) {
      prev.className = 'hint tf-prev';
      fill(prev, hook ? 'No schedule – it runs only when its webhook is called' : 'Pick when it runs above, or type it: daily 9:00 · mon,fri 10:00 · every 30m · cron "0 9 * * *"');
    } else {
      // 069 K (P2-7): one short line, not the parser's list of formats
      prev.className = 'hint err tf-prev';
      const msg = String(p.error || 'not understood').replace(/\s+–\s+try .*$/, '');
      fill(prev, mark('error', msg), /use one of|e\.g\./.test(msg) ? null : h('span', { class: 'dim' }, ' · e.g. daily 9:00 · mon,fri 10:00 · every 30m'));
    }
    summary();
  }
  sched.addEventListener('input', () => (fromText(), preview()));

  const fields = { name, schedule: sched, prompt, agent, timeoutMin: timeout, pauseAfterErrors: pauseAfter, verifyModel, cwd, inputWaitMinutes: waitIn, ...(io ? { outputs: io.outEl, inputs: io.inEl } : {}), ...(fe ? { files: fe.pinEl } : {}) };
  let saving = false;
  async function save({ test = false } = {}) {
    if (saving) return;
    for (const el of Object.values(fields)) el.closest('.field')?.classList.remove('bad');
    const values = {
      name: name.value,
      schedule: sched.value,
      prompt: prompt.value,
      agent: agent.value,
      permissionMode: mode.value,
      model: freeModel(agent.value) ? modelTxt.value : modelSel.value,
      effort: effort.value,
      check: crit.value,
      verify: body.querySelector('[name=verify]').checked,
      verifyModel: verifyModel.value,
      catchUp: asleep.querySelector('input[value="1"]').checked,
      timeoutMin: timeout.value,
      pauseAfterErrors: pauseAfter.value,
      inputWaitMinutes: waitIn.value,
      cwd: cwd.value,
      webhook: webhookBox.querySelector('input').checked,
      // 069 K: editing leaves "enabled" alone – the switch on the card / in its window is the one place for it
      ...(enableBox ? { enabled: enableBox.querySelector('input').checked } : {}),
      ...(io ? io.values() : {}),
      ...(fe ? fe.values() : {}),
    };
    saving = true;
    let r;
    try {
      r = clone ? await window.ccs.cloneSchedule(dir, v.cloneOf, { toDir: target.value, values }) : await window.ccs.saveTask(dir, v.editId, values);
    } finally {
      saving = false;
    }
    if (!r.ok) {
      fill(err, mark('error', r.error));
      const el = fields[r.field];
      if (el) {
        el.closest('.field')?.classList.add('bad');
        if (el.closest('details')) el.closest('details').open = true;
        el.focus?.();
        el.scrollIntoView?.({ block: 'center' });
      } else err.scrollIntoView?.({ block: 'nearest' });
      return;
    }
    ctx.closeModal();
    if (fe && !v.editId) await fe.afterSave(r.id);
    const nm = values.name.trim();
    if (clone) {
      const where = r.dir && r.dir !== dir ? ` in ${(v.targets || []).find((t) => t.dir === r.dir)?.name || r.dir}` : '';
      toast(`✓ copied as "${r.name}"${where}${r.enabled ? '' : ' (paused)'}${r.files ? ` · ${r.files} file${r.files === 1 ? '' : 's'} copied` : ''}${r.warnings?.length ? ` · ${r.warnings.join(' · ')}` : ''}`, r.warnings?.length ? 'warn' : 'ok');
      // the clone in another project is not on this list – keep the selection as it was
      if (r.dir && r.dir !== dir) {
        ctx.state.sig = null;
        return ctx.refresh();
      }
    } else if (!test) {
      // 069 K (P2-9, P3-8): what happens next, and a way to try it at once
      const p = lastPrev && lastPrev.ok && values.schedule.trim() === sched.value.trim() ? lastPrev : null;
      const on = enableBox ? values.enabled : cur ? cur.enabled : true;
      const when = !on ? 'paused – it will not run on its schedule' : p ? (p.next[0] ? `next run ${p.next[0]}` : 'no next run – the time is in the past') : values.webhook ? 'runs when its webhook is called' : '';
      toast(`✓ Saved “${nm}”${when ? ` · ${when}` : ''}`, 'ok', { action: { label: 'Run once now', run: () => ctx.runNow({ id: r.id, name: nm }, dir) } });
    }
    if (dir === ctx.state.dir) ctx.state.task = r.id;
    ctx.state.sig = null;
    await ctx.refresh();
    if (proj.home) ctx.inboxPoll(); // 173 e2: the Inbox's list now
    if (test) {
      await ctx.runNow({ id: r.id, name: nm }, dir);
      ctx.openTaskView(r.id, dir);
    }
  }
  const more = v.editId
    ? h('button', {
        type: 'button',
        class: 'btn ghost icon tf-more',
        title: 'More',
        'aria-label': 'More for this automation',
        'aria-haspopup': 'menu',
        onclick: (e) =>
          ctx.ctxMenu(e, [
            [ctx.menuLabel('copy', 'Duplicate…'), () => (ctx.closeModal(), taskDialog(v.editId, { clone: true }))],
            [h('span', { class: 'mi danger' }, ctx.menuLabel('trash', 'Delete automation…')), () => deleteTaskDlg({ id: v.editId, name: v.name })],
          ]),
      }, I('more'))
    : null;

  // 217: a new automation can still go to Claude from the form – with what is filled in (not in the Inbox: the session
  // runs in a project; not without a terminal: the form would close for nothing)
  const withClaude = isNew && !clone && !proj.home && dir === ctx.state.dir && window.Terminal
    ? h('button', {
        type: 'button',
        class: 'btn ghost tf-claude',
        title: 'Finish it with Claude in a session – it gets what is filled in here and saves the automation after your OK',
        onclick: () => {
          if (offline()) return toast(OFFLINE_TEXT, 'warn');
          const draft = [['Name', name], ['When', sched], ['Prompt', prompt]].filter(([, el]) => el.value.trim()).map(([k, el]) => `${k}: ${el.value.trim()}`).join('\n');
          ctx.closeModal();
          ctx.openTerm('add', draft || null);
        },
      }, I('sparkle', 14), 'With Claude')
    : null;

  const body = h(
    'div',
    { class: 'dlg-body tf-body' },
    h(
      'div',
      { class: 'tf-main' },
      target ? field('Project', target, targetHint) : null,
      sec('sec-what', 'What', field('Name', name), h('div', { class: 'field tf-prompt' }, h('div', { class: 'tf-lab-row' }, h('label', {}, 'Prompt'), fullBtn), prompt)),
      sec('sec-when', 'When', h('div', { class: 'tf-chips', role: 'group', 'aria-label': 'How often' }, chips), presetRow, schedField, prev, asleep),
      sec('sec-how', 'How', field('Agent', agent, homeAgentNote, agentMiss, agentHint, subHint), h('div', { class: 'tf-nums' }, field('Time limit (min)', timeout, h('div', { class: 'hint' }, '0 = no limit')), field('Pause after', pauseAfter, h('div', { class: 'hint' }, 'failures in a row · 0 = never'))), fine),
      sec('sec-check', 'Check', h('div', { class: 'tf-row tf-row-check' }, check('verify', 'Verify the result', 'A model reads the result and marks the run done / with a remark / failed'), field('Verifier model', verifyModel)), field('Criteria for the verifier', crit)),
      h('details', { class: 'form-sec sec-adv', open: !!(v.cwd || v.webhook) }, h('summary', { class: 'form-sec-title' }, 'Advanced'), h('div', { class: 'tf-adv' }, h('div', { class: 'tf-row' }, field('Folder', cwd, h('div', { class: 'hint' }, 'a subfolder of the project to run in')), field('Wait for an answer (min)', waitIn, h('div', { class: 'hint' }, 'when the agent asks you (inputs)'))), webhookBox, io ? io.el : null, fe ? fe.el : null)),
      err,
    ),
    h('aside', { class: 'tf-side', 'aria-label': 'Summary' }, h('div', { class: 'tf-side-title' }, 'Summary'), sumWhen, sumNext, sumHow, sumState, enableBox, testBtn),
  );
  const title = clone ? 'Duplicate' : v.editId ? 'Edit' : 'New automation';
  const dlg = h(
    'div',
    {
      class: `dialog task-form${isNew ? ' is-new' : ''}`,
      onkeydown: (e) => {
        if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) return e.preventDefault(), save();
        // Esc in the full-screen prompt leaves the full screen – it does not close the form (and lose the text)
        if (e.key === 'Escape' && dlg.classList.contains('prompt-full')) return e.preventDefault(), e.stopPropagation(), setFull(false);
      },
    },
    h('div', { class: 'dlg-head tf-head' }, ctx.backBtn('modal', ''), h('span', { class: 'tf-title' }, h('span', { class: 'tf-kind' }, title), clone || v.editId ? h('span', { class: 'tf-name' }, clone ? srcName : v.name) : null, h('span', { class: 'tf-proj dim' }, proj.home ? 'Inbox · Assistant' : proj.name)), h('button', { class: 'x', title: 'close (esc)', onclick: ctx.closeModal }, I('close'))),
    body,
    h(
      'div',
      { class: 'dlg-foot tf-foot' },
      more,
      withClaude,
      h('span', { class: 'spacer' }),
      h('button', { class: 'btn', type: 'button', onclick: ctx.closeModal }, 'Cancel'),
      h('button', { class: 'btn primary save', type: 'button', onclick: () => save() }, clone ? 'Create copy' : 'Save', h('span', { class: 'tf-kbd', 'aria-hidden': 'true' }, '⌘↵')),
    ),
  );
  for (const el of [webhookBox.querySelector('input'), body.querySelector('[name=verify]'), ...asleep.querySelectorAll('input')]) el.addEventListener('change', () => (el === webhookBox.querySelector('input') ? preview() : summary()));
  for (const el of [timeout, verifyModel]) el.addEventListener(el.tagName === 'SELECT' ? 'change' : 'input', summary);
  showMode();
  showAgent();
  fromText();
  preview();
  ctx.openModal(dlg);
  requestAnimationFrame(() => {
    grow(prompt);
    grow(crit);
    // "Edit limit…" in a run's result opens the form at that field
    const el = focus && fields[focus];
    if (el) {
      el.closest("details")?.setAttribute("open", "");
      el.scrollIntoView?.({ block: "center" });
      el.focus();
      el.select?.();
    }
  });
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

