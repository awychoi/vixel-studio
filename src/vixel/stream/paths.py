"""Prefix trimming for SVG path ``d`` and polyline/polygon ``points`` values.

While an LLM streams an attribute we want to paint the largest prefix that is
already structurally complete.  A partial path is *not* simply the text before
the last whitespace: the SVG grammar repeats coordinate sets implicitly and a
trailing number may be half a segment.

Public API:

* :func:`trim_path_prefix` - longest complete prefix of a ``d`` attribute.
* :func:`trim_points_prefix` - longest complete prefix of a ``points`` attribute.

The scanner additionally uses :func:`path_prefix_info` / :func:`points_prefix_info`
so it can apply rate control without re-parsing.
"""

from __future__ import annotations

import re

# Command -> number of arguments in one coordinate set.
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
_SEPARATORS = " \t\r\n,"
_NUMBER_RE = re.compile(r"[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?")


def _lex_path(text: str) -> tuple[list[tuple[bool, str, int, int]], bool]:
    """Tokenise path data into (is_command, value, start, end) tokens."""
    tokens: list[tuple[bool, str, int, int]] = []
    index = 0
    length = len(text)
    while index < length:
        char = text[index]
        if char in _SEPARATORS:
            index += 1
            continue
        if char in _PATH_COMMANDS:
            tokens.append((True, char, index, index + 1))
            index += 1
            continue
        match = _NUMBER_RE.match(text, index)
        if match is None:
            return tokens, True
        tokens.append((False, match.group(0), index, match.end()))
        index = match.end()
    return tokens, False


def _lex_numbers(text: str) -> tuple[list[tuple[str, int, int]], bool]:
    """Tokenise a whitespace/comma separated number list (points data)."""
    tokens: list[tuple[str, int, int]] = []
    index = 0
    length = len(text)
    while index < length:
        char = text[index]
        if char in _SEPARATORS:
            index += 1
            continue
        match = _NUMBER_RE.match(text, index)
        if match is None:
            return tokens, True
        tokens.append((match.group(0), index, match.end()))
        index = match.end()
    return tokens, False


def path_prefix_info(text: str) -> tuple[str, int, bool]:
    """Return ``(complete_prefix, segment_count, is_whole_value)`` for path data.

    ``segment_count`` counts complete coordinate sets (and each ``Z``), which is
    what the scanner uses for growth rate control.
    """
    if not isinstance(text, str) or not text:
        return "", 0, False
    tokens, lex_error = _lex_path(text)
    if not tokens or not tokens[0][0] or tokens[0][1] not in "Mm":
        return "", 0, False

    completed_end = 0
    segments = 0
    index = 0
    complete = True
    while index < len(tokens):
        is_command, value, _start, end = tokens[index]
        if not is_command:
            complete = False
            break
        arg_count = PATH_ARGS.get(value)
        if arg_count is None:
            complete = False
            break
        if arg_count == 0:
            completed_end = end
            segments += 1
            index += 1
            continue
        index += 1
        groups = 0
        while index < len(tokens) and not tokens[index][0]:
            if index + arg_count <= len(tokens) and all(
                not tokens[index + offset][0] for offset in range(arg_count)
            ):
                completed_end = tokens[index + arg_count - 1][3]
                segments += 1
                groups += 1
                index += arg_count
            else:
                complete = False
                index = len(tokens)
                break
        if not complete:
            break
        if groups == 0:
            # A command with no coordinate set (e.g. "M0 0L") is not paintable.
            complete = False
            break

    complete = complete and not lex_error and index >= len(tokens)
    if complete:
        return text, segments, True
    return text[:completed_end].rstrip(_SEPARATORS), segments, False


def points_prefix_info(text: str) -> tuple[str, int, bool]:
    """Return ``(complete_prefix, pair_count, is_whole_value)`` for points data."""
    if not isinstance(text, str) or not text:
        return "", 0, False
    tokens, lex_error = _lex_numbers(text)
    if not tokens:
        return "", 0, not lex_error
    pairs = len(tokens) // 2
    complete = not lex_error and len(tokens) % 2 == 0
    if complete:
        return text, pairs, True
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
