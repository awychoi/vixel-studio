/* Vixel Studio — SVG code editor.
 *
 * A thin wrapper over the vendored CodeMirror 6 bundle. The studio owns the
 * document lifecycle, validation, sanitization, and preview; this module only
 * provides XML editing, syntax highlighting, and a hovered-line signal.
 */

import {
  Compartment,
  Decoration,
  EditorState,
  EditorView,
  HighlightStyle,
  Prec,
  StateEffect,
  StateField,
  bracketMatching,
  defaultKeymap,
  drawSelection,
  highlightActiveLine,
  highlightActiveLineGutter,
  history,
  historyKeymap,
  indentOnInput,
  keymap,
  lineNumbers,
  redo,
  redoDepth,
  syntaxHighlighting,
  tags,
  undo,
  undoDepth,
  xml,
} from './vendor/codemirror.js';

const FONT = 'var(--font-mono)';

/** Cheap, quote-aware nesting estimate for pasted markup. */
function estimateDepth(text) {
  const source = String(text || '').slice(0, 250_000);
  let depth = 0;
  let max = 0;
  let i = 0;
  while (i < source.length) {
    if (source[i] !== '<') {
      i += 1;
      continue;
    }
    if (source.startsWith('<!--', i)) {
      const end = source.indexOf('-->', i + 4);
      if (end < 0) break;
      i = end + 3;
      continue;
    }
    if (source.startsWith('<![CDATA[', i)) {
      const end = source.indexOf(']]>', i + 9);
      if (end < 0) break;
      i = end + 3;
      continue;
    }
    if (source[i + 1] === '?' || source[i + 1] === '!') {
      const end = source.indexOf('>', i);
      if (end < 0) break;
      i = end + 1;
      continue;
    }
    if (source[i + 1] === '/') {
      depth = Math.max(0, depth - 1);
      i += 2;
      continue;
    }
    let j = i + 1;
    let quote = null;
    for (; j < source.length; j += 1) {
      const ch = source[j];
      if (quote) {
        if (ch === quote) quote = null;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        continue;
      }
      if (ch === '>') break;
    }
    if (source[j - 1] === '/') {
      // <rect/> is a sibling, not a nesting level.
      if (depth + 1 > max) max = depth + 1;
    } else {
      depth += 1;
      if (depth > max) max = depth;
    }
    i = j + 1;
  }
  return max;
}

const editorTheme = EditorView.theme(
  {
    '&': {
      height: '100%',
      backgroundColor: 'transparent',
      color: '#b8c1cd',
      fontSize: '12px',
      letterSpacing: '0',
    },
    '&.cm-focused': { outline: 'none' },
    '.cm-scroller': {
      fontFamily: FONT,
      lineHeight: '1.6',
      overflow: 'auto',
      height: '100%',
    },
    '.cm-content': {
      padding: '10px 0 14px',
      caretColor: '#e8b45a',
      minHeight: '100%',
    },
    '.cm-line': { padding: '0 10px 0 6px' },
    '.cm-gutters': {
      backgroundColor: 'transparent',
      color: '#7b8491',
      border: 'none',
      fontFamily: FONT,
      fontSize: '10px',
      paddingLeft: '4px',
    },
    '.cm-gutterElement': { padding: '0 6px 0 4px' },
    '.cm-activeLine': { backgroundColor: 'rgba(255, 255, 255, .022)' },
    '.cm-activeLineGutter': { backgroundColor: 'transparent', color: '#c7c2b6' },
    '.cm-cursor, .cm-dropCursor': { borderLeftColor: '#e8b45a', borderLeftWidth: '2px' },
    '.cm-selectionBackground, .cm-content ::selection': {
      backgroundColor: 'rgba(232, 180, 90, .20)',
    },
    '&.cm-focused .cm-selectionBackground, .cm-content ::selection': {
      backgroundColor: 'rgba(232, 180, 90, .26)',
    },
    '.cm-matchingBracket': {
      backgroundColor: 'rgba(126, 224, 184, .18)',
      color: '#e8e4da',
      outline: '1px solid rgba(126, 224, 184, .4)',
    },
    '.cm-hover-line': {
      backgroundColor: 'rgba(232, 180, 90, .09)',
      boxShadow: 'inset 2px 0 0 rgba(232, 180, 90, .85)',
    },
    '.cm-placeholder': { color: '#5c6674', fontStyle: 'italic' },
  },
  { dark: true },
);

const svgHighlightStyle = HighlightStyle.define([
  { tag: tags.tagName, color: '#d8b48c' },
  { tag: tags.attributeName, color: '#9db4d0' },
  { tag: tags.string, color: '#a9b8c9' },
  { tag: tags.angleBracket, color: '#8a919e' },
  { tag: tags.comment, color: '#7b8491', fontStyle: 'italic' },
  { tag: tags.processingInstruction, color: '#c8a6d8' },
]);

