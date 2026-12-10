"""Validation for final/repaired SVG documents.

The result is intentionally a small frozen record so the wire layer can put it
straight into the ``done`` event.  Validation is conservative: an invalid or
unparseable document is reported with short human-readable reasons and never
raises.
"""

from __future__ import annotations

import math
import re
import xml.etree.ElementTree as ET
from dataclasses import dataclass

from .sanitize import MAX_COORDINATE

DRAWABLE_ELEMENTS: frozenset[str] = frozenset(
    {
        "path",
        "rect",
        "circle",
        "ellipse",
        "line",
        "polyline",
        "polygon",
        "text",
        "image",
        "use",
    }
)

GEOMETRY_ATTRIBUTES: frozenset[str] = frozenset(
    {
        "x",
        "y",
        "x1",
        "y1",
        "x2",
        "y2",
        "cx",
        "cy",
        "r",
        "rx",
        "ry",
        "width",
        "height",
        "stroke-width",
        "stroke-dashoffset",
        "offset",
        "font-size",
        "stddeviation",
    }
)

_NUMBER_RE = re.compile(
    r"[-+]?(?:(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?|inf(?:inity)?|nan)",
    re.IGNORECASE,
)
_VIEWBOX_SPLIT_RE = re.compile(r"[\s,]+")
_URL_REFERENCE_RE = re.compile(
    r"url\(\s*['\"]?\s*#([^)'\"\s]+)\s*['\"]?\s*\)",
    re.IGNORECASE,
)

# Quality warnings are advisory only: cap each category so a pathological
# document cannot flood the user-facing warnings list.
_MAX_QUALITY_WARNINGS = 10
# Position-only attributes: sizes, radii and stroke widths are dimensions rather
# than canvas positions, so flagging a large `width` as "off-canvas" would be a
# false positive (an export size may legitimately exceed the viewBox).
_COORDINATE_ATTRIBUTES: frozenset[str] = frozenset(
    {"d", "points", "x", "y", "x1", "y1", "x2", "y2", "cx", "cy"}
)


@dataclass(frozen=True)
class Validation:
    """Outcome of :func:`validate_svg`."""

    ok: bool
    drawable: int
    elements: int
    viewbox: str | None
    reasons: list[str]
    # Non-fatal quality observations (duplicate ids, dangling references and
    # far off-canvas coordinates).  Kept last with a default so existing
    # positional constructors keep working; never affects ``ok``.
    warnings: tuple[str, ...] = ()


def _localname(tag: str) -> str:
    """Strip an ElementTree ``{namespace}`` prefix."""
    if not isinstance(tag, str):
        return ""
    if "}" in tag:
        return tag.rsplit("}", 1)[1]
    return tag


def _attribute_localname(name: str) -> str:
    return _localname(name)


def _check_numbers(value: str, label: str, reasons: list[str]) -> None:
    for match in _NUMBER_RE.finditer(value):
        token = match.group(0)
        try:
            number = float(token)
        except (TypeError, ValueError):
            reasons.append(f"invalid number in {label}")
            return
        if not math.isfinite(number):
            reasons.append(f"non-finite number in {label}")
            return
        if abs(number) > MAX_COORDINATE:
            reasons.append(f"coordinate out of range in {label}")
            return


def _validate_viewbox(
    value: str, reasons: list[str]
) -> tuple[float, float, float, float] | None:
    """Validate a root ``viewBox`` and return ``(x, y, w, h)`` when usable."""
    parts = [part for part in _VIEWBOX_SPLIT_RE.split(value.strip()) if part]
    if len(parts) != 4:
        reasons.append("viewBox must contain four numbers")
        return None
    numbers: list[float] = []
    for part in parts:
        try:
            number = float(part)
        except (TypeError, ValueError):
            reasons.append("viewBox must contain four numbers")
            return None
        if not math.isfinite(number) or abs(number) > MAX_COORDINATE:
            reasons.append("viewBox contains a non-finite or out-of-range number")
            return None
        numbers.append(number)
    if numbers[2] <= 0 or numbers[3] <= 0:
        reasons.append("viewBox width and height must be positive")
        return None
    return (numbers[0], numbers[1], numbers[2], numbers[3])


def _format_number(value: float) -> str:
    """Render a coordinate for a user-facing warning without a trailing ``.0``."""
    if value.is_integer():
        return str(int(value))
    return f"{value:g}"


def _duplicate_id_warnings(id_counts: dict[str, int]) -> list[str]:
    """One warning per id defined more than once, capped."""
    warnings: list[str] = []
    for identifier, count in id_counts.items():
        if count < 2:
            continue
        warnings.append(f'duplicate id "{identifier}" is defined {count} times')
        if len(warnings) >= _MAX_QUALITY_WARNINGS:
            break
    return warnings


