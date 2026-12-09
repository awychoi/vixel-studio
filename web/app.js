/* Vixel Studio — page glue.
 *
 * Wires the local studio shell to the SSE job endpoint. All rendering is
 * same-origin: /api and /static only. No frameworks, no build step.
 */

import {
  applyConversionEvent,
  coalesceGrows,
  conversionErrorCopy,
  conversionPhaseIndex,
  conversionPhaseLabel,
  conversionStepState,
  fmt,
  generationGate,
  initialConversionState,
  modelChipFromHealth,
  modelConvertFailureCopy,
  modelName,
  modelSelectFailureCopy,
  parseSse,
  renderModelList,
} from './lib.js';
import { createLiveSvg } from './live.js';

const NS = 'http://www.w3.org/2000/svg';
const MAX_CODE_CHARS = 400_000;
const MAX_CONVERT_LOG_CHARS = 200_000;
const OPS_PER_FRAME = 400;
const HEALTH_MS = 3000;
const MODELS_POLL_MS = 4000;
const MAX_UPLOAD_BYTES = 30 * 1024 * 1024;
const PHASE_ORDER = ['encoding', 'prefill', 'streaming', 'validating'];
const PHASE_LABELS = {
  encoding: 'Encoding',
  prefill: 'Prefill',
  streaming: 'Streaming',
  validating: 'Validating',
};
const ERROR_COPY = {
  invalid_image: 'That file could not be read as an image.',
  image_too_large: 'The image is too large for the trace canvas.',
  unsupported_format: 'That image format is not supported. Try PNG, JPG, HEIC, or WebP.',
  busy: 'Another trace is running.',
  model_unavailable: 'The MLX model is not loaded. Run `uv run vixel fetch-model`, then restart.',
  model_load_failed: 'The MLX model failed to load. Check the server log.',
  generation_failed: 'Generation stopped before it could finish.',
  invalid_output: 'The model produced an SVG that could not be validated.',
  cancelled: 'Trace cancelled.',
  internal: 'The trace stopped unexpectedly.',
};

const byId = (id) => document.getElementById(id);

const dom = {
  statusPill: byId('statusPill'),
  statusText: byId('statusText'),
  backendChip: byId('backendChip'),
  backendLabel: byId('backendLabel'),
  modelStatus: byId('modelStatus'),
  demoBtn: byId('demoBtn'),
  modelsBtn: byId('modelsBtn'),
  libraryBtn: byId('libraryBtn'),
  libraryCount: byId('libraryCount'),
  announcer: byId('announcer'),

  rail: byId('rail'),
  railNotice: byId('railNotice'),
  dropzone: byId('dropzone'),
  fileInput: byId('fileInput'),
  previewImg: byId('previewImg'),
  fileName: byId('fileName'),
  fileMeta: byId('fileMeta'),
  clearFile: byId('clearFile'),
  imageNote: byId('imageNote'),
  tempRange: byId('tempRange'),
  tempOut: byId('tempOut'),
  maxTokens: byId('maxTokens'),
  seed: byId('seed'),
  traceBtn: byId('traceBtn'),
  traceLabel: byId('traceLabel'),
  cancelBtn: byId('cancelBtn'),
  cancelLabel: byId('cancelLabel'),
  gateNotice: byId('gateNotice'),
  emptyGateNotice: byId('emptyGateNotice'),

  modelsDialog: byId('modelsDialog'),
  modelsClose: byId('modelsClose'),
  modelsList: byId('modelsList'),
  modelsEmpty: byId('modelsEmpty'),
  modelsMeta: byId('modelsMeta'),
  modelsStatus: byId('modelsStatus'),
  modelsDtypeInputs: Array.from(document.querySelectorAll('input[name="convertDtype"]')),
  phaseSteps: Array.from(document.querySelectorAll('#phaseSteps .phase-step')),
  convertBtn: byId('convertBtn'),
  convertHint: byId('convertHint'),
  convertProgress: byId('convertProgress'),
  convertTerminal: byId('convertTerminal'),
  convertElapsed: byId('convertElapsed'),
  convertState: byId('convertState'),
  convertCancelBtn: byId('convertCancelBtn'),
  convertUseBtn: byId('convertUseBtn'),
  convertError: byId('convertError'),
  cleanupBtn: byId('cleanupBtn'),
  cleanupSize: byId('cleanupSize'),
  cleanupCopy: byId('cleanupCopy'),
  cleanupDownloads: byId('cleanupDownloads'),
  cleanupHint: byId('cleanupHint'),

  stage: byId('stage'),
  phaseLabel: byId('phaseLabel'),
  elapsedLabel: byId('elapsedLabel'),
  tokenLabel: byId('tokenLabel'),
  tpsLabel: byId('tpsLabel'),
  paper: byId('paper'),
  paperUnderlay: byId('paperUnderlay'),
  underlayImg: byId('underlayImg'),
  liveSvg: byId('liveSvg'),
  emptyState: byId('emptyState'),
  emptyDemoBtn: byId('emptyDemoBtn'),
  tracingTag: byId('tracingTag'),
  progressBar: byId('progressBar'),
  canvasDot: byId('canvasDot'),
  canvasMeta: byId('canvasMeta'),
  downloadSvgBtn: byId('downloadSvgBtn'),
  downloadPngBtn: byId('downloadPngBtn'),
  copyBtn: byId('copyBtn'),
  railToggle: byId('railToggle'),
  inspectorToggle: byId('inspectorToggle'),

  inspector: byId('inspector'),
  closeInspector: byId('closeInspector'),
  closeRail: byId('closeRail'),

  statTtft: byId('statTtft'),
  statTps: byId('statTps'),
  statTokens: byId('statTokens'),
  statNodes: byId('statNodes'),
  statBackend: byId('statBackend'),
  statBytes: byId('statBytes'),
  jobIdLabel: byId('jobIdLabel'),
  timeline: byId('timeline'),
  timelineMeta: byId('timelineMeta'),
  warningsSection: byId('warningsSection'),
  warningList: byId('warningList'),
  warningCount: byId('warningCount'),
  sourceDetails: byId('sourceDetails'),
  sourceMeta: byId('sourceMeta'),
  sourceScroll: byId('sourceScroll'),
  codePane: byId('codePane'),
  copySourceBtn: byId('copySourceBtn'),

  library: byId('library'),
  librarySub: byId('librarySub'),
  refreshLibraryBtn: byId('refreshLibraryBtn'),
  closeLibrary: byId('closeLibrary'),
  libraryEmpty: byId('libraryEmpty'),
  libraryList: byId('libraryList'),

  scrim: byId('scrim'),
  toasts: byId('toasts'),
  confirmDialog: byId('confirmDialog'),
  confirmKicker: byId('confirmKicker'),
  confirmTitle: byId('confirmTitle'),
  confirmCopy: byId('confirmCopy'),
  confirmDelete: byId('confirmDelete'),
};

const dzIdle = dom.dropzone.querySelector('.dz-idle');
const dzPreview = dom.dropzone.querySelector('.dz-preview');
const dzReplace = dom.dropzone.querySelector('.dz-replace');
const timelineRows = Array.from(dom.timeline.querySelectorAll('.tl-row'));
const timelineByPhase = new Map(
  timelineRows.map((row) => [row.getAttribute('data-phase'), row]),
);

let live = null;

const state = {
  health: null,
  online: false,
  externalBusy: false,
  image: null, // { file, url, width, height }
  demoPreview: null, // { url, width, height, name }
  demoSourceUrl: '',
  demoSourcePromise: null,
  underlayUrl: '',
  underlayWanted: false,
  underlayFadeTimer: null,
  modelReady: false,
  running: false,
  demo: false,
  terminal: false,
  terminalType: '',
  errorActive: false,
  cancelRequested: false,
  cancelNotified: false,
  jobId: '',
  jobShort: '',
  backend: '',
  startedAt: 0,
  phaseStartedAt: 0,
  activePhase: '',
  elapsed: 0,
  maxTokens: 20000,
  ticker: null,
  controller: null,
  reader: null,
  lastSeq: 0,
  firstTokenAt: 0,
  pendingOps: [],
  frameScheduled: false,
  outputResetForRun: false,
  noticeKey: '',
  serverNodes: 0,
  viewBox: '',
  validated: false,
  invalid: false,
  code: '',
  codeChars: 0,
  codeTruncated: false,
  finalSvg: '',
  libraryId: '',
  warnings: [],
  stats: { tokens: 0, tps: 0, bytes: 0, ttft: null, elements: 0 },
  library: [],
  libraryOpen: false,
  libraryLoading: false,
  healthInFlight: false,
  healthTimer: null,
  pendingAutoDemo: false,
  completeUntil: 0,
  completeTimer: null,
  models: {
    open: false,
    loading: false,
    payload: null,
    signature: '',
    error: '',
    selecting: '',
    status: '',
    dtype: 'bfloat16',
    conversion: initialConversionState(),
    controller: null,
    reader: null,
    ticker: null,
    startedAt: 0,
    cancelRequested: false,
    logChars: 0,
    pollTimer: null,
    externalSeenId: '',
  },
};

/* ------------------------------------------------------------------ */
/* Boot                                                                */
/* ------------------------------------------------------------------ */

const bootFallback = document.getElementById('bootFallback');

/* ------------------------------------------------------------------ */
/* Small utilities                                                     */
/* ------------------------------------------------------------------ */

