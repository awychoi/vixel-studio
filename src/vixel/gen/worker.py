"""Job orchestration for the generation core.

The HTTP layer talks to :class:`GeneratorService`. It owns exactly one job
slot, a ``threading.Event`` for cancellation, the model-loading thread and the
worker thread that drives a backend. Everything the browser sees flows through
one ``asyncio.Queue`` per job; the worker thread only ever touches that queue
through ``loop.call_soon_threadsafe``.

Event cadence (see docs/CONTRACT.md §3/§4):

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
import threading
import time
import uuid
from dataclasses import asdict, dataclass
from typing import Any

from ..config import Settings
from ..events import ErrorCode, JobState, make_event
from ..jobs import JobSnapshot, Library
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


@dataclass
class JobHandle:
    """Everything the HTTP layer needs to stream one job."""

    id: str
    queue: asyncio.Queue[dict | None]
    cancel_event: threading.Event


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


class GeneratorService:
    """Single-slot generation service backed by a real backend plus a demo."""

    def __init__(
        self,
        backend: Backend,
        demo_backend: Backend,
        settings: Settings,
        library: Library,
    ) -> None:
        self.backend = backend
        self.demo_backend = demo_backend
        self.settings = settings
        self.library = library

        self._slot = threading.Lock()
        self._active: JobHandle | None = None
        self._active_id: str | None = None
        self._worker: threading.Thread | None = None
        self._commands: queue.Queue = queue.Queue()
        self._jobs: collections.OrderedDict[str, JobSnapshot] = collections.OrderedDict()

        self._model_state = "loading"
        self._model_detail: str | None = None
        self._started = False
        self._t0 = time.monotonic()

    # ------------------------------------------------------------ lifecycle

    def start(self) -> None:
        """Start the single generation thread, which loads and runs everything.

        MLX streams are thread-local: a model loaded on one thread cannot be
        evaluated on another ("There is no Stream(gpu, N) in current thread").
        One long-lived thread therefore owns the model *and* every decode.
        """
        if self._started:
            return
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

    def _worker_main(self) -> None:
        try:
            self.backend.load()
            if not self.backend.ready():
                raise BackendUnavailable("backend did not become ready after load()")
            self._model_state = "ready"
            self._model_detail = None
            logger.info("generation backend ready: %s", self.backend.describe())
        except Exception as exc:  # noqa: BLE001 - captured into status instead
            self._model_state = "error"
            self._model_detail = _short_error(exc)
            logger.warning("generation backend failed to load: %s", self._model_detail)

        while True:
            command = self._commands.get()
            if command is None:
                return
            try:
                self._run(*command)
            except Exception:  # noqa: BLE001 - one bad job must not kill the worker
                logger.exception("unhandled error while running a generation job")

    async def stop(self) -> None:
        """Cancel the active job, ask the worker to exit and wait briefly."""
        with self._slot:
            handle = self._active
            worker = self._worker
        if handle is not None:
            handle.cancel_event.set()
        if worker is None or not worker.is_alive():
            return
        self._commands.put(None)
        try:
            await asyncio.to_thread(worker.join, 3.0)
        except Exception:  # noqa: BLE001 - shutdown must never raise
            logger.debug("error joining generation worker", exc_info=True)

    # --------------------------------------------------------------- status

    def status(self) -> dict:
        with self._slot:
            active_id = self._active_id
            busy = self._active is not None
        return {
            "backend": self.backend.id,
            "real": self.backend.id != "demo",
            "model": {
                "state": self._model_state,
                "id": self.backend.id,
                "detail": self._model_detail,
            },
            "busy": busy,
            "job": active_id,
            "uptime": int(time.monotonic() - self._t0),
            "library_count": self.library.count(),
        }

    # ---------------------------------------------------------------- jobs

    def start_job(
        self,
        image: PreparedImage | None,
        params: GenerationParams,
        source_png: bytes | None,
        demo: bool = False,
    ) -> JobHandle:
        """Claim the slot and start a worker thread. Must run on the event loop."""
        loop = asyncio.get_running_loop()
        params = params.normalized()
        backend = self.demo_backend if demo else self.backend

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
            if self._active is not None:
                raise Busy(self._active.id)
            job_id = uuid.uuid4().hex
            handle = JobHandle(
                id=job_id,
                queue=asyncio.Queue(),
                cancel_event=threading.Event(),
            )
            self._active = handle
            self._active_id = job_id
            self._commands.put((handle, loop, backend, image, params, source_png, demo))
        return handle

    def get_job(self, job_id: str) -> JobSnapshot | None:
        with self._slot:
            return self._jobs.get(job_id)

    def cancel(self, job_id: str) -> bool:
        with self._slot:
            handle = self._active
            if handle is None or handle.id != job_id:
                return False
        handle.cancel_event.set()
        return True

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
    ) -> None:
        sink = _EventSink(loop, handle)
        started = time.monotonic()
        gen_started = started
        snapshot = JobSnapshot(
            id=handle.id,
            state=(JobState.ENCODING if image is not None else JobState.PREFILL).value,
            backend=backend.id,
            created=time.time(),
            params=asdict(params),
        )

        scanner = SvgScanner()
        deltas: list[str] = []
        warnings: list[str] = []
        seen_warnings: set[str] = set()
        pending_ops: list[dict[str, Any]] = []
        pending_code: list[str] = []
        tokens = 0
        raw_bytes = 0
        first_chunk_at: float | None = None
        last_flush = started
        last_progress = started
        cancelled = False

        def note_warnings(items: Any) -> None:
            for message in items or []:
                if not message:
                    continue
                text = str(message)
                if text in seen_warnings:
                    continue
                seen_warnings.add(text)
                warnings.append(text)
                sink.emit("warning", message=text)

        def flush() -> None:
            nonlocal last_flush
            if pending_ops:
                sink.emit("ops", ops=list(pending_ops))
                pending_ops.clear()
            if pending_code:
                sink.emit("code", text="".join(pending_code))
                pending_code.clear()
            last_flush = time.monotonic()

        def build_stats(drawable: int = 0) -> dict[str, Any]:
            now = time.monotonic()
            elapsed = max(now - started, 1e-9)
            generation_elapsed = max(now - gen_started, 1e-9)
            return {
                "tokens": tokens,
                "tps": round(tokens / generation_elapsed, 2),
                "elapsed": round(elapsed, 3),
                "nodes": scanner.node_count,
                "ttft": round(first_chunk_at - gen_started, 3) if first_chunk_at else 0.0,
                "bytes": raw_bytes,
                "drawable": drawable,
            }

        try:
            sink.emit(
                "job",
                backend=backend.id,
                params=asdict(params),
                source_sha256=image.sha256 if image is not None else None,
            )

            if image is not None:
                snapshot.state = JobState.ENCODING.value
                sink.emit("state", state=snapshot.state)

            snapshot.state = JobState.PREFILL.value
            sink.emit("state", state=snapshot.state)
            gen_started = time.monotonic()
            last_flush = gen_started
            last_progress = gen_started

            streaming = False
            iterator = backend.generate(image, params, handle.cancel_event)
            try:
                for chunk in iterator:
                    now = time.monotonic()
                    if handle.cancel_event.is_set():
                        cancelled = True
                        break
                    if not streaming:
                        snapshot.state = JobState.STREAMING.value
                        sink.emit("state", state=snapshot.state)
                        streaming = True
                    if first_chunk_at is None:
                        first_chunk_at = now

                    text = getattr(chunk, "text", "") or ""
                    if not isinstance(text, str):
                        text = str(text)
                    if text:
                        deltas.append(text)
                        pending_code.append(text)
                        raw_bytes += len(text.encode("utf-8"))
                        ops = scanner.feed(text)
                        if ops:
                            pending_ops.extend(ops)
                        note_warnings(scanner.warnings)
                    tokens += max(0, int(getattr(chunk, "tokens", 1) or 0))

                    if len(pending_ops) >= FLUSH_OPS or (now - last_flush) >= FLUSH_INTERVAL:
                        flush()
                    if now - last_progress >= PROGRESS_INTERVAL:
                        elapsed = now - started
                        generation_elapsed = max(now - gen_started, 1e-9)
                        sink.emit(
                            "progress",
                            tokens=tokens,
                            tps=round(tokens / generation_elapsed, 2),
                            nodes=scanner.node_count,
                            bytes=raw_bytes,
                            elapsed=round(elapsed, 3),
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

            finish_ops = scanner.finish()
            if finish_ops:
                pending_ops.extend(finish_ops)
            note_warnings(scanner.warnings)
            flush()

            if cancelled:
                elapsed = round(time.monotonic() - started, 3)
                snapshot.state = JobState.CANCELLED.value
                snapshot.stats = {
                    "tokens": tokens,
                    "elapsed": elapsed,
                    "nodes": scanner.node_count,
                    "bytes": raw_bytes,
                }
                sink.emit("cancelled", elapsed=elapsed)
                return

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
            note_warnings(repair_warnings)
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

            valid = False
            drawable = 0
            try:
                validation = validate_svg(repaired)
                valid = bool(validation.ok)
                drawable = int(validation.drawable)
                note_warnings(getattr(validation, "reasons", None))
            except Exception:  # noqa: BLE001 - validation is contractual never-raise
                logger.exception("validate_svg raised for job %s", handle.id)
                note_warnings(["internal error while validating SVG"])

            stats = build_stats(drawable)
            snapshot.stats = stats
            snapshot.valid = valid
            snapshot.warnings = list(warnings)

            try:
                library_id = self.library.new_id()
                meta = {
                    "backend": backend.id,
                    "params": asdict(params),
                    "stats": stats,
                    "valid": valid,
                    "warnings": list(warnings),
                    "source_sha256": image.sha256 if image is not None else None,
                    "title": f"Vixel {backend.id} {time.strftime('%Y-%m-%d %H:%M:%S')}",
                    "demo": demo,
                    "tokens": stats["tokens"],
                    "duration": stats["elapsed"],
                }
                self.library.save(
                    library_id,
                    svg=repaired,
                    source_png=source_png,
                    meta=meta,
                    trace=[{"d": delta} for delta in deltas if delta],
                )
            except Exception as exc:  # noqa: BLE001 - disk problems are job errors
                logger.exception("could not save job %s to the library", handle.id)
                message = f"could not save to library: {_short_error(exc)}"
                snapshot.state = JobState.ERROR.value
                snapshot.error = {
                    "code": ErrorCode.INTERNAL.value,
                    "message": message,
                    "retryable": False,
                }
                sink.emit(
                    "error",
                    code=ErrorCode.INTERNAL.value,
                    message=message,
                    retryable=False,
                )
                return

            snapshot.state = JobState.DONE.value
            snapshot.library_id = library_id
            sink.emit(
                "done",
                svg=repaired,
                valid=valid,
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
            self._jobs[handle.id] = snapshot
            self._jobs.move_to_end(handle.id)
            while len(self._jobs) > MAX_SNAPSHOTS:
                self._jobs.popitem(last=False)
