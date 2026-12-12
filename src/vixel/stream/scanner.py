"""Incremental SVG scanner: arbitrary text chunks in, DOM ops out.

The scanner is written for model output that is arriving one token at a time:
it never waits for a complete document, it emits a growth element as soon as the
element name is known, and it keeps every partial token byte in its state so a
chunk boundary can fall anywhere (inside a tag, a quoted value, an entity, a
comment or a CDATA section).

Design notes:

* Parsing is a character state machine; the only large buffers are the current
  text run and the current attribute value.  No document-size lookahead is used.
* Sanitisation is applied at the point where an op would be emitted, so dropped
  subtrees never leak a stray ``close`` into the frame stack.
* Growth elements (path/polyline/polygon) emit ``start`` at name completion,
  then ``attr`` for ordinary attributes, ``grow`` for trimmed partial paint
  values, and ``close`` at tag end.  ``grow`` frequency is rate limited and may
  vary with chunk boundaries; the structural sequence never does.
"""

from __future__ import annotations

import re
from dataclasses import dataclass

from . import ops as op
from .loops import (
    DEFAULT_MAX_UNIT,
    DEFAULT_MIN_REPEATS,
    TAIL_CHARS,
    describe_cycle,
    find_tail_cycle,
)
from .ops import Op
from .paths import (
    path_prefix_info,
    points_prefix_info,
    trim_path_prefix,
    trim_points_prefix,
)
from .sanitize import (
    DEFAULT_VIEWBOX,
    KNOWN_DANGEROUS,
    SVG_NAMESPACE,
    canonical_element,
    derive_viewbox,
    sanitize_attr,
    should_drop_element,
    strip_css,
    valid_viewbox,
)

# ---------------------------------------------------------------------------
# Lexical helpers (shared with repair.py)
# ---------------------------------------------------------------------------

_NAMED_ENTITIES = {
    "amp": "&",
    "lt": "<",
    "gt": ">",
    "quot": '"',
    "apos": "'",
}

_ENTITY_RE = re.compile(
    r"&(?:#([0-9]{1,7})|#x([0-9a-fA-F]{1,6})|([A-Za-z][A-Za-z0-9]{0,15}));"
)
_BARE_AMP_RE = re.compile(r"&")
_SAFE_ENTITY_TAIL_RE = re.compile(
    r"(?:(amp|lt|gt|quot|apos);|#([0-9]{1,7});|#x([0-9a-fA-F]{1,6});)"
)


def _valid_xml_char(codepoint: int) -> bool:
    return (
        codepoint in (0x09, 0x0A, 0x0D)
        or 0x20 <= codepoint <= 0xD7FF
        or 0xE000 <= codepoint <= 0xFFFD
        or 0x10000 <= codepoint <= 0x10FFFF
    )


#: Codepoints rejected by :func:`_valid_xml_char`, as a translate table.
_INVALID_XML_TABLE: dict[int, None] = {
    **{i: None for i in range(0x20) if i not in (0x09, 0x0A, 0x0D)},
    **{i: None for i in range(0xD800, 0xE000)},
    0xFFFE: None,
    0xFFFF: None,
}


def decode_entities(text: str) -> str:
    """Decode the five XML entities and numeric character references.

    Unrecognised or malformed references (including a bare ``&``) are kept
    literally, which is what makes truncated model output paintable instead of
    fatal.
    """
    if not isinstance(text, str):
        return ""
    if "&" not in text:
        return text

    def replace(match: re.Match[str]) -> str:
        decimal, hexadecimal, named = match.groups()
        if named is not None:
            return _NAMED_ENTITIES.get(named, match.group(0))
        try:
            codepoint = int(hexadecimal, 16) if hexadecimal is not None else int(decimal)
        except (TypeError, ValueError):
            return match.group(0)
        if not _valid_xml_char(codepoint):
            return match.group(0)
        return chr(codepoint)

    return _ENTITY_RE.sub(replace, text)


