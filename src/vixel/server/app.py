"""FastAPI HTTP edge for Vixel Studio.

The generation core lives in :mod:`vixel.gen` and is imported lazily so this
module, and :func:`create_app` with an injected service, stay importable while
that package is being written in parallel.
"""

from __future__ import annotations

import asyncio
import base64
import importlib.util
import io
import logging
import math
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

from fastapi import FastAPI, Request
from fastapi.responses import (
    FileResponse,
    JSONResponse,
    PlainTextResponse,
    StreamingResponse,
)
from PIL import Image, ImageOps, UnidentifiedImageError
from starlette.concurrency import run_in_threadpool
from starlette.datastructures import MutableHeaders, UploadFile
from starlette.staticfiles import StaticFiles

from ..config import VERSION, Settings
from ..events import HEARTBEAT
from ..jobs import Library, clean_title
from ..models import (
    ConversionConflict,
    ConversionManager,
    ConversionRequestError,
    ModelRegistry,
)
from ..stream.sanitize import sanitize_document
from ..stream.validate import validate_svg
from .replay import build_replay
from .sse import JobStreamingResponse, job_stream, sse_frame

logger = logging.getLogger(__name__)

SSE_HEADERS = {
    "Cache-Control": "no-cache",
    "X-Accel-Buffering": "no",
    "Connection": "keep-alive",
}

PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"
LIBRARY_SOURCE_LIMIT = 30 * 1024 * 1024
LIBRARY_PREVIEW_MAX = 2048

#: Multipart envelope (boundaries, part headers, small text fields) allowed on
#: top of the image byte cap before the request body itself is refused.
FORM_ENVELOPE_ALLOWANCE = 1024 * 1024

WEB_ASSETS_MISSING = (
    "Vixel Studio's web client is not installed.\n"
    "Expected web/index.html next to the repository root.\n"
)

DEFAULT_MAX_TOKENS = 20000

#: A checkpoint load can take a while on a cold cache; the HTTP request gives
#: up (504) rather than holding the connection forever. The worker keeps going.
MODEL_SWITCH_TIMEOUT = 120.0


class UploadRejected(Exception):
    """An upload the HTTP edge refuses before it reaches the generation core."""

    def __init__(self, code: str, message: str, status_code: int = 400) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.status_code = status_code


class _BodyTooLarge(Exception):
    """The multipart request body exceeds the configured upload budget."""


# ---------------------------------------------------------------------------
# Small helpers
# ---------------------------------------------------------------------------


def _error_response(status_code: int, code: str, message: str, **extra: Any) -> JSONResponse:
    body: dict[str, Any] = {"code": code, "message": message}
    body.update(extra)
    return JSONResponse(status_code=status_code, content=body)


def _not_found(detail: str = "not found") -> JSONResponse:
    return JSONResponse(status_code=404, content={"detail": detail})


def _form_value(form: Any, key: str) -> str | None:
    value = form.get(key)
    return value if isinstance(value, str) else None


def _truthy(value: str | None) -> bool:
    return value is not None and value.strip().lower() in {"1", "true", "yes", "on"}


def _parse_float(value: str | None, default: float) -> float:
    if value is None:
        return default
    try:
        parsed = float(value)
    except (TypeError, ValueError):
        return default
    # NaN/Infinity serialize as invalid JSON (JSON.parse rejects them on the
    # client), so non-finite parameters fall back to the documented default.
    return parsed if math.isfinite(parsed) else default


def _parse_int(value: str | None, default: int) -> int:
    if value is None:
        return default
    try:
        return int(value)
    except (TypeError, ValueError):
        return default


def _parse_optional_int(value: str | None) -> int | None:
    if value is None or not value.strip():
        return None
    try:
        return int(value)
    except (TypeError, ValueError):
        return None


def _upload_limit_bytes(settings: Settings) -> int:
    return max(0, int(settings.max_upload_mb)) * 1024 * 1024


async def _parse_job_form(request: Request, limit: int) -> Any:
    """Parse the multipart form while refusing a body larger than ``limit``.

    ``request.form()`` otherwise buffers the whole request before the route can
    enforce ``max_upload_mb``. A declared Content-Length over budget is refused
    without reading anything; otherwise a counting receive bounds chunked or
    lying clients while the multipart parser streams to its spool file.
    """
    declared = request.headers.get("content-length")
    if declared is not None:
        try:
            declared_bytes = int(declared)
        except (TypeError, ValueError):
            declared_bytes = -1
        if declared_bytes > limit:
            raise _BodyTooLarge

    receive = request._receive
    seen = 0

    async def limited_receive() -> Any:
        nonlocal seen
        message = await receive()
        if message.get("type") == "http.request":
            seen += len(message.get("body", b""))
            if seen > limit:
                raise _BodyTooLarge
        return message

    request._receive = limited_receive
    try:
        return await request.form()
    finally:
        request._receive = receive


