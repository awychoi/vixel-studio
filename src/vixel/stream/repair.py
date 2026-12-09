"""Best-effort repair of raw model output into a parseable SVG document.

``repair_svg`` is deliberately forgiving: it slices out the first ``<svg>``
element (case-insensitively), drops prose/fences around it, drops a trailing
partial tag, closes unclosed elements, escapes stray ampersands, injects the SVG
namespace and a sensible ``viewBox``, and normalises the camelCase attributes
that LLMs habitually lowercase.  It never raises for string-ish input.
"""

from __future__ import annotations

import re
from dataclasses import dataclass

from .sanitize import (
    SVG_NAMESPACE,
    XLINK_NAMESPACE,
    derive_viewbox,
    normalize_attr_name,
    valid_viewbox,
)
from .scanner import decode_entities, escape_bare_ampersands, strip_invalid_xml_chars

_ROOT_RE = re.compile(r"<svg(?=[\s/>])", re.IGNORECASE)
_VERBATIM_BLOCKS_RE = re.compile(r"<!\[CDATA\[.*?\]\]>|<!--.*?-->", re.DOTALL)
_NAME_CHARS = frozenset(
    "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_:.-"
)
_QUOTES = "\"'"
_XML_NAME_RE = re.compile(r"^[A-Za-z_:][A-Za-z0-9_:.\-]*$")
_XML_PREFIXES = frozenset({"xml", "xmlns", "xlink"})


@dataclass
class _Markup:
    kind: str  # start | end | comment | cdata | pi | decl
    start: int
    end: int
    name: str = ""
    self_closing: bool = False


@dataclass
class _RawAttr:
    name: str
    name_start: int
    name_end: int
    value: str
    full_start: int
    full_end: int


def _is_name_start(char: str) -> bool:
    # ASCII-only on purpose: a non-ASCII "letter" can be an invalid XML name
    # character, and treating it as markup would poison the whole document.
    return char.isascii() and (char.isalpha() or char in "_:")


def _is_name_char(char: str) -> bool:
    return char in _NAME_CHARS


def _scan_start_tag(text: str, start: int) -> int | None:
    """Return the index of the ``>`` ending a recognisable start tag, else None.

    Deliberately strict: an unquoted ``<`` inside what looks like a tag means
    the construct is prose (``a <b</text>``), not markup, so the tag is rejected
    and the caller will escape the ``<`` as text.
    """
    length = len(text)
    index = start + 1
    if index >= length or not _is_name_start(text[index]):
        return None
    index += 1
    while index < length and _is_name_char(text[index]):
        index += 1
    name = text[start + 1 : index]
    if not _XML_NAME_RE.fullmatch(name):
        return None
    if index < length and text[index] not in " \t\r\n/>":
        return None
    quote: str | None = None
    while index < length:
        char = text[index]
        if quote is not None:
            if char == quote:
                quote = None
        elif char in _QUOTES:
            quote = char
        elif char == "<":
            return None
        elif char == ">":
            return index
        index += 1
    return None


def _scan_end_tag(text: str, start: int) -> int | None:
    """Return the index of the ``>`` ending a recognisable end tag, else None."""
    length = len(text)
    index = start + 2
    if index >= length or not _is_name_start(text[index]):
        return None
    index += 1
    while index < length and _is_name_char(text[index]):
        index += 1
    name = text[start + 2 : index]
    if not _XML_NAME_RE.fullmatch(name):
        return None
    quote: str | None = None
    while index < length:
        char = text[index]
        if quote is not None:
            if char == quote:
                quote = None
        elif char in _QUOTES:
            quote = char
        elif char == "<":
            return None
        elif char == ">":
            return index
        index += 1
    return None


def _find_decl_end(text: str, start: int) -> int | None:
    """Find the end of a ``<!...>`` declaration/DOCTYPE (bracket aware)."""
    quote: str | None = None
    brackets = 0
    index = start
    while index < len(text):
        char = text[index]
        if quote is not None:
            if char == quote:
                quote = None
        elif char in _QUOTES:
            quote = char
        elif char == "[":
            brackets += 1
        elif char == "]":
            brackets = max(0, brackets - 1)
        elif char == ">" and brackets == 0:
            return index
        index += 1
    return None


