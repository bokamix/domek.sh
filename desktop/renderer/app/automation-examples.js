// The Automations card of a project / the Inbox without automations (217): what they do in one sentence and examples
// that open the filled-in form (which ones: src/appdata/examples.js).
import { ctx } from './ctx.js';
import { I, h } from './helpers.js';

/** One sentence, then the examples (buttons). Nothing is saved by a click – the form opens and waits for Save. */
export function automationsEmpty(p, { home = false } = {}) {
  const list = p.configError ? [] : p.examples || [];
  return h(
    'div',
    { class: 'auto-empty' },
    h(
      'div',
      { class: 'ae-text' },
      home
        ? 'The Assistant does a task over all your projects at the time you set, in the background. The result shows up here; if it asks you something, the question waits at the top of the Inbox.'
        : 'An agent does a task in this folder at the time you set, in the background. The result shows up here; if it asks you something, the question waits in your Inbox.',
    ),
    list.length
      ? h(
          'div',
          { class: 'ae-list', role: 'group', 'aria-label': 'Examples' },
          list.map((x) => h('button', { type: 'button', class: 'ae-item', 'data-example': x.id, title: 'Opens the form filled in – nothing runs until you save it', onclick: () => ctx.taskDialog(null, { dir: p.dir, example: x.id }) }, h('span', { class: 'ae-label' }, x.label), h('span', { class: 'ae-when' }, x.when), I('chevron-right', 14))),
        )
      : null,
  );
}
