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
    // Nudge binary fractions (122.1 -> .0999…) up so the clock does not
    // round a displayed 0.1s down to 0.0.
    const tenths = Math.floor((s - whole) * 10 + 1e-9);
    const hours = Math.floor(whole / 3600);
    const minutes = Math.floor((whole % 3600) / 60);
    const seconds = whole % 60;
    if (hours > 0) {
      return `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
    }
    return `${minutes}:${String(seconds).padStart(2, '0')}.${tenths}`;
  },
};

/* ------------------------------------------------------------------ */
/* Model management helpers                                            */
/* ------------------------------------------------------------------ */

/** Dtype choices offered by the in-app converter. */
export const MODEL_DTYPES = [
  {
    value: 'bfloat16',
    label: 'bf16',
    short: 'BF16',
    note: 'Recommended. Keeps the checkpoint close to its training precision.',
  },
  {
    value: 'float16',
    label: 'fp16',
    short: 'FP16',
    note: 'Experimental. Slightly faster, but bright strokes can clip.',
  },
];

/** Converter phases, in order. Mirrors the `phase` SSE events. */
export const CONVERSION_PHASES = [
  { id: 'download', label: 'Download' },
  { id: 'patch', label: 'Patch' },
  { id: 'convert', label: 'Convert' },
  { id: 'verify', label: 'Verify' },
];

export const CONVERTING_NOTICE = 'Converting a model — tracing resumes after';
export const SWITCHING_NOTICE = 'Switching models — tracing resumes after';
export const LOADING_NOTICE = 'Loading model — tracing resumes after';

/**
 * Short dtype token for a ModelInfo / health model object.
 *
 * The 8-bit community checkpoint reports `bits: 8` but MLX may still describe
 * its compute dtype as float16, so an explicit bit width wins over dtype.
 * Converted checkpoints report `bits: null` and their real dtype. When the
 * backend is silent, the directory name is the last hint; the historical
 * 8-bit label is the final fallback.
 */
export function modelDtypeLabel(model) {
  if (!model || typeof model !== 'object') return '8-BIT';
  const dtype = String(model.dtype || '').trim().toLowerCase();
  const name = String(model.name || model.id || '')
    .trim()
    .toLowerCase();
  const bits = finiteNumber(model.bits);

  if (bits !== null && bits > 0) {
    const whole = Math.round(bits);
    if (whole === 16) {
      if (dtype.includes('bfloat') || dtype === 'bf16') return 'BF16';
      if (dtype.includes('float16') || dtype === 'fp16' || dtype === 'half') return 'FP16';
    }
    return `${whole}-BIT`;
  }

  if (dtype.includes('bfloat') || dtype === 'bf16') return 'BF16';
  if (dtype.includes('float16') || dtype === 'fp16' || dtype === 'half') return 'FP16';

  // Directory-name fallbacks: Unlimited-SVG-bf16, ...-fp16, ...-8bit.
  if (/(?:^|[-_.])(?:8[-_]?bit|int8|q8)(?:$|[-_.])/.test(name)) return '8-BIT';
  if (/(?:^|[-_.])(?:bf16|bfloat16)(?:$|[-_.])/.test(name)) return 'BF16';
  if (/(?:^|[-_.])(?:fp16|float16)(?:[-_.]|$)/.test(name)) return 'FP16';
  return '8-BIT';
}

function healthLooksReal(health) {
  if (!health) return false;
  if (typeof health.real === 'boolean') return health.real;
  const backend = String(health.backend || '').toLowerCase();
  return !(backend.includes('fake') || backend.includes('demo'));
}

/**
 * The top-bar chip label: `MLX · BF16`, `MLX · 8-BIT`, `DEMO`, `OFFLINE`.
 * `real` may be supplied when the caller already resolved the backend kind.
 */
export function modelChipFromHealth(health, real) {
  if (!health) return { text: 'OFFLINE', state: 'offline' };
  const isReal = typeof real === 'boolean' ? real : healthLooksReal(health);
  if (!isReal) return { text: 'DEMO', state: 'demo' };
  const model = health.model && typeof health.model === 'object' ? health.model : null;
  return { text: `MLX · ${modelDtypeLabel(model)}`, state: 'local' };
}

export function modelName(model) {
  if (!model || typeof model !== 'object') return 'model';
  return String(model.name || model.id || 'model');
}

/** Prefer the server-formatted size; fall back to bytes. */
export function modelSizeText(model) {
  if (!model || typeof model !== 'object') return '—';
  const human = typeof model.size_human === 'string' ? model.size_human.trim() : '';
  if (human) return human;
  return fmt.bytes(model.size_bytes);
}

export function modelSourceText(model) {
  if (!model || typeof model !== 'object') return '—';
  if (model.valid === false) return 'invalid';
  const source = String(model.source || '').trim().toLowerCase();
  if (source === 'converted') return 'converted';
  if (source === 'community') return 'community';
  return source || '—';
}

/**
 * Generation gate. A model switch or a conversion makes the single generation
 * thread (or the converter) unavailable, so tracing is disabled until ready.
 */
export function generationGate({ health = null, converting = null, selecting = false } = {}) {
  const state = health && health.model ? String(health.model.state || '').toLowerCase() : '';
  if (state === 'switching') return { blocked: true, code: 'switching', reason: SWITCHING_NOTICE };
  if (state === 'loading') return { blocked: true, code: 'loading', reason: LOADING_NOTICE };
  if (converting) return { blocked: true, code: 'converting', reason: CONVERTING_NOTICE };
  if (selecting) return { blocked: true, code: 'selecting', reason: LOADING_NOTICE };
  return { blocked: false, code: '', reason: '' };
}

/** True while Convert / Use must stay disabled. */
export function modelsControlBusy({
  running = false,
  externalBusy = false,
  health = null,
  converting = null,
  selecting = false,
} = {}) {
  if (running || externalBusy || selecting || converting) return true;
  return generationGate({ health }).blocked;
}

export function conversionPhaseIndex(phase) {
  const key = String(phase || '')
    .trim()
    .toLowerCase();
  return CONVERSION_PHASES.findIndex((entry) => entry.id === key);
}

export function conversionPhaseLabel(phase) {
  const index = conversionPhaseIndex(phase);
  return index === -1 ? 'Starting' : CONVERSION_PHASES[index].label;
}

/** Class-state for one stepper dot: done / active / error / cancelled / pending. */
export function conversionStepState(index, currentIndex, status = 'running') {
  const i = Number(index);
  const current = Number.isFinite(Number(currentIndex)) ? Number(currentIndex) : -1;
  const state = String(status || '');
  if (!Number.isFinite(i) || i < 0) return 'pending';
  if (state === 'done') return 'done';
  if (state === 'idle') return 'pending';
  if (current < 0) return 'pending';
  if (i < current) return 'done';
  if (i > current) return 'pending';
  if (state === 'error') return 'error';
  if (state === 'cancelled') return 'cancelled';
  if (state === 'running') return 'active';
  return 'pending';
}

export function initialConversionState() {
  return {
    status: 'idle',
    seq: 0,
    dtype: '',
    name: '',
    out: '',
    phase: '',
    logs: [],
    model: null,
    error: null,
  };
}

/**
 * Fold one conversion SSE frame into a conversion view-state. Pure: returns
 * the previous object unchanged for dropped frames. Sequence numbers are
 * 1-based per conversion, matching the jobs stream.
 */
export function applyConversionEvent(prev, event) {
  const base = prev && typeof prev === 'object' ? prev : initialConversionState();
  if (!event || typeof event !== 'object' || Array.isArray(event)) return base;
  const type = typeof event.t === 'string' ? event.t : '';
  if (!type) return base;

  const seq = Number(event.seq);
  const hasSeq = Number.isFinite(seq);
  if (hasSeq && seq <= (Number(base.seq) || 0)) return base;

  if (!['convert', 'phase', 'log', 'done', 'error', 'cancelled'].includes(type)) return base;

  const next = {
    ...base,
    seq: hasSeq ? seq : Number(base.seq) || 0,
    logs: Array.isArray(base.logs) ? base.logs.slice() : [],
  };

  switch (type) {
    case 'convert': {
      next.status = 'running';
      if (typeof event.dtype === 'string' && event.dtype) next.dtype = event.dtype;
      if (typeof event.name === 'string' && event.name) next.name = event.name;
      if (typeof event.out === 'string' && event.out) next.out = event.out;
      break;
    }

    case 'phase': {
      const phase = String(event.phase || '')
        .trim()
        .toLowerCase();
      if (conversionPhaseIndex(phase) !== -1) next.phase = phase;
      next.status = 'running';
      break;
    }

    case 'log': {
      if (typeof event.text !== 'string' || !event.text) return base;
      next.logs.push(event.text);
      break;
    }

    case 'done': {
      next.status = 'done';
      next.model = event.model && typeof event.model === 'object' ? event.model : null;
      if (!next.phase) next.phase = 'verify';
      break;
    }

    case 'error': {
      next.status = 'error';
      next.error = {
        code: String(event.code || 'internal'),
        message: String(event.message || ''),
      };
      break;
    }

    case 'cancelled': {
      next.status = 'cancelled';
      break;
    }

    default:
      break;
  }

  return next;
}

/** Split a GET /api/models payload into items plus the resolved active id. */
export function normalizeModelList(payload) {
  const items =
    payload && Array.isArray(payload.items)
      ? payload.items.filter((item) => item && typeof item === 'object')
      : [];
  let activeId =
    payload && typeof payload.active === 'string'
      ? payload.active
      : payload && payload.active !== null && payload.active !== undefined
        ? String(payload.active)
        : '';
  if (!activeId) {
    const active = items.find((item) => item && item.active === true);
    if (active) activeId = String(active.id || active.name || '');
  }
  return { items, activeId };
}

/**
 * Render the installed-model list into `listEl`. DOM-only but document-free:
 * everything is created from `listEl.ownerDocument`, so the same function is
 * exercised by jsdom tests. Returns the created <li> elements.
 */
export function renderModelList(listEl, payload, options = {}) {
  if (!listEl || typeof listEl.replaceChildren !== 'function') return [];
  const doc = listEl.ownerDocument;
  if (!doc) return [];

  const onUse = typeof options.onUse === 'function' ? options.onUse : null;
  const busy = Boolean(options.busy);
  const selecting = options.selecting ? String(options.selecting) : '';
  const { items, activeId } = normalizeModelList(payload);

  listEl.replaceChildren();
  const rows = [];

  for (const model of items) {
    const id = String(model.id || model.name || '');
    const active = model.active === true || (id !== '' && id === activeId);
    const valid = model.valid !== false;

    const li = doc.createElement('li');
    li.className = 'model-row';
    li.dataset.id = id;
    if (active) li.classList.add('is-active');
    if (!valid) li.classList.add('is-invalid');

    const marker = doc.createElement('span');
    marker.className = 'model-marker';
    marker.setAttribute('aria-hidden', 'true');

    const body = doc.createElement('div');
    body.className = 'model-body';

    const nameRow = doc.createElement('div');
    nameRow.className = 'model-name-row';

    const name = doc.createElement('span');
    name.className = 'model-name';
    name.textContent = modelName(model);
    nameRow.append(name);

    if (active) {
      const tag = doc.createElement('span');
      tag.className = 'model-active';
      tag.textContent = 'active';
      nameRow.append(tag);
    }
    if (!valid) {
      const tag = doc.createElement('span');
      tag.className = 'model-bad';
      tag.textContent = 'invalid';
      nameRow.append(tag);
    }

    const meta = doc.createElement('div');
    meta.className = 'model-meta';
    for (const text of [modelDtypeLabel(model), modelSizeText(model), modelSourceText(model)]) {
      const part = doc.createElement('span');
      part.className = 'model-meta-item';
      part.textContent = text;
      meta.append(part);
    }

    body.append(nameRow, meta);
    li.append(marker, body);

    if (!active) {
      const use = doc.createElement('button');
      use.type = 'button';
      use.className = 'btn btn-ghost model-use';
      use.dataset.modelId = id;
      use.dataset.invalid = valid ? 'false' : 'true';
      use.textContent = selecting === id ? 'Loading…' : 'Use';
      use.setAttribute(
        'aria-label',
        selecting === id ? 'Loading model' : `Use ${modelName(model)}`,
      );
      use.disabled = busy || !valid || selecting !== '';
      use.title = !valid
        ? 'This directory is not a valid model'
        : busy
          ? 'Wait for the current job to finish'
          : `Use ${modelName(model)}`;
      if (onUse) use.addEventListener('click', () => onUse(id, model));
      li.append(use);
    }

    listEl.append(li);
    rows.push(li);
  }

  return rows;
}

/** Copy for a failed POST /api/models/select. */
export function modelSelectFailureCopy(status, payload) {
  const code = payload && typeof payload.code === 'string' ? payload.code : '';
  const detail = payload && typeof payload.detail === 'string' ? payload.detail.trim() : '';
  const message = payload && typeof payload.message === 'string' ? payload.message.trim() : '';
  if (status === 409) {
    return 'The studio is busy — finish the running trace or conversion, then try again.';
  }
  if (status === 404) {
    return 'That model is no longer on disk. Refresh the list and try again.';
  }
  if (status === 500) {
    if (code === 'model_load_failed' || !code) {
      if (detail) return `The model failed to load: ${detail}`;
      if (message) return `The model failed to load: ${message}`;
      return 'The model failed to load. Check the server log.';
    }
  }
  return message || detail || `The model could not be switched (HTTP ${status}).`;
}

/** Copy for a failed POST /api/models/convert (non-SSE responses). */
export function modelConvertFailureCopy(status, payload) {
  const message = payload && typeof payload.message === 'string' ? payload.message.trim() : '';
  const detail = payload && typeof payload.detail === 'string' ? payload.detail.trim() : '';
  if (status === 409) {
    return 'The studio is busy — another trace or conversion is running. Try again when it finishes.';
  }
  if (status === 404) {
    return 'The converter endpoint is not available. Restart the studio and try again.';
  }
  return message || detail || `The conversion could not start (HTTP ${status}).`;
}

/** Copy for an in-band conversion `error` event. */
export function conversionErrorCopy(error) {
  const code = error && typeof error.code === 'string' ? error.code : '';
  const message = error && typeof error.message === 'string' ? error.message.trim() : '';
  if (message) return message;
  if (code === 'converter_missing') {
    return 'The converter is missing. Reinstall the app or run it from the repo checkout.';
  }
  if (code === 'conversion_failed') {
    return 'The conversion failed. Check the log above for the last error.';
  }
  return 'The converter stopped unexpectedly.';
}

/* ------------------------------------------------------------------ */
/* Source preview                                                      */
/* ------------------------------------------------------------------ */

export const ALPHA_NOTE =
  'Transparent areas are flattened onto white before tracing.';
export const PREVIEW_FALLBACK_NOTE =
  'Previewed in the browser. HEIC and AVIF previews need a current studio server.';

/** Validate the JSON body returned by POST /api/preview. */
export function normalizePreviewPayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  if (payload.ok === false) return null;
  const width = Number(payload.width);
  const height = Number(payload.height);
  const preview = typeof payload.preview === 'string' ? payload.preview.trim() : '';
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return null;
  }
  if (!/^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(preview)) return null;
  return {
    width: Math.round(width),
    height: Math.round(height),
    alpha: payload.alpha === true,
    preview,
  };
}

/** Older servers do not expose /api/preview; those may fall back to the browser. */
export function previewEndpointUnavailable(status) {
  return [404, 405, 501].includes(Number(status));
}

export function previewFailureCopy(status, payload) {
  const message =
    payload && typeof payload.message === 'string' ? payload.message.trim() : '';
  const code = payload && typeof payload.code === 'string' ? payload.code : '';
  if (status === 413 || code === 'image_too_large') {
    return message || 'That image is too large for the studio upload limit.';
  }
  if (status === 415 || code === 'unsupported_format') {
    return message || 'That image format is not supported by the preview decoder.';
  }
  if (status === 400 || code === 'invalid_image') {
    return message || 'That image could not be read. Try PNG, JPG, HEIC, or AVIF.';
  }
  return message || `The preview could not be prepared (HTTP ${status || 'unknown'}).`;
}

/**
 * Source-panel metadata line. Shows real server dimensions, not the object
 * URL's natural size, while a preview is loading or after it failed.
 */
export function previewMetaText({
  status = 'idle',
  width = 0,
  height = 0,
  bytes = 0,
  fallback = false,
} = {}) {
  const size = Number.isFinite(Number(bytes)) && Number(bytes) > 0 ? fmt.bytes(bytes) : '';
  if (status === 'loading') return size ? `${size} · preparing preview…` : 'preparing preview…';
  if (status === 'error') {
    return size ? `${size} · preview unavailable` : 'preview unavailable';
  }
  if (status === 'ready' && Number(width) > 0 && Number(height) > 0) {
    return [
      `${fmt.number(width)} × ${fmt.number(height)}`,
      size,
      fallback ? 'browser preview' : '',
    ]
      .filter(Boolean)
      .join(' · ');
  }
  return size || 'preparing preview…';
}


/**
 * The name shown on a session card. Sessions saved before naming existed fall
 * back to their relative time rather than showing an empty line.
 */
export function sessionTitle(item) {
  const title = item && typeof item.title === 'string' ? item.title.trim() : '';
  if (title) return title;
  const when = formatRelativeTime(item && item.created);
  return when && when !== 'saved' ? `Session ${when}` : 'Untitled session';
}

/* ------------------------------------------------------------------ */
/* Canvas labels                                                       */
/* ------------------------------------------------------------------ */

/** "0 0 1024 1024" -> "1024²"; non-square -> "1024 × 768"; invalid -> "". */
export function formatSvgSize(viewBox) {
  const parts = String(viewBox || '')
    .trim()
    .split(/[\s,]+/)
    .map(Number);
  if (
    parts.length !== 4 ||
    !parts.every(Number.isFinite) ||
    parts[2] <= 0 ||
    parts[3] <= 0
  ) {
    return '';
  }
  const dim = (n) => (Number.isInteger(n) ? String(n) : String(Number(n.toFixed(2))));
  const width = dim(parts[2]);
  const height = dim(parts[3]);
  return width === height ? `${width}²` : `${width} × ${height}`;
}

export const MODEL_CANVAS_LABEL = '2048²';

/**
 * Stage-footer text. The 2048² source/model canvas and the exported SVG size
 * are always labelled separately so a 2048→1024 root swap never looks like a
 * silent change of the input.
 */
export function canvasFooterText({
  running = false,
  finalSvg = false,
  elements = 0,
  invalid = false,
  truncated = false,
  hasSource = false,
  viewBox = '',
  sourceState = 'none',
  demo = false,
} = {}) {
  const size = formatSvgSize(viewBox);
  if (running) {
    // This is artifact provenance, not a second run-status readout: the
    // header pill owns "STREAMING" and its clock.
    return size ? `SOURCE 2048² · SVG ${size}` : 'SOURCE 2048² · SVG';
  }
  if (finalSvg) {
    return [`SVG ${size || 'unknown'}`, invalid ? 'invalid' : truncated ? 'partial' : 'valid'].join(
      ' · ',
    );
  }
  if (demo && elements === 0) return `${MODEL_CANVAS_LABEL} · demo mode — run the demo`;
  if (sourceState === 'loading') return `${MODEL_CANVAS_LABEL} · preparing source…`;
  if (sourceState === 'error') return `${MODEL_CANVAS_LABEL} · preview unavailable`;
  if (sourceState === 'loaded') return `${MODEL_CANVAS_LABEL} · loaded trace input`;
  if (elements > 0) {
    return size ? `SOURCE 2048² · SVG draft ${size}` : 'SOURCE 2048² · SVG draft';
  }
  if (hasSource) return `${MODEL_CANVAS_LABEL} · ready to trace`;
  return `${MODEL_CANVAS_LABEL} · awaiting input`;
}

/* ------------------------------------------------------------------ */
/* Export crop geometry                                                */
/* ------------------------------------------------------------------ */

export const CROP_MIN_COVERAGE = 0.92;
export const CROP_PADDING = 0.01;

/**
 * Decide whether an export should be cropped to its content.
 *
 * A canvas is left alone when the content covers at least `minCoverage` of it
 * in both dimensions. Otherwise the content box is padded by `padding` times
 * its larger side (the ratio is clamped to 0–25%) and intersected with the
 * canvas, so the result never extends past the original viewBox.
 *
 * @param {{x:number,y:number,width:number,height:number}} box content bounding box
 * @param {number|{width:number,height:number}} size square side or canvas size
 * @param {{minCoverage?:number,padding?:number}} [options]
 * @returns {{x:number,y:number,width:number,height:number}|null}
 */
export function cropViewBox(
  box,
  size,
  { minCoverage = CROP_MIN_COVERAGE, padding = CROP_PADDING } = {},
) {
  const canvasWidth = finiteNumber(typeof size === 'number' ? size : size && size.width);
  const canvasHeight = finiteNumber(typeof size === 'number' ? size : size && size.height);
  const left = finiteNumber(box && box.x);
  const top = finiteNumber(box && box.y);
  const boxWidth = finiteNumber(box && box.width);
  const boxHeight = finiteNumber(box && box.height);

  if (
    canvasWidth === null ||
    canvasHeight === null ||
    canvasWidth <= 0 ||
    canvasHeight <= 0 ||
    left === null ||
    top === null ||
    boxWidth === null ||
    boxHeight === null ||
    boxWidth <= 0 ||
    boxHeight <= 0
  ) {
    return null;
  }

  const coverage = finiteNumber(minCoverage);
  const requiredCoverage =
    coverage === null ? CROP_MIN_COVERAGE : Math.min(1, Math.max(0, coverage));
  if (
    boxWidth >= canvasWidth * requiredCoverage &&
    boxHeight >= canvasHeight * requiredCoverage
  ) {
    return null;
  }

  const padOption = finiteNumber(padding);
  const padRatio = padOption === null ? CROP_PADDING : Math.min(0.25, Math.max(0, padOption));
  const pad = padRatio * Math.max(boxWidth, boxHeight);

  const x = Math.max(0, left - pad);
  const y = Math.max(0, top - pad);
  const right = Math.min(canvasWidth, left + boxWidth + pad);
  const bottom = Math.min(canvasHeight, top + boxHeight + pad);
  if (!(right > x) || !(bottom > y)) return null;

  return { x, y, width: right - x, height: bottom - y };
}

/**
 * Map a crop rectangle from SVG user units into fractions of the square canvas
 * preview. The paper renders with `preserveAspectRatio="xMidYMid meet"`, so a
 * non-square viewBox is letterboxed before the crop is applied.
 *
 * @param {{x:number,y:number,width:number,height:number}} crop
 * @param {{x:number,y:number,width:number,height:number}} viewBox
 * @returns {{left:number,top:number,right:number,bottom:number,width:number,height:number}|null}
 *   fractions in 0..1 relative to the paper
 */
export function cropOverlayRect(crop, viewBox) {
  const cropX = finiteNumber(crop && crop.x);
  const cropY = finiteNumber(crop && crop.y);
  const cropW = finiteNumber(crop && crop.width);
  const cropH = finiteNumber(crop && crop.height);
  const vbX = finiteNumber(viewBox && viewBox.x);
  const vbY = finiteNumber(viewBox && viewBox.y);
  const vbW = finiteNumber(viewBox && viewBox.width);
  const vbH = finiteNumber(viewBox && viewBox.height);
  if (
    [cropX, cropY, cropW, cropH, vbX, vbY, vbW, vbH].some((value) => value === null) ||
    cropW <= 0 ||
    cropH <= 0 ||
    vbW <= 0 ||
    vbH <= 0
  ) {
    return null;
  }
  const scale = Math.min(1 / vbW, 1 / vbH);
  const paperX = (1 - vbW * scale) / 2;
  const paperY = (1 - vbH * scale) / 2;
  const left = clamp01(paperX + (cropX - vbX) * scale);
  const top = clamp01(paperY + (cropY - vbY) * scale);
  const right = clamp01(paperX + (cropX + cropW - vbX) * scale);
  const bottom = clamp01(paperY + (cropY + cropH - vbY) * scale);
  if (!(right > left) || !(bottom > top)) return null;
  const round = (value) => Math.round(value * 1e6) / 1e6;
  return {
    left: round(left),
    top: round(top),
    right: round(right),
    bottom: round(bottom),
    width: round(right - left),
    height: round(bottom - top),
  };
}

function clamp01(value) {
  return Math.min(1, Math.max(0, value));
}

/* ------------------------------------------------------------------ */
/* Trace readiness and status                                          */
/* ------------------------------------------------------------------ */

/** The Trace button gate, including the post-cancel health settle window. */
export function traceAvailability({
  online = false,
  hasImage = false,
  previewReady = false,
  modelReady = false,
  running = false,
  externalBusy = false,
  gateBlocked = false,
  cancelPending = false,
} = {}) {
  return Boolean(
    online &&
      hasImage &&
      previewReady &&
      modelReady &&
      !running &&
      !externalBusy &&
      !gateBlocked &&
      !cancelPending,
  );
}

/** Status-pill mapping shared by health polling and a 409 response. */
export function statusView({
  online = true,
  running = false,
  replaying = false,
  demo = false,
  cancelPending = false,
  externalBusy = false,
  errorActive = false,
  complete = false,
  cancelled = false,
  restored = false,
} = {}) {
  if (!online) {
    return {
      kind: 'error',
      label: 'Error',
      title: 'Studio server unreachable — the page is open, but /api is not answering',
      busy: false,
    };
  }
  if (running) {
    return demo
      ? { kind: 'demo', label: 'Streaming', title: 'Demo trace streaming', busy: true }
      : { kind: 'live', label: 'Streaming', title: 'Trace streaming', busy: true };
  }
  if (replaying) {
    return {
      kind: 'busy',
      label: 'Replaying',
      title: 'Replaying the saved drawing on the canvas',
      busy: true,
    };
  }
  if (cancelPending) {
    return {
      kind: 'busy',
      label: 'Cancelling',
      title: 'Waiting for the studio to release the trace slot',
      busy: true,
    };
  }
  if (externalBusy) {
    return {
      kind: 'busy',
      label: 'Busy',
      title: 'Another trace is running in this studio',
      busy: true,
    };
  }
  if (errorActive) {
    return { kind: 'error', label: 'Error', title: 'Last trace stopped with an error', busy: false };
  }
  if (complete) {
    return { kind: 'complete', label: 'Complete', title: 'Trace complete', busy: false };
  }
  if (cancelled) {
    return {
      kind: 'cancelled',
      label: 'Cancelled',
      title: 'Last trace was cancelled; the draft is still on the canvas',
      busy: false,
    };
  }
  if (restored) {
    return {
      kind: 'idle',
      label: 'Ready',
      title: 'Saved session loaded — ready for a new trace',
      busy: false,
    };
  }
  return { kind: 'idle', label: 'Idle', title: 'Studio idle', busy: false };
}

/**
 * The header pill is the one place a run's status and clock live.
 * `elapsed` is appended only for a live or finished run, never for idle.
 */
export function statusPillText(view, { elapsed = 0, showClock = false } = {}) {
  const label = view && view.label ? String(view.label) : 'Idle';
  const seconds = Number(elapsed);
  if (!showClock || !Number.isFinite(seconds) || seconds < 0) return label;
  return `${label} · ${fmt.clock(seconds)}`;
}

/* ------------------------------------------------------------------ */
/* Truncation and saved-trace presentation                             */
/* ------------------------------------------------------------------ */

export const TRUNCATION_NOTE =
  'Partial output — the model stopped before closing the SVG';
export const VALIDITY_HELP =
  '“Valid SVG” means the file is well-formed XML, not that it faithfully matches the source image.';
export const TRUNCATION_WARNING =
  'Output ended before </svg>; the partial SVG was closed automatically.';

/** True when a done frame (or its stats) recorded a truncated generation. */
export function isTruncatedDone(event) {
  if (!event || typeof event !== 'object') return false;
  if (event.truncated === true) return true;
  return Boolean(event.stats && event.stats.truncated === true);
}

/**
 * Library-card badge. Truncated output stays valid XML, but it must never
 * read as the green "valid" fidelity claim.
 */
export function libraryBadge(item) {
  const valid = !item || item.valid !== false;
  const truncated = Boolean(item && item.truncated === true);
  if (!valid) {
    return {
      text: 'invalid',
      tone: 'invalid',
      title: 'The saved SVG is not well-formed XML.',
    };
  }
  if (truncated) {
    return {
      text: 'partial',
      tone: 'partial',
      title: 'Partial output — the model stopped before closing the SVG. Well-formed XML, not a fidelity rating.',
    };
  }
  return { text: 'valid', tone: 'valid', title: VALIDITY_HELP };
}

export function downloadNotice({ truncated = false, format = 'SVG', cropped = false } = {}) {
  const kind = String(format || 'SVG').toUpperCase() === 'PNG' ? 'PNG' : 'SVG';
  const label = cropped ? `${kind} (cropped)` : kind;
  if (!truncated) return `${label} downloaded.`;
  return `Partial ${label} downloaded — the model stopped before closing the SVG.`;
}

/** Checkpoint name shown on a library card (falls back for older payloads). */
export function libraryModelName(item) {
  const model = item && item.model;
  const name = modelName(model);
  if (name !== 'model') return name;
  const backend = String((item && item.backend) || '').toLowerCase();
  if (backend === 'demo' || backend === 'fake') return 'demo';
  return backend || 'unknown model';
}

/** Inspector backend line: "MLX · BF16", never a hard-coded 8-BIT. */
export function inspectorBackendText({ backend = '', model = null, real = true } = {}) {
  const id = String(backend || '').toLowerCase();
  if (real === false || id.includes('demo') || id.includes('fake')) return 'DEMO ENGINE';
  if (id.includes('fixture')) return 'UAT RETRY FIXTURE';
  if (id && id !== 'mlx') return `${id.toUpperCase()} ENGINE`;
  if (!id && !model) return 'backend · —';
  return `MLX · ${modelDtypeLabel(model)}`;
}

export function inspectorBackendTitle({ backend = '', model = null } = {}) {
  const name = modelName(model);
  const path = model && model.path ? String(model.path) : '';
  if (name !== 'model' && path) return `${name} · ${path}`;
  if (name !== 'model') return name;
  return backend ? `backend: ${backend}` : 'No checkpoint metadata yet';
}

/** While the model writes <defs>, tokens can grow with zero drawable shapes. */
export function streamPhaseHint({ running = false, phase = '', tokens = 0, elements = 0 } = {}) {
  if (!running || String(phase || '') !== 'streaming') return '';
  if (Number(tokens) > 0 && Number(elements) === 0) return 'Defining colors and paths…';
  return '';
}

/* ------------------------------------------------------------------ */
/* Max-token control                                                   */
/* ------------------------------------------------------------------ */

export const TOKEN_MIN = 256;
export const TOKEN_MAX = 30000;
export const FALLBACK_TOKEN_BUDGET = 20000;
export const TOKEN_PRESETS = [1000, 1500, 2000, 2500, 4000, 6000, 8000, 12000, 20000, 30000];

export function clampTokenBudget(value) {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') {
    return null;
  }
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  return Math.min(TOKEN_MAX, Math.max(TOKEN_MIN, Math.round(n)));
}

/** Decide whether a budget is one of the presets or needs the custom entry. */
export function tokenSelection(value) {
  const clamped = clampTokenBudget(value);
  if (clamped === null) return { mode: 'preset', value: FALLBACK_TOKEN_BUDGET };
  if (TOKEN_PRESETS.includes(clamped)) return { mode: 'preset', value: clamped };
  return { mode: 'custom', value: clamped };
}

export function resolveTokenBudget(selection, custom) {
  const value = String(selection) === 'custom' ? custom : selection;
  return clampTokenBudget(value);
}

/* ------------------------------------------------------------------ */
/* Conversion panel and cleanup state                                  */
/* ------------------------------------------------------------------ */

/**
 * The conversion panel must not flip back to a stale "in progress" view after
 * a cancel: a server payload can lag the terminal SSE frame.
 */
export function conversionPanelView({
  status = 'idle',
  converting = null,
  settledUntilClear = false,
} = {}) {
  const localRunning = status === 'running';
  const terminal = ['done', 'error', 'cancelled'].includes(status);
  const suppressExternal = Boolean(converting) && terminal && settledUntilClear;
  const external = Boolean(converting) && !localRunning && !suppressExternal;
  return {
    show: localRunning || terminal || external,
    external,
    localRunning,
    suppressExternal,
  };
}

/**
 * Leftovers panel mapping. While a conversion runs the files are expected
 * leftovers, not a clean state.
 */
export function cleanupView({
  cleanup = null,
  converting = false,
  online = true,
  includeDownloads = false,
} = {}) {
  const snapshot = cleanup && typeof cleanup === 'object' ? cleanup : null;
  const active = Boolean(converting) || Boolean(snapshot && snapshot.conversion_active);
  const orphanBytes = snapshot ? Number(snapshot.total_bytes) || 0 : 0;
  const workBytes = snapshot ? Number(snapshot.work_bytes) || 0 : 0;
  const downloadBytes = snapshot ? Number(snapshot.download_bytes) || 0 : 0;
  const include = Boolean(includeDownloads);
  const bytes = orphanBytes + (include ? downloadBytes : 0);
  const stale = snapshot ? Number(snapshot.stale_runs) || 0 : 0;
  const orphans =
    snapshot && Array.isArray(snapshot.orphan_models) ? snapshot.orphan_models.length : 0;

  if (!online) {
    return {
      size: '—',
      copy: 'The studio server is unreachable.',
      hint: 'Unavailable offline',
      disabled: true,
      downloadsDisabled: true,
      converting: false,
      bytes: 0,
    };
  }
  if (active) {
    const shown = bytes > 0 ? bytes : workBytes;
    return {
      size: shown > 0 ? fmt.bytes(shown) : 'converting…',
      copy: 'Converting — leftovers are counted after the run.',
      hint: 'Unavailable while converting',
      disabled: true,
      downloadsDisabled: true,
      converting: true,
      bytes: shown,
    };
  }
  if (!snapshot) {
    return {
      size: '—',
      copy: 'Open a running studio to inspect leftover conversion files.',
      hint: 'Keeps every valid checkpoint',
      disabled: true,
      downloadsDisabled: true,
      converting: false,
      bytes: 0,
    };
  }

  let copy;
  if (orphanBytes > 0) {
    copy =
      `${stale} abandoned run${stale === 1 ? '' : 's'} and ` +
      `${orphans} broken checkpoint${orphans === 1 ? '' : 's'} left on disk.`;
  } else if (downloadBytes > 0 && include) {
    copy = 'Only the cached download is selected.';
  } else {
    copy = 'No abandoned files.';
  }
  return {
    size: bytes > 0 ? fmt.bytes(bytes) : 'clean',
    copy,
    hint: 'Keeps every valid checkpoint',
    disabled: bytes <= 0,
    downloadsDisabled: downloadBytes <= 0,
    converting: false,
    bytes,
  };
}

/** Optimistic header count after a done frame; refreshLibrary reconciles it. */
export function nextLibraryCount(current, items, savedId) {
  const base = Math.max(0, Math.round(Number(current) || 0));
  const id = savedId ? String(savedId) : '';
  if (!id) return base;
  const known =
    Array.isArray(items) && items.some((entry) => entry && String(entry.id || '') === id);
  return known ? base : base + 1;
}

/* ------------------------------------------------------------------ */
/* Session restore helpers                                             */
/* ------------------------------------------------------------------ */

const SESSION_PHASE_KEYS = {
  encoding: 'encode',
  prefill: 'prefill',
  streaming: 'stream',
  validating: 'validate',
};

function pickNumber(...values) {
  for (const value of values) {
    const n = finiteNumber(value);
    if (n !== null) return n;
  }
  return null;
}

/**
 * Normalize the technicals saved on a session item for lossless restore.
 * Only fields the server actually recorded are used; callers pass the parsed
 * SVG as fallback for older entries that predate nodes/bytes (or that lack a
 * stats block entirely). Missing TTFT stays null rather than becoming 0.
 */
export function sessionStats(item, fallback = {}) {
  const entry = item && typeof item === 'object' ? item : {};
  const stats = entry.stats && typeof entry.stats === 'object' ? entry.stats : {};
  const fb = fallback && typeof fallback === 'object' ? fallback : {};
  const attempts = pickNumber(stats.attempts, entry.attempts);
  return {
    tokens: pickNumber(stats.tokens, entry.tokens) ?? 0,
    tps: pickNumber(stats.tps) ?? 0,
    ttft: pickNumber(stats.ttft),
    bytes: pickNumber(stats.bytes, fb.bytes) ?? 0,
    elements: pickNumber(stats.nodes, stats.drawable, fb.elements) ?? 0,
    elapsed: pickNumber(stats.elapsed, entry.duration) ?? 0,
    attempts: attempts === null ? 1 : Math.max(1, Math.round(attempts)),
    attemptsDetail: Array.isArray(stats.attempts_detail)
      ? stats.attempts_detail
      : Array.isArray(entry.attempts_detail)
        ? entry.attempts_detail
        : null,
  };
}

/**
 * Map saved phase seconds onto the four timeline rows. Returns null when the
 * session has no phases block; individual missing phases stay null so the UI
 * can show "—" instead of inventing a duration.
 */
export function sessionPhases(stats) {
  if (!stats || typeof stats !== 'object') return null;
  const phases = stats.phases;
  if (!phases || typeof phases !== 'object' || Array.isArray(phases)) return null;
  const out = {};
  for (const [phase, key] of Object.entries(SESSION_PHASE_KEYS)) {
    const value = finiteNumber(phases[key]);
    out[phase] = value === null || value < 0 ? null : value;
  }
  return out;
}

/** Read-only params line: "temp 0.20 · max 20,000 · seed — · 2 attempts". */
export function formatSessionParams(params, attempts = 1, attemptsDetail = null) {
  const source = params && typeof params === 'object' ? params : {};
  const temperature = finiteNumber(source.temperature);
  const maxTokens = finiteNumber(source.max_tokens);
  const seed = finiteNumber(source.seed);
  const rawAttempts = finiteNumber(attempts);
  const count = rawAttempts === null ? 1 : Math.max(1, Math.round(rawAttempts));
  const detail = Array.isArray(attemptsDetail) ? attemptsDetail : [];
  const temperatures = detail
    .map((entry) =>
      entry && typeof entry === 'object' ? finiteNumber(entry.temperature) : null,
    )
    .filter((value) => value !== null);
  const parts = [];
  if (count > 1) {
    if (temperatures.length >= 2) {
      parts.push(`attempts ${temperatures.map((value) => value.toFixed(2)).join(' → ')}`);
      parts.push(`attempt ${fmt.number(count)} of ${fmt.number(count)}`);
    } else {
      parts.push(`${fmt.number(count)} attempts — retry details not recorded`);
    }
  } else {
    parts.push(`temp ${temperature === null ? '—' : temperature.toFixed(2)}`);
  }
  parts.push(`max ${maxTokens === null ? '—' : fmt.number(maxTokens)}`);
  parts.push(`seed ${seed === null ? '—' : fmt.number(seed)}`);
  if (count === 1) parts.push('1 attempt');
  return parts.join(' · ');
}

/** Session-only params line; empty for a live/unsaved trace. */
export function sessionMetaLine(item) {
  if (!item || typeof item !== 'object') return '';
  const id = item.id;
  if (id === undefined || id === null || id === '') return '';
  const stats = sessionStats(item);
  const detail =
    stats.attemptsDetail ||
    (item.stats && item.stats.attempts_detail) ||
    item.attempts_detail ||
    null;
  return formatSessionParams(item.params, stats.attempts, detail);
}

/** Compact session-card telemetry: "2,534 tok · 141 tok/s · 23.4 s". */
export function sessionCardMeta(item) {
  const stats = sessionStats(item);
  const tps =
    stats.tps > 0
      ? stats.tps < 10
        ? stats.tps.toFixed(1)
        : fmt.number(Math.round(stats.tps))
      : '—';
  const duration =
    stats.elapsed > 0
      ? stats.elapsed < 60
        ? `${stats.elapsed.toFixed(1)} s`
        : fmt.duration(stats.elapsed)
      : '—';
  return `${fmt.number(stats.tokens)} tok · ${tps} tok/s · ${duration}`;
}

const AUTO_SESSION_TITLE =
  /^\s*Vixel\s+(demo|mlx|fake|fixture)\s+(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::\d{2})?(?:\s*·\s*(retrace))?\s*$/i;

/**
 * A short label for the sessions strip. Server-generated titles all share
 * "Vixel <backend> <date> <time>", which makes recent runs look identical;
 * collapse those to the part that actually distinguishes them. User-named
 * sessions keep their title and let CSS add the ellipsis.
 */
export function sessionCompactTitle(item) {
  const full = sessionTitle(item);
  const match = AUTO_SESSION_TITLE.exec(full);
  if (!match) return full;
  const backend = match[1].toLowerCase();
  const time = `${match[5]}:${match[6]}`;
  if (match[7]) return `${time} · retrace`;
  return `${time} · ${backend}`;
}

/** Compact metadata for a session card: "252 els · 27 KB". */
export function sessionCardCompactMeta(item) {
  const stats = sessionStats(item);
  const parts = [];
  if (stats.elements > 0) parts.push(`${fmt.number(stats.elements)} els`);
  if (stats.bytes > 0) parts.push(fmt.bytes(stats.bytes));
  if (!parts.length && stats.tokens > 0) parts.push(`${fmt.number(stats.tokens)} tok`);
  return parts.length ? parts.join(' · ') : 'no artifact yet';
}

/* ------------------------------------------------------------------ */
/* Saved-trace copy                                                    */
/* ------------------------------------------------------------------ */

export function formatRelativeTime(created, now = Date.now()) {
  const value = Number(created);
  if (!Number.isFinite(value) || value <= 0) return 'saved';
  const ms = value > 1e12 ? value : value * 1000;
  const reference = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const seconds = Math.max(0, (reference - ms) / 1000);
  if (seconds < 45) return 'just now';
  if (seconds < 3600) return `${Math.max(1, Math.round(seconds / 60))}m ago`;
  if (seconds < 86400) return `${Math.round(seconds / 3600)}h ago`;
  if (seconds < 86400 * 7) return `${Math.round(seconds / 86400)}d ago`;
  try {
    return new Date(ms).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  } catch {
    return 'saved';
  }
}

/**
 * Unique, human-readable label for one saved trace: relative time + tokens
 * (plus the title when the library provides one). Used for the card buttons
 * so a screen-reader button list can tell two traces apart.
 */
export function libraryTraceLabel(item, now = Date.now()) {
  const when = formatRelativeTime(item && item.created, now);
  const whenPhrase = when === 'just now' ? 'just-saved' : when;
  const tokens =
    item && Number.isFinite(Number(item.tokens))
      ? `${fmt.number(item.tokens)} tokens`
      : 'unknown tokens';
  const title =
    item && typeof item.title === 'string' && item.title.trim() ? item.title.trim() : '';
  const label = title ? ` “${title}”` : '';
  return `${whenPhrase} trace${label}, ${tokens}`;
}

/** Accessible name for the saved-session card's restore button. */
export function libraryOpenLabel(item, now = Date.now()) {
  return `Restore session ${libraryTraceLabel(item, now)}`;
}

/** Accessible name for the saved-session card's delete button. */
export function libraryDeleteLabel(item, now = Date.now()) {
  return `Delete session ${libraryTraceLabel(item, now)}`;
}

/** Delete-confirmation copy naming the trace by time and token budget. */
export function deleteTraceCopy(item, now = Date.now()) {
  const when = formatRelativeTime(item && item.created, now);
  const tokens =
    item && Number.isFinite(Number(item.tokens))
      ? `${fmt.number(item.tokens)} tokens`
      : 'unknown tokens';
  const title =
    item && typeof item.title === 'string' && item.title.trim() ? item.title.trim() : '';
  const label = title ? ` “${title}”` : '';
  const whenPhrase = when === 'just now' ? 'just-saved' : when;
  return `This deletes the ${whenPhrase} trace${label} (${tokens}) and its source image from the local session history. It cannot be undone.`;
}

/**
 * The single polite announcement shared by every terminal trace event.
 * Visual toasts are marked aria-hidden so this stays the only one.
 */
export function terminalAnnouncement({
  type = '',
  elapsed = 0,
  tokens = 0,
  truncated = false,
  invalid = false,
  hasFrame = false,
  reason = '',
} = {}) {
  if (type === 'cancelled') {
    return hasFrame
      ? 'Trace cancelled. The last painted frame is kept.'
      : 'Trace cancelled.';
  }
  if (type === 'error' || type === 'failed') {
    const text = String(reason || '').trim();
    return text ? `Trace failed: ${text}` : 'Trace failed.';
  }
  if (invalid) return 'Trace finished, but the SVG failed validation.';
  if (truncated) {
    return `Trace complete — partial output, ${fmt.number(tokens)} tokens.`;
  }
  return `Trace complete — ${fmt.duration(elapsed)} · ${fmt.number(tokens)} tokens.`;
}

/**
 * Drawer accessibility contract: an off-canvas drawer is inert and hidden
 * from assistive technology whenever it is closed; an inline desktop drawer
 * is never wrapped in either attribute.
 */
export function drawerA11yState({ drawer = false, open = false } = {}) {
  const closed = Boolean(drawer) && !open;
  return { inert: closed, ariaHidden: closed };
}

export default {
  parseSse,
  coalesceGrows,
  isGrowth,
  fmt,
  FALLBACK_VIEWBOX,
  MODEL_DTYPES,
  CONVERSION_PHASES,
  CONVERTING_NOTICE,
  modelDtypeLabel,
  modelChipFromHealth,
  modelName,
  modelSizeText,
  modelSourceText,
  generationGate,
  modelsControlBusy,
  conversionPhaseIndex,
  conversionPhaseLabel,
  conversionStepState,
  initialConversionState,
  applyConversionEvent,
  normalizeModelList,
  renderModelList,
  modelSelectFailureCopy,
  modelConvertFailureCopy,
  conversionErrorCopy,
  ALPHA_NOTE,
  PREVIEW_FALLBACK_NOTE,
  normalizePreviewPayload,
  previewEndpointUnavailable,
  previewFailureCopy,
  previewMetaText,
  formatSvgSize,
  MODEL_CANVAS_LABEL,
  canvasFooterText,
  traceAvailability,
  statusView,
  statusPillText,
  CROP_MIN_COVERAGE,
  CROP_PADDING,
  cropViewBox,
  cropOverlayRect,
  TRUNCATION_NOTE,
  VALIDITY_HELP,
  TRUNCATION_WARNING,
  isTruncatedDone,
  libraryBadge,
  downloadNotice,
  libraryModelName,
  inspectorBackendText,
  inspectorBackendTitle,
  streamPhaseHint,
  TOKEN_MIN,
  TOKEN_MAX,
  FALLBACK_TOKEN_BUDGET,
  TOKEN_PRESETS,
  clampTokenBudget,
  tokenSelection,
  resolveTokenBudget,
  conversionPanelView,
  cleanupView,
  nextLibraryCount,
  sessionStats,
  sessionPhases,
  formatSessionParams,
  sessionMetaLine,
  sessionCardMeta,
  sessionCompactTitle,
  sessionCardCompactMeta,
  formatRelativeTime,
  libraryTraceLabel,
  libraryOpenLabel,
  libraryDeleteLabel,
  deleteTraceCopy,
  terminalAnnouncement,
  drawerA11yState,
};