function num(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function isRealHealth(health) {
  if (!health) return false;
  if (typeof health.real === 'boolean') return health.real;
  const backend = String(health.backend || '').toLowerCase();
  return !(backend.includes('fake') || backend.includes('demo'));
}

function healthModelState(health) {
  if (!health || !health.model) return '';
  return String(health.model.state || '').toLowerCase();
}

function healthModelReady(health) {
  if (!health || !isRealHealth(health)) return false;
  const modelState = healthModelState(health);
  if (!modelState) return true;
  return ['ready', 'loaded', 'ok', 'running'].includes(modelState);
}

/** The conversion the UI should reflect: our stream, or one reported by /api/models. */
function observedConversion() {
  const payload = state.models.payload;
  const converting = payload && payload.converting ? payload.converting : null;
  if (state.models.conversion.status === 'running') return converting || { id: 'conversion' };
  return converting;
}

function localConversionRunning() {
  return state.models.conversion.status === 'running';
}

function currentGate() {
  return generationGate({
    health: state.health,
    converting: observedConversion(),
    selecting: Boolean(state.models.selecting),
  });
}

/** True while Convert / Use must stay disabled: a trace, conversion, or switch is busy. */
function modelsBusy() {
  return Boolean(
    state.running ||
      state.externalBusy ||
      state.models.selecting ||
      observedConversion() ||
      ['switching', 'loading'].includes(healthModelState(state.health)),
  );
}

function backendLabelFromName(name) {
  const value = String(name || '').toLowerCase();
  if (!value || value.includes('fake') || value.includes('demo')) return 'DEMO ENGINE';
  return 'MLX · 8-BIT';
}

function syncEmptyState() {
  const hasArt = Boolean(state.finalSvg) || state.stats.elements > 0;
  const hasSource = Boolean(state.image) || state.underlayWanted;
  dom.emptyState.hidden = state.running || hasArt || hasSource;
}

function syncCanvasDot() {
  if (state.running) {
    dom.canvasDot.dataset.state = 'live';
    return;
  }
  if (state.invalid || (!state.finalSvg && state.stats.elements > 0)) {
    dom.canvasDot.dataset.state = 'warn';
    return;
  }
  if (state.finalSvg) {
    dom.canvasDot.dataset.state = 'live';
    return;
  }
  delete dom.canvasDot.dataset.state;
}

function viewBoxSize() {
  const vb = String(state.viewBox || '').trim().split(/[\s,]+/).map(Number);
  if (vb.length === 4 && vb.every(Number.isFinite) && vb[2] > 0 && vb[3] > 0) {
    return `${fmt.number(vb[2])} × ${fmt.number(vb[3])}`;
  }
  return '2048 × 2048';
}

function updateCanvasMeta() {
  let text;
  if (state.running) {
    text = `${viewBoxSize()} canvas · tracing`;
  } else if (state.finalSvg) {
    const validity = state.invalid ? 'invalid SVG' : 'valid SVG';
    text = `${viewBoxSize()} · ${fmt.number(state.stats.elements)} elements · ${validity}`;
  } else if (state.stats.elements > 0) {
    text = `${viewBoxSize()} · ${fmt.number(state.stats.elements)} elements · draft`;
  } else if (state.image) {
    text = `${viewBoxSize()} canvas · ready to trace`;
  } else {
    text = '2048² canvas · awaiting input';
  }
  dom.canvasMeta.textContent = text;
  syncCanvasDot();
}

function setPhase(label) {
  dom.phaseLabel.textContent = label;
}

function announce(message) {
  if (!dom.announcer) return;
  dom.announcer.textContent = '';
  window.setTimeout(() => {
    dom.announcer.textContent = message;
  }, 30);
}

function toast(kind, message, title = '') {
  if (!message) return;
  const el = document.createElement('div');
  el.className = 'toast';
  el.dataset.kind = kind;

  const kicker = document.createElement('span');
  kicker.className = 'toast-kicker';
  kicker.textContent =
    title || { success: 'Complete', warn: 'Heads up', error: 'Error', info: 'Vixel' }[kind] || 'Vixel';

  const copy = document.createElement('div');
  copy.className = 'toast-message';
  copy.textContent = message;

  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'toast-close';
  close.setAttribute('aria-label', 'Dismiss notification');
  close.textContent = '×';

  let removed = false;
  const dismiss = () => {
    if (removed) return;
    removed = true;
    el.classList.add('is-leaving');
    window.setTimeout(() => el.remove(), 180);
  };
  close.addEventListener('click', dismiss);
  el.append(kicker, copy, close);
  dom.toasts.append(el);
  while (dom.toasts.children.length > 4) dom.toasts.firstElementChild.remove();
  window.setTimeout(dismiss, kind === 'error' ? 7600 : 5600);
}

/* ------------------------------------------------------------------ */
/* Status, health, notices                                             */
/* ------------------------------------------------------------------ */

function renderStatus() {
  let kind = 'idle';
  let label = 'Idle';
  let title = 'Studio idle';

  if (!state.online) {
    kind = 'error';
    label = 'Error';
    title = 'Studio server unreachable — the page is open, but /api is not answering';
  } else if (state.running) {
    kind = state.demo ? 'demo' : 'live';
    label = state.demo ? 'Demo' : 'Live';
    title = state.demo ? 'Demo trace running' : 'Trace running';
  } else if (state.errorActive) {
    kind = 'error';
    label = 'Error';
    title = 'Last trace stopped with an error';
  } else if (state.completeUntil && performance.now() < state.completeUntil) {
    kind = 'complete';
    label = 'Complete';
    title = 'Trace complete';
  }

  dom.statusPill.dataset.state = kind;
  if (dom.statusText.textContent !== label) dom.statusText.textContent = label;
  dom.statusPill.title = title;
}

function clearCompleteFlash() {
  if (state.completeTimer !== null) {
    window.clearTimeout(state.completeTimer);
    state.completeTimer = null;
  }
  state.completeUntil = 0;
}

function flashComplete() {
  clearCompleteFlash();
  state.completeUntil = performance.now() + 3000;
  state.completeTimer = window.setTimeout(() => {
    state.completeUntil = 0;
    state.completeTimer = null;
    renderStatus();
  }, 3050);
}

function showNotice(markupParts, tone = 'warn') {
  const key =
    `${tone}|` +
    markupParts
      .map((part) => (typeof part === 'string' ? part : `code:${part && part.code}`))
      .join('');
  if (state.noticeKey === key && !dom.railNotice.hidden) return;
  state.noticeKey = key;
  dom.railNotice.replaceChildren();
  dom.railNotice.hidden = false;
  dom.railNotice.title = '';
  dom.railNotice.classList.toggle('offline', tone === 'offline');
  for (const part of markupParts) {
    if (typeof part === 'string') {
      dom.railNotice.append(document.createTextNode(part));
    } else if (part && part.code) {
      const code = document.createElement('code');
      code.textContent = part.code;
      dom.railNotice.append(code);
    }
  }
}

function hideNotice() {
  state.noticeKey = '';
  dom.railNotice.hidden = true;
  dom.railNotice.replaceChildren();
}

function renderHealthNotice(real) {
  if (!state.online) {
    showNotice(
      [
        'Studio server unreachable. Start it with ',
        { code: 'uv run vixel' },
        ', then reload. You can still choose an image offline.',
      ],
      'offline',
    );
    return;
  }
  if (state.externalBusy) {
    showNotice(['Another trace is holding the studio. The controls unlock when it finishes.']);
    return;
  }
  if (!real) {
    showNotice([
      'Demo engine active — the bundled trace needs no model. To trace your own images, run ',
      { code: 'uv run vixel serve' },
      ' with MLX installed.',
    ]);
    return;
  }
  const modelState = healthModelState(state.health);
  if (modelState && !['ready', 'loaded', 'ok', 'running'].includes(modelState)) {
    const detail = state.health && state.health.model && state.health.model.detail;
    if (modelState === 'error' || modelState === 'unavailable' || modelState === 'failed') {
      showNotice([
        'MLX model failed to load. Check the server log, then restart. The demo still runs.',
      ]);
    } else {
      showNotice([
        `MLX model is ${modelState}. Trace unlocks when it is ready. The demo is available now.`,
      ]);
    }
    if (detail) dom.railNotice.title = String(detail);
    return;
  }
  hideNotice();
}

function applyHealth(health) {
  state.health = health;
  state.online = Boolean(health);
  state.externalBusy = Boolean(health && health.busy) && !state.running;
  const real = isRealHealth(health);
  state.modelReady = healthModelReady(health);

  if (!health) {
    dom.backendChip.dataset.state = 'offline';
    dom.backendLabel.textContent = 'OFFLINE';
    dom.modelStatus.textContent = 'server offline';
    dom.modelStatus.dataset.state = 'error';
    dom.modelStatus.title = 'The studio server is not answering /api/health.';
    dom.backendChip.title = 'Studio server unreachable';
    renderHealthNotice(false);
  } else {
    const chip = modelChipFromHealth(health, real);
    dom.backendChip.dataset.state = chip.state;
    dom.backendLabel.textContent = chip.text;
    if (real) {
      const activeName =
        health.model && health.model.name ? String(health.model.name) : 'active model';
      dom.backendChip.title = `Local inference · ${health.backend || 'mlx'} · ${activeName}`;
    } else {
      dom.backendChip.title = 'Demo backend · no model required';
    }

    const detail = health.model && health.model.detail ? String(health.model.detail) : '';
    const modelState = healthModelState(health);
    const converting = Boolean(observedConversion());
    dom.modelStatus.dataset.state =
      modelState === 'error' || modelState === 'unavailable' || modelState === 'failed'
        ? 'error'
        : !real || converting || (modelState && !['ready', 'loaded', 'ok', 'running'].includes(modelState))
          ? 'warn'
          : 'ok';

    if (state.externalBusy) {
      dom.modelStatus.textContent = 'busy · another trace';
    } else if (converting) {
      dom.modelStatus.textContent = localConversionRunning()
        ? 'converting model'
        : 'converting · other tab';
    } else if (!real) {
      dom.modelStatus.textContent = 'demo engine · no model needed';
    } else if (!modelState || ['ready', 'loaded', 'ok', 'running'].includes(modelState)) {
      dom.modelStatus.textContent = 'model ready';
    } else if (modelState === 'error' || modelState === 'failed' || modelState === 'unavailable') {
      dom.modelStatus.textContent = 'model error';
    } else {
      dom.modelStatus.textContent = modelState;
    }
    dom.modelStatus.title = detail || (health.backend ? `backend: ${health.backend}` : 'Model status');
    renderHealthNotice(real);

    if (typeof health.library_count === 'number') {
      setLibraryCount(health.library_count);
    }
  }

  renderStatus();
  updateControls();

  // A conversion started elsewhere keeps the gate closed; keep polling its
  // snapshot even after the models dialog closes so the gate can re-open.
  if (
    !localConversionRunning() &&
    state.models.payload &&
    state.models.payload.converting &&
    !state.models.loading
  ) {
    refreshModels({ silent: true });
  }
}

async function refreshHealth() {
  if (state.running || state.healthInFlight) return;
  state.healthInFlight = true;
  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), 2500);
  try {
    const res = await fetch('/api/health', {
      method: 'GET',
      cache: 'no-store',
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`health ${res.status}`);
    const health = await res.json();
    applyHealth(health);
  } catch {
    applyHealth(null);
  } finally {
    window.clearTimeout(timeout);
    state.healthInFlight = false;
    maybeAutostartDemo();
  }
}

function maybeAutostartDemo() {
  if (!state.pendingAutoDemo || !state.online || state.running) return;
  state.pendingAutoDemo = false;
  window.setTimeout(() => startJob({ demo: true }), 30);
}

/* ------------------------------------------------------------------ */
/* Buttons / controls state                                            */
/* ------------------------------------------------------------------ */

function canTrace() {
  return Boolean(
    state.online &&
      state.image &&
      state.modelReady &&
      !state.running &&
      !state.externalBusy &&
      !currentGate().blocked,
  );
}

function updateControls() {
  const running = state.running;
  const hasImage = Boolean(state.image);
  const hasSvg = Boolean(state.finalSvg);
  const hasCode = Boolean(state.code);
  const gate = currentGate();

  dom.tempRange.disabled = running;
  dom.maxTokens.disabled = running;
  dom.seed.disabled = running;
  dom.dropzone.disabled = running;
  dom.fileInput.disabled = running;
  dom.clearFile.hidden = !hasImage;
  dom.clearFile.disabled = running;
  dom.demoBtn.disabled = running || !state.online || gate.blocked;
  dom.emptyDemoBtn.disabled = running || !state.online || gate.blocked;
  dom.cancelBtn.hidden = !running;
  dom.cancelBtn.disabled = running ? state.cancelRequested : false;
  dom.cancelLabel.textContent = state.cancelRequested ? 'Cancelling…' : 'Cancel trace';

  const gateShown = gate.blocked && !running;
  dom.gateNotice.hidden = !gateShown;
  dom.gateNotice.textContent = gateShown ? gate.reason : '';
  dom.emptyGateNotice.hidden = !gateShown;
  dom.emptyGateNotice.textContent = gateShown ? gate.reason : '';

  dom.traceBtn.disabled = running || !canTrace() || gate.blocked;
  dom.traceLabel.textContent = running ? 'Tracing…' : 'Trace image';

  dom.downloadSvgBtn.disabled = !hasSvg;
  dom.downloadPngBtn.disabled = !hasSvg;
  dom.copyBtn.disabled = !(hasSvg || hasCode);
  dom.copySourceBtn.disabled = !hasCode;
  dom.copySourceBtn.title = hasCode ? 'Copy SVG source' : 'No source yet';

  let reason = 'Start trace (⌘↵)';
  if (running) reason = 'A trace is in progress';
  else if (!state.online) reason = 'Start the studio server to trace';
  else if (gate.blocked) reason = gate.reason;
  else if (!hasImage) reason = 'Choose an image first';
  else if (!isRealHealth(state.health)) reason = 'Demo engine — use the Demo button, or start the MLX model';
  else if (!state.modelReady) reason = 'The MLX model is not ready yet';
  else if (state.externalBusy) reason = 'Another trace is running';
  dom.traceBtn.title = reason;
  dom.dropzone.title = running ? 'A trace is in progress' : 'Choose an image to trace';

  syncModelsControls();
}

function setTemperatureFill() {
  const value = Number(dom.tempRange.value);
  const pct = Number.isFinite(value) ? Math.round(value * 100) : 20;
  dom.tempRange.style.setProperty('--p', `${pct}%`);
  dom.tempOut.textContent = (Number.isFinite(value) ? value : 0).toFixed(2);
}

function readParams() {
  const temperature = Number(dom.tempRange.value);
  const maxTokens = Number(dom.maxTokens.value);
  const rawSeed = dom.seed.value.trim();

  if (!Number.isFinite(temperature) || temperature < 0 || temperature > 1) {
    toast('warn', 'Temperature must be between 0 and 1.');
    dom.tempRange.focus();
    return null;
  }
  if (!Number.isFinite(maxTokens) || maxTokens <= 0) {
    toast('warn', 'Choose a valid max-token budget.');
    dom.maxTokens.focus();
    return null;
  }
  let seed = null;
  if (rawSeed) {
    if (!/^\d+$/.test(rawSeed) || !Number.isSafeInteger(Number(rawSeed))) {
      toast('warn', 'Seed must be a whole number (or left blank).');
      dom.seed.focus();
      return null;
    }
    seed = Number(rawSeed);
  }
  return { temperature, max_tokens: maxTokens, seed };
}

/* ------------------------------------------------------------------ */
/* File input                                                          */
/* ------------------------------------------------------------------ */

function releaseImage() {
  if (state.image && state.image.url) {
    if (state.underlayUrl === state.image.url) clearUnderlay();
    URL.revokeObjectURL(state.image.url);
  }
  state.image = null;
}

/* A faint copy of the source image behind the live SVG. During the defs
 * phase the model has written structure but not yet anything visible; the
 * underlay makes that interval read as "tracing over the photo". It fades out
 * once the authoritative SVG covers the canvas. */

function setUnderlayImage(url) {
  if (!url) {
    clearUnderlay();
    return;
  }
  if (state.underlayUrl === url && dom.underlayImg.getAttribute('src') === url) return;
  state.underlayUrl = url;
  dom.underlayImg.src = url;
}

function showUnderlay(url = state.underlayUrl) {
  if (!url) return;
  state.underlayWanted = true;
  if (state.underlayFadeTimer !== null) {
    window.clearTimeout(state.underlayFadeTimer);
    state.underlayFadeTimer = null;
  }
  setUnderlayImage(url);
  if (dom.underlayImg.complete && dom.underlayImg.naturalWidth > 0) {
    dom.paperUnderlay.classList.add('is-visible');
  }
}

function fadeOutUnderlay() {
  state.underlayWanted = false;
  dom.paperUnderlay.classList.remove('is-visible');
  if (state.underlayFadeTimer !== null) window.clearTimeout(state.underlayFadeTimer);
  state.underlayFadeTimer = window.setTimeout(() => {
    state.underlayFadeTimer = null;
    if (!state.underlayWanted) {
      dom.underlayImg.removeAttribute('src');
      state.underlayUrl = '';
    }
  }, 560);
}

function clearUnderlay() {
  state.underlayWanted = false;
  if (state.underlayFadeTimer !== null) {
    window.clearTimeout(state.underlayFadeTimer);
    state.underlayFadeTimer = null;
  }
  dom.paperUnderlay.classList.remove('is-visible');
  dom.underlayImg.removeAttribute('src');
  state.underlayUrl = '';
}

function ensureDemoSource() {
  if (state.demoSourceUrl) return Promise.resolve(state.demoSourceUrl);
  if (!state.demoSourcePromise) {
    state.demoSourcePromise = fetch('/api/demo/source', {
      method: 'GET',
      cache: 'no-store',
      headers: { Accept: 'image/png' },
    })
      .then((res) => {
        if (!res.ok) throw new Error(`demo source ${res.status}`);
        return res.blob();
      })
      .then((blob) => {
        const url = URL.createObjectURL(blob);
        state.demoSourceUrl = url;
        return url;
      })
      .catch((error) => {
        state.demoSourcePromise = null;
        throw error;
      });
  }
  return state.demoSourcePromise;
}

function setDemoPreview(url) {
  if (state.image || !url) return;
  if (state.demoPreview && state.demoPreview.url === url) return;
  state.demoPreview = { url, width: 0, height: 0, name: 'demo · sunset' };
  updateFileUI();
  updateCanvasMeta();
}