def _status(service: Any) -> dict[str, Any]:
    try:
        value = service.status()
    except Exception:  # pragma: no cover - defensive
        logger.exception("service.status() failed")
        return {}
    return dict(value) if isinstance(value, dict) else {}


def _model_state(status: dict[str, Any]) -> dict[str, Any]:
    model = status.get("model")
    if isinstance(model, dict):
        described = {
            "state": str(model.get("state") or status.get("model_state") or "unknown"),
            "id": model.get("id", status.get("model_id")),
            "detail": str(model.get("detail") or status.get("model_detail") or ""),
        }
        # MLX backends expose the active checkpoint; demo/fake keeps the
        # historical three-key shape (older clients/tests rely on it).
        for key in ("name", "path", "dtype", "bits"):
            if key in model:
                described[key] = model[key]
        return described
    return {
        "state": str(model or status.get("model_state") or "unknown"),
        "id": status.get("model_id"),
        "detail": str(status.get("model_detail") or ""),
    }


def _model_detail(status: dict[str, Any]) -> str:
    model = _model_state(status)
    if model["detail"]:
        return model["detail"]
    return f"model state: {model['state']}"


def _backend_name(settings: Settings, service: Any, status: dict[str, Any]) -> str:
    name = status.get("backend")
    if name:
        return str(name)
    backend = getattr(service, "backend", None)
    backend_id = getattr(backend, "id", None)
    if backend_id:
        return str(backend_id)
    return str(settings.backend)


def _jsonable(value: Any) -> Any:
    to_dict = getattr(value, "to_dict", None)
    if callable(to_dict):
        return to_dict()
    return value


def _is_busy_error(exc: BaseException) -> bool:
    try:
        from ..gen.base import Busy

        if isinstance(exc, Busy):
            return True
    except Exception:  # pragma: no cover - core not importable
        pass
    return type(exc).__name__ == "Busy"


def _is_backend_unavailable_error(exc: BaseException) -> bool:
    try:
        from ..gen.base import BackendUnavailable

        if isinstance(exc, BackendUnavailable):
            return True
    except Exception:  # pragma: no cover - core not importable
        pass
    return type(exc).__name__ == "BackendUnavailable"


def _make_params(temperature: float, max_tokens: int, seed: int | None) -> Any:
    from ..gen.base import GenerationParams

    return GenerationParams(temperature=temperature, max_tokens=max_tokens, seed=seed)


def _exception_code(exc: BaseException) -> str:
    for attribute in ("code", "error_code"):
        value = getattr(exc, attribute, None)
        if value is None:
            continue
        value = getattr(value, "value", value)
        return str(value)
    return ""


def _rejected_preprocess_error(exc: BaseException) -> UploadRejected:
    """Map a preprocessing/decode failure onto the documented HTTP error."""
    code = _exception_code(exc)
    message = str(exc) or type(exc).__name__
    if code == "unsupported_format":
        return UploadRejected(code, message, 415)
    if code == "image_too_large":
        return UploadRejected(code, message, 413)
    if code == "invalid_image":
        return UploadRejected(code, message, 400)
    if isinstance(
        exc,
        (UnidentifiedImageError, Image.DecompressionBombError, OSError, ValueError),
    ):
        return UploadRejected("invalid_image", message, 400)
    return UploadRejected("internal", f"image preprocessing failed: {message}", 500)


async def _preprocess_upload(data: bytes) -> Any:
    """Run the core preprocessor off the event loop and normalise its errors."""
    try:
        from ..gen.preprocess import preprocess_image
    except Exception as exc:  # pragma: no cover - core not importable yet
        raise UploadRejected("internal", f"image preprocessing is unavailable: {exc}", 500) from exc

    try:
        return await run_in_threadpool(preprocess_image, data)
    except Exception as exc:
        raise _rejected_preprocess_error(exc) from exc


async def _preview_upload(data: bytes) -> Any:
    """Run the preview decoder off the event loop and normalise its errors."""
    try:
        from ..gen.preprocess import preview_image
    except Exception as exc:  # pragma: no cover - core not importable yet
        raise UploadRejected("internal", f"image previewing is unavailable: {exc}", 500) from exc

    try:
        return await run_in_threadpool(preview_image, data)
    except Exception as exc:
        raise _rejected_preprocess_error(exc) from exc