def escape_bare_ampersands(text: str) -> str:
    """Escape ``&`` characters that do not already start a legal XML entity.

    Only the five XML names and *character-valid* numeric references are treated
    as legal; this keeps repaired output parseable even when the model emits
    ``&nbsp;`` or an invalid reference such as ``&#0;``/``&#xD800;``.
    """
    if not isinstance(text, str) or "&" not in text:
        return text

    def replace(match: re.Match[str]) -> str:
        tail = _SAFE_ENTITY_TAIL_RE.match(text, match.end())
        if tail is None:
            return "&amp;"
        named, decimal, hexadecimal = tail.groups()
        if named is not None:
            return "&"
        try:
            codepoint = int(hexadecimal, 16) if hexadecimal is not None else int(decimal)
        except (TypeError, ValueError):
            return "&amp;"
        return "&" if _valid_xml_char(codepoint) else "&amp;"

    return _BARE_AMP_RE.sub(replace, text)


def strip_invalid_xml_chars(text: str) -> str:
    """Remove characters that cannot appear in a well-formed XML 1.0 document.

    Model output occasionally contains NUL or other C0 control characters; a
    single one would otherwise make the entire repaired document unparseable.
    """
    if not isinstance(text, str):
        return ""
    # str.translate is ~90x faster than a per-character Python loop on the EOF
    # tail (7.5 ms -> 0.08 ms for an 85 KB document).
    return text.translate(_INVALID_XML_TABLE)


def _is_name_start(char: str) -> bool:
    return char.isalpha() or char in "_:"


def _is_name_char(char: str) -> bool:
    return char.isalnum() or char in "_:.-"


def _utf8_len(char: str) -> int:
    codepoint = ord(char)
    if codepoint < 0x80:
        return 1
    if codepoint < 0x800:
        return 2
    if codepoint < 0x10000:
        return 3
    return 4


# ---------------------------------------------------------------------------
# Scanner
# ---------------------------------------------------------------------------

_OUTSIDE = "outside"
_TEXT = "text"
_LT = "lt"
_BANG = "bang"
_COMMENT = "comment"
_CDATA = "cdata"
_PI = "pi"
_DECL = "decl"
_TAG = "tag"
_DONE = "done"

_PHASE_NAME = "name"
_PHASE_BETWEEN = "between"
_PHASE_SLASH = "slash"
_PHASE_ATTR_NAME = "attr_name"
_PHASE_ATTR_EQ = "attr_eq"
_PHASE_VALUE_START = "value_start"
_PHASE_QUOTED = "quoted"
_PHASE_UNQUOTED = "unquoted"
_PHASE_END_IGNORE = "end_ignore"

_TEXT_CONTAINERS = frozenset({"text", "tspan", "textpath", "title", "desc"})
_GROWTH_ATTRS = {"path": "d", "polyline": "points", "polygon": "points"}
_GROWTH_ELEMENTS = frozenset(_GROWTH_ATTRS)

_WHITESPACE = " \t\r\n\f"
_QUOTES = "\"'"
_MAX_ATTRS_PER_TAG = 256
_MAX_WARNINGS = 100

#: Inspect the growth tail every N characters.  The check itself is cheap
#: (bounded by TAIL_CHARS), and a few-token lag is irrelevant for a loop.
_LOOP_CHECK_STEP = 128

#: A single path/points value past this many coordinate sets is not paint: it
#: is a runaway attribute, so stop updating that element and warn.  Zero
#: disables the cap (the scanner stays a general parser; the worker sets the
#: product policy from Settings.max_path_points).
_DEFAULT_MAX_POINTS_PER_PATH = 0


@dataclass
class _Frame:
    """One element currently open in the emitted op tree."""

    name: str
    growth: bool = False
    partial_value: str = ""
    last_grow: str = ""
    last_segments: int = 0
    check_len: int = 0
    next_check: int = 8
    point_capped: bool = False