def _start_tag_name(tag: str) -> str:
    index = 1
    while index < len(tag) and tag[index] in " \t\r\n":
        index += 1
    start = index
    while index < len(tag) and _is_name_char(tag[index]):
        index += 1
    return tag[start:index]


def _end_tag_name(tag: str) -> str:
    index = 2 if tag.startswith("</") else 1
    while index < len(tag) and tag[index] in " \t\r\n":
        index += 1
    start = index
    while index < len(tag) and _is_name_char(tag[index]):
        index += 1
    return tag[start:index]


def _scan_markup(text: str) -> tuple[list[_Markup], int]:
    """Return complete markup tokens plus the end offset of the last one."""
    tags: list[_Markup] = []
    last_end = 0
    index = 0
    length = len(text)
    while index < length:
        open_index = text.find("<", index)
        if open_index < 0:
            break
        index = open_index
        if text.startswith("<!--", index):
            end = text.find("-->", index + 4)
            if end < 0:
                break
            index = end + 3
            tags.append(_Markup("comment", open_index, index))
            last_end = index
            continue
        if text.startswith("<![CDATA[", index):
            end = text.find("]]>", index + 9)
            if end < 0:
                break
            index = end + 3
            tags.append(_Markup("cdata", open_index, index))
            last_end = index
            continue
        if text.startswith("<?", index):
            end = text.find("?>", index + 2)
            if end < 0:
                break
            index = end + 2
            tags.append(_Markup("pi", open_index, index))
            last_end = index
            continue
        if text.startswith("<!", index):
            end = _find_decl_end(text, index + 2)
            if end is None:
                break
            index = end + 1
            tags.append(_Markup("decl", open_index, index))
            last_end = index
            continue
        if index + 1 >= length:
            break
        following = text[index + 1]
        if following == "/":
            end = _scan_end_tag(text, index)
            if end is None:
                # Not a real end tag (prose or truncated): keep scanning after
                # the '<' so a later real tag is still found.
                index += 1
                continue
            tag_text = text[index : end + 1]
            index = end + 1
            tags.append(
                _Markup("end", open_index, index, name=_end_tag_name(tag_text))
            )
            last_end = index
            continue
        if _is_name_start(following):
            end = _scan_start_tag(text, index)
            if end is None:
                index += 1
                continue
            tag_text = text[index : end + 1]
            index = end + 1
            body = tag_text[:-1].rstrip()
            tags.append(
                _Markup(
                    "start",
                    open_index,
                    index,
                    name=_start_tag_name(tag_text),
                    self_closing=body.endswith("/"),
                )
            )
            last_end = index
            continue
        index += 1
    return tags, last_end


def _extract_svg(raw: str) -> tuple[str | None, str]:
    """Slice the first complete SVG element. Returns (document, status)."""
    tags, last_end = _scan_markup(raw)
    original_tags = tags
    base = 0
    root_index: int | None = None
    for index, tag in enumerate(tags):
        if tag.kind == "start" and tag.name.lower() == "svg":
            root_index = index
            break
    if root_index is None:
        # Preamble prose can contain an unmatched '<' (e.g. "x<y ...") that a
        # tolerant tag scan treats as the start of a bogus tag.  Fall back to a
        # targeted search and re-scan from the first plausible <svg.
        match = _ROOT_RE.search(raw)
        if match is None:
            return None, "no <svg> found"
        for tag in original_tags:
            if tag.kind in ("comment", "cdata", "pi", "decl") and tag.start <= match.start() < tag.end:
                return None, "no <svg> found"
        base = match.start()
        tags, last_end = _scan_markup(raw[base:])
        if not tags or tags[0].kind != "start" or tags[0].name.lower() != "svg":
            return None, "no complete <svg> tag found"
        root_index = 0
    root_tag = tags[root_index]
    depth = 0
    close_end: int | None = None
    for tag in tags[root_index:]:
        if tag.kind == "start" and tag.name.lower() == "svg" and not tag.self_closing:
            depth += 1
        elif tag.kind == "end" and tag.name.lower() == "svg" and depth > 0:
            depth -= 1
            if depth == 0:
                close_end = tag.end
                break
    body_start = base + root_tag.start
    if close_end is not None:
        return raw[body_start : base + close_end], "closed"
    if root_tag.self_closing:
        return raw[body_start : base + root_tag.end], "closed"
    if last_end <= root_tag.end:
        return raw[body_start : base + root_tag.end], "truncated"
    return raw[body_start : base + last_end], "truncated"