def _library_source(data: bytes, fallback: bytes | None = None) -> bytes | None:
    """Pick the bytes stored as ``source.png`` for a library entry.

    Small PNG uploads are stored verbatim so the library shows exactly what the
    user picked. Everything else (non-PNG, or an unreasonably large upload) is
    re-encoded to a portable PNG capped at 2048 px.
    """
    if len(data) <= LIBRARY_SOURCE_LIMIT and data.startswith(PNG_SIGNATURE):
        return data
    try:
        with Image.open(io.BytesIO(data)) as opened:
            image = ImageOps.exif_transpose(opened)
            if image.mode not in ("RGB", "RGBA"):
                has_alpha = "A" in image.getbands()
                image = image.convert("RGBA" if has_alpha else "RGB")
            image.thumbnail((LIBRARY_PREVIEW_MAX, LIBRARY_PREVIEW_MAX), Image.Resampling.LANCZOS)
            buffer = io.BytesIO()
            image.save(buffer, format="PNG")
            return buffer.getvalue()
    except Exception:  # pragma: no cover - preprocess already validated the image
        logger.warning("could not re-encode the library source image", exc_info=True)
        return fallback


# ---------------------------------------------------------------------------
# Service factory (inline on purpose; the CLI only calls create_app)
# ---------------------------------------------------------------------------


def _mlx_available() -> bool:
    for module in ("mlx", "mlx_vlm"):
        try:
            if importlib.util.find_spec(module) is None:
                return False
        except (ImportError, ValueError):  # pragma: no cover - odd packaging
            return False
    return True


def _conversion_guard(service: Any) -> Any:
    """Tell the conversion manager when a job or a switch owns the machine."""

    def guard() -> str | None:
        status = _status(service)
        if bool(status.get("busy")):
            return "busy"
        model = status.get("model")
        if isinstance(model, dict) and str(model.get("state") or "") == "switching":
            return "busy"
        return None

    return guard


def _build_service(settings: Settings, registry: ModelRegistry) -> Any:
    from ..gen.fake import FakeBackend
    from ..gen.worker import GeneratorService

    settings.ensure_dirs()
    trace = settings.fixtures_dir / "traces" / settings.demo_trace
    demo_backend = FakeBackend(trace, settings.demo_rate)
    name = (settings.backend or "auto").strip().lower()
    if name not in {"auto", "mlx", "fake"}:
        raise ValueError(f"unknown backend {settings.backend!r}; expected auto, mlx or fake")

    backend = None
    backend_factory = None
    if name != "fake":
        info = registry.resolve_active()
        use_mlx = name == "mlx" or (name == "auto" and _mlx_available())
        if info is not None and use_mlx:
            from ..gen.mlx_backend import MLXBackend

            cache_dir = settings.library_dir / "_cache"
            backend = MLXBackend(Path(info.path), cache_dir)

            def backend_factory(path: Path, _cache: Path = cache_dir) -> Any:
                # Runs on the vixel-generation thread, never on the event loop.
                return MLXBackend(Path(path), _cache)

    if backend is None:
        # Contract fallback: no valid checkpoint (or MLX unavailable in auto
        # mode) runs the demo trace, which keeps the studio usable.
        backend = FakeBackend(trace, settings.demo_rate)

    return GeneratorService(
        backend,
        demo_backend,
        settings,
        Library(settings.library_dir),
        backend_factory=backend_factory,
    )


# ---------------------------------------------------------------------------
# Development static-file caching
# ---------------------------------------------------------------------------


def _is_web_asset_path(path: str) -> bool:
    return path == "/" or path == "/static" or path.startswith("/static/")


class _NoStoreWebMiddleware:
    """Add ``Cache-Control: no-store`` to the dev web client only."""

    def __init__(self, app: Any) -> None:
        self.app = app

    async def __call__(self, scope: dict[str, Any], receive: Any, send: Any) -> None:
        if scope.get("type") != "http" or not _is_web_asset_path(scope.get("path", "")):
            await self.app(scope, receive, send)
            return

        async def send_no_store(message: dict[str, Any]) -> None:
            if message.get("type") == "http.response.start":
                headers = MutableHeaders(scope=message)
                headers["Cache-Control"] = "no-store"
            await send(message)

        await self.app(scope, receive, send_no_store)


def _index_response(settings: Settings) -> Any:
    index = settings.web_dir / "index.html"
    if not index.is_file():
        return PlainTextResponse(
            WEB_ASSETS_MISSING, status_code=503, headers={"Cache-Control": "no-store"}
        )
    return FileResponse(
        index, media_type="text/html", headers={"Cache-Control": "no-store"}
    )