async function prepareDemoVisuals() {
  let url;
  try {
    url = await ensureDemoSource();
  } catch {
    return; // demo source is a progressive enhancement only
  }
  if (!url) return;
  if (!state.image) setDemoPreview(url);
  if (state.running && state.demo && !state.terminal && state.outputResetForRun) {
    showUnderlay(url);
  } else if (state.running && state.demo && !state.terminal) {
    setUnderlayImage(url); // preload; resetOutputForRun reveals it
  }
}

function updateFileUI() {
  const fileSource = state.image;
  const demoSource = !fileSource && state.demoPreview ? state.demoPreview : null;
  const source = fileSource || demoSource;
  const has = Boolean(source);
  syncEmptyState();

  dom.dropzone.classList.toggle('has-file', has);
  dom.dropzone.classList.toggle('is-demo', Boolean(demoSource));
  dzIdle.hidden = has;
  dzPreview.hidden = !has;
  dom.clearFile.hidden = !fileSource;
  dom.imageNote.hidden = has;

  if (!has) {
    dom.previewImg.removeAttribute('src');
    dom.previewImg.alt = 'Selected source image';
    dom.dropzone.setAttribute('aria-label', 'Choose an image to trace');
    dzReplace.textContent = 'Click to replace';
    return;
  }

  if (dom.previewImg.getAttribute('src') !== source.url) {
    dom.previewImg.src = source.url;
    dom.previewImg.alt = demoSource
      ? 'Demo source image'
      : `Preview of ${fileSource.file.name || 'the selected image'}`;
  }

  if (demoSource) {
    dom.dropzone.setAttribute(
      'aria-label',
      'Demo source: sunset. Click to choose a different image.',
    );
    dom.fileName.textContent = 'demo · sunset';
    const dims =
      demoSource.width && demoSource.height
        ? `${fmt.number(demoSource.width)} × ${fmt.number(demoSource.height)}`
        : 'bundled demo';
    dom.fileMeta.textContent = `${dims} · demo source`;
    dzReplace.textContent = 'demo source';
    return;
  }

  dom.dropzone.setAttribute(
    'aria-label',
    `Selected image ${fileSource.file.name || 'image'}. Click to replace.`,
  );
  dom.fileName.textContent = fileSource.file.name || 'image';
  const size = fmt.bytes(fileSource.file.size);
  dom.fileMeta.textContent =
    fileSource.width && fileSource.height
      ? `${fmt.number(fileSource.width)} × ${fmt.number(fileSource.height)} · ${size}`
      : `${size} · reading dimensions…`;
  dzReplace.textContent = 'Click to replace';
}

function clearOutput() {
  state.pendingOps.length = 0;
  state.frameScheduled = false;
  state.outputResetForRun = false;
  clearUnderlay();
  clearCompleteFlash();
  state.code = '';
  state.codeChars = 0;
  state.codeTruncated = false;
  state.finalSvg = '';
  state.libraryId = '';
  state.invalid = false;
  state.validated = false;
  state.viewBox = '';
  state.warnings = [];
  state.activePhase = '';
  state.lastSeq = 0;
  state.serverNodes = 0;
  state.stats = { tokens: 0, tps: 0, bytes: 0, ttft: null, elements: 0 };
  state.jobId = '';
  state.jobShort = '';

  resetCodePane();
  resetStatsUI();
  resetTimeline();
  renderWarnings();
  prepareFreshCanvas();

  syncEmptyState();
  dom.stage.classList.remove('is-running', 'is-complete');
  dom.stage.setAttribute('aria-busy', 'false');
  dom.paper.classList.remove('is-streaming');
  dom.tracingTag.hidden = true;
  setPhase('Idle');
  dom.elapsedLabel.textContent = '0:00.0';
  dom.jobIdLabel.textContent = 'no job yet';
  setProgress(0);
  dom.statBackend.textContent = 'backend · —';
  updateCanvasMeta();
  updateControls();
}

function selectFile(file) {
  if (!file) return;
  if (state.running) {
    toast('warn', 'Cancel the current trace before changing the image.');
    return;
  }
  const type = String(file.type || '').toLowerCase();
  const name = String(file.name || '');
  const imageByName = /\.(png|jpe?g|webp|gif|bmp|tiff?|heic|heif|avif)$/i.test(name);
  if (!type.startsWith('image/') && !imageByName) {
    toast('error', 'That file is not an image. Choose PNG, JPG, HEIC, WebP, GIF, BMP, TIFF, or AVIF.');
    return;
  }
  if (file.size > MAX_UPLOAD_BYTES) {
    toast('error', `That image is ${fmt.bytes(file.size)}. The upload limit is ${fmt.bytes(MAX_UPLOAD_BYTES)}.`);
    return;
  }

  releaseImage();
  state.demoPreview = null;
  const url = URL.createObjectURL(file);
  state.image = { file, url, width: 0, height: 0 };
  state.errorActive = false;
  clearOutput();
  updateFileUI();
  showUnderlay(url);
  renderStatus();
  updateControls();
}

function clearSelectedFile() {
  if (state.running) {
    toast('warn', 'Cancel the current trace before clearing the image.');
    return;
  }
  releaseImage();
  state.demoPreview = null;
  dom.fileInput.value = '';
  updateFileUI();
  clearOutput();
  state.errorActive = false;
  renderStatus();
  updateControls();
}

/* ------------------------------------------------------------------ */
/* Canvas lifecycle                                                    */
/* ------------------------------------------------------------------ */

function prepareFreshCanvas() {
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('xmlns', NS);
  svg.setAttribute('id', 'liveSvg');
  svg.setAttribute('class', 'live-svg');
  svg.setAttribute('viewBox', '0 0 2048 2048');
  svg.setAttribute('preserveAspectRatio', 'xMidYMid meet');
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', 'Live SVG trace');
  dom.liveSvg.replaceWith(svg);
  dom.liveSvg = svg;
  live = createLiveSvg(svg);
}

function swapStageRoot(importedRoot) {
  if (!importedRoot.getAttribute('id')) importedRoot.setAttribute('id', 'liveSvg');
  const existingClass = (importedRoot.getAttribute('class') || '').trim();
  const classes = existingClass ? existingClass.split(/\s+/) : [];
  if (classes.length && !classes.includes('live-svg')) classes.push('live-svg');
  importedRoot.setAttribute('class', classes.length ? classes.join(' ') : 'live-svg');
  importedRoot.setAttribute('role', 'img');
  importedRoot.setAttribute('aria-label', 'SVG trace');
  if (!importedRoot.getAttribute('xmlns')) {
    importedRoot.setAttribute('xmlns', NS);
  }
  if (!importedRoot.getAttribute('preserveAspectRatio')) {
    importedRoot.setAttribute('preserveAspectRatio', 'xMidYMid meet');
  }
  dom.liveSvg.replaceWith(importedRoot);
  dom.liveSvg = importedRoot;
  live = createLiveSvg(importedRoot);
  state.viewBox = importedRoot.getAttribute('viewBox') || '';
}

function countElements(root) {
  try {
    return root.querySelectorAll('*').length;
  } catch {
    return 0;
  }
}

function parseSvgText(text) {
  if (typeof text !== 'string' || !text.trim()) {
    throw new Error('The SVG is empty.');
  }
  const doc = new DOMParser().parseFromString(text, 'image/svg+xml');
  const parseError =
    doc.getElementsByTagName('parsererror')[0] || doc.querySelector('parsererror');
  if (parseError) throw new Error('The SVG could not be parsed.');
  const root = doc.documentElement;
  if (!root || String(root.localName || '').toLowerCase() !== 'svg') {
    throw new Error('That file is not an SVG document.');
  }
  return document.importNode(root, true);
}

function serializeStage() {
  try {
    return new XMLSerializer().serializeToString(dom.liveSvg);
  } catch {
    return '';
  }
}

/* ------------------------------------------------------------------ */
/* Stats, code pane, timeline                                          */
/* ------------------------------------------------------------------ */

function updateStatsUI() {
  const stats = state.stats;
  dom.statTtft.textContent = fmt.ttft(stats.ttft);
  dom.statTps.textContent =
    stats.tps > 0
      ? stats.tps < 10
        ? stats.tps.toFixed(1)
        : fmt.number(Math.round(stats.tps))
      : '—';
  dom.statTokens.textContent = fmt.number(stats.tokens);
  dom.statNodes.textContent = fmt.number(stats.elements);
  dom.statBytes.textContent = fmt.bytes(stats.bytes);

  dom.tokenLabel.textContent = `${fmt.number(stats.tokens)} tok`;
  dom.tpsLabel.textContent =
    stats.tps > 0 ? `${fmt.number(Math.round(stats.tps))} tok/s` : '— tok/s';
}

function resetStatsUI() {
  updateStatsUI();
}

function setProgress(ratio) {
  const clamped = Math.max(0, Math.min(1, Number.isFinite(ratio) ? ratio : 0));
  dom.progressBar.style.width = `${clamped * 100}%`;
}

function updateCodeMeta() {
  dom.sourceMeta.textContent = state.codeChars
    ? `${fmt.number(state.codeChars)} chars${state.codeTruncated ? ' · capped' : ''}`
    : '0 chars';
  dom.copySourceBtn.disabled = !state.code;
  dom.copyBtn.disabled = !(state.code || state.finalSvg);
}

function resetCodePane() {
  state.code = '';
  state.codeChars = 0;
  state.codeTruncated = false;
  dom.codePane.textContent = '';
  dom.sourceScroll.scrollTop = 0;
  updateCodeMeta();
}

function setCode(text) {
  state.code = String(text || '');
  state.codeChars = state.code.length;
  state.codeTruncated = false;
  if (state.code.length > MAX_CODE_CHARS) {
    state.code = state.code.slice(-MAX_CODE_CHARS);
    state.codeChars = state.code.length;
    state.codeTruncated = true;
  }
  dom.codePane.textContent = state.code;
  dom.sourceScroll.scrollTop = 0;
  updateCodeMeta();
}

function codeIsPinned() {
  const el = dom.sourceScroll;
  return el.scrollHeight - el.scrollTop - el.clientHeight < 30;
}

function appendCode(text) {
  const chunk = typeof text === 'string' ? text : String(text ?? '');
  if (!chunk) return;
  const pinned = codeIsPinned();
  state.code += chunk;

  if (state.code.length > MAX_CODE_CHARS) {
    state.code = state.code.slice(-MAX_CODE_CHARS);
    state.codeChars = state.code.length;
    state.codeTruncated = true;
    dom.codePane.textContent = state.code;
  } else {
    dom.codePane.appendChild(document.createTextNode(chunk));
    state.codeChars = state.code.length;
  }

  updateCodeMeta();
  if (pinned) dom.sourceScroll.scrollTop = dom.sourceScroll.scrollHeight;
}

function resetTimeline() {
  state.activePhase = '';
  state.phaseStartedAt = 0;
  for (const row of timelineRows) {
    row.classList.remove('is-active', 'is-done', 'is-error');
    const time = row.querySelector('.tl-time');
    if (time) time.textContent = '—';
  }
  dom.timelineMeta.textContent = 'idle';
}

function enterPhase(name) {
  const key = String(name || '').toLowerCase();
  if (!PHASE_ORDER.includes(key) || state.activePhase === key) return;
  const now = performance.now();

  if (state.activePhase) {
    const previous = timelineByPhase.get(state.activePhase);
    if (previous) {
      previous.classList.remove('is-active');
      previous.classList.add('is-done');
      const time = previous.querySelector('.tl-time');
      if (time) time.textContent = fmt.duration((now - state.phaseStartedAt) / 1000);
    }
  }

  const row = timelineByPhase.get(key);
  if (row) {
    row.classList.remove('is-done', 'is-error');
    row.classList.add('is-active');
    const time = row.querySelector('.tl-time');
    if (time) time.textContent = '0.00s';
  }

  state.activePhase = key;
  state.phaseStartedAt = now;
  dom.timelineMeta.textContent = key;
  setPhase(PHASE_LABELS[key] || key);

  if (key === 'streaming') {
    if (state.running) {
      dom.paper.classList.add('is-streaming');
      dom.tracingTag.hidden = false;
    }
  } else {
    dom.paper.classList.remove('is-streaming');
    dom.tracingTag.hidden = true;
  }

  if (key === 'validating') setProgress(0.985);
}

function finishTimeline(kind) {
  const now = performance.now();
  if (state.activePhase) {
    const row = timelineByPhase.get(state.activePhase);
    if (row) {
      row.classList.remove('is-active');
      if (kind === 'error') row.classList.add('is-error');
      else row.classList.add('is-done');
      const time = row.querySelector('.tl-time');
      if (time) time.textContent = fmt.duration((now - state.phaseStartedAt) / 1000);
    }
    state.activePhase = '';
  }
  dom.timelineMeta.textContent = kind;
}

function renderWarnings() {
  const warnings = state.warnings;
  dom.warningsSection.hidden = warnings.length === 0;
  dom.warningCount.textContent = String(warnings.length);
  dom.warningList.replaceChildren();
  for (const message of warnings) {
    const li = document.createElement('li');
    li.textContent = message;
    dom.warningList.append(li);
  }
}

function addWarning(message, options = {}) {
  const text = String(message || '').trim();
  if (!text) return;
  if (state.warnings.includes(text)) return;
  state.warnings.push(text);
  renderWarnings();
  if (options.toast !== false) toast('warn', text);
}

/* ------------------------------------------------------------------ */
/* Live op application                                                 */
/* ------------------------------------------------------------------ */

function applyPendingFrame() {
  state.frameScheduled = false;
  if (!state.pendingOps.length) return;
  const batch = state.pendingOps.splice(0, OPS_PER_FRAME);
  try {
    live.applyOps(coalesceGrows(batch));
  } catch {
    // live.applyOps is defensive, but never let a paint error kill the stream.
  }
  updateElementsFromLive();
  state.viewBox = live.viewBox || state.viewBox;
  if (state.pendingOps.length) scheduleOpsFrame();
}

