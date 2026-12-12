/* Vixel Studio — page glue.
 *
 * Wires the local studio shell to the SSE job endpoint. All rendering is
 * same-origin: /api and /static only. No frameworks, no build step.
 */

import {
  ALPHA_NOTE,
  applyConversionEvent,
  canvasFooterText,
  clampTokenBudget,
  cleanupView,
  coalesceGrows,
  conversionErrorCopy,
  conversionPanelView,
  conversionPhaseIndex,
  conversionPhaseLabel,
  conversionStepState,
  cropOverlayRect,
  cropViewBox,
  deleteTraceCopy,
  downloadNotice,
  drawerA11yState,
  fmt,
  formatRelativeTime,
  generationGate,
  initialConversionState,
  inspectorBackendText,
  inspectorBackendTitle,
  isTruncatedDone,
  libraryBadge,
  libraryDeleteLabel,
  libraryModelName,
  libraryOpenLabel,
  modelChipFromHealth,
  modelConvertFailureCopy,
  modelName,
  modelSelectFailureCopy,
  nextLibraryCount,
  normalizePreviewPayload,
  parseSse,
  previewEndpointUnavailable,
  previewFailureCopy,
  previewMetaText,
  renderModelList,
  resolveTokenBudget,
  sessionCardCompactMeta,
  sessionCardMeta,
  sessionCompactTitle,
  sessionMetaLine,
  sessionPhases,
  sessionStats,
  sessionTitle,
  statusPillText,
  statusView,
  streamPhaseHint,
  terminalAnnouncement,
  tokenSelection,
  traceAvailability,
  TRUNCATION_NOTE,
  TRUNCATION_WARNING,
  TOKEN_MAX,
  TOKEN_MIN,
  VALIDITY_HELP,
} from './lib.js';
import { createLiveSvg } from './live.js';
import { createSvgEditor } from './editor.js';
import { buildSvgMap, elementForLine, lineForElement } from './svgmap.js';
import DOMPurify from './vendor/purify.js';

const NS = 'http://www.w3.org/2000/svg';
const MAX_CODE_CHARS = 400_000;
const MAX_CONVERT_LOG_CHARS = 200_000;
const OPS_PER_FRAME = 400;
const STREAM_HINT_MS = 250;
const uiCache = {
  canvasMeta: '',
  canvasTitle: null,
  canvasDot: null,
  streamHint: '',
  truncHidden: null,
  validityHelp: '',
};
let lastStreamHintAt = 0;
let codeMetaScheduled = false;
const HEALTH_MS = 3000;
const MODELS_POLL_MS = 4000;
const MAX_UPLOAD_BYTES = 30 * 1024 * 1024;
const PREVIEW_TIMEOUT_MS = 20000;
const CANCEL_SETTLE_MS = 250;
const CANCEL_SETTLE_TIMEOUT_MS = 12000;
const TOKEN_STORAGE_KEY = 'vixel.maxTokens';
const CROP_STORAGE_KEY = 'vixel.crop';
const TEMP_HINT_NORMAL = '';
const TEMP_HINT_WARN = 'Low temperature may loop.';
const DEMO_UPLOAD_REASON =
  'The demo engine cannot trace uploads; use the Demo button or start a local checkpoint.';
const GENERATION_NOTE = 'From this session.';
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

  railNotice: byId('railNotice'),
  fileInput: byId('fileInput'),
  chooseFileBtn: byId('chooseFileBtn'),
  previewImg: byId('previewImg'),
  sourceThumb: byId('sourceThumb'),
  fileName: byId('fileName'),
  fileMeta: byId('fileMeta'),
  clearFile: byId('clearFile'),
  setupDropHint: byId('setupDropHint'),
  imageHint: byId('imageHint'),
  previewError: byId('previewError'),
  alphaNote: byId('alphaNote'),
  tempRange: byId('tempRange'),
  tempOut: byId('tempOut'),
  tempHint: byId('tempHint'),
  maxTokens: byId('maxTokens'),
  customTokens: byId('customTokens'),
  seed: byId('seed'),
  sessionName: byId('sessionName'),
  traceBtn: byId('traceBtn'),
  traceLabel: byId('traceLabel'),
  traceKbd: byId('traceKbd'),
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
  paper: byId('paper'),
  paperUnderlay: byId('paperUnderlay'),
  underlayImg: byId('underlayImg'),
  liveSvg: byId('liveSvg'),
  emptyState: byId('emptyState'),
  emptyChooseBtn: byId('emptyChooseBtn'),
  emptyDemoBtn: byId('emptyDemoBtn'),
  emptyModelsBtn: byId('emptyModelsBtn'),
  progressBar: byId('progressBar'),
  canvasDrop: byId('canvasDrop'),
  canvasDot: byId('canvasDot'),
  canvasMeta: byId('canvasMeta'),
  truncationBadge: byId('truncationBadge'),
  validityHelp: byId('validityHelp'),
  cropMargins: byId('cropMargins'),
  cropOverlay: byId('cropOverlay'),
  stageCancelBtn: byId('stageCancelBtn'),
  generationNote: byId('generationNote'),
  traceAttempt: byId('traceAttempt'),
  liveDot: byId('liveDot'),
  svgReady: byId('svgReady'),
  replayControls: byId('replayControls'),
  replayPlayBtn: byId('replayPlayBtn'),
  replaySpeeds: byId('replaySpeeds'),
  replaySpeedBtns: Array.from(document.querySelectorAll('.replay-speed')),
  downloadSvgBtn: byId('downloadSvgBtn'),
  downloadPngBtn: byId('downloadPngBtn'),
  copyBtn: byId('copyBtn'),
  inspectorToggle: byId('inspectorToggle'),

  inspector: byId('inspector'),
  closeInspector: byId('closeInspector'),

  statTtft: byId('statTtft'),
  statTotal: byId('statTotal'),
  statChars: byId('statChars'),
  statAttempts: byId('statAttempts'),
  statBackend: byId('statBackend'),
  statBytes: byId('statBytes'),
  sessionMeta: byId('sessionMeta'),
  truncationNote: byId('truncationNote'),
  jobIdLabel: byId('jobIdLabel'),
  timeline: byId('timeline'),
  timelineMeta: byId('timelineMeta'),
  warningsSection: byId('warningsSection'),
  warningList: byId('warningList'),
  warningCount: byId('warningCount'),
  sourceMeta: byId('sourceMeta'),
  sourceScroll: byId('sourceScroll'),
  codePane: byId('codePane'),
  sourceTabs: byId('sourceTabs'),
  setupTab: byId('setupTab'),
  setupPanel: byId('setupPanel'),
  svgTab: byId('svgTab'),
  traceTab: byId('traceTab'),
  copySourceBtn: byId('copySourceBtn'),
  layersToggleBtn: byId('layersToggleBtn'),
  layersPanel: byId('layersPanel'),
  layerCount: byId('layerCount'),
  layersEmpty: byId('layersEmpty'),
  layerList: byId('layerList'),
  layerFrontBtn: byId('layerFrontBtn'),
  layerForwardBtn: byId('layerForwardBtn'),
  layerBackwardBtn: byId('layerBackwardBtn'),
  layerBackBtn: byId('layerBackBtn'),
  layerDeleteBtn: byId('layerDeleteBtn'),
  canvasSource: byId('canvasSource'),
  inspectorCollapseBtn: byId('inspectorCollapseBtn'),
  paperWrap: document.querySelector('.paper-wrap'),
  viewSvgBtn: byId('viewSvgBtn'),
  viewSplitBtn: byId('viewSplitBtn'),
  viewSourceBtn: byId('viewSourceBtn'),
  comparePairWrap: byId('comparePairWrap'),
  compareBtn: byId('compareBtn'),
  compareMenu: byId('compareMenu'),
  compareLayerA: byId('compareLayerA'),
  compareLayerB: byId('compareLayerB'),
  compareSplit: byId('compareSplit'),
  compareTagA: byId('compareTagA'),
  compareTagB: byId('compareTagB'),
  zoomOutBtn: byId('zoomOutBtn'),
  zoomInBtn: byId('zoomInBtn'),
  zoomFitBtn: byId('zoomFitBtn'),
  editTab: byId('editTab'),
  codeTab: byId('codeTab'),
  metricsTab: byId('metricsTab'),
  metricsBadge: byId('metricsBadge'),
  inspectorTabs: byId('inspectorTabs'),
  inspectorBody: byId('inspectorBody'),
  sourcePanel: byId('sourcePanel'),
  sourceToolbar: byId('sourceToolbar'),
  metricsPanel: byId('metricsPanel'),
  editBanner: byId('editBanner'),
  svgSizeLabel: byId('svgSizeLabel'),
  liveTokens: byId('liveTokens'),
  liveSpeed: byId('liveSpeed'),
  liveElements: byId('liveElements'),
  sourcePane: byId('sourcePane'),
  editedDot: byId('editedDot'),
  editedSr: byId('editedSr'),
  editorWrap: byId('editorWrap'),
  editorHost: byId('editorHost'),
  editorStatus: byId('editorStatus'),
  editorStateDot: byId('editorStateDot'),
  editorValid: byId('editorValid'),
  editorMeta: byId('editorMeta'),
  editorError: byId('editorError'),
  editorErrorText: byId('editorErrorText'),
  editorJumpBtn: byId('editorJumpBtn'),
  editorSanitize: byId('editorSanitize'),
  editorUndoBtn: byId('editorUndoBtn'),
  editorRedoBtn: byId('editorRedoBtn'),
  editorResetBtn: byId('editorResetBtn'),
  previewHeld: byId('previewHeld'),
  editHoverBox: byId('editHoverBox'),
  editSelection: byId('editSelection'),

  library: byId('library'),
  libraryTitle: byId('libraryTitle'),
  librarySub: byId('librarySub'),
  refreshLibraryBtn: byId('refreshLibraryBtn'),
  newSessionBtn: byId('newSessionBtn'),
  renameDialog: byId('renameDialog'),
  renameInput: byId('renameInput'),
  renameCancel: byId('renameCancel'),
  renameSave: byId('renameSave'),
  closeLibrary: byId('closeLibrary'),
  libraryEmpty: byId('libraryEmpty'),
  libraryList: byId('libraryList'),
  selectModeBtn: byId('selectModeBtn'),
  selectModeLabel: byId('selectModeLabel'),
  bulkDeleteBtn: byId('bulkDeleteBtn'),
  bulkDeleteLabel: byId('bulkDeleteLabel'),

  scrim: byId('scrim'),
  toasts: byId('toasts'),
  confirmDialog: byId('confirmDialog'),
  confirmKicker: byId('confirmKicker'),
  confirmTitle: byId('confirmTitle'),
  confirmCopy: byId('confirmCopy'),
  confirmDelete: byId('confirmDelete'),
};

const timelineRows = Array.from(dom.timeline.querySelectorAll('.tl-row'));
const timelineByPhase = new Map(
  timelineRows.map((row) => [row.getAttribute('data-phase'), row]),
);

let live = null;

