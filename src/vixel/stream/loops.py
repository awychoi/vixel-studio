"""Tail-repetition detection for streamed ``path``/``points`` values.

A model stuck in a local repetition loop tends to emit the same coordinate set
over and over (``0 224 0 224 0 224 …``).  Those tokens cost decode time and
bandwidth but add no geometry: repeating a point is a no-op for the painter.
The scanner watches the tail of each growth attribute and records a halt
reason that the worker can turn into an early stop.

The check is deliberately narrow so ordinary SVG never trips it:

* it only looks at the trailing :data:`TAIL_CHARS` characters of one attribute
  value (never at element structure, so a repeated ``<path …/>`` is ignored);
* the repeating unit must be at most ``max_unit`` characters and contain a
  digit, which excludes repeated whitespace and prose;
* at least ``min_repeats`` consecutive copies must end the value.

This is a *detector*, not a sampler change: it does not alter the token stream,
so token-level parity for healthy output is unaffected.
"""

from __future__ import annotations

#: How many trailing characters of an attribute value are examined.  Must be
#: at least ``max_unit * min_repeats`` for the widest supported cycle.
TAIL_CHARS = 256

#: Defaults shared by :func:`find_tail_cycle` and :class:`SvgScanner`.
DEFAULT_MIN_REPEATS = 8
DEFAULT_MAX_UNIT = 10


def find_tail_cycle(
    text: str,
    *,
    max_unit: int = DEFAULT_MAX_UNIT,
    min_repeats: int = DEFAULT_MIN_REPEATS,
) -> tuple[str, int] | None:
    """Return ``(unit, repeats)`` when *text* ends in a repeated short cycle.

    ``unit`` is the repeating fragment exactly as it appears in the stream and
    ``repeats`` is how many complete copies end the value.  ``None`` means the
    tail is not repetitive (or *text* is not a string).

    Up to ``max_unit - 1`` trailing characters are ignored so a check that
    lands in the middle of the last copy still detects the cycle.  When more
    than one unit length matches, the one covering the most characters wins.
    """
    if not isinstance(text, str):
        return None
    tail = text[-TAIL_CHARS:]
    if not tail:
        return None

    best: tuple[str, int] | None = None
    best_score = 0
    limit = min(max_unit, len(tail) // min_repeats)
    for unit_len in range(1, limit + 1):
        for trim in range(unit_len):
            end = len(tail) - trim
            if end < unit_len * min_repeats:
                continue
            unit = tail[end - unit_len : end]
            if not any(char.isdigit() for char in unit):
                continue
            repeats = 0
            position = end
            while position >= unit_len and tail[position - unit_len : position] == unit:
                repeats += 1
                position -= unit_len
            if repeats < min_repeats:
                continue
            score = repeats * unit_len
            if score > best_score:
                best_score = score
                best = (_canonical_unit(unit), repeats)
    return best


def _canonical_unit(unit: str) -> str:
    """Rotate a cycle so the reported fragment starts at a natural boundary.

    The scanner can land mid-copy, so the raw repeating unit may be a rotation
    of the true cycle (``"24 0 2"`` instead of ``"0 224 "``).  Prefer a
    rotation that starts a path command, then a number, then the smallest of
    those, so the warning shows the fragment a human would recognise.
    """
    if not unit:
        return unit
    best = unit
    best_rank = 3
    for shift in range(len(unit)):
        candidate = unit[shift:] + unit[:shift]
        first = candidate[0]
        if first.isalpha():
            rank = 0
        elif first.isdigit() or first in "-.":
            rank = 1
        else:
            rank = 2
        if rank < best_rank or (rank == best_rank and candidate < best):
            best_rank = rank
            best = candidate
    return best


def describe_cycle(hit: tuple[str, int]) -> str:
    """Render a detector hit as a short, user-facing fragment."""
    unit, repeats = hit
    shown = " ".join(unit.split())
    if not shown:
        shown = unit
    if len(shown) > 24:
        shown = shown[:23] + "…"
    return f"{shown!r} repeated {repeats:,} times"


__all__ = [
    "DEFAULT_MAX_UNIT",
    "DEFAULT_MIN_REPEATS",
    "TAIL_CHARS",
    "describe_cycle",
    "find_tail_cycle",
]