def _reference_warnings(elements: list[ET.Element], defined_ids: set[str]) -> list[str]:
    """Warn about ``url(#...)`` and ``href="#..."`` targets with no matching id."""
    references: list[str] = []
    for element in elements:
        for raw_name, value in element.attrib.items():
            for match in _URL_REFERENCE_RE.finditer(value):
                references.append(match.group(1))
            name = _attribute_localname(raw_name).lower()
            if name not in ("href", "xlink:href"):
                continue
            target = value.strip()
            if target.startswith("#"):
                target = target[1:].strip()
                if target and not any(character.isspace() for character in target):
                    references.append(target)

    warnings: list[str] = []
    warned: set[str] = set()
    for target in references:
        if target in defined_ids or target in warned:
            continue
        warned.add(target)
        warnings.append(f"references undefined #{target}")
        if len(warnings) >= _MAX_QUALITY_WARNINGS:
            break
    return warnings


def _off_canvas_warnings(
    elements: list[ET.Element],
    viewbox_numbers: tuple[float, float, float, float] | None,
) -> list[str]:
    """One aggregate warning when coordinates sit far outside the root viewBox."""
    if viewbox_numbers is None:
        return []
    origin_x, origin_y, width, height = viewbox_numbers
    # Allow a 50% overhang on each side before calling a coordinate "far out".
    min_x = origin_x - 0.5 * width
    max_x = origin_x + 1.5 * width
    min_y = origin_y - 0.5 * height
    max_y = origin_y + 1.5 * height

    found = False
    largest = 0.0
    for element in elements:
        for raw_name, value in element.attrib.items():
            if _attribute_localname(raw_name).lower() not in _COORDINATE_ATTRIBUTES:
                continue
            for match in _NUMBER_RE.finditer(value):
                try:
                    number = float(match.group(0))
                except (TypeError, ValueError):
                    continue
                if not math.isfinite(number):
                    continue
                if number < min_x or number > max_x or number < min_y or number > max_y:
                    found = True
                    largest = max(largest, abs(number))
    if not found:
        return []
    return [
        f"coordinates extend beyond the {_format_number(width)}x{_format_number(height)} "
        f"viewBox (max {_format_number(largest)})"
    ]


def _quality_warnings(
    elements: list[ET.Element],
    viewbox_numbers: tuple[float, float, float, float] | None,
) -> list[str]:
    """Collect non-fatal quality observations for a parsed document."""
    id_counts: dict[str, int] = {}
    defined_ids: set[str] = set()
    for element in elements:
        for raw_name, value in element.attrib.items():
            if _attribute_localname(raw_name).lower() != "id" or not value.strip():
                continue
            id_counts[value] = id_counts.get(value, 0) + 1
            defined_ids.add(value)

    warnings = _duplicate_id_warnings(id_counts)
    warnings.extend(_reference_warnings(elements, defined_ids))
    warnings.extend(_off_canvas_warnings(elements, viewbox_numbers))
    return warnings


def validate_svg(svg: str) -> Validation:
    """Validate a final SVG document.

    Checks that the string is well-formed XML, that the root is ``<svg>``, that
    at least one drawable element exists, that path/points/geometry numbers are
    finite and sane, and that any root ``viewBox`` is four finite numbers with a
    positive width and height.  Non-fatal quality observations are returned in
    ``warnings`` and never influence ``ok``.  Never raises.
    """
    if not isinstance(svg, str):
        return Validation(False, 0, 0, None, ["document must be a string"])
    if not svg.strip():
        return Validation(False, 0, 0, None, ["empty document"])

    lowered = svg.lower()
    if "<!doctype" in lowered and "<!entity" in lowered:
        return Validation(False, 0, 0, None, ["DTD entity declarations are not allowed"])

    try:
        root = ET.fromstring(svg)
    except Exception:
        return Validation(False, 0, 0, None, ["XML parse error"])

    reasons: list[str] = []
    warnings: tuple[str, ...] = ()
    try:
        root_name = _localname(root.tag)
        if root_name.lower() != "svg":
            reasons.append(f"root element is <{root_name}>, not <svg>")

        elements = list(root.iter())
        drawable = sum(
            1 for element in elements if _localname(element.tag).lower() in DRAWABLE_ELEMENTS
        )
        if drawable == 0:
            reasons.append("no drawable elements")

        for element in elements:
            element_name = _localname(element.tag) or "element"
            for raw_name, value in element.attrib.items():
                name = _attribute_localname(raw_name)
                lowered_name = name.lower()
                if lowered_name in ("d", "points"):
                    _check_numbers(value, f"{element_name} {name}", reasons)
                elif lowered_name in GEOMETRY_ATTRIBUTES:
                    _check_numbers(value, f"{element_name} {name}", reasons)

        viewbox: str | None = None
        for raw_name, value in root.attrib.items():
            if _attribute_localname(raw_name).lower() == "viewbox":
                viewbox = value
                break
        viewbox_numbers: tuple[float, float, float, float] | None = None
        if viewbox is not None:
            viewbox_numbers = _validate_viewbox(viewbox, reasons)

        try:
            warnings = tuple(_quality_warnings(elements, viewbox_numbers))
        except Exception:  # noqa: BLE001 - warnings must never fail validation
            warnings = ()

        return Validation(
            ok=not reasons,
            drawable=drawable,
            elements=len(elements),
            viewbox=viewbox,
            reasons=reasons,
            warnings=warnings,
        )
    except Exception:
        return Validation(False, 0, 0, None, ["XML parse error"])


__all__ = ["DRAWABLE_ELEMENTS", "Validation", "validate_svg"]