function scheduleOpsFrame() {
  if (state.frameScheduled) return;
  state.frameScheduled = true;
  window.requestAnimationFrame(applyPendingFrame);
}

function enqueueOps(ops) {
  if (!Array.isArray(ops) || !ops.length) return;
  state.pendingOps.push(...ops);
  scheduleOpsFrame();
}

function updateElementsFromLive() {
  state.stats.elements = Math.max(live.nodeCount, state.serverNodes || 0);
  updateStatsUI();
  updateCanvasMeta();
}

function flushPendingNow() {
  while (state.pendingOps.length) {
    const batch = state.pendingOps.splice(0, 500);
    try {
      live.applyOps(coalesceGrows(batch));
    } catch {
      /* keep what painted */
    }
  }
  updateElementsFromLive();
  state.viewBox = live.viewBox || state.viewBox;
}

function markFirstToken() {
  if (state.firstTokenAt || !state.startedAt) return;
  state.firstTokenAt = performance.now();
  state.stats.ttft = Math.max(0, (state.firstTokenAt - state.startedAt) / 1000);
  updateStatsUI();
}

/* ------------------------------------------------------------------ */
/* Clock                                                               */
/* ------------------------------------------------------------------ */

function startClock() {
  stopClock();
  state.ticker = window.setInterval(() => {
    if (!state.running) return;
    const elapsed = (performance.now() - state.startedAt) / 1000;
    state.elapsed = elapsed;
    dom.elapsedLabel.textContent = fmt.clock(elapsed);
    if (state.activePhase) {
      const row = timelineByPhase.get(state.activePhase);
      const time = row && row.querySelector('.tl-time');
      if (time) time.textContent = fmt.duration((performance.now() - state.phaseStartedAt) / 1000);
    }
  }, 100);
}

function stopClock() {
  if (state.ticker !== null) {
    window.clearInterval(state.ticker);
    state.ticker = null;
  }
}

/* ------------------------------------------------------------------ */
/* Run lifecycle                                                       */
/* ------------------------------------------------------------------ */

function startTickerAt() {
  state.startedAt = performance.now();
  state.elapsed = 0;
  dom.elapsedLabel.textContent = '0:00.0';
  startClock();
}

function resetOutputForRun() {
  state.pendingOps.length = 0;
  state.frameScheduled = false;
  state.outputResetForRun = true;
  state.lastSeq = 0;
  state.firstTokenAt = 0;
  state.serverNodes = 0;
  state.viewBox = '';
  state.invalid = false;
  state.validated = false;
  state.finalSvg = '';
  state.libraryId = '';
  state.warnings = [];
  state.activePhase = '';
  state.phaseStartedAt = 0;
  state.stats = { tokens: 0, tps: 0, bytes: 0, ttft: null, elements: 0 };
  state.code = '';
  state.codeChars = 0;
  state.codeTruncated = false;

  resetCodePane();
  resetStatsUI();
  resetTimeline();
  renderWarnings();
  prepareFreshCanvas();

  if (state.demo) {
    if (state.demoSourceUrl) showUnderlay(state.demoSourceUrl);
    else clearUnderlay();
  } else if (state.image) {
    showUnderlay(state.image.url);
  } else {
    clearUnderlay();
  }

  dom.emptyState.hidden = true;
  dom.stage.classList.add('is-running');
  dom.stage.classList.remove('is-complete');
  dom.stage.setAttribute('aria-busy', 'true');
  dom.paper.classList.remove('is-streaming');
  dom.tracingTag.hidden = true;
  setPhase('Queued');
  dom.elapsedLabel.textContent = '0:00.0';
  dom.jobIdLabel.textContent = 'starting…';
  dom.statBackend.textContent = state.demo ? 'DEMO ENGINE' : 'LOCAL ENGINE';
  setProgress(0.012);
  updateCanvasMeta();
  syncEmptyState();
  updateControls();
}

function prettyErrorCode(code) {
  if (!code) return '';
  return String(code).replace(/_/g, ' ');
}

function errorCopy(event) {
  const code = event && event.code ? String(event.code) : '';
  const serverMessage = event && event.message ? String(event.message) : '';
  return serverMessage || ERROR_COPY[code] || 'The trace failed.';
}

function handleJobHttpFailure(res) {
  const status = res.status;
  const isBusy = status === 409;
  state.errorActive = !isBusy;
  state.terminalType = 'failed';
  state.terminal = true;
  const fallback =
    isBusy
      ? 'Another trace is running.'
      : status === 503
        ? 'The MLX model is not loaded. Run `uv run vixel fetch-model`, then restart.'
        : `The trace request failed (HTTP ${status}).`;
  return res
    .json()
    .catch(() => null)
    .then((payload) => {
      let message;
      if (isBusy) {
        message =
          payload && payload.code === 'converting'
            ? 'Converting a model — tracing resumes after'
            : 'Another trace is running.';
      } else if (status === 503) {
        message = 'The MLX model is not loaded. Run `uv run vixel fetch-model`, then restart.';
      } else {
        message = (payload && payload.message) || fallback;
      }
      dom.timelineMeta.textContent = isBusy ? 'busy' : 'failed';
      setPhase(isBusy ? 'Busy' : 'Error');
      toast(isBusy ? 'warn' : 'error', String(message), isBusy ? 'Studio busy' : 'Could not start');
      announce(String(message));
    });
}

async function startJob({ demo = false } = {}) {
  if (state.running) return;
  const gate = currentGate();
  if (gate.blocked) {
    toast('warn', gate.reason);
    return;
  }
  if (!state.online) {
    toast('error', 'Could not reach the studio server. Start it locally, then try again.');
    refreshHealth();
    return;
  }
  if (state.externalBusy) {
    toast('warn', 'Another trace is running. Wait for it to finish.');
    return;
  }
  if (!demo && !state.image) {
    toast('warn', 'Choose an image first, or run the demo.');
    return;
  }
  if (!demo && !state.modelReady) {
    toast('warn', 'The MLX model is not ready. Use the demo, or fetch the model first.');
    return;
  }

  const params = readParams();
  if (!params) return;

  clearCompleteFlash();
  state.running = true;
  state.demo = demo;
  state.errorActive = false;
  state.cancelRequested = false;
  state.cancelNotified = false;
  state.terminal = false;
  state.terminalType = '';
  state.outputResetForRun = false;
  state.pendingOps.length = 0;
  state.frameScheduled = false;
  state.maxTokens = params.max_tokens;
  state.jobId = '';
  state.jobShort = '';
  state.lastSeq = 0;
  startTickerAt();
  setProgress(0.02);

  dom.stage.setAttribute('aria-busy', 'true');
  dom.stage.classList.add('is-running');
  dom.stage.classList.remove('is-complete');
  setPhase('Queued');
  dom.jobIdLabel.textContent = 'starting…';
  dom.canvasMeta.textContent = 'connecting to studio…';
  dom.tracingTag.hidden = true;
  dom.paper.classList.remove('is-streaming');
  syncCanvasDot();
  updateControls();
  renderStatus();
  announce(demo ? 'Starting demo trace.' : 'Starting trace.');

  const controller = new AbortController();
  state.controller = controller;

  if (demo) {
    // Fetch the bundled demo input in parallel with the job. Progressive
    // enhancement: demo tracing works even if this preview is missing.
    prepareDemoVisuals().catch(() => {});
  }

  const form = new FormData();
  if (!demo && state.image) {
    form.append('image', state.image.file, state.image.file.name || 'image.png');
  }
  form.append('temperature', String(params.temperature));
  form.append('max_tokens', String(params.max_tokens));
  if (params.seed !== null) form.append('seed', String(params.seed));
  if (demo) form.append('demo', '1');

  try {
    const res = await fetch('/api/jobs', {
      method: 'POST',
      body: form,
      cache: 'no-store',
      headers: { Accept: 'text/event-stream' },
      signal: controller.signal,
    });

    if (!res.ok) {
      await handleJobHttpFailure(res);
      return;
    }
    if (!res.body) {
      throw new Error('This browser cannot read a streaming response.');
    }

    resetOutputForRun();
    await consumeStream(res);
  } catch (error) {
    if (!state.running) {
      // A cancel timeout may already have finalized the local UI.
    } else if (error && error.name === 'AbortError') {
      if (state.cancelRequested) handleLocalCancel();
      else failStream('The trace was interrupted.');
    } else if (error instanceof TypeError) {
      failStream('Lost the connection to the studio server.');
    } else {
      failStream(error && error.message ? error.message : 'The trace failed.');
    }
  } finally {
    finalizeRun();
    if (state.terminalType === 'failed' || state.terminalType === 'error') {
      window.setTimeout(refreshHealth, 80);
    }
  }
}

async function consumeStream(res) {
  const reader = res.body.getReader();
  state.reader = reader;
  const decoder = new TextDecoder();
  let buffer = '';

  try {
    while (state.running) {
      const { value, done } = await reader.read();
      if (done) break;
      const text = decoder.decode(value, { stream: true });
      if (!text) continue;
      const parsed = parseSse(buffer, text);
      buffer = parsed.rest;
      for (const event of parsed.events) {
        handleEvent(event);
        if (state.terminal) break;
      }
      if (state.terminal) break;
    }

    if (state.running && !state.terminal) {
      const tail = decoder.decode();
      if (tail) {
        const parsed = parseSse(buffer, tail);
        buffer = parsed.rest;
        for (const event of parsed.events) {
          handleEvent(event);
          if (state.terminal) break;
        }
      }
      if (!state.terminal && buffer.trim()) {
        // Flush a final frame that arrived without its blank line.
        const parsed = parseSse(buffer, '\n\n');
        for (const event of parsed.events) {
          handleEvent(event);
          if (state.terminal) break;
        }
      }
      if (!state.terminal) {
        failStream('The trace stream ended before it completed.');
      }
    }
  } finally {
    state.reader = null;
    try {
      await reader.cancel();
    } catch {
      /* reader already closed */
    }
  }
}

function handleEvent(event) {
  if (!event || typeof event !== 'object') return;
  if (!state.running) return;

  if (typeof event.seq === 'number' && Number.isFinite(event.seq)) {
    if (event.seq <= state.lastSeq) return;
    state.lastSeq = event.seq;
  }

  if (event.job && !state.jobId) {
    state.jobId = String(event.job);
    state.jobShort = state.jobId.slice(0, 8);
    dom.jobIdLabel.textContent = state.jobShort;
  }

  switch (event.t) {
    case 'job': {
      if (event.backend) state.backend = String(event.backend);
      dom.statBackend.textContent = backendLabelFromName(state.backend);
      if (!state.jobId && event.job) {
        state.jobId = String(event.job);
        state.jobShort = state.jobId.slice(0, 8);
        dom.jobIdLabel.textContent = state.jobShort;
      }
      break;
    }

    case 'state': {
      enterPhase(event.state);
      break;
    }

    case 'ops': {
      if (Array.isArray(event.ops) && event.ops.length) {
        markFirstToken();
        enqueueOps(event.ops);
        updateCanvasMeta();
      }
      break;
    }

    case 'progress': {
      const tokens = num(event.tokens, state.stats.tokens);
      const elapsed = num(event.elapsed, state.elapsed);
      const tps = num(event.tps, elapsed > 0 ? tokens / elapsed : 0);
      const nodes = num(event.nodes, state.stats.elements);
      const bytes = num(event.bytes, state.stats.bytes);
      if (tokens > 0) markFirstToken();
      state.stats.tokens = Math.max(state.stats.tokens, tokens);
      state.stats.tps = tps > 0 ? tps : state.stats.tps;
      state.stats.bytes = bytes > 0 ? bytes : state.stats.bytes;
      state.serverNodes = nodes;
      state.stats.elements = Math.max(state.stats.elements, live.nodeCount, nodes);
      state.elapsed = elapsed;
      state.viewBox = live.viewBox || state.viewBox;
      updateStatsUI();
      if (state.activePhase !== 'validating') {
        setProgress(tokens / Math.max(1, state.maxTokens));
      }
      updateCanvasMeta();
      break;
    }

    case 'code': {
      if (typeof event.text === 'string' && event.text) {
        markFirstToken();
        appendCode(event.text);
        if (event.text.includes('<svg')) dom.statBackend.textContent = backendLabelFromName(state.backend);
      }
      break;
    }

    case 'warning': {
      addWarning(event.message);
      break;
    }

    case 'done': {
      handleDone(event);
      break;
    }

    case 'error': {
      if (String(event.code || '') === 'cancelled') {
        handleCancelled({ elapsed: state.elapsed });
      } else {
        handleErrorEvent(event);
      }
      break;
    }

    case 'cancelled': {
      handleCancelled(event);
      break;
    }

    default:
      break; // forward-compatible: unknown event types are ignored
  }
}