/* Hovered-line decoration. Dispatched from either side of the inspector:
 * the editor reports the line under the pointer, and the canvas asks for the
 * line that owns the element under the pointer. */
const setHoverLine = StateEffect.define();

const hoverLineField = StateField.define({
  create: () => Decoration.none,
  update(value, tr) {
    value = value.map(tr.changes);
    for (const effect of tr.effects) {
      if (!effect.is(setHoverLine)) continue;
      value =
        effect.value == null
          ? Decoration.none
          : Decoration.set([
              Decoration.line({ class: 'cm-hover-line' }).range(effect.value),
            ]);
    }
    return value;
  },
  provide: (field) => EditorView.decorations.from(field),
});

/**
 * Mount the editor.
 *
 * @param {object} options
 * @param {HTMLElement} options.parent       Container element.
 * @param {string} options.doc               Initial XML text.
 * @param {(text: string) => void} [options.onChange]
 * @param {(line: number|null) => void} [options.onHoverLine]
 */
export function createSvgEditor({
  parent,
  doc,
  onChange,
  onHoverLine,
  onCursor,
  onHistory,
  onSubmit,
  onTooLarge,
  onTooDeep,
  maxChars = 80_000,
  maxDepth = 160,
  editable = false,
}) {
  const editableCompartment = new Compartment();
  const historyCompartment = new Compartment();
  let applying = false;
  let warnedLarge = false;

  const reportCursor = (state) => {
    if (typeof onCursor !== 'function') return;
    const head = state.selection.main.head;
    const line = state.doc.lineAt(head);
    onCursor(line.number, head - line.from + 1);
  };

  const view = new EditorView({
    parent,
    state: EditorState.create({
      doc,
      extensions: [
        lineNumbers(),
        highlightActiveLineGutter(),
        highlightActiveLine(),
        historyCompartment.of(history()),
        drawSelection(),
        indentOnInput(),
        bracketMatching(),
        xml(),
        syntaxHighlighting(svgHighlightStyle),
        editorTheme,
        hoverLineField,
        EditorView.domEventHandlers({
          paste(event) {
            const text = event.clipboardData ? event.clipboardData.getData('text/plain') : '';
            if (!text) return false;
            if (text.length > maxChars) {
              event.preventDefault();
              if (typeof onTooLarge === 'function') onTooLarge(maxChars);
              return true;
            }
            if (estimateDepth(text) > maxDepth) {
              event.preventDefault();
              if (typeof onTooDeep === 'function') onTooDeep(maxDepth);
              return true;
            }
            return false;
          },
          drop(event) {
            const text = event.dataTransfer ? event.dataTransfer.getData('text/plain') : '';
            if (!text) return false;
            if (text.length > maxChars) {
              event.preventDefault();
              if (typeof onTooLarge === 'function') onTooLarge(maxChars);
              return true;
            }
            if (estimateDepth(text) > maxDepth) {
              event.preventDefault();
              if (typeof onTooDeep === 'function') onTooDeep(maxDepth);
              return true;
            }
            return false;
          },
        }),
        EditorState.changeFilter.of((tr) => {
          if (!tr.docChanged) return true;
          if (tr.newDoc.length > maxChars) {
            if (!warnedLarge && typeof onTooLarge === 'function') {
              warnedLarge = true;
              window.setTimeout(() => {
                warnedLarge = false;
              }, 1500);
              onTooLarge(maxChars);
            }
            return false;
          }
          // Guard against a deep tree arriving through an insert path that
          // does not raise a paste event (input()/execCommand).
          let inserted = '';
          tr.changes.iterChanges((fromA, toA, fromB, toB, text) => {
            inserted += text.toString();
          });
          if (inserted.length > 120 && estimateDepth(inserted) > maxDepth) {
            if (typeof onTooDeep === 'function') onTooDeep(maxDepth);
            return false;
          }
          return true;
        }),
        // Mod-Enter means "finish" here; the default map would insert a line.
        Prec.highest(
          keymap.of([
            {
              key: 'Mod-Enter',
              run: () => {
                if (typeof onSubmit === 'function') onSubmit();
                return true;
              },
            },
          ]),
        ),
        // Always contenteditable so the pane can be focused, scrolled, and
        // selected with a keyboard; readOnly carries the actual permission and
        // exposes aria-readonly to assistive tech.
        editableCompartment.of([
          EditorView.editable.of(Boolean(editable)),
          EditorState.readOnly.of(!editable),
        ]),
        EditorView.contentAttributes.of({
          'aria-label': 'SVG source editor',
          'aria-describedby': 'sourceEditHelp editorValid editorMeta',
          tabindex: '0',
          autocapitalize: 'off',
          autocorrect: 'off',
          spellcheck: 'false',
        }),
        keymap.of([...defaultKeymap, ...historyKeymap]),
        EditorView.updateListener.of((update) => {
          if (update.docChanged && !applying && typeof onChange === 'function') {
            onChange(update.state.doc.toString());
          }
          if (update.docChanged || update.selectionSet) reportCursor(update.state);
          if (update.docChanged && typeof onHistory === 'function') {
            onHistory({
              canUndo: undoDepth(update.state) > 0,
              canRedo: redoDepth(update.state) > 0,
            });
          }
        }),
      ],
    }),
  });

  const syncReadOnlyAttributes = (isEditable) => {
    // Chromium exposes contenteditable=true as editable even with
    // aria-readonly, so view mode flips contenteditable off and keeps the pane
    // focusable/scrollable with an explicit tabindex.
    view.contentDOM.setAttribute('tabindex', '0');
    view.contentDOM.setAttribute('aria-readonly', isEditable ? 'false' : 'true');
  };
  syncReadOnlyAttributes(Boolean(editable));
  reportCursor(view.state);

  let hovered = null;
  const onMove = (event) => {
    let line = null;
    try {
      const pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
      if (pos != null) line = view.state.doc.lineAt(pos).number;
    } catch {
      line = null;
    }
    if (line === hovered) return;
    hovered = line;
    if (typeof onHoverLine === 'function') onHoverLine(line);
  };
  const onLeave = () => {
    if (hovered === null) return;
    hovered = null;
    if (typeof onHoverLine === 'function') onHoverLine(null);
  };
  const onBeforeInput = (event) => {
    const data =
      event.data ||
      (event.dataTransfer ? event.dataTransfer.getData('text/plain') : '') ||
      '';
    if (!data) return;
    if (data.length > maxChars) {
      event.preventDefault();
      if (typeof onTooLarge === 'function') onTooLarge(maxChars);
      return;
    }
    if (estimateDepth(data) > maxDepth) {
      event.preventDefault();
      if (typeof onTooDeep === 'function') onTooDeep(maxDepth);
    }
  };
  view.contentDOM.addEventListener('beforeinput', onBeforeInput);
  view.contentDOM.addEventListener('mousemove', onMove, { passive: true });
  view.contentDOM.addEventListener('mouseleave', onLeave);

  return {
    getValue: () => view.state.doc.toString(),
    replaceRange(from, to, text) {
      const length = view.state.doc.length;
      const start = Math.max(0, Math.min(Number(from) || 0, length));
      const end = Math.max(start, Math.min(Number(to) || 0, length));
      view.dispatch({
        changes: { from: start, to: end, insert: String(text ?? '') },
        scrollIntoView: true,
      });
    },
    undo() {
      undo(view);
    },
    redo() {
      redo(view);
    },
    canUndo() {
      return undoDepth(view.state) > 0;
    },
    canRedo() {
      return redoDepth(view.state) > 0;
    },
    setDoc(text) {
      const next = String(text ?? '');
      if (next === view.state.doc.toString()) return;
      applying = true;
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: next },
        selection: { anchor: 0 },
        scrollIntoView: true,
      });
      applying = false;
    },
    resetHistory() {
      view.dispatch({ effects: historyCompartment.reconfigure(history()) });
    },
    setEditable(value) {
      const next = Boolean(value);
      view.dispatch({
        effects: editableCompartment.reconfigure([
          EditorView.editable.of(next),
          EditorState.readOnly.of(!next),
        ]),
      });
      syncReadOnlyAttributes(next);
    },
    setHoverLine(line) {
      const target =
        Number.isInteger(line) && line >= 1 && line <= view.state.doc.lines
          ? view.state.doc.line(line).from
          : null;
      view.dispatch({ effects: setHoverLine.of(target) });
    },
    scrollToLine(line) {
      const total = view.state.doc.lines;
      const number = Math.min(Math.max(1, Number(line) || 1), total);
      const block = view.lineBlockAt(view.state.doc.line(number).from);
      const top = view.scrollDOM.scrollTop;
      const bottom = top + view.scrollDOM.clientHeight;
      if (block.top >= top && block.bottom <= bottom) return;
      view.dispatch({ effects: EditorView.scrollIntoView(block.from, { y: 'nearest' }) });
    },
    focusLine(line, column = 1) {
      const total = view.state.doc.lines;
      const number = Math.min(Math.max(1, Number(line) || 1), total);
      const target = view.state.doc.line(number);
      const anchor = Math.min(target.from + Math.max(0, (Number(column) || 1) - 1), target.to);
      view.dispatch({ selection: { anchor }, scrollIntoView: true });
      view.focus();
    },
    focus() {
      view.focus();
    },
    measure() {
      view.requestMeasure();
    },
    destroy() {
      view.contentDOM.removeEventListener('beforeinput', onBeforeInput);
      view.contentDOM.removeEventListener('mousemove', onMove);
      view.contentDOM.removeEventListener('mouseleave', onLeave);
      view.destroy();
    },
  };
}