def _parse_attrs(tag: str) -> list[_RawAttr]:
    """Parse attribute name/value spans inside a start tag, preserving raw text."""
    attrs: list[_RawAttr] = []
    index = 1
    length = len(tag)
    while index < length and tag[index] in " \t\r\n":
        index += 1
    while index < length and _is_name_char(tag[index]):
        index += 1
    while index < length:
        while index < length and tag[index] in " \t\r\n":
            index += 1
        if index >= length or tag[index] == ">":
            break
        if tag[index] == "/":
            index += 1
            continue
        name_start = index
        while index < length and tag[index] not in " \t\r\n=/>":
            index += 1
        name_end = index
        if name_start == name_end:
            index += 1
            continue
        name = tag[name_start:name_end]
        while index < length and tag[index] in " \t\r\n":
            index += 1
        value = ""
        full_end = name_end
        if index < length and tag[index] == "=":
            index += 1
            while index < length and tag[index] in " \t\r\n":
                index += 1
            if index < length and tag[index] in _QUOTES:
                quote = tag[index]
                index += 1
                value_start = index
                while index < length and tag[index] != quote:
                    index += 1
                value = tag[value_start:index]
                if index < length:
                    index += 1
                full_end = index
            else:
                value_start = index
                while index < length and tag[index] not in " \t\r\n>":
                    if tag[index] == "/" and index + 1 < length and tag[index + 1] == ">":
                        break
                    index += 1
                value = tag[value_start:index]
                full_end = index
        attrs.append(_RawAttr(name, name_start, name_end, value, name_start, full_end))
    return attrs


def _dedupe_attrs(tag: str) -> str:
    """Keep only the last occurrence of each attribute name (XML last wins)."""
    attrs = _parse_attrs(tag)
    last_index: dict[str, int] = {}
    for index, attr in enumerate(attrs):
        last_index[attr.name.lower()] = index
    removals = [
        attr
        for index, attr in enumerate(attrs)
        if last_index[attr.name.lower()] != index
    ]
    if not removals:
        return tag
    new_tag = tag
    for attr in reversed(removals):
        new_tag = new_tag[: attr.full_start] + new_tag[attr.full_end :]
    return new_tag


def _keep_attribute_name(name: str) -> bool:
    """True for an XML-safe attribute name with no prefix or a known prefix.

    Unknown prefixes (``inkscape:``, ``evil:``) would make the document fail to
    parse as "unbound prefix"; they are dropped (the sanitizer drops all
    namespaced attributes except internal xlink references anyway).
    """
    if not _XML_NAME_RE.fullmatch(name):
        return False
    if ":" not in name:
        return True
    prefix, _, tail = name.partition(":")
    return bool(tail) and prefix.lower() in _XML_PREFIXES


def _normalise_start_tag(tag: str) -> str:
    """Rebuild a start tag with quoted/escaped values and deduped attributes.

    Raw model output happily emits unquoted/boolean attributes and stray
    quotes, none of which are well-formed XML.  Re-emitting every attribute as
    ``name="value"`` (entity-decoded then escaped) makes the tag parseable
    without changing its meaning.  Later duplicates win, matching XML/HTML
    practice for the broken input we accept.
    """
    name = _start_tag_name(tag)
    if not _XML_NAME_RE.fullmatch(name or ""):
        return tag
    chosen: dict[str, tuple[str, str]] = {}
    for attr in _parse_attrs(tag):
        if not _keep_attribute_name(attr.name):
            continue
        canonical = normalize_attr_name(attr.name)
        chosen[canonical.lower()] = (canonical, attr.value)
    self_closing = tag[:-1].rstrip().endswith("/")
    pieces = ["<", name]
    for canonical, raw_value in chosen.values():
        pieces.append(f' {canonical}="{_escape_attr_value(decode_entities(raw_value))}"')
    pieces.append("/>" if self_closing else ">")
    return "".join(pieces)


def _normalise_attr_names(doc: str) -> str:
    tags, _ = _scan_markup(doc)
    parts: list[str] = []
    last = 0
    for tag in tags:
        if tag.kind != "start":
            continue
        parts.append(doc[last : tag.start])
        parts.append(_normalise_start_tag(doc[tag.start : tag.end]))
        last = tag.end
    parts.append(doc[last:])
    return "".join(parts)


