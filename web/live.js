/* Vixel Studio — live SVG replay core.
 *
 * Replays the structural op stream from docs/CONTRACT.md §1 onto a real
 * <svg> element. The whole module is defensive: the scanner is the sanitizer,
 * but a malformed or truncated op batch must never take the studio down.
 */

import { FALLBACK_VIEWBOX } from './lib.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const BLOCKED_TAGS = new Set([
  'script',
  'foreignobject',
  'iframe',
  'object',
  'embed',
  'audio',
  'video',
]);
const NAME_RE = /^[A-Za-z][A-Za-z0-9_.-]*$/;
// Shapes whose geometry grows token by token. Their fill is muted while the
// element is open so a half-written filled path cannot flash as a wedge; the
// stroke still streams. The class is removed when the element closes.
const DRAWING_TAGS = new Set(['path', 'polygon', 'polyline']);
const DRAWING_CLASS = 'is-drawing';

function isElementLike(value) {
  return Boolean(
    value &&
      typeof value === 'object' &&
      typeof value.appendChild === 'function' &&
      typeof value.setAttribute === 'function' &&
      typeof value.removeChild === 'function',
  );
}

function safeHref(value) {
  const text = String(value).trim().toLowerCase();
  return (
    text.startsWith('#') ||
    text.startsWith('data:image/') ||
    text.startsWith('data:font/') ||
    text.length === 0
  );
}

