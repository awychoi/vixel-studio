"""Job orchestration for the generation core.

The HTTP layer talks to :class:`GeneratorService`. It owns exactly one job
slot, a ``threading.Event`` for cancellation, the model-loading thread and the
worker thread that drives a backend. Everything the browser sees flows through
one ``asyncio.Queue`` per job; the worker thread only ever touches that queue
through ``loop.call_soon_threadsafe``.

Event cadence:

* ``job`` first, then ``state`` transitions as the job progresses
* ``ops`` batched at ~30 Hz (or every 256 ops) and the matching raw ``code``
  deltas at the same cadence
* ``progress`` at 4 Hz
* one terminal ``done`` / ``error`` / ``cancelled`` event, then ``None``
"""

from __future__ import annotations

import asyncio
import collections
import logging
import queue
import re
import threading
import time
import uuid
from collections.abc import Callable, Iterable
from dataclasses import asdict, dataclass, replace
from pathlib import Path
from typing import Any

from ..config import Settings
from ..events import ErrorCode, JobState, make_event
from ..jobs import JobSnapshot, Library, clean_title
from ..stream.repair import repair_svg
from ..stream.sanitize import sanitize_document
from ..stream.scanner import SvgScanner
from ..stream.validate import validate_svg
from .base import Backend, BackendUnavailable, Busy, GenerationParams, PreparedImage

logger = logging.getLogger(__name__)

FLUSH_INTERVAL = 0.033
FLUSH_OPS = 256
PROGRESS_INTERVAL = 0.25
MAX_SNAPSHOTS = 20
ERROR_MESSAGE_LIMIT = 400
STOP_JOIN_TIMEOUT = 3.0
MAX_USER_WARNINGS = 5
#: Warn once when no new element has been opened for this many tokens.  This is
#: weaker evidence than the scanner's repetition guard, so it only warns.
STALL_TOKEN_WARNING = 1500
TRUNCATION_WARNING = (
    "Output ended before </svg>; the partial SVG was closed automatically."
)

_CLOSE_SVG_RE = re.compile(r"</\s*svg\s*>", re.IGNORECASE)
_SELF_CLOSING_SVG_RE = re.compile(r"<svg\b[^>]*?/\s*>", re.IGNORECASE)
_TRUNCATION_DETAIL_RE = re.compile(r"truncat|no closing </svg>", re.IGNORECASE)
_AUTO_CLOSE_DETAIL_RE = re.compile(
    r"auto-closed \d+ (?:open|unclosed) element", re.IGNORECASE
)
_ALLOWLIST_DETAIL_RE = re.compile(
    r"^dropped \d+ attribute\(s\) not in the allowlist\.?$", re.IGNORECASE
)


@dataclass
class JobHandle:
    """Everything the HTTP layer needs to stream one job."""

    id: str
    queue: asyncio.Queue[dict | None]
    cancel_event: threading.Event


@dataclass(frozen=True)
class _JobCommand:
    """Run one generation job on the generation thread."""

    handle: JobHandle
    loop: asyncio.AbstractEventLoop
    backend: Backend
    image: PreparedImage | None
    params: GenerationParams
    source_png: bytes | None
    demo: bool
    snapshot: JobSnapshot
    name: str | None = None


@dataclass(frozen=True)
class _SwitchCommand:
    """Load a new checkpoint on the generation thread (MLX is thread-affine)."""

    path: Path
    loop: asyncio.AbstractEventLoop
    future: asyncio.Future[None]


class _EventSink:
    """Thread-safe, per-job event emitter with a monotonic 1-based sequence."""

    def __init__(self, loop: asyncio.AbstractEventLoop, handle: JobHandle) -> None:
        self._loop = loop
        self._handle = handle
        self._seq = 0
        self._closed = False

    def emit(self, event_type: str, **fields: Any) -> None:
        if self._closed:
            return
        self._seq += 1
        event = make_event(self._seq, event_type, job=self._handle.id, **fields)
        self._push(event)

    def _push(self, item: dict | None) -> None:
        try:
            self._loop.call_soon_threadsafe(self._handle.queue.put_nowait, item)
        except RuntimeError:
            # The loop was closed (client went away / server shutting down).
            logger.debug("event loop closed; dropping job event")

    def close(self) -> None:
        """Push the end-of-stream sentinel exactly once."""
        if self._closed:
            return
        self._closed = True
        self._push(None)


def _short_error(exc: BaseException) -> str:
    message = str(exc).strip() or type(exc).__name__
    if len(message) > ERROR_MESSAGE_LIMIT:
        message = message[: ERROR_MESSAGE_LIMIT - 1] + "…"
    return message


def _describe_backend(backend: Backend) -> dict[str, Any]:
    """Best-effort ``backend.describe()``; never fail a job over metadata."""
    describe = getattr(backend, "describe", None)
    if not callable(describe):
        return {}
    try:
        value = describe()
    except Exception:  # noqa: BLE001 - provenance is descriptive only
        logger.debug("backend.describe() failed while building job metadata", exc_info=True)
        return {}
    return value if isinstance(value, dict) else {}