def _strip_illegal_markup(doc: str) -> str:
    """Remove comments, processing instructions and declarations.

    None of them paint anything, and leaving them in creates parse hazards:
    ``--`` inside a comment is invalid XML, a ``DOCTYPE``/``ENTITY`` declaration
    inside the fragment is an expansion/XXE risk, and an ``xml-stylesheet`` PI
    could pull in a remote stylesheet when the file is opened directly.
    CDATA is kept because it is real text content.
    """
    tags, _ = _scan_markup(doc)
    parts: list[str] = []
    last = 0
    for tag in tags:
        if tag.kind not in ("comment", "pi", "decl"):
            continue
        parts.append(doc[last : tag.start])
        last = tag.end
    parts.append(doc[last:])
    return "".join(parts)


def _escape_text_gap(text: str) -> str:
    return text.replace("<", "&lt;").replace("]]>", "]]&gt;")


def _escape_stray_lt(doc: str) -> str:
    """Escape ``<`` and ``]]>`` outside recognised markup spans.

    A model writing ``5 < 3`` or ``a <b`` produces character data that is not
    well-formed XML; escaping it keeps the rest of the drawing recoverable.
    CDATA/comments/tags are protected by their spans.
    """
    tags, _ = _scan_markup(doc)
    parts: list[str] = []
    last = 0
    for tag in tags:
        parts.append(_escape_text_gap(doc[last : tag.start]))
        parts.append(doc[tag.start : tag.end])
        last = tag.end
    parts.append(_escape_text_gap(doc[last:]))
    return "".join(parts)


def _root_tag_span(doc: str) -> tuple[int, int]:
    tags, _ = _scan_markup(doc)
    for tag in tags:
        if tag.kind == "start":
            return tag.start, tag.end
    raise ValueError("no root tag")


def _root_attrs(doc: str) -> list[_RawAttr]:
    start, end = _root_tag_span(doc)
    return _parse_attrs(doc[start:end])


def _get_root_attr(doc: str, name: str) -> str | None:
    found: str | None = None
    for attr in _root_attrs(doc):
        if attr.name.lower() == name.lower():
            found = attr.value
    return found


def _escape_attr_value(value: str) -> str:
    return value.replace("&", "&amp;").replace('"', "&quot;").replace("<", "&lt;")


def _escape_stray_ampersands(doc: str) -> str:
    """Escape bare ampersands outside CDATA sections and comments."""
    parts: list[str] = []
    last = 0
    for match in _VERBATIM_BLOCKS_RE.finditer(doc):
        parts.append(escape_bare_ampersands(doc[last : match.start()]))
        parts.append(match.group(0))
        last = match.end()
    parts.append(escape_bare_ampersands(doc[last:]))
    return "".join(parts)


def _set_root_attr(doc: str, name: str, value: str) -> str:
    start, end = _root_tag_span(doc)
    tag = doc[start:end]
    attrs = _parse_attrs(tag)
    replacement = f'{name}="{_escape_attr_value(value)}"'
    matches = [attr for attr in attrs if attr.name.lower() == name.lower()]
    if matches:
        new_tag = tag
        for position in range(len(matches) - 1, -1, -1):
            attr = matches[position]
            chunk = replacement if position == len(matches) - 1 else ""
            new_tag = new_tag[: attr.full_start] + chunk + new_tag[attr.full_end :]
        return doc[:start] + _dedupe_attrs(new_tag) + doc[end:]
    closing = len(tag) - 1  # index of '>'
    cursor = closing - 1
    while cursor > 0 and tag[cursor].isspace():
        cursor -= 1
    insertion = f" {replacement}"
    if tag[cursor] == "/":
        new_tag = tag[:cursor] + insertion + "/>"
    else:
        new_tag = tag[:closing] + insertion + tag[closing:]
    return doc[:start] + new_tag + doc[end:]