const state = {
  health: null,
  online: false,
  externalBusy: false,
  starting: false,
  image: null, // { file, url, width, height, decoded }
  preview: {
    status: 'idle', // idle | loading | ready | error
    url: '',
    width: 0,
    height: 0,
    alpha: false,
    fallback: false,
    fallbackPending: false,
    error: '',
    token: 0,
    controller: null,
  },
  loadedSource: null, // { url, width, height, name } from /api/library/{id}/source
  loadedTraceId: '',
  loadedTraceTitle: '',
  loadedSourceSeq: 0,
  loadedSourceController: null,
  demoPreview: null, // { url, width, height, name }
  demoSourceUrl: '',
  demoSourcePromise: null,
  underlayUrl: '',
  underlayWanted: false,
  underlayFull: false,
  zoom: 1,
  compare: { a: '', b: '', split: 50, open: false, mode: 'svg', manual: false },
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
  model: null,
  truncated: false,
  cancelPending: false,
  cancelSettleTimer: null,
  cancelSettleStarted: 0,
  pendingTraceFocus: false,
  startedAt: 0,
  phaseStartedAt: 0,
  activePhase: '',
  phaseText: 'Idle',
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
  draftSvg: '',
  params: null,
  attempts: 1,
  sourceTab: 'svg', // 'svg' | 'trace' | 'edit'
  lastCodeTab: 'svg',
  inspectorTab: 'setup', // 'setup' | 'code' | 'edit' | 'metrics'
  rawTrace: '',
  rawTraceId: '',
  rawTraceTruncated: false,
  traceReady: false,
  traceLoading: false,
  traceController: null,
  traceCache: new Map(),
  liveIndicator: false,
  svgReadyTimer: 0,
  // Client-side replay of a saved trace. The server supplies token-indexed
  // frames; the clock lives here so 1x/2x/4x never re-scan or re-run a model.
  replay: {
    running: false,
    loading: false,
    speed: 1,
    frames: null,
    tps: 120,
    fullTrace: '',
    finalSvg: '',
    applied: 0,
    shownChars: 0,
    startedAt: 0,
    raf: 0,
  },
  // In-place SVG editing. `original` is the document as produced/loaded; the
  // dirty state compares the draft against it, so Revert can undo every edit
  // made since the trace or session was opened.
  savedSvg: '',
  editSvg: '',
  editor: {
    instance: null,
    mounted: false,
    tab: null,
    valid: true,
    error: null,
    removed: 0,
    pendingApply: 0,
    pendingSaveText: null,
    saveTimer: 0,
    saveState: 'idle',
    saveSeq: 0,
    lastSaved: '',
    map: null,
    hoverLine: null,
    canvasHoverTimer: 0,
    caretTimer: 0,
    held: false,
    lastErrorAnnounced: '',
    sanitized: 0,
    sanitizedMessage: '',
    cursor: { line: 1, column: 1 },
    selection: null,
    layersOpen: true,
  },
  libraryId: '',
  libraryCount: 0,
  warnings: [],
  stats: { tokens: 0, tps: 0, bytes: 0, ttft: null, elements: 0 },
  library: [],
  libraryOpen: false,
  librarySelecting: false,
  librarySelection: new Set(),
  libraryDeleting: false,
  demoGateAnnounced: false,
  libraryLoading: false,
  healthInFlight: false,
  healthTimer: null,
  pendingAutoDemo: false,
  completeUntil: 0,
  completeTimer: null,
  titleSaving: false,
  titleSnapshot: '',
  cropPreviewFrame: 0,
  cropPreviewKey: '',
  canvasCrop: null,
  canvasCropKey: '',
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
    settledUntilClear: false,
    logChars: 0,
    pollTimer: null,
    externalSeenId: '',
    refreshTimer: null,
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

/** True when this server can only replay the bundled trace (no MLX weights). */
function isDemoMode() {
  return Boolean(state.online && state.health && !isRealHealth(state.health));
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

function currentModel() {
  return state.model || (state.health && state.health.model) || null;
}

function currentBackendName() {
  if (state.demo) return 'demo';
  return state.backend || (state.health && state.health.backend) || '';
}

/** Inspector footer: the checkpoint that produced this trace, not a fixed bit label. */
function renderBackendStat() {
  if (!dom.statBackend) return;
  const backend = currentBackendName();
  const model = currentModel();
  dom.statBackend.textContent = inspectorBackendText({
    backend,
    model,
    real: !state.demo,
  });
  dom.statBackend.title = inspectorBackendTitle({ backend, model });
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

function sourceCanvasState() {
  if (state.image) {
    if (state.preview.status === 'loading') return 'loading';
    if (state.preview.status === 'error') return 'error';
    if (state.preview.status === 'ready') return 'ready';
  }
  if (state.loadedSource) return 'loaded';
  return 'none';
}

const DRAWABLE_SELECTOR =
  'path, rect, circle, ellipse, line, polyline, polygon, text, image, use';
const NON_DRAWABLE_SELECTOR =
  'defs, clipPath, mask, pattern, symbol, marker, linearGradient, radialGradient';

function countDrawableNodes(root) {
  if (!root || typeof root.querySelectorAll !== 'function') return 0;
  let count = 0;
  try {
    for (const node of root.querySelectorAll(DRAWABLE_SELECTOR)) {
      if (!node.closest(NON_DRAWABLE_SELECTOR)) count += 1;
    }
  } catch {
    return 0;
  }
  return count;
}

function syncStreamHint() {
  if (!dom.liveElements) return;
  // This walks the growing SVG; at 30 fps it dominated canvas-meta updates.
  // The hint only changes a few times a second, so sample it at 4 Hz.
  if (state.running && performance.now() - lastStreamHintAt < STREAM_HINT_MS) return;
  lastStreamHintAt = performance.now();
  // "elements" includes <defs> building blocks; the hint is about pixels.
  const drawable = state.running ? countDrawableNodes(dom.liveSvg) : state.stats.elements;
  const hint = streamPhaseHint({
    running: state.running,
    phase: state.activePhase,
    tokens: state.stats.tokens,
    elements: drawable,
  });
  if (hint !== uiCache.streamHint) {
    uiCache.streamHint = hint;
    dom.liveElements.title = hint || 'Elements in the current SVG';
    dom.liveElements.classList.toggle('is-defining', Boolean(hint));
  }
}

function syncTruncationSurface() {
  if (dom.truncationBadge) dom.truncationBadge.hidden = !state.truncated;
  if (dom.truncationNote) {
    dom.truncationNote.hidden = !state.truncated;
    if (dom.truncationNote.textContent !== TRUNCATION_NOTE) {
      dom.truncationNote.textContent = TRUNCATION_NOTE;
    }
  }
}

function updateCanvasMeta() {
  const held = Boolean(state.editor.mounted && !state.editor.valid);
  const removedCount = state.editor.mounted ? state.editor.removed : 0;
  const text = held
    ? 'Preview held — showing the last valid SVG'
    : isReplaying()
      ? 'SOURCE 2048² · replay'
      : `${canvasFooterText({
    running: state.running,
    finalSvg: Boolean(state.finalSvg),
    elements: state.stats.elements,
    invalid: state.invalid,
    truncated: Boolean(state.truncated),
    hasSource: Boolean(state.image || state.demoPreview || state.loadedSource || state.underlayWanted),
    viewBox: state.viewBox,
    sourceState: sourceCanvasState(),
    demo: isDemoMode(),
  })}${removedCount > 0 ? ` · ${removedCount} item${removedCount === 1 ? '' : 's'} removed` : ''}`;
  if (text !== uiCache.canvasMeta) {
    uiCache.canvasMeta = text;
    dom.canvasMeta.textContent = text;
  }
  const title = held
    ? 'The draft has a validation error. The canvas shows the last valid SVG; exports are disabled.'
    : state.finalSvg
      ? VALIDITY_HELP
      : '';
  if (title !== uiCache.canvasTitle) {
    uiCache.canvasTitle = title;
    dom.canvasMeta.title = title;
  }
  if (uiCache.validityHelp !== VALIDITY_HELP) {
    uiCache.validityHelp = VALIDITY_HELP;
    if (dom.validityHelp) dom.validityHelp.textContent = VALIDITY_HELP;
  }
  syncCanvasDot();
  if (held) {
    if (dom.canvasDot.dataset.state !== 'warn') dom.canvasDot.dataset.state = 'warn';
  }
  syncStreamHint();
  syncTruncationSurface();
  scheduleCropPreview();
}

/* The crop overlay is a preview of the exact export frame. It is measured
   from the real document and mapped through the paper's aspect ratio, so it
   never guesses a fixed letterbox height. */
function scheduleCropPreview() {
  if (state.cropPreviewFrame) return;
  state.cropPreviewFrame = window.requestAnimationFrame(() => {
    state.cropPreviewFrame = 0;
    syncCropPreview();
  });
}

function applyCanvasCrop(crop) {
  if (!dom.paper || !dom.liveSvg || !crop) return false;
  const width = Number(crop.width);
  const height = Number(crop.height);
  if (!(width > 0) || !(height > 0)) return false;
  state.canvasCrop = { x: crop.x, y: crop.y, width, height };
  document.body.classList.add('canvas-cropped');
  dom.paper.style.setProperty('--paper-aspect', String(width / height));
  dom.liveSvg.setAttribute('viewBox', formatCropViewBox(crop));
  updateSelectionOverlay();
  return true;
}

function clearCanvasCrop() {
  if (!state.canvasCrop) return false;
  state.canvasCrop = null;
  state.canvasCropKey = '';
  document.body.classList.remove('canvas-cropped');
  if (dom.paper) dom.paper.style.removeProperty('--paper-aspect');
  if (dom.liveSvg) {
    if (state.viewBox) dom.liveSvg.setAttribute('viewBox', state.viewBox);
    else dom.liveSvg.removeAttribute('viewBox');
  }
  updateSelectionOverlay();
  return true;
}

function syncCropPreview() {
  const overlay = dom.cropOverlay;
  if (!overlay) return;
  const cropOn = Boolean(dom.cropMargins && dom.cropMargins.checked);
  const visible =
    cropOn &&
    state.compare.mode !== 'source' &&
    !state.running &&
    !isReplaying() &&
    Boolean(state.finalSvg || state.draftSvg);
  let plan = null;
  if (visible) {
    try {
      plan = cropExportPlan(state.finalSvg || state.draftSvg);
    } catch {
      plan = null;
    }
  }
  const displayCrop = plan && (plan.content || plan.crop);
  const canvasCrop = visible && displayCrop;
  if (canvasCrop) {
    const key = formatCropViewBox(displayCrop);
    const currentViewBox = dom.liveSvg ? dom.liveSvg.getAttribute('viewBox') : '';
    if (
      key !== state.canvasCropKey ||
      currentViewBox !== key ||
      !document.body.classList.contains('canvas-cropped')
    ) {
      state.canvasCropKey = key;
      applyCanvasCrop(displayCrop);
      if (compareIsActive()) renderCompareLayers();
    }
    overlay.hidden = true;
    state.cropPreviewKey = '';
    return;
  }
  if (clearCanvasCrop() && compareIsActive()) renderCompareLayers();
  if (!visible) {
    overlay.hidden = true;
    state.cropPreviewKey = '';
    return;
  }
  const rect = plan ? cropOverlayRect(plan.crop, plan.canvas) : null;
  if (!rect) {
    overlay.hidden = true;
    state.cropPreviewKey = '';
    return;
  }
  const key = [rect.left, rect.top, rect.right, rect.bottom].map((v) => v.toFixed(4)).join(':');
  if (key === state.cropPreviewKey && !overlay.hidden) return;
  state.cropPreviewKey = key;
  overlay.hidden = false;
  overlay.style.setProperty('--crop-left', `${(rect.left * 100).toFixed(3)}%`);
  overlay.style.setProperty('--crop-top', `${(rect.top * 100).toFixed(3)}%`);
  overlay.style.setProperty('--crop-right', `${((1 - rect.right) * 100).toFixed(3)}%`);
  overlay.style.setProperty('--crop-bottom', `${((1 - rect.bottom) * 100).toFixed(3)}%`);
  // When there is no top letterbox to label, put the label inside the frame
  // rather than clipping it above the paper.
  overlay.dataset.label = rect.top < 0.06 ? 'inside' : 'outside';
}

function setPhase(label) {
  state.phaseText = String(label || '');
}

function announce(message) {
  const text = String(message || '');
  if (!dom.announcer || !text) return;
  if (dom.announcer.textContent === text) {
    // Force a fresh mutation when the same message repeats (e.g. two cancels).
    dom.announcer.textContent = '';
    window.setTimeout(() => {
      dom.announcer.textContent = text;
    }, 30);
    return;
  }
  dom.announcer.textContent = text;
}

function clearToasts() {
  if (dom.toasts) dom.toasts.replaceChildren();
}

function toast(kind, message, title = '', options = {}) {
  if (!message) return;
  if (options.editor) {
    for (const previous of document.querySelectorAll('.toast[data-editor="true"]')) {
      previous.remove();
    }
  }
  const el = document.createElement('div');
  el.className = 'toast';
  el.dataset.kind = kind;
  if (options.editor) el.dataset.editor = 'true';
  if (options.silent) {
    // Terminal trace copy is duplicated by #announcer. Keep the visual toast
    // but remove it (and its dismiss control) from the accessibility tree.
    el.setAttribute('aria-hidden', 'true');
  }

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
  if (options.silent) close.tabIndex = -1;
  close.textContent = '×';

  let removed = false;
  const dismiss = () => {
    if (removed) return;
    removed = true;
    const hadFocus = el.contains(document.activeElement);
    el.classList.add('is-leaving');
    window.setTimeout(() => {
      el.remove();
      if (!hadFocus) return;
      // A toast can sit above an open drawer; after dismissing it, do not
      // leave keyboard focus on <body> behind the modal drawer.
      const drawer = document.body.classList.contains('inspector-open') ? dom.inspector : null;
      if (drawer) focusFirstControl(drawer);
    }, 180);
  };
  close.addEventListener('click', dismiss);
  el.append(kicker, copy, close);
  dom.toasts.append(el);
  const maxToasts = window.matchMedia('(max-width: 760px)').matches ? 2 : 4;
  while (dom.toasts.children.length > maxToasts) {
    dom.toasts.firstElementChild.remove();
  }
  window.setTimeout(dismiss, kind === 'error' ? 7600 : 5600);
}

/* ------------------------------------------------------------------ */
/* Status, health, notices                                             */
/* ------------------------------------------------------------------ */

function renderStatus() {
  const view = statusView({
    online: state.online,
    running: state.running,
    replaying: isReplaying(),
    demo: state.demo,
    cancelPending: state.cancelPending,
    externalBusy: state.externalBusy,
    errorActive: state.errorActive,
    // Keep the terminal state visible until the next run/session; the header
    // pill must not flash back to Idle while the artifact is still on screen.
    complete: Boolean(
      (state.completeUntil && performance.now() < state.completeUntil) ||
        (state.terminalType === 'done' && state.finalSvg),
    ),
    cancelled: Boolean(
      !state.running && state.terminalType === 'cancelled' && !state.cancelPending,
    ),
    restored: Boolean(
      !state.running &&
        !state.cancelPending &&
        !state.terminalType &&
        !state.demo &&
        state.libraryId &&
        state.finalSvg,
    ),
  });

  const showClock =
    state.running ||
    state.cancelPending ||
    view.kind === 'complete' ||
    view.kind === 'cancelled';
  const label = statusPillText(view, {
    elapsed: state.elapsed,
    showClock,
  });
  dom.statusPill.dataset.state = view.kind;
  if (dom.statusText.textContent !== label) dom.statusText.textContent = label;
  dom.statusPill.title =
    state.running && state.phaseText && state.phaseText !== view.label
      ? `${view.title} · ${state.phaseText}`
      : view.title;
  dom.statusPill.setAttribute('aria-busy', String(Boolean(view.busy)));
  if (dom.stage) {
    dom.stage.setAttribute(
      'aria-busy',
      String(
        Boolean(
          state.running || state.externalBusy || state.cancelPending || isReplaying(),
        ),
      ),
    );
  }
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
  const wasExternalBusy = state.externalBusy;
  state.health = health;
  state.online = Boolean(health);
  state.externalBusy = Boolean(health && health.busy) && !state.running;
  const real = isRealHealth(health);
  state.modelReady = healthModelReady(health);

  // The 409 / cancel windows rely on health to know when the server slot is
  // actually free, not merely when the local stream closed.
  if (health && !health.busy && state.cancelPending) {
    finishCancelSettlement();
  }
  if (state.externalBusy && !wasExternalBusy && !state.running) {
    setPhase('Busy');
    dom.timelineMeta.textContent = 'busy';
  } else if (!state.externalBusy && wasExternalBusy && !state.running) {
    const idlePhase = state.libraryId ? 'Sessions' : 'Idle';
    if (state.phaseText === 'Busy') setPhase(idlePhase);
    if (dom.timelineMeta.textContent === 'busy') {
      dom.timelineMeta.textContent = state.libraryId ? 'restored' : 'idle';
    }
  }

  if (!health) {
    dom.backendChip.dataset.state = 'offline';
    dom.backendLabel.textContent = 'OFFLINE';
    dom.modelStatus.textContent = 'server offline';
    dom.modelStatus.hidden = false;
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
      dom.modelStatus.textContent = 'Demo engine';
    } else if (!modelState || ['ready', 'loaded', 'ok', 'running'].includes(modelState)) {
      dom.modelStatus.textContent = 'model ready';
    } else if (modelState === 'error' || modelState === 'failed' || modelState === 'unavailable') {
      dom.modelStatus.textContent = 'model error';
    } else {
      dom.modelStatus.textContent = modelState;
    }
    dom.modelStatus.title = detail || (health.backend ? `backend: ${health.backend}` : 'Model status');
    const readyState =
      !modelState || ['ready', 'loaded', 'ok', 'running'].includes(modelState);
    dom.modelStatus.hidden = Boolean(
      !state.externalBusy && !converting && real && readyState,
    );
    renderHealthNotice(real);

    if (typeof health.library_count === 'number') {
      setLibraryCount(health.library_count);
    }
  }

  renderBackendStat();
  renderStatus();
  updateControls();
  updateCanvasMeta();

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

function previewReady() {
  return Boolean(
    state.image &&
      state.preview.status === 'ready' &&
      state.preview.width > 0 &&
      state.preview.height > 0,
  );
}

function sourceReady() {
  if (state.image) return previewReady();
  return Boolean(
    state.loadedSource &&
      state.loadedSource.url &&
      state.loadedSource.width > 0 &&
      state.loadedSource.height > 0,
  );
}

function canTrace() {
  return traceAvailability({
    online: state.online,
    hasImage: Boolean(state.image || state.loadedSource),
    previewReady: sourceReady(),
    modelReady: state.modelReady,
    running: state.running || state.starting,
    externalBusy: state.externalBusy,
    gateBlocked: currentGate().blocked,
    cancelPending: state.cancelPending,
  });
}

function updateControls() {
  const running = state.running;
  const replaying = isReplaying();
  const busy = running || replaying;
  const hasImage = Boolean(state.image);
  const hasSource = Boolean(state.image || state.loadedSource);
  document.body.classList.toggle('run-active', running);
  const hasSvg = Boolean(state.finalSvg);
  const gate = currentGate();

  dom.tempRange.disabled = busy;
  dom.maxTokens.disabled = busy;
  if (dom.customTokens) dom.customTokens.disabled = busy;
  dom.seed.disabled = busy;
  if (dom.sessionName) {
    dom.sessionName.disabled = busy || state.starting || state.cancelPending || state.titleSaving;
    dom.sessionName.placeholder = 'Untitled session';
  }
  if (dom.newSessionBtn) dom.newSessionBtn.disabled = busy || state.starting;
  const demoMode = isDemoMode();
  if (dom.fileInput) dom.fileInput.disabled = busy || state.starting || demoMode;
  if (dom.chooseFileBtn) {
    dom.chooseFileBtn.disabled = busy || state.starting || demoMode;
    dom.chooseFileBtn.title = demoMode
      ? DEMO_UPLOAD_REASON
      : hasImage
        ? 'Choose a different image'
        : 'Choose an image to trace';
  }
  if (dom.clearFile) {
    dom.clearFile.hidden = !hasImage;
    dom.clearFile.disabled = busy || state.starting;
  }
  dom.demoBtn.disabled = busy || state.starting || !state.online || gate.blocked;
  dom.emptyDemoBtn.disabled = busy || state.starting || !state.online || gate.blocked;
  if (dom.stageCancelBtn) {
    const inspectorOpen = document.body.classList.contains('inspector-open');
    dom.stageCancelBtn.hidden = !(running && isInspectorDrawer() && !inspectorOpen);
    dom.stageCancelBtn.disabled = running ? state.cancelRequested : false;
  }

  const demoBlocked = hasSource && !running && !isRealHealth(state.health);
  const gateShown = (gate.blocked && !running) || demoBlocked;
  const gateText =
    gate.blocked && !running ? gate.reason : demoBlocked ? DEMO_UPLOAD_REASON : '';
  dom.gateNotice.hidden = !gateShown;
  dom.gateNotice.textContent = gateText;
  dom.emptyGateNotice.hidden = !gateShown;
  dom.emptyGateNotice.textContent = gateText;
  if (dom.traceBtn) {
    if (gateText) dom.traceBtn.setAttribute('aria-describedby', 'gateNotice');
    else dom.traceBtn.removeAttribute('aria-describedby');
  }
  // The demo reason is announced once through #announcer; the visible notice is
  // not a second live region while it is showing the demo reason.
  const demoReasonShown = demoBlocked && gateText === DEMO_UPLOAD_REASON;
  if (dom.gateNotice) dom.gateNotice.setAttribute('aria-live', demoReasonShown ? 'off' : 'polite');
  if (dom.emptyGateNotice) dom.emptyGateNotice.setAttribute('aria-live', 'polite');
  if (demoReasonShown && !state.demoGateAnnounced) {
    state.demoGateAnnounced = true;
    announce(DEMO_UPLOAD_REASON);
  } else if (!demoReasonShown) {
    state.demoGateAnnounced = false;
  }

  const stopping = running || state.cancelPending || state.cancelRequested;
  const stopDisabled = Boolean(state.cancelRequested || state.cancelPending);
  dom.traceBtn.disabled = stopping ? stopDisabled : busy || !canTrace() || gate.blocked;
  dom.traceBtn.classList.toggle('btn-cancel', stopping);
  dom.traceBtn.classList.toggle('btn-primary', !stopping);
  dom.traceBtn.classList.toggle('trace-cta', true);
  dom.traceBtn.setAttribute('aria-keyshortcuts', stopping ? 'Escape' : 'Meta+Enter Control+Enter');
  if (dom.traceLabel) {
    dom.traceLabel.textContent = stopDisabled
      ? 'Cancelling…'
      : running
        ? 'Cancel trace'
        : hasImage && !previewReady() && state.preview.status === 'loading'
          ? 'Preparing preview…'
          : !hasImage && state.loadedSource
            ? 'Trace as new session'
            : 'Trace image';
  }
  if (dom.traceKbd) dom.traceKbd.textContent = stopping ? 'Esc' : '⌘↵';

  document.body.classList.toggle('demo-mode', demoMode);
  if (dom.setupDropHint && !dom.setupDropHint.hidden) {
    dom.setupDropHint.textContent = demoMode
      ? 'Demo mode. Run the bundled demo from the top bar.'
      : 'Drop an image on the canvas, or paste anywhere.';
  }
  if (dom.emptyChooseBtn) dom.emptyChooseBtn.hidden = demoMode;
  if (dom.emptyModelsBtn) dom.emptyModelsBtn.hidden = !demoMode;
  if (dom.emptyDemoBtn) dom.emptyDemoBtn.classList.toggle('is-primary', demoMode);

  const editorHeld = state.editor.mounted && !state.editor.valid;
  const hasDraft = Boolean(state.draftSvg);
  document.body.classList.toggle('has-draft', hasDraft);
  const hasExport =
    (hasSvg || hasDraft) &&
    !(state.sourceTab === 'trace' && !hasDraft) &&
    !replaying &&
    !editorHeld;
  dom.downloadSvgBtn.disabled = !hasExport;
  dom.downloadPngBtn.disabled = !hasExport;
  dom.copyBtn.disabled = !hasExport;
  const sourceText = currentSourceText();
  const heldDraft = Boolean(state.editor.mounted && !state.editor.valid);
  dom.copySourceBtn.disabled = !sourceText || heldDraft;
  dom.copySourceBtn.title = heldDraft
    ? 'Preview held — fix the error before copying'
    : sourceText
      ? 'Copy SVG source'
      : 'No source yet';

  let reason = 'Start trace (⌘↵)';
  if (stopDisabled) reason = 'Waiting for the trace to stop';
  else if (running) reason = 'Cancel this trace (Esc)';
  else if (replaying) reason = 'A replay is playing on the canvas';
  else if (state.cancelPending) reason = 'Waiting for the previous trace to finish cancelling';
  else if (!state.online) reason = 'Start the studio server to trace';
  else if (gate.blocked) reason = gate.reason;
  else if (!hasSource) reason = 'Choose an image first';
  else if (state.image && state.preview.status === 'loading')
    reason = 'Preparing the image preview';
  else if (state.image && state.preview.status === 'error')
    reason = 'Fix the image preview error before tracing';
  else if (!isRealHealth(state.health)) reason = DEMO_UPLOAD_REASON;
  else if (!state.modelReady) reason = 'The MLX model is not ready yet';
  else if (state.externalBusy) reason = 'Another trace is running';
  if (!hasImage && state.loadedSource && !dom.traceBtn.disabled) {
    reason = 'Trace this saved source into a new session';
  }
  dom.traceBtn.title = reason;

  syncTokenControl();
  syncModelsControls();
  syncEditorControls();
}

/**
 * U21 focus lifecycle. Start: focus Cancel (opening the setup drawer on
 * mobile when that is the only place Cancel can live). Terminal: return to
 * Trace only when the user's focus was on body or Cancel — never steal it
 * from a control they moved to.
 */
function focusCancelOnStart() {
  const inspectorOpen = document.body.classList.contains('inspector-open');
  if (isInspectorDrawer() && !inspectorOpen && dom.stageCancelBtn && !dom.stageCancelBtn.hidden) {
    dom.stageCancelBtn.disabled = false;
    dom.stageCancelBtn.focus({ preventScroll: false });
    return;
  }
  if (!dom.traceBtn || dom.traceBtn.disabled) return;
  if (dom.traceBtn.closest('[inert]') && isInspectorDrawer()) {
    setInspectorOpen(true, { focus: false });
  }
  if (!dom.traceBtn.closest('[inert]')) {
    dom.traceBtn.focus({ preventScroll: false });
  }
}

function focusWasOnTraceOrBody() {
  const active = document.activeElement;
  return (
    !active ||
    active === document.body ||
    active === document.documentElement ||
    active === dom.traceBtn ||
    dom.traceBtn.contains(active) ||
    (dom.stageCancelBtn &&
      (active === dom.stageCancelBtn || dom.stageCancelBtn.contains(active)))
  );
}

function focusTraceAfterTerminal() {
  if (!state.pendingTraceFocus) return;
  if (state.cancelPending) return; // Cancel stays disabled until /api/health frees the slot.
  state.pendingTraceFocus = false;
  if (dom.traceBtn.disabled) {
    // A demo trace has no source image, so "Trace image" cannot be enabled.
    // Land on the output's first enabled action (or the stage) instead of the
    // top-bar Demo button, whose focus ring reads like a success highlight.
    const exportTarget = [dom.downloadSvgBtn, dom.copyBtn].find(
      (button) =>
        button &&
        !button.disabled &&
        !button.hidden &&
        button.offsetParent !== null &&
        !button.closest('[inert]'),
    );
    const fallback = exportTarget || dom.stage;
    if (fallback && !fallback.disabled) fallback.focus({ preventScroll: true });
    return;
  }
  if (isInspectorDrawer() && !document.body.classList.contains('inspector-open')) {
    // Never reopen the inspector over the finished canvas on a narrow screen.
    dom.stage.focus({ preventScroll: true });
    return;
  }
  if (dom.traceBtn.closest('[inert]') && isInspectorDrawer()) {
    setInspectorOpen(true, { focus: false });
  }
  if (!dom.traceBtn.closest('[inert]')) {
    dom.traceBtn.focus({ preventScroll: false });
  }
}

function setTemperatureFill() {
  const value = Number(dom.tempRange.value);
  const pct = Number.isFinite(value) ? Math.round(value * 100) : 20;
  dom.tempRange.style.setProperty('--p', `${pct}%`);
  dom.tempOut.textContent = (Number.isFinite(value) ? value : 0).toFixed(2);
  if (dom.tempHint) {
    const low = Number.isFinite(value) && value < 0.2;
    dom.tempHint.classList.toggle('hint-warn', low);
    dom.tempHint.textContent = low ? TEMP_HINT_WARN : TEMP_HINT_NORMAL;
    dom.tempHint.hidden = !low;
  }
}

function showGenerationNote() {
  if (!dom.generationNote) return;
  dom.generationNote.hidden = true;
}

function clearGenerationNote() {
  if (!dom.generationNote) return;
  dom.generationNote.hidden = true;
  dom.generationNote.textContent = '';
}

/** Apply a saved session's requested settings to the next-run controls. */
function applyRestoredParams(item) {
  const params = item && item.params && typeof item.params === 'object' ? item.params : null;
  if (!params) {
    clearGenerationNote();
    return;
  }
  const temperature = Number(params.temperature);
  if (Number.isFinite(temperature)) {
    dom.tempRange.value = String(temperature);
    setTemperatureFill();
  }
  const maxTokens = Number(params.max_tokens);
  if (Number.isFinite(maxTokens)) applyTokenBudget(maxTokens);
  const seed = params.seed;
  dom.seed.value = seed === null || seed === undefined ? '' : String(seed);
  showGenerationNote();
}

function syncTokenControl() {
  if (!dom.maxTokens || !dom.customTokens) return;
  const custom = dom.maxTokens.value === 'custom';
  dom.customTokens.hidden = !custom;
  dom.customTokens.disabled = state.running;
}

function applyTokenBudget(value) {
  if (!dom.maxTokens || !dom.customTokens) return;
  const selection = tokenSelection(value);
  if (selection.mode === 'custom') {
    dom.maxTokens.value = 'custom';
    dom.customTokens.value = String(selection.value);
  } else {
    dom.maxTokens.value = String(selection.value);
    dom.customTokens.value = '';
  }
  syncTokenControl();
}

function restoreTokenBudget() {
  let stored = '';
  try {
    stored = window.localStorage.getItem(TOKEN_STORAGE_KEY) || '';
  } catch {
    stored = '';
  }
  if (stored) applyTokenBudget(stored);
  else applyTokenBudget(dom.maxTokens.value || 20000);
}

function persistTokenBudget(value) {
  try {
    window.localStorage.setItem(TOKEN_STORAGE_KEY, String(value));
  } catch {
    /* private mode / disabled storage */
  }
}

function restoreCropPreference() {
  if (!dom.cropMargins) return;
  let stored = '';
  try {
    stored = window.localStorage.getItem(CROP_STORAGE_KEY) || '';
  } catch {
    stored = '';
  }
  dom.cropMargins.checked = stored !== '0';
}

function persistCropPreference() {
  if (!dom.cropMargins) return;
  try {
    window.localStorage.setItem(CROP_STORAGE_KEY, dom.cropMargins.checked ? '1' : '0');
  } catch {
    /* private mode / disabled storage */
  }
  scheduleCropPreview();
}

function tokenBudgetFromControls() {
  const resolved = resolveTokenBudget(dom.maxTokens.value, dom.customTokens.value);
  if (resolved === null) {
    toast(
      'warn',
      `Max tokens must be a whole number between ${fmt.number(TOKEN_MIN)} and ${fmt.number(TOKEN_MAX)}.`,
    );
    if (dom.maxTokens.value === 'custom') dom.customTokens.focus();
    else dom.maxTokens.focus();
    return null;
  }
  persistTokenBudget(resolved);
  applyTokenBudget(resolved);
  return resolved;
}

function readParams() {
  const temperature = Number(dom.tempRange.value);
  const rawSeed = dom.seed.value.trim();

  if (!Number.isFinite(temperature) || temperature < 0 || temperature > 1) {
    toast('warn', 'Temperature must be between 0 and 1.');
    dom.tempRange.focus();
    return null;
  }
  const maxTokens = tokenBudgetFromControls();
  if (maxTokens === null) return null;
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

function stopPreviewRequest() {
  const controller = state.preview.controller;
  state.preview.controller = null;
  if (controller) {
    try {
      controller.abort();
    } catch {
      /* already settled */
    }
  }
}

function hidePreviewError() {
  if (!dom.previewError) return;
  dom.previewError.hidden = true;
  dom.previewError.textContent = '';
}

function showPreviewError(message) {
  if (!dom.previewError) return;
  dom.previewError.textContent = String(message || '');
  dom.previewError.hidden = false;
}

/**
 * Make sure a persistent preview error is exposed before its text is set:
 * on mobile the error lives in the closed inspector, so open Setup first
 * (without stealing focus) and only then update the live alert.
 */
function revealPreviewError(message) {
  showPreviewError(message);
  if (state.inspectorTab !== 'setup') setInspectorTab('setup');
  if (isInspectorDrawer() && !document.body.classList.contains('inspector-open')) {
    setInspectorOpen(true, { focus: false });
  }
  window.requestAnimationFrame(() => {
    try {
      dom.previewError.scrollIntoView({ block: 'nearest' });
    } catch {
      /* detached */
    }
  });
}

/** Rejection before a preview can be requested (.txt, oversize). */
function rejectSelectedFile(message) {
  revealPreviewError(message);
  window.requestAnimationFrame(() => {
    if (dom.chooseFileBtn && !dom.chooseFileBtn.disabled) {
      dom.chooseFileBtn.focus({ preventScroll: false });
    }
  });
}

function releaseLoadedSource() {
  state.loadedSourceSeq += 1;
  if (state.loadedSourceController) {
    try {
      state.loadedSourceController.abort();
    } catch {
      /* already settled */
    }
    state.loadedSourceController = null;
  }
  if (state.loadedSource && state.loadedSource.url) {
    URL.revokeObjectURL(state.loadedSource.url);
  }
  state.loadedSource = null;
}

function clearLoadedTraceView() {
  state.loadedTraceId = '';
  state.loadedTraceTitle = '';
  releaseLoadedSource();
}

function releaseImage() {
  stopPreviewRequest();
  state.preview = {
    status: 'idle',
    url: '',
    width: 0,
    height: 0,
    alpha: false,
    fallback: false,
    fallbackPending: false,
    error: '',
    token: state.preview.token + 1,
    controller: null,
  };
  hidePreviewError();
  if (state.image) {
    clearUnderlay();
    if (state.image.url) URL.revokeObjectURL(state.image.url);
  }
  state.image = null;
}

function isCurrentPreview(token) {
  return Boolean(state.image && state.preview.token === token);
}

function failPreview(token, message) {
  if (!isCurrentPreview(token)) return;
  state.preview = {
    ...state.preview,
    status: 'error',
    url: '',
    width: 0,
    height: 0,
    alpha: false,
    fallback: false,
    fallbackPending: false,
    error: String(message || 'The preview could not be prepared.'),
    controller: null,
  };
  revealPreviewError(state.preview.error);
  updateFileUI();
  updateCanvasMeta();
  updateControls();
}

function completeBrowserFallback() {
  if (!state.image || !state.image.decoded) return false;
  if (!(state.image.width > 0 && state.image.height > 0)) return false;
  state.preview = {
    ...state.preview,
    status: 'ready',
    url: state.image.url,
    width: state.image.width,
    height: state.image.height,
    alpha: false,
    fallback: true,
    fallbackPending: false,
    error: '',
    controller: null,
  };
  hidePreviewError();
  updateFileUI();
  updateCanvasMeta();
  updateControls();
  return true;
}

function requestBrowserFallback(token) {
  if (!isCurrentPreview(token)) return;
  state.preview = {
    ...state.preview,
    fallbackPending: true,
    controller: null,
  };
  if (!state.image.decoded) {
    // The <img> load handler completes this fallback; the error handler fails
    // it for formats the browser genuinely cannot read (HEIC/AVIF on old servers).
    updateFileUI();
    return;
  }
  completeBrowserFallback();
}

async function requestPreview(file, token) {
  const controller = new AbortController();
  state.preview.controller = controller;
  let timedOut = false;
  const timeout = window.setTimeout(() => {
    timedOut = true;
    try {
      controller.abort();
    } catch {
      /* already settled */
    }
  }, PREVIEW_TIMEOUT_MS);
  const form = new FormData();
  form.append('image', file, file.name || 'image');

  try {
    const res = await fetch('/api/preview', {
      method: 'POST',
      body: form,
      cache: 'no-store',
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });
    if (!isCurrentPreview(token)) return;

    if (!res.ok) {
      const payload = await res.json().catch(() => null);
      if (!isCurrentPreview(token)) return;
      if (previewEndpointUnavailable(res.status)) {
        requestBrowserFallback(token);
      } else {
        failPreview(token, previewFailureCopy(res.status, payload));
      }
      return;
    }

    const payload = await res.json().catch(() => null);
    if (!isCurrentPreview(token)) return;
    const preview = normalizePreviewPayload(payload);
    if (!preview) {
      failPreview(token, 'The server returned an unusable preview. Try another image.');
      return;
    }
    state.preview = {
      ...state.preview,
      status: 'ready',
      url: preview.preview,
      width: preview.width,
      height: preview.height,
      alpha: preview.alpha,
      fallback: false,
      fallbackPending: false,
      error: '',
      controller: null,
    };
    hidePreviewError();
    if (state.image && state.underlayUrl === state.image.url) {
      // The browser may not decode HEIC/AVIF; use the server thumbnail behind
      // the live SVG instead of the broken object URL.
      showUnderlay(preview.preview, { full: state.underlayFull });
    }
    updateFileUI();
    updateCanvasMeta();
    updateControls();
  } catch (error) {
    if (!isCurrentPreview(token)) return;
    if (timedOut) {
      failPreview(token, 'Preparing the preview took too long. Try a smaller image.');
    } else if (error && error.name === 'AbortError') {
      // A newer selection or Clear superseded this request.
    } else {
      failPreview(
        token,
        'The preview could not be prepared. Check the studio server and try again.',
      );
    }
  } finally {
    window.clearTimeout(timeout);
    if (state.preview.controller === controller) state.preview.controller = null;
  }
}

function beginPreview(file) {
  stopReplay();
  stopPreviewRequest();
  const token = state.preview.token + 1;
  state.preview = {
    status: 'loading',
    url: '',
    width: 0,
    height: 0,
    alpha: false,
    fallback: false,
    fallbackPending: false,
    error: '',
    token,
    controller: null,
  };
  hidePreviewError();
  updateFileUI();
  updateCanvasMeta();
  updateControls();
  requestPreview(file, token);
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

function showUnderlay(url = state.underlayUrl, { full = false } = {}) {
  if (!url) return;
  state.underlayWanted = true;
  state.underlayFull = Boolean(full);
  dom.paperUnderlay.classList.toggle('is-full', state.underlayFull);
  if (full && dom.emptyState) dom.emptyState.hidden = true;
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
  state.underlayFull = false;
  dom.paperUnderlay.classList.remove('is-visible', 'is-full');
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
  state.underlayFull = false;
  dom.paperUnderlay.classList.remove('is-full');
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
  const loadedSource = !fileSource && !demoSource && state.loadedSource ? state.loadedSource : null;
  const source = fileSource || demoSource || loadedSource;
  const has = Boolean(source);
  syncEmptyState();

  if (dom.clearFile) dom.clearFile.hidden = !fileSource;
  if (dom.setupDropHint) {
    dom.setupDropHint.hidden = has;
    dom.setupDropHint.textContent = isDemoMode()
      ? 'Demo mode. Run the bundled demo from the top bar.'
      : 'Drop an image on the canvas, or paste anywhere.';
  }
  if (dom.chooseFileBtn) dom.chooseFileBtn.textContent = has ? 'Replace' : 'Choose';

  const showAlpha = Boolean(
    fileSource && state.preview.status === 'ready' && state.preview.alpha,
  );
  if (dom.alphaNote) {
    dom.alphaNote.hidden = !showAlpha;
    dom.alphaNote.textContent = ALPHA_NOTE;
  }

  if (!has) {
    dom.previewImg.removeAttribute('src');
    dom.previewImg.alt = '';
    dom.sourceThumb?.classList.remove('has-image');
    dom.fileName.textContent = 'No image selected';
    dom.fileMeta.textContent = isDemoMode()
      ? 'Uploads need a local model'
      : 'PNG · JPG · HEIC · AVIF · WEBP';
    dom.fileMeta.title = '';
    if (dom.imageHint) dom.imageHint.textContent = isDemoMode() ? 'Demo' : 'None';
    syncCompareUI();
    return;
  }

  let src = source.url || '';
  let fallback = false;
  if (fileSource && state.preview.status === 'ready' && state.preview.url) {
    src = state.preview.url;
    fallback = state.preview.fallback;
  }
  if (src) {
    if (dom.previewImg.getAttribute('src') !== src) {
      dom.previewImg.src = src;
      dom.previewImg.alt = demoSource
        ? 'Demo source image'
        : loadedSource
          ? 'Source image from the loaded trace'
          : `Preview of ${fileSource.file.name || 'the selected image'}`;
    }
    dom.sourceThumb?.classList.add('has-image');
  } else {
    dom.previewImg.removeAttribute('src');
    dom.previewImg.alt = '';
    dom.sourceThumb?.classList.remove('has-image');
  }

  if (demoSource) {
    dom.fileName.textContent = 'Demo source';
    const dims =
      demoSource.width && demoSource.height
        ? `${fmt.number(demoSource.width)} × ${fmt.number(demoSource.height)}`
        : 'bundled demo';
    dom.fileMeta.textContent = `${dims} · demo`;
    dom.fileMeta.title = dom.fileMeta.textContent;
    if (dom.imageHint) dom.imageHint.textContent = 'Demo';
    syncCompareUI();
    return;
  }

  if (loadedSource) {
    dom.fileName.textContent = loadedSource.name || 'Loaded source';
    const dims =
      loadedSource.width > 0 && loadedSource.height > 0
        ? `${fmt.number(loadedSource.width)} × ${fmt.number(loadedSource.height)}`
        : 'image';
    dom.fileMeta.textContent = dims;
    dom.fileMeta.title = dims;
    if (dom.imageHint) dom.imageHint.textContent = 'Loaded';
    syncCompareUI();
    return;
  }

  dom.fileName.textContent = fileSource.file.name || 'image';
  const metaText = previewMetaText({
    status: state.preview.status,
    width: state.preview.width || fileSource.width,
    height: state.preview.height || fileSource.height,
    bytes: fileSource.file.size,
    fallback,
  });
  dom.fileMeta.textContent = metaText;
  dom.fileMeta.title = metaText;
  if (dom.imageHint) {
    dom.imageHint.textContent =
      state.preview.status === 'loading'
        ? 'Loading'
        : state.preview.status === 'error'
          ? 'Error'
          : 'Ready';
  }
  syncCompareUI();
}

function clearOutput() {
  // Clearing the canvas must also clear the session's saved/edited documents;
  // otherwise the SVG/Edit tabs can repaint a deleted session over the empty
  // state (and Compare can resurrect it).
  clearSessionDocuments();
  state.pendingOps.length = 0;
  state.frameScheduled = false;
  state.outputResetForRun = false;
  clearUnderlay();
  clearCompleteFlash();
  state.code = '';
  state.codeChars = 0;
  state.codeTruncated = false;
  state.finalSvg = '';
  state.draftSvg = '';
  state.attempts = 1;
  state.libraryId = '';
  state.params = null;
  clearGenerationNote();
  state.invalid = false;
  state.validated = false;
  state.truncated = false;
  state.model = null;
  state.demo = false;
  state.backend = '';
  state.viewBox = '';
  state.warnings = [];
  state.activePhase = '';
  state.lastSeq = 0;
  state.serverNodes = 0;
  state.elapsed = 0;
  state.stats = { tokens: 0, tps: 0, bytes: 0, ttft: null, elements: 0 };
  state.jobId = '';
  state.jobShort = '';
  state.terminal = false;
  state.terminalType = '';
  state.errorActive = false;
  state.cancelRequested = false;
  resetCompareWorkspace();

  resetCodePane();
  resetStatsUI();
  resetTimeline();
  renderWarnings();
  renderSessionMeta(null);
  prepareFreshCanvas();

  syncEmptyState();
  dom.stage.classList.remove('is-running', 'is-complete');
  dom.stage.setAttribute('aria-busy', 'false');
  dom.paper.classList.remove('is-streaming');
  setPhase('Idle');
  dom.jobIdLabel.textContent = 'no job yet';
  setProgress(0);
  renderBackendStat();
  updateCanvasMeta();
  updateControls();
  clearToasts();
  renderStatus();
}

function selectFile(file) {
  if (!file) return;
  if (isDemoMode()) {
    toast('warn', DEMO_UPLOAD_REASON, 'Demo engine', { silent: true });
    announce(DEMO_UPLOAD_REASON);
    return;
  }
  if (state.running) {
    toast('warn', 'Cancel the current trace before changing the image.');
    return;
  }
  const type = String(file.type || '').toLowerCase();
  const name = String(file.name || '');
  const imageByName = /\.(png|jpe?g|webp|gif|bmp|tiff?|heic|heif|avif)$/i.test(name);
  const retainedName =
    state.image &&
    state.image.file &&
    state.image.file.name &&
    state.preview.status !== 'error'
      ? String(state.image.file.name)
      : '';
  const retainedClause = retainedName
    ? `${retainedName} is still selected.`
    : 'Nothing is selected.';
  if (!type.startsWith('image/') && !imageByName) {
    rejectSelectedFile(
      `${name || 'That file'} is not an image. Choose PNG, JPG, HEIC, WebP, GIF, BMP, TIFF, or AVIF. ${retainedClause}`,
    );
    return;
  }
  if (file.size > MAX_UPLOAD_BYTES) {
    rejectSelectedFile(
      `${name || 'That image'} is ${fmt.bytes(file.size)}; the limit is ${fmt.bytes(MAX_UPLOAD_BYTES)}. ${retainedClause}`,
    );
    return;
  }

  releaseImage();
  clearLoadedTraceView();
  state.demoPreview = null;
  const url = URL.createObjectURL(file);
  state.image = { file, url, width: 0, height: 0, decoded: false };
  state.errorActive = false;
  clearOutput();
  beginPreview(file);
  updateFileUI();
  showUnderlay(url, { full: true });
  updateCanvasMeta();
  renderStatus();
  updateControls();
}

function clearSelectedFile() {
  if (state.running) {
    toast('warn', 'Cancel the current trace before clearing the image.');
    return;
  }
  releaseImage();
  clearLoadedTraceView();
  state.demoPreview = null;
  dom.fileInput.value = '';
  clearOutput();
  updateFileUI();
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

/** Remove CSS that could restyle the host. Returns the number of removals. */
function hardenSvgRoot(root) {
  if (!root) return 0;
  let removed = 0;
  for (const el of Array.from(root.querySelectorAll('style'))) {
    el.remove();
    removed += 1;
  }
  for (const el of [root, ...root.querySelectorAll('*')]) {
    if (el.hasAttribute && el.hasAttribute('style')) {
      el.removeAttribute('style');
      removed += 1;
    }
  }
  return removed;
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

/** Bytes/elements of the *artifact* the user can inspect and export. */
function artifactTelemetry(svgText) {
  const text = String(svgText || '');
  const bytes = new TextEncoder().encode(text).length;
  if (!text.trim()) return { bytes: 0, elements: 0 };
  try {
    return { bytes, elements: countElements(parseSvgText(text)) };
  } catch {
    return { bytes, elements: 0 };
  }
}

/* ------------------------------------------------------------------ */
/* Stats, code pane, timeline                                          */
/* ------------------------------------------------------------------ */

function artifactCharCount() {
  const text = state.finalSvg || state.editSvg || state.draftSvg || state.savedSvg || '';
  return text.length;
}

function updateStatsUI() {
  const stats = state.stats;
  const speed = stats.tps > 0 ? (stats.tps < 10 ? stats.tps.toFixed(1) : fmt.number(Math.round(stats.tps))) : '—';
  if (dom.liveTokens) dom.liveTokens.textContent = fmt.number(stats.tokens);
  if (dom.liveSpeed) {
    dom.liveSpeed.textContent = speed === '—' ? '—' : `${speed} t/s`;
    dom.liveSpeed.title = speed === '—' ? 'Generation speed' : `${speed} tokens per second`;
  }
  if (dom.liveElements) {
    dom.liveElements.textContent = fmt.number(stats.elements);
    if (!uiCache.streamHint) dom.liveElements.title = 'Elements in the current SVG';
  }

  if (dom.statTtft) dom.statTtft.textContent = fmt.ttft(stats.ttft);
  if (dom.statTotal) {
    dom.statTotal.textContent = state.elapsed > 0 ? fmt.clock(state.elapsed) : '—';
    dom.statTotal.title = state.running ? 'Elapsed run time' : 'Final run time';
  }
  if (dom.statChars) dom.statChars.textContent = fmt.number(artifactCharCount());
  if (dom.statAttempts) dom.statAttempts.textContent = fmt.number(state.attempts || 1);
  if (dom.statBytes) {
    dom.statBytes.textContent = `SVG ${fmt.bytes(stats.bytes)}`;
    dom.statBytes.title = 'Final SVG document size (UTF-8 bytes)';
    dom.statBytes.setAttribute(
      'aria-label',
      `Final SVG document size: ${fmt.bytes(stats.bytes)}`,
    );
  }
  if (dom.svgSizeLabel) {
    dom.svgSizeLabel.textContent = stats.bytes > 0 ? fmt.bytes(stats.bytes) : '—';
    dom.svgSizeLabel.title = stats.bytes > 0 ? 'Final SVG document size' : 'No SVG yet';
  }
}

function resetStatsUI() {
  updateStatsUI();
}

function setProgress(ratio) {
  const clamped = Math.max(0, Math.min(1, Number.isFinite(ratio) ? ratio : 0));
  dom.progressBar.style.width = `${clamped * 100}%`;
}

function sourceTraceAvailable() {
  return Boolean(state.rawTrace || state.traceReady || state.traceLoading || state.running);
}

function sourceTabAvailable(tab) {
  if (tab === 'trace') return sourceTraceAvailable();
  if (tab === 'svg') return Boolean(state.savedSvg);
  if (tab === 'edit') return Boolean(state.savedSvg) && !state.running && !state.starting;
  return false;
}

function currentSourceText() {
  if (state.sourceTab === 'trace') return state.rawTrace;
  if (state.sourceTab === 'edit' && state.editor.instance) {
    return state.editor.instance.getValue();
  }
  return activeSourceDoc();
}

function syncInspectorTabs() {
  const editOn = sourceTabAvailable('edit');
  if (state.inspectorTab === 'edit' && (!editOn || state.sourceTab !== 'edit')) {
    state.inspectorTab = 'code';
  }
  const active = state.inspectorTab;
  const tabs = [
    [dom.setupTab, 'setup'],
    [dom.codeTab, 'code'],
    [dom.editTab, 'edit'],
    [dom.metricsTab, 'metrics'],
  ];
  for (const [el, tab] of tabs) {
    if (!el) continue;
    const isActive = active === tab;
    el.classList.toggle('is-active', isActive);
    el.setAttribute('aria-selected', String(isActive));
    el.tabIndex = isActive ? 0 : -1;
    if (tab === 'edit') {
      el.disabled = !editOn;
      el.setAttribute('aria-disabled', String(!editOn));
    }
  }
  if (dom.inspectorBody) {
    dom.inspectorBody.setAttribute(
      'aria-labelledby',
      active === 'setup'
        ? 'setupTab'
        : active === 'edit'
          ? 'editTab'
          : active === 'metrics'
            ? 'metricsTab'
            : 'codeTab',
    );
  }
  if (dom.setupPanel) dom.setupPanel.hidden = active !== 'setup';
  if (dom.sourcePanel) {
    dom.sourcePanel.hidden = active !== 'code' && active !== 'edit';
    dom.sourcePanel.classList.toggle('is-editing', active === 'edit');
  }
  if (dom.metricsPanel) dom.metricsPanel.hidden = active !== 'metrics';
  if (dom.sourceTabs) dom.sourceTabs.hidden = active === 'edit';
  if (dom.sourceToolbar) {
    dom.sourceToolbar.hidden =
      active === 'code' && !state.savedSvg && !sourceTraceAvailable();
  }
  if (dom.editBanner) dom.editBanner.hidden = active !== 'edit';
  document.body.classList.toggle('inspector-setup', active === 'setup');
  document.body.classList.toggle('inspector-metrics', active === 'metrics');
  document.body.classList.toggle('inspector-editing', active === 'edit');
  if (active === 'code' || active === 'edit') measureEditorSoon();
}

function syncSourceTabs() {
  const drawOn = sourceTabAvailable('trace');
  const svgOn = sourceTabAvailable('svg');
  if (!sourceTabAvailable(state.sourceTab)) {
    // An empty studio keeps the Code tab on the SVG surface. Falling back to
    // Draw here made the body source-live and hid the export group before the
    // first trace, which is the opposite of the export hierarchy we want.
    state.sourceTab = svgOn ? 'svg' : drawOn ? 'trace' : 'svg';
  }
  if (state.sourceTab !== 'edit') state.lastCodeTab = state.sourceTab;
  const setTab = (el, available, active) => {
    if (!el) return;
    el.hidden = !available;
    el.classList.toggle('is-active', active);
    el.setAttribute('aria-selected', String(active));
    el.tabIndex = active ? 0 : -1;
  };
  setTab(dom.traceTab, drawOn, state.sourceTab === 'trace');
  setTab(dom.svgTab, svgOn, state.sourceTab === 'svg');
  const labelledBy =
    state.sourceTab === 'edit' ? 'svgTab' : state.sourceTab === 'trace' ? 'traceTab' : 'svgTab';
  if (dom.sourcePane) dom.sourcePane.setAttribute('aria-labelledby', labelledBy);
  if (dom.sourceScroll) {
    dom.sourceScroll.setAttribute(
      'aria-label',
      state.sourceTab === 'trace' ? 'Raw model stream' : 'SVG source',
    );
    dom.sourceScroll.classList.toggle('is-trace', state.sourceTab === 'trace');
  }
  if (dom.traceAttempt) {
    const multiple = state.sourceTab === 'trace' && state.attempts > 1;
    dom.traceAttempt.hidden = !multiple;
    dom.traceAttempt.textContent = multiple
      ? `Attempt ${state.attempts} of ${state.attempts}`
      : '';
    dom.traceAttempt.title = multiple
      ? `Attempt ${state.attempts} of ${state.attempts} — final model stream (attempt 1 not saved)`
      : '';
  }
  document.body.classList.toggle('source-live', state.sourceTab === 'trace');
  document.body.classList.toggle(
    'is-editing-source',
    state.inspectorTab === 'edit' && state.sourceTab === 'edit',
  );
  if (dom.canvasSource) {
    const labels = { trace: 'Draw', svg: 'SVG', edit: 'Edit' };
    dom.canvasSource.hidden = !state.savedSvg || state.sourceTab === 'svg';
    dom.canvasSource.textContent = labels[state.sourceTab] || '';
    dom.canvasSource.title =
      state.sourceTab === 'edit'
        ? 'Canvas shows the saved edit'
        : state.sourceTab === 'svg'
          ? 'Canvas shows the saved SVG'
          : 'Canvas shows the saved drawing';
  }
  syncEditBadge();
  syncLiveIndicator();
  syncReplayControls();
  syncEditorControls();
  syncInspectorTabs();
  syncCompareUI();
  updateCodeMeta();
}

function updateCodeMeta() {
  const text = currentSourceText();
  const chars = text.length;
  const held = state.sourceTab === 'edit' && state.editor.mounted && !state.editor.valid;
  if (dom.sourceMeta) {
    dom.sourceMeta.textContent = `${fmt.number(chars)} chars`;
    dom.sourceMeta.hidden = state.sourceTab === 'trace';
  }
  const editing = state.inspectorTab === 'edit';
  if (dom.sourceTabs) dom.sourceTabs.hidden = editing;
  if (dom.copySourceBtn) {
    dom.copySourceBtn.disabled = !chars || held || state.sourceTab === 'trace';
    dom.copySourceBtn.title = held ? 'Fix the error to copy' : 'Copy code';
    dom.copySourceBtn.setAttribute(
      'aria-label',
      held ? 'Copy disabled while the preview is held' : chars ? 'Copy code' : 'No code yet',
    );
  }
  if (dom.copyBtn) dom.copyBtn.disabled = !state.finalSvg || state.sourceTab === 'trace';
}

function abortTraceFetch() {
  if (state.traceController) {
    try {
      state.traceController.abort();
    } catch {
      /* already settled */
    }
    state.traceController = null;
  }
  state.traceLoading = false;
}

function resetCodePane() {
  abortTraceFetch();
  state.code = '';
  state.codeChars = 0;
  state.codeTruncated = false;
  state.rawTrace = '';
  state.rawTraceId = '';
  state.rawTraceTruncated = false;
  state.traceReady = false;
  state.sourceTab = 'svg';
  state.lastCodeTab = 'svg';
  if (state.inspectorTab === 'edit') state.inspectorTab = 'code';
  if (dom.codePane) dom.codePane.textContent = '';
  if (dom.sourceScroll) dom.sourceScroll.scrollTop = 0;
  syncSourceTabs();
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
  if (state.sourceTab === 'trace') renderSourcePane();
  else updateCodeMeta();
}

function cacheTrace(key, text) {
  if (!key) return;
  const id = String(key);
  if (state.traceCache.has(id)) state.traceCache.delete(id);
  state.traceCache.set(id, text);
  while (state.traceCache.size > 8) {
    const oldest = state.traceCache.keys().next().value;
    state.traceCache.delete(oldest);
  }
}

function applyTrace(key, text, truncated = false) {
  const id = String(key);
  let value = typeof text === 'string' ? text : '';
  let capped = Boolean(truncated);
  if (value.length > MAX_CODE_CHARS) {
    value = value.slice(-MAX_CODE_CHARS);
    capped = true;
  }
  cacheTrace(id, value);
  if (String(state.libraryId) !== id) return;
  state.rawTrace = value;
  state.rawTraceId = id;
  state.rawTraceTruncated = capped;
  state.traceReady = Boolean(value);
  if (!state.traceReady && state.sourceTab === 'trace') state.sourceTab = 'svg';
  syncSourceTabs();
  if (state.sourceTab === 'trace') {
    renderSourcePane();
    window.requestAnimationFrame(() => {
      try {
        dom.sourceScroll.scrollIntoView({ block: 'nearest' });
      } catch {
        /* detached inspector */
      }
    });
  } else {
    updateCodeMeta();
  }
}

async function loadSessionTrace(id) {
  const key = String(id || '');
  if (!key || state.traceLoading) return;
  if (state.traceCache.has(key)) {
    applyTrace(key, state.traceCache.get(key));
    return;
  }
  const controller = new AbortController();
  state.traceController = controller;
  state.traceLoading = true;
  updateCodeMeta();
  try {
    const res = await fetch(`/api/library/${encodeURIComponent(key)}/trace`, {
      method: 'GET',
      cache: 'no-store',
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`trace ${res.status}`);
    const payload = await res.json();
    if (String(state.libraryId) !== key) return;
    applyTrace(
      key,
      payload && typeof payload.text === 'string' ? payload.text : '',
      Boolean(payload && (payload.capped === true || payload.truncated === true)),
    );
  } catch (error) {
    if (error && error.name === 'AbortError') return;
    if (String(state.libraryId) !== key) return;
    state.rawTrace = '';
    state.rawTraceId = '';
    state.rawTraceTruncated = false;
    state.traceReady = false;
    if (state.sourceTab === 'trace') state.sourceTab = 'svg';
    syncSourceTabs();
    renderSourcePane();
    toast('warn', 'The raw token trace for this session is unavailable.');
  } finally {
    if (state.traceController === controller) {
      state.traceController = null;
      state.traceLoading = false;
      if (String(state.libraryId) === key) {
        syncSourceTabs();
        updateCodeMeta();
      }
    }
  }
}

function renderSourcePane() {
  if (state.sourceTab === 'trace') {
    if (dom.codePane) dom.codePane.textContent = state.rawTrace;
    if (dom.sourceScroll) dom.sourceScroll.hidden = false;
    if (dom.editorWrap) dom.editorWrap.hidden = true;
    destroyEditor();
  } else {
    if (dom.sourceScroll) dom.sourceScroll.hidden = true;
    syncEditorSurface();
  }
  updateCodeMeta();
}

function measureEditorSoon() {
  window.requestAnimationFrame(() => {
    const instance = state.editor.instance;
    if (instance && typeof instance.measure === 'function') instance.measure();
  });
}

function revealSourcePane(tab) {
  const show = () => {
    try {
      const target = tab === 'edit' || tab === 'svg' ? dom.editorStatus : dom.sourceScroll;
      (target || dom.sourcePanel).scrollIntoView({ block: 'nearest' });
    } catch {
      /* detached inspector */
    }
  };
  window.requestAnimationFrame(show);
  // CodeMirror measures after the first frame; re-reveal once it has height.
  window.setTimeout(show, 180);
  measureEditorSoon();
}

function setSourceTab(tab, { focus = false, reveal = false, inspector = true } = {}) {
  const next = sourceTabAvailable(tab)
    ? tab
    : sourceTabAvailable('svg')
      ? 'svg'
      : 'trace';
  if (next === state.sourceTab && state.editor.tab === next) {
    if (next !== 'edit') state.lastCodeTab = next;
    if (inspector) state.inspectorTab = next === 'edit' ? 'edit' : 'code';
    syncSourceTabs();
    renderSourcePane();
    if (focus) {
      const el = next === 'trace' ? dom.traceTab : next === 'edit' ? dom.editTab : dom.svgTab;
      el?.focus();
    }
    if (reveal) revealSourcePane(next);
    return;
  }
  flushEditSave();
  if (next !== 'trace' && state.replay.running) stopReplay();
  if (next === 'svg') clearSvgReady();
  if (state.sourceTab === 'edit' && next !== 'edit') {
    // Leaving Edit discards an invalid draft; the last valid edit is kept.
    if (state.editor.instance && !state.editor.valid) {
      state.editor.valid = true;
      state.editor.error = null;
      state.editor.removed = 0;
      hideEditorError();
      hidePreviewHeld();
    }
    hideSelection();
  }
  state.sourceTab = next;
  if (next !== 'edit') state.lastCodeTab = next;
  if (inspector) state.inspectorTab = next === 'edit' ? 'edit' : 'code';
  if (next !== 'trace') {
    paintDoc(activeSourceDoc());
  } else if (!state.running) {
    paintDoc(state.savedSvg);
  }
  syncSourceTabs();
  renderSourcePane();
  if (focus) {
    const el = next === 'trace' ? dom.traceTab : next === 'edit' ? dom.editTab : dom.svgTab;
    el?.focus();
  }
  if (reveal) revealSourcePane(next);
  if (next === 'trace') {
    window.requestAnimationFrame(() => {
      try {
        dom.sourceScroll.scrollIntoView({ block: 'nearest' });
      } catch {
        /* detached inspector */
      }
    });
    if (state.libraryId && !state.rawTrace && !state.traceLoading) {
      loadSessionTrace(state.libraryId);
    }
  }
}

function setInspectorTab(tab, { focus = false, reveal = false } = {}) {
  const editOn = sourceTabAvailable('edit');
  const next = tab === 'edit' && !editOn ? 'code' : tab;
  if (next === 'setup') {
    if (state.sourceTab === 'edit') flushEditSave();
    state.inspectorTab = 'setup';
    syncSourceTabs();
    if (focus) dom.setupTab?.focus();
    return;
  }
  if (next === 'metrics') {
    if (state.sourceTab === 'edit') {
      flushEditSave();
      setSourceTab(state.lastCodeTab || 'svg', { inspector: false });
    }
    state.inspectorTab = 'metrics';
    syncSourceTabs();
    if (focus) dom.metricsTab?.focus();
    return;
  }
  if (next === 'edit') {
    setSourceTab('edit', { focus, reveal, inspector: false });
    state.inspectorTab = 'edit';
    syncSourceTabs();
    if (focus) dom.editTab?.focus();
    return;
  }
  if (state.sourceTab === 'edit') {
    flushEditSave();
    setSourceTab(state.lastCodeTab || 'svg', { inspector: false });
  }
  state.inspectorTab = 'code';
  syncSourceTabs();
  if (focus) dom.codeTab?.focus();
  if (reveal) revealSourcePane(state.sourceTab);
}

/* ------------------------------------------------------------------ */
/* Live indicator, cleaned-document check, and replay                  */
/* ------------------------------------------------------------------ */

/* The tab pulses only while tokens are actually arriving: not while the
   queue waits, not during vision encode, and not on a finished session. */
function syncLiveIndicator() {
  const live = Boolean(state.running && !state.terminal && state.firstTokenAt);
  if (live === state.liveIndicator) return;
  state.liveIndicator = live;
  if (dom.liveDot) dom.liveDot.hidden = !live;
  if (dom.traceTab) dom.traceTab.classList.toggle('is-live', live);
}

function clearSvgReady() {
  if (state.svgReadyTimer) {
    window.clearTimeout(state.svgReadyTimer);
    state.svgReadyTimer = 0;
  }
  if (!dom.svgReady) return;
  dom.svgReady.hidden = true;
  dom.svgReady.classList.remove('is-pop');
}

/* Cleanup finished: draw the eye to the cleaned document exactly once. */
function flashSvgReady() {
  if (!dom.svgReady) return;
  clearSvgReady();
  dom.svgReady.hidden = false;
  // Restart the keyframes even when the previous flash is still fading.
  void dom.svgReady.offsetWidth;
  dom.svgReady.classList.add('is-pop');
  state.svgReadyTimer = window.setTimeout(() => {
    state.svgReadyTimer = 0;
    if (!dom.svgReady) return;
    dom.svgReady.hidden = true;
    dom.svgReady.classList.remove('is-pop');
  }, 4000);
}

const REPLAY_SPEEDS = [1, 2, 4];

function readReplaySpeed() {
  try {
    const stored = Number(window.localStorage.getItem('vixel.replaySpeed'));
    return REPLAY_SPEEDS.includes(stored) ? stored : 1;
  } catch {
    return 1;
  }
}

function setReplaySpeed(speed) {
  const next = REPLAY_SPEEDS.includes(Number(speed)) ? Number(speed) : 1;
  state.replay.speed = next;
  try {
    window.localStorage.setItem('vixel.replaySpeed', String(next));
  } catch {
    /* private mode: the speed simply does not persist */
  }
  syncReplayControls();
}

function isReplaying() {
  return Boolean(state.replay.running || state.replay.loading);
}

function replayAvailable() {
  return Boolean(
    state.sourceTab === 'trace' &&
      state.libraryId &&
      state.traceReady &&
      !state.traceLoading &&
      !state.running &&
      !state.starting,
  );
}

function syncReplayControls() {
  if (!dom.replayControls) return;
  const visible = state.sourceTab === 'trace' && Boolean(state.libraryId);
  dom.replayControls.hidden = !visible;
  if (!visible) return;
  const playing = state.replay.running;
  dom.replayPlayBtn.disabled = state.replay.loading || (!playing && !replayAvailable());
  dom.replayPlayBtn.classList.toggle('is-playing', playing);
  const label = playing ? 'Stop replay' : 'Replay drawing';
  dom.replayPlayBtn.setAttribute('aria-label', label);
  dom.replayPlayBtn.title = label;
  for (const btn of dom.replaySpeedBtns) {
    btn.disabled = playing || state.replay.loading;
    btn.setAttribute(
      'aria-pressed',
      String(Number(btn.dataset.speed) === state.replay.speed),
    );
  }
}

async function startReplay() {
  if (isReplaying() || state.running || state.starting) return;
  const id = state.libraryId ? String(state.libraryId) : '';
  if (!id || !state.finalSvg) return;
  state.replay.loading = true;
  syncReplayControls();
  updateControls();
  try {
    const request = fetch(`/api/library/${encodeURIComponent(id)}/replay`, {
      method: 'GET',
      cache: 'no-store',
      headers: { Accept: 'application/json' },
    });
    let trace = state.rawTrace;
    if (!trace) {
      await loadSessionTrace(id);
      trace = state.rawTrace;
    }
    if (String(state.libraryId) !== id) return;
    if (!trace || state.sourceTab !== 'trace') {
      throw new Error('no raw stream');
    }
    const res = await request;
    if (!res.ok) throw new Error(`replay ${res.status}`);
    const payload = await res.json();
    if (String(state.libraryId) !== id) return;
    beginReplay(payload, trace);
  } catch {
    if (state.sourceTab === 'trace' && String(state.libraryId) === id) {
      toast('warn', 'This session’s drawing could not be replayed. The canvas is unchanged.');
    }
  } finally {
    state.replay.loading = false;
    syncReplayControls();
    updateControls();
  }
}

function beginReplay(payload, trace) {
  const frames = payload && Array.isArray(payload.frames) ? payload.frames : [];
  if (!frames.length) {
    toast('warn', 'This session has no saved drawing frames to replay.');
    return;
  }
  if (!state.finalSvg) return;

  state.replay.running = true;
  state.replay.frames = frames;
  state.replay.tps = Number(payload.tps) > 0 ? Number(payload.tps) : 120;
  state.replay.fullTrace = trace || '';
  state.replay.finalSvg = state.finalSvg;
  state.replay.applied = 0;
  state.replay.shownChars = 0;
  state.replay.startedAt = performance.now();
  state.replay.raf = 0;

  prepareFreshCanvas();
  state.pendingOps.length = 0;
  state.frameScheduled = false;
  state.code = '';
  state.codeChars = 0;
  state.codeTruncated = false;
  state.rawTrace = '';
  state.rawTraceId = String(state.libraryId || '');
  state.rawTraceTruncated = false;
  state.traceReady = true;
  dom.codePane.textContent = '';
  setProgress(0);
  dom.canvasMeta.textContent = 'SOURCE 2048² · replay';
  dom.stage.classList.add('is-replaying');
  updateCodeMeta();
  updateControls();
  renderStatus();
  syncReplayControls();
  announce('Replaying the saved drawing.');
  state.replay.raf = window.requestAnimationFrame(tickReplay);
}

function tickReplay(now) {
  const replay = state.replay;
  if (!replay.running) return;
  const speed = replay.speed || 1;
  const target = ((now - replay.startedAt) / 1000) * replay.tps * speed;
  while (replay.applied < replay.frames.length && replay.frames[replay.applied].n <= target) {
    const frame = replay.frames[replay.applied];
    replay.applied += 1;
    if (Array.isArray(frame.ops) && frame.ops.length) enqueueOps(frame.ops);
    const chars = Number(frame.c) || 0;
    if (chars > replay.shownChars) {
      const chunk = replay.fullTrace.slice(replay.shownChars, chars);
      replay.shownChars = chars;
      if (chunk) {
        appendRawTrace(chunk);
        appendCode(chunk);
      }
    }
  }
  setProgress(replay.frames.length ? replay.applied / replay.frames.length : 1);
  if (replay.applied < replay.frames.length) {
    replay.raf = window.requestAnimationFrame(tickReplay);
  } else {
    endReplay();
  }
}

/* Put the cleaned document back on the canvas and the full stream back in the
   pane, whether the replay finished, was stopped, or the tab changed. */
function paintReplayResult() {
  const replay = state.replay;
  const finalSvg = replay.finalSvg || state.finalSvg;
  if (finalSvg) {
    try {
      const root = parseSvgText(finalSvg);
      hardenSvgRoot(root);
      swapStageRoot(root);
      state.finalSvg = finalSvg;
      state.stats.elements = countElements(root);
    } catch {
      /* keep the replayed tree rather than blanking the canvas */
    }
  }
  const full = replay.fullTrace || '';
  const pinned = codeIsPinned();
  state.rawTrace = full;
  state.code = full;
  state.codeChars = full.length;
  state.codeTruncated = false;
  state.rawTraceTruncated = false;
  state.traceReady = Boolean(full);
  dom.codePane.textContent = full;
  if (pinned) {
    dom.sourceScroll.scrollTop = dom.sourceScroll.scrollHeight;
  }
  updateCodeMeta();
  updateStatsUI();
  updateCanvasMeta();
}

function endReplay() {
  const replay = state.replay;
  if (replay.raf) {
    window.cancelAnimationFrame(replay.raf);
    replay.raf = 0;
  }
  const hadReplay = Boolean(replay.running || replay.frames);
  replay.running = false;
  replay.loading = false;
  if (!hadReplay) return;
  flushPendingNow();
  paintReplayResult();
  replay.frames = null;
  replay.applied = 0;
  replay.shownChars = 0;
  replay.fullTrace = '';
  replay.finalSvg = '';
  dom.stage.classList.remove('is-replaying');
  setProgress(1);
  updateControls();
  syncSourceTabs();
  renderStatus();
}

function stopReplay() {
  if (state.replay.loading) state.replay.loading = false;
  if (state.replay.running) endReplay();
  else {
    syncReplayControls();
    updateControls();
  }
}

/* ------------------------------------------------------------------ */
/* SVG source: Draw / SVG / Edit                                       */
/* ------------------------------------------------------------------ */

const EDIT_DEBOUNCE_MS = 250;
const SAVE_DEBOUNCE_MS = 700;
const EDIT_MAX_CHARS = 80_000;
const EDIT_MAX_DEPTH = 160;
const SVG_EDIT_TAGS = new Set([
  'svg', 'g', 'defs', 'symbol', 'use', 'path', 'rect', 'circle', 'ellipse',
  'line', 'polyline', 'polygon', 'text', 'tspan', 'textpath', 'title', 'desc',
  'style', 'lineargradient', 'radialgradient', 'stop', 'pattern', 'clippath',
  'mask', 'filter', 'fegaussianblur', 'feoffset', 'feblend', 'fecolormatrix',
  'femerge', 'femergenode', 'fecomposite', 'feflood', 'feturbulence',
  'fedisplacementmap', 'femorphology', 'fedropshadow', 'marker', 'image',
]);

function isEditingSource() {
  return state.sourceTab === 'edit';
}

function activeSourceDoc() {
  return isEditingSource() ? state.editSvg || state.savedSvg : state.savedSvg;
}

function svgEditorAvailable() {
  return Boolean(
    state.savedSvg &&
      (state.sourceTab === 'svg' || state.sourceTab === 'edit') &&
      !state.running &&
      !state.starting,
  );
}

/** Install the documents a session (or a finished run) owns. */
function setSessionDocuments(saved, edit = '') {
  state.savedSvg = String(saved || '');
  state.editSvg = String(edit || '');
  state.editor.lastSaved = state.editSvg;
  state.editor.saveState = state.editSvg ? 'saved' : 'idle';
  state.editor.valid = true;
  state.editor.error = null;
  state.editor.removed = 0;
  syncEditBadge();
}

function clearSessionDocuments() {
  if (state.editor.saveTimer) {
    window.clearTimeout(state.editor.saveTimer);
    state.editor.saveTimer = 0;
  }
  state.savedSvg = '';
  state.editSvg = '';
  state.editor.pendingSaveText = null;
  state.editor.lastSaved = '';
  state.editor.saveState = 'idle';
  state.editor.valid = true;
  state.editor.error = null;
  state.editor.removed = 0;
  destroyEditor();
  syncEditBadge();
}

function syncEditBadge() {
  const edited = Boolean(state.editSvg) && state.editSvg !== state.savedSvg;
  if (dom.editedDot) dom.editedDot.hidden = !edited;
  if (dom.editedSr) dom.editedSr.hidden = !edited;
}

function destroyEditor() {
  if (state.editor.pendingApply) {
    window.clearTimeout(state.editor.pendingApply);
    state.editor.pendingApply = 0;
  }
  if (state.editor.instance) {
    try {
      state.editor.instance.destroy();
    } catch {
      /* detached editor */
    }
    state.editor.instance = null;
  }
  state.editor.mounted = false;
  state.editor.tab = null;
  state.editor.map = null;
  state.editor.hoverLine = null;
  // A destroyed editor cannot still be "invalid". Reset the validity state
  // here so loading a session (or leaving a held draft) never leaves the next
  // read-only editor / footer stuck on "Invalid · Preview held".
  state.editor.valid = true;
  state.editor.error = null;
  state.editor.removed = 0;
  state.editor.sanitized = 0;
  state.editor.sanitizedMessage = '';
  state.editor.held = false;
  if (dom.editorHost) dom.editorHost.replaceChildren();
  if (dom.editorWrap) {
    dom.editorWrap.hidden = true;
    dom.editorWrap.classList.remove('is-invalid', 'is-saved', 'is-dirty', 'is-editing');
  }
  if (dom.editorError) dom.editorError.hidden = true;
  if (dom.editorSanitize) dom.editorSanitize.hidden = true;
  if (dom.previewHeld) dom.previewHeld.hidden = true;
  if (dom.sourceScroll) dom.sourceScroll.hidden = false;
  hideHoverHighlight();
  hideSelection();
  syncEditorControls();
}

function syncEditorSurface() {
  if (!svgEditorAvailable()) {
    if (state.editor.instance) destroyEditor();
    if (dom.editorWrap) dom.editorWrap.hidden = true;
    if (dom.sourceScroll) dom.sourceScroll.hidden = state.sourceTab === 'trace';
    syncEditorControls();
    return;
  }
  const tab = state.sourceTab;
  if (state.editor.instance && state.editor.tab === tab) {
    if (dom.editorWrap) dom.editorWrap.hidden = false;
    if (dom.sourceScroll) dom.sourceScroll.hidden = true;
    updateEditorStatus();
    syncEditorControls();
    return;
  }
  if (state.editor.instance) destroyEditor();
  mountEditor(tab);
}

function mountEditor(tab) {
  const editable = tab === 'edit';
  const doc = editable ? state.editSvg || state.savedSvg : state.savedSvg;
  state.editor.instance = createSvgEditor({
    parent: dom.editorHost,
    doc,
    editable,
    onChange: handleEditorChange,
    onHoverLine: handleEditorHover,
    onCursor: handleEditorCursor,
    onHistory: updateUndoRedo,
    onTooLarge: (limit) =>
      toast('warn', `Too large to edit (max ${fmt.number(limit)} characters).`, 'Too large', {
        editor: true,
      }),
    onTooDeep: (limit) =>
      toast('warn', `Too deeply nested to edit (max ${limit} levels).`, 'Too deep', {
        editor: true,
      }),
    maxChars: EDIT_MAX_CHARS,
    maxDepth: EDIT_MAX_DEPTH,
  });
  state.editor.tab = tab;
  state.editor.mounted = true;
  state.editor.map = buildSvgMap(dom.liveSvg, doc);
  if (dom.editorWrap) dom.editorWrap.hidden = false;
  if (dom.sourceScroll) dom.sourceScroll.hidden = true;
  updateEditorStatus();
  refreshLayersPanel();
  syncEditorControls();
  updateUndoRedo();
  updateCodeMeta();
  measureEditorSoon();
  if (
    tab === 'edit' &&
    window.matchMedia('(max-width: 1100px)').matches
  ) {
    window.requestAnimationFrame(() => {
      try {
        dom.editorStatus?.scrollIntoView({ block: 'nearest' });
      } catch {
        /* detached inspector */
      }
    });
  }
}

function syncEditorControls() {
  const editing = state.sourceTab === 'edit';
  const hasDoc = Boolean(state.savedSvg);
  if (dom.copySourceBtn) dom.copySourceBtn.hidden = state.sourceTab === 'trace';
  if (dom.editorUndoBtn) dom.editorUndoBtn.hidden = !editing;
  if (dom.editorRedoBtn) dom.editorRedoBtn.hidden = !editing;
  if (dom.editorResetBtn) {
    dom.editorResetBtn.hidden = !editing || !state.editSvg;
    dom.editorResetBtn.disabled = !state.editSvg;
  }
  syncLayersPanel();
  if (!hasDoc) {
    if (dom.editorUndoBtn) dom.editorUndoBtn.hidden = true;
    if (dom.editorRedoBtn) dom.editorRedoBtn.hidden = true;
    if (dom.editorResetBtn) dom.editorResetBtn.hidden = true;
  }
}

/* --------------------------------------------------------------- saving */

function scheduleEditSave(text) {
  state.editor.pendingSaveText = text;
  state.editor.saveState = 'dirty';
  if (state.editor.saveTimer) window.clearTimeout(state.editor.saveTimer);
  state.editor.saveTimer = window.setTimeout(() => {
    state.editor.saveTimer = 0;
    saveEditNow();
  }, SAVE_DEBOUNCE_MS);
  updateEditorStatus();
}

function flushEditSave() {
  if (!state.editor.saveTimer) return;
  window.clearTimeout(state.editor.saveTimer);
  state.editor.saveTimer = 0;
  saveEditNow();
}

async function saveEditNow() {
  const text = state.editor.pendingSaveText;
  const id = state.libraryId ? String(state.libraryId) : '';
  if (!id) {
    state.editor.saveState = 'local';
    updateEditorStatus();
    return;
  }
  if (text == null || text === state.editor.lastSaved) {
    state.editor.saveState = state.editor.lastSaved ? 'saved' : 'idle';
    updateEditorStatus();
    return;
  }
  state.editor.saveState = 'saving';
  updateEditorStatus();
  const seq = state.editor.saveSeq + 1;
  state.editor.saveSeq = seq;
  const request = (async () => {
    try {
      const res = await fetch(`/api/library/${encodeURIComponent(id)}/edit`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ svg: text }),
      });
      if (seq !== state.editor.saveSeq) return;
      if (!res.ok) throw new Error(`save ${res.status}`);
      state.editor.lastSaved = text;
      state.editor.pendingSaveText = null;
      state.editor.saveState = 'saved';
    } catch {
      if (seq !== state.editor.saveSeq) return;
      state.editor.saveState = 'error';
    } finally {
      if (state.editor.savePromise === request) state.editor.savePromise = null;
      updateEditorStatus();
    }
  })();
  state.editor.savePromise = request;
  await request;
}

/* --------------------------------------------------------------- drafts */

function handleEditorChange(text) {
  if (state.sourceTab !== 'edit') return;
  if (state.editor.pendingApply) window.clearTimeout(state.editor.pendingApply);
  state.editor.pendingApply = window.setTimeout(() => {
    state.editor.pendingApply = 0;
    applyEditorDraft(text);
  }, EDIT_DEBOUNCE_MS);
  updateUndoRedo();
  scheduleCodeMeta();
}

function handleEditorCursor(line, column) {
  state.editor.cursor = { line, column };
  if (state.editor.mounted) updateEditorStatus();
}

function applyEditorDraft(text) {
  if (state.sourceTab !== 'edit') return;
  const wasValid = state.editor.valid;
  const result = validateEditedSvg(text);
  if (!result.ok) {
    state.editor.valid = false;
    state.editor.error = result.error;
    showPreviewHeld(true);
    showEditorError(result.error);
    updateEditorStatus();
    updateCanvasMeta();
    updateControls();
    if (wasValid) {
      window.requestAnimationFrame(() => {
        try {
          dom.editorStatus?.scrollIntoView({ block: 'nearest' });
        } catch {
          /* detached inspector */
        }
      });
    }
    return;
  }

  let root;
  try {
    root = document.importNode(result.root, true);
    swapStageRoot(root);
  } catch {
    state.editor.valid = false;
    state.editor.error = { line: null, column: null, message: 'The SVG could not be rendered.' };
    showPreviewHeld(true);
    showEditorError(state.editor.error);
    updateEditorStatus();
    return;
  }

  state.editSvg = text;
  state.finalSvg = result.text;
  state.validated = true;
  state.invalid = false;
  state.stats.elements = countElements(root);
  state.stats.bytes = artifactTelemetry(result.text).bytes;
  state.editor.valid = true;
  state.editor.error = null;
  state.editor.removed = result.removed;
  state.editor.map = buildSvgMap(dom.liveSvg, text);
  state.editor.hoverLine = null;

  hideEditorError();
  hidePreviewHeld();
  if (!state.drag) hideSelection();
  showSanitizer(result.removed, result.removedNames || []);
  if (compareIsActive()) renderCompareLayers();
  syncEditBadge();
  updateEditorStatus();
  updateStatsUI();
  updateCanvasMeta();
  updateCodeMeta();
  updateControls();
  refreshLayersPanel();
  scheduleEditSave(result.text);
}

/* ------------------------------------------------------------- undo/redo */

function updateUndoRedo() {
  const editing = state.sourceTab === 'edit';
  const instance = state.editor.instance;
  const canUndo = Boolean(editing && instance && instance.canUndo());
  const canRedo = Boolean(editing && instance && instance.canRedo());
  if (dom.editorUndoBtn) {
    dom.editorUndoBtn.hidden = !editing;
    dom.editorUndoBtn.disabled = !canUndo;
  }
  if (dom.editorRedoBtn) {
    dom.editorRedoBtn.hidden = !editing;
    dom.editorRedoBtn.disabled = !canRedo;
  }
}

function editorUndo() {
  if (!state.editor.instance || state.sourceTab !== 'edit') return;
  state.editor.instance.undo();
  updateUndoRedo();
}

function editorRedo() {
  if (!state.editor.instance || state.sourceTab !== 'edit') return;
  state.editor.instance.redo();
  updateUndoRedo();
}

async function resetEdit() {
  if (!state.libraryId || !state.editSvg) return;
  const confirmed = await askConfirm({
    kicker: 'Edit',
    title: 'Remove the saved edit?',
    copy: 'The Edit tab goes back to the SVG document.',
    confirm: 'Remove edit',
  });
  if (!confirmed) return;
  if (state.editor.saveTimer) {
    window.clearTimeout(state.editor.saveTimer);
    state.editor.saveTimer = 0;
  }
  state.editor.pendingSaveText = null;
  state.editor.saveSeq += 1;
  if (state.editor.savePromise) {
    try {
      await state.editor.savePromise;
    } catch {
      /* the delete still has to run */
    }
  }
  const id = String(state.libraryId);
  try {
    await fetch(`/api/library/${encodeURIComponent(id)}/edit`, { method: 'DELETE' });
  } catch {
    /* best effort */
  }
  state.editSvg = '';
  state.editor.lastSaved = '';
  state.editor.saveState = 'idle';
  syncEditBadge();
  if (state.sourceTab === 'edit') {
    state.finalSvg = state.savedSvg;
    paintDoc(state.savedSvg);
    destroyEditor();
    syncEditorSurface();
  }
  updateEditorStatus();
  updateControls();
  updateCanvasMeta();
  updateCodeMeta();
  if (compareIsActive()) renderCompareLayers();
  toast('info', 'Edit removed.', 'Edit');
}

function parserErrorInfo(text) {
  const match = /error on line (\d+) at column (\d+):\s*([^\n]+)/i.exec(text || '');
  if (match) {
    return {
      line: Number(match[1]),
      column: Number(match[2]),
      message: match[3].trim().slice(0, 220),
    };
  }
  const where = /line (\d+) at column (\d+)/i.exec(text || '');
  const line = text
    .split('\n')
    .map((part) => part.trim())
    .find((part) => part && !/^this page contains/i.test(part) && !/^below is a rendering/i.test(part));
  return {
    line: where ? Number(where[1]) : null,
    column: where ? Number(where[2]) : null,
    message: (line || 'The SVG is not well-formed XML.').slice(0, 220),
  };
}

function invalidSvg(message, line = null, column = null) {
  return { ok: false, error: { line, column, message } };
}

function validateEditedSvg(text) {
  const source = String(text || '');
  if (!source.trim()) return invalidSvg('The document is empty.');

  let parsed;
  try {
    parsed = new DOMParser().parseFromString(source, 'image/svg+xml');
  } catch {
    return invalidSvg('The XML could not be parsed.');
  }
  const failure = parsed.querySelector('parsererror');
  if (failure) return { ok: false, error: parserErrorInfo(failure.textContent || '') };
  const root = parsed.documentElement;
  if (!root || String(root.localName || '').toLowerCase() !== 'svg') {
    return invalidSvg('The root element must be <svg>.', 1, 1);
  }
  if (root.namespaceURI && root.namespaceURI !== NS) {
    return invalidSvg('The root <svg> must use the SVG namespace.', 1, 1);
  }
  if (!root.namespaceURI) root.setAttribute('xmlns', NS);

  // Prune anything outside the SVG vocabulary before DOMPurify sees it: the
  // HTML parser would break out of SVG at tags like <p>/<font>, and the server
  // drops unknown elements anyway.
  const prunedNames = [];
  for (const el of Array.from(root.querySelectorAll('*'))) {
    const name = String(el.localName || '').toLowerCase();
    if (SVG_EDIT_TAGS.has(name)) continue;
    prunedNames.push(name);
    el.remove();
  }

  let serialized;
  try {
    serialized = new XMLSerializer().serializeToString(root);
  } catch {
    return invalidSvg('The SVG could not be serialized.');
  }

  let clean;
  try {
    clean = DOMPurify.sanitize(serialized, {
      USE_PROFILES: { svg: true, svgFilters: true },
      ADD_TAGS: ['style', 'use'],
      // The server keeps ids; DOMPurify's DOM-clobbering guard would silently
      // strip ids like "title" and break <use href="#title">. There are no
      // form controls in the preview to clobber.
      SANITIZE_DOM: false,
      FORBID_TAGS: ['script', 'foreignObject'],
    });
  } catch {
    return invalidSvg('The SVG could not be sanitized.');
  }
  const removedItems = Array.isArray(DOMPurify.removed)
    ? DOMPurify.removed.filter((item) => {
        if (!item) return false;
        if (item.attribute) return true;
        const el = item.element;
        if (!el || el.nodeType !== 1) return false; // comments/PIs are not unsafe
        const name = String(el.localName || el.nodeName || '').toLowerCase();
        return !['body', 'head', 'html'].includes(name);
      })
    : [];

  const cleanDoc = new DOMParser().parseFromString(clean, 'image/svg+xml');
  if (cleanDoc.querySelector('parsererror')) {
    return invalidSvg('The sanitized SVG could not be parsed.');
  }
  const cleanRoot = cleanDoc.documentElement;
  if (!cleanRoot || String(cleanRoot.localName || '').toLowerCase() !== 'svg') {
    return invalidSvg('Nothing safe is left after sanitizing.');
  }
  if (!cleanRoot.getAttribute('xmlns')) cleanRoot.setAttribute('xmlns', NS);

  // <use> passes DOMPurify (it is load-bearing for these traces), then every
  // reference is checked here so a local one can never whitelist an external
  // one. Order-independent: the whole tree is inspected after sanitizing.
  const hardenedNames = [];
  for (const el of Array.from(cleanRoot.querySelectorAll('image'))) {
    el.remove();
    hardenedNames.push('image');
  }
  for (const el of Array.from(cleanRoot.querySelectorAll('style'))) {
    el.remove();
    hardenedNames.push('style');
  }
  // Remove external <use> references before URL attributes are stripped; once
  // the href is gone an empty use cannot be distinguished from a local one.
  let unsafeUses = 0;
  for (const el of Array.from(cleanRoot.querySelectorAll('use'))) {
    const href = String(el.getAttribute('href') || '').trim();
    const xlink = String(el.getAttribute('xlink:href') || '').trim();
    if ([href, xlink].some((value) => value && !value.startsWith('#'))) {
      unsafeUses += 1;
      el.remove();
    }
  }
  if (unsafeUses) {
    removedItems.push({ element: { nodeType: 1, localName: 'use' } });
  }
  for (const el of [cleanRoot, ...cleanRoot.querySelectorAll('*')]) {
    for (const attr of Array.from(el.attributes)) {
      const name = attr.name.toLowerCase();
      if (name === 'style') {
        el.removeAttribute(attr.name);
        hardenedNames.push('style');
        continue;
      }
      const value = attr.value || '';
      if (/url\s*\(\s*['"]?\s*(?!#)/i.test(value)) {
        el.removeAttribute(attr.name);
        hardenedNames.push('url');
        continue;
      }
      if ((name === 'href' || name.endsWith(':href') || name === 'src') && value && !value.startsWith('#')) {
        el.removeAttribute(attr.name);
        hardenedNames.push('url');
      }
    }
  }
  if (hardenedNames.length || prunedNames.length || unsafeUses) {
    clean = new XMLSerializer().serializeToString(cleanRoot);
  }

  const removed = removedItems.length + hardenedNames.length + prunedNames.length;
  const removedNames = [];
  for (const item of removedItems) {
    const name = item.attribute
      ? String(item.attribute.name || '')
      : String((item.element && (item.element.localName || item.element.nodeName)) || '');
    if (name && !removedNames.includes(name)) removedNames.push(name);
  }
  if (unsafeUses && !removedNames.includes('use')) removedNames.push('use');
  for (const name of [...hardenedNames, ...prunedNames]) {
    if (name && !removedNames.includes(name)) removedNames.push(name);
  }

  if (
    !cleanRoot.getAttribute('viewBox') &&
    !(cleanRoot.getAttribute('width') && cleanRoot.getAttribute('height'))
  ) {
    return invalidSvg('Add a viewBox, or a width and height, so the canvas can scale it.', 1, 1);
  }
  return { ok: true, root: cleanRoot, text: clean, removed, removedNames };
}


/* --------------------------------------------------------------- status */

function paintDoc(text) {
  const doc = String(text || '');
  if (!doc) {
    prepareFreshCanvas();
    state.finalSvg = '';
    state.stats.elements = 0;
    state.stats.bytes = 0;
    hideHoverHighlight();
    hideSelection();
    updateStatsUI();
    updateCanvasMeta();
    updateControls();
    updateCodeMeta();
    return;
  }
  let root;
  try {
    root = parseSvgText(doc);
  } catch {
    return;
  }
  const stripped = hardenSvgRoot(root);
  swapStageRoot(root);
  state.finalSvg = stripped ? new XMLSerializer().serializeToString(root) : doc;
  state.validated = true;
  state.invalid = false;
  state.stats.elements = countElements(root);
  state.stats.bytes = artifactTelemetry(state.finalSvg).bytes;
  hideHoverHighlight();
  hideSelection();
  updateStatsUI();
  updateCanvasMeta();
  updateControls();
  updateCodeMeta();
  if (compareIsActive()) renderCompareLayers();
}

function updateEditorStatus() {
  if (!dom.editorWrap) return;
  const editing = state.sourceTab === 'edit';
  const valid = state.editor.valid;
  const removed = state.editor.removed || 0;
  const save = state.editor.saveState;
  dom.editorWrap.classList.toggle('is-editing', editing);
  dom.editorWrap.classList.toggle('is-invalid', !valid);
  dom.editorWrap.classList.toggle('is-sanitized', valid && removed > 0);
  dom.editorWrap.classList.toggle(
    'is-dirty',
    editing && (save === 'dirty' || save === 'saving' || save === 'error'),
  );
  dom.editorWrap.classList.toggle('is-saved', editing && save === 'saved' && Boolean(state.editSvg));

  if (dom.editorValid) {
    if (!valid && state.editor.error) {
      dom.editorValid.textContent = state.editor.error.line
        ? `Invalid · ${state.editor.error.line}:${state.editor.error.column || 1}`
        : 'Invalid';
    } else {
      const count = fmt.number(state.stats.elements || 0);
      dom.editorValid.textContent = removed > 0 ? `Sanitized · ${count}` : `Valid · ${count}`;
    }
  }
  if (dom.editorMeta) {
    if (!editing) {
      dom.editorMeta.textContent = 'Read-only';
    } else if (!valid) {
      dom.editorMeta.textContent = 'Fix error';
    } else if (state.editor.selection) {
      dom.editorMeta.textContent = 'Move · edges and corners resize';
    } else if (!state.editSvg) {
      dom.editorMeta.textContent = 'No edits';
    } else if (save === 'saving') {
      dom.editorMeta.textContent = 'Saving…';
    } else if (save === 'dirty') {
      dom.editorMeta.textContent = 'Unsaved';
    } else if (save === 'error') {
      dom.editorMeta.textContent = 'Not saved';
    } else if (save === 'local') {
      dom.editorMeta.textContent = 'Local only';
    } else if (save === 'saved') {
      dom.editorMeta.textContent = 'Saved';
    } else {
      const cursor = state.editor.cursor || { line: 1, column: 1 };
      dom.editorMeta.textContent = `L${cursor.line}:${cursor.column}`;
    }
  }
  if (dom.editorResetBtn) {
    dom.editorResetBtn.hidden = !editing || !state.editSvg;
    dom.editorResetBtn.disabled = !state.editSvg;
  }
  syncLayersPanel();
  syncEditBadge();
  updateUndoRedo();
}

function setEditorAriaInvalid(invalid) {
  const content = dom.editorHost ? dom.editorHost.querySelector('.cm-content') : null;
  if (!content) return;
  if (invalid) {
    content.setAttribute('aria-invalid', 'true');
    content.setAttribute('aria-errormessage', 'editorErrorText');
  } else {
    content.removeAttribute('aria-invalid');
    content.removeAttribute('aria-errormessage');
  }
}

function showEditorError(error) {
  if (!dom.editorError || !dom.editorErrorText) return;
  const where = error && error.line
    ? `Line ${error.line}${error.column ? `:${error.column}` : ''}`
    : 'Invalid SVG';
  const message = (error && error.message) || 'The SVG could not be parsed.';
  dom.editorErrorText.textContent = `${where} — ${message}`;
  dom.editorError.hidden = false;
  setEditorAriaInvalid(true);
  const clean = message.replace(/[.。]+$/, '');
  const spoken = `${where}. ${clean}. Preview held at the last valid SVG.`;
  if (spoken !== state.editor.lastErrorAnnounced) {
    state.editor.lastErrorAnnounced = spoken;
    announce(spoken);
  }
}

function hideEditorError() {
  if (dom.editorError) dom.editorError.hidden = true;
  setEditorAriaInvalid(false);
  state.editor.lastErrorAnnounced = '';
}

function showPreviewHeld(held) {
  const next = Boolean(held);
  if (dom.previewHeld) dom.previewHeld.hidden = !next;
  if (next === state.editor.held) return;
  state.editor.held = next;
  if (next) {
    announce('Preview held: the draft has an XML error, so the canvas keeps the last valid SVG.');
  } else {
    announce(`Preview updated · ${fmt.number(state.stats.elements)} elements.`);
  }
}

function hidePreviewHeld() {
  showPreviewHeld(false);
}

function showSanitizer(count, names = []) {
  if (!dom.editorSanitize) return;
  if (!count) {
    dom.editorSanitize.hidden = true;
    dom.editorSanitize.textContent = '';
    if (state.editor.sanitized > 0) announce('The draft is clean again.');
    state.editor.sanitized = 0;
    return;
  }
  const list = names.length ? `: ${names.join(', ')}` : '';
  const visible = `${count} unsafe ${count === 1 ? 'item' : 'items'} removed${list}.`;
  dom.editorSanitize.textContent = visible;
  dom.editorSanitize.hidden = false;
  if (state.editor.sanitizedMessage !== visible) {
    state.editor.sanitizedMessage = visible;
    announce(visible);
  }
  state.editor.sanitized = count;
}

function clearSanitizerNotice() {
  if (!dom.editorSanitize) return;
  dom.editorSanitize.hidden = true;
  dom.editorSanitize.textContent = '';
  state.editor.sanitized = 0;
  state.editor.sanitizedMessage = '';
}

function jumpToEditorError() {
  const error = state.editor.error;
  if (state.editor.instance && error && error.line) {
    state.editor.instance.focusLine(error.line, error.column || 1);
    return;
  }
  state.editor.instance?.focus();
}

function hideSelection() {
  if (dom.editSelection) {
    dom.editSelection.hidden = true;
    dom.editSelection.classList.remove('is-dragging');
  }
  state.editor.selection = null;
  state.drag = null;
  if (state.editor.mounted) updateEditorStatus();
  updateLayerSelectionUI();
}

/** Position the canvas selection box over the selected element. The box lives
 * inside .paper, which CSS-zooms, so screen deltas are divided by the zoom. */
function updateSelectionOverlay() {
  if (!dom.editSelection) return;
  const selection = state.editor.selection;
  if (
    !selection ||
    !selection.element ||
    !selection.element.isConnected ||
    state.sourceTab !== 'edit' ||
    compareIsActive()
  ) {
    dom.editSelection.hidden = true;
    return;
  }
  const paperRect = dom.paper.getBoundingClientRect();
  const rect = selection.element.getBoundingClientRect();
  const zoom = state.zoom || 1;
  // Clip the box to the paper so the corner handles always stay hittable;
  // artwork that reaches past the viewBox would otherwise put them outside.
  const left = Math.max(0, (rect.left - paperRect.left) / zoom);
  const top = Math.max(0, (rect.top - paperRect.top) / zoom);
  const right = Math.min(
    paperRect.width / zoom,
    (rect.right - paperRect.left) / zoom,
  );
  const bottom = Math.min(
    paperRect.height / zoom,
    (rect.bottom - paperRect.top) / zoom,
  );
  const width = right - left;
  const height = bottom - top;
  if (!(width > 2) || !(height > 2)) {
    dom.editSelection.hidden = true;
    return;
  }
  dom.editSelection.style.left = `${left}px`;
  dom.editSelection.style.top = `${top}px`;
  dom.editSelection.style.width = `${width}px`;
  dom.editSelection.style.height = `${height}px`;
  dom.editSelection.hidden = false;
}

function selectCanvasElement(element) {
  if (!isEditingSource() || compareIsActive() || !state.editor.map) return;
  const record = state.editor.map.nodeLines.get(element);
  if (!record) {
    hideSelection();
    return;
  }
  state.editor.selection = { element, line: record.start, record };
  hideHoverHighlight();
  updateSelectionOverlay();
  updateEditorStatus();
  updateLayerSelectionUI();
}

function setTagAttribute(tagText, name, value) {
  const escaped = String(value)
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;');
  const pattern = new RegExp(`\\s${name}\\s*=\\s*("[^"]*"|'[^']*')`);
  if (pattern.test(tagText)) {
    return tagText.replace(pattern, ` ${name}="${escaped}"`);
  }
  return tagText.replace(/\s*\/?>$/, (match) => ` ${name}="${escaped}"${match}`);
}


const NON_LAYER_TAGS = new Set([
  'defs', 'style', 'title', 'desc', 'metadata', 'lineargradient', 'radialgradient',
  'stop', 'clippath', 'mask', 'pattern', 'symbol', 'marker', 'filter', 'feflood',
  'feblend', 'fecolormatrix', 'fecomponenttransfer', 'fecomposite', 'feconvolvematrix',
  'fediffuselighting', 'fedisplacementmap', 'fedistantlight', 'fedropshadow',
  'fegaussianblur', 'feimage', 'femerge', 'femergenode', 'femorphology',
  'feoffset', 'fepointlight', 'fespecularlighting', 'fespotlight', 'fetile',
  'feturbulence', 'animate', 'animatemotion', 'animatetransform', 'mpath', 'set',
]);

function isDrawableLayer(element) {
  if (!(element instanceof Element)) return false;
  const tag = String(element.localName || '').toLowerCase();
  return Boolean(tag) && !NON_LAYER_TAGS.has(tag);
}

function topLayerRecord(record) {
  let node = record;
  while (node && node.depth > 1) node = node.parent;
  return node && node.depth === 1 ? node : null;
}

function layerRecords() {
  const map = state.editor.map;
  if (!map) return [];
  return map.ranges.filter((record) => record.depth === 1 && isDrawableLayer(record.el));
}

function recordForSourceStart(start) {
  const map = state.editor.map;
  if (!map) return null;
  return map.ranges.find((record) => record.sourceStart === start) || null;
}

function layerLabel(element) {
  const id = String((element && element.getAttribute && element.getAttribute('id')) || '').trim();
  if (id) return id;
  const tag = String((element && element.localName) || 'layer').toLowerCase();
  if (tag === 'text' || tag === 'tspan' || tag === 'textpath') {
    const text = String((element && element.textContent) || '').replace(/\s+/g, ' ').trim();
    if (text) return `“${text.slice(0, 28)}”`;
  }
  return tag;
}

function layerKindLabel(element) {
  const tag = String((element && element.localName) || '?').toLowerCase();
  if (tag === 'g') return 'G';
  if (tag === 'text' || tag === 'tspan') return 'T';
  if (tag === 'path') return 'P';
  if (tag === 'rect' || tag === 'circle' || tag === 'ellipse' || tag === 'line' || tag === 'polyline' || tag === 'polygon') return 'S';
  if (tag === 'image') return 'I';
  return tag.slice(0, 1).toUpperCase() || '?';
}

function selectedLayerRecord() {
  return state.editor.selection && state.editor.selection.record
    ? state.editor.selection.record
    : null;
}

function syncLayersPanel() {
  const editing = state.sourceTab === 'edit' && Boolean(state.editor.instance);
  const open = editing && state.editor.layersOpen;
  if (dom.layersToggleBtn) {
    dom.layersToggleBtn.hidden = !editing;
    dom.layersToggleBtn.setAttribute('aria-pressed', String(open));
    dom.layersToggleBtn.title = open ? 'Hide layers' : 'Show layers';
  }
  if (dom.layersPanel) dom.layersPanel.hidden = !open;
  if (dom.sourcePane) dom.sourcePane.classList.toggle('is-layers-open', open);
}

function updateLayerActionState() {
  const record = selectedLayerRecord();
  const top = topLayerRecord(record);
  const records = layerRecords();
  const index = top ? records.indexOf(top) : -1;
  const hasSelection = Boolean(record);
  const first = index <= 0;
  const last = index < 0 || index >= records.length - 1;
  if (dom.layerDeleteBtn) dom.layerDeleteBtn.disabled = !hasSelection;
  if (dom.layerBackBtn) dom.layerBackBtn.disabled = !hasSelection || first;
  if (dom.layerBackwardBtn) dom.layerBackwardBtn.disabled = !hasSelection || first;
  if (dom.layerForwardBtn) dom.layerForwardBtn.disabled = !hasSelection || last;
  if (dom.layerFrontBtn) dom.layerFrontBtn.disabled = !hasSelection || last;
}

function updateLayerSelectionUI() {
  const top = topLayerRecord(selectedLayerRecord());
  if (dom.layerList) {
    for (const row of dom.layerList.querySelectorAll('.layer-row')) {
      const current = Boolean(top) && Number(row.dataset.start) === top.sourceStart;
      row.classList.toggle('is-current', current);
      if (current) row.setAttribute('aria-current', 'true');
      else row.removeAttribute('aria-current');
    }
  }
  updateLayerActionState();
}

function refreshLayersPanel() {
  syncLayersPanel();
  if (!dom.layerList) return;
  if (state.sourceTab !== 'edit' || !state.editor.map) {
    dom.layerList.replaceChildren();
    if (dom.layerCount) dom.layerCount.textContent = '0';
    if (dom.layersEmpty) dom.layersEmpty.hidden = false;
    updateLayerActionState();
    return;
  }
  const scrollTop = dom.layerList.scrollTop;
  const records = layerRecords();
  const fragment = document.createDocumentFragment();
  for (const record of records.slice().reverse()) {
    const item = document.createElement('li');
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'layer-row';
    row.dataset.start = String(record.sourceStart);
    row.dataset.line = String(record.start);
    const kind = document.createElement('span');
    kind.className = 'layer-kind';
    kind.setAttribute('aria-hidden', 'true');
    kind.textContent = layerKindLabel(record.el);
    const name = document.createElement('span');
    name.className = 'layer-name';
    name.textContent = layerLabel(record.el);
    const count = document.createElement('span');
    count.className = 'layer-child';
    const children = record.el.children ? record.el.children.length : 0;
    count.textContent = children ? String(children) : '';
    row.title = `${String(record.el.localName || 'layer')} · ${layerLabel(record.el)}`;
    row.append(kind, name, count);
    item.append(row);
    fragment.append(item);
  }
  dom.layerList.replaceChildren(fragment);
  dom.layerList.scrollTop = scrollTop;
  if (dom.layerCount) dom.layerCount.textContent = String(records.length);
  if (dom.layersEmpty) dom.layersEmpty.hidden = records.length > 0;
  updateLayerSelectionUI();
}

function focusCurrentLayerRow() {
  const row = dom.layerList ? dom.layerList.querySelector('.layer-row.is-current') : null;
  if (row) row.focus({ preventScroll: true });
}

function flushEditorDraft() {
  if (!state.editor.pendingApply) return;
  window.clearTimeout(state.editor.pendingApply);
  state.editor.pendingApply = 0;
  const instance = state.editor.instance;
  if (instance) applyEditorDraft(instance.getValue());
}

function editSelectionForLayers() {
  const before = selectedLayerRecord();
  const sourceStart = before ? before.sourceStart : null;
  flushEditorDraft();
  if (!state.editor.valid) {
    toast('warn', 'Fix the SVG error before editing layers.', 'Layers');
    return null;
  }
  if (sourceStart !== null) {
    const record = recordForSourceStart(sourceStart);
    if (record) {
      selectCanvasElement(record.el);
      return record;
    }
  }
  return selectedLayerRecord();
}

function layerRemovalRange(text, record) {
  if (!record || !record.sourceStart || !record.sourceEnd) return null;
  let from = record.sourceStart;
  let to = record.sourceEnd;
  if (to <= from) return null;
  const lineStart = text.lastIndexOf('\n', from - 1) + 1;
  if (text.slice(lineStart, from).trim() === '') from = lineStart;
  const newline = text.indexOf('\n', to);
  if (newline === -1) {
    if (text.slice(to).trim() === '') to = text.length;
  } else if (text.slice(to, newline).trim() === '') {
    to = newline + 1;
  }
  return { from, to };
}

function deleteSelectedLayer() {
  if (state.sourceTab !== 'edit' || !state.editor.instance) return;
  const record = editSelectionForLayers();
  if (!record) return;
  const text = state.editor.instance.getValue();
  const range = layerRemovalRange(text, record);
  if (!range || range.to <= range.from) return;
  const parent = record.parent && record.parent.depth >= 1 ? record.parent : null;
  const parentStart = parent ? parent.sourceStart : null;
  const parentLine = parent ? parent.start : null;
  const top = topLayerRecord(record);
  const records = layerRecords();
  const topIndex = top ? records.indexOf(top) : -1;
  const next = text.slice(0, range.from) + text.slice(range.to);
  if (!next.trim() || next === text) return;
  state.editor.instance.setDoc(next);
  applyEditorDraft(next);
  flushEditorDraft();
  if (parentStart !== null) {
    const parentRecord = recordForSourceStart(parentStart);
    const parentElement = parentRecord
      ? parentRecord.el
      : state.editor.map
        ? elementForLine(state.editor.map, parentLine)
        : null;
    if (parentElement) {
      selectCanvasElement(parentElement);
      state.editor.instance?.scrollToLine(parentRecord ? parentRecord.start : parentLine);
    } else hideSelection();
  } else {
    const layers = layerRecords();
    if (layers.length) {
      const nextLayer = layers[Math.min(Math.max(topIndex, 0), layers.length - 1)];
      selectCanvasElement(nextLayer.el);
      state.editor.instance?.scrollToLine(nextLayer.start);
    } else {
      hideSelection();
    }
  }
  refreshLayersPanel();
  focusCurrentLayerRow();
  announce('Layer deleted.');
}

function topLevelSourceParts(map, text) {
  if (!map) return null;
  const records = map.ranges
    .filter((record) => record.depth === 1)
    .sort((a, b) => a.sourceStart - b.sourceStart);
  if (!records.length) return null;
  const close = text.lastIndexOf('</svg');
  if (close < 0 || close < records[records.length - 1].sourceEnd) return null;
  const prefix = text.slice(0, records[0].sourceStart);
  const suffix = text.slice(close);
  const blocks = records.map((record, index) =>
    text.slice(
      record.sourceStart,
      index + 1 < records.length ? records[index + 1].sourceStart : close,
    ),
  );
  return { records, blocks, prefix, suffix };
}

function reorderSelectedLayer(mode) {
  if (state.sourceTab !== 'edit' || !state.editor.instance) return;
  const record = editSelectionForLayers();
  if (!record) return;
  const top = topLayerRecord(record);
  if (!top) return;
  const text = state.editor.instance.getValue();
  const map = state.editor.map;
  const parts = topLevelSourceParts(map, text);
  if (!parts) return;
  const drawable = parts.records.filter((item) => isDrawableLayer(item.el));
  const index = drawable.indexOf(top);
  if (index < 0) return;
  let target = index;
  if (mode === 'front') target = drawable.length - 1;
  else if (mode === 'back') target = 0;
  else if (mode === 'forward') target = Math.min(drawable.length - 1, index + 1);
  else if (mode === 'backward') target = Math.max(0, index - 1);
  if (target === index) return;
  const reordered = drawable.slice();
  const [moved] = reordered.splice(index, 1);
  reordered.splice(target, 0, moved);
  const blockByRecord = new Map(parts.records.map((item, slot) => [item, parts.blocks[slot]]));
  const drawableSet = new Set(drawable);
  let cursor = 0;
  const nextBlocks = parts.records.map((item) => {
    if (!drawableSet.has(item)) return blockByRecord.get(item);
    return blockByRecord.get(reordered[cursor++]);
  });
  const next = parts.prefix + nextBlocks.join('') + parts.suffix;
  if (next === text) return;
  state.editor.instance.setDoc(next);
  applyEditorDraft(next);
  flushEditorDraft();
  const layers = layerRecords();
  const movedLayer = layers[target];
  if (movedLayer) {
    selectCanvasElement(movedLayer.el);
    state.editor.instance?.scrollToLine(movedLayer.start);
  }
  refreshLayersPanel();
  focusCurrentLayerRow();
  const label =
    mode === 'front' ? 'to front' : mode === 'back' ? 'to back' : mode === 'forward' ? 'forward' : 'backward';
  announce(`Layer moved ${label}.`);
}

function commitCanvasTransform(record, transform) {
  const instance = state.editor.instance;
  if (!instance || !record) return;
  const text = instance.getValue();
  const from = Math.max(0, Math.min(record.startOffset, text.length));
  const to = Math.max(from, Math.min(record.endOffset, text.length));
  const tag = text.slice(from, to);
  if (!tag) return;
  const updated = setTagAttribute(tag, 'transform', transform);
  if (updated === tag) return;
  const start = record.sourceStart;
  const line = record.start;
  instance.replaceRange(from, to, updated);
  if (state.editor.pendingApply) {
    window.clearTimeout(state.editor.pendingApply);
    state.editor.pendingApply = 0;
  }
  applyEditorDraft(instance.getValue());
  // Re-render replaced the node: re-select by source offset. Line lookup is
  // ambiguous when a document keeps several siblings on one line.
  const nextRecord = recordForSourceStart(start);
  const next = nextRecord ? nextRecord.el : state.editor.map ? elementForLine(state.editor.map, line) : null;
  if (next) selectCanvasElement(next);
  else hideSelection();
}

function canvasDragPoint(event, element) {
  const parent = element && element.parentNode;
  const ctm = parent && parent.getScreenCTM ? parent.getScreenCTM() : null;
  if (!ctm) return null;
  try {
    return new DOMPoint(event.clientX, event.clientY).matrixTransform(ctm.inverse());
  } catch {
    return null;
  }
}

function startMoveDrag(event, element, record) {
  const point = canvasDragPoint(event, element);
  if (!point) return;
  state.drag = {
    mode: 'move',
    element,
    record,
    base: element.getAttribute('transform') || '',
    start: point,
    pending: '',
    moved: 0,
    pointerId: event.pointerId,
  };
  dom.editSelection.classList.add('is-dragging');
}

function parentBounds(element) {
  const parent = element && element.parentNode;
  const parentCTM = parent && parent.getScreenCTM ? parent.getScreenCTM() : null;
  if (!parentCTM) return null;
  try {
    const rect = element.getBoundingClientRect();
    if (!(rect.width > 0.01) || !(rect.height > 0.01)) return null;
    const corners = [
      [rect.left, rect.top],
      [rect.right, rect.top],
      [rect.left, rect.bottom],
      [rect.right, rect.bottom],
    ].map(([x, y]) => new DOMPoint(x, y).matrixTransform(parentCTM.inverse()));
    const xs = corners.map((point) => point.x);
    const ys = corners.map((point) => point.y);
    const minX = Math.min(...xs);
    const maxX = Math.max(...xs);
    const minY = Math.min(...ys);
    const maxY = Math.max(...ys);
    if (!(maxX - minX > 0.01) || !(maxY - minY > 0.01)) return null;
    return { minX, maxX, minY, maxY, centerX: (minX + maxX) / 2, centerY: (minY + maxY) / 2 };
  } catch {
    return null;
  }
}

function startResizeDrag(event, element, record, handle) {
  const point = canvasDragPoint(event, element);
  const bounds = parentBounds(element);
  if (!point || !bounds) return;
  const axes = {
    nw: { x: true, y: true },
    ne: { x: true, y: true },
    sw: { x: true, y: true },
    se: { x: true, y: true },
    n: { x: false, y: true },
    s: { x: false, y: true },
    w: { x: true, y: false },
    e: { x: true, y: false },
  }[handle] || { x: true, y: true };
  const anchor = {
    nw: { x: bounds.maxX, y: bounds.maxY },
    ne: { x: bounds.minX, y: bounds.maxY },
    sw: { x: bounds.maxX, y: bounds.minY },
    se: { x: bounds.minX, y: bounds.minY },
    n: { x: bounds.centerX, y: bounds.maxY },
    s: { x: bounds.centerX, y: bounds.minY },
    w: { x: bounds.maxX, y: bounds.centerY },
    e: { x: bounds.minX, y: bounds.centerY },
  }[handle] || { x: bounds.minX, y: bounds.minY };
  const startDX = point.x - anchor.x;
  const startDY = point.y - anchor.y;
  if (axes.x && Math.abs(startDX) < 0.01) return;
  if (axes.y && Math.abs(startDY) < 0.01) return;
  state.drag = {
    mode: 'resize',
    element,
    record,
    base: element.getAttribute('transform') || '',
    anchor,
    axes,
    start: point,
    startDX,
    startDY,
    pending: '',
    moved: 0,
    pointerId: event.pointerId,
  };
  dom.editSelection.classList.add('is-dragging');
}

function handleCanvasPointerDown(event) {
  if (event.button !== 0) return;
  if (!isEditingSource() || compareIsActive() || state.running || state.replay.running) return;
  if (!(event.target instanceof Element) || !event.target.closest('#liveSvg')) {
    return;
  }
  const target = event.target.closest('#liveSvg *');
  if (!target || target === dom.liveSvg) {
    hideSelection();
    return;
  }
  if (!state.editor.map) return;
  const record = state.editor.map.nodeLines.get(target);
  if (!record) {
    hideSelection();
    return;
  }
  event.preventDefault();
  selectCanvasElement(target);
  startMoveDrag(event, target, record);
  try {
    target.setPointerCapture(event.pointerId);
  } catch {
    /* ignore */
  }
}

function handleCanvasPointerMove(event) {
  const drag = state.drag;
  if (!drag) return;
  const point = canvasDragPoint(event, drag.element);
  if (!point) return;
  if (drag.mode === 'move') {
    const dx = point.x - drag.start.x;
    const dy = point.y - drag.start.y;
    if (Math.hypot(dx, dy) < 0.01) return;
    const round = (value) => Math.round(value * 100) / 100;
    const base = drag.base ? ` ${drag.base}` : '';
    drag.pending = `translate(${round(dx)} ${round(dy)})${base}`;
    drag.moved = Math.hypot(dx, dy);
  } else if (drag.mode === 'resize') {
    let scaleX = 1;
    let scaleY = 1;
    if (drag.axes.x) {
      scaleX = (point.x - drag.anchor.x) / drag.startDX;
    }
    if (drag.axes.y) {
      scaleY = (point.y - drag.anchor.y) / drag.startDY;
    }
    scaleX = Math.max(0.02, Math.min(100, scaleX));
    scaleY = Math.max(0.02, Math.min(100, scaleY));
    if (Math.abs(scaleX - 1) < 0.001 && Math.abs(scaleY - 1) < 0.001) return;
    const round = (value) => Math.round(value * 1000) / 1000;
    const base = drag.base ? ` ${drag.base}` : '';
    drag.pending = `translate(${round(drag.anchor.x)} ${round(drag.anchor.y)}) scale(${round(scaleX)} ${round(scaleY)}) translate(${round(-drag.anchor.x)} ${round(-drag.anchor.y)})${base}`;
    drag.moved = Math.max(Math.abs(scaleX - 1), Math.abs(scaleY - 1)) * 100;
  }
  if (!drag.pending) return;
  drag.element.setAttribute('transform', drag.pending);
  updateSelectionOverlay();
}

function handleCanvasPointerUp() {
  const drag = state.drag;
  if (!drag) return;
  state.drag = null;
  dom.editSelection.classList.remove('is-dragging');
  if (!drag.pending || drag.moved < 0.5) return;
  commitCanvasTransform(drag.record, drag.pending);
}

function handleSelectionHandleDown(event) {
  const selection = state.editor.selection;
  if (!selection || !selection.element || !selection.record) return;
  if (event.button !== 0) return;
  event.preventDefault();
  event.stopPropagation();
  const handle = event.currentTarget instanceof Element
    ? event.currentTarget.dataset.handle
    : null;
  startResizeDrag(event, selection.element, selection.record, handle || 'se');
  if (!state.drag) return;
  try {
    event.target.setPointerCapture(event.pointerId);
  } catch {
    /* ignore */
  }
}


function hideHoverHighlight() {
  if (dom.editHoverBox) dom.editHoverBox.hidden = true;
}

function showHoverHighlight(element) {
  if (!element || !dom.editHoverBox) return false;
  if (
    document.body.classList.contains('inspector-open') &&
    window.matchMedia('(max-width: 1100px)').matches
  ) {
    hideHoverHighlight();
    return false;
  }
  if (element === dom.liveSvg) {
    hideHoverHighlight();
    return false;
  }
  let rect;
  try {
    rect = element.getBoundingClientRect();
  } catch {
    return false;
  }
  if (!rect || rect.width < 1 || rect.height < 1) {
    hideHoverHighlight();
    return false;
  }
  const box = dom.editHoverBox;
  let { left, top, width, height } = rect;
  let frame = null;
  try {
    frame = dom.liveSvg.getBoundingClientRect();
  } catch {
    frame = null;
  }
  if (frame) {
    const pad = 5;
    if (left <= frame.left + 1) {
      left += pad;
      width -= pad;
    }
    if (top <= frame.top + 1) {
      top += pad;
      height -= pad;
    }
    if (left + width >= frame.right - 1) width -= pad;
    if (top + height >= frame.bottom - 1) height -= pad;
  }
  box.style.left = `${left}px`;
  box.style.top = `${top}px`;
  box.style.width = `${Math.max(width, 2)}px`;
  box.style.height = `${Math.max(height, 2)}px`;
  box.hidden = false;
  return true;
}

function setEditorHoverLine(line) {
  if (line === state.editor.hoverLine) return;
  state.editor.hoverLine = line;
  state.editor.instance?.setHoverLine(line);
}

function handleEditorHover(line) {
  if (line == null || !state.editor.map) {
    hideHoverHighlight();
    setEditorHoverLine(null);
    return;
  }
  const element = elementForLine(state.editor.map, line);
  if (!element) {
    hideHoverHighlight();
    return;
  }
  const start = lineForElement(state.editor.map, element);
  setEditorHoverLine(start || line);
  showHoverHighlight(element);
}

function handleCanvasHover(event) {
  if (!state.editor.mounted || !state.editor.map || state.sourceTab === 'trace') return;
  const target = event.target;
  if (!(target instanceof Element)) return;
  let node = target;
  while (node && node !== dom.liveSvg && !state.editor.map.nodeLines.has(node)) {
    node = node.parentElement;
  }
  if (!node) {
    hideHoverHighlight();
    return;
  }
  const line = lineForElement(state.editor.map, node);
  if (line == null) {
    hideHoverHighlight();
    return;
  }
  setEditorHoverLine(line);
  showHoverHighlight(node);
  if (dom.editorHost) {
    dom.editorHost.dataset.hoverTag = node.localName || '';
    dom.editorHost.dataset.hoverLine = String(line);
  }
  // Bring the line into view only after a short dwell, so moving the pointer
  // across the canvas does not yank the editor around.
  if (state.editor.canvasHoverTimer) window.clearTimeout(state.editor.canvasHoverTimer);
  state.editor.canvasHoverTimer = window.setTimeout(() => {
    state.editor.canvasHoverTimer = 0;
    if (state.editor.hoverLine === line) state.editor.instance?.scrollToLine(line);
  }, 320);
}

function clearCanvasHover() {
  if (!state.editor.mounted) return;
  if (state.editor.canvasHoverTimer) {
    window.clearTimeout(state.editor.canvasHoverTimer);
    state.editor.canvasHoverTimer = 0;
  }
  setEditorHoverLine(null);
  hideHoverHighlight();
  if (dom.editorHost) {
    delete dom.editorHost.dataset.hoverTag;
    delete dom.editorHost.dataset.hoverLine;
  }
}


/* ------------------------------------------------------------------ */
/* Layout, canvas zoom, compare slider                                 */
/* ------------------------------------------------------------------ */

function setInspectorCollapsed(collapsed, { persist = true } = {}) {
  document.body.classList.toggle('inspector-collapsed', Boolean(collapsed));
  syncInspectorToggleUI();
  if (persist) {
    try {
      window.localStorage.setItem('vixel.inspectorCollapsed', collapsed ? '1' : '0');
    } catch {
      /* private mode */
    }
  }
}

function syncInspectorToggleUI() {
  const btn = dom.inspectorCollapseBtn;
  if (!btn) return;
  const drawer = isInspectorDrawer();
  const open = drawer
    ? document.body.classList.contains('inspector-open')
    : !document.body.classList.contains('inspector-collapsed');
  const label = `${open ? 'Hide' : 'Show'} inspector`;
  btn.setAttribute('aria-pressed', String(open));
  btn.title = label;
  btn.setAttribute('aria-label', label);
}

function initLayoutToggles() {
  let inspector = false;
  try {
    inspector = window.localStorage.getItem('vixel.inspectorCollapsed') === '1';
  } catch {
    /* private mode */
  }
  setInspectorCollapsed(inspector, { persist: false });
  syncInspectorToggleUI();
  dom.inspectorCollapseBtn?.addEventListener('click', () => {
    if (isInspectorDrawer()) {
      setInspectorOpen(!document.body.classList.contains('inspector-open'));
      return;
    }
    setInspectorCollapsed(!document.body.classList.contains('inspector-collapsed'));
  });
}

function setZoom(value) {
  const next = Math.min(4, Math.max(0.25, Math.round(Number(value) * 100) / 100));
  state.zoom = next;
  if (dom.paper) dom.paper.style.zoom = String(next);
  if (dom.paperWrap) dom.paperWrap.classList.toggle('is-zoomed', Math.abs(next - 1) > 0.001);
  if (dom.zoomFitBtn) {
    const pct = Math.round(next * 100);
    const zoomed = Math.abs(next - 1) > 0.001;
    dom.zoomFitBtn.textContent = `${pct}%`;
    dom.zoomFitBtn.title = zoomed ? 'Reset zoom' : 'Fit canvas';
    dom.zoomFitBtn.setAttribute(
      'aria-label',
      zoomed ? `Zoom ${pct}% — reset to fit` : 'Fit canvas',
    );
  }
  updateSelectionOverlay();
}

function compareImageUrl() {
  if (state.preview.status === 'ready' && state.preview.url) return state.preview.url;
  if (state.image && state.image.url) return state.image.url;
  if (state.demoPreview && state.demoPreview.url) return state.demoPreview.url;
  if (state.demoSourceUrl) return state.demoSourceUrl;
  if (state.underlayUrl) return state.underlayUrl;
  if (state.loadedSource && state.loadedSource.url) return state.loadedSource.url;
  return '';
}

function compareAvailable(kind) {
  if (kind === 'image') return Boolean(compareImageUrl());
  if (kind === 'draw' || kind === 'svg') return Boolean(state.savedSvg);
  if (kind === 'edit') return Boolean(state.editSvg || state.savedSvg);
  return false;
}

function compareLabel(kind) {
  return kind === 'image'
    ? 'Source'
    : kind === 'draw'
      ? 'Draw'
      : kind === 'edit'
        ? 'Edit'
        : 'SVG';
}

function compareIsActive() {
  return Boolean(
    state.compare.a &&
      state.compare.b &&
      state.compare.a !== state.compare.b &&
      compareAvailable(state.compare.a) &&
      compareAvailable(state.compare.b),
  );
}

/** The source side of a split: the input image when one exists. */
function compareSourceKind() {
  if (compareAvailable('image')) return 'image';
  if (compareAvailable('draw')) return 'draw';
  return '';
}

/** What the canvas is currently showing, for the right-hand split side. */
function currentOutputKind() {
  if (state.sourceTab === 'trace' && compareAvailable('draw')) return 'draw';
  if (state.sourceTab === 'edit' && compareAvailable('edit')) return 'edit';
  if (compareAvailable('svg')) return 'svg';
  if (compareAvailable('draw')) return 'draw';
  return '';
}

function renderCompareVisual(kind) {
  if (kind === 'image') {
    const url = compareImageUrl();
    if (!url) return null;
    const img = document.createElement('img');
    img.src = url;
    img.alt = '';
    img.decoding = 'async';
    return img;
  }
  const text = kind === 'edit' ? state.editSvg || state.savedSvg : state.savedSvg;
  if (!text) return null;
  try {
    const root = document.importNode(parseSvgText(text), true);
    hardenSvgRoot(root);
    root.removeAttribute('width');
    root.removeAttribute('height');
    root.setAttribute('preserveAspectRatio', 'xMidYMid meet');
    if (state.canvasCrop) {
      root.setAttribute('viewBox', formatCropViewBox(state.canvasCrop));
    }
    return root;
  } catch {
    return null;
  }
}

function hideCompareOverlay() {
  for (const el of [dom.compareLayerA, dom.compareLayerB, dom.compareSplit, dom.compareTagA, dom.compareTagB]) {
    if (el) el.hidden = true;
  }
  if (dom.compareLayerA) dom.compareLayerA.replaceChildren();
  if (dom.compareLayerB) dom.compareLayerB.replaceChildren();
  hideHoverHighlight();
  hideSelection();
}

function showCompareSourceOnly() {
  const kind = compareSourceKind();
  const view = kind ? renderCompareVisual(kind) : null;
  if (!view) {
    hideCompareOverlay();
    return;
  }
  dom.compareLayerA.replaceChildren(view);
  dom.compareLayerA.hidden = false;
  if (dom.compareLayerB) {
    dom.compareLayerB.hidden = true;
    dom.compareLayerB.replaceChildren();
  }
  if (dom.compareSplit) dom.compareSplit.hidden = true;
  if (dom.compareTagA) {
    dom.compareTagA.hidden = false;
    dom.compareTagA.textContent = compareLabel(kind);
  }
  if (dom.compareTagB) dom.compareTagB.hidden = true;
  hideHoverHighlight();
  hideSelection();
}

function renderCompareLayers() {
  if (state.compare.mode === 'svg') {
    hideCompareOverlay();
    return;
  }
  if (state.compare.mode === 'source') {
    showCompareSourceOnly();
    return;
  }
  if (!compareIsActive()) {
    hideCompareOverlay();
    return;
  }
  const a = state.compare.a;
  const b = state.compare.b;
  const viewA = renderCompareVisual(a);
  const viewB = renderCompareVisual(b);
  if (!viewA || !viewB) {
    hideCompareOverlay();
    return;
  }
  dom.compareLayerA.replaceChildren(viewA);
  dom.compareLayerB.replaceChildren(viewB);
  dom.compareLayerA.hidden = false;
  dom.compareLayerB.hidden = false;
  dom.compareSplit.hidden = false;
  dom.compareTagA.hidden = false;
  dom.compareTagB.hidden = false;
  dom.compareTagA.textContent = compareLabel(a);
  dom.compareTagB.textContent = compareLabel(b);
  setCompareSplit(state.compare.split);
  hideHoverHighlight();
  hideSelection();
}

function setCompareSplit(value) {
  const pct = Math.min(100, Math.max(0, Math.round(Number(value))));
  state.compare.split = pct;
  if (dom.compareLayerB) dom.compareLayerB.style.setProperty('--split', `${pct}%`);
  if (dom.compareSplit) {
    dom.compareSplit.style.left = `${pct}%`;
    dom.compareSplit.setAttribute('aria-valuenow', String(pct));
  }
}

function resetCompareWorkspace() {
  state.compare.a = '';
  state.compare.b = '';
  state.compare.open = false;
  state.compare.mode = 'svg';
  state.compare.manual = false;
  hideCompareOverlay();
  syncCompareUI();
}

function autoPickCompare({ force = false } = {}) {
  if (!force && state.compare.manual && compareIsActive()) return;
  const source = compareSourceKind();
  const output = currentOutputKind();
  let a = source;
  let b = output && output !== source ? output : '';
  if (!a) a = output;
  if (!b) {
    b = ['edit', 'svg', 'draw'].find(
      (kind) => kind !== a && compareAvailable(kind),
    ) || '';
  }
  if (!a || !b || a === b) {
    state.compare.a = '';
    state.compare.b = '';
    state.compare.manual = false;
    return;
  }
  state.compare.a = a;
  state.compare.b = b;
  state.compare.manual = false;
}

function setViewMode(mode) {
  const next = mode === 'source' && !compareAvailable('image')
    ? 'svg'
    : mode === 'split' && !compareAvailable('svg') && !compareAvailable('draw')
      ? 'svg'
      : mode;
  if (next === 'split') {
    autoPickCompare({ force: !state.compare.manual || !compareIsActive() });
    if (!compareIsActive()) {
      state.compare.mode = 'svg';
    } else {
      const wasSplit = state.compare.mode === 'split';
      state.compare.mode = 'split';
      if (!wasSplit) setCompareSplit(50);
    }
  } else {
    state.compare.mode = next;
  }
  state.compare.open = false;
  syncCompareUI();
  if (state.compare.mode !== 'split') scheduleCropPreview();
}

function syncCompareUI() {
  if (state.compare.mode === 'source' && !compareAvailable('image')) {
    state.compare.mode = 'svg';
  }
  if (state.compare.mode === 'split') {
    if (!state.compare.manual) autoPickCompare({ force: true });
    if (!compareIsActive()) state.compare.mode = 'svg';
  }
  const mode = state.compare.mode;
  if (dom.viewSvgBtn) {
    const active = mode === 'svg';
    dom.viewSvgBtn.classList.toggle('is-active', active);
    dom.viewSvgBtn.setAttribute('aria-pressed', String(active));
  }
  if (dom.viewSplitBtn) {
    const enabled = Boolean(
      compareAvailable('svg') || compareAvailable('draw') || compareAvailable('image'),
    );
    dom.viewSplitBtn.disabled = !enabled;
    const active = mode === 'split';
    dom.viewSplitBtn.classList.toggle('is-active', active);
    dom.viewSplitBtn.setAttribute('aria-pressed', String(active));
  }
  if (dom.viewSourceBtn) {
    dom.viewSourceBtn.disabled = !compareAvailable('image');
    const active = mode === 'source';
    dom.viewSourceBtn.classList.toggle('is-active', active);
    dom.viewSourceBtn.setAttribute('aria-pressed', String(active));
  }
  if (dom.comparePairWrap) dom.comparePairWrap.hidden = mode !== 'split';
  if (dom.compareBtn) {
    const pair = compareIsActive()
      ? `${compareLabel(state.compare.a)} ↔ ${compareLabel(state.compare.b)}`
      : 'Pair';
    dom.compareBtn.textContent = pair;
    dom.compareBtn.title = compareIsActive()
      ? `Comparing ${compareLabel(state.compare.a)} and ${compareLabel(state.compare.b)} — click to change`
      : 'Choose which sources the split compares';
    dom.compareBtn.classList.toggle('is-active', compareIsActive());
    dom.compareBtn.setAttribute('aria-expanded', String(state.compare.open));
  }
  document.body.classList.toggle('compare-open', state.compare.open);
  document.body.dataset.viewMode = mode;
  if (dom.compareMenu) dom.compareMenu.hidden = !state.compare.open;
  for (const chip of dom.compareMenu ? dom.compareMenu.querySelectorAll('.compare-source') : []) {
    const kind = chip.dataset.source;
    if (kind === 'none') continue;
    const available = compareAvailable(kind);
    const picked = state.compare.a === kind || state.compare.b === kind;
    chip.disabled = !available;
    chip.setAttribute('aria-pressed', String(picked));
  }
  renderCompareLayers();
  scheduleCropPreview();
}

function pickCompareSource(kind) {
  if (!compareAvailable(kind)) return;
  const { a, b } = state.compare;
  if (a === kind) {
    state.compare.a = b;
    state.compare.b = '';
  } else if (b === kind) {
    state.compare.b = '';
  } else if (!a) {
    state.compare.a = kind;
    if (!state.compare.b) {
      state.compare.b = ['draw', 'svg', 'edit', 'image'].find(
        (candidate) => candidate !== kind && compareAvailable(candidate),
      ) || '';
    }
  } else if (!b) {
    state.compare.b = kind;
  } else {
    state.compare.b = kind;
  }
  state.compare.manual = true;
  if (!compareIsActive()) autoPickCompare({ force: true });
  if (state.compare.a && state.compare.b) state.compare.open = false;
  syncCompareUI();
}

function bindStageTools() {
  dom.viewSvgBtn?.addEventListener('click', () => setViewMode('svg'));
  dom.viewSplitBtn?.addEventListener('click', () => setViewMode('split'));
  dom.viewSourceBtn?.addEventListener('click', () => setViewMode('source'));
  dom.compareBtn?.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    state.compare.open = !state.compare.open;
    if (state.compare.open) autoPickCompare();
    syncCompareUI();
  });
  dom.compareMenu?.addEventListener('click', (event) => {
    const chip = event.target instanceof Element ? event.target.closest('.compare-source') : null;
    if (!chip) return;
    event.preventDefault();
    event.stopPropagation();
    if (chip.dataset.source === 'none') {
      state.compare.a = '';
      state.compare.b = '';
      state.compare.open = false;
      state.compare.manual = false;
      state.compare.mode = 'svg';
      syncCompareUI();
      return;
    }
    pickCompareSource(chip.dataset.source);
  });
  document.addEventListener('click', (event) => {
    if (!state.compare.open) return;
    if (event.target instanceof Element && event.target.closest('.compare-wrap')) return;
    state.compare.open = false;
    syncCompareUI();
  });
  dom.zoomOutBtn?.addEventListener('click', () => setZoom(state.zoom - 0.25));
  dom.zoomInBtn?.addEventListener('click', () => setZoom(state.zoom + 0.25));
  dom.zoomFitBtn?.addEventListener('click', () => setZoom(1));
  dom.paperWrap?.addEventListener(
    'wheel',
    (event) => {
      if (!(event.ctrlKey || event.metaKey)) return;
      event.preventDefault();
      setZoom(state.zoom + (event.deltaY < 0 ? 0.1 : -0.1));
    },
    { passive: false },
  );

  dom.paper?.addEventListener('pointerdown', handleCanvasPointerDown);
  window.addEventListener('pointermove', handleCanvasPointerMove);
  window.addEventListener('pointerup', handleCanvasPointerUp);
  window.addEventListener('pointercancel', handleCanvasPointerUp);
  for (const handle of dom.editSelection
    ? dom.editSelection.querySelectorAll('.sel-handle')
    : []) {
    handle.addEventListener('pointerdown', handleSelectionHandleDown);
  }
  dom.layersToggleBtn?.addEventListener('click', () => {
    state.editor.layersOpen = !state.editor.layersOpen;
    refreshLayersPanel();
    state.editor.instance?.measure();
  });
  dom.layerList?.addEventListener('click', (event) => {
    if (!(event.target instanceof Element)) return;
    const row = event.target.closest('.layer-row');
    if (!row || state.sourceTab !== 'edit') return;
    flushEditorDraft();
    if (!state.editor.valid || !state.editor.map) return;
    const start = Number(row.dataset.start);
    const record = recordForSourceStart(start);
    if (!record) return;
    selectCanvasElement(record.el);
    state.editor.instance?.scrollToLine(record.start);
  });
  const layerAction = (mode) => {
    if (mode === 'delete') deleteSelectedLayer();
    else reorderSelectedLayer(mode);
  };
  dom.layerFrontBtn?.addEventListener('click', () => layerAction('front'));
  dom.layerForwardBtn?.addEventListener('click', () => layerAction('forward'));
  dom.layerBackwardBtn?.addEventListener('click', () => layerAction('backward'));
  dom.layerBackBtn?.addEventListener('click', () => layerAction('back'));
  dom.layerDeleteBtn?.addEventListener('click', () => layerAction('delete'));

  let splitDrag = null;
  const card = document.querySelector('.paper');
  dom.compareSplit?.addEventListener('pointerdown', (event) => {
    event.preventDefault();
    splitDrag = { pointerId: event.pointerId };
    dom.compareSplit.setPointerCapture?.(event.pointerId);
  });
  dom.compareSplit?.addEventListener('pointermove', (event) => {
    if (!splitDrag) return;
    if (!card) return;
    const rect = card.getBoundingClientRect();
    if (!rect.width) return;
    setCompareSplit(((event.clientX - rect.left) / rect.width) * 100);
  });
  const endSplit = () => {
    splitDrag = null;
  };
  dom.compareSplit?.addEventListener('pointerup', endSplit);
  dom.compareSplit?.addEventListener('pointercancel', endSplit);
  dom.compareSplit?.addEventListener('dblclick', () => setCompareSplit(50));
  dom.compareSplit?.addEventListener('keydown', (event) => {
    const delta =
      event.key === 'ArrowLeft' ? -5 : event.key === 'ArrowRight' ? 5 : event.key === 'Home' ? -100 : event.key === 'End' ? 100 : 0;
    if (!delta) return;
    event.preventDefault();
    setCompareSplit(state.compare.split + delta);
  });
}

function codeIsPinned() {
  const el = dom.sourceScroll;
  return el.scrollHeight - el.scrollTop - el.clientHeight < 30;
}

function appendRawTrace(text) {
  const chunk = typeof text === 'string' ? text : String(text ?? '');
  if (!chunk) return;
  state.rawTrace += chunk;
  if (state.rawTrace.length > MAX_CODE_CHARS) {
    state.rawTrace = state.rawTrace.slice(-MAX_CODE_CHARS);
    state.rawTraceTruncated = true;
  }
  state.traceReady = true;
  if (!state.rawTraceId) state.rawTraceId = state.libraryId || state.jobId || 'live';
  if (state.sourceTab === 'trace') scheduleCodeMeta();
}

function scheduleCodeMeta() {
  if (codeMetaScheduled) return;
  codeMetaScheduled = true;
  window.requestAnimationFrame(() => {
    codeMetaScheduled = false;
    updateCodeMeta();
  });
}

function appendCode(text) {
  const chunk = typeof text === 'string' ? text : String(text ?? '');
  if (!chunk) return;
  state.code += chunk;
  let capped = false;

  if (state.code.length > MAX_CODE_CHARS) {
    state.code = state.code.slice(-MAX_CODE_CHARS);
    state.codeChars = state.code.length;
    state.codeTruncated = true;
    capped = true;
  } else {
    state.codeChars = state.code.length;
  }

  if (state.sourceTab === 'trace') {
    // Reading scroll geometry forces layout; only do it while Draw is visible.
    const pinned = codeIsPinned();
    if (capped || state.rawTraceTruncated) {
      dom.codePane.textContent = state.rawTrace;
    } else {
      const last = dom.codePane.lastChild;
      if (last && last.nodeType === Node.TEXT_NODE) last.appendData(chunk);
      else dom.codePane.appendChild(document.createTextNode(chunk));
    }
    if (pinned) dom.sourceScroll.scrollTop = dom.sourceScroll.scrollHeight;
  }

  // One metadata render per animation frame, not once per SSE frame.
  scheduleCodeMeta();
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

/**
 * Restore saved phase durations onto the four rows. Missing phases get "—";
 * no duration is ever derived from the total. Older sessions without a
 * phases block still read as completed, just without per-phase timings.
 */
function restoreTimeline(stats, elapsed, attempts = 1) {
  state.activePhase = '';
  state.phaseStartedAt = 0;
  const phases = sessionPhases(stats);
  for (const row of timelineRows) {
    row.classList.remove('is-active', 'is-error');
    row.classList.add('is-done');
    const time = row.querySelector('.tl-time');
    if (!time) continue;
    const value = phases ? phases[row.getAttribute('data-phase')] : null;
    time.textContent = value === null || value === undefined ? '—' : fmt.duration(value);
  }
  dom.timelineMeta.textContent = `${
    attempts > 1 ? 'final attempt' : 'restored'
  } · ${fmt.duration(elapsed)}`;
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
    if (state.running) dom.paper.classList.add('is-streaming');
  } else {
    dom.paper.classList.remove('is-streaming');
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
  if (dom.metricsBadge) {
    dom.metricsBadge.hidden = warnings.length === 0;
    dom.metricsBadge.textContent = '';
    dom.metricsBadge.title = warnings.length
      ? `${warnings.length} warning${warnings.length === 1 ? '' : 's'}`
      : '';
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

/** Read-only params line under the stat grid; empty for live/unsaved traces. */
function renderSessionMeta(item) {
  if (!dom.sessionMeta) return;
  const line = sessionMetaLine(item);
  dom.sessionMeta.textContent = line;
  dom.sessionMeta.title = line;
  dom.sessionMeta.hidden = !line;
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
    if (dom.statTotal) dom.statTotal.textContent = fmt.clock(elapsed);
    renderStatus();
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
  updateStatsUI();
  renderStatus();
  startClock();
}

function resetOutputForRun() {
  flushEditSave();
  clearSessionDocuments();
  state.sourceTab = 'trace';
  state.pendingOps.length = 0;
  state.frameScheduled = false;
  state.outputResetForRun = true;
  state.lastSeq = 0;
  state.firstTokenAt = 0;
  state.serverNodes = 0;
  state.viewBox = '';
  state.invalid = false;
  state.validated = false;
  state.truncated = false;
  state.model = null;
  state.finalSvg = '';
  state.draftSvg = '';
  state.attempts = 1;
  state.libraryId = '';
  state.warnings = [];
  state.activePhase = '';
  state.phaseStartedAt = 0;
  state.stats = { tokens: 0, tps: 0, bytes: 0, ttft: null, elements: 0 };
  state.code = '';
  state.codeChars = 0;
  state.codeTruncated = false;

  state.liveIndicator = false;
  if (dom.liveDot) dom.liveDot.hidden = true;
  if (dom.traceTab) dom.traceTab.classList.remove('is-live');
  clearSvgReady();
  resetCodePane();
  resetStatsUI();
  resetTimeline();
  renderWarnings();
  renderSessionMeta(null);
  prepareFreshCanvas();

  // A live run streams its raw model text into the Trace view by default.
  state.traceReady = true;
  setSourceTab('trace');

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
  setPhase('Queued');
  dom.jobIdLabel.textContent = 'starting…';
  renderBackendStat();
  setProgress(0.012);
  updateCanvasMeta();
  syncEmptyState();
  updateControls();
}

/**
 * A loop retry restarts generation inside the same job. Clear the previous
 * attempt's artwork, code, and stats while keeping the job id and clock.
 */
function resetAttemptForRetry() {
  state.pendingOps.length = 0;
  state.frameScheduled = false;
  state.firstTokenAt = 0;
  state.serverNodes = 0;
  state.viewBox = '';
  state.stats = { tokens: 0, tps: 0, bytes: 0, ttft: null, elements: 0 };
  if (live) live.reset();
  state.viewBox = live ? live.viewBox || '' : '';
  resetCodePane();
  resetStatsUI();
  state.traceReady = true;
  setSourceTab('trace');
  setProgress(0);
  updateCanvasMeta();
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
      const convertingBusy = Boolean(isBusy && payload && payload.code === 'converting');
      if (isBusy) {
        message = convertingBusy
          ? 'Converting a model — tracing resumes after'
          : 'Another trace is running.';
      } else if (status === 503) {
        message = 'The MLX model is not loaded. Run `uv run vixel fetch-model`, then restart.';
      } else {
        message = (payload && payload.message) || fallback;
      }
      if (isBusy && !convertingBusy) {
        // Another tab owns the slot: keep the pill/aria-busy consistent with
        // the disabled Trace button until /api/health reports busy=false.
        state.externalBusy = true;
        showNotice(['Another trace is holding the studio. The controls unlock when it finishes.']);
      } else if (convertingBusy) {
        refreshModels({ silent: true });
      }
      dom.timelineMeta.textContent = isBusy ? 'busy' : 'failed';
      setPhase(isBusy ? 'Busy' : 'Error');
      toast(
        isBusy ? 'warn' : 'error',
        String(message),
        isBusy ? 'Studio busy' : 'Could not start',
        { silent: true },
      );
      announce(String(message));
      renderStatus();
      updateControls();
    });
}

async function startJob({ demo = false } = {}) {
  if (state.running || state.starting) return;
  if (state.libraryOpen) setLibraryOpen(false, { restoreFocus: false });
  flushEditSave();
  stopReplay();
  if (state.cancelPending) {
    toast('warn', 'Waiting for the previous trace to finish cancelling. Try again in a moment.');
    return;
  }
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
  if (!demo && !state.image && !state.loadedSource) {
    toast('warn', 'Choose an image first, or run the demo.');
    return;
  }
  if (!demo && !sourceReady()) {
    toast('warn', 'Wait for the image preview to finish before tracing.');
    return;
  }
  if (!demo && !state.modelReady) {
    toast('warn', 'The MLX model is not ready. Use the demo, or fetch the model first.');
    return;
  }

  const params = readParams();
  if (!params) return;
  state.params = {
    temperature: params.temperature,
    max_tokens: params.max_tokens,
    seed: params.seed,
  };

  const typedName = dom.sessionName ? dom.sessionName.value.trim() : '';
  let sessionName = typedName;
  const retracing = Boolean(state.loadedTraceId && !state.image);
  if (!sessionName && retracing) {
    sessionName = `${state.loadedTraceTitle || 'Saved trace'} · retrace`;
  } else if (
    sessionName &&
    retracing &&
    sessionName === state.loadedTraceTitle &&
    !/ · retrace$/.test(sessionName)
  ) {
    // The inline title now carries the restored name, so an unchanged title
    // means "trace this source again" and keeps the old auto-suffix.
    sessionName = `${sessionName} · retrace`;
  }
  if (sessionName && sessionName !== typedName) setSessionTitleInput(sessionName);
  if (sessionName.length > 120) {
    toast('warn', 'Session names are limited to 120 characters.');
    if (dom.sessionName) dom.sessionName.focus();
    return;
  }

  // "Trace image" on a restored session works from its saved source and saves
  // a new session. The old session file is never touched.
  let uploadFile = state.image ? state.image.file : null;
  if (!demo && !uploadFile && state.loadedSource) {
    state.starting = true;
    updateControls();
    try {
      const sourceResponse = await fetch(state.loadedSource.url, { cache: 'no-store' });
      if (!sourceResponse.ok) throw new Error(`source ${sourceResponse.status}`);
      const blob = await sourceResponse.blob();
      if (!blob || blob.size === 0) throw new Error('the saved source is empty');
      const base =
        String(state.loadedTraceTitle || 'saved trace')
          .replace(/[\\/:*?"<>|\s]+/g, '-')
          .replace(/^-+|-+$/g, '')
          .slice(0, 60) || 'saved-trace';
      uploadFile = new File([blob], `${base}.png`, {
        type: blob.type || 'image/png',
      });
    } catch {
      state.starting = false;
      updateControls();
      toast('error', 'The saved source image could not be loaded. Choose an image instead.');
      return;
    }
    state.starting = false;
    updateControls();
  }

  if (demo) clearLoadedTraceView();
  clearToasts();
  clearCompleteFlash();
  state.running = true;
  state.demo = demo;
  state.errorActive = false;
  state.cancelRequested = false;
  state.cancelNotified = false;
  state.terminal = false;
  state.terminalType = '';
  state.pendingTraceFocus = false;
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
  dom.paper.classList.remove('is-streaming');
  syncCanvasDot();
  updateControls();
  renderStatus();
  announce(demo ? 'Starting demo trace.' : 'Starting trace.');
  focusCancelOnStart();

  const controller = new AbortController();
  state.controller = controller;

  if (demo) {
    // Fetch the bundled demo input in parallel with the job. Progressive
    // enhancement: demo tracing works even if this preview is missing.
    prepareDemoVisuals().catch(() => {});
  }

  const form = new FormData();
  if (!demo && uploadFile) {
    form.append('image', uploadFile, uploadFile.name || 'image.png');
  }
  form.append('temperature', String(params.temperature));
  form.append('max_tokens', String(params.max_tokens));
  if (params.seed !== null) form.append('seed', String(params.seed));
  if (sessionName) form.append('name', sessionName);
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
      if (event.model && typeof event.model === 'object') state.model = event.model;
      renderBackendStat();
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
        syncLiveIndicator();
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
      syncLiveIndicator();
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
        syncLiveIndicator();
        appendRawTrace(event.text);
        appendCode(event.text);
      }
      break;
    }

    case 'retry': {
      // The server emits the explanatory ``warning`` immediately before this
      // event (and stores it in the job meta), so adding a second warning here
      // would duplicate the toast and the warning list.
      resetAttemptForRetry();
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

  if (event.model && typeof event.model === 'object') state.model = event.model;
  state.truncated = isTruncatedDone(event);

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
  const attempts = num(stats.attempts, 1);
  const retryClause = attempts > 1 ? ' · retried after a loop' : '';
  const savedClause = state.libraryId ? ' · saved to Sessions' : '';
  const doneAnnouncement = (payload) =>
    `${terminalAnnouncement(payload)}${attempts > 1 ? ' Retried after a repetition loop.' : ''}`;

  const svgText = typeof event.svg === 'string' ? event.svg : '';
  let authoritativePainted = false;
  if (svgText) {
    try {
      const root = parseSvgText(svgText);
      const stripped = hardenSvgRoot(root);
      swapStageRoot(root);
      state.finalSvg = stripped ? new XMLSerializer().serializeToString(root) : svgText;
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

  // One basis for the inspector/footer: the final SVG, not the raw stream.
  const artifact = artifactTelemetry(state.finalSvg);
  state.stats.bytes = artifact.bytes;
  state.stats.elements = artifact.elements;
  state.attempts = attempts;
  state.draftSvg = '';
  state.savedSvg = state.finalSvg;
  state.editSvg = '';
  state.editor.lastSaved = '';
  state.editor.saveState = 'idle';
  syncEditBadge();

  if (state.libraryId === '' && event.library_id) state.libraryId = String(event.library_id);

  // Keep the raw stream attached to the saved session, then show the repaired
  // SVG by default while keeping the Trace tab one click away.
  if (state.libraryId && state.rawTrace) {
    cacheTrace(String(state.libraryId), state.rawTrace);
    state.rawTraceId = String(state.libraryId);
  }
  state.traceReady = Boolean(state.rawTrace);
  // If the user deliberately opened Metrics during the run, keep it open so
  // the final TTFT/total/chars land in view. Code is one click away.
  setSourceTab('svg', { inspector: state.inspectorTab !== 'metrics' });
  if (state.finalSvg) flashSvgReady();
  if (state.libraryId) {
    renderSessionMeta({
      id: state.libraryId,
      params: state.params,
      stats: {
        attempts,
        attempts_detail: Array.isArray(stats.attempts_detail)
          ? stats.attempts_detail
          : [],
      },
    });
  }

  if (Array.isArray(event.warnings)) {
    for (const warning of event.warnings) addWarning(warning, { toast: false });
  }
  if (state.truncated && !state.warnings.includes(TRUNCATION_WARNING)) {
    addWarning(TRUNCATION_WARNING, { toast: false });
  }
  if (event.valid === false) {
    addWarning('The finished SVG is marked invalid. It is shown exactly as returned.', { toast: false });
  }
  if (state.preview.alpha) {
    // The run note keeps the alpha disclosure attached to the result, even
    // after the source panel scrolls out of view.
    addWarning(ALPHA_NOTE, { toast: false });
  }

  // Any queued paint is superseded by the authoritative document.
  state.pendingOps.length = 0;
  state.frameScheduled = false;

  if (authoritativePainted) fadeOutUnderlay();
  flashComplete();

  finishTimeline('done');
  setPhase(state.truncated ? 'Partial' : 'Complete');
  dom.jobIdLabel.textContent = state.jobShort || 'complete';
  dom.stage.classList.remove('is-running');
  dom.stage.classList.add('is-complete');
  dom.paper.classList.remove('is-streaming');
  setProgress(1);
  renderBackendStat();
  updateStatsUI();
  updateCanvasMeta();
  syncEmptyState();
  dom.emptyState.hidden = true;
  updateControls();

  if (state.invalid) {
    toast(
      'warn',
      `Trace finished, but the SVG failed validation. The returned document is on the canvas${retryClause}.`,
      '',
      { silent: true },
    );
    announce(doneAnnouncement({ type: 'done', invalid: true }));
  } else if (state.truncated) {
    toast(
      'warn',
      `Trace complete — ${fmt.duration(state.elapsed)} · ${fmt.number(state.stats.tokens)} tokens. Output ended early; the partial SVG is kept${retryClause}${savedClause}.`,
      'Partial trace',
      { silent: true },
    );
    announce(
      doneAnnouncement({
        type: 'done',
        truncated: true,
        tokens: state.stats.tokens,
        elapsed: state.elapsed,
      }),
    );
  } else {
    toast(
      'success',
      `Trace complete — ${fmt.duration(state.elapsed)} · ${fmt.number(state.stats.tokens)} tokens${retryClause}${savedClause}.`,
      '',
      { silent: true },
    );
    announce(
      doneAnnouncement({
        type: 'done',
        tokens: state.stats.tokens,
        elapsed: state.elapsed,
      }),
    );
  }

  // U11: the header count must move with the done frame. Increment
  // optimistically, then reconcile from /api/library.
  if (state.libraryId) {
    state.libraryCount = nextLibraryCount(state.libraryCount, state.library, state.libraryId);
    setLibraryCount(state.libraryCount);
    // Re-render now so the just-completed session is marked current; the
    // refresh below reconciles the count and the full card payload.
    renderLibrary();
  }
  refreshLibrary({ silent: true });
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
  dom.stage.classList.remove('is-complete');
  addWarning(message, { toast: false });
  toast(
    'error',
    message,
    prettyErrorCode(event.code) ? `Error · ${prettyErrorCode(event.code)}` : 'Trace failed',
    { silent: true },
  );
  announce(terminalAnnouncement({ type: 'error', reason: message }));
  updateCanvasMeta();
  syncEmptyState();
}

function handleCancelled(event) {
  if (state.terminal) return;
  state.terminal = true;
  state.terminalType = 'cancelled';
  state.errorActive = false;
  state.elapsed = num(event && event.elapsed, state.elapsed);
  captureCancelledDraft();

  finishTimeline('cancelled');
  setPhase('Cancelled');
  dom.timelineMeta.textContent = 'cancelled';
  dom.paper.classList.remove('is-streaming');
  dom.stage.classList.remove('is-complete');
  updateCanvasMeta();
  updateControls();
  syncEmptyState();
  notifyCancelled();
  announce(
    state.draftSvg || state.finalSvg
      ? 'Trace cancelled — draft kept on canvas, not saved to Sessions. Download or copy it before reloading.'
      : 'Trace cancelled.',
  );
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
  captureCancelledDraft();
  finishTimeline('cancelled');
  setPhase('Cancelled');
  dom.timelineMeta.textContent = 'cancelled';
  dom.paper.classList.remove('is-streaming');
  dom.stage.classList.remove('is-complete');
  updateCanvasMeta();
  updateControls();
  syncEmptyState();
  notifyCancelled();
  announce(
    state.draftSvg || state.finalSvg
      ? 'Trace cancelled — draft kept on canvas, not saved to Sessions. Download or copy it before reloading.'
      : 'Trace cancelled.',
  );
  finalizeRun();
}

function captureCancelledDraft() {
  if (state.finalSvg || state.draftSvg) return;
  if (!state.stats.elements) return;
  try {
    const serialized = serializeStage();
    if (serialized && serialized.trim()) state.draftSvg = serialized;
  } catch {
    /* keep the canvas; a draft is best-effort */
  }
}

function notifyCancelled() {
  if (state.cancelNotified) return;
  state.cancelNotified = true;
  const hasDraft = Boolean(state.draftSvg || state.finalSvg);
  toast(
    'info',
    hasDraft
      ? 'Trace cancelled — draft kept on canvas (not saved; download or copy it before reloading).'
      : 'Trace cancelled.',
    'Draft',
    { silent: true },
  );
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
  dom.stage.classList.remove('is-complete');
  addWarning(text, { toast: false });
  toast('error', text, 'Trace failed', { silent: true });
  announce(terminalAnnouncement({ type: 'error', reason: text }));
  updateCanvasMeta();
  syncEmptyState();
}

function finalizeRun() {
  if (!state.running) return;
  const type = state.terminalType || 'error';
  // Capture this before hiding Cancel: the browser may blur it automatically.
  const restoreTraceFocus = focusWasOnTraceOrBody();

  if (type !== 'done' && state.outputResetForRun) {
    flushPendingNow();
  }

  state.running = false;
  // HandleDone sets the saved document while the run is still active, so the
  // editor could not mount then (svgEditorAvailable() hides it during a run).
  // Re-sync and repaint the pane now that the run has settled.
  syncSourceTabs();
  renderSourcePane();
  syncLiveIndicator();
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
  // During streaming, open shapes hide their fill (see live.js/style.css).
  // At the terminal state, restore it so a partial or cancelled canvas matches
  // the saved SVG; a completed run has already swapped in the authoritative root.
  try {
    for (const el of Array.from(dom.liveSvg.querySelectorAll('.is-drawing'))) {
      el.classList.remove('is-drawing');
    }
  } catch {
    /* detached canvas */
  }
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

  if (type === 'cancelled') beginCancelSettlement();

  updateStatsUI();
  updateCanvasMeta();
  syncEmptyState();
  updateControls();
  renderStatus();
  state.pendingTraceFocus = restoreTraceFocus;
  focusTraceAfterTerminal();
  state.outputResetForRun = false;
}

/* ------------------------------------------------------------------ */
/* Cancel                                                              */
/* ------------------------------------------------------------------ */

function beginCancelSettlement() {
  state.cancelPending = true;
  if (state.cancelSettleTimer === null) {
    state.cancelSettleStarted = performance.now();
    const tick = () => {
      if (!state.cancelPending) {
        stopCancelSettlementTimer();
        return;
      }
      if (performance.now() - state.cancelSettleStarted > CANCEL_SETTLE_TIMEOUT_MS) {
        finishCancelSettlement();
        return;
      }
      // /api/health tells us when the server has actually released the slot.
      refreshHealth();
    };
    state.cancelSettleTimer = window.setInterval(tick, CANCEL_SETTLE_MS);
    tick();
  }
  updateControls();
  renderStatus();
}

function stopCancelSettlementTimer() {
  if (state.cancelSettleTimer !== null) {
    window.clearInterval(state.cancelSettleTimer);
    state.cancelSettleTimer = null;
  }
}

function finishCancelSettlement() {
  state.cancelPending = false;
  stopCancelSettlementTimer();
  updateControls();
  renderStatus();
  focusTraceAfterTerminal();
}

function cancelJob() {
  if (!state.running || state.cancelRequested) return;
  state.cancelRequested = true;
  beginCancelSettlement();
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

/** Refresh /api/models shortly after a phase change (cleanup sizes lag a beat). */
function scheduleModelsRefresh(delay = 400) {
  if (state.models.refreshTimer !== null) {
    window.clearTimeout(state.models.refreshTimer);
  }
  state.models.refreshTimer = window.setTimeout(() => {
    state.models.refreshTimer = null;
    refreshModels({ silent: true });
  }, delay);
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
    if (!safe.converting && !localConversionRunning()) {
      state.models.settledUntilClear = false;
      if (state.models.cancelRequested) {
        state.models.cancelRequested = false;
        if (state.models.status === 'Cancelling conversion…') setModelsStatus('');
      }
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
    renderCleanup();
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
  const converting =
    Boolean(observedConversion()) || Boolean(cleanup && cleanup.conversion_active);
  const includeDownloads = Boolean(dom.cleanupDownloads && dom.cleanupDownloads.checked);
  const view = cleanupView({
    cleanup,
    converting,
    online: state.online,
    includeDownloads,
  });
  const downloadBytes = cleanup ? Number(cleanup.download_bytes) || 0 : 0;
  const traceBusy =
    state.running ||
    state.externalBusy ||
    Boolean(state.models.selecting) ||
    ['switching', 'loading'].includes(healthModelState(state.health));
  const disabled = view.disabled || traceBusy || !state.online;

  if (dom.cleanupSize) dom.cleanupSize.textContent = view.size;
  if (dom.cleanupCopy) dom.cleanupCopy.textContent = view.copy;
  if (dom.cleanupDownloads) {
    dom.cleanupDownloads.disabled = view.downloadsDisabled || traceBusy || !state.online;
    dom.cleanupDownloads.parentElement.title =
      downloadBytes > 0
        ? `Cached download: ${fmt.bytes(downloadBytes)}`
        : 'Nothing cached';
  }
  dom.cleanupBtn.disabled = disabled;
  dom.cleanupBtn.textContent =
    view.converting || disabled || view.bytes <= 0
      ? 'Clean up'
      : `Clean up ${fmt.bytes(view.bytes)}`;
  if (dom.cleanupHint) {
    dom.cleanupHint.textContent = view.converting
      ? view.hint
      : traceBusy || !state.online
        ? 'Unavailable while the studio is busy'
        : view.hint;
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
  // A server payload can lag the terminal SSE frame. Once this dialog owns a
  // terminal state, keep showing it until /api/models reports converting=null
  // instead of flashing the external "in progress" path back on screen.
  const view = conversionPanelView({
    status: conv.status,
    converting: observed,
    settledUntilClear: state.models.settledUntilClear,
  });
  const external = view.external;
  const show = view.show;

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
  state.models.settledUntilClear = true;
  stopConversionTicker();
  dom.convertElapsed.textContent = fmt.clock(conversionElapsedSeconds());
  const name = modelName(conv.model || {});
  toast('success', `${name} converted. It is not active yet — use it when you want.`, 'Model ready');
  announce(`${name} converted and ready to use.`);
  state.models.signature = '';
  refreshModels({ silent: true });
  scheduleModelsRefresh(500);
  refreshHealth();
}

function handleConversionError(conv) {
  clearObservedConversion();
  state.models.settledUntilClear = true;
  stopConversionTicker();
  const copy = conversionErrorCopy(conv.error);
  toast('error', copy, 'Conversion failed');
  announce(`Conversion failed: ${copy}`);
  state.models.signature = '';
  refreshModels({ silent: true });
  scheduleModelsRefresh(500);
  refreshHealth();
}

function handleConversionCancelled() {
  clearObservedConversion();
  state.models.settledUntilClear = true;
  stopConversionTicker();
  setModelsStatus('');
  toast('info', 'Conversion cancelled. Nothing was switched.');
  announce('Conversion cancelled.');
  state.models.signature = '';
  refreshModels({ silent: true });
  scheduleModelsRefresh(500);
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
  renderCleanup();
  updateControls();
}

function finishConversionCancelled() {
  if (state.models.conversion.status !== 'running') return;
  state.models.conversion = { ...state.models.conversion, status: 'cancelled' };
  handleConversionCancelled();
  syncConversionPanel();
  syncModelsControls();
  renderCleanup();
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
  renderCleanup();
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
  state.models.settledUntilClear = false;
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
  renderCleanup();
  updateControls();
  // U13: refresh the cleanup snapshot as soon as the run starts so the
  // in-flight working copy never reads as CLEAN.
  refreshModels({ silent: true });
  scheduleModelsRefresh(600);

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
/* Session title (top bar)                                             */
/* ------------------------------------------------------------------ */

function setSessionTitleInput(value) {
  if (!dom.sessionName) return;
  const next = String(value || '');
  if (dom.sessionName.value !== next) dom.sessionName.value = next;
  state.titleSnapshot = next;
}

function currentLibraryItem() {
  const id = String(state.libraryId || '');
  if (!id) return null;
  return state.library.find((item) => String(item.id) === id) || null;
}

/** After a trace saves, show the server's title only when the user left it blank. */
function syncSessionTitleFromLibrary({ onlyIfEmpty = true } = {}) {
  const item = currentLibraryItem();
  if (!item) return;
  const title = sessionTitle(item);
  if (!title) return;
  state.loadedTraceTitle = title;
  if (onlyIfEmpty && dom.sessionName && dom.sessionName.value.trim()) return;
  setSessionTitleInput(title);
}

async function commitSessionTitle() {
  const input = dom.sessionName;
  if (!input || state.titleSaving || state.running || state.starting) return;
  const id = String(state.libraryId || state.loadedTraceId || '');
  const current = state.loadedTraceTitle || '';
  const next = input.value.trim();
  if (!next) {
    input.value = current;
    state.titleSnapshot = current;
    return;
  }
  if (!id || next === current) {
    state.titleSnapshot = next;
    return;
  }
  state.titleSaving = true;
  input.classList.add('is-saving');
  input.disabled = true;
  try {
    const res = await fetch(`/api/library/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      cache: 'no-store',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ title: next }),
    });
    const payload = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(
        payload && payload.message ? String(payload.message) : `The server returned ${res.status}.`,
      );
    }
    const updated =
      payload && payload.item && typeof payload.item === 'object'
        ? payload.item
        : null;
    state.library = state.library.map((item) =>
      String(item.id) === id ? { ...item, ...(updated || {}), title: next } : item,
    );
    state.loadedTraceTitle = next;
    setSessionTitleInput(next);
    renderLibrary();
  } catch (error) {
    input.value = current || state.titleSnapshot;
    setSessionTitleInput(current || state.titleSnapshot);
    toast('error', error && error.message ? error.message : 'Could not rename the session.');
  } finally {
    state.titleSaving = false;
    input.classList.remove('is-saving');
    updateControls();
  }
}

/* ------------------------------------------------------------------ */
/* Library                                                             */
/* ------------------------------------------------------------------ */

function setLibraryCount(count) {
  const n = Math.max(0, Math.round(num(count, 0)));
  state.libraryCount = n;
  dom.libraryCount.textContent = fmt.number(n);
  dom.libraryCount.setAttribute('aria-hidden', 'true');
  dom.libraryBtn.setAttribute(
    'aria-label',
    `Session history, ${fmt.number(n)} session${n === 1 ? '' : 's'}`,
  );
}

function libraryIsModal() {
  return window.matchMedia('(max-width: 760px)').matches;
}

function setLibraryBackgroundInert(inert) {
  for (const selector of ['header.topbar', 'main.workspace']) {
    const el = document.querySelector(selector);
    if (!el) continue;
    if (inert) el.setAttribute('inert', '');
    else el.removeAttribute('inert');
  }
}

/** The Sessions sheet covers the stage footer, so keep those controls out of
    the tab order. The inspector stays active beside the sheet. */
function setLibraryCoveredInert(inert) {
  for (const selector of ['.stage-foot']) {
    const el = document.querySelector(selector);
    if (!el) continue;
    if (inert) el.setAttribute('inert', '');
    else el.removeAttribute('inert');
  }
}

function setLibraryOpen(open, { restoreFocus = true } = {}) {
  const wasOpen = state.libraryOpen;
  const modal = libraryIsModal();
  state.libraryOpen = Boolean(open);
  dom.library.hidden = !state.libraryOpen;
  document.body.classList.toggle('library-open', state.libraryOpen);
  dom.libraryBtn.setAttribute('aria-expanded', String(state.libraryOpen));
  if (state.libraryOpen) {
    if (modal) {
      dom.library.setAttribute('role', 'dialog');
      dom.library.setAttribute('aria-modal', 'true');
      dom.library.setAttribute('aria-labelledby', 'libraryTitle');
    } else {
      dom.library.removeAttribute('role');
      dom.library.removeAttribute('aria-modal');
      dom.library.removeAttribute('aria-labelledby');
    }
    setInspectorOpen(false, { focus: false, restoreFocus: false });
    // Apply the inert contract after the drawers close: their own a11y sync
    // resets backgrounds and would otherwise clear this.
    if (modal) {
      setLibraryBackgroundInert(true);
      setLibraryCoveredInert(false);
    } else {
      setLibraryBackgroundInert(false);
      setLibraryCoveredInert(true);
    }
    refreshLibrary();
    // The panel appears before its cards finish loading; land keyboard focus
    // on the stable close control so the library is immediately usable.
    dom.closeLibrary.focus();
  } else {
    dom.library.removeAttribute('role');
    dom.library.removeAttribute('aria-modal');
    dom.library.removeAttribute('aria-labelledby');
    state.librarySelecting = false;
    state.librarySelection.clear();
    updateLibrarySelectionUI();
    setLibraryBackgroundInert(false);
    setLibraryCoveredInert(false);
    syncDrawerA11y();
    if (wasOpen && restoreFocus) {
      const active = document.activeElement;
      if (modal || !active || active === document.body || dom.library.contains(active)) {
        dom.libraryBtn.focus();
      }
    }
  }
}

function selectedLibraryItems() {
  return state.library.filter((item) => state.librarySelection.has(String(item.id)));
}

function updateLibrarySelectionUI() {
  const selecting = state.librarySelecting;
  const count = state.librarySelection.size;
  document.body.classList.toggle('library-selecting', selecting);
  document.body.classList.toggle('library-has-selection', count > 0);
  if (dom.libraryTitle) {
    dom.libraryTitle.textContent = selecting
      ? count
        ? `${fmt.number(count)} selected`
        : 'Select sessions'
      : 'Sessions';
  }
  if (dom.librarySub) dom.librarySub.hidden = selecting;
  if (dom.newSessionBtn) dom.newSessionBtn.hidden = selecting;
  if (dom.refreshLibraryBtn) dom.refreshLibraryBtn.hidden = selecting;
  if (dom.selectModeBtn) {
    dom.selectModeBtn.setAttribute('aria-pressed', String(selecting));
    dom.selectModeBtn.setAttribute(
      'aria-label',
      selecting ? 'Finish selecting sessions' : 'Select sessions for bulk deletion',
    );
    dom.selectModeBtn.title = selecting
      ? 'Finish selecting'
      : 'Select sessions for bulk deletion';
  }
  if (dom.selectModeLabel) dom.selectModeLabel.textContent = selecting ? 'Done' : 'Select';
  if (dom.selectModeBtn) {
    dom.selectModeBtn.disabled =
      state.libraryDeleting || (!selecting && state.library.length === 0);
  }
  if (dom.bulkDeleteBtn) {
    dom.bulkDeleteBtn.hidden = !selecting;
    dom.bulkDeleteBtn.disabled = !selecting || count === 0 || state.libraryDeleting;
    dom.bulkDeleteBtn.setAttribute(
      'aria-label',
      count ? `Delete ${fmt.number(count)} selected sessions` : 'Delete selected sessions',
    );
  }
  if (dom.bulkDeleteLabel) {
    dom.bulkDeleteLabel.textContent = state.libraryDeleting
      ? 'Deleting…'
      : count
        ? `Delete ${fmt.number(count)}`
        : 'Delete';
  }
}

function clearLibrarySelection() {
  state.librarySelection.clear();
  for (const card of dom.libraryList.querySelectorAll('.lib-card')) {
    card.classList.remove('is-selected');
    const checkbox = card.querySelector('.lib-select');
    if (checkbox) checkbox.checked = false;
  }
  updateLibrarySelectionUI();
}

function setLibrarySelecting(selecting) {
  const next = Boolean(selecting);
  if (state.librarySelecting === next) return;
  state.librarySelecting = next;
  state.librarySelection.clear();
  renderLibrary();
  if (next) dom.selectModeBtn?.focus({ preventScroll: true });
}

async function bulkDeleteSelected() {
  if (state.libraryDeleting) return;
  const items = selectedLibraryItems();
  if (!items.length) return;
  const n = items.length;
  const ok = await askConfirm({
    kicker: 'Delete sessions',
    title: `Remove ${fmt.number(n)} ${n === 1 ? 'session' : 'sessions'}?`,
    copy: `This removes the selected ${n === 1 ? 'session and its source image' : 'sessions and their source images'} from local history. It cannot be undone.`,
    confirm: `Delete ${fmt.number(n)}`,
  });
  if (!ok) return;
  const currentDeleted = items.some(
    (item) => String(item.id) === String(state.libraryId),
  );
  state.libraryDeleting = true;
  updateLibrarySelectionUI();
  const results = await Promise.allSettled(
    items.map(async (item) => {
      const res = await fetch(`/api/library/${encodeURIComponent(item.id)}`, {
        method: 'DELETE',
        cache: 'no-store',
        headers: { Accept: 'application/json' },
      });
      if (!res.ok) throw new Error(`The server returned ${res.status}.`);
      return String(item.id);
    }),
  );
  const deleted = new Set();
  let failed = 0;
  for (let index = 0; index < results.length; index += 1) {
    const result = results[index];
    if (result.status === 'fulfilled') deleted.add(String(items[index].id));
    else failed += 1;
  }
  state.libraryDeleting = false;
  state.library = state.library.filter((item) => !deleted.has(String(item.id)));
  state.librarySelection.clear();
  if (currentDeleted && state.libraryId && !state.library.some((item) => String(item.id) === String(state.libraryId))) {
    clearLoadedTraceView();
    clearOutput();
    releaseLoadedSource();
    setSessionTitleInput('');
    updateFileUI();
    updateCanvasMeta();
    renderStatus();
  }
  if (!state.library.length) state.librarySelecting = false;
  setLibraryCount(state.library.length);
  renderLibrary();
  updateControls();
  if (state.libraryOpen) {
    dom.selectModeBtn?.focus({ preventScroll: true });
  }
  if (failed) {
    toast(
      'warn',
      deleted.size
        ? `Deleted ${fmt.number(deleted.size)} ${deleted.size === 1 ? 'session' : 'sessions'}; ${fmt.number(failed)} could not be removed.`
        : `Could not delete the selected ${failed === 1 ? 'session' : 'sessions'}.`,
    );
  } else {
    toast(
      'success',
      `Deleted ${fmt.number(deleted.size)} ${deleted.size === 1 ? 'session' : 'sessions'}.`,
    );
  }
}

function renderLibrary() {
  const active = document.activeElement;
  const focusedCard =
    active && dom.library.contains(active) && active.closest
      ? active.closest('li.lib-card')
      : null;
  const focusedId = focusedCard ? focusedCard.dataset.id : '';
  const focusedDelete = Boolean(
    active && active.classList && active.classList.contains('lib-delete'),
  );
  const focusedRename = Boolean(
    active && active.classList && active.classList.contains('lib-rename'),
  );
  dom.libraryList.replaceChildren();
  const items = state.library;
  const validIds = new Set(items.map((item) => String(item.id || '')));
  for (const id of state.librarySelection) {
    if (!validIds.has(id)) state.librarySelection.delete(id);
  }
  dom.libraryEmpty.hidden = items.length > 0;
  dom.libraryEmpty.textContent =
    state.libraryLoading
      ? 'Loading sessions…'
      : items.length
        ? ''
        : 'No sessions yet. Finished traces land here automatically.';
  dom.librarySub.textContent = items.length
    ? `${fmt.number(items.length)} session${items.length === 1 ? '' : 's'}`
    : 'session history';

  const currentId = String(state.libraryId || '');
  for (const item of items) {
    const id = String(item.id || '');
    const current = currentId !== '' && id === currentId;
    const li = document.createElement('li');
    li.className = 'lib-card';
    li.dataset.id = id;
    if (current) li.classList.add('is-current');
    const selected = state.librarySelection.has(id);
    if (selected) li.classList.add('is-selected');

    const select = document.createElement('input');
    select.type = 'checkbox';
    select.className = 'lib-select';
    select.checked = selected;
    select.setAttribute('aria-label', `Select session “${sessionTitle(item)}”`);
    select.addEventListener('change', () => {
      if (select.checked) state.librarySelection.add(id);
      else state.librarySelection.delete(id);
      li.classList.toggle('is-selected', select.checked);
      updateLibrarySelectionUI();
    });

    const open = document.createElement('button');
    open.type = 'button';
    open.className = 'lib-open';
    open.setAttribute(
      'aria-label',
      state.librarySelecting
        ? `Select session “${sessionTitle(item)}”`
        : current
          ? `${libraryOpenLabel(item)} (currently viewing)`
          : libraryOpenLabel(item),
    );
    if (current) open.setAttribute('aria-current', 'true');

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
    const badgeInfo = libraryBadge(item);
    if (badgeInfo.tone !== 'valid') badge.classList.add(badgeInfo.tone);
    badge.textContent = badgeInfo.text;
    badge.title = badgeInfo.title;
    badge.setAttribute('aria-label', badgeInfo.title);
    thumb.append(img, badge);
    if (current) {
      const viewing = document.createElement('span');
      viewing.className = 'lib-viewing';
      viewing.textContent = 'VIEWING';
      thumb.append(viewing);
    }
    if (item.has_edit) {
      const edited = document.createElement('span');
      edited.className = 'lib-edited';
      edited.textContent = 'EDITED';
      edited.title = 'This session has a saved edit';
      thumb.append(edited);
    }

    const name = sessionTitle(item);
    const compactName = sessionCompactTitle(item);
    const title = document.createElement('span');
    title.className = 'lib-title';
    title.textContent = compactName;
    title.title = `${name} · ${libraryModelName(item)}`;

    const meta = document.createElement('span');
    meta.className = 'lib-meta';
    const time = document.createElement('span');
    time.className = 'lib-time';
    time.textContent = formatRelativeTime(item.created);
    const summary = document.createElement('span');
    summary.className = 'lib-summary';
    summary.textContent = sessionCardCompactMeta(item);
    summary.title = sessionCardMeta(item);
    meta.append(time, summary);

    open.append(thumb, title, meta);
    open.addEventListener('click', () => {
      if (state.librarySelecting) {
        const next = !state.librarySelection.has(id);
        if (next) state.librarySelection.add(id);
        else state.librarySelection.delete(id);
        select.checked = next;
        li.classList.toggle('is-selected', next);
        updateLibrarySelectionUI();
        return;
      }
      loadLibraryItem(item, open);
    });

    const rename = document.createElement('button');
    rename.type = 'button';
    rename.className = 'lib-rename';
    rename.setAttribute('aria-label', `Rename session “${name}”`);
    rename.title = 'Rename session';
    rename.innerHTML =
      '<svg viewBox="0 0 16 16" width="11" height="11" fill="none" stroke="currentColor" stroke-width="1.4" aria-hidden="true"><path d="M3 11.4 11.2 3.2l1.6 1.6L4.6 13 3 13.4z" stroke-linecap="round" stroke-linejoin="round"></path><path d="m9.7 4.7 1.6 1.6" stroke-linecap="round"></path></svg>';
    rename.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      renameLibraryItem(item);
    });

    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'lib-delete';
    del.setAttribute('aria-label', libraryDeleteLabel(item));
    del.innerHTML =
      '<svg viewBox="0 0 16 16" width="11" height="11" fill="none" stroke="currentColor" stroke-width="1.4" aria-hidden="true"><path d="M3.5 4.5h9M6.5 4.5V3h3v1.5M5 4.5l.5 8h5l.5-8" stroke-linecap="round" stroke-linejoin="round"></path></svg>';
    del.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      deleteLibraryItem(item);
    });

    li.append(select, open, rename, del);
    dom.libraryList.append(li);
  }

  updateLibrarySelectionUI();

  if (focusedId && state.libraryOpen) {
    const card = dom.libraryList.querySelector(`li.lib-card[data-id="${focusedId}"]`);
    const target = card
      ? card.querySelector(
          focusedDelete
            ? '.lib-delete'
            : focusedRename
              ? '.lib-rename'
              : '.lib-open',
        )
      : null;
    if (target) target.focus({ preventScroll: true });
  }
}

async function refreshLibrary({ silent = false } = {}) {
  if (state.libraryLoading) return;
  state.libraryLoading = true;
  if (!silent) {
    dom.libraryEmpty.hidden = false;
    dom.libraryEmpty.textContent = 'Loading sessions…';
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
    if (!state.running) syncSessionTitleFromLibrary();
  } catch {
    state.libraryLoading = false;
    state.library = [];
    dom.libraryList.replaceChildren();
    dom.libraryEmpty.hidden = false;
    dom.libraryEmpty.textContent = state.online
      ? 'Could not load sessions.'
      : "Couldn't reach the studio server.";
    dom.librarySub.textContent = 'unavailable';
    if (!silent) toast('error', 'The session history could not be loaded.');
  }
}

function imageDimensions(url) {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () =>
      resolve({
        width: img.naturalWidth || 0,
        height: img.naturalHeight || 0,
      });
    img.onerror = () => resolve({ width: 0, height: 0 });
    img.src = url;
  });
}

/** Fetch a saved trace's source PNG; never make the trace itself depend on it. */
async function fetchLibrarySource(item, token) {
  if (!item || item.has_source === false) return null;
  const controller = new AbortController();
  state.loadedSourceController = controller;
  try {
    const res = await fetch(`/api/library/${encodeURIComponent(item.id)}/source`, {
      method: 'GET',
      cache: 'no-store',
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const blob = await res.blob();
    if (!blob || blob.size === 0) return null;
    const url = URL.createObjectURL(blob);
    const dims = await imageDimensions(url);
    if (state.loadedSourceSeq !== token) {
      URL.revokeObjectURL(url);
      return null;
    }
    return { url, width: dims.width, height: dims.height, name: 'trace input' };
  } catch {
    return null;
  } finally {
    if (state.loadedSourceController === controller) state.loadedSourceController = null;
  }
}

async function loadLibraryItem(item, button) {
  if (state.running) {
    toast('warn', 'Cancel the current trace before restoring a session.');
    return;
  }
  flushEditSave();
  stopReplay();
  destroyEditor();
  clearSvgReady();
  if (!item || !item.id) return;
  clearToasts();
  if (button) button.disabled = true;

  // Clear every trace of the previous source before the new trace paints.
  releaseImage();
  state.demoPreview = null;
  clearLoadedTraceView();
  state.loadedTraceId = String(item.id);
  state.loadedTraceTitle = sessionTitle(item);
  setSessionTitleInput(state.loadedTraceTitle);
  updateFileUI();
  const sourceToken = state.loadedSourceSeq;
  const sourcePromise = fetchLibrarySource(item, sourceToken);

  try {
    const res = await fetch(`/api/library/${encodeURIComponent(item.id)}/svg`, {
      method: 'GET',
      cache: 'no-store',
    });
    if (!res.ok) throw new Error(`The server returned ${res.status}.`);
    const text = await res.text();
    const root = parseSvgText(text);
    const stripped = hardenSvgRoot(root);
    const hardenedText = stripped ? new XMLSerializer().serializeToString(root) : text;
    if (state.loadedSourceSeq !== sourceToken) return;

    const id = String(item.id);
    const elementCount = countElements(root);
    const restored = sessionStats(item, {
      elements: elementCount,
      bytes: new TextEncoder().encode(hardenedText).length,
    });
    const cachedTrace = state.traceCache.get(id);
    const artifact = artifactTelemetry(hardenedText);

    resetCodePane();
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
    state.truncated = isTruncatedDone(item);
    state.model = item.model && typeof item.model === 'object' ? item.model : null;
    state.backend = item.backend ? String(item.backend) : state.backend;
    clearCompleteFlash();
    fadeOutUnderlay();
    stopClock();
    state.jobId = id;
    state.jobShort = state.jobId.slice(0, 8);
    state.libraryId = id;
    state.finalSvg = hardenedText;
    state.savedSvg = hardenedText;
    state.editSvg = '';
    state.editor.lastSaved = '';
    state.editor.saveState = 'idle';
    syncEditBadge();
    state.draftSvg = '';
    state.params = item.params && typeof item.params === 'object' ? item.params : null;
    state.validated = item.valid !== false;
    state.invalid = item.valid === false;
    state.warnings = Array.isArray(item.warnings)
      ? item.warnings.map((warning) => String(warning)).filter(Boolean)
      : [];
    state.serverNodes = elementCount;
    state.stats = {
      tokens: restored.tokens,
      tps: restored.tps,
      bytes: artifact.bytes,
      ttft: restored.ttft,
      elements: artifact.elements,
    };
    state.attempts = restored.attempts;
    state.elapsed = restored.elapsed;
    state.rawTrace = typeof cachedTrace === 'string' ? cachedTrace : '';
    state.rawTraceId = state.rawTrace ? id : '';
    state.rawTraceTruncated = false;
    state.traceReady =
      item.has_trace !== false && (Boolean(state.rawTrace) || restored.tokens > 0);

    if (item.has_edit) {
      try {
        const editResponse = await fetch(
          `/api/library/${encodeURIComponent(id)}/edit`,
          { cache: 'no-store' },
        );
        if (editResponse.ok && state.loadedSourceSeq === sourceToken) {
          const payload = await editResponse.json();
          if (payload && typeof payload.svg === 'string' && payload.svg) {
            state.editSvg = payload.svg;
            state.editor.lastSaved = payload.svg;
            state.editor.saveState = 'saved';
            syncEditBadge();
          }
        }
      } catch {
        /* an unreadable edit falls back to the SVG document */
      }
    }

    applyRestoredParams(item);
    swapStageRoot(root);
    setCode(hardenedText);
    setSourceTab('svg');
    restoreTimeline(item.stats, restored.elapsed, restored.attempts);
    setPhase(state.truncated ? 'Partial' : 'Sessions');
    dom.jobIdLabel.textContent = state.jobShort;
    dom.stage.classList.remove('is-running', 'is-complete');
    dom.stage.setAttribute('aria-busy', 'false');
    dom.paper.classList.remove('is-streaming');
    dom.emptyState.hidden = true;
    renderBackendStat();
    renderSessionMeta(item);
    setProgress(0);
    if (state.invalid) {
      addWarning('This saved trace is marked invalid.', { toast: false });
    }
    const hasPartialWarning = state.warnings.some((message) =>
      /ended before <\/svg>|partial|auto-closed/i.test(message),
    );
    if (state.truncated && !hasPartialWarning) {
      addWarning(
        'This saved trace is partial — the model stopped before closing the SVG.',
        { toast: false },
      );
    }
    renderWarnings();
    updateStatsUI();
    updateCanvasMeta();
    updateControls();
    renderStatus();
    renderLibrary();

    // The source swap is best-effort: a trace without a saved input still
    // loads and the Setup picker falls back to no image.
    const loaded = await sourcePromise;
    if (state.loadedTraceId === String(item.id) && !state.image) {
      if (state.loadedSource && state.loadedSource.url && !loaded) {
        URL.revokeObjectURL(state.loadedSource.url);
      }
      state.loadedSource = loaded;
      updateFileUI();
      updateCanvasMeta();
      // The source arrives after the SVG; re-evaluate Trace now that the
      // restored input is available (and can be re-traced into a new session).
      updateControls();
    }

    if (state.loadedSourceSeq !== sourceToken) return;
    // Restoring is a direct response to a click, not a background event: the
    // canvas/inspector already change visibly, so no toast (the screen-reader
    // announcement below is the only non-visual feedback). Clicking through
    // sessions used to stack identical "Session restored" toasts.
    if (state.truncated) {
      announce(
        'Session restored — partial output; the model stopped before closing the SVG.',
      );
    } else {
      announce('Session restored onto the canvas.');
    }
    if (window.matchMedia('(max-width: 1100px)').matches) {
      setLibraryOpen(false);
    } else if (state.libraryOpen) {
      // Keep the desktop drawer open so the VIEWING badge and the rest of the
      // strip stay available for quick browsing.
      const restoredCard = dom.libraryList.querySelector(
        `li.lib-card[data-id="${id}"] .lib-open`,
      );
      if (restoredCard) restoredCard.focus({ preventScroll: false });
    }
  } catch (error) {
    if (state.loadedSourceSeq === sourceToken) {
      clearLoadedTraceView();
      updateFileUI();
      toast('error', error && error.message ? error.message : 'Could not restore that session.');
    }
  } finally {
    if (button) button.disabled = false;
  }
}

function askRename(current) {
  return new Promise((resolve) => {
    if (!dom.renameDialog) {
      resolve(null);
      return;
    }
    dom.renameInput.value = current || '';
    dom.renameDialog.returnValue = '';
    const onClose = () => {
      dom.renameDialog.removeEventListener('close', onClose);
      resolve(
        dom.renameDialog.returnValue === 'save'
          ? dom.renameInput.value.trim()
          : null,
      );
    };
    dom.renameDialog.addEventListener('close', onClose);
    try {
      dom.renameDialog.showModal();
    } catch {
      resolve(null);
      return;
    }
    dom.renameInput.focus();
    dom.renameInput.select();
  });
}

async function renameLibraryItem(item) {
  if (!item || !item.id) return;
  const current = sessionTitle(item);
  const next = await askRename(current);
  if (next === null) {
    const renameButton = dom.libraryList?.querySelector(
      `li.lib-card[data-id="${item.id}"] .lib-rename`,
    );
    (renameButton || dom.libraryBtn)?.focus();
    return;
  }
  if (!next || next === current) return;
  try {
    const res = await fetch(`/api/library/${encodeURIComponent(item.id)}`, {
      method: 'PATCH',
      cache: 'no-store',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ title: next }),
    });
    const payload = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(
        payload && payload.message
          ? String(payload.message)
          : `The server returned ${res.status}.`,
      );
    }
    const updated =
      payload && payload.item && typeof payload.item === 'object'
        ? payload.item
        : { ...item, title: next };
    state.library = state.library.map((row) =>
      String(row.id) === String(item.id) ? { ...row, ...updated } : row,
    );
    if (state.loadedTraceId === String(item.id)) {
      state.loadedTraceTitle = next;
      setSessionTitleInput(next);
    }
    renderLibrary();
    updateControls();
    toast('info', 'Session renamed.');
  } catch (error) {
    toast(
      'error',
      error && error.message ? error.message : 'Could not rename the session.',
    );
  }
}

async function startNewSession() {
  flushEditSave();
  stopReplay();
  clearSessionDocuments();
  if (state.running || state.starting) {
    toast('warn', 'Cancel the current trace before starting a new session.');
    return;
  }
  setLibraryOpen(false);
  releaseImage();
  clearLoadedTraceView();
  state.demoPreview = null;
  state.starting = false;
  clearOutput();
  setSessionTitleInput('');
  updateFileUI();
  updateControls();
  renderStatus();
  clearToasts();
  toast(
    'info',
    isDemoMode()
      ? 'New session ready — run the demo.'
      : 'New session ready — choose an image or run the demo.',
  );
  const next = isDemoMode()
    ? dom.emptyDemoBtn
    : dom.emptyChooseBtn;
  if (next && !next.hidden && !next.closest('[inert]')) {
    next.focus({ preventScroll: false });
  }
}

async function deleteLibraryItem(item) {
  if (!item || !item.id) return;
  const ok = await askConfirm({
    kicker: 'Delete session',
    title: 'Remove this session?',
    copy: deleteTraceCopy(item),
    confirm: 'Delete session',
  });
  if (!ok) return;
  try {
    const res = await fetch(`/api/library/${encodeURIComponent(item.id)}`, {
      method: 'DELETE',
      cache: 'no-store',
      headers: { Accept: 'application/json' },
    });
    if (!res.ok) throw new Error(`The server returned ${res.status}.`);
    const wasCurrent = String(state.libraryId) === String(item.id);
    const index = state.library.findIndex((entry) => entry.id === item.id);
    state.library = state.library.filter((entry) => entry.id !== item.id);
    setLibraryCount(state.library.length);
    if (wasCurrent) {
      clearLoadedTraceView();
      clearOutput();
      releaseLoadedSource();
      setSessionTitleInput('');
      updateFileUI();
      updateCanvasMeta();
    }
    renderLibrary();
    if (state.libraryOpen) {
      const nextItem = state.library[Math.min(index, state.library.length - 1)];
      const target = nextItem
        ? dom.libraryList.querySelector(
            `li.lib-card[data-id="${nextItem.id}"] .lib-open`,
          )
        : dom.closeLibrary;
      if (target) target.focus({ preventScroll: false });
    }
    toast('success', wasCurrent ? 'Session deleted. Canvas cleared.' : 'Session deleted.');
  } catch {
    toast('error', 'That session could not be deleted.');
  }
}

/** Guard the one unrecoverable editor action: leaving with a draft that was
 * never written to Sessions. */
function askConfirm({ kicker, title, copy, confirm }) {
  if (!dom.confirmDialog) return Promise.resolve(false);
  if (typeof dom.confirmDialog.showModal !== 'function') {
    return Promise.resolve(window.confirm(`${title}\n\n${copy}`));
  }
  if (dom.confirmDialog.open) return Promise.resolve(false);

  dom.confirmKicker.textContent = kicker || 'Delete session';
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
  const sourceName =
    (state.image && state.image.file && state.image.file.name) ||
    state.loadedTraceTitle ||
    (state.demoPreview ? 'demo-sunset' : '');
  const slug = String(sourceName)
    .replace(/\.[^.]+$/, '')
    .replace(/[^a-z0-9]+/gi, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  return slug ? `vixel-${slug}` : `vixel-${state.jobShort || stamp}`;
}

/** Canvas size in user units, read from the final SVG's root. */
function svgCanvasSize(root) {
  const viewBox = String(root.getAttribute('viewBox') || '')
    .trim()
    .split(/[\s,]+/)
    .map(Number);
  if (
    viewBox.length === 4 &&
    viewBox.every(Number.isFinite) &&
    viewBox[2] > 0 &&
    viewBox[3] > 0
  ) {
    return { x: viewBox[0], y: viewBox[1], width: viewBox[2], height: viewBox[3] };
  }
  const width = Number(root.getAttribute('width'));
  const height = Number(root.getAttribute('height'));
  if (Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0) {
    return { x: 0, y: 0, width, height };
  }
  return { x: 0, y: 0, width: 1024, height: 1024 };
}

/**
 * Render the SVG offscreen just long enough to measure its content bounds.
 * getBBox() needs a node attached to the document in Chromium.
 */
function measureSvgContent(root) {
  const host = document.createElement('div');
  host.setAttribute('aria-hidden', 'true');
  host.style.position = 'fixed';
  host.style.left = '-100000px';
  host.style.top = '0';
  host.style.width = '1024px';
  host.style.height = '1024px';
  host.style.overflow = 'hidden';
  host.style.pointerEvents = 'none';
  try {
    host.append(root);
    document.body.append(host);
    const bbox = root.getBBox();
    if (
      !bbox ||
      ![bbox.x, bbox.y, bbox.width, bbox.height].every(Number.isFinite) ||
      bbox.width <= 0 ||
      bbox.height <= 0
    ) {
      return null;
    }
    return { x: bbox.x, y: bbox.y, width: bbox.width, height: bbox.height };
  } catch {
    return null;
  } finally {
    host.remove();
  }
}

/** Measure the content and the padded export crop. `crop` is null when the
    content already fills the canvas. */
function cropExportPlan(svgText) {
  if (!dom.cropMargins || !dom.cropMargins.checked) return null;
  try {
    const root = parseSvgText(svgText);
    const canvas = svgCanvasSize(root);
    // cropViewBox() works in a 0-origin canvas; anything else is left alone.
    if (canvas.x !== 0 || canvas.y !== 0) return null;
    const content = measureSvgContent(root);
    if (!content) return null;
    const crop = cropViewBox(content, canvas);
    return { root, crop, content, canvas };
  } catch {
    return null;
  }
}

function formatCropEdge(value) {
  return String(Number(Number(value).toFixed(2)));
}

function formatCropViewBox(crop) {
  return [crop.x, crop.y, crop.width, crop.height].map(formatCropEdge).join(' ');
}

function exportSvgDocument(svgText) {
  const source = String(svgText || '');
  if (!source) return { svg: '', cropped: false };
  const plan = cropExportPlan(source);
  if (!plan || !plan.crop) return { svg: source, cropped: false };
  try {
    plan.root.setAttribute('viewBox', formatCropViewBox(plan.crop));
    plan.root.setAttribute('width', formatCropEdge(plan.crop.width));
    plan.root.setAttribute('height', formatCropEdge(plan.crop.height));
    if (!plan.root.getAttribute('xmlns')) plan.root.setAttribute('xmlns', NS);
    return { svg: new XMLSerializer().serializeToString(plan.root), cropped: true };
  } catch {
    return { svg: source, cropped: false };
  }
}

function downloadSvg() {
  const sourceText = state.finalSvg || state.draftSvg;
  if (!sourceText) {
    toast('warn', 'Nothing to download yet. Finish a trace first.');
    return;
  }
  const draft = !state.finalSvg && Boolean(state.draftSvg);
  const { svg, cropped } = exportSvgDocument(sourceText);
  downloadBlob(
    new Blob([svg], { type: 'image/svg+xml;charset=utf-8' }),
    `${downloadBaseName()}${draft ? '-draft' : ''}.svg`,
  );
  toast(
    state.truncated || draft ? 'warn' : 'success',
    draft
      ? `Draft SVG${cropped ? ' (cropped)' : ''} downloaded — not saved to Sessions.`
      : downloadNotice({ truncated: state.truncated, format: 'SVG', cropped }),
  );
}

async function downloadPng() {
  const sourceText = state.finalSvg || state.draftSvg;
  if (!sourceText) {
    toast('warn', 'Nothing to export yet. Finish a trace first.');
    return;
  }
  const draft = !state.finalSvg && Boolean(state.draftSvg);
  dom.downloadPngBtn.disabled = true;
  dom.downloadPngBtn.setAttribute('aria-busy', 'true');
  let blobUrl = '';
  try {
    const plan = cropExportPlan(sourceText);
    const root = plan ? plan.root : parseSvgText(sourceText);
    let outWidth = 2048;
    let outHeight = 2048;
    if (plan && plan.crop) {
      const longEdge = Math.max(plan.crop.width, plan.crop.height);
      const scale = 2048 / longEdge;
      outWidth = Math.max(1, Math.round(plan.crop.width * scale));
      outHeight = Math.max(1, Math.round(plan.crop.height * scale));
      root.setAttribute('viewBox', formatCropViewBox(plan.crop));
    }
    root.setAttribute('width', String(outWidth));
    root.setAttribute('height', String(outHeight));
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
    canvas.width = outWidth;
    canvas.height = outHeight;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas 2D is unavailable in this browser.');
    ctx.fillStyle = '#f4f0e6';
    ctx.fillRect(0, 0, outWidth, outHeight);
    ctx.drawImage(img, 0, 0, outWidth, outHeight);

    const pngBlob = await new Promise((resolve, reject) => {
      canvas.toBlob((blob) => {
        if (blob) resolve(blob);
        else reject(new Error('PNG encoding failed.'));
      }, 'image/png');
    });
    downloadBlob(pngBlob, `${downloadBaseName()}${draft ? '-draft' : ''}.png`);
    if (draft) {
      toast(
        'warn',
        `Draft PNG${plan ? ' (cropped)' : ''} downloaded — not saved to Sessions.`,
      );
    } else {
      toast(
        state.truncated ? 'warn' : 'success',
        state.truncated
          ? downloadNotice({ truncated: true, format: 'PNG', cropped: Boolean(plan) })
          : plan
            ? `PNG (cropped) exported at ${outWidth} × ${outHeight} on paper.`
            : 'PNG exported at 2048 × 2048 on paper.',
      );
    }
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

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  'summary',
  '[tabindex]:not([tabindex="-1"])',
].join(',');

function isVisibleControl(el) {
  if (!el || !el.isConnected) return false;
  if (el.closest('[hidden]')) return false;
  const style = window.getComputedStyle(el);
  if (!style || style.display === 'none' || style.visibility === 'hidden') return false;
  const rect = el.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
}

/** First keyboard-reachable control in a container (used when a drawer opens). */
function firstFocusableControl(root) {
  if (!root) return null;
  for (const el of root.querySelectorAll(FOCUSABLE_SELECTOR)) {
    if (isVisibleControl(el)) return el;
  }
  return null;
}

function focusFirstControl(root, fallback) {
  const target = firstFocusableControl(root) || fallback;
  if (target && typeof target.focus === 'function') {
    target.focus({ preventScroll: false });
  }
}

function isInspectorDrawer() {
  return window.matchMedia('(max-width: 1100px)').matches;
}

/** Apply the closed-drawer contract without touching desktop layout. */
function setPageBackgroundInert(inert) {
  // A modal-ish drawer must not leave covered controls in the tab order.
  // The open drawer itself and the scrim stay interactive.
  const background = [
    document.querySelector('.skip-link'),
    document.querySelector('.topbar'),
    document.querySelector('.center'),
    document.querySelector('.library'),
  ];
  for (const el of background) {
    if (!el) continue;
    if (inert) el.setAttribute('inert', '');
    else el.removeAttribute('inert');
  }
}

function syncDrawerA11y() {
  const inspectorOpen = document.body.classList.contains('inspector-open');
  const el = dom.inspector;
  if (el) {
    const view = drawerA11yState({ drawer: isInspectorDrawer(), open: inspectorOpen });
    if (view.inert) {
      el.setAttribute('inert', '');
      el.setAttribute('aria-hidden', 'true');
    } else {
      el.removeAttribute('inert');
      el.removeAttribute('aria-hidden');
    }
  }
  setPageBackgroundInert(isInspectorDrawer() && inspectorOpen);
}

function updateScrim() {
  dom.scrim.hidden = !document.body.classList.contains('inspector-open');
}

function setInspectorOpen(open, { focus = true, restoreFocus = true } = {}) {
  const next = Boolean(open);
  const wasOpen = document.body.classList.contains('inspector-open');
  if (next) setLibraryOpen(false, { restoreFocus: false });
  document.body.classList.toggle('inspector-open', next);
  if (!next && wasOpen) flushEditSave();
  dom.inspectorToggle.setAttribute('aria-expanded', String(next));
  syncInspectorToggleUI();
  syncDrawerA11y();
  updateScrim();
  updateControls();
  if (next && focus) {
    focusFirstControl(dom.inspector, dom.inspectorToggle);
  } else if (!next && wasOpen && restoreFocus) {
    const active = document.activeElement;
    if (!active || active === document.body || dom.inspector.contains(active)) {
      dom.inspectorToggle.focus();
    }
  }
}

function closeDrawers() {
  const inspectorWasOpen = document.body.classList.contains('inspector-open');
  if (inspectorWasOpen) flushEditSave();
  document.body.classList.remove('inspector-open');
  dom.inspectorToggle.setAttribute('aria-expanded', 'false');
  syncInspectorToggleUI();
  syncDrawerA11y();
  updateScrim();
  updateControls();
  if (inspectorWasOpen) dom.inspectorToggle.focus();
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

  const pickSourceFile = () => {
    if (state.running) return;
    if (isDemoMode()) {
      toast('warn', DEMO_UPLOAD_REASON, 'Demo engine', { silent: true });
      announce(DEMO_UPLOAD_REASON);
      return;
    }
    dom.fileInput.click();
  };
  dom.chooseFileBtn?.addEventListener('click', pickSourceFile);

  dom.clearFile.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    clearSelectedFile();
  });

  dom.previewImg.addEventListener('load', () => {
    const src = dom.previewImg.getAttribute('src');
    let changed = false;
    if (
      state.image &&
      (state.image.url === src || (state.preview.url && state.preview.url === src))
    ) {
      if (state.image.url === src) {
        state.image.width = dom.previewImg.naturalWidth || state.image.width;
        state.image.height = dom.previewImg.naturalHeight || state.image.height;
        state.image.decoded = Boolean(dom.previewImg.naturalWidth);
      }
      if (state.preview.fallbackPending) completeBrowserFallback();
      changed = true;
    } else if (state.demoPreview && state.demoPreview.url === src) {
      state.demoPreview.width = dom.previewImg.naturalWidth || state.demoPreview.width;
      state.demoPreview.height = dom.previewImg.naturalHeight || state.demoPreview.height;
      changed = true;
    }
    if (changed) {
      updateFileUI();
      updateCanvasMeta();
      updateControls();
    }
  });

  dom.previewImg.addEventListener('error', () => {
    const src = dom.previewImg.getAttribute('src');
    if (!state.image || (state.image.url !== src && state.preview.url !== src)) return;
    if (state.image.url === src) state.image.decoded = false;
    if (state.preview.fallbackPending) {
      failPreview(
        state.preview.token,
        'This image format cannot be previewed in the browser. Start a current studio server to preview HEIC and AVIF files.',
      );
    } else if (state.preview.status === 'ready' && state.preview.fallback) {
      failPreview(state.preview.token, 'The image preview could not be displayed.');
    } else {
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
  dom.maxTokens.addEventListener('change', () => {
    syncTokenControl();
    if (dom.maxTokens.value !== 'custom') {
      const value = clampTokenBudget(dom.maxTokens.value);
      if (value !== null) persistTokenBudget(value);
    }
  });
  dom.customTokens.addEventListener('change', () => {
    const value = clampTokenBudget(dom.customTokens.value);
    if (value !== null) {
      dom.customTokens.value = String(value);
      persistTokenBudget(value);
    }
  });
  dom.traceBtn.addEventListener('click', () => {
    if (state.running || state.cancelPending) {
      cancelJob();
      return;
    }
    startJob();
  });
  if (dom.stageCancelBtn) {
    dom.stageCancelBtn.addEventListener('click', cancelJob);
  }
  if (dom.sessionName) {
    dom.sessionName.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        commitSessionTitle();
        dom.sessionName.blur();
      } else if (event.key === 'Escape') {
        event.preventDefault();
        dom.sessionName.value = state.titleSnapshot || '';
        dom.sessionName.blur();
      }
    });
    dom.sessionName.addEventListener('focus', () => {
      state.titleSnapshot = dom.sessionName.value;
    });
    dom.sessionName.addEventListener('blur', () => commitSessionTitle());
  }
  for (const control of [dom.tempRange, dom.maxTokens, dom.customTokens, dom.seed]) {
    if (!control) continue;
    control.addEventListener('input', clearGenerationNote);
    control.addEventListener('change', clearGenerationNote);
  }
  dom.demoBtn.addEventListener('click', () => startJob({ demo: true }));
  dom.emptyDemoBtn.addEventListener('click', () => startJob({ demo: true }));
  if (dom.emptyChooseBtn) {
    dom.emptyChooseBtn.addEventListener('click', pickSourceFile);
  }
  if (dom.emptyModelsBtn) {
    dom.emptyModelsBtn.addEventListener('click', () => openModels());
  }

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

  dom.downloadSvgBtn.addEventListener('click', () => {
    flushEditSave();
    downloadSvg();
  });
  dom.downloadPngBtn.addEventListener('click', () => {
    flushEditSave();
    downloadPng();
  });
  if (dom.cropMargins) {
    dom.cropMargins.addEventListener('change', persistCropPreference);
  }
  dom.copyBtn.addEventListener('click', () => {
    flushEditSave();
    const sourceText = state.finalSvg || state.draftSvg;
    if (!sourceText) {
      toast('warn', 'Nothing to copy yet. Finish a trace first.');
      return;
    }
    const { svg, cropped } = exportSvgDocument(sourceText);
    const draft = !state.finalSvg && Boolean(state.draftSvg);
    copyText(
      svg,
      draft
        ? `Draft SVG${cropped ? ' (cropped)' : ''} copied to clipboard.`
        : `SVG${cropped ? ' (cropped)' : ''} copied to clipboard.`,
    );
  });
  dom.svgTab.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    setSourceTab('svg', { reveal: true });
  });
  dom.traceTab.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    setSourceTab('trace', { reveal: true });
  });
  dom.sourceTabs.addEventListener('keydown', (event) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    if (state.inspectorTab !== 'code') return;
    const tabs = [dom.traceTab, dom.svgTab].filter(
      (tab) => tab && !tab.hidden && !tab.disabled,
    );
    if (!tabs.length) return;
    event.preventDefault();
    event.stopPropagation();
    const index = tabs.indexOf(document.activeElement);
    const last = tabs.length - 1;
    let next = index < 0 ? 0 : index;
    if (event.key === 'ArrowRight') next = index < 0 ? 0 : (index + 1) % tabs.length;
    else if (event.key === 'ArrowLeft') next = index < 0 ? last : (index - 1 + tabs.length) % tabs.length;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = last;
    setSourceTab(tabs[next] === dom.traceTab ? 'trace' : 'svg', {
      focus: true,
      reveal: true,
    });
  });
  dom.copySourceBtn.addEventListener('click', (event) => {
    flushEditSave();
    event.preventDefault();
    event.stopPropagation();
    copyText(currentSourceText(), 'Code copied to clipboard.');
  });
  dom.setupTab?.addEventListener('click', (event) => {
    event.preventDefault();
    setInspectorTab('setup');
  });
  dom.codeTab?.addEventListener('click', (event) => {
    event.preventDefault();
    setInspectorTab('code', { reveal: true });
  });
  dom.editTab?.addEventListener('click', (event) => {
    event.preventDefault();
    setInspectorTab('edit', { reveal: true });
  });
  dom.metricsTab?.addEventListener('click', (event) => {
    event.preventDefault();
    setInspectorTab('metrics');
  });
  dom.inspectorTabs?.addEventListener('keydown', (event) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    const tabs = [dom.setupTab, dom.codeTab, dom.editTab, dom.metricsTab].filter(
      (tab) => tab && !tab.disabled,
    );
    if (!tabs.length) return;
    event.preventDefault();
    event.stopPropagation();
    const index = tabs.indexOf(document.activeElement);
    const last = tabs.length - 1;
    let next = index < 0 ? 0 : index;
    if (event.key === 'ArrowRight') next = index < 0 ? 0 : (index + 1) % tabs.length;
    else if (event.key === 'ArrowLeft') next = index < 0 ? last : (index - 1 + tabs.length) % tabs.length;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = last;
    const tab = tabs[next];
    setInspectorTab(
      tab === dom.setupTab
        ? 'setup'
        : tab === dom.editTab
          ? 'edit'
          : tab === dom.metricsTab
            ? 'metrics'
            : 'code',
      { focus: true },
    );
  });
  dom.editorUndoBtn?.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    editorUndo();
  });
  dom.editorRedoBtn?.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    editorRedo();
  });
  dom.editorResetBtn?.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    resetEdit();
  });
  dom.editorJumpBtn?.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    jumpToEditorError();
  });
  const editorLayout = window.matchMedia('(max-width: 760px)');
  const syncEditorLayout = () => {
    if (!state.editor.mounted) return;
    updateEditorStatus();
    if (state.sourceTab === 'edit') {
      window.requestAnimationFrame(() => {
        try {
          dom.editorStatus?.scrollIntoView({ block: 'nearest' });
        } catch {
          /* detached inspector */
        }
      });
    }
  };
  if (typeof editorLayout.addEventListener === 'function') {
    editorLayout.addEventListener('change', syncEditorLayout);
  }
  window.addEventListener('resize', syncEditorLayout);
  dom.paper.addEventListener('mousemove', handleCanvasHover, { passive: true });
  dom.paper.addEventListener('mouseleave', clearCanvasHover);

  if (dom.replayPlayBtn) {
    dom.replayPlayBtn.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (state.replay.running) stopReplay();
      else startReplay();
    });
  }
  for (const btn of dom.replaySpeedBtns) {
    btn.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (state.replay.running || state.replay.loading) return;
      setReplaySpeed(btn.dataset.speed);
    });
  }
  dom.libraryBtn.addEventListener('click', () => setLibraryOpen(!state.libraryOpen));
  dom.closeLibrary.addEventListener('click', () => setLibraryOpen(false));
  dom.selectModeBtn?.addEventListener('click', () => {
    setLibrarySelecting(!state.librarySelecting);
  });
  dom.bulkDeleteBtn?.addEventListener('click', bulkDeleteSelected);
  dom.library.addEventListener('keydown', (event) => {
    if (event.key !== 'Tab' || !state.libraryOpen || !libraryIsModal()) return;
    const focusables = Array.from(
      dom.library.querySelectorAll(
        'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
      ),
    ).filter((el) => el.getClientRects().length > 0);
    if (!focusables.length) return;
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  });
  dom.refreshLibraryBtn.addEventListener('click', () => refreshLibrary());
  if (dom.newSessionBtn) {
    dom.newSessionBtn.addEventListener('click', startNewSession);
  }
  if (dom.renameCancel) {
    dom.renameCancel.addEventListener('click', () => {
      if (dom.renameDialog) dom.renameDialog.close('cancel');
    });
  }
  dom.inspectorToggle.addEventListener('click', () => {
    const open = document.body.classList.contains('inspector-open');
    if (!open && state.inspectorTab !== 'setup') setInspectorTab('setup');
    setInspectorOpen(!open);
  });
  dom.closeInspector.addEventListener('click', () => setInspectorOpen(false));
  dom.scrim.addEventListener('click', closeDrawers);

  // Drag & drop anywhere in the studio.
  const hasFiles = (event) => {
    const types = event.dataTransfer && event.dataTransfer.types;
    return types ? Array.from(types).includes('Files') : false;
  };
  const clearDragState = () => {
    document.body.classList.remove('is-dragging');
    if (dom.canvasDrop) dom.canvasDrop.hidden = true;
  };

  document.addEventListener('dragenter', (event) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    if (state.running || isDemoMode()) return;
    document.body.classList.add('is-dragging');
    if (dom.canvasDrop) dom.canvasDrop.hidden = false;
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
      const inEditor =
        state.sourceTab === 'edit' ||
        (event.target instanceof Element && event.target.closest('.cm-editor'));
      if (inEditor) return;
      event.preventDefault();
      if (canTrace()) startJob();
      return;
    }
    if (event.key === 'Delete' || event.key === 'Backspace') {
      if (state.libraryOpen || state.sourceTab !== 'edit') return;
      if (state.inspectorTab !== 'code' && state.inspectorTab !== 'edit') return;
      if (!state.editor.selection || event.repeat || event.metaKey || event.ctrlKey || event.altKey) return;
      if (
        event.target instanceof Element &&
        event.target.closest('input, textarea, select, [contenteditable="true"], .cm-editor')
      ) {
        return;
      }
      event.preventDefault();
      deleteSelectedLayer();
      return;
    }
    if (event.key === 'Escape') {
      // A native dialog owns Escape; do not also close the sheet/drawer behind it.
      if (document.querySelector('dialog[open]')) return;
      if (state.compare.open) {
        state.compare.open = false;
        syncCompareUI();
        dom.compareBtn?.focus();
        return;
      }
      if (state.libraryOpen) {
        setLibraryOpen(false);
      } else if (document.body.classList.contains('inspector-open')) {
        closeDrawers();
      } else if (state.running && !state.cancelRequested) {
        event.preventDefault();
        cancelJob();
      }
    }
  });

  // Keyboard trap for the two modal-ish drawers. The background is inert,
  // but focus can still fall to <body> after the last control; cycle instead.
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Tab') return;
    const openDrawer = document.body.classList.contains('inspector-open') ? dom.inspector : null;
    if (!openDrawer) return;
    const items = Array.from(
      openDrawer.querySelectorAll(
        'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"])',
      ),
    ).filter((el) => !el.hidden && el.getClientRects().length > 0 && !el.closest('[inert]'));
    if (!items.length) return;
    const first = items[0];
    const last = items[items.length - 1];
    const active = document.activeElement;
    if (!openDrawer.contains(active)) {
      event.preventDefault();
      first.focus();
    } else if (event.shiftKey && active === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && active === last) {
      event.preventDefault();
      first.focus();
    }
  });

  const narrowInspector = window.matchMedia('(max-width: 1100px)');
  const onViewportChange = () => {
    if (!narrowInspector.matches) {
      document.body.classList.remove('inspector-open');
      dom.inspectorToggle.setAttribute('aria-expanded', 'false');
    }
    syncInspectorToggleUI();
    syncDrawerA11y();
    updateScrim();
  };
  if (narrowInspector.addEventListener) {
    narrowInspector.addEventListener('change', onViewportChange);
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
    stopCancelSettlementTimer();
    if (state.models.refreshTimer !== null) {
      window.clearTimeout(state.models.refreshTimer);
      state.models.refreshTimer = null;
    }
    releaseImage();
    releaseLoadedSource();
    if (state.demoSourceUrl) URL.revokeObjectURL(state.demoSourceUrl);
  });
}

/* ------------------------------------------------------------------ */
/* Init                                                                */
/* ------------------------------------------------------------------ */

function init() {
  live = createLiveSvg(dom.liveSvg);
  state.replay.speed = readReplaySpeed();
  for (const btn of dom.replaySpeedBtns) {
    btn.setAttribute(
      'aria-pressed',
      String(Number(btn.dataset.speed) === state.replay.speed),
    );
  }
  bindEvents();
  bindStageTools();
  initLayoutToggles();
  if (typeof ResizeObserver === 'function') {
    new ResizeObserver(() => scheduleCropPreview()).observe(dom.paper);
  }
  window.addEventListener('resize', scheduleCropPreview);
  syncCompareUI();
  syncDrawerA11y();
  setTemperatureFill();
  restoreTokenBudget();
  restoreCropPreference();
  resetTimeline();
  resetStatsUI();
  resetCodePane();
  renderSessionMeta(null);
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