# ---------------------------------------------------------------------------
# Conversion SSE
# ---------------------------------------------------------------------------


async def _client_disconnected(request: Request) -> bool:
    checker = getattr(request, "is_disconnected", None)
    if checker is None:
        return False
    try:
        return bool(await checker())
    except asyncio.CancelledError:
        raise
    except Exception:  # pragma: no cover - transport-specific failure
        logger.debug("request.is_disconnected() failed", exc_info=True)
        return False


async def _json_object(request: Request) -> dict[str, Any] | None:
    try:
        payload = await request.json()
    except Exception:  # noqa: BLE001 - malformed/absent JSON is a 400
        return None
    return payload if isinstance(payload, dict) else None


async def conversion_stream(
    request: Request, manager: ConversionManager, session: Any
) -> Any:
    """Stream one conversion's events, heartbeating while the converter is quiet."""
    queue = session.queue
    try:
        while True:
            try:
                item = await asyncio.wait_for(queue.get(), 1.0)
            except TimeoutError:
                if await _client_disconnected(request):
                    break
                yield HEARTBEAT
                continue
            if item is None:
                break
            if await _client_disconnected(request):
                break
            yield sse_frame(item)
    except asyncio.CancelledError:
        raise
    except Exception:  # noqa: BLE001 - the response has already started
        logger.exception("conversion stream %s failed", getattr(session, "id", "?"))
    finally:
        # Client disconnect (or a closed response) terminates the subprocess.
        manager.cancel(session)


class ConversionStreamingResponse(StreamingResponse):
    """SSE response that cancels its conversion if the client goes away."""

    def __init__(self, content: Any, *, manager: ConversionManager, session: Any, **kwargs: Any) -> None:
        super().__init__(content, **kwargs)
        self._manager = manager
        self._session = session

    async def __call__(self, scope: Any, receive: Any, send: Any) -> None:
        try:
            await super().__call__(scope, receive, send)
        finally:
            self._manager.cancel(self._session)


# ---------------------------------------------------------------------------
# App factory
# ---------------------------------------------------------------------------