class SvgScanner:
    """Turn arbitrary str chunks of (possibly broken) SVG into browser ops.

    ``feed`` and ``finish`` never raise.  ``warnings`` is a deduplicated list of
    human-readable notes about dropped/truncated content, and ``node_count`` is
    the number of emitted element nodes (including the root).
    """

    def __init__(
        self,
        *,
        max_nodes: int = 12000,
        max_bytes: int = 2_000_000,
        max_points_per_path: int = _DEFAULT_MAX_POINTS_PER_PATH,
        loop_repeats: int = DEFAULT_MIN_REPEATS,
        loop_max_unit: int = DEFAULT_MAX_UNIT,
    ) -> None:
        self.max_nodes = max(0, int(max_nodes))
        self.max_bytes = max(0, int(max_bytes))
        self.max_points_per_path = max(0, int(max_points_per_path))
        self.loop_repeats = max(2, int(loop_repeats))
        self.loop_max_unit = max(1, int(loop_max_unit))
        self._node_count = 0
        self._bytes_seen = 0
        self._warnings: list[str] = []
        self._warning_set: set[str] = set()
        self._halt_reason: str | None = None
        self._out: list[Op] = []

        self._frames: list[_Frame] = []
        self._drop_stack: list[str] = []
        self._root_started = False
        self._root_closed = False
        self._stopped = False
        self._finished = False
        self._state = _OUTSIDE

        # current text run, flushed at the next real markup boundary
        self._text_buf: list[str] = []
        # CSS inside an open <style> element. It is buffered until the element
        # closes and scrubbed as one string: a dropped child tag (which emits no
        # op) would otherwise concatenate separately-scrubbed runs in the live
        # DOM, reconstructing ``@import url(//…)`` or ``url(//…)`` across the
        # gap. Sanitizing the logical textContent is the only split-safe unit.
        self._style_buf: list[str] | None = None

        # special-token buffers
        self._bang_buf = ""
        self._special_tail = ""
        self._cdata_buf: list[str] = []
        self._decl_quote: str | None = None
        self._decl_brackets = 0

        # tag state
        self._tag_kind: str | None = None
        self._tag_name = ""
        self._tag_phase = _PHASE_NAME
        self._tag_role = "ignore"  # ignore | root | element
        self._tag_canon: str | None = None
        self._tag_dropped = False
        self._tag_growth = False
        self._attrs: dict[str, str] = {}
        self._attr_name = ""
        self._attr_value = []
        self._attr_quote = ""
        self._active_growth: _Frame | None = None

    # -- public API ---------------------------------------------------------

    @property
    def node_count(self) -> int:
        """Number of emitted element nodes (root included)."""
        return self._node_count

    @property
    def warnings(self) -> list[str]:
        """Deduplicated, human-readable warnings accumulated so far."""
        return list(self._warnings)

    def warnings_since(self, index: int) -> list[str]:
        """Only the warnings added after ``index`` (for per-chunk processing)."""
        if index >= len(self._warnings):
            return []
        return list(self._warnings[index:])

    @property
    def halt_reason(self) -> str | None:
        """Why the stream stopped being paint, if a degenerate tail was seen.

        The scanner never stops on its own for this: the worker decides whether
        to stop generation, retry, or keep going.  ``None`` means healthy.
        """
        return self._halt_reason

    def feed(self, text: str) -> list[Op]:
        """Consume a chunk of text and return the ops produced by this chunk."""
        if self._finished or self._stopped:
            return []
        if not isinstance(text, str) or not text:
            return []
        self._out = []
        try:
            for char in text:
                if self._stopped:
                    break
                size = _utf8_len(char)
                if self._bytes_seen + size > self.max_bytes:
                    self._limit(f"max_bytes limit reached ({self.max_bytes})")
                    break
                self._bytes_seen += size
                self._consume(char)
        except Exception as exc:  # pragma: no cover - defensive hard requirement
            self._warn(f"internal scanner error: {exc}")
            self._stopped = True
        result = self._out
        self._out = []
        return result

    def finish(self) -> list[Op]:
        """Finish the stream: flush text, finalise growth, and close open frames.

        Idempotent; calling it twice returns an empty list the second time and
        never raises.
        """
        if self._finished:
            return []
        self._out = []
        try:
            self._finish_impl()
        except Exception as exc:  # pragma: no cover - defensive hard requirement
            self._warn(f"internal scanner error: {exc}")
            while self._frames:
                frame = self._frames.pop()
                self._out.append(op.close(frame.name))
        finally:
            self._finished = True
        result = self._out
        self._out = []
        return result

    # -- warnings / node budget --------------------------------------------

    def _warn(self, message: str) -> None:
        if message in self._warning_set or len(self._warnings) >= _MAX_WARNINGS:
            return
        self._warning_set.add(message)
        self._warnings.append(message)

    def _limit(self, message: str) -> None:
        if self._stopped:
            return
        self._stopped = True
        self._warn(message)

    def _new_node(self) -> bool:
        if self._stopped:
            return False
        if self._node_count >= self.max_nodes:
            self._limit(f"max_nodes limit reached ({self.max_nodes})")
            return False
        self._node_count += 1
        return True

    def _emit(self, operation: Op) -> None:
        self._out.append(operation)

    # -- character dispatch -------------------------------------------------

    def _consume(self, char: str) -> None:
        state = self._state
        if state in (_TEXT, _OUTSIDE):
            if char == "<":
                self._state = _LT
            elif state == _TEXT:
                self._text_buf.append(char)
            return
        if state == _LT:
            self._lt_char(char)
            return
        if state == _TAG:
            self._tag_char(char)
            return
        if state == _BANG:
            self._bang_char(char)
            return
        if state == _COMMENT:
            self._special_tail = (self._special_tail + char)[-3:]
            if self._special_tail == "-->":
                self._special_tail = ""
                self._resume_after_special()
            return
        if state == _CDATA:
            self._cdata_buf.append(char)
            self._special_tail = (self._special_tail + char)[-3:]
            if self._special_tail == "]]>":
                content = "".join(self._cdata_buf)[:-3]
                self._cdata_buf = []
                self._special_tail = ""
                self._emit_cdata(content)
                self._resume_after_special()
            return
        if state == _PI:
            self._special_tail = (self._special_tail + char)[-2:]
            if self._special_tail == "?>":
                self._special_tail = ""
                self._resume_after_special()
            return
        if state == _DECL:
            if self._decl_char(char):
                self._resume_after_special()
            return

    def _next_state(self) -> str:
        if self._root_started and not self._root_closed:
            return _TEXT
        if self._root_started:
            return _DONE
        return _OUTSIDE

    def _resume_after_special(self) -> None:
        self._state = self._next_state()

    def _append_literal(self, value: str) -> None:
        if self._root_started and not self._root_closed and not self._drop_stack:
            self._text_buf.append(value)

    def _lt_char(self, char: str) -> None:
        if char == "/":
            self._flush_text()
            self._begin_tag("end")
            return
        if char == "!":
            self._flush_text()
            self._bang_buf = "<!"
            self._state = _BANG
            return
        if char == "?":
            self._flush_text()
            self._special_tail = ""
            self._state = _PI
            return
        if _is_name_start(char):
            self._flush_text()
            self._begin_tag("start")
            self._tag_char(char)
            return
        if char == "<":
            # A stray '<' before another '<': keep the literal and stay ready.
            self._append_literal("<")
            return
        self._append_literal("<" + char)
        self._state = self._next_state()

    # -- comment / CDATA / PI / declaration --------------------------------

    def _bang_char(self, char: str) -> None:
        buf = self._bang_buf + char
        lowered = buf.lower()
        if buf == "<!--":
            self._bang_buf = ""
            self._special_tail = ""
            self._state = _COMMENT
            return
        if buf == "<![CDATA[":
            self._bang_buf = ""
            self._cdata_buf = []
            self._special_tail = ""
            self._state = _CDATA
            return
        if (
            "<!--".startswith(buf)
            or "<![CDATA[".startswith(buf)
            or "<!doctype".startswith(lowered)
        ):
            self._bang_buf = buf
            return
        self._enter_declaration(buf)

    def _enter_declaration(self, buf: str) -> None:
        self._state = _DECL
        self._decl_quote = None
        self._decl_brackets = 0
        self._bang_buf = ""
        for char in buf[2:]:
            if self._decl_char(char):
                self._resume_after_special()
                return

    def _decl_char(self, char: str) -> bool:
        """Advance a declaration/DOCTYPE; return True when its ``>`` is found."""
        if self._decl_quote is not None:
            if char == self._decl_quote:
                self._decl_quote = None
            return False
        if char in _QUOTES:
            self._decl_quote = char
            return False
        if char == "[":
            self._decl_brackets += 1
            return False
        if char == "]":
            self._decl_brackets = max(0, self._decl_brackets - 1)
            return False
        return char == ">" and self._decl_brackets == 0

    # -- text ---------------------------------------------------------------

    def _flush_text(self) -> None:
        raw = "".join(self._text_buf)
        self._text_buf = []
        if not raw or self._stopped or not self._root_started or self._root_closed:
            return
        if self._drop_stack or not self._frames:
            return
        top = self._frames[-1].name.lower()
        if top in _TEXT_CONTAINERS:
            value = decode_entities(raw)
        elif top == "style":
            # Buffer; scrubbed as one unit when the element closes.
            if self._style_buf is not None:
                self._style_buf.append(decode_entities(raw))
            return
        else:
            return
        if value:
            self._emit(op.text(value))

    def _emit_cdata(self, content: str) -> None:
        if self._stopped or not self._root_started or self._root_closed:
            return
        if self._drop_stack or not self._frames:
            return
        top = self._frames[-1].name.lower()
        if top in _TEXT_CONTAINERS:
            value = content
        elif top == "style":
            if self._style_buf is not None:
                self._style_buf.append(content)
            return
        else:
            return
        if value:
            self._emit(op.text(value))

    def _flush_style_text(self) -> None:
        """Scrub and emit the buffered CSS of a closing ``<style>`` element.

        The buffer is the logical textContent of the element: text runs split
        only by dropped child elements are concatenated *before* the policy is
        applied, so a payload cannot reconstruct ``@import``/``url(//…)`` from
        individually clean fragments.
        """
        buffer = self._style_buf
        if buffer is None:
            return
        self._style_buf = None
        if not buffer:
            return
        value = strip_css("".join(buffer))
        if value:
            self._emit(op.text(value))

    # -- tags ---------------------------------------------------------------

    def _begin_tag(self, kind: str) -> None:
        self._tag_kind = kind
        self._tag_name = ""
        self._tag_phase = _PHASE_NAME
        self._tag_role = "ignore"
        self._tag_canon = None
        self._tag_dropped = False
        self._tag_growth = False
        self._attrs = {}
        self._attr_name = ""
        self._attr_value = []
        self._attr_quote = ""
        self._tag_attr_count = 0
        self._state = _TAG

    def _reset_tag(self) -> None:
        self._tag_kind = None
        self._tag_name = ""
        self._tag_phase = _PHASE_NAME
        self._tag_role = "ignore"
        self._tag_canon = None
        self._tag_dropped = False
        self._tag_growth = False
        self._attrs = {}
        self._attr_name = ""
        self._attr_value = []
        self._attr_quote = ""
        self._tag_attr_count = 0

    def _tag_char(self, char: str) -> None:
        if self._tag_kind == "end":
            self._end_tag_char(char)
            return
        if (
            char == "<"
            and not self._root_started
            and self._tag_phase != _PHASE_QUOTED
        ):
            # A malformed prose fragment like "x<y ..." must not swallow the
            # real <svg> that follows; restart tokenisation at this '<'.
            self._reset_tag()
            self._state = _LT
            return
        phase = self._tag_phase
        if phase == _PHASE_NAME:
            if _is_name_char(char):
                self._tag_name += char
            else:
                self._complete_name()
                self._tag_phase = _PHASE_BETWEEN
                self._tag_char(char)
            return
        if phase == _PHASE_BETWEEN:
            if char in _WHITESPACE:
                return
            if char == ">":
                self._finish_start_tag(False)
                return
            if char == "/":
                self._tag_phase = _PHASE_SLASH
                return
            if _is_name_start(char):
                self._attr_name = char
                self._attr_value = []
                self._tag_phase = _PHASE_ATTR_NAME
                return
            return
        if phase == _PHASE_SLASH:
            if char == ">":
                self._finish_start_tag(True)
                return
            if char in _WHITESPACE:
                return
            self._tag_phase = _PHASE_BETWEEN
            self._tag_char(char)
            return
        if phase == _PHASE_ATTR_NAME:
            if _is_name_char(char):
                self._attr_name += char
                return
            if char in _WHITESPACE:
                self._tag_phase = _PHASE_ATTR_EQ
                return
            if char == "=":
                self._tag_phase = _PHASE_VALUE_START
                return
            if char == "/":
                self._finish_attr("")
                self._tag_phase = _PHASE_SLASH
                return
            if char == ">":
                self._finish_attr("")
                self._finish_start_tag(False)
                return
            self._finish_attr("")
            self._tag_phase = _PHASE_BETWEEN
            self._tag_char(char)
            return
        if phase == _PHASE_ATTR_EQ:
            if char in _WHITESPACE:
                return
            if char == "=":
                self._tag_phase = _PHASE_VALUE_START
                return
            if char in "/>":
                self._finish_attr("")
                if char == ">":
                    self._finish_start_tag(False)
                else:
                    self._tag_phase = _PHASE_SLASH
                return
            # Missing '=': the previous attr is boolean/empty and this starts
            # a new attribute name.
            self._finish_attr("")
            self._tag_phase = _PHASE_BETWEEN
            self._tag_char(char)
            return
        if phase == _PHASE_VALUE_START:
            if char in _WHITESPACE:
                return
            if char in _QUOTES:
                self._attr_quote = char
                self._attr_value = []
                self._tag_phase = _PHASE_QUOTED
                return
            if char == ">":
                self._finish_attr("")
                self._finish_start_tag(False)
                return
            if char == "/":
                self._finish_attr("")
                self._tag_phase = _PHASE_SLASH
                return
            self._attr_value = [char]
            self._tag_phase = _PHASE_UNQUOTED
            self._note_growth_char()
            return
        if phase == _PHASE_QUOTED:
            if char == self._attr_quote:
                value = "".join(self._attr_value)
                self._attr_quote = ""
                self._finish_attr(value)
                self._tag_phase = _PHASE_BETWEEN
                return
            self._attr_value.append(char)
            self._note_growth_char()
            return
        if phase == _PHASE_UNQUOTED:
            if char in _WHITESPACE:
                value = "".join(self._attr_value)
                self._finish_attr(value)
                self._tag_phase = _PHASE_BETWEEN
                return
            if char == ">":
                value = "".join(self._attr_value)
                self._finish_attr(value)
                self._finish_start_tag(False)
                return
            if char == "/":
                value = "".join(self._attr_value)
                self._finish_attr(value)
                self._tag_phase = _PHASE_SLASH
                return
            self._attr_value.append(char)
            self._note_growth_char()

    def _end_tag_char(self, char: str) -> None:
        if self._tag_phase == _PHASE_NAME:
            if _is_name_char(char):
                self._tag_name += char
                return
            if char == ">":
                self._finish_end_tag(self._tag_name)
                return
            self._tag_phase = _PHASE_END_IGNORE
            return
        if char == ">":
            self._finish_end_tag(self._tag_name)

    def _complete_name(self) -> None:
        raw_name = self._tag_name
        if not raw_name:
            self._tag_role = "ignore"
            return
        if not self._root_started:
            if canonical_element(raw_name) == "svg":
                self._tag_role = "root"
                self._tag_canon = "svg"
                self._tag_dropped = False
            return
        if self._drop_stack:
            self._tag_role = "ignore"
            self._tag_dropped = True
            return
        if any(frame.name == "style" for frame in self._frames):
            # A child element inside <style> is invalid; worse, its text would
            # become part of the CSSOM textContent.  Drop the whole child so no
            # unscanned text can end up inside the style element.
            self._tag_role = "ignore"
            self._tag_dropped = True
            self._warn("dropped element inside <style>")
            return
        canon = canonical_element(raw_name)
        dropped = should_drop_element(raw_name)
        if canon is None or dropped:
            self._tag_role = "ignore"
            self._tag_dropped = True
            if raw_name.lower() in KNOWN_DANGEROUS:
                self._warn(f"dropped <{raw_name.lower()}> subtree")
            return
        self._tag_canon = canon
        self._tag_dropped = False
        self._tag_role = "element"
        if canon.lower() in _GROWTH_ELEMENTS:
            self._tag_growth = True
            if self._new_node():
                frame = _Frame(canon, growth=True)
                self._frames.append(frame)
                self._active_growth = frame
                self._emit(op.start(canon))
            else:
                self._tag_growth = False
                self._tag_role = "ignore"

    def _finish_attr(self, raw_value: str) -> None:
        name = self._attr_name
        self._attr_name = ""
        self._attr_value = []
        self._attr_quote = ""
        if not name or self._stopped or self._tag_kind != "start":
            return
        self._tag_attr_count += 1
        if self._tag_attr_count > _MAX_ATTRS_PER_TAG:
            self._warn(f"more than {_MAX_ATTRS_PER_TAG} attributes on one element; extras ignored")
            return
        if self._drop_stack or self._tag_dropped or self._tag_role == "ignore":
            return
        lowered = name.lower()
        frame = self._active_growth
        if self._tag_growth and frame is not None:
            expected = _GROWTH_ATTRS.get(frame.name.lower())
            if expected is not None and lowered == expected:
                decoded = decode_entities(raw_value)
                frame.partial_value = decoded
                frame.check_len = len(raw_value)
                frame.next_check = max(len(raw_value) + 8, int(len(raw_value) * 1.25) + 1)
                return
        sanitized = sanitize_attr(name, decode_entities(raw_value))
        if sanitized is None:
            return
        if self._tag_growth and frame is not None:
            self._emit(op.attr(sanitized[0], sanitized[1]))
        else:
            self._attrs[sanitized[0]] = sanitized[1]

    def _note_growth_char(self) -> None:
        frame = self._active_growth
        if frame is None or self._tag_dropped or self._drop_stack or self._stopped:
            return
        expected = _GROWTH_ATTRS.get(frame.name.lower())
        if expected is None or self._attr_name.lower() != expected:
            return
        length = len(self._attr_value)
        if length % _LOOP_CHECK_STEP == 0 and self._halt_reason is None:
            self._check_growth_tail()
        if frame.point_capped or length < frame.next_check:
            return
        frame.check_len = length
        # Re-parsing the whole prefix is O(n); make the check interval grow
        # geometrically so a huge path stays linear-ish instead of quadratic.
        frame.next_check = max(length + 8, int(length * 1.25) + 1)
        frame.partial_value = decode_entities("".join(self._attr_value))
        self._maybe_grow(frame, frame.partial_value, force=False)

    def _check_growth_tail(self) -> None:
        """Record a halt reason when the active attribute has a repeated tail."""
        frame = self._active_growth
        if frame is None or self._halt_reason is not None:
            return
        tail = "".join(self._attr_value[-TAIL_CHARS:])
        hit = find_tail_cycle(
            tail, max_unit=self.loop_max_unit, min_repeats=self.loop_repeats
        )
        if hit is not None:
            self._halt_reason = describe_cycle(hit)

    def _maybe_grow(self, frame: _Frame, decoded_value: str, *, force: bool) -> None:
        name = frame.name.lower()
        if name == "path":
            prefix, segments, _complete = path_prefix_info(decoded_value)
        else:
            prefix, segments, _complete = points_prefix_info(decoded_value)
        if self.max_points_per_path and segments > self.max_points_per_path:
            if not frame.point_capped:
                frame.point_capped = True
                kind = "path" if name == "path" else "points value"
                self._warn(
                    f"a single {kind} exceeded {self.max_points_per_path:,} points; "
                    "stopped growing it"
                )
            return
        if not prefix or prefix == frame.last_grow:
            return
        if not prefix.startswith(frame.last_grow):
            # Trimmed prefixes must only ever grow; never regress the live paint.
            return
        new_chars = len(prefix) - len(frame.last_grow)
        new_segments = segments - frame.last_segments
        if not force and new_chars < 8 and new_segments < 4:
            return
        self._emit(op.grow(_GROWTH_ATTRS[name], prefix))
        frame.last_grow = prefix
        frame.last_segments = segments

    def _finalize_active_growth(self) -> None:
        frame = self._active_growth
        if frame is None:
            return
        if frame not in self._frames:
            self._active_growth = None
            return
        raw = frame.partial_value
        if self._tag_kind == "start" and self._tag_phase in (
            _PHASE_QUOTED,
            _PHASE_UNQUOTED,
            _PHASE_VALUE_START,
        ):
            expected = _GROWTH_ATTRS.get(frame.name.lower())
            if expected is not None and self._attr_name.lower() == expected:
                raw = decode_entities("".join(self._attr_value))
        self._maybe_grow(frame, raw, force=True)
        self._active_growth = None

    def _finish_start_tag(self, self_closing: bool) -> None:
        if self._tag_role == "ignore":
            if (
                self._root_started
                and not self._root_closed
                and not self_closing
                and self._tag_name
                and not self._stopped
            ):
                self._drop_stack.append(self._tag_name)
            self._end_tag_state()
            return
        if self._tag_role == "root":
            attrs = self._build_root_attrs()
            if not self._new_node():
                self._end_tag_state()
                return
            self._emit(op.root(attrs))
            self._root_started = True
            if self_closing:
                self._emit(op.close("svg"))
                self._root_closed = True
                self._state = _DONE
            else:
                self._frames.append(_Frame("svg"))
                self._state = _TEXT
            self._reset_tag()
            return

        canon = self._tag_canon
        if canon is None:
            self._end_tag_state()
            return
        if self._tag_growth:
            frame = self._active_growth
            if frame is not None:
                self._emit_final_growth(frame)
                if self_closing:
                    self._emit(op.close(frame.name))
                    if self._frames and self._frames[-1] is frame:
                        self._frames.pop()
                # A non-self-closing <path ...></path> stays open until its own
                # end tag; closing here made the later </path> look unmatched.
                self._active_growth = None
        elif self_closing:
            if self._new_node():
                self._emit(op.add(canon, dict(self._attrs)))
        else:
            if self._new_node():
                self._emit(op.open_(canon, dict(self._attrs)))
                self._frames.append(_Frame(canon))
                if canon.lower() == "style":
                    self._style_buf = []
        self._end_tag_state()

    def _emit_final_growth(self, frame: _Frame) -> None:
        self._maybe_grow(frame, frame.partial_value, force=True)

    def _end_tag_state(self) -> None:
        self._reset_tag()
        if self._state != _DONE:
            self._state = self._next_state()

    def _finish_end_tag(self, raw_name: str) -> None:
        try:
            self._handle_end_tag(raw_name.strip())
        finally:
            self._reset_tag()
            if self._state != _DONE:
                self._state = self._next_state()

    def _handle_end_tag(self, name: str) -> None:
        if not name or self._stopped or self._state == _DONE:
            return
        if self._drop_stack:
            lowered = name.lower()
            for position in range(len(self._drop_stack) - 1, -1, -1):
                if self._drop_stack[position].lower() == lowered:
                    del self._drop_stack[position:]
                    return
            if self._frames and self._frames[-1].name.lower() == lowered:
                self._warn("unclosed dropped element; resuming")
                self._drop_stack.clear()
            else:
                return
        if not self._root_started or not self._frames:
            return
        top = self._frames[-1]
        if top.name.lower() != name.lower():
            self._warn(f"unexpected end tag </{name}> ignored")
            return
        if top.name.lower() == "style":
            self._flush_style_text()
        self._emit(op.close(top.name))
        self._frames.pop()
        if top.name == "svg" and not self._frames:
            self._root_closed = True
            self._state = _DONE
            self._drop_stack.clear()

    def _build_root_attrs(self) -> dict[str, str]:
        attrs = dict(self._attrs)
        attrs["xmlns"] = SVG_NAMESPACE
        viewbox = attrs.get("viewBox")
        if not valid_viewbox(viewbox):
            if viewbox is not None:
                self._warn("invalid root viewBox replaced")
            attrs["viewBox"] = derive_viewbox(attrs.get("width"), attrs.get("height"))
        return attrs

    # -- finish -------------------------------------------------------------

    def _finish_impl(self) -> None:
        if self._state == _LT:
            self._append_literal("<")
            self._state = self._next_state()
        if not self._stopped and self._root_started and not self._root_closed:
            self._flush_text()
        self._flush_style_text()
        self._finalize_active_growth()

        if self._root_started and not self._root_closed:
            self._warn("input truncated before closing </svg>")
        if not self._root_started and not self._stopped:
            self._warn("no <svg> root found")
        elif self._frames:
            self._warn(f"auto-closed {len(self._frames)} open element(s) at end of input")

        while self._frames:
            frame = self._frames.pop()
            self._out.append(op.close(frame.name))
        if self._root_started:
            self._root_closed = True
        self._state = _DONE


__all__ = [
    "DEFAULT_VIEWBOX",
    "SvgScanner",
    "decode_entities",
    "escape_bare_ampersands",
    "strip_invalid_xml_chars",
    "trim_path_prefix",
    "trim_points_prefix",
]
