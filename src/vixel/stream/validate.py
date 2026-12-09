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


@dataclass(frozen=True)
class Validation:
    """Outcome of :func:`validate_svg`."""

    ok: bool
    drawable: int
    elements: int
    viewbox: str | None
    reasons: list[str]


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


def _validate_viewbox(value: str, reasons: list[str]) -> bool:
    parts = [part for part in _VIEWBOX_SPLIT_RE.split(value.strip()) if part]
    if len(parts) != 4:
        reasons.append("viewBox must contain four numbers")
        return False
    numbers: list[float] = []
    for part in parts:
        try:
            number = float(part)
        except (TypeError, ValueError):
            reasons.append("viewBox must contain four numbers")
            return False
        if not math.isfinite(number) or abs(number) > MAX_COORDINATE:
            reasons.append("viewBox contains a non-finite or out-of-range number")
            return False
        numbers.append(number)
    if numbers[2] <= 0 or numbers[3] <= 0:
        reasons.append("viewBox width and height must be positive")
        return False
    return True


def validate_svg(svg: str) -> Validation:
    """Validate a final SVG document.

    Checks that the string is well-formed XML, that the root is ``<svg>``, that
    at least one drawable element exists, that path/points/geometry numbers are
    finite and sane, and that any root ``viewBox`` is four finite numbers with a
    positive width and height.  Never raises.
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
        if viewbox is not None:
            _validate_viewbox(viewbox, reasons)

        return Validation(
            ok=not reasons,
            drawable=drawable,
            elements=len(elements),
            viewbox=viewbox,
            reasons=reasons,
        )
    except Exception:
        return Validation(False, 0, 0, None, ["XML parse error"])


__all__ = ["DRAWABLE_ELEMENTS", "Validation", "validate_svg"]
