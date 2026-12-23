// The Automations card of a project / the Inbox without automations (217): what they do in one sentence and examples
// (which ones: src/appdata/examples.js). 243: an example opens the New automation chat – the same examples are its
// first ideas there (one click or 1–4 adds one as "only reading"); the old form is gone.
import { I, h } from './helpers.js';
import { newAutomation } from './new-automation.js';

/** One sentence, then the examples (buttons). Nothing is saved by a click – the chat opens with its ideas. */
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
          list.map((x) => h('button', { type: 'button', class: 'ae-item', 'data-example': x.id, title: 'Opens New automation with this one – nothing is saved until you press Save', onclick: () => newAutomation(p.dir, { example: x.id }) }, h('span', { class: 'ae-label' }, x.label), h('span', { class: 'ae-when' }, x.when), I('chevron-right', 14))),
        )
      : null,
  );
}
