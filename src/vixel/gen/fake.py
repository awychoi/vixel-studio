"""Recorded-trace backend used for demo mode and deterministic tests.

A trace is a JSONL file with one delta per line::

    {"d": "<svg xmlns=...>"}
    {"d": "<path d=\\"M0 0"}

``{"text": ...}`` is accepted as an alias for ``{"d": ...}``. A file that
contains no JSON at all is treated as one raw text stream (split into
roughly sentence-sized chunks so the demo still looks like a stream).

Replay is deliberately boring: fixed one-token chunks, a fixed rate and a
seeded jitter generator, so the frontend and integration tests are stable.
"""

from __future__ import annotations

import json
import logging
import random
import re
import threading
import time
from collections.abc import Iterator
from pathlib import Path

from .base import BackendUnavailable, GenChunk, GenerationParams, PreparedImage

logger = logging.getLogger(__name__)

_JITTER_SEED = 7
_RAW_SPLIT_RE = re.compile(r"\s*\S+|\s+")


class FakeBackend:
    """Replay a recorded token trace at a configurable rate."""

    id = "demo"

    def __init__(self, trace_path: Path, rate: float = 420.0, jitter: float = 0.0) -> None:
        self.trace_path = Path(trace_path)
        self.rate = float(rate) if rate and rate > 0 else 420.0
        self.jitter = max(0.0, float(jitter))
        self._chunks: list[str] = []
        self._loaded = False
        self._error: str | None = None
        self._load_lock = threading.Lock()

    # ---------------------------------------------------------------- loading

    def load(self) -> None:
        """Read and validate the trace. Idempotent; raises BackendUnavailable."""
        with self._load_lock:
            if self._loaded:
                return
            try:
                raw = self.trace_path.read_text(encoding="utf-8")
            except OSError as exc:
                self._error = f"could not read trace {self.trace_path}: {exc}"
                raise BackendUnavailable(self._error) from exc

            chunks: list[str] = []
            json_hits = 0
            json_objects = 0
            for line in raw.splitlines():
                line = line.strip()
                if not line:
                    continue
                try:
                    item = json.loads(line)
                except json.JSONDecodeError:
                    continue
                if not isinstance(item, dict):
                    continue
                json_objects += 1
                delta = item.get("d")
                if not isinstance(delta, str):
                    delta = item.get("text")
                if isinstance(delta, str):
                    json_hits += 1
                    chunks.append(delta)

            if json_hits == 0:
                if json_objects:
                    # The file is JSONL, but has no usable delta: replaying the
                    # raw JSON as SVG text would be nonsense.
                    self._error = f"trace has no text deltas: {self.trace_path}"
                    raise BackendUnavailable(self._error)
                # No JSON anywhere: accept the file as one raw string.
                text = raw.strip()
                if text:
                    chunks = _RAW_SPLIT_RE.findall(text)
            else:
                chunks = [c for c in chunks if c]

            if not chunks:
                self._error = f"trace is empty: {self.trace_path}"
                raise BackendUnavailable(self._error)

            self._chunks = chunks
            self._loaded = True
            self._error = None
            logger.info("loaded demo trace %s (%d chunks)", self.trace_path.name, len(chunks))

    def _ensure_loaded(self) -> None:
        if not self._loaded:
            self.load()

    # ----------------------------------------------------------------- status

    def ready(self) -> bool:
        return self._loaded

    def describe(self) -> dict:
        describe = {
            "id": self.id,
            "model": "recorded trace",
            "trace": self.trace_path.name,
            "chunks": len(self._chunks) if self._loaded else 0,
        }
        if self._error:
            describe["error"] = self._error
        return describe

    # ------------------------------------------------------------- generation

    def generate(
        self,
        image: PreparedImage | None,
        params: GenerationParams,
        cancel: threading.Event,
    ) -> Iterator[GenChunk]:
        """Yield one chunk per trace delta; the image is intentionally ignored."""
        self._ensure_loaded()
        budget = max(0, int(params.max_tokens))
        if budget == 0:
            return

        delay = 1.0 / self.rate
        rng = random.Random(_JITTER_SEED)
        first = True
        emitted = 0
        # Absolute schedule instead of sleeping ``delay`` per chunk: an
        # Event.wait(1/180) costs ~2.6 ms of timer overhead on macOS, which
        # made the documented rate silently unreachable (1688 chunks took
        # ~14 s at 180 Hz instead of ~9 s). Aim each wake at a fixed deadline
        # and never build up a backlog.
        next_at = time.monotonic()
        for delta in self._chunks:
            if emitted >= budget:
                return
            if cancel.is_set():
                return
            if emitted:
                pause = delay
                if self.jitter:
                    pause = max(0.0, delay * (1.0 + rng.uniform(-self.jitter, self.jitter)))
                next_at += pause
                wait = next_at - time.monotonic()
                if wait > 0:
                    if cancel.wait(wait):
                        return
                else:
                    # The consumer is behind; do not try to replay a burst.
                    next_at = time.monotonic()
            yield GenChunk(text=delta, tokens=1, first=first)
            first = False
            emitted += 1

    # ----------------------------------------------------------------- timing

    def replay_seconds(self) -> float:
        """Approximate wall-clock duration of a full replay (used in tests/UI)."""
        return (len(self._chunks) if self._loaded else 0) / max(self.rate, 1e-9)