function handleDone(event) {
  if (state.terminal) return;
  state.terminal = true;
  state.terminalType = 'done';
  state.errorActive = false;

  const stats = event.stats && typeof event.stats === 'object' ? event.stats : {};
  state.stats.tokens = num(stats.tokens, state.stats.tokens);
  state.stats.tps = num(stats.tps, state.stats.tps);
  state.stats.bytes = num(stats.bytes, state.stats.bytes);
  state.stats.ttft =
    stats.ttft !== undefined && stats.ttft !== null
      ? num(stats.ttft, state.stats.ttft)
      : state.stats.ttft;
  state.stats.elements = num(stats.nodes, state.stats.elements);
  state.elapsed = num(stats.elapsed, state.elapsed);

  const svgText = typeof event.svg === 'string' ? event.svg : '';
  let authoritativePainted = false;
  if (svgText) {
    try {
      const root = parseSvgText(svgText);
      swapStageRoot(root);
      state.finalSvg = svgText;
      state.stats.elements = countElements(root);
      state.invalid = event.valid === false;
      state.validated = event.valid !== false;
      authoritativePainted = true;
      if (!state.code) setCode(svgText);
    } catch {
      state.finalSvg = svgText;
      state.invalid = true;
      state.validated = false;
      addWarning('The final SVG could not be parsed. Kept the streamed tree.', { toast: false });
    }
  } else {
    const serialized = serializeStage();
    state.finalSvg = serialized;
    state.invalid = event.valid === false;
    state.validated = event.valid !== false;
    authoritativePainted = Boolean(serialized);
    if (!serialized) addWarning('The server finished without an SVG document.', { toast: false });
  }

  if (state.libraryId === '' && event.library_id) state.libraryId = String(event.library_id);

  if (Array.isArray(event.warnings)) {
    for (const warning of event.warnings) addWarning(warning, { toast: false });
  }
  if (event.valid === false) {
    addWarning('The finished SVG is marked invalid. It is shown exactly as returned.', { toast: false });
  }

  // Any queued paint is superseded by the authoritative document.
  state.pendingOps.length = 0;
  state.frameScheduled = false;

  if (authoritativePainted) fadeOutUnderlay();
  flashComplete();

  finishTimeline('done');
  setPhase('Complete');
  dom.elapsedLabel.textContent = fmt.clock(state.elapsed || 0);
  dom.jobIdLabel.textContent = state.jobShort || 'complete';
  dom.stage.classList.remove('is-running');
  dom.stage.classList.add('is-complete');
  dom.paper.classList.remove('is-streaming');
  dom.tracingTag.hidden = true;
  setProgress(1);
  updateStatsUI();
  updateCanvasMeta();
  syncEmptyState();
  dom.emptyState.hidden = true;
  updateControls();

  if (state.invalid) {
    toast('warn', 'Trace finished, but the SVG failed validation. The returned document is on the canvas.');
    announce('Trace finished with an invalid SVG.');
  } else {
    toast(
      'success',
      `Trace complete — ${fmt.duration(state.elapsed)} · ${fmt.number(state.stats.tokens)} tokens.`,
    );
    announce('Trace complete.');
  }

  if (state.libraryOpen) refreshLibrary({ silent: true });
}

function handleErrorEvent(event) {
  if (state.terminal) return;
  const message = errorCopy(event);
  state.terminal = true;
  state.terminalType = 'error';
  state.errorActive = true;

  finishTimeline('error');
  setPhase('Error');
  dom.timelineMeta.textContent = 'failed';
  dom.paper.classList.remove('is-streaming');
  dom.tracingTag.hidden = true;
  dom.stage.classList.remove('is-complete');
  addWarning(message, { toast: false });
  toast('error', message, prettyErrorCode(event.code) ? `Error · ${prettyErrorCode(event.code)}` : 'Trace failed');
  announce(`Trace failed: ${message}`);
  updateCanvasMeta();
  syncEmptyState();
}

function handleCancelled(event) {
  if (state.terminal) return;
  state.terminal = true;
  state.terminalType = 'cancelled';
  state.errorActive = false;
  state.elapsed = num(event && event.elapsed, state.elapsed);

  finishTimeline('cancelled');
  setPhase('Cancelled');
  dom.timelineMeta.textContent = 'cancelled';
  dom.paper.classList.remove('is-streaming');
  dom.tracingTag.hidden = true;
  dom.stage.classList.remove('is-complete');
  dom.elapsedLabel.textContent = fmt.clock(state.elapsed || 0);
  updateCanvasMeta();
  syncEmptyState();
  notifyCancelled();
  announce('Trace cancelled. The last painted frame is kept.');
}

function handleLocalCancel() {
  if (!state.running) return;
  if (state.terminalType === 'cancelled') {
    finalizeRun();
    return;
  }
  state.terminal = true;
  state.terminalType = 'cancelled';
  state.errorActive = false;
  finishTimeline('cancelled');
  setPhase('Cancelled');
  dom.timelineMeta.textContent = 'cancelled';
  dom.paper.classList.remove('is-streaming');
  dom.tracingTag.hidden = true;
  dom.stage.classList.remove('is-complete');
  updateCanvasMeta();
  syncEmptyState();
  notifyCancelled();
  announce('Trace cancelled. The last painted frame is kept.');
  finalizeRun();
}

function notifyCancelled() {
  if (state.cancelNotified) return;
  state.cancelNotified = true;
  toast('info', state.stats.elements > 0 || state.finalSvg
    ? 'Trace cancelled — the last painted frame is kept.'
    : 'Trace cancelled.');
}

function failStream(message) {
  if (!state.running) return;
  if (state.terminal) return;
  state.terminal = true;
  state.terminalType = 'error';
  state.errorActive = true;

  const text = String(message || 'The trace failed.');
  finishTimeline('error');
  setPhase('Error');
  dom.paper.classList.remove('is-streaming');
  dom.tracingTag.hidden = true;
  dom.stage.classList.remove('is-complete');
  addWarning(text, { toast: false });
  toast('error', text, 'Trace failed');
  announce(`Trace failed: ${text}`);
  updateCanvasMeta();
  syncEmptyState();
}

function finalizeRun() {
  if (!state.running) return;
  const type = state.terminalType || 'error';

  if (type !== 'done' && state.outputResetForRun) {
    flushPendingNow();
  }

  state.running = false;
  stopClock();

  const reader = state.reader;
  state.reader = null;
  if (reader) {
    try {
      reader.cancel().catch(() => {});
    } catch {
      /* already closed */
    }
  }
  state.controller = null;
  state.cancelRequested = false;
  state.cancelNotified = false;

  dom.stage.classList.remove('is-running');
  dom.stage.setAttribute('aria-busy', 'false');
  dom.paper.classList.remove('is-streaming');
  dom.tracingTag.hidden = true;
  dom.cancelBtn.hidden = true;
  dom.cancelBtn.disabled = false;
  dom.cancelLabel.textContent = 'Cancel trace';
  dom.stage.classList.toggle('is-complete', type === 'done');

  if (type === 'done') {
    dom.canvasDot.dataset.state = state.invalid ? 'warn' : 'live';
  } else if (type === 'error' || type === 'failed') {
    dom.canvasDot.dataset.state = 'warn';
  } else if (type === 'cancelled') {
    if (!state.finalSvg) setPhase('Cancelled');
  } else {
    dom.canvasDot.dataset.state = 'warn';
  }

  if (type !== 'done') {
    if (state.image && state.image.url) showUnderlay(state.image.url);
    else if (state.demo && state.demoSourceUrl && state.outputResetForRun) {
      showUnderlay(state.demoSourceUrl);
    }
  }

  updateStatsUI();
  updateCanvasMeta();
  syncEmptyState();
  updateControls();
  renderStatus();
  state.outputResetForRun = false;
}

/* ------------------------------------------------------------------ */
/* Cancel                                                              */
/* ------------------------------------------------------------------ */

function cancelJob() {
  if (!state.running || state.cancelRequested) return;
  state.cancelRequested = true;
  updateControls();

  const id = state.jobId;
  if (id) {
    fetch(`/api/jobs/${encodeURIComponent(id)}/cancel`, {
      method: 'POST',
      cache: 'no-store',
      headers: { Accept: 'application/json' },
    }).catch(() => {});
  }

  try {
    if (state.controller) state.controller.abort();
  } catch {
    /* ignore */
  }

  // AbortController normally rejects the reader at once. Keep a fallback so
  // Cancel never leaves the UI stuck if a browser keeps the body open.
  window.setTimeout(() => {
    if (state.running && state.cancelRequested) handleLocalCancel();
  }, 700);
}

/* ------------------------------------------------------------------ */
/* Models dialog                                                       */
/* ------------------------------------------------------------------ */

function setModelsStatus(text, kind = '') {
  state.models.status = String(text || '');
  if (!dom.modelsStatus) return;
  dom.modelsStatus.textContent = state.models.status;
  dom.modelsStatus.hidden = !state.models.status;
  if (kind) dom.modelsStatus.dataset.kind = kind;
  else delete dom.modelsStatus.dataset.kind;
}

function mountToastsInDialog() {
  if (!dom.toasts || !dom.modelsDialog || dom.toasts.parentElement === dom.modelsDialog) return;
  // A modal <dialog> lives in the top layer, above normal z-index stacking.
  // Move the live-region stack inside it so conversion toasts stay visible.
  dom.modelsDialog.append(dom.toasts);
}

function unmountToastsFromDialog() {
  if (!dom.toasts || !dom.modelsDialog || dom.toasts.parentElement !== dom.modelsDialog) return;
  const parent = dom.modelsDialog.parentNode;
  if (parent) parent.insertBefore(dom.toasts, dom.modelsDialog);
}

function openModels() {
  if (!dom.modelsDialog || state.models.open) return;
  if (state.libraryOpen) setLibraryOpen(false);
  closeDrawers();
  state.models.open = true;
  mountToastsInDialog();
  dom.modelsBtn.setAttribute('aria-expanded', 'true');
  setModelsStatus('');
  try {
    if (typeof dom.modelsDialog.showModal === 'function') dom.modelsDialog.showModal();
    else dom.modelsDialog.setAttribute('open', '');
  } catch {
    // Very old browsers can define showModal and still refuse. Fall back to
    // the `open` attribute; Escape is handled by the dialog keydown listener.
    dom.modelsDialog.setAttribute('open', '');
  }
  startModelsPoll();
  refreshModels();
  announce('Models dialog opened.');
}

function closeModels() {
  if (!dom.modelsDialog || !state.models.open) return;
  state.models.open = false;
  dom.modelsBtn.setAttribute('aria-expanded', 'false');
  stopModelsPoll();
  try {
    if (typeof dom.modelsDialog.close === 'function' && dom.modelsDialog.open) {
      dom.modelsDialog.close();
    } else {
      dom.modelsDialog.removeAttribute('open');
    }
  } catch {
    dom.modelsDialog.removeAttribute('open');
  }
  unmountToastsFromDialog();
  dom.modelsBtn.focus();
}

function startModelsPoll() {
  stopModelsPoll();
  state.models.pollTimer = window.setInterval(() => {
    if (!state.models.open) return;
    if (localConversionRunning()) return;
    refreshModels({ silent: true });
  }, MODELS_POLL_MS);
}

function stopModelsPoll() {
  if (state.models.pollTimer !== null) {
    window.clearInterval(state.models.pollTimer);
    state.models.pollTimer = null;
  }
}

function selectedDtype() {
  const checked = dom.modelsDtypeInputs.find((input) => input.checked);
  return checked && checked.value === 'float16' ? 'float16' : 'bfloat16';
}

async function refreshModels({ silent = false } = {}) {
  if (!state.models.open && !silent) return;
  if (state.models.loading) return;
  state.models.loading = true;
  if (!silent && dom.modelsMeta) dom.modelsMeta.textContent = 'loading…';
  try {
    const res = await fetch('/api/models', {
      method: 'GET',
      cache: 'no-store',
      headers: { Accept: 'application/json' },
    });
    if (!res.ok) throw new Error(`models ${res.status}`);
    const payload = await res.json();
    const safe =
      payload && typeof payload === 'object'
        ? payload
        : { items: [], active: '', converting: null };
    const signature = JSON.stringify(safe);
    const changed = signature !== state.models.signature;
    state.models.payload = safe;
    state.models.signature = signature;
    state.models.error = '';
    if (!safe.converting && !localConversionRunning() && state.models.cancelRequested) {
      state.models.cancelRequested = false;
      if (state.models.status === 'Cancelling conversion…') setModelsStatus('');
    }
    if (changed) renderModels();
    else {
      syncModelsMeta();
      syncModelsControls();
    }
  } catch {
    state.models.error = state.online
      ? 'Could not load the model list.'
      : 'The studio server is unreachable.';
    if (state.models.open) {
      if (dom.modelsMeta) dom.modelsMeta.textContent = 'unavailable';
      if (dom.modelsEmpty) {
        dom.modelsEmpty.hidden = false;
        dom.modelsEmpty.textContent = state.models.error;
      }
      if (dom.modelsList) renderModelList(dom.modelsList, { items: [] }, {});
    }
    if (!silent) toast('error', 'The model list could not be loaded.');
  } finally {
    state.models.loading = false;
    syncModelsControls();
    syncConversionPanel();
    updateControls();
  }
}

function syncModelsMeta() {
  const payload = state.models.payload || { items: [], active: '', converting: null };
  const items = Array.isArray(payload.items) ? payload.items : [];
  const active = items.find((item) => item && (item.active === true || item.id === payload.active));
  const activeLabel = active ? modelName(active) : payload.active ? String(payload.active) : '—';
  if (dom.modelsMeta) {
    dom.modelsMeta.textContent = items.length
      ? `${items.length} checkpoint${items.length === 1 ? '' : 's'} · active ${activeLabel}`
      : 'empty';
  }
  if (dom.modelsEmpty) {
    dom.modelsEmpty.hidden = items.length > 0 || Boolean(state.models.error);
    if (items.length === 0 && !state.models.error) {
      dom.modelsEmpty.textContent = 'No checkpoints found. Convert the official checkpoint below.';
    }
  }
}

function cleanupSnapshot() {
  const cleanup = state.models.payload && state.models.payload.cleanup;
  return cleanup && typeof cleanup === 'object' ? cleanup : null;
}