def _balance_tags(doc: str) -> tuple[str, int, int]:
    """Insert missing close tags and remove stray end tags.

    Repairs truncation (closes appended), an ancestor end tag arriving while
    children are still open (closes inserted before it), and unmatched end tags
    (removed so the document can be parsed by a strict XML parser).
    """
    tags, _ = _scan_markup(doc)
    stack: list[str] = []
    edits: list[tuple[int, int, str]] = []
    inserted = 0
    removed = 0
    for tag in tags:
        if tag.kind == "start":
            if not tag.self_closing and tag.name:
                stack.append(tag.name)
        elif tag.kind == "end" and tag.name:
            lowered = tag.name.lower()
            match = None
            for position in range(len(stack) - 1, -1, -1):
                if stack[position].lower() == lowered:
                    match = position
                    break
            if match is None:
                edits.append((tag.start, tag.end, ""))
                removed += 1
                continue
            if match < len(stack) - 1:
                closes = "".join(f"</{name}>" for name in reversed(stack[match + 1 :]))
                edits.append((tag.start, tag.start, closes))
                inserted += len(stack) - match - 1
            del stack[match:]
    if stack:
        closes = "".join(f"</{name}>" for name in reversed(stack))
        edits.append((len(doc), len(doc), closes))
        inserted += len(stack)
    if not edits:
        return doc, 0, 0
    parts: list[str] = []
    last = 0
    for offset, end, text in sorted(edits, key=lambda item: (item[0], item[1])):
        parts.append(doc[last:offset])
        parts.append(text)
        last = end
    parts.append(doc[last:])
    return "".join(parts), inserted, removed


def _dedupe(messages: list[str]) -> list[str]:
    unique: list[str] = []
    for message in messages:
        if message not in unique:
            unique.append(message)
    return unique


def _coerce_text(raw: object) -> str:
    if isinstance(raw, str):
        text = raw
    elif isinstance(raw, (bytes, bytearray)):
        text = bytes(raw).decode("utf-8", "replace")
    elif raw is None:
        return ""
    else:
        try:
            text = str(raw)
        except Exception:  # pragma: no cover - exotic __str__
            return ""
    # A single NUL/control character would make the whole document unparseable.
    return strip_invalid_xml_chars(text)


def repair_svg(raw: str) -> tuple[str, list[str]]:
    """Repair raw model output into a parseable SVG string.

    Returns ``(svg, warnings)``.  If no ``<svg>`` can be found at all the result
    is ``("", ["no <svg> found"])``.  This function never raises for str-like
    input; warnings explain truncation and injected defaults.
    """
    warnings: list[str] = []
    try:
        text = _coerce_text(raw)
        if text.startswith("\ufeff"):
            text = text[1:]
        if not text.strip():
            return "", ["no <svg> found"]
        extracted, status = _extract_svg(text)
        if extracted is None:
            return "", [status]
        doc = extracted
        if status == "truncated":
            warnings.append("no closing </svg>; repaired truncated document")

        doc = _strip_illegal_markup(doc)
        doc = _normalise_attr_names(doc)

        existing_xmlns = _get_root_attr(doc, "xmlns")
        doc = _set_root_attr(doc, "xmlns", SVG_NAMESPACE)
        if existing_xmlns is None:
            warnings.append("missing xmlns; injected SVG namespace")
        elif existing_xmlns != SVG_NAMESPACE:
            warnings.append("invalid xmlns replaced with SVG namespace")

        if "xlink:" in doc and _get_root_attr(doc, "xmlns:xlink") is None:
            doc = _set_root_attr(doc, "xmlns:xlink", XLINK_NAMESPACE)
            warnings.append("injected xmlns:xlink")

        if not valid_viewbox(_get_root_attr(doc, "viewBox")):
            derived = derive_viewbox(
                _get_root_attr(doc, "width"), _get_root_attr(doc, "height")
            )
            doc = _set_root_attr(doc, "viewBox", derived)
            warnings.append(f"viewBox missing or invalid; set to {derived}")

        doc = _escape_stray_lt(doc)
        doc = _escape_stray_ampersands(doc)

        doc, closed_count, removed_count = _balance_tags(doc)
        if closed_count:
            warnings.append(f"auto-closed {closed_count} unclosed element(s)")
        if removed_count:
            warnings.append(f"removed {removed_count} stray end tag(s)")

        return doc, _dedupe(warnings)
    except Exception as exc:  # pragma: no cover - hard never-raise requirement
        return "", [f"repair failed: {exc}"]


__all__ = ["repair_svg"]
