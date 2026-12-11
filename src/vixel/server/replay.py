"""Rebuild the animation of a saved session without touching the model.

A session stores the model's raw token deltas in ``trace.jsonl``.  Replaying
them through the same :class:`~vixel.stream.scanner.SvgScanner` the live job
used produces the same ops, so the studio can redraw a session at any speed
with no MLP/MLX work and no new generation.

The response is frame-based rather than a server-paced SSE stream:

* one frame roughly every :data:`FRAME_TOKENS` tokens (about 30 fps at the
  reference decode rate),
* ``n`` is the token index at the end of the frame, so the client derives the
  wall-clock time with ``n / tps / speed`` and can change speed mid-replay,
* ``c`` is the number of source characters consumed, so the Live Stream pane
  can reveal the raw text in step with the drawing,
* ``ops`` are the structural ops produced by those tokens.

Frames are cached per file (path + mtime), never per speed: the client owns
the clock, the server owns the geometry.
"""

from __future__ import annotations

import json
from functools import lru_cache
from pathlib import Path
from typing import Any

from ..stream.scanner import SvgScanner

#: Tokens per frame. At the reference 120 tok/s this is one frame per 33 ms,
#: matching the live stream's ~30 Hz ops cadence.
FRAME_TOKENS = 4

#: Hard ceilings so a corrupt or absurd trace cannot pin a worker thread.
MAX_FRAMES = 20_000
MAX_CHARS = 2_000_000


def _iter_deltas(path: Path):
    """Yield non-empty text deltas, skipping corrupt lines (never raise)."""
    with path.open("r", encoding="utf-8", errors="replace") as handle:
        for line in handle:
            line = line.strip()
            if not line:
                continue
            try:
                item = json.loads(line)
            except ValueError:
                continue
            if not isinstance(item, dict):
                continue
            delta = item.get("d")
            if not isinstance(delta, str):
                delta = item.get("text")
            if isinstance(delta, str) and delta:
                yield delta


@lru_cache(maxsize=6)
def _frames_for(trace_path: str, mtime_ns: int) -> tuple[list[dict[str, Any]], int, int]:
    """Scan a trace into frames. Cached on the file's identity, never the speed."""
    scanner = SvgScanner()
    frames: list[dict[str, Any]] = []
    pending: list[dict[str, Any]] = []
    tokens = 0
    chars = 0
    for delta in _iter_deltas(Path(trace_path)):
        if chars >= MAX_CHARS or len(frames) >= MAX_FRAMES:
            break
        pending.extend(scanner.feed(delta))
        tokens += 1
        chars += len(delta)
        if tokens % FRAME_TOKENS:
            continue
        # Keep every frame: an empty ops list still advances the Live Stream
        # text, and dropping those frames would make the reveal stutter.
        frames.append({"n": tokens, "c": chars, "ops": pending})
        pending = []
    pending.extend(scanner.finish())
    if pending or not frames:
        frames.append({"n": max(tokens, 1), "c": chars, "ops": pending})
    return frames, tokens, chars


def build_replay(trace_path: str) -> dict[str, Any]:
    """Return ``{"frames", "tokens", "chars"}`` for one saved trace."""
    path = Path(trace_path)
    stat = path.stat()
    frames, tokens, chars = _frames_for(str(path), stat.st_mtime_ns)
    # Copy the frame dicts so per-request bookkeeping can never leak into the
    # cache. Ops lists are read-only and shared (they are only serialized).
    return {"frames": [dict(frame) for frame in frames], "tokens": tokens, "chars": chars}


def clear_replay_cache() -> None:
    """Drop cached frames (tests, and after a session is rewritten)."""
    _frames_for.cache_clear()