function renderCleanup() {
  if (!dom.cleanupBtn) return;
  const cleanup = cleanupSnapshot();
  const busy = modelsBusy() || localConversionRunning() || !state.online;
  const orphanBytes = cleanup ? Number(cleanup.total_bytes) || 0 : 0;
  const downloadBytes = cleanup ? Number(cleanup.download_bytes) || 0 : 0;
  const includeDownloads = Boolean(dom.cleanupDownloads && dom.cleanupDownloads.checked);
  const bytes = orphanBytes + (includeDownloads ? downloadBytes : 0);
  const stale = cleanup ? Number(cleanup.stale_runs) || 0 : 0;
  const orphans = cleanup && Array.isArray(cleanup.orphan_models)
    ? cleanup.orphan_models.length
    : 0;

  if (dom.cleanupSize) {
    dom.cleanupSize.textContent = bytes > 0 ? fmt.bytes(bytes) : 'clean';
  }
  if (dom.cleanupCopy) {
    if (!cleanup) {
      dom.cleanupCopy.textContent = 'Open a running studio to inspect leftover conversion files.';
    } else if (cleanup.conversion_active) {
      dom.cleanupCopy.textContent =
        'A conversion is running. Leftovers are removed automatically when it ends.';
    } else if (orphanBytes > 0) {
      dom.cleanupCopy.textContent =
        `${stale} abandoned run${stale === 1 ? '' : 's'} and ` +
        `${orphans} broken checkpoint${orphans === 1 ? '' : 's'} left on disk. ` +
        'Valid checkpoints are never touched.';
    } else if (downloadBytes > 0 && includeDownloads) {
      dom.cleanupCopy.textContent =
        'Only the cached download is selected. Valid checkpoints stay installed.';
    } else {
      dom.cleanupCopy.textContent =
        'No abandoned conversion files or broken checkpoints. The cached download is optional.';
    }
  }
  if (dom.cleanupDownloads) {
    dom.cleanupDownloads.disabled = busy || downloadBytes <= 0;
    dom.cleanupDownloads.parentElement.title =
      downloadBytes > 0
        ? `Cached download: ${fmt.bytes(downloadBytes)}`
        : 'Nothing cached';
  }
  dom.cleanupBtn.disabled = busy || bytes <= 0;
  dom.cleanupBtn.textContent = bytes > 0 ? `Clean up ${fmt.bytes(bytes)}` : 'Clean up';
  if (dom.cleanupHint) {
    dom.cleanupHint.textContent = busy
      ? 'Unavailable while the studio is busy'
      : 'Keeps every valid checkpoint';
  }
}

async function runCleanup() {
  const includeDownloads = Boolean(dom.cleanupDownloads && dom.cleanupDownloads.checked);
  const ok = await askConfirm({
    kicker: 'Clean up',
    title: 'Remove leftover files?',
    copy: includeDownloads
      ? 'This removes abandoned conversion output, the converter working copy, broken checkpoint directories, and the cached download. Valid checkpoints are kept; the next conversion re-downloads.'
      : 'This removes abandoned conversion output, the converter working copy, and broken checkpoint directories. Valid checkpoints are kept.',
    confirm: 'Clean up',
  });
  if (!ok) return;
  if (dom.cleanupBtn) dom.cleanupBtn.disabled = true;
  try {
    const res = await fetch('/api/models/cleanup', {
      method: 'POST',
      cache: 'no-store',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ include_downloads: includeDownloads }),
    });
    if (!res.ok) throw new Error(`cleanup ${res.status}`);
    const data = await res.json();
    const freed = Number(data && data.freed_bytes) || 0;
    toast('success', `Freed ${fmt.bytes(freed)}.`, 'Cleanup complete');
    await refreshModels({ silent: true });
  } catch {
    toast('error', 'Leftover files could not be cleaned up.');
  } finally {
    renderCleanup();
  }
}

function renderModels() {
  const payload = state.models.payload || { items: [], active: '', converting: null };
  renderModelList(dom.modelsList, payload, {
    busy: modelsBusy(),
    selecting: state.models.selecting,
    onUse: (id) => selectModel(id),
  });
  syncModelsMeta();
  syncModelsControls();
  syncConversionPanel();
  renderCleanup();
}

function syncModelsControls() {
  if (!dom.convertBtn) return;
  const busy = modelsBusy();
  const running = localConversionRunning();
  const selecting = Boolean(state.models.selecting);
  const offline = !state.online;
  const blocked = busy || running || selecting || offline;

  dom.convertBtn.disabled = blocked;
  dom.convertBtn.textContent = running ? 'Converting…' : 'Convert';
  dom.convertBtn.title = running
    ? 'A conversion is already running'
    : offline
      ? 'Start the studio server to convert'
      : blocked
        ? 'Wait for the current job to finish'
        : 'Download and convert the official checkpoint';
  dom.convertHint.textContent = running
    ? 'Generation pauses while converting'
    : 'Adds a local model · does not switch it';

  for (const input of dom.modelsDtypeInputs) {
    input.disabled = busy || running || selecting || offline;
  }

  dom.convertCancelBtn.disabled = !running || state.models.cancelRequested;
  dom.convertUseBtn.disabled = busy || selecting || offline;

  if (dom.modelsList) {
    for (const button of dom.modelsList.querySelectorAll('.model-use')) {
      const id = button.dataset.modelId || '';
      button.disabled = offline || busy || selecting || button.dataset.invalid === 'true';
      button.textContent = selecting && selecting === id ? 'Loading…' : 'Use';
    }
  }
}

function conversionElapsedSeconds() {
  const observed = state.models.payload && state.models.payload.converting;
  if (observed) {
    const started = Number(observed.started);
    if (Number.isFinite(started) && started > 0) {
      // The contract shows epoch seconds; accept epoch milliseconds too.
      const startedSeconds = started > 1e12 ? started / 1000 : started;
      const now = Date.now() / 1000;
      if (now >= startedSeconds) return now - startedSeconds;
    }
  }
  if (state.models.startedAt) {
    return Math.max(0, (performance.now() - state.models.startedAt) / 1000);
  }
  return 0;
}

function ensureConversionTicker() {
  if (state.models.ticker !== null) return;
  state.models.ticker = window.setInterval(() => {
    const observed = state.models.payload && state.models.payload.converting;
    if (!localConversionRunning() && !observed) {
      stopConversionTicker();
      dom.convertElapsed.textContent = fmt.clock(conversionElapsedSeconds());
      return;
    }
    dom.convertElapsed.textContent = fmt.clock(conversionElapsedSeconds());
  }, 120);
}

function stopConversionTicker() {
  if (state.models.ticker !== null) {
    window.clearInterval(state.models.ticker);
    state.models.ticker = null;
  }
}

function renderPhaseSteps(currentIndex, status) {
  for (let i = 0; i < dom.phaseSteps.length; i += 1) {
    const step = dom.phaseSteps[i];
    step.classList.remove('is-active', 'is-done', 'is-error', 'is-cancelled');
    const stateName = conversionStepState(i, currentIndex, status);
    if (stateName !== 'pending') step.classList.add(`is-${stateName}`);
    if (stateName === 'active') step.setAttribute('aria-current', 'step');
    else step.removeAttribute('aria-current');
  }
}

function syncConversionPanel() {
  if (!dom.convertProgress) return;
  const conv = state.models.conversion;
  const observed = state.models.payload && state.models.payload.converting
    ? state.models.payload.converting
    : null;
  const external = Boolean(observed) && conv.status !== 'running';
  const show =
    localConversionRunning() ||
    conv.status === 'done' ||
    conv.status === 'error' ||
    conv.status === 'cancelled' ||
    external;

  dom.convertProgress.hidden = !show;
  if (!show) {
    dom.convertError.hidden = true;
    dom.convertUseBtn.hidden = true;
    return;
  }

  const phase = external ? observed.phase : conv.phase;
  const status = external ? 'running' : conv.status;
  renderPhaseSteps(conversionPhaseIndex(phase), status);
  dom.convertElapsed.textContent = fmt.clock(conversionElapsedSeconds());

  if (external) {
    const externalId = String(observed.id || observed.dtype || 'conversion');
    if (state.models.externalSeenId !== externalId) {
      state.models.externalSeenId = externalId;
      state.models.logChars = 0;
      dom.convertTerminal.textContent =
        'This conversion was started outside this dialog. Live logs appear only for conversions started here.\n';
    }
    dom.convertState.textContent = `Conversion in progress — ${conversionPhaseLabel(observed.phase)}.`;
    dom.convertCancelBtn.hidden = false;
    dom.convertCancelBtn.disabled = state.models.cancelRequested;
    dom.convertCancelBtn.textContent = state.models.cancelRequested ? 'Cancelling…' : 'Cancel';
    dom.convertUseBtn.hidden = true;
    dom.convertError.hidden = true;
    ensureConversionTicker();
    return;
  }

  if (conv.status === 'running') {
    dom.convertState.textContent = conv.dtype
      ? `${conv.dtype === 'float16' ? 'fp16' : 'bf16'} · ${conversionPhaseLabel(conv.phase)}`
      : 'Starting conversion…';
    dom.convertCancelBtn.hidden = false;
    dom.convertCancelBtn.disabled = state.models.cancelRequested;
    dom.convertCancelBtn.textContent = state.models.cancelRequested ? 'Cancelling…' : 'Cancel';
    dom.convertUseBtn.hidden = true;
    dom.convertError.hidden = true;
    ensureConversionTicker();
    return;
  }

  stopConversionTicker();
  dom.convertCancelBtn.hidden = true;

  if (conv.status === 'done') {
    const converted = conv.model || {};
    const name = modelName(converted);
    dom.convertState.textContent = `${name} ready — use it when you want.`;
    dom.convertUseBtn.hidden = !conv.model;
    dom.convertUseBtn.disabled = modelsBusy() || Boolean(state.models.selecting);
    dom.convertUseBtn.textContent =
      state.models.selecting && state.models.selecting === String(converted.id || '')
        ? 'Loading…'
        : 'Use model';
    dom.convertError.hidden = true;
  } else if (conv.status === 'error') {
    dom.convertState.textContent = 'Conversion stopped.';
    dom.convertUseBtn.hidden = true;
    dom.convertError.hidden = false;
    dom.convertError.textContent = conversionErrorCopy(conv.error);
  } else if (conv.status === 'cancelled') {
    dom.convertState.textContent = 'Conversion cancelled.';
    dom.convertUseBtn.hidden = true;
    dom.convertError.hidden = true;
  }
}

function appendConversionLog(text) {
  if (!dom.convertTerminal) return;
  let chunk = typeof text === 'string' ? text : String(text ?? '');
  if (!chunk) return;
  if (chunk.length > MAX_CONVERT_LOG_CHARS) chunk = chunk.slice(-MAX_CONVERT_LOG_CHARS);
  const el = dom.convertTerminal;
  const pinned = el.scrollHeight - el.scrollTop - el.clientHeight < 30;

  if (state.models.logChars + chunk.length > MAX_CONVERT_LOG_CHARS) {
    const keep = MAX_CONVERT_LOG_CHARS - chunk.length;
    el.textContent = keep > 0 ? el.textContent.slice(el.textContent.length - keep) : '';
    state.models.logChars = el.textContent.length;
  }
  el.appendChild(document.createTextNode(chunk));
  state.models.logChars += chunk.length;
  if (pinned) el.scrollTop = el.scrollHeight;
}

function resetConversionTerminal() {
  state.models.logChars = 0;
  if (dom.convertTerminal) {
    dom.convertTerminal.textContent = '';
    dom.convertTerminal.scrollTop = 0;
  }
  if (dom.convertError) {
    dom.convertError.hidden = true;
    dom.convertError.textContent = '';
  }
}

function clearObservedConversion() {
  if (state.models.payload && state.models.payload.converting) {
    state.models.payload = { ...state.models.payload, converting: null };
  }
}

function handleConversionDone(conv) {
  clearObservedConversion();
  stopConversionTicker();
  dom.convertElapsed.textContent = fmt.clock(conversionElapsedSeconds());
  const name = modelName(conv.model || {});
  toast('success', `${name} converted. It is not active yet — use it when you want.`, 'Model ready');
  announce(`${name} converted and ready to use.`);
  state.models.signature = '';
  refreshModels({ silent: true });
  refreshHealth();
}

function handleConversionError(conv) {
  clearObservedConversion();
  stopConversionTicker();
  const copy = conversionErrorCopy(conv.error);
  toast('error', copy, 'Conversion failed');
  announce(`Conversion failed: ${copy}`);
  state.models.signature = '';
  refreshModels({ silent: true });
  refreshHealth();
}

function handleConversionCancelled() {
  clearObservedConversion();
  stopConversionTicker();
  toast('info', 'Conversion cancelled. Nothing was switched.');
  announce('Conversion cancelled.');
  state.models.signature = '';
  refreshModels({ silent: true });
  refreshHealth();
}

function failConversion(message) {
  if (state.models.conversion.status !== 'running') return;
  const text = String(message || 'The conversion failed.');
  state.models.conversion = {
    ...state.models.conversion,
    status: 'error',
    error: { code: 'internal', message: text },
  };
  handleConversionError(state.models.conversion);
  syncConversionPanel();
  syncModelsControls();
  updateControls();
}

function finishConversionCancelled() {
  if (state.models.conversion.status !== 'running') return;
  state.models.conversion = { ...state.models.conversion, status: 'cancelled' };
  handleConversionCancelled();
  syncConversionPanel();
  syncModelsControls();
  updateControls();
}

function handleConversionFrame(event) {
  const prev = state.models.conversion;
  const next = applyConversionEvent(prev, event);
  if (next === prev) return;
  state.models.conversion = next;

  if (next.logs.length > prev.logs.length) {
    appendConversionLog(next.logs[next.logs.length - 1]);
  }
  if (next.status !== prev.status) {
    if (next.status === 'done') handleConversionDone(next);
    else if (next.status === 'error') handleConversionError(next);
    else if (next.status === 'cancelled') handleConversionCancelled(next);
  }
  syncConversionPanel();
  syncModelsControls();
  updateControls();
}

async function consumeConversionStream(res) {
  const reader = res.body.getReader();
  state.models.reader = reader;
  const decoder = new TextDecoder();
  let buffer = '';

  try {
    while (state.models.conversion.status === 'running') {
      const { value, done } = await reader.read();
      if (done) break;
      const text = decoder.decode(value, { stream: true });
      if (!text) continue;
      const parsed = parseSse(buffer, text);
      buffer = parsed.rest;
      for (const event of parsed.events) {
        handleConversionFrame(event);
        if (state.models.conversion.status !== 'running') break;
      }
      if (state.models.conversion.status !== 'running') break;
    }

    if (state.models.conversion.status === 'running') {
      const tail = decoder.decode();
      if (tail) {
        const parsed = parseSse(buffer, tail);
        buffer = parsed.rest;
        for (const event of parsed.events) {
          handleConversionFrame(event);
          if (state.models.conversion.status !== 'running') break;
        }
      }
      if (state.models.conversion.status === 'running' && buffer.trim()) {
        const parsed = parseSse(buffer, '\n\n');
        for (const event of parsed.events) {
          handleConversionFrame(event);
          if (state.models.conversion.status !== 'running') break;
        }
      }
      if (state.models.conversion.status === 'running') {
        failConversion('The conversion stream ended before it completed.');
      }
    }
  } finally {
    state.models.reader = null;
    try {
      await reader.cancel();
    } catch {
      /* reader already closed */
    }
  }
}