def create_app(
    settings: Settings | None = None,
    service: Any = None,
    *,
    models: ModelRegistry | None = None,
    conversions: ConversionManager | None = None,
) -> FastAPI:
    """Build the HTTP edge.

    ``service``, ``models``, and ``conversions`` are injected by tests; when
    omitted they are constructed from ``settings`` (the generation core is
    imported lazily so this module stays importable without MLX).
    """
    settings = settings or Settings.from_env()
    registry = models if models is not None else ModelRegistry(settings.model_dir)
    if service is None:
        service = _build_service(settings, registry)
    if conversions is None:
        conversions = ConversionManager(
            settings.model_dir,
            registry=registry,
            repo_root=settings.root,
            guard=_conversion_guard(service),
        )

    library = getattr(service, "library", None)
    if library is None:
        library = Library(settings.library_dir)

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        # Recover from a crash/hard stop before accepting requests: kill an
        # orphaned converter, delete its partial output, and drop library
        # entries that a killed save left half-written.
        try:
            removed = conversions.sweep_stale()
            if removed:
                logger.info("startup cleanup removed %d abandoned item(s)", len(removed))
            swept = getattr(library, "sweep", None)
            if callable(swept):
                count = swept()
                if count:
                    logger.info("startup cleanup removed %d broken library entrie(s)", count)
        except Exception:  # noqa: BLE001 - cleanup must never block startup
            logger.exception("startup cleanup failed")
        service.start()
        try:
            yield
        finally:
            shutdown = getattr(conversions, "shutdown", None)
            if callable(shutdown):
                try:
                    await asyncio.to_thread(shutdown)
                except Exception:  # noqa: BLE001 - shutdown must never mask exits
                    logger.debug("conversion shutdown failed", exc_info=True)
            await service.stop()

    app = FastAPI(title="Vixel Studio", version=VERSION, lifespan=lifespan)
    app.state.settings = settings
    app.state.service = service
    app.state.library = library
    app.state.models = registry
    app.state.conversions = conversions
    app.add_middleware(_NoStoreWebMiddleware)

    # -- API ---------------------------------------------------------------

    @app.get("/api/health")
    async def health(request: Request) -> dict[str, Any]:
        current_service = request.app.state.service
        status = _status(current_service)
        # GeneratorService.status() already includes a (cached) library count.
        # Only fall back to a scan for test doubles whose status omits it.
        library_count = status.get("library_count")
        if not isinstance(library_count, int):
            library_count = await run_in_threadpool(request.app.state.library.count)
        return {
            "ok": True,
            "version": VERSION,
            "backend": _backend_name(request.app.state.settings, current_service, status),
            "real": bool(status.get("real")),
            "model": _model_state(status),
            "busy": bool(status.get("busy")),
            "job": status.get("job"),
            "library_count": library_count,
            "uptime": float(status.get("uptime") or 0.0),
        }

    # -- models ------------------------------------------------------------

    @app.get("/api/models")
    async def list_models(request: Request) -> dict[str, Any]:
        registry = request.app.state.models
        manager = request.app.state.conversions
        items = registry.scan()
        active = next((item.id for item in items if item.active), None)
        return {
            "items": [item.to_dict() for item in items],
            "active": active,
            "converting": manager.active,
            "cleanup": manager.cleanup_preview(),
        }

    @app.post("/api/models/cleanup")
    async def cleanup_models(request: Request) -> Any:
        manager = request.app.state.conversions
        current_service = request.app.state.service
        if manager.active is not None:
            return _error_response(409, "converting", "a conversion is already running")
        status = _status(current_service)
        if bool(status.get("busy")):
            return _error_response(409, "busy", "stop the running trace before cleaning up")
        model = status.get("model") if isinstance(status.get("model"), dict) else {}
        if model.get("state") == "switching":
            return _error_response(409, "busy", "a model switch is in progress")
        try:
            payload = await request.json()
        except Exception:  # noqa: BLE001 - an empty body is valid
            payload = {}
        if not isinstance(payload, dict):
            return _error_response(400, "invalid_request", "expected a JSON object")
        include_downloads = bool(payload.get("include_downloads"))
        try:
            result = await asyncio.to_thread(
                manager.cleanup,
                include_orphans=True,
                include_downloads=include_downloads,
            )
        except Exception as exc:  # noqa: BLE001 - report, never 500 silently
            return _error_response(500, "internal", f"cleanup failed: {exc}")
        return {"ok": True, **result}

    @app.post("/api/models/select")
    async def select_model(request: Request) -> Any:
        payload = await _json_object(request)
        if payload is None:
            return _error_response(400, "invalid_request", "expected a JSON object")
        model_id = payload.get("id")
        if not isinstance(model_id, str) or not model_id.strip():
            return _error_response(400, "invalid_request", "id must be a non-empty string")

        registry = request.app.state.models
        manager = request.app.state.conversions
        current_service = request.app.state.service
        info = registry.get(model_id.strip())
        if info is None:
            return _not_found("model not found")
        if manager.active is not None:
            return _error_response(409, "converting", "a conversion is already running")
        status = _status(current_service)
        if bool(status.get("busy")):
            return _error_response(409, "busy", "a job is already running")
        if _model_state(status)["state"] == "switching":
            return _error_response(409, "busy", "a model switch is already in progress")

        select = getattr(current_service, "select_model", None)
        if not callable(select):
            return _error_response(
                500, "model_load_failed", "model switching is not supported by this service"
            )
        try:
            await asyncio.wait_for(
                select(Path(info.path)), timeout=MODEL_SWITCH_TIMEOUT
            )
        except TimeoutError:
            return _error_response(
                504,
                "model_load_failed",
                f"model switch timed out after {int(MODEL_SWITCH_TIMEOUT)}s",
            )
        except Exception as exc:  # noqa: BLE001 - mapped to the contract error shape
            if _is_busy_error(exc):
                return _error_response(409, "busy", "a job or switch is already running")
            logger.exception("could not switch to model %s", info.id)
            return _error_response(
                500,
                "model_load_failed",
                str(exc) or "the model could not be loaded",
                detail=str(exc),
            )

        try:
            info = registry.set_active(info.id)
        except Exception:  # noqa: BLE001 - the switch itself succeeded
            logger.warning("could not persist active model %s", info.id, exc_info=True)
        return {
            "ok": True,
            "active": info.id,
            "model": info.to_dict(),
            "state": "ready",
        }

    @app.post("/api/models/convert")
    async def convert_model(request: Request) -> Any:
        payload = await _json_object(request)
        if payload is None:
            return _error_response(400, "invalid_request", "expected a JSON object")
        dtype = payload.get("dtype")
        name = payload.get("name")
        repo = payload.get("repo")
        manager = request.app.state.conversions
        # Reject an occupied machine before spawning anything: the manager's
        # guard is authoritative, but an injected/custom manager may not have
        # one, and the contract fixes the 409 shapes here.
        status = _status(request.app.state.service)
        if bool(status.get("busy")):
            return _error_response(409, "busy", "a job is already running")
        if _model_state(status)["state"] == "switching":
            return _error_response(409, "busy", "a model switch is already in progress")
        try:
            session = manager.start(dtype, name=name, repo=repo)
        except ConversionConflict as exc:
            return _error_response(409, exc.code, str(exc))
        except ConversionRequestError as exc:
            return _error_response(400, exc.code, str(exc))
        except Exception as exc:  # noqa: BLE001 - surface a clean 500, not a trace
            logger.exception("could not start a conversion")
            return _error_response(500, "internal", f"could not start conversion: {exc}")
        return ConversionStreamingResponse(
            conversion_stream(request, manager, session),
            manager=manager,
            session=session,
            media_type="text/event-stream",
            headers=dict(SSE_HEADERS),
        )

    @app.post("/api/models/convert/cancel")
    async def cancel_conversion(request: Request) -> Any:
        manager = request.app.state.conversions
        try:
            cancelled = bool(manager.cancel())
        except Exception:  # noqa: BLE001 - cancellation is best effort
            logger.exception("could not cancel the conversion")
            cancelled = False
        if not cancelled:
            return _not_found("no conversion is running")
        return {"ok": True}

    @app.post("/api/preview")
    async def preview_upload(request: Request) -> Any:
        """Return a small PNG data URL plus the source dimensions and alpha flag.

        This is the browser-facing decoder for formats Chromium cannot read
        (HEIC/HEIF/AVIF/TIFF). It shares the upload size cap and the
        ``invalid_image``/``unsupported_format``/``image_too_large`` error
        semantics with ``/api/jobs`` but touches no job, model, or library
        state, so it is safe while a trace is running.
        """
        current_settings = request.app.state.settings
        max_upload_bytes = _upload_limit_bytes(current_settings)
        too_large = f"image exceeds the {current_settings.max_upload_mb} MB upload limit"
        try:
            form = await _parse_job_form(
                request, max_upload_bytes + FORM_ENVELOPE_ALLOWANCE
            )
        except _BodyTooLarge:
            return _error_response(413, "image_too_large", too_large)
        except Exception as exc:
            logger.warning("could not parse the preview form: %s", exc)
            return _error_response(400, "invalid_image", "could not parse the multipart form")
        try:
            upload = form.get("image")
            if not isinstance(upload, UploadFile):
                return _error_response(400, "invalid_image", "an image file is required")
            data = await upload.read(max_upload_bytes + 1)
            if len(data) > max_upload_bytes:
                return _error_response(413, "image_too_large", too_large)
            if not data:
                return _error_response(400, "invalid_image", "the uploaded image is empty")

            try:
                preview = await _preview_upload(data)
            except UploadRejected as exc:
                return _error_response(exc.status_code, exc.code, exc.message)

            return {
                "ok": True,
                "width": int(preview.width),
                "height": int(preview.height),
                "alpha": bool(preview.alpha),
                "preview": "data:image/png;base64,"
                + base64.b64encode(preview.png).decode("ascii"),
            }
        finally:
            await form.close()

    @app.post("/api/jobs")
    async def create_job(request: Request) -> Any:
        current_settings = request.app.state.settings
        max_upload_bytes = _upload_limit_bytes(current_settings)
        try:
            form = await _parse_job_form(
                request, max_upload_bytes + FORM_ENVELOPE_ALLOWANCE
            )
        except _BodyTooLarge:
            return _error_response(
                413,
                "image_too_large",
                f"image exceeds the {current_settings.max_upload_mb} MB upload limit",
            )
        except Exception as exc:
            logger.warning("could not parse the job form: %s", exc)
            return _error_response(400, "invalid_image", "could not parse the multipart form")
        try:
            current_service = request.app.state.service
            conversions = request.app.state.conversions
            demo = _truthy(_form_value(form, "demo"))
            if not demo and conversions.active is not None:
                return _error_response(
                    409, "converting", "a model conversion is already running"
                )

            default_max = min(DEFAULT_MAX_TOKENS, int(current_settings.max_tokens))
            temperature = _parse_float(_form_value(form, "temperature"), 0.2)
            max_tokens = _parse_int(_form_value(form, "max_tokens"), default_max)
            max_tokens = min(max_tokens, int(current_settings.max_tokens))
            if max_tokens < 1:
                max_tokens = 1
            seed = _parse_optional_int(_form_value(form, "seed"))
            session_name = clean_title(_form_value(form, "name"))
            params = _make_params(temperature, max_tokens, seed)

            status = _status(current_service)
            if not demo and not bool(status.get("real")):
                if str(status.get("backend") or "") == "demo":
                    return _error_response(
                        503,
                        "model_unavailable",
                        "the demo engine cannot trace uploads; use the Demo button "
                        "or start a local checkpoint",
                        detail="backend: demo",
                    )
                return _error_response(
                    503,
                    "model_unavailable",
                    "the model is not loaded",
                    detail=_model_detail(status),
                )
            if not demo and _model_state(status)["state"] == "switching":
                return _error_response(409, "busy", "a model switch is already in progress")
            if bool(status.get("busy")):
                return _error_response(409, "busy", "another job is already running")

            prepared = None
            source_png = None
            if not demo:
                upload = form.get("image")
                if not isinstance(upload, UploadFile):
                    return _error_response(400, "invalid_image", "an image file is required")
                max_bytes = max_upload_bytes
                data = await upload.read(max_bytes + 1)
                if len(data) > max_bytes:
                    return _error_response(
                        413,
                        "image_too_large",
                        f"image exceeds the {current_settings.max_upload_mb} MB upload limit",
                    )
                if not data:
                    return _error_response(400, "invalid_image", "the uploaded image is empty")

                try:
                    prepared = await _preprocess_upload(data)
                except UploadRejected as exc:
                    return _error_response(exc.status_code, exc.code, exc.message)

                fallback = getattr(prepared, "png", None)
                source_png = await run_in_threadpool(_library_source, data, fallback)
            else:
                demo_source = current_settings.fixtures_dir / "demo" / "source.png"
                if demo_source.is_file():
                    source_png = await run_in_threadpool(demo_source.read_bytes)

            # Re-check after preprocessing: a conversion may have started while
            # the upload was being decoded.
            if not demo and conversions.active is not None:
                return _error_response(
                    409, "converting", "a model conversion is already running"
                )
            try:
                handle = current_service.start_job(
                    prepared, params, source_png, demo=demo, name=session_name
                )
            except Exception as exc:
                if _is_busy_error(exc):
                    return _error_response(409, "busy", "another job is already running")
                if _is_backend_unavailable_error(exc):
                    return _error_response(
                        503,
                        "model_unavailable",
                        str(exc) or "the model is not ready",
                        detail=str(exc),
                    )
                logger.exception("could not start job")
                return _error_response(500, "internal", f"could not start job: {exc}")

            return JobStreamingResponse(
                job_stream(request, current_service, handle),
                service=current_service,
                job_id=str(getattr(handle, "id", "")),
                media_type="text/event-stream",
                headers=dict(SSE_HEADERS),
            )
        finally:
            await form.close()

    @app.post("/api/jobs/{job_id}/cancel")
    async def cancel_job(job_id: str, request: Request) -> Any:
        try:
            cancelled = bool(request.app.state.service.cancel(job_id))
        except Exception:
            logger.exception("could not cancel job %s", job_id)
            cancelled = False
        if not cancelled:
            return _not_found("job not found")
        return {"ok": True}

    @app.get("/api/jobs/{job_id}")
    async def get_job(job_id: str, request: Request) -> Any:
        snapshot = request.app.state.service.get_job(job_id)
        if snapshot is None:
            return _not_found("job not found")
        return _jsonable(snapshot)

    @app.get("/api/demo/source")
    async def demo_source(request: Request) -> Any:
        source = request.app.state.settings.fixtures_dir / "demo" / "source.png"
        if not source.is_file():
            return _not_found("demo source image not found")
        return FileResponse(
            source, media_type="image/png", headers={"Cache-Control": "no-store"}
        )

    @app.get("/api/library")
    async def list_library(request: Request) -> dict[str, Any]:
        items = await run_in_threadpool(request.app.state.library.list)
        return {"items": items}

    @app.get("/api/library/{library_id}/svg")
    async def library_svg(library_id: str, request: Request) -> Any:
        path = request.app.state.library.svg_path(library_id)
        if path is None:
            return _not_found("library item not found")
        return FileResponse(path, media_type="image/svg+xml")

    @app.get("/api/library/{library_id}/source")
    async def library_source(library_id: str, request: Request) -> Any:
        path = request.app.state.library.source_path(library_id)
        if path is None:
            return _not_found("library source not found")
        return FileResponse(path, media_type="image/png")

    @app.get("/api/library/{library_id}/edit")
    async def library_edit(library_id: str, request: Request) -> Any:
        text = await run_in_threadpool(request.app.state.library.read_edit, library_id)
        if text is None:
            return _not_found("library edit not found")
        return {"ok": True, "svg": text}

    @app.put("/api/library/{library_id}/edit")
    async def save_library_edit(library_id: str, request: Request) -> Any:
        try:
            payload = await request.json()
        except Exception:
            return _error_response(400, "invalid_svg", "expected a JSON body with an svg string")
        svg = payload.get("svg") if isinstance(payload, dict) else None
        if not isinstance(svg, str) or not svg.strip():
            return _error_response(400, "invalid_svg", "the svg body must be a non-empty string")
        if len(svg.encode("utf-8")) > 2_000_000:
            return _error_response(413, "image_too_large", "the SVG is too large to save")
        try:
            clean, warnings = await run_in_threadpool(sanitize_document, svg)
        except Exception:
            logger.exception("could not sanitize an edited SVG for %s", library_id)
            return _error_response(500, "internal", "the SVG could not be sanitized")
        if not clean.strip():
            return _error_response(400, "invalid_svg", "nothing safe is left in that SVG")
        validation = await run_in_threadpool(validate_svg, clean)
        if not validation.ok:
            return _error_response(
                400,
                "invalid_svg",
                "the SVG failed validation",
                detail="; ".join(validation.reasons[:3]),
            )
        saved = await run_in_threadpool(
            request.app.state.library.save_edit, library_id, clean
        )
        if not saved:
            return _not_found("library item not found")
        return {"ok": True, "svg": clean, "warnings": list(warnings), "valid": True}

    @app.delete("/api/library/{library_id}/edit")
    async def delete_library_edit(library_id: str, request: Request) -> Any:
        removed = await run_in_threadpool(
            request.app.state.library.delete_edit, library_id
        )
        if not removed:
            return _not_found("library edit not found")
        return {"ok": True}

    @app.get("/api/library/{library_id}/trace")
    async def library_trace(library_id: str, request: Request) -> Any:
        trace = await run_in_threadpool(request.app.state.library.trace, library_id)
        if trace is None:
            return _not_found("library trace not found")
        return {"ok": True, **trace}

    @app.get("/api/library/{library_id}/replay")
    async def library_replay(library_id: str, request: Request) -> Any:
        """Rebuild a session's drawing frames from its saved token trace.

        Frames are token-indexed, not time-indexed: the client divides by the
        session's decode rate and the chosen speed, so 1x/2x/4x are a playback
        concern and the scan (and its cache) never depends on them.
        """
        library = request.app.state.library
        meta = library.get(library_id)
        if meta is None:
            return _not_found("library item not found")
        trace_path = library.trace_path(library_id)
        if trace_path is None:
            return _error_response(
                404, "no_trace", "this session has no saved token trace to replay"
            )
        stats = meta.get("stats") if isinstance(meta.get("stats"), dict) else {}
        try:
            tps = float(stats.get("tps") or 0.0)
        except (TypeError, ValueError):
            tps = 0.0
        if not (10.0 <= tps <= 400.0):
            tps = 120.0
        try:
            replay = await run_in_threadpool(build_replay, str(trace_path))
        except OSError:
            logger.warning("could not read the trace for %s", library_id, exc_info=True)
            return _error_response(
                404, "no_trace", "this session's token trace could not be read"
            )
        return {"ok": True, "tps": tps, **replay}

    @app.patch("/api/library/{library_id}")
    async def rename_library_item(library_id: str, request: Request) -> Any:
        try:
            payload = await request.json()
        except Exception:
            return _error_response(400, "invalid_title", "expected a JSON body with a title")
        if not isinstance(payload, dict) or not isinstance(payload.get("title"), str):
            return _error_response(400, "invalid_title", "expected a title string")
        try:
            item = await run_in_threadpool(
                request.app.state.library.rename, library_id, payload["title"]
            )
        except ValueError as exc:
            return _error_response(400, "invalid_title", str(exc))
        except Exception:
            logger.exception("could not rename library item %s", library_id)
            return _error_response(500, "internal", "could not rename the session")
        if item is None:
            return _not_found("library item not found")
        return {"ok": True, "item": item}

    @app.delete("/api/library/{library_id}")
    async def delete_library_item(library_id: str, request: Request) -> Any:
        removed = await run_in_threadpool(
            request.app.state.library.delete, library_id
        )
        if not removed:
            return _not_found("library item not found")
        return {"ok": True}

    # -- Web client --------------------------------------------------------

    @app.get("/", include_in_schema=False)
    async def index() -> Any:
        return _index_response(settings)

    if settings.web_dir.is_dir():
        app.mount("/static", StaticFiles(directory=str(settings.web_dir)), name="static")
    else:

        @app.get("/static/{path:path}", include_in_schema=False)
        async def static_missing(path: str) -> Any:
            return PlainTextResponse(
                WEB_ASSETS_MISSING, status_code=503, headers={"Cache-Control": "no-store"}
            )

    return app