def _model_metadata(backend: Backend) -> dict[str, Any]:
    """Checkpoint provenance shared by the ``job``/``done`` events and library.

    Only four provider-neutral keys are exposed.  Unknown values stay ``None``
    so clients can render "unknown" instead of guessing a dtype or bit width;
    ``backend`` (the engine id) remains on the events for compatibility.
    """
    described = _describe_backend(backend)
    name = described.get("name")
    if not isinstance(name, str) or not name.strip():
        if backend.id == "demo":
            trace = described.get("trace")
            name = (
                f"Demo ({trace})"
                if isinstance(trace, str) and trace.strip()
                else "Demo (recorded trace)"
            )
        else:
            name = described.get("model")
    if not isinstance(name, str) or not name.strip():
        name = str(backend.id) if backend.id else "unknown"

    dtype = described.get("dtype")
    if not isinstance(dtype, str) or not dtype.strip():
        dtype = None

    bits = described.get("bits")
    if isinstance(bits, bool) or not isinstance(bits, int):
        bits = None

    path = described.get("path")
    if isinstance(path, Path):
        path = str(path)
    if not isinstance(path, str) or not path.strip():
        path = None

    return {
        "name": name.strip(),
        "dtype": dtype,
        "bits": bits,
        "path": path,
    }


def _looks_truncated(raw: str, details: Iterable[str]) -> bool:
    """True when the raw stream stopped before a closing ``</svg>``.

    The raw text is authoritative; scanner/repair messages are accepted as
    corroborating evidence because they also detect a missing root close.
    """
    if raw.strip() and not (
        _CLOSE_SVG_RE.search(raw) or _SELF_CLOSING_SVG_RE.search(raw)
    ):
        return True
    return any(_TRUNCATION_DETAIL_RE.search(detail) for detail in details)


def _clear_mlx_cache() -> None:
    """Release MLX memory between checkpoints, without requiring mlx in tests."""
    try:
        import mlx.core as mx  # noqa: PLC0415 - optional dependency
    except Exception:  # noqa: BLE001 - MLX is optional (fake/demo, CI)
        return
    try:
        mx.clear_cache()
    except Exception:  # noqa: BLE001 - cache cleanup is best effort
        logger.debug("mx.clear_cache() failed during model switch", exc_info=True)


def _backend_model_path(backend: Backend) -> Path | None:
    """Best-effort checkpoint path for a backend, without loading it."""
    describe = getattr(backend, "describe", None)
    if callable(describe):
        try:
            data = describe()
        except Exception:  # noqa: BLE001 - status metadata is best effort
            data = None
        if isinstance(data, dict):
            raw = data.get("path")
            if isinstance(raw, str) and raw.strip():
                return Path(raw)
    raw_path = getattr(backend, "model_dir", None)
    if raw_path is not None:
        try:
            return Path(raw_path)
        except TypeError:
            return None
    return None


def _copy_snapshot(snapshot: JobSnapshot) -> JobSnapshot:
    """Return a consistent copy of a snapshot the worker may still be updating."""
    return replace(
        snapshot,
        params=dict(snapshot.params),
        stats=dict(snapshot.stats),
        warnings=list(snapshot.warnings),
        error=dict(snapshot.error) if snapshot.error is not None else None,
    )


