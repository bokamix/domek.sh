// The file editor's library (231): CodeMirror 6, bundled by scripts/editor/build.mjs into one ES module
// (desktop/renderer/vendor/codemirror.js). The app has no bundler – the renderer imports the built file directly.
// Only what desktop/renderer/app/file-editor.js uses is exported here.
import { LanguageDescription, StreamLanguage } from '@codemirror/language';
import { markdown } from '@codemirror/lang-markdown';
import { javascript } from '@codemirror/lang-javascript';
import { json } from '@codemirror/lang-json';
import { yaml } from '@codemirror/lang-yaml';
import { html } from '@codemirror/lang-html';
import { css } from '@codemirror/lang-css';
import { python } from '@codemirror/lang-python';
import { shell } from '@codemirror/legacy-modes/mode/shell';
import { toml } from '@codemirror/legacy-modes/mode/toml';

export { EditorState, EditorSelection, Compartment } from '@codemirror/state';
export {
  EditorView, keymap, lineNumbers, highlightActiveLine, highlightActiveLineGutter, drawSelection, dropCursor,
  highlightSpecialChars, rectangularSelection,
} from '@codemirror/view';
export { history, defaultKeymap, historyKeymap, indentWithTab, undo, redo } from '@codemirror/commands';
export { search, searchKeymap, highlightSelectionMatches, openSearchPanel, closeSearchPanel, searchPanelOpen } from '@codemirror/search';
export { syntaxHighlighting, HighlightStyle, indentOnInput, bracketMatching, foldGutter, foldKeymap } from '@codemirror/language';
export { closeBrackets, closeBracketsKeymap } from '@codemirror/autocomplete';
export { tags } from '@lezer/highlight';
export { unifiedMergeView } from '@codemirror/merge';

const sh = () => StreamLanguage.define(shell);
const code = [
  LanguageDescription.of({ name: 'javascript', alias: ['js', 'jsx', 'mjs', 'cjs', 'node'], load: async () => javascript({ jsx: true }) }),
  LanguageDescription.of({ name: 'typescript', alias: ['ts', 'tsx'], load: async () => javascript({ jsx: true, typescript: true }) }),
  LanguageDescription.of({ name: 'json', alias: ['jsonc', 'json5'], load: async () => json() }),
  LanguageDescription.of({ name: 'yaml', alias: ['yml'], load: async () => yaml() }),
  LanguageDescription.of({ name: 'html', alias: ['htm', 'xml', 'svg'], load: async () => html() }),
  LanguageDescription.of({ name: 'css', alias: ['scss', 'less'], load: async () => css() }),
  LanguageDescription.of({ name: 'python', alias: ['py'], load: async () => python() }),
  LanguageDescription.of({ name: 'shell', alias: ['sh', 'bash', 'zsh', 'console', 'shellscript'], load: async () => sh() }),
  LanguageDescription.of({ name: 'toml', load: async () => StreamLanguage.define(toml) }),
];

const SHELL_NAMES = new Set(['.bashrc', '.zshrc', '.profile', '.bash_profile', '.zprofile', '.envrc']);

/** The language of a file from its name → { name, ext } (ext: a CodeMirror extension) or null = plain text. */
export function langFor(fileName) {
  const n = String(fileName || '').split('/').pop().toLowerCase();
  const ext = n.includes('.') ? n.slice(n.lastIndexOf('.') + 1) : '';
  if (SHELL_NAMES.has(n)) return { name: 'shell', ext: sh() };
  switch (ext) {
    case 'md': case 'markdown': case 'mdx':
      return { name: 'markdown', ext: markdown({ codeLanguages: code }) };
    case 'js': case 'mjs': case 'cjs': case 'jsx':
      return { name: 'javascript', ext: javascript({ jsx: true }) };
    case 'ts': case 'mts': case 'cts': case 'tsx':
      return { name: 'typescript', ext: javascript({ jsx: ext === 'tsx', typescript: true }) };
    case 'json': case 'jsonc': case 'json5': case 'webmanifest':
      return { name: 'json', ext: json() };
    case 'yaml': case 'yml':
      return { name: 'yaml', ext: yaml() };
    case 'html': case 'htm': case 'xml': case 'svg':
      return { name: 'html', ext: html() };
    case 'css': case 'scss': case 'less':
      return { name: 'css', ext: css() };
    case 'py': case 'pyw':
      return { name: 'python', ext: python() };
    case 'sh': case 'bash': case 'zsh':
      return { name: 'shell', ext: sh() };
    case 'toml':
      return { name: 'toml', ext: StreamLanguage.define(toml) };
    default:
      return null;
  }
}
