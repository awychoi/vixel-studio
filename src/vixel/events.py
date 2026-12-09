"""Protocol constants and SSE encoding for the studio event stream.

Every event is a flat dict:

    {"v": 1, "seq": 1, "job": "<uuid>", "t": "ops", "ts": 1730000000.123, ...}

`seq` is per job, starts at 1 and increases by one. The producer (GeneratorService)
assigns it so ordering never depends on the HTTP layer.
"""

from __future__ import annotations

import json
import time
from enum import StrEnum
from typing import Any

PROTOCOL_VERSION = 1


class JobState(StrEnum):
    IDLE = "idle"
    ENCODING = "encoding"
    PREFILL = "prefill"
    STREAMING = "streaming"
    VALIDATING = "validating"
    DONE = "done"
    ERROR = "error"
    CANCELLED = "cancelled"


TERMINAL_STATES = {JobState.DONE, JobState.ERROR, JobState.CANCELLED}


class ErrorCode(StrEnum):
    INVALID_IMAGE = "invalid_image"
    IMAGE_TOO_LARGE = "image_too_large"
    UNSUPPORTED_FORMAT = "unsupported_format"
    BUSY = "busy"
    MODEL_UNAVAILABLE = "model_unavailable"
    MODEL_LOAD_FAILED = "model_load_failed"
    GENERATION_FAILED = "generation_failed"
    INVALID_OUTPUT = "invalid_output"
    CANCELLED = "cancelled"
    INTERNAL = "internal"


HEARTBEAT = ": ping\n\n"


def make_event(seq: int, t: str, *, job: str | None = None, **fields: Any) -> dict[str, Any]:
    ev: dict[str, Any] = {"v": PROTOCOL_VERSION, "seq": seq, "t": t, "ts": time.time()}
    if job is not None:
        ev["job"] = job
    ev.update(fields)
    return ev


def encode_sse(ev: dict[str, Any]) -> str:
    """Encode one event as an SSE frame. JSON is single-line, so one data line is enough."""
    payload = json.dumps(ev, ensure_ascii=False, separators=(",", ":"))
    return f"event: {ev.get('t', 'message')}\ndata: {payload}\n\n"
