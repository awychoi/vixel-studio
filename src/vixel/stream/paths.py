"""Prefix trimming for SVG path ``d`` and polyline/polygon ``points`` values.

While an LLM streams an attribute we want to paint the largest prefix that is
already structurally complete.  A partial path is *not* simply the text before
the last whitespace: the SVG grammar repeats coordinate sets implicitly, arc
flags are single ``0``/``1`` characters that may be packed together, and a
trailing number may be half a segment.

Public API:

* :func:`trim_path_prefix` - longest complete prefix of a ``d`` attribute.
* :func:`trim_points_prefix` - longest complete prefix of a ``points`` attribute.

The scanner additionally uses :func:`path_prefix_info` / :func:`points_prefix_info`
so it can apply rate control without re-parsing.
"""

from __future__ import annotations

import math
import re

# Command -> number of arguments in one coordinate set.  Arc flag arguments are
# counted as arguments here; :func:`path_prefix_info` parses them specially.
PATH_ARGS: dict[str, int] = {
    "M": 2,
    "m": 2,
    "L": 2,
    "l": 2,
    "H": 1,
    "h": 1,
    "V": 1,
    "v": 1,
    "C": 6,
    "c": 6,
    "S": 4,
    "s": 4,
    "Q": 4,
    "q": 4,
    "T": 2,
    "t": 2,
    "A": 7,
    "a": 7,
    "Z": 0,
    "z": 0,
}

_PATH_COMMANDS = frozenset(PATH_ARGS)
_ARC_FLAG_POSITIONS = frozenset({3, 4})
_SEPARATORS = " \t\r\n,"
_NUMBER_RE = re.compile(r"[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?")


def _skip_separators(text: str, index: int) -> int:
    length = len(text)
    while index < length and text[index] in _SEPARATORS:
        index += 1
    return index


def _read_number(text: str, index: int) -> tuple[str, int] | None:
    """Match one finite SVG number at ``index``; return ``(token, end)``."""
    match = _NUMBER_RE.match(text, index)
    if match is None:
        return None
    token = match.group(0)
    try:
        value = float(token)
    except ValueError:  # pragma: no cover - the regex only yields valid numbers
        return None
    if not math.isfinite(value):
        return None
    return token, match.end()


def _parse_arc_group(text: str, index: int) -> int | None:
    """Parse one 7-argument arc coordinate set, honouring packed flags."""
    numbers: list[str] = []
    for position in range(7):
        index = _skip_separators(text, index)
        if position in _ARC_FLAG_POSITIONS:
            if index >= len(text) or text[index] not in "01":
                return None
            index += 1
            continue
        token = _read_number(text, index)
        if token is None:
            return None
        numbers.append(token[0])
        index = token[1]
    # rx/ry must be non-negative; a negative radius makes the whole arc invalid.
    if float(numbers[0]) < 0 or float(numbers[1]) < 0:
        return None
    return index


def _parse_group(text: str, index: int, command: str) -> int | None:
    """Parse one complete coordinate set for ``command``; ``None`` if partial."""
    if command in "Aa":
        return _parse_arc_group(text, index)
    for _ in range(PATH_ARGS[command]):
        index = _skip_separators(text, index)
        token = _read_number(text, index)
        if token is None:
            return None
        index = token[1]
    return index


def path_prefix_info(text: str) -> tuple[str, int, bool]:
    """Return ``(complete_prefix, segment_count, is_whole_value)`` for path data.

    ``segment_count`` counts complete coordinate sets (and each ``Z``), which is
    what the scanner uses for growth rate control.  The returned prefix never
    ends in the middle of a number, command or arc flag.
    """
    if not isinstance(text, str) or not text:
        return "", 0, False
    length = len(text)
    index = _skip_separators(text, 0)
    if index >= length or text[index] not in "Mm":
        return "", 0, False

    completed_end = 0
    segments = 0
    command: str | None = None
    error = False
    while True:
        index = _skip_separators(text, index)
        if index >= length:
            break
        char = text[index]
        if char in _PATH_COMMANDS:
            command = char
            index += 1
            if command in "Zz":
                completed_end = index
                segments += 1
                # Numbers after closepath require a new command.
                command = None
                continue
        elif command is None:
            error = True
            break
        next_index = _parse_group(text, index, command)
        if next_index is None:
            error = True
            break
        index = next_index
        completed_end = index
        segments += 1

    complete = not error and segments > 0 and index >= length
    if complete:
        # Trim trailing separators so a later, incomplete continuation can
        # never produce a *shorter* prefix than the one already painted.
        return text.rstrip(_SEPARATORS), segments, True
    return text[:completed_end].rstrip(_SEPARATORS), segments, False


def points_prefix_info(text: str) -> tuple[str, int, bool]:
    """Return ``(complete_prefix, pair_count, is_whole_value)`` for points data."""
    if not isinstance(text, str) or not text:
        return "", 0, False
    tokens: list[tuple[str, int, int]] = []
    index = 0
    length = len(text)
    error = False
    while index < length:
        char = text[index]
        if char in _SEPARATORS:
            index += 1
            continue
        match = _NUMBER_RE.match(text, index)
        if match is None:
            error = True
            break
        try:
            value = float(match.group(0))
        except ValueError:  # pragma: no cover - the regex only yields valid numbers
            error = True
            break
        if not math.isfinite(value):
            error = True
            break
        tokens.append((match.group(0), index, match.end()))
        index = match.end()
    if not tokens:
        return "", 0, not error
    pairs = len(tokens) // 2
    complete = not error and len(tokens) % 2 == 0
    if complete:
        return text.rstrip(_SEPARATORS), pairs, True
    if pairs == 0:
        return "", 0, False
    last_end = tokens[pairs * 2 - 1][2]
    return text[:last_end].rstrip(_SEPARATORS), pairs, False


def trim_path_prefix(text: str) -> str:
    """Return the longest structurally complete prefix of SVG path data.

    ``trim_path_prefix("M0 0 L10")`` is ``"M0 0"`` because ``L`` still needs a
    second coordinate.  The whole string is returned unchanged when every
    command has its full complement of arguments.
    """
    return path_prefix_info(text)[0]


def trim_points_prefix(text: str) -> str:
    """Return the longest prefix of a points value containing complete pairs."""
    return points_prefix_info(text)[0]