async function startConversion() {
  if (modelsBusy()) {
    toast('warn', 'Wait for the current job to finish before converting.');
    return;
  }

  const dtype = selectedDtype();
  state.models.dtype = dtype;
  state.models.conversion = {
    ...initialConversionState(),
    status: 'running',
    dtype,
  };
  state.models.startedAt = performance.now();
  state.models.cancelRequested = false;
  state.models.externalSeenId = '';
  resetConversionTerminal();
  dom.convertProgress.hidden = false;
  dom.convertUseBtn.hidden = true;
  dom.convertCancelBtn.hidden = false;
  dom.convertCancelBtn.disabled = false;
  dom.convertCancelBtn.textContent = 'Cancel';
  dom.convertState.textContent = 'Starting conversion…';
  dom.convertElapsed.textContent = '0:00.0';
  setModelsStatus('');
  ensureConversionTicker();
  syncModelsControls();
  syncConversionPanel();
  updateControls();

  const controller = new AbortController();
  state.models.controller = controller;

  try {
    const res = await fetch('/api/models/convert', {
      method: 'POST',
      cache: 'no-store',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
      },
      body: JSON.stringify({ dtype }),
      signal: controller.signal,
    });

    if (!res.ok) {
      const payload = await res.json().catch(() => null);
      failConversion(modelConvertFailureCopy(res.status, payload));
      return;
    }
    if (!res.body) {
      throw new Error('This browser cannot read a streaming response.');
    }

    await consumeConversionStream(res);
  } catch (error) {
    if (state.models.conversion.status !== 'running') return;
    if (error && error.name === 'AbortError') {
      if (state.models.cancelRequested) finishConversionCancelled();
      else failConversion('The conversion was interrupted.');
    } else if (error instanceof TypeError) {
      failConversion('Lost the connection to the studio server.');
    } else {
      failConversion(error && error.message ? error.message : 'The conversion failed.');
    }
  } finally {
    state.models.controller = null;
    state.models.reader = null;
    state.models.cancelRequested = false;
    stopConversionTicker();
    syncModelsControls();
    syncConversionPanel();
    updateControls();
  }
}

function cancelConversion() {
  const external = state.models.payload && state.models.payload.converting;
  if (!localConversionRunning() && !external) return;

  state.models.cancelRequested = true;
  dom.convertCancelBtn.disabled = true;
  dom.convertCancelBtn.textContent = 'Cancelling…';
  setModelsStatus('Cancelling conversion…');

  fetch('/api/models/convert/cancel', {
    method: 'POST',
    cache: 'no-store',
    headers: { Accept: 'application/json' },
  })
    .then(() => {
      window.setTimeout(() => {
        refreshModels({ silent: true });
        refreshHealth();
      }, 500);
    })
    .catch(() => {});

  try {
    if (state.models.controller) state.models.controller.abort();
  } catch {
    /* ignore */
  }

  // Abort usually rejects the reader immediately. Keep a fallback so the
  // dialog never stays stuck if the body is held open by the browser.
  window.setTimeout(() => {
    if (localConversionRunning() && state.models.cancelRequested) finishConversionCancelled();
  }, 900);
}

async function selectModel(id) {
  const modelId = String(id || '');
  if (!modelId || state.models.selecting) return;
  if (state.running || state.externalBusy) {
    toast('warn', 'Wait for the current trace to finish before switching models.');
    return;
  }
  if (observedConversion() || ['switching', 'loading'].includes(healthModelState(state.health))) {
    toast('warn', 'Wait for the current model change to finish.');
    return;
  }

  state.models.selecting = modelId;
  setModelsStatus('Loading model…');
  syncModelsControls();
  syncConversionPanel();
  updateControls();
  announce('Loading model.');

  try {
    const res = await fetch('/api/models/select', {
      method: 'POST',
      cache: 'no-store',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({ id: modelId }),
    });
    const payload = await res.json().catch(() => null);

    if (!res.ok) {
      const message = modelSelectFailureCopy(res.status, payload);
      setModelsStatus(message, 'error');
      toast('error', message, 'Could not switch model');
      announce(`Model switch failed: ${message}`);
      refreshHealth();
      refreshModels({ silent: true });
      return;
    }

    const active =
      payload && payload.active ? String(payload.active) : modelId;
    setModelsStatus(`Active model: ${active}.`);
    toast('success', `Active model is now ${active}.`);
    announce(`Active model ${active}.`);
    await Promise.all([refreshHealth(), refreshModels({ silent: true })]);
  } catch {
    setModelsStatus('Could not reach the studio server.', 'error');
    toast('error', 'Could not reach the studio server.');
  } finally {
    state.models.selecting = '';
    syncModelsControls();
    syncConversionPanel();
    updateControls();
  }
}

/* ------------------------------------------------------------------ */
/* Library                                                             */
/* ------------------------------------------------------------------ */

function setLibraryCount(count) {
  const n = Math.max(0, Math.round(num(count, 0)));
  dom.libraryCount.textContent = fmt.number(n);
  dom.libraryCount.setAttribute('aria-label', `${n} saved trace${n === 1 ? '' : 's'}`);
}

function setLibraryOpen(open) {
  state.libraryOpen = Boolean(open);
  dom.library.hidden = !state.libraryOpen;
  document.body.classList.toggle('library-open', state.libraryOpen);
  dom.libraryBtn.setAttribute('aria-expanded', String(state.libraryOpen));
  if (state.libraryOpen) {
    setInspectorOpen(false);
    setRailOpen(false);
    refreshLibrary();
  }
}

function formatRelativeTime(created) {
  const value = Number(created);
  if (!Number.isFinite(value) || value <= 0) return 'saved';
  const ms = value > 1e12 ? value : value * 1000;
  const seconds = Math.max(0, (Date.now() - ms) / 1000);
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

function renderLibrary() {
  dom.libraryList.replaceChildren();
  const items = state.library;
  dom.libraryEmpty.hidden = items.length > 0;
  dom.libraryEmpty.textContent =
    state.libraryLoading
      ? 'Loading traces…'
      : items.length
        ? ''
        : 'No traces yet. Finished traces land here automatically.';
  dom.librarySub.textContent = items.length
    ? `${fmt.number(items.length)} trace${items.length === 1 ? '' : 's'} · newest first`
    : 'recent traces';

  for (const item of items) {
    const li = document.createElement('li');
    li.className = 'lib-card';
    li.dataset.id = String(item.id || '');

    const open = document.createElement('button');
    open.type = 'button';
    open.className = 'lib-open';
    open.setAttribute('aria-label', `Load trace from ${formatRelativeTime(item.created)}`);

    const thumb = document.createElement('span');
    thumb.className = 'lib-thumb';
    const img = document.createElement('img');
    img.src = `/api/library/${encodeURIComponent(item.id)}/svg`;
    img.alt = '';
    img.loading = 'lazy';
    img.decoding = 'async';
    img.addEventListener('error', () => {
      img.remove();
      thumb.classList.add('is-broken');
    });
    const badge = document.createElement('span');
    badge.className = 'lib-badge';
    const valid = item.valid !== false;
    if (!valid) badge.classList.add('invalid');
    badge.textContent = valid ? 'valid' : 'invalid';
    thumb.append(img, badge);

    const meta = document.createElement('span');
    meta.className = 'lib-meta';
    const time = document.createElement('span');
    time.textContent = formatRelativeTime(item.created);
    const tokens = document.createElement('span');
    tokens.className = 'lib-tokens';
    tokens.textContent = Number.isFinite(Number(item.tokens))
      ? `${fmt.number(item.tokens)} tok`
      : '— tok';
    meta.append(time, tokens);

    open.append(thumb, meta);
    open.addEventListener('click', () => loadLibraryItem(item, open));

    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'lib-delete';
    del.setAttribute('aria-label', 'Delete saved trace');
    del.innerHTML =
      '<svg viewBox="0 0 16 16" width="11" height="11" fill="none" stroke="currentColor" stroke-width="1.4" aria-hidden="true"><path d="M3.5 4.5h9M6.5 4.5V3h3v1.5M5 4.5l.5 8h5l.5-8" stroke-linecap="round" stroke-linejoin="round"></path></svg>';
    del.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      deleteLibraryItem(item);
    });

    li.append(open, del);
    dom.libraryList.append(li);
  }
}

async function refreshLibrary({ silent = false } = {}) {
  if (state.libraryLoading) return;
  state.libraryLoading = true;
  if (!silent) {
    dom.libraryEmpty.hidden = false;
    dom.libraryEmpty.textContent = 'Loading traces…';
    dom.libraryList.replaceChildren();
  }
  try {
    const res = await fetch('/api/library', {
      method: 'GET',
      cache: 'no-store',
      headers: { Accept: 'application/json' },
    });
    if (!res.ok) throw new Error(`library ${res.status}`);
    const payload = await res.json();
    state.library = Array.isArray(payload && payload.items) ? payload.items : [];
    setLibraryCount(state.library.length);
    state.libraryLoading = false;
    renderLibrary();
  } catch {
    state.libraryLoading = false;
    state.library = [];
    dom.libraryList.replaceChildren();
    dom.libraryEmpty.hidden = false;
    dom.libraryEmpty.textContent = state.online
      ? 'Could not load the library.'
      : "Couldn't reach the studio server.";
    dom.librarySub.textContent = 'unavailable';
    if (!silent) toast('error', 'The trace library could not be loaded.');
  }
}

async function loadLibraryItem(item, button) {
  if (state.running) {
    toast('warn', 'Cancel the current trace before loading a saved one.');
    return;
  }
  if (!item || !item.id) return;
  if (button) button.disabled = true;
  try {
    const res = await fetch(`/api/library/${encodeURIComponent(item.id)}/svg`, {
      method: 'GET',
      cache: 'no-store',
    });
    if (!res.ok) throw new Error(`The server returned ${res.status}.`);
    const text = await res.text();
    const root = parseSvgText(text);

    state.pendingOps.length = 0;
    state.frameScheduled = false;
    state.outputResetForRun = false;
    state.running = false;
    state.terminal = false;
    state.terminalType = '';
    state.errorActive = false;
    state.cancelRequested = false;
    state.demo = false;
    state.firstTokenAt = 0;
    state.activePhase = '';
    state.phaseStartedAt = 0;
    state.demoPreview = null;
    clearCompleteFlash();
    fadeOutUnderlay();
    stopClock();
    updateFileUI();
    state.jobId = String(item.id);
    state.jobShort = state.jobId.slice(0, 8);
    state.libraryId = String(item.id);
    state.finalSvg = text;
    state.validated = item.valid !== false;
    state.invalid = item.valid === false;
    state.warnings = [];
    state.serverNodes = countElements(root);
    state.stats = {
      tokens: num(item.tokens, 0),
      tps: 0,
      bytes: new TextEncoder().encode(text).length,
      ttft: null,
      elements: countElements(root),
    };

    swapStageRoot(root);
    setCode(text);
    resetTimeline();
    finishTimeline('done');
    dom.timelineMeta.textContent = 'library';
    setPhase('Library');
    dom.elapsedLabel.textContent = fmt.clock(num(item.duration, 0));
    dom.jobIdLabel.textContent = state.jobShort;
    dom.stage.classList.remove('is-running', 'is-complete');
    dom.stage.setAttribute('aria-busy', 'false');
    dom.paper.classList.remove('is-streaming');
    dom.tracingTag.hidden = true;
    dom.emptyState.hidden = true;
    dom.statBackend.textContent = backendLabelFromName(item.backend);
    setProgress(0);
    renderWarnings();
    updateStatsUI();
    updateCanvasMeta();
    updateControls();
    renderStatus();

    if (state.invalid) {
      addWarning('This saved trace is marked invalid.', { toast: false });
    }
    toast('success', 'Saved trace loaded onto the canvas.');
    announce('Saved trace loaded onto the canvas.');
    if (window.matchMedia('(max-width: 760px)').matches) setLibraryOpen(false);
  } catch (error) {
    toast('error', error && error.message ? error.message : 'Could not load that trace.');
  } finally {
    if (button) button.disabled = false;
  }
}

async function deleteLibraryItem(item) {
  if (!item || !item.id) return;
  const when = formatRelativeTime(item.created);
  const ok = await askConfirm({
    kicker: 'Delete trace',
    title: 'Remove this trace?',
    copy: `This deletes the ${when} trace and its source image from the local library. It cannot be undone.`,
    confirm: 'Delete',
  });
  if (!ok) return;
  try {
    const res = await fetch(`/api/library/${encodeURIComponent(item.id)}`, {
      method: 'DELETE',
      cache: 'no-store',
      headers: { Accept: 'application/json' },
    });
    if (!res.ok) throw new Error(`The server returned ${res.status}.`);
    state.library = state.library.filter((entry) => entry.id !== item.id);
    setLibraryCount(state.library.length);
    renderLibrary();
    toast('success', 'Trace deleted from the library.');
  } catch {
    toast('error', 'That trace could not be deleted.');
  }
}