class GeneratorService:
    """Single-slot generation service backed by a real backend plus a demo."""

    def __init__(
        self,
        backend: Backend,
        demo_backend: Backend,
        settings: Settings,
        library: Library,
        *,
        backend_factory: Callable[[Path], Backend] | None = None,
    ) -> None:
        self.backend = backend
        self.demo_backend = demo_backend
        self.settings = settings
        self.library = library
        # Constructed on the generation thread during select_model(); never on
        # the event loop (MLX streams are thread-local).
        self.backend_factory = backend_factory
        self._active_model_path: Path | None = None
        self._active_model_id: str | None = None
        self._switching = False

        self._slot = threading.Lock()
        self._active: JobHandle | None = None
        self._active_id: str | None = None
        self._active_snapshot: JobSnapshot | None = None
        self._worker: threading.Thread | None = None
        self._commands: queue.Queue = queue.Queue()
        self._jobs: collections.OrderedDict[str, JobSnapshot] = collections.OrderedDict()

        self._model_state = "loading"
        self._model_detail: str | None = None
        self._started = False
        self._stopping = False
        self._t0 = time.monotonic()

    # ------------------------------------------------------------ lifecycle

    def start(self) -> None:
        """Start the single generation thread, which loads and runs everything.

        MLX streams are thread-local: a model loaded on one thread cannot be
        evaluated on another ("There is no Stream(gpu, N) in current thread").
        One long-lived thread therefore owns the model *and* every decode.
        """
        with self._slot:
            if self._started:
                if self._stopping:
                    raise RuntimeError("the generation service has been stopped")
                return  # a second start() must not spawn a second worker
            self._started = True
        self._t0 = time.monotonic()

        # Demo must work even when MLX is missing or broken, so load it first
        # and never let its failure surface as an exception from start().
        try:
            self.demo_backend.load()
            if not self.demo_backend.ready():
                raise BackendUnavailable("demo backend did not become ready")
            logger.info("demo backend ready: %s", self.demo_backend.describe())
        except Exception:  # noqa: BLE001 - demo failure must not block startup
            logger.exception("demo backend failed to load")

        self._model_state = "loading"
        self._model_detail = None
        worker = threading.Thread(target=self._worker_main, name="vixel-generation", daemon=True)
        self._worker = worker
        worker.start()

    def _remember_backend_identity(self, path: Path | None = None) -> None:
        """Record the checkpoint the generation thread currently owns."""
        resolved = path
        if resolved is None:
            resolved = _backend_model_path(self.backend)
        with self._slot:
            if resolved is not None:
                self._active_model_path = Path(resolved)
                self._active_model_id = Path(resolved).name

    def _worker_main(self) -> None:
        try:
            self.backend.load()
            if not self.backend.ready():
                raise BackendUnavailable("backend did not become ready after load()")
            self._model_state = "ready"
            self._model_detail = None
            self._remember_backend_identity()
            logger.info("generation backend ready: %s", self.backend.describe())
        except Exception as exc:  # noqa: BLE001 - captured into status instead
            self._model_state = "error"
            self._model_detail = _short_error(exc)
            # Keep the attempted path visible in health/model metadata.
            self._remember_backend_identity()
            logger.warning("generation backend failed to load: %s", self._model_detail)

        while True:
            command = self._commands.get()
            if command is None:
                return
            if isinstance(command, _SwitchCommand):
                # A switch failure belongs to its caller (the HTTP route) and
                # must not kill the worker; _run_switch() handles it internally.
                self._run_switch(command)
                continue
            try:
                self._run(
                    command.handle,
                    command.loop,
                    command.backend,
                    command.image,
                    command.params,
                    command.source_png,
                    command.demo,
                    command.snapshot,
                    command.name,
                )
            except Exception:  # noqa: BLE001 - one bad job must not kill the worker
                logger.exception("unhandled error while running a generation job")

    async def stop(self) -> None:
        """Cancel the active job, ask the worker to exit and wait briefly."""
        with self._slot:
            # Set before releasing the lock: start_job() checks this under the
            # same lock, so a job can no longer slip in after the exit sentinel.
            self._stopping = True
            handle = self._active
            worker = self._worker
        if handle is not None:
            handle.cancel_event.set()
        if worker is None or worker is threading.current_thread() or not worker.is_alive():
            self._discard_orphan()
            return
        self._commands.put(None)
        try:
            await asyncio.to_thread(worker.join, STOP_JOIN_TIMEOUT)
        except Exception:  # noqa: BLE001 - shutdown must never raise
            logger.debug("error joining generation worker", exc_info=True)
        if worker.is_alive():
            logger.warning(
                "generation worker did not stop within %.1fs", STOP_JOIN_TIMEOUT
            )
            return
        self._discard_orphan()

    def _discard_orphan(self) -> None:
        """Release a job whose worker died before it could run or finish."""
        with self._slot:
            handle = self._active
            if handle is None:
                return
            snapshot = self._active_snapshot
            if snapshot is None:
                snapshot = JobSnapshot(id=handle.id)
            snapshot.state = JobState.CANCELLED.value
            self._active = None
            self._active_id = None
            self._active_snapshot = None
            self._jobs[handle.id] = snapshot
            self._jobs.move_to_end(handle.id)
            while len(self._jobs) > MAX_SNAPSHOTS:
                self._jobs.popitem(last=False)
        try:
            handle.queue.put_nowait(None)
        except Exception:  # noqa: BLE001 - queue is only touched from the loop
            logger.debug("could not close orphaned job queue", exc_info=True)

    # --------------------------------------------------------------- status

    def status(self) -> dict:
        with self._slot:
            active_id = self._active_id
            busy = self._active is not None
            backend = self.backend
            model_state = self._model_state
            detail = self._model_detail
        describe = getattr(backend, "describe", None)
        described: dict[str, Any] = {}
        if callable(describe):
            try:
                value = describe()
            except Exception:  # noqa: BLE001 - status must never fail
                value = None
            if isinstance(value, dict):
                described = value
        model: dict[str, Any] = {
            "state": model_state,
            "id": backend.id,
            "detail": detail,
        }
        # Backends that know their checkpoint (MLX) expose the active model
        # metadata; the demo/fake backend keeps the historical three-key shape.
        for key in ("name", "path", "dtype", "bits"):
            if key in described:
                model[key] = described[key]
        return {
            "backend": backend.id,
            "real": backend.id != "demo",
            "model": model,
            "busy": busy,
            "job": active_id,
            "uptime": int(time.monotonic() - self._t0),
            "library_count": self.library.count(),
        }

    @property
    def active_model_path(self) -> Path | None:
        """Checkpoint directory currently loaded by the generation thread."""
        with self._slot:
            return self._active_model_path

    @property
    def active_model_id(self) -> str | None:
        """Directory name of the active checkpoint (``None`` for fake/demo)."""
        with self._slot:
            return self._active_model_id

    # ---------------------------------------------------------------- jobs

    def start_job(
        self,
        image: PreparedImage | None,
        params: GenerationParams,
        source_png: bytes | None,
        demo: bool = False,
        name: str | None = None,
    ) -> JobHandle:
        """Claim the slot and enqueue a job. Must run on the event loop."""
        loop = asyncio.get_running_loop()
        params = params.normalized()
        backend = self.demo_backend if demo else self.backend
        session_name = clean_title(name)

        with self._slot:
            if not self._started or self._stopping:
                raise BackendUnavailable(
                    "the generation service is not running"
                    if not self._started
                    else "the generation service is shutting down"
                )
            if self._active is not None:
                raise Busy(self._active.id)
            if self._switching:
                raise Busy(None)

        if not demo and self._model_state == "error":
            raise BackendUnavailable(
                f"model is not ready: {self._model_detail or 'load failed'}"
            )
        if not backend.ready():
            detail = ""
            describe = getattr(backend, "describe", None)
            if callable(describe):
                try:
                    detail = str(describe().get("error") or "")
                except Exception:  # noqa: BLE001 - status detail is best effort
                    detail = ""
            if demo:
                message = "demo backend is unavailable"
            elif self._model_state == "error":
                message = f"model is not ready: {detail or self._model_detail or 'load failed'}"
            else:
                message = "model is still loading"
            raise BackendUnavailable(message)

        with self._slot:
            # Re-check: stop() may have run while backend.ready() was probed.
            if self._stopping or not self._started:
                raise BackendUnavailable("the generation service is shutting down")
            if self._active is not None:
                raise Busy(self._active.id)
            if self._switching:
                raise Busy(None)
            job_id = uuid.uuid4().hex
            handle = JobHandle(
                id=job_id,
                queue=asyncio.Queue(),
                cancel_event=threading.Event(),
            )
            snapshot = JobSnapshot(
                id=job_id,
                state=(JobState.ENCODING if image is not None else JobState.PREFILL).value,
                backend=backend.id,
                created=time.time(),
                params=asdict(params),
            )
            self._active = handle
            self._active_id = job_id
            self._active_snapshot = snapshot
            self._commands.put(
                _JobCommand(
                    handle=handle,
                    loop=loop,
                    backend=backend,
                    image=image,
                    params=params,
                    source_png=source_png,
                    demo=demo,
                    snapshot=snapshot,
                    name=session_name,
                )
            )
        return handle

    def get_job(self, job_id: str) -> JobSnapshot | None:
        """Return the live or final snapshot for a job, or None if unknown."""
        with self._slot:
            snapshot = self._jobs.get(job_id)
            if snapshot is not None:
                return snapshot
            live = self._active_snapshot
            if live is not None and live.id == job_id:
                # The worker owns the mutable instance; hand out a copy so a
                # concurrent GET cannot observe a half-written stats dict.
                return _copy_snapshot(live)
            return None

    def cancel(self, job_id: str) -> bool:
        with self._slot:
            handle = self._active
            if handle is None or handle.id != job_id:
                return False
        handle.cancel_event.set()
        return True

    # --------------------------------------------------------- model switch

    async def select_model(self, path: Path) -> None:
        """Switch checkpoints on the generation thread, then resolve.

        The caller (HTTP route) awaits this; the actual ``load()`` happens on
        the single ``vixel-generation`` thread because MLX streams are
        thread-local. Raises :class:`Busy` when a job or another switch owns
        the machine.
        """
        target = Path(path)
        loop = asyncio.get_running_loop()
        with self._slot:
            if not self._started or self._stopping:
                raise BackendUnavailable(
                    "the generation service is not running"
                    if not self._started
                    else "the generation service is shutting down"
                )
            if self.backend_factory is None:
                raise BackendUnavailable("model switching is not supported by this backend")
            if self._active is not None:
                raise Busy(self._active.id)
            if self._switching:
                raise Busy(None)
            future: asyncio.Future[None] = loop.create_future()
            self._switching = True
            self._model_state = "switching"
            self._model_detail = None
            self._commands.put(_SwitchCommand(path=target, loop=loop, future=future))
        await future

    def _run_switch(self, command: _SwitchCommand) -> None:
        """Worker-thread half of :meth:`select_model`; never raises."""
        path = Path(command.path)
        error: BaseException | None = None
        with self._slot:
            self._model_state = "switching"
            self._model_detail = None
        try:
            factory = self.backend_factory
            if factory is None:
                raise BackendUnavailable("model switching is not supported by this backend")
            new_backend = factory(path)
            if new_backend is None:
                raise BackendUnavailable("the backend factory returned no backend")
            with self._slot:
                old_backend = self.backend
                # Drop the old checkpoint before building the next one so only
                # one set of weights is resident during the switch.
                self.backend = new_backend
            del old_backend
            # The tokenizer cache holds a strong reference per checkpoint; a
            # switch must not retain every tokenizer ever loaded.
            from .mlx_backend import clear_byte_token_cache

            clear_byte_token_cache()
            _clear_mlx_cache()
            new_backend.load()
            if not new_backend.ready():
                raise BackendUnavailable("backend did not become ready after load()")
            with self._slot:
                self._model_state = "ready"
                self._model_detail = None
                self._active_model_path = path
                self._active_model_id = path.name
            logger.info("generation backend switched to %s", path)
        except Exception as exc:  # noqa: BLE001 - reported to the awaiting route
            error = exc
            with self._slot:
                self._model_state = "error"
                self._model_detail = _short_error(exc)
            logger.warning("could not switch the generation backend to %s: %s", path, exc)
        finally:
            with self._slot:
                self._switching = False

            def settle() -> None:
                if command.future.cancelled():
                    return
                try:
                    if error is not None:
                        command.future.set_exception(error)
                    else:
                        command.future.set_result(None)
                except asyncio.InvalidStateError:  # pragma: no cover - already settled
                    pass

            try:
                command.loop.call_soon_threadsafe(settle)
            except RuntimeError:  # event loop shut down while loading
                logger.debug("event loop closed before model switch completed")

    # ----------------------------------------------------------- worker loop

    def _run(
        self,
        handle: JobHandle,
        loop: asyncio.AbstractEventLoop,
        backend: Backend,
        image: PreparedImage | None,
        params: GenerationParams,
        source_png: bytes | None,
        demo: bool,
        snapshot: JobSnapshot,
        name: str | None = None,
    ) -> None:
        sink = _EventSink(loop, handle)
        started = time.monotonic()
        gen_started = started

        scanner = SvgScanner(max_points_per_path=self.settings.max_path_points)
        warn_seen = 0
        deltas: list[str] = []
        warnings: list[str] = []
        seen_warnings: set[str] = set()
        reserved_warnings: set[str] = set()
        truncation_details: list[str] = []
        pending_ops: list[dict[str, Any]] = []
        pending_code: list[str] = []
        tokens = 0
        raw_bytes = 0
        first_chunk_at: float | None = None
        # Phase boundaries for ``stats["phases"]``. ``None`` means the phase
        # never started (yet); the dict is rebuilt in build_stats() so a
        # cancelled or failed run reports exactly what happened.
        prefill_at: float | None = None
        validating_at: float | None = None
        last_flush = started
        last_progress = started
        cancelled = False
        prefill_emitted = False
        streaming = False
        truncated = False
        # Degeneration guard state.  ``attempt`` counts
        # real generation passes; a loop-halted first attempt may be retried.
        halted_reason: str | None = None
        attempt = 0
        attempts_detail: list[dict[str, Any]] = []
        attempt_started: float | None = None
        retry_seconds = 0.0
        current_temperature = float(params.temperature)
        last_node_count = 0
        tokens_at_node_change = 0
        stall_warned = False
        model_metadata = _model_metadata(backend)

        def add_warning(
            message: str, *, force: bool = False, reserve: bool = False
        ) -> None:
            """Record one user-facing warning, deduped and capped.

            ``reserve`` protects provenance the user must not lose (the loop
            warning and the retry explanation) from the cap: a later forced
            warning evicts a non-reserved entry first.
            """
            text = " ".join(str(message).split())
            if not text or text in seen_warnings:
                return
            if len(warnings) >= MAX_USER_WARNINGS:
                if not force:
                    logger.debug(
                        "job %s: warning cap reached; suppressed %r", handle.id, text
                    )
                    return
                # Truncation is the actionable warning; make room for it, but
                # never evict reserved provenance if anything else is present.
                index = next(
                    (
                        position
                        for position, item in enumerate(warnings)
                        if item not in reserved_warnings
                    ),
                    len(warnings) - 1,
                )
                removed = warnings.pop(index)
                seen_warnings.discard(removed)
                reserved_warnings.discard(removed)
                logger.debug(
                    "job %s: dropped %r to keep %r", handle.id, removed, text
                )
            seen_warnings.add(text)
            if reserve:
                reserved_warnings.add(text)
            warnings.append(text)
            sink.emit("warning", message=text)

        def note_warnings(items: Any, *, evidence: bool = False) -> None:
            """Filter backend/repair diagnostics into user-facing warnings.

            Scanner/repair/sanitizer internals are implementation jargon:
            allowlist-attribute drops are debug-only, and truncation/auto-close
            variants are collapsed into one message once the raw stream is
            known to have ended early.  Only scanner/repair messages count as
            truncation evidence; backend diagnostics are not proof of it.
            """
            if isinstance(items, str):
                items = [items]
            for message in items or []:
                if not message:
                    continue
                text = str(message).strip()
                if not text:
                    continue
                if evidence and text not in truncation_details:
                    truncation_details.append(text)
                if _ALLOWLIST_DETAIL_RE.match(text):
                    logger.debug(
                        "job %s: sanitizer dropped attributes (debug only): %s",
                        handle.id,
                        text,
                    )
                    continue
                if _TRUNCATION_DETAIL_RE.search(text) or _AUTO_CLOSE_DETAIL_RE.search(text):
                    logger.debug(
                        "job %s: repair truncation detail (debug only): %s",
                        handle.id,
                        text,
                    )
                    continue
                add_warning(text)

        def flush() -> None:
            nonlocal last_flush
            if pending_ops:
                sink.emit("ops", ops=list(pending_ops))
                pending_ops.clear()
            if pending_code:
                sink.emit("code", text="".join(pending_code))
                pending_code.clear()
            last_flush = time.monotonic()

        def decode_tps(now: float) -> float:
            # Decode-only rate: exclude the prefill/vision wait so a 4.8 s TTFT
            # followed by 21.7 s of decoding is not reported as 123 tok/s.
            if first_chunk_at is None:
                return 0.0
            return round(tokens / max(now - first_chunk_at, 1e-9), 2)

        def build_phases(now: float) -> dict[str, float]:
            """Per-phase wall-clock seconds recorded for the final attempt.

            A phase is only reported when both of its boundaries happened:
            encode ends at the prefill marker, prefill ends at the first text
            chunk, stream ends when validation starts, and validation ends at
            the terminal (done/error) snapshot.
            """
            phases: dict[str, float] = {}
            if prefill_at is not None:
                phases["encode"] = round(max(prefill_at - gen_started, 0.0), 3)
            if prefill_at is not None and first_chunk_at is not None:
                phases["prefill"] = round(max(first_chunk_at - prefill_at, 0.0), 3)
            if first_chunk_at is not None and validating_at is not None:
                phases["stream"] = round(max(validating_at - first_chunk_at, 0.0), 3)
            if validating_at is not None:
                phases["validate"] = round(max(now - validating_at, 0.0), 3)
            return phases

        def build_stats(drawable: int = 0) -> dict[str, Any]:
            now = time.monotonic()
            elapsed = max(now - started, 1e-9)
            return {
                "tokens": tokens,
                "tps": decode_tps(now),
                "elapsed": round(elapsed, 3),
                "nodes": scanner.node_count,
                "ttft": round(first_chunk_at - gen_started, 3) if first_chunk_at else 0.0,
                "bytes": raw_bytes,
                "drawable": drawable,
                "truncated": truncated,
                "attempts": attempt or 1,
                "attempts_detail": list(attempts_detail),
                "retry_seconds": round(retry_seconds, 3),
                "phases": build_phases(now),
            }

        def enter_state(state: str) -> None:
            snapshot.state = state
            sink.emit("state", state=state)

        try:
            sink.emit(
                "job",
                backend=backend.id,
                model=dict(model_metadata),
                params=asdict(params),
                source_sha256=image.sha256 if image is not None else None,
            )

            if image is not None:
                enter_state(JobState.ENCODING.value)

            gen_started = time.monotonic()
            last_flush = gen_started
            last_progress = gen_started

            # A degenerating first attempt is retried once at a higher
            # temperature.  Real generation only: a demo trace is fixed, so a
            # replay would loop identically.
            retry_temperature = self.settings.loop_retry_temperature
            max_attempts = 1
            if (
                not demo
                and self.settings.retry_loops
                and params.temperature < retry_temperature
            ):
                max_attempts = 2

            while True:
                attempt += 1
                attempt_started = time.monotonic()
                current_params = replace(params, temperature=current_temperature)
                iterator = backend.generate(image, current_params, handle.cancel_event)
                try:
                    for chunk in iterator:
                        now = time.monotonic()
                        if handle.cancel_event.is_set():
                            cancelled = True
                            break

                        meta = getattr(chunk, "meta", None)
                        if not isinstance(meta, dict):
                            meta = {}
                        # Backends may attach diagnostics/warnings to any chunk.
                        note_warnings(meta.get("warnings"))

                        text = getattr(chunk, "text", "") or ""
                        if not isinstance(text, str):
                            text = str(text)
                        chunk_tokens = max(0, int(getattr(chunk, "tokens", 1) or 0))

                        if meta.get("phase") == "prefill" and not text and chunk_tokens == 0:
                            # Zero-token phase marker: the vision encode is done and
                            # the language-model prefill starts now.
                            if prefill_at is None:
                                prefill_at = now
                            if not prefill_emitted and not streaming:
                                prefill_emitted = True
                                enter_state(JobState.PREFILL.value)
                            continue

                        if not prefill_emitted:
                            prefill_emitted = True
                            enter_state(JobState.PREFILL.value)
                        if not streaming:
                            streaming = True
                            enter_state(JobState.STREAMING.value)
                        if prefill_at is None:
                            # A backend that never sent the zero-token marker:
                            # treat the first chunk as the end of encoding.
                            prefill_at = now
                        if first_chunk_at is None:
                            first_chunk_at = now

                        if text:
                            deltas.append(text)
                            pending_code.append(text)
                            raw_bytes += len(text.encode("utf-8"))
                            ops = scanner.feed(text)
                            if ops:
                                pending_ops.extend(ops)
                            new_warnings = scanner.warnings_since(warn_seen)
                            if new_warnings:
                                warn_seen += len(new_warnings)
                                note_warnings(new_warnings, evidence=True)
                        tokens += chunk_tokens

                        # A stall is weaker evidence than a detected loop: only
                        # warn, because a dense legitimate path can grow for a long
                        # time without opening a new element.
                        if scanner.node_count != last_node_count:
                            last_node_count = scanner.node_count
                            tokens_at_node_change = tokens
                            stall_warned = False
                        elif (
                            not stall_warned
                            and tokens - tokens_at_node_change >= STALL_TOKEN_WARNING
                        ):
                            stall_warned = True
                            add_warning(
                                f"No new element for {STALL_TOKEN_WARNING:,} tokens; "
                                "the model may be repeating itself.",
                                force=True,
                            )

                        if scanner.halt_reason is not None:
                            halted_reason = scanner.halt_reason
                            break

                        if len(pending_ops) >= FLUSH_OPS or (now - last_flush) >= FLUSH_INTERVAL:
                            flush()
                        if now - last_progress >= PROGRESS_INTERVAL:
                            sink.emit(
                                "progress",
                                tokens=tokens,
                                tps=decode_tps(now),
                                nodes=scanner.node_count,
                                bytes=raw_bytes,
                                elapsed=round(now - started, 3),
                            )
                            last_progress = now
                finally:
                    close = getattr(iterator, "close", None)
                    if callable(close):
                        try:
                            close()
                        except Exception:  # noqa: BLE001 - generation result already reported
                            logger.debug("error closing backend stream", exc_info=True)

                if handle.cancel_event.is_set():
                    cancelled = True

                if cancelled:
                    break

                if halted_reason is not None and attempt < max_attempts:
                    # Order matters: drop ops buffered from the degenerate
                    # attempt, clear the client's canvas, then restart.  Ops
                    # already flushed arrive before ``retry`` and are cleared
                    # there too.
                    pending_ops.clear()
                    pending_code.clear()
                    now = time.monotonic()
                    attempt_elapsed = (
                        round(now - attempt_started, 3)
                        if attempt_started is not None
                        else 0.0
                    )
                    attempts_detail.append(
                        {
                            "n": attempt,
                            "temperature": round(current_temperature, 3),
                            "reason": "repetition_loop",
                            "detail": halted_reason,
                            "halted_tokens": tokens,
                            "elapsed": attempt_elapsed,
                        }
                    )
                    retry_seconds += attempt_elapsed
                    add_warning(
                        f"Repetition loop detected ({halted_reason}); retrying "
                        f"at temperature {retry_temperature:.2f}.",
                        force=True,
                        reserve=True,
                    )
                    sink.emit(
                        "retry",
                        attempt=attempt + 1,
                        temperature=retry_temperature,
                        reason="repetition_loop",
                    )
                    current_temperature = float(retry_temperature)
                    scanner = SvgScanner(
                        max_points_per_path=self.settings.max_path_points
                    )
                    warn_seen = 0
                    deltas.clear()
                    tokens = 0
                    raw_bytes = 0
                    first_chunk_at = None
                    # Phase marks describe the final attempt, like tokens/tps:
                    # drop the degenerate attempt's timings entirely.
                    prefill_at = None
                    validating_at = None
                    truncated = False
                    halted_reason = None
                    truncation_details.clear()
                    last_node_count = 0
                    tokens_at_node_change = 0
                    stall_warned = False
                    gen_started = time.monotonic()
                    continue

                break

            if attempt_started is not None:
                attempts_detail.append(
                    {
                        "n": attempt,
                        "temperature": round(current_temperature, 3),
                        "reason": "repetition_loop" if halted_reason else None,
                        "detail": halted_reason,
                        "halted_tokens": tokens if halted_reason else None,
                        "elapsed": round(time.monotonic() - attempt_started, 3),
                    }
                )

            if halted_reason is not None and not cancelled:
                truncated = True
                add_warning(
                    f"Repetition loop: {halted_reason}; stopped after "
                    f"{tokens:,} tokens.",
                    force=True,
                    reserve=True,
                )

            if not cancelled and not prefill_emitted:
                # A backend that never yielded anything still gets a prefill
                # phase, so the timeline never jumps straight from encoding to
                # validating.
                prefill_emitted = True
                if prefill_at is None:
                    prefill_at = time.monotonic()
                enter_state(JobState.PREFILL.value)

            finish_ops = scanner.finish()
            if finish_ops:
                pending_ops.extend(finish_ops)
            new_warnings = scanner.warnings_since(warn_seen)
            if new_warnings:
                warn_seen += len(new_warnings)
                note_warnings(new_warnings, evidence=True)
            flush()

            if cancelled:
                # build_stats() so cancellation reports attempts and whatever
                # phases actually completed, exactly like a done run.
                snapshot.state = JobState.CANCELLED.value
                snapshot.stats = build_stats()
                sink.emit("cancelled", elapsed=snapshot.stats["elapsed"])
                return

            validating_at = time.monotonic()
            snapshot.state = JobState.VALIDATING.value
            sink.emit("state", state=snapshot.state)

            raw = "".join(deltas)
            repaired = ""
            repair_warnings: list[str] = []
            try:
                repaired, repair_warnings = repair_svg(raw)
            except Exception:  # noqa: BLE001 - repair is contractual never-raise
                logger.exception("repair_svg raised for job %s", handle.id)
                repaired = ""
                repair_warnings = ["internal error while repairing SVG"]
            note_warnings(repair_warnings, evidence=True)
            if repaired:
                try:
                    repaired, document_warnings = sanitize_document(repaired)
                except Exception:  # noqa: BLE001 - sanitizer is contractual never-raise
                    logger.exception("sanitize_document raised for job %s", handle.id)
                    repaired, document_warnings = "", ["internal error while sanitizing SVG"]
                note_warnings(document_warnings)

            if not repaired or not repaired.strip():
                message = "the model did not produce a usable SVG"
                snapshot.state = JobState.ERROR.value
                snapshot.error = {
                    "code": ErrorCode.INVALID_OUTPUT.value,
                    "message": message,
                    "retryable": False,
                }
                snapshot.stats = build_stats()
                snapshot.warnings = list(warnings)
                sink.emit(
                    "error",
                    code=ErrorCode.INVALID_OUTPUT.value,
                    message=message,
                    retryable=False,
                )
                return

            # A repaired document is still valid XML; truncation is a separate
            # fact about how generation ended (partial art, not an error).
            truncated = _looks_truncated(raw, truncation_details)
            if truncated:
                add_warning(TRUNCATION_WARNING, force=True)

            valid = False
            drawable = 0
            try:
                validation = validate_svg(repaired)
                valid = bool(validation.ok)
                drawable = int(validation.drawable)
                note_warnings(getattr(validation, "reasons", None))
                if not demo:
                    # The bundled demo trace is a fixed artifact; its duplicate
                    # ids or off-canvas quirks are not actionable for the user.
                    note_warnings(getattr(validation, "warnings", None))
            except Exception:  # noqa: BLE001 - validation is contractual never-raise
                logger.exception("validate_svg raised for job %s", handle.id)
                note_warnings(["internal error while validating SVG"])

            stats = build_stats(drawable)
            snapshot.stats = stats
            snapshot.valid = valid
            snapshot.warnings = list(warnings)

            library_id: str | None = None
            try:
                library_id = self.library.new_id()
                meta = {
                    "backend": backend.id,
                    "model": dict(model_metadata),
                    "params": asdict(params),
                    "stats": stats,
                    "valid": valid,
                    "truncated": truncated,
                    "warnings": list(warnings),
                    "source_sha256": image.sha256 if image is not None else None,
                    "title": clean_title(name)
                    or f"Vixel {backend.id} {time.strftime('%Y-%m-%d %H:%M:%S')}",
                    "demo": demo,
                    "tokens": stats["tokens"],
                    "duration": stats["elapsed"],
                    "attempts": stats.get("attempts", 1),
                    "attempts_detail": stats.get("attempts_detail", []),
                }
                self.library.save(
                    library_id,
                    svg=repaired,
                    source_png=source_png,
                    meta=meta,
                    trace=[{"d": delta} for delta in deltas if delta],
                )
            except Exception as exc:  # noqa: BLE001 - keep the finished art
                # The generation succeeded and the SVG is safe, so a full disk
                # or a read-only library must not discard a 20k-token result.
                # Report a warning and still emit done with library_id=null;
                # the client can download/copy the document. Only a failed
                # *generation* is a terminal error.
                logger.exception("could not save job %s to the library", handle.id)
                library_id = None
                note_warnings(
                    [f"the SVG could not be saved to the library: {_short_error(exc)}"]
                )

            snapshot.state = JobState.DONE.value
            snapshot.library_id = library_id
            sink.emit(
                "done",
                svg=repaired,
                valid=valid,
                truncated=truncated,
                model=dict(model_metadata),
                warnings=list(warnings),
                stats=stats,
                library_id=library_id,
            )
        except Exception as exc:  # noqa: BLE001 - no traceback may reach the client
            logger.exception("generation job %s failed", handle.id)
            if isinstance(exc, BackendUnavailable):
                code = ErrorCode.MODEL_UNAVAILABLE.value
                retryable = False
            elif snapshot.state == JobState.VALIDATING.value:
                code = ErrorCode.INTERNAL.value
                retryable = False
            else:
                code = ErrorCode.GENERATION_FAILED.value
                retryable = True
            message = _short_error(exc)
            snapshot.state = JobState.ERROR.value
            snapshot.error = {"code": code, "message": message, "retryable": retryable}
            snapshot.stats = build_stats()
            snapshot.warnings = list(warnings)
            sink.emit("error", code=code, message=message, retryable=retryable)
        finally:
            try:
                self._release(handle, snapshot)
            except Exception:  # noqa: BLE001 - release must not mask the outcome
                logger.exception("could not release job slot for %s", handle.id)
            finally:
                sink.close()

    def _release(self, handle: JobHandle, snapshot: JobSnapshot) -> None:
        with self._slot:
            if self._active is handle:
                self._active = None
                self._active_id = None
            if self._active_snapshot is not None and self._active_snapshot.id == handle.id:
                self._active_snapshot = None
            self._jobs[handle.id] = snapshot
            self._jobs.move_to_end(handle.id)
            while len(self._jobs) > MAX_SNAPSHOTS:
                self._jobs.popitem(last=False)
