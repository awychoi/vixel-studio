/* Vixel Studio — pure client helpers.
 *
 * This module is intentionally DOM-free so it can run under `node --test`.
 * Everything here is defensive: malformed server frames are dropped, never
 * thrown.
 */

export const FALLBACK_VIEWBOX = '0 0 2048 2048';

/**
 * Incrementally parse a text/event-stream.
 *
 * @param {string} buffer carry-over returned by the previous call ("" on first)
 * @param {string} chunk  newly decoded text (may end anywhere)
 * @returns {{events: object[], rest: string}}
 *
 * Handles: arbitrary chunk splits (including inside a line or frame),
 * `\n`, `\r\n` and `\r` line endings, comment lines (`: ping`), multi-line
 * `data:` fields, `event:` names, BOMs, and malformed JSON. A frame whose
 * JSON does not parse is ignored; parsing continues with the next frame.
 */
export function parseSse(buffer = '', chunk = '') {
  const input = String(buffer || '') + String(chunk || '');
  const events = [];
  let lines = [];
  let lineStart = 0; // start of the line currently being scanned
  let frameStart = 0; // start of the first unsent frame (kept in `rest`)
  let i = 0;

  while (i < input.length) {
    const code = input.charCodeAt(i);

    if (code === 10 /* \n */) {
      const line = input.slice(lineStart, i);
      lines.push(line);
      i += 1;
      lineStart = i;
      if (line === '') {
        dispatchFrame(lines, events);
        lines = [];
        frameStart = i;
      }
      continue;
    }

    if (code === 13 /* \r */) {
      // A trailing CR is usually ambiguous: it may be the first half of CRLF
      // that is split across chunks. Keep it in `rest` and decide next call —
      // unless it begins a blank line, which unambiguously ends a frame.
      if (i + 1 >= input.length) {
        if (lineStart === i) {
          dispatchFrame(lines, events);
          lines = [];
          frameStart = input.length;
          i += 1;
        }
        break;
      }
      const line = input.slice(lineStart, i);
      lines.push(line);
      i += input.charCodeAt(i + 1) === 10 ? 2 : 1;
      lineStart = i;
      if (line === '') {
        dispatchFrame(lines, events);
        lines = [];
        frameStart = i;
      }
      continue;
    }

    i += 1;
  }

  // `rest` deliberately starts at the beginning of the unfinished frame, so
  // full lines already scanned in this call are re-read (cheaply) next time.
  return { events, rest: input.slice(frameStart) };
}

function dispatchFrame(lines, out) {
  const data = [];
  let eventName = '';

  for (let raw of lines) {
    if (!raw) continue;
    if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1); // stray BOM
    if (!raw || raw.charCodeAt(0) === 58 /* : */) continue; // comment

    const colon = raw.indexOf(':');
    const field = colon === -1 ? raw : raw.slice(0, colon);
    let value = colon === -1 ? '' : raw.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);

    if (field === 'data') data.push(value);
    else if (field === 'event') eventName = value.trim();
    // `id`, `retry`, and unknown fields are deliberately ignored.
  }

  if (data.length === 0) return;
  const payloadText = data.join('\n');
  if (!payloadText.trim()) return;

  let payload;
  try {
    payload = JSON.parse(payloadText);
  } catch {
    return; // malformed frame — ignore it, keep the stream alive
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return;

  if (!payload.t && eventName) payload.t = eventName;
  if (typeof payload.t !== 'string' || payload.t.length === 0) return;

  out.push(payload);
}

/**
 * Drop superseded growth updates from one op batch.
 *
 * A `grow` always targets the current top of the frame stack, so consecutive
 * grows necessarily target the same element. Only the last one is painted.
 * Never mutates the input.
 */
export function coalesceGrows(ops) {
  if (!Array.isArray(ops)) return [];
  const out = [];
  for (let i = 0; i < ops.length; i += 1) {
    const op = ops[i];
    if (op && op.k === 'grow' && ops[i + 1] && ops[i + 1].k === 'grow') continue;
    out.push(op);
  }
  return out;
}

export function isGrowth(name) {
  return name === 'grow';
}

function finiteNumber(value) {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') {
    return null;
  }
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}

function groups(intPart) {
  return intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

/** Human formatting helpers shared by the UI. */
export const fmt = {
  /** 12345 -> "12,345"; non-finite -> "—". */
  number(value) {
    const n = finiteNumber(value);
    if (n === null) return '—';
    const sign = n < 0 ? '-' : '';
    const [whole, fraction] = Math.abs(n).toString().split('.');
    return `${sign}${groups(whole)}${fraction ? `.${fraction}` : ''}`;
  },

  /** 0 -> "0 B", 1024 -> "1.0 KB", 1500000 -> "1.4 MB". */
  bytes(value) {
    const n = finiteNumber(value);
    if (n === null || n < 0) return '—';
    if (n < 1024) return `${Math.round(n)} B`;
    const units = ['KB', 'MB', 'GB', 'TB'];
    let v = n;
    let unit = -1;
    do {
      v /= 1024;
      unit += 1;
    } while (v >= 1024 && unit < units.length - 1);
    const text = v >= 10 ? String(Math.round(v)) : v.toFixed(1);
    return `${text} ${units[unit]}`;
  },

  /** Seconds -> "0.42s" / "4.2s" / "12.3s" / "1m 04s" / "1h 02m". */
  duration(value) {
    const s = finiteNumber(value);
    if (s === null || s < 0) return '—';
    if (s < 1) return `${s.toFixed(2)}s`;
    if (s < 60) return `${s.toFixed(1)}s`;
    if (s < 3600) {
      const whole = Math.floor(s);
      return `${Math.floor(whole / 60)}m ${String(whole % 60).padStart(2, '0')}s`;
    }
    const whole = Math.floor(s);
    return `${Math.floor(whole / 3600)}h ${String(Math.floor((whole % 3600) / 60)).padStart(2, '0')}m`;
  },

  /**
   * Time-to-first-token tile. "—" until a job has a measurement; anything
   * below 10 ms is reported as "<0.01s" rather than a misleading "0.00s".
   */
  ttft(value) {
    const n = finiteNumber(value);
    if (n === null || n < 0) return '—';
    return n < 0.01 ? '<0.01s' : fmt.duration(n);
  },

  /** Stopwatch style for the canvas overlay: 0:04.2 / 1:02:03. */
  clock(value) {
    const s = finiteNumber(value);
    if (s === null || s < 0) return '0:00.0';
    const whole = Math.floor(s);
    const tenths = Math.floor((s - whole) * 10);
    const hours = Math.floor(whole / 3600);
    const minutes = Math.floor((whole % 3600) / 60);
    const seconds = whole % 60;
    if (hours > 0) {
      return `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
    }
    return `${minutes}:${String(seconds).padStart(2, '0')}.${tenths}`;
  },
};

export default { parseSse, coalesceGrows, isGrowth, fmt, FALLBACK_VIEWBOX };