function askConfirm({ kicker, title, copy, confirm }) {
  if (!dom.confirmDialog) return Promise.resolve(false);
  if (typeof dom.confirmDialog.showModal !== 'function') {
    return Promise.resolve(window.confirm(`${title}\n\n${copy}`));
  }
  if (dom.confirmDialog.open) return Promise.resolve(false);

  dom.confirmKicker.textContent = kicker || 'Delete trace';
  dom.confirmTitle.textContent = title || 'Are you sure?';
  dom.confirmCopy.textContent = copy || '';
  dom.confirmDelete.textContent = confirm || 'Confirm';
  dom.confirmDialog.returnValue = '';

  return new Promise((resolve) => {
    const onClose = () => resolve(dom.confirmDialog.returnValue === 'confirm');
    dom.confirmDialog.addEventListener('close', onClose, { once: true });
    try {
      dom.confirmDialog.showModal();
    } catch {
      resolve(false);
    }
  });
}

/* ------------------------------------------------------------------ */
/* Downloads & copy                                                    */
/* ------------------------------------------------------------------ */

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.rel = 'noopener';
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 2500);
}

function downloadBaseName() {
  const stamp = new Date()
    .toISOString()
    .slice(0, 19)
    .replace(/[:T]/g, '-');
  return `vixel-${state.jobShort || stamp}`;
}

function downloadSvg() {
  if (!state.finalSvg) {
    toast('warn', 'Nothing to download yet. Finish a trace first.');
    return;
  }
  downloadBlob(
    new Blob([state.finalSvg], { type: 'image/svg+xml;charset=utf-8' }),
    `${downloadBaseName()}.svg`,
  );
  toast('success', 'SVG downloaded.');
}

async function downloadPng() {
  if (!state.finalSvg) {
    toast('warn', 'Nothing to export yet. Finish a trace first.');
    return;
  }
  dom.downloadPngBtn.disabled = true;
  dom.downloadPngBtn.setAttribute('aria-busy', 'true');
  let blobUrl = '';
  try {
    const root = parseSvgText(state.finalSvg);
    root.setAttribute('width', '2048');
    root.setAttribute('height', '2048');
    if (!root.getAttribute('xmlns')) root.setAttribute('xmlns', NS);
    const xml = new XMLSerializer().serializeToString(root);
    blobUrl = URL.createObjectURL(new Blob([xml], { type: 'image/svg+xml;charset=utf-8' }));

    const img = new Image();
    await new Promise((resolve, reject) => {
      img.onload = resolve;
      img.onerror = () => reject(new Error('The SVG could not be rasterized.'));
      img.src = blobUrl;
    });

    const canvas = document.createElement('canvas');
    canvas.width = 2048;
    canvas.height = 2048;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas 2D is unavailable in this browser.');
    ctx.fillStyle = '#f4f0e6';
    ctx.fillRect(0, 0, 2048, 2048);
    ctx.drawImage(img, 0, 0, 2048, 2048);

    const pngBlob = await new Promise((resolve, reject) => {
      canvas.toBlob((blob) => {
        if (blob) resolve(blob);
        else reject(new Error('PNG encoding failed.'));
      }, 'image/png');
    });
    downloadBlob(pngBlob, `${downloadBaseName()}.png`);
    toast('success', 'PNG exported at 2048 × 2048 on paper.');
  } catch (error) {
    toast('error', error && error.message ? error.message : 'PNG export failed.');
  } finally {
    if (blobUrl) URL.revokeObjectURL(blobUrl);
    dom.downloadPngBtn.removeAttribute('aria-busy');
    updateControls();
  }
}

async function copyText(text, successMessage) {
  if (!text) {
    toast('warn', 'Nothing to copy yet.');
    return;
  }
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
    } else {
      fallbackCopy(text);
    }
    toast('success', successMessage || 'Copied to clipboard.');
  } catch {
    try {
      fallbackCopy(text);
      toast('success', successMessage || 'Copied to clipboard.');
    } catch {
      toast('error', 'Copy failed — the clipboard is not available.');
    }
  }
}

function fallbackCopy(text) {
  const area = document.createElement('textarea');
  area.value = text;
  area.setAttribute('readonly', '');
  area.style.position = 'fixed';
  area.style.top = '-1000px';
  area.style.opacity = '0';
  document.body.append(area);
  area.select();
  const ok = document.execCommand && document.execCommand('copy');
  area.remove();
  if (!ok) throw new Error('execCommand copy failed');
}

/* ------------------------------------------------------------------ */
/* Drawers                                                             */
/* ------------------------------------------------------------------ */

function updateScrim() {
  const open =
    document.body.classList.contains('inspector-open') ||
    document.body.classList.contains('rail-open');
  dom.scrim.hidden = !open;
}

function setInspectorOpen(open) {
  const next = Boolean(open);
  document.body.classList.toggle('inspector-open', next);
  dom.inspectorToggle.setAttribute('aria-expanded', String(next));
  if (next) {
    setLibraryOpen(false);
    setRailOpen(false);
  }
  updateScrim();
}

function setRailOpen(open) {
  const next = Boolean(open);
  document.body.classList.toggle('rail-open', next);
  dom.railToggle.setAttribute('aria-expanded', String(next));
  if (next) {
    setLibraryOpen(false);
    setInspectorOpen(false);
  }
  updateScrim();
}

function closeDrawers() {
  document.body.classList.remove('inspector-open', 'rail-open');
  dom.inspectorToggle.setAttribute('aria-expanded', 'false');
  dom.railToggle.setAttribute('aria-expanded', 'false');
  updateScrim();
}

/* ------------------------------------------------------------------ */
/* Event wiring                                                        */
/* ------------------------------------------------------------------ */

function bindEvents() {
  dom.fileInput.addEventListener('change', () => {
    const file = dom.fileInput.files && dom.fileInput.files[0];
    if (file) selectFile(file);
    dom.fileInput.value = '';
  });

  dom.dropzone.addEventListener('click', () => {
    if (!state.running) dom.fileInput.click();
  });

  dom.clearFile.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    clearSelectedFile();
  });

  dom.previewImg.addEventListener('load', () => {
    const src = dom.previewImg.getAttribute('src');
    let changed = false;
    if (state.image && state.image.url === src) {
      state.image.width = dom.previewImg.naturalWidth || state.image.width;
      state.image.height = dom.previewImg.naturalHeight || state.image.height;
      changed = true;
    } else if (state.demoPreview && state.demoPreview.url === src) {
      state.demoPreview.width = dom.previewImg.naturalWidth || state.demoPreview.width;
      state.demoPreview.height = dom.previewImg.naturalHeight || state.demoPreview.height;
      changed = true;
    }
    if (changed) {
      updateFileUI();
      updateCanvasMeta();
    }
  });

  dom.previewImg.addEventListener('error', () => {
    const src = dom.previewImg.getAttribute('src');
    if (state.image && state.image.url === src) {
      toast('warn', 'That image could not be previewed. The server may still be able to read it.');
      updateFileUI();
    }
  });

  dom.underlayImg.addEventListener('load', () => {
    if (state.underlayWanted) dom.paperUnderlay.classList.add('is-visible');
  });
  dom.underlayImg.addEventListener('error', () => {
    dom.paperUnderlay.classList.remove('is-visible');
  });

  dom.tempRange.addEventListener('input', setTemperatureFill);
  dom.traceBtn.addEventListener('click', () => startJob());
  dom.cancelBtn.addEventListener('click', cancelJob);
  dom.demoBtn.addEventListener('click', () => startJob({ demo: true }));
  dom.emptyDemoBtn.addEventListener('click', () => startJob({ demo: true }));

  dom.modelsBtn.addEventListener('click', openModels);
  dom.modelsClose.addEventListener('click', closeModels);
  dom.modelsDialog.addEventListener('close', () => {
    state.models.open = false;
    dom.modelsBtn.setAttribute('aria-expanded', 'false');
    stopModelsPoll();
    unmountToastsFromDialog();
    dom.modelsBtn.focus();
  });
  dom.modelsDialog.addEventListener('click', (event) => {
    if (event.target === dom.modelsDialog) closeModels();
  });
  dom.modelsDialog.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      closeModels();
    }
  });
  dom.convertBtn.addEventListener('click', startConversion);
  dom.cleanupBtn.addEventListener('click', runCleanup);
  dom.cleanupDownloads.addEventListener('change', renderCleanup);
  dom.convertCancelBtn.addEventListener('click', cancelConversion);
  dom.convertUseBtn.addEventListener('click', () => {
    const converted = state.models.conversion.model;
    if (converted && converted.id) selectModel(converted.id);
  });
  for (const input of dom.modelsDtypeInputs) {
    input.addEventListener('change', () => {
      state.models.dtype = selectedDtype();
      syncModelsControls();
    });
  }

  dom.downloadSvgBtn.addEventListener('click', downloadSvg);
  dom.downloadPngBtn.addEventListener('click', downloadPng);
  dom.copyBtn.addEventListener('click', () => {
    copyText(state.finalSvg || state.code, 'SVG copied to clipboard.');
  });
  dom.copySourceBtn.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    copyText(state.code, 'SVG source copied to clipboard.');
  });
  dom.sourceDetails.addEventListener('toggle', () => {
    if (dom.sourceDetails.open && state.code) {
      window.setTimeout(() => {
        if (state.code && codeIsPinned()) dom.sourceScroll.scrollTop = dom.sourceScroll.scrollHeight;
      }, 0);
    }
  });

  dom.libraryBtn.addEventListener('click', () => setLibraryOpen(!state.libraryOpen));
  dom.closeLibrary.addEventListener('click', () => setLibraryOpen(false));
  dom.refreshLibraryBtn.addEventListener('click', () => refreshLibrary());
  dom.inspectorToggle.addEventListener('click', () => {
    setInspectorOpen(!document.body.classList.contains('inspector-open'));
  });
  dom.closeInspector.addEventListener('click', () => setInspectorOpen(false));
  dom.railToggle.addEventListener('click', () => {
    setRailOpen(!document.body.classList.contains('rail-open'));
  });
  dom.closeRail.addEventListener('click', () => setRailOpen(false));
  dom.scrim.addEventListener('click', closeDrawers);

  // Drag & drop anywhere in the studio.
  const hasFiles = (event) => {
    const types = event.dataTransfer && event.dataTransfer.types;
    return types ? Array.from(types).includes('Files') : false;
  };
  const clearDragState = () => {
    document.body.classList.remove('is-dragging');
    dom.dropzone.classList.remove('is-drag');
  };

  document.addEventListener('dragenter', (event) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    document.body.classList.add('is-dragging');
    dom.dropzone.classList.add('is-drag');
  });
  document.addEventListener('dragover', (event) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = state.running ? 'none' : 'copy';
  });
  document.addEventListener('dragleave', (event) => {
    // relatedTarget is null only when the pointer leaves the document.
    if (!event.relatedTarget) clearDragState();
  });
  document.addEventListener('drop', (event) => {
    event.preventDefault();
    clearDragState();
    const file =
      event.dataTransfer &&
      event.dataTransfer.files &&
      event.dataTransfer.files[0];
    if (file) selectFile(file);
  });
  window.addEventListener('dragend', clearDragState);
  window.addEventListener('blur', clearDragState);

  document.addEventListener('paste', (event) => {
    const items = event.clipboardData && event.clipboardData.items;
    if (!items) return;
    for (const item of items) {
      if (item.kind === 'file' && item.type && item.type.startsWith('image/')) {
        const file = item.getAsFile();
        if (file) {
          event.preventDefault();
          selectFile(file);
        }
        return;
      }
    }
  });

  document.addEventListener('keydown', (event) => {
    if (dom.confirmDialog && dom.confirmDialog.open) return;
    if (state.models.open || (dom.modelsDialog && dom.modelsDialog.open)) return;
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
      event.preventDefault();
      if (canTrace()) startJob();
      return;
    }
    if (event.key === 'Escape') {
      if (state.libraryOpen) {
        setLibraryOpen(false);
      } else if (document.body.classList.contains('rail-open') || document.body.classList.contains('inspector-open')) {
        closeDrawers();
      }
    }
  });

  const narrowInspector = window.matchMedia('(max-width: 1100px)');
  const narrowRail = window.matchMedia('(max-width: 760px)');
  const onViewportChange = () => {
    if (!narrowInspector.matches) setInspectorOpen(false);
    if (!narrowRail.matches) setRailOpen(false);
    updateScrim();
  };
  if (narrowInspector.addEventListener) {
    narrowInspector.addEventListener('change', onViewportChange);
    narrowRail.addEventListener('change', onViewportChange);
  }

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && !state.running) refreshHealth();
  });

  window.addEventListener('beforeunload', () => {
    if (state.controller) {
      try {
        state.controller.abort();
      } catch {
        /* ignore */
      }
    }
    if (state.models.controller) {
      try {
        state.models.controller.abort();
      } catch {
        /* ignore */
      }
    }
    stopModelsPoll();
    stopConversionTicker();
    releaseImage();
    if (state.demoSourceUrl) URL.revokeObjectURL(state.demoSourceUrl);
  });
}

/* ------------------------------------------------------------------ */
/* Init                                                                */
/* ------------------------------------------------------------------ */

function init() {
  live = createLiveSvg(dom.liveSvg);
  bindEvents();
  setTemperatureFill();
  resetTimeline();
  resetStatsUI();
  updateFileUI();
  updateControls();
  renderStatus();
  renderWarnings();
  setLibraryCount(0);
  renderLibrary();
  updateCanvasMeta();
  syncEmptyState();

  const params = new URLSearchParams(window.location.search);
  state.pendingAutoDemo = params.get('demo') === '1';

  refreshHealth();
  // Learn about a conversion that is already running before the dialog opens.
  refreshModels({ silent: true });
  state.healthTimer = window.setInterval(() => {
    if (!state.running && document.visibilityState !== 'hidden') refreshHealth();
  }, HEALTH_MS);
}

try {
  init();
  window.__VIXEL_BOOTED__ = true;
  if (window.__vixelBootTimer) window.clearTimeout(window.__vixelBootTimer);
  if (bootFallback) bootFallback.style.display = 'none';
} catch (error) {
  // The static shell is still readable if boot fails. Never leave a blank page.
  if (bootFallback) bootFallback.style.display = 'flex';
  console.error('Vixel Studio failed to initialise:', error);
}
