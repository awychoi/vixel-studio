/* Vixel Studio — source map between SVG text and rendered elements.
 *
 * The editor is plain text; the preview is a DOM tree. Hover highlighting needs
 * to jump between them, so we scan the (well-formed) source for start/close
 * tags, pair them with the parsed elements in document order, and record the
 * line ranges. If the counts ever disagree (a sanitizer removed a node) the map
 * is dropped rather than guessed at.
 */

const NAME_START = /[A-Za-z_:]/;

function countNewlines(text, from, to) {
  let count = 0;
  for (let i = from; i < to; i += 1) {
    if (text.charCodeAt(i) === 10) count += 1;
  }
  return count;
}

/**
 * Scan XML source for element boundaries. Comments, CDATA, processing
 * instructions, and doctypes are skipped; quotes inside tags are respected.
 *
 * @param {string} source
 * @returns {{kind: 'open'|'close'|'self', name: string, line: number}[]}
 */
export function scanTags(source) {
  const tags = [];
  const text = String(source || '');
  const length = text.length;
  let line = 1;
  let i = 0;

  const skipTo = (marker, from) => {
    const found = text.indexOf(marker, from);
    return found < 0 ? length : found + marker.length;
  };

  while (i < length) {
    const ch = text[i];
    if (ch === '\n') {
      line += 1;
      i += 1;
      continue;
    }
    if (ch !== '<') {
      i += 1;
      continue;
    }

    if (text.startsWith('<!--', i)) {
      const end = skipTo('-->', i + 4);
      line += countNewlines(text, i, end);
      i = end;
      continue;
    }
    if (text.startsWith('<![CDATA[', i)) {
      const end = skipTo(']]>', i + 9);
      line += countNewlines(text, i, end);
      i = end;
      continue;
    }
    if (text.startsWith('<?', i)) {
      const end = skipTo('?>', i + 2);
      line += countNewlines(text, i, end);
      i = end;
      continue;
    }
    if (text.startsWith('<!', i)) {
      let j = i + 2;
      let quote = null;
      let depth = 0;
      for (; j < length; j += 1) {
        const c = text[j];
        if (quote) {
          if (c === quote) quote = null;
          continue;
        }
        if (c === '"' || c === "'") {
          quote = c;
          continue;
        }
        if (c === '[') depth += 1;
        else if (c === ']') depth = Math.max(0, depth - 1);
        else if (c === '>' && depth === 0) {
          j += 1;
          break;
        }
      }
      line += countNewlines(text, i, j);
      i = j;
      continue;
    }

    if (text[i + 1] === '/') {
      const match = /^<\/([A-Za-z_:][\w:.-]*)/.exec(text.slice(i, i + 160));
      if (!match) {
        i += 1;
        continue;
      }
      const end = skipTo('>', i);
      tags.push({ kind: 'close', name: match[1], line, startOffset: i, endOffset: end });
      line += countNewlines(text, i, end);
      i = end;
      continue;
    }

    if (NAME_START.test(text[i + 1] || '')) {
      const match = /^<([A-Za-z_:][\w:.-]*)/.exec(text.slice(i, i + 160));
      if (!match) {
        i += 1;
        continue;
      }
      let j = i + match[0].length;
      let quote = null;
      let selfClosing = false;
      for (; j < length; j += 1) {
        const c = text[j];
        if (quote) {
          if (c === quote) quote = null;
          continue;
        }
        if (c === '"' || c === "'") {
          quote = c;
          continue;
        }
        if (c === '>') {
          selfClosing = text[j - 1] === '/';
          j += 1;
          break;
        }
      }
      tags.push({
        kind: selfClosing ? 'self' : 'open',
        name: match[1],
        line,
        startOffset: i,
        endOffset: j,
      });
      line += countNewlines(text, i, j);
      i = j;
      continue;
    }

    i += 1;
  }

  return tags;
}

/**
 * Pair source lines with rendered elements.
 *
 * @param {Element} root Parsed `<svg>` root (as rendered on the canvas).
 * @param {string} source Editor text that produced it.
 * @returns {null | {root: Element, ranges: Array, lineNodes: Map, endLineNodes: Map, nodeLines: WeakMap, nodes: Element[]}}
 */
export function buildSvgMap(root, source) {
  if (!root || !source) return null;
  let parsedNodes;
  try {
    parsedNodes = [root, ...root.querySelectorAll('*')];
  } catch {
    return null;
  }
  const tags = scanTags(source);
  const opens = tags.filter((tag) => tag.kind !== 'close');
  if (opens.length !== parsedNodes.length) return null;

  const ranges = [];
  const lineNodes = new Map();
  const endLineNodes = new Map();
  const nodeLines = new WeakMap();
  const stack = [];
  let index = 0;

  for (const tag of tags) {
    if (tag.kind === 'close') {
      const name = tag.name.toLowerCase();
      for (let k = stack.length - 1; k >= 0; k -= 1) {
        if (stack[k].name.toLowerCase() !== name) continue;
        const record = stack.splice(k, 1)[0];
        record.end = tag.line;
        record.sourceEnd = tag.endOffset;
        if (!endLineNodes.has(tag.line)) endLineNodes.set(tag.line, record.el);
        break;
      }
      continue;
    }
    const el = parsedNodes[index];
    index += 1;
    if (!el) return null;
    const record = {
      el,
      name: tag.name,
      kind: tag.kind,
      depth: stack.length,
      parent: stack.length ? stack[stack.length - 1] : null,
      start: tag.line,
      end: tag.line,
      startOffset: tag.startOffset,
      endOffset: tag.endOffset,
      sourceStart: tag.startOffset,
      sourceEnd: tag.endOffset,
    };
    ranges.push(record);
    if (!lineNodes.has(tag.line)) lineNodes.set(tag.line, el);
    nodeLines.set(el, record);
    if (tag.kind === 'open') stack.push(record);
  }

  return { root, ranges, lineNodes, endLineNodes, nodeLines, nodes: parsedNodes };
}

/** The element that a source line belongs to (start line, close line, or a range). */
export function elementForLine(map, line) {
  if (!map || !Number.isInteger(line)) return null;
  const direct = map.lineNodes.get(line);
  if (direct) return direct;
  const close = map.endLineNodes.get(line);
  if (close) return close;
  let best = null;
  let bestSpan = Infinity;
  for (const record of map.ranges) {
    const end = record.end || record.start;
    if (line < record.start || line > end) continue;
    const span = end - record.start;
    if (span < bestSpan) {
      best = record;
      bestSpan = span;
    }
  }
  return best ? best.el : null;
}

/** The source line where an element (or its nearest mapped ancestor) starts. */
export function lineForElement(map, element) {
  if (!map || !element) return null;
  let node = element;
  while (node) {
    const record = map.nodeLines.get(node);
    if (record) return record.start;
    if (node === map.root) break;
    node = node.parentElement || node.parentNode;
  }
  return null;
}