function isSafeAttribute(name, value) {
  if (typeof name !== 'string' || name.length === 0) return false;
  const lower = name.toLowerCase();
  if (lower.startsWith('on')) return false; // never create event handler attrs
  if (lower === 'href' || lower.endsWith(':href')) {
    if (!safeHref(value)) return false;
  }
  if (typeof value === 'string') {
    // Defence in depth against values that could fetch from the network.
    if (/url\s*\(\s*['"]?\s*(?:https?:)?\/\//i.test(value)) return false;
    if (/@import/i.test(value) || /expression\s*\(/i.test(value)) return false;
    if (/^\s*(?:javascript|vbscript):/i.test(value)) return false;
  }
  return true;
}

function normalizeViewBox(value) {
  if (Array.isArray(value) && value.length === 4) {
    const nums = value.map(Number);
    return nums.every(Number.isFinite) ? nums.join(' ') : null;
  }
  if (typeof value === 'string') {
    const parts = value.trim().split(/[\s,]+/);
    if (parts.length !== 4 || parts.some((p) => p === '')) return null;
    const nums = parts.map(Number);
    return nums.every(Number.isFinite) ? nums.join(' ') : null;
  }
  return null;
}

function localNameOf(el) {
  if (!el) return '';
  const name = el.localName || el.tagName || '';
  return String(name).toLowerCase();
}

/**
 * Attach a replay engine to an existing <svg> element.
 *
 * @param {SVGSVGElement} svgEl root element (usually an empty stage canvas)
 * @returns {{
 *   root: SVGSVGElement,
 *   applyOps: (ops: object[]) => number,
 *   setViewBox: (vb: string|number[]) => boolean,
 *   readonly nodeCount: number,
 *   readonly stackDepth: number,
 *   reset: () => void,
 * }}
 */
export function createLiveSvg(svgEl) {
  if (!isElementLike(svgEl)) {
    throw new TypeError('createLiveSvg requires an <svg> element');
  }

  const initialAttrs = new Map();
  for (const attr of Array.from(svgEl.attributes || [])) {
    initialAttrs.set(attr.name, attr.value);
  }

  let stack = [];
  let created = 0;

  function makeElement(name) {
    if (typeof name !== 'string' || !NAME_RE.test(name)) return null;
    const lower = name.toLowerCase();
    if (BLOCKED_TAGS.has(lower)) return null;
    try {
      return svgEl.ownerDocument.createElementNS(SVG_NS, name);
    } catch {
      return null;
    }
  }

  function setOneAttribute(el, name, value) {
    if (!el || !isSafeAttribute(name, value)) return false;
    try {
      el.setAttribute(name, String(value ?? ''));
      return true;
    } catch {
      return false;
    }
  }

  function setAttributes(el, attrs) {
    if (!attrs || typeof attrs !== 'object' || Array.isArray(attrs)) return;
    for (const [name, value] of Object.entries(attrs)) {
      setOneAttribute(el, name, value);
    }
  }

  function top() {
    return stack.length ? stack[stack.length - 1] : null;
  }

  function appendToTop(el) {
    const frame = top();
    if (!frame || !frame.el) return false;
    try {
      frame.el.appendChild(el);
      return true;
    } catch {
      return false;
    }
  }

  function sizeRoot() {
    try {
      svgEl.setAttribute('width', '100%');
      svgEl.setAttribute('height', '100%');
      svgEl.setAttribute('preserveAspectRatio', 'xMidYMid meet');
      if (!svgEl.getAttribute('viewBox')) {
        svgEl.setAttribute('viewBox', FALLBACK_VIEWBOX);
      }
      if (!svgEl.getAttribute('xmlns')) {
        svgEl.setAttribute('xmlns', SVG_NS);
      }
    } catch {
      /* detached/degenerate roots: nothing useful to do */
    }
  }

  function adoptRoot(attrs) {
    setAttributes(svgEl, attrs);
    // The root op always wins for the canvas-fit contract.
    sizeRoot();
    // A root op starts a fresh frame stack; anything else applied before it
    // was speculative paint and gets closed implicitly.
    stack = [{ name: 'svg', el: svgEl, root: true }];
    return true;
  }

  function applyOp(op) {
    if (!op || typeof op !== 'object' || Array.isArray(op)) return false;
    const k = op.k;

    switch (k) {
      case 'root':
        return adoptRoot(op.attrs);

      case 'open':
      case 'start': {
        const el = makeElement(op.name);
        if (!el) return false;
        setAttributes(el, op.attrs);
        if (!appendToTop(el)) return false;
        if (DRAWING_TAGS.has(String(op.name).toLowerCase())) {
          try {
            el.classList.add(DRAWING_CLASS);
          } catch {
            /* detached element */
          }
        }
        stack.push({ name: op.name, el, root: false });
        created += 1;
        return true;
      }

      case 'add': {
        const el = makeElement(op.name);
        if (!el) return false;
        setAttributes(el, op.attrs);
        if (!appendToTop(el)) return false;
        created += 1;
        return true;
      }

      case 'attr': {
        const frame = top();
        if (!frame) return false;
        return setOneAttribute(frame.el, op.name, op.value);
      }

      case 'grow': {
        const frame = top();
        if (!frame) return false;
        return setOneAttribute(frame.el, op.name, op.value);
      }

      case 'text': {
        const frame = top();
        if (!frame || op.value === undefined || op.value === null) return false;
        try {
          frame.el.appendChild(
            svgEl.ownerDocument.createTextNode(String(op.value)),
          );
          return true;
        } catch {
          return false;
        }
      }

      case 'close': {
        if (stack.length <= 1) return false; // never pop the root
        const name = String(op.name ?? '');
        // Exact close when balanced. If the stream is malformed, walk down to
        // a matching frame and close through it; if nothing matches, ignore.
        for (let i = stack.length - 1; i > 0; i -= 1) {
          if (stack[i].name === name) {
            for (let j = stack.length - 1; j >= i; j -= 1) {
              const el = stack[j].el;
              if (el && el.classList) {
                try {
                  el.classList.remove(DRAWING_CLASS);
                } catch {
                  /* detached element */
                }
              }
            }
            stack.length = i;
            return true;
          }
        }
        return false;
      }

      default:
        return false; // unknown op kinds are ignored
    }
  }

  const live = {
    root: svgEl,

    /** Apply one batch in order. Never throws; returns the number applied. */
    applyOps(ops) {
      if (!Array.isArray(ops)) return 0;
      let applied = 0;
      for (const op of ops) {
        try {
          if (applyOp(op)) applied += 1;
        } catch {
          // A single broken op must not abort the rest of the batch.
        }
      }
      return applied;
    },

    /** Set a validated viewBox. Returns false when the value is unusable. */
    setViewBox(value) {
      const normalized = normalizeViewBox(value);
      if (!normalized) return false;
      try {
        svgEl.setAttribute('viewBox', normalized);
        return true;
      } catch {
        return false;
      }
    },

    /** Number of elements created below the root (text nodes excluded). */
    get nodeCount() {
      return created;
    },

    get stackDepth() {
      return stack.length;
    },

    get viewBox() {
      return svgEl.getAttribute('viewBox') || '';
    },

    /** Clear the canvas and restore its initial attributes for a new job. */
    reset() {
      try {
        for (const child of Array.from(svgEl.childNodes)) {
          svgEl.removeChild(child);
        }
        for (const attr of Array.from(svgEl.attributes || [])) {
          svgEl.removeAttribute(attr.name);
        }
        for (const [name, value] of initialAttrs) {
          svgEl.setAttribute(name, value);
        }
      } catch {
        /* ignore detached roots */
      }
      stack = [{ name: 'svg', el: svgEl, root: true }];
      created = 0;
      sizeRoot();
    },
  };

  // Unlike reset(), construction preserves any existing artwork (the app
  // attaches a handle to an authoritative SVG after `done`).
  stack = [{ name: 'svg', el: svgEl, root: true }];
  sizeRoot();
  return live;
}

/**
 * Convenience for selftest and tooling: reset a canvas, attach the replay
 * engine, apply a full op stream. Returns the live handle.
 */
export function applyOpsTo(svg, ops) {
  const live = createLiveSvg(svg);
  live.reset();
  live.applyOps(ops);
  return live;
}

export default createLiveSvg;
