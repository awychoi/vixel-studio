"""Server-sent-events framing, streaming, and parsing helpers.

The event protocol itself lives in :mod:`vixel.events`. This module only deals
with the HTTP side: one JSON event per SSE frame, heartbeats while the producer
is quiet, client-disconnect detection, and the test-side parser.
"""

from __future__ import annotations

import asyncio
import inspect
import json
import logging
from collections.abc import AsyncIterator
from typing import Any

from starlette.responses import StreamingResponse

from ..events import HEARTBEAT, encode_sse, make_event

logger = logging.getLogger(__name__)

#: Yield a ``: ping`` comment when the producer has been quiet this long.
HEARTBEAT_INTERVAL = 1.0


def sse_frame(ev: dict[str, Any]) -> str:
    """Encode one event dict as an SSE frame."""
    return encode_sse(ev)


async def _is_disconnected(request: Any) -> bool:
    """Best-effort disconnect probe; a missing/broken probe means "connected"."""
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


async def _cancel_job(service: Any, job_id: str) -> None:
    """Release the single job slot, tolerating sync or async cancel APIs."""
    cancel = getattr(service, "cancel", None)
    if cancel is None:
        return
    try:
        result = cancel(job_id)
        if inspect.isawaitable(result):
            await result
    except asyncio.CancelledError:
        raise
    except Exception:  # pragma: no cover - cancellation is best-effort
        logger.warning("failed to cancel job %s", job_id, exc_info=True)


async def job_stream(request: Any, service: Any, handle: Any) -> AsyncIterator[str]:
    """Stream a job's events as SSE frames until the producer signals ``None``.

    - Quiet producer: one ``: ping`` frame per :data:`HEARTBEAT_INTERVAL`.
    - Client disconnect: cancel the job and end the response.
    - Unexpected failure: emit an in-band ``error`` event and end; never raise
      once the response has started.
    - Consumer closes the generator early (``aclose``/``GeneratorExit``): the
      job is cancelled as well, so the slot is never leaked.
    """
    queue = getattr(handle, "queue", None)
    job_id = str(getattr(handle, "id", ""))
    last_seq = 0
    finished = False
    try:
        if queue is None:
            raise RuntimeError("job handle has no event queue")
        while True:
            try:
                item = await asyncio.wait_for(queue.get(), HEARTBEAT_INTERVAL)
            except TimeoutError:
                if await _is_disconnected(request):
                    break
                yield HEARTBEAT
                continue
            if item is None:
                finished = True
                break
            if not isinstance(item, dict):
                raise TypeError(f"job event must be a dict, got {type(item).__name__}")
            if await _is_disconnected(request):
                break
            seq = item.get("seq")
            if isinstance(seq, int) and not isinstance(seq, bool):
                last_seq = seq
            yield sse_frame(item)
    except asyncio.CancelledError:
        raise
    except Exception as exc:  # noqa: BLE001 - the response has already started
        logger.exception("job stream %s failed", job_id)
        try:
            yield sse_frame(
                make_event(
                    last_seq + 1,
                    "error",
                    job=job_id,
                    code="internal",
                    message=f"{type(exc).__name__}: {exc}",
                    retryable=False,
                )
            )
        except Exception:  # pragma: no cover - last-resort guard
            logger.exception("could not emit in-band error for job %s", job_id)
    finally:
        if not finished:
            await _cancel_job(service, job_id)


class JobStreamingResponse(StreamingResponse):
    """SSE response that always releases the job slot.

    ``job_stream`` can only clean up after its first iteration. Starlette may
    tear a streaming response down without ever closing the body iterator
    (a disconnect before the response is dispatched, an ASGI server that
    reports disconnects by raising from ``send``, any unexpected mid-stream
    failure), which would otherwise leave the single job slot claimed forever.
    """

    def __init__(self, content: Any, *, service: Any, job_id: str, **kwargs: Any) -> None:
        super().__init__(content, **kwargs)
        self._service = service
        self._job_id = job_id

    async def __call__(self, scope: Any, receive: Any, send: Any) -> None:
        try:
            await super().__call__(scope, receive, send)
        finally:
            await _cancel_job(self._service, self._job_id)


def parse_sse(text: str) -> list[dict[str, Any]]:
    """Parse a complete SSE payload for tests.

    Returns one dict per dispatched event::

        {"event": "ops", "data": {"v": 1, "seq": 2, ...}}

    ``data`` is the decoded JSON value when the data lines are valid JSON and
    the raw string otherwise. Comment lines (heartbeats) and non-data fields
    (``id:``, ``retry:``) are ignored. Multiple ``data:`` lines are joined with
    newlines per the SSE spec. A final event without a trailing blank line is
    flushed so small fixtures are convenient to parse.
    """
    if not text:
        return []
    if text.startswith("\ufeff"):
        text = text[1:]
    text = text.replace("\r\n", "\n").replace("\r", "\n")

    events: list[dict[str, Any]] = []
    name: str | None = None
    data_lines: list[str] = []

    def flush() -> None:
        nonlocal name, data_lines
        if data_lines:
            raw = "\n".join(data_lines)
            try:
                data: Any = json.loads(raw)
            except (TypeError, ValueError):
                data = raw
            events.append({"event": name or "message", "data": data})
        name = None
        data_lines = []

    for line in text.split("\n"):
        if line == "":
            flush()
            continue
        if line.startswith(":"):
            continue
        field, sep, value = line.partition(":")
        if not sep:
            continue
        if value.startswith(" "):
            value = value[1:]
        if field == "event":
            name = value
        elif field == "data":
            data_lines.append(value)

    flush()
    return events
