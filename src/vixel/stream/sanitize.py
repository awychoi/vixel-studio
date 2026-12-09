"""Allowlist-based SVG sanitizer used by the streaming scanner.

The scanner is the trust boundary for model output: every element and attribute
it forwards becomes a live DOM node in the browser.  This module owns the policy
(two allowlists plus a small CSS scrubber) and has no dependency on the scanner,
so it can also be reused by repair/validation code and tests.

Policy in one paragraph: only a fixed set of SVG elements is emitted; a fixed set
of presentation/geometry attributes is emitted; script-capable, event-handler,
external-reference and unknown constructs are dropped.  ``<style>`` content and
``style`` attributes are scrubbed with :func:`strip_css`.
"""

from __future__ import annotations

import math
import re

SVG_NAMESPACE = "http://www.w3.org/2000/svg"
XLINK_NAMESPACE = "http://www.w3.org/1999/xlink"

# Element names are compared case-insensitively and emitted in this canonical
# spelling.  Keeping the camelCase names is what makes gradients/text paths work
# in a real SVG DOM.
ALLOWED_ELEMENTS: frozenset[str] = frozenset(
    {
        "svg",
        "g",
        "defs",
        "symbol",
        "use",
        "path",
        "rect",
        "circle",
        "ellipse",
        "line",
        "polyline",
        "polygon",
        "text",
        "tspan",
        "textPath",
        "title",
        "desc",
        "style",
        "linearGradient",
        "radialGradient",
        "stop",
        "pattern",
        "clipPath",
        "mask",
        "filter",
        "feGaussianBlur",
        "feOffset",
        "feBlend",
        "feColorMatrix",
        "feMerge",
        "feMergeNode",
        "feComposite",
        "feFlood",
        "feTurbulence",
        "feDisplacementMap",
        "feMorphology",
        "feDropShadow",
        "marker",
        "image",
    }
)

# Elements that are dropped even though they are named SVG elements.  ``image``
# is allowed by the vocabulary only so validation can count it; the live scanner
# never creates it (external pixels are not part of a trace).
DROP_ALWAYS: frozenset[str] = frozenset({"image"})

# Well-known dangerous elements get a warning so the UI can say why art is
# missing.  Unknown elements are also dropped, just without a dedicated warning.
KNOWN_DANGEROUS: frozenset[str] = frozenset(
    {
        "script",
        "foreignobject",
        "iframe",
        "object",
        "embed",
        "audio",
        "video",
        "canvas",
        "a",
        "handler",
        "listener",
        "image",
    }
)

_ELEMENT_CANON: dict[str, str] = {name.lower(): name for name in ALLOWED_ELEMENTS}

ALLOWED_ATTRIBUTES: frozenset[str] = frozenset(
    {
        # geometry
        "d",
        "points",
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
        "viewBox",
        "preserveAspectRatio",
        "pathLength",
        # paint / stroke
        "fill",
        "fill-opacity",
        "fill-rule",
        "stroke",
        "stroke-width",
        "stroke-linecap",
        "stroke-linejoin",
        "stroke-miterlimit",
        "stroke-dasharray",
        "stroke-dashoffset",
        "stroke-opacity",
        "opacity",
        "color-interpolation",
        "color-interpolation-filters",
        "color-rendering",
        "paint-order",
        "vector-effect",
        "shape-rendering",
        "text-rendering",
        "image-rendering",
        # transforms / layout
        "transform",
        "transform-origin",
        "overflow",
        "display",
        "visibility",
        "mix-blend-mode",
        "isolation",
        "pointer-events",
        "cursor",
        "enable-background",
        # gradients / patterns / clipping / masking / filters
        "gradientUnits",
        "gradientTransform",
        "spreadMethod",
        "offset",
        "stop-color",
        "stop-opacity",
        "patternUnits",
        "patternContentUnits",
        "patternTransform",
        "clip-path",
        "clipPathUnits",
        "clip-rule",
        "mask",
        "maskUnits",
        "maskContentUnits",
        "mask-type",
        "filter",
        "filterUnits",
        "primitiveUnits",
        "stdDeviation",
        "in",
        "in2",
        "result",
        "mode",
        "values",
        "type",
        "operator",
        "flood-color",
        "flood-opacity",
        "dx",
        "dy",
        "xChannelSelector",
        "yChannelSelector",
        "scale",
        "baseFrequency",
        "numOctaves",
        "seed",
        "stitchTiles",
        # markers
        "markerWidth",
        "markerHeight",
        "markerUnits",
        "marker-start",
        "marker-mid",
        "marker-end",
        "orient",
        "refX",
        "refY",
        # text
        "text-anchor",
        "dominant-baseline",
        "font-family",
        "font-size",
        "font-weight",
        "font-style",
        "font-variant",
        "font-stretch",
        "letter-spacing",
        "word-spacing",
        "text-decoration",
        "textLength",
        "lengthAdjust",
        "startOffset",
        "method",
        "spacing",
        "side",
        # wiring / metadata (harmless)
        "id",
        "class",
        "style",
        "role",
        "aria-label",
        "aria-hidden",
        "focusable",
        "xmlns",
        "xmlns:xlink",
        "version",
        "baseProfile",
        # links are special-cased (fragment-only)
        "href",
        "xlink:href",
    }
)

# Lowercase spelling -> canonical spelling for SVG's camelCase attributes.
# Shared with repair so both endpoints normalise model output the same way.
CAMEL_ATTRIBUTES: dict[str, str] = {
    "viewbox": "viewBox",
    "preserveaspectratio": "preserveAspectRatio",
    "gradientunits": "gradientUnits",
    "gradienttransform": "gradientTransform",
    "spreadmethod": "spreadMethod",
    "patternunits": "patternUnits",
    "patterncontentunits": "patternContentUnits",
    "patterntransform": "patternTransform",
    "clippathunits": "clipPathUnits",
    "maskunits": "maskUnits",
    "maskcontentunits": "maskContentUnits",
    "filterunits": "filterUnits",
    "primitiveunits": "primitiveUnits",
    "stddeviation": "stdDeviation",
    "basefrequency": "baseFrequency",
    "numoctaves": "numOctaves",
    "stitchtiles": "stitchTiles",
    "markerwidth": "markerWidth",
    "markerheight": "markerHeight",
    "markerunits": "markerUnits",
    "refx": "refX",
    "refy": "refY",
    "textlength": "textLength",
    "lengthadjust": "lengthAdjust",
    "startoffset": "startOffset",
    "xchannelselector": "xChannelSelector",
    "ychannelselector": "yChannelSelector",
    "pathlength": "pathLength",
}

_ATTR_CANON: dict[str, str] = {name.lower(): name for name in ALLOWED_ATTRIBUTES}
_ATTR_CANON.update(CAMEL_ATTRIBUTES)

# Attribute values that may contain CSS urls.  Stripping non-fragment urls here
# blocks paint-server / filter references that would make the browser fetch the
# network on its own.
_URL_ATTRIBUTES: frozenset[str] = frozenset(
    {
        "fill",
        "stroke",
        "filter",
        "clip-path",
        "mask",
        "marker",
        "marker-start",
        "marker-mid",
        "marker-end",
        "style",
    }
)

_CSS_IMPORT_RE = re.compile(r"@import\b[^;]*(?:;|$)", re.IGNORECASE | re.MULTILINE)
_CSS_URL_RE = re.compile(r"url\(\s*([^)]*)\)", re.IGNORECASE)
_CSS_EXPRESSION_RE = re.compile(r"expression\s*\([^)]*\)?", re.IGNORECASE)
_CSS_JAVASCRIPT_RE = re.compile(r"javascript\s*:[^;]*;?", re.IGNORECASE)
_CSS_BINDING_RE = re.compile(r"-moz-binding\s*:[^;]*;?", re.IGNORECASE)
_CSS_BEHAVIOR_RE = re.compile(r"behavior\s*:[^;]*;?", re.IGNORECASE)

_UNIT_NUMBER_RE = re.compile(
    r"\s*([-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?)\s*(?:px|pt)?\s*"
)
_VIEWBOX_SPLIT_RE = re.compile(r"[\s,]+")

DEFAULT_VIEWBOX = "0 0 2048 2048"
MAX_COORDINATE = 1e7


def canonical_element(name: str) -> str | None:
    """Return the canonical emitted element name, or ``None`` if not allowed.

    Matching is case-insensitive so that ``<SVG>``/``<lineargradient>`` still
    get a chance; the emitted spelling is the valid SVG spelling.
    """
    if not isinstance(name, str) or not name:
        return None
    if name in ALLOWED_ELEMENTS:
        return name
    return _ELEMENT_CANON.get(name.lower())


def should_drop_element(name: str) -> bool:
    """True when a start tag must be dropped together with its whole subtree."""
    canon = canonical_element(name)
    if canon is None:
        return True
    return canon in DROP_ALWAYS


def canonical_attr(name: str) -> str | None:
    """Return the canonical emitted attribute name, or ``None`` if disallowed."""
    if not isinstance(name, str) or not name:
        return None
    return _ATTR_CANON.get(name.lower())


def normalize_attr_name(name: str) -> str:
    """Normalise a known camelCase SVG attribute; leave unknown names as-is."""
    if not isinstance(name, str):
        return name
    return CAMEL_ATTRIBUTES.get(name.lower(), name)


def strip_css(text: str) -> str:
    """Remove network/script-capable constructs from a CSS snippet.

    Drops ``@import`` rules, every ``url(...)`` that is not a same-document
    ``#fragment``, ``expression(...)``, ``javascript:``, old IE ``behavior:``
    and ``-moz-binding``.  Never raises; non-string input yields ``""``.
    """
    if not isinstance(text, str):
        return ""
    if not text:
        return ""
    cleaned = _CSS_IMPORT_RE.sub("", text)
    cleaned = _CSS_URL_RE.sub(_strip_css_url, cleaned)
    cleaned = _CSS_EXPRESSION_RE.sub("", cleaned)
    cleaned = _CSS_JAVASCRIPT_RE.sub("", cleaned)
    cleaned = _CSS_BINDING_RE.sub("", cleaned)
    cleaned = _CSS_BEHAVIOR_RE.sub("", cleaned)
    return cleaned


def _strip_css_url(match: re.Match[str]) -> str:
    target = match.group(1).strip()
    if len(target) >= 2 and target[0] == target[-1] and target[0] in "\"'":
        target = target[1:-1].strip()
    if target.startswith("#"):
        return match.group(0)
    return ""


def sanitize_attr(name: str, value: str) -> tuple[str, str] | None:
    """Sanitize one attribute.

    Returns ``(canonical_name, cleaned_value)`` or ``None`` when the attribute
    must be dropped.  Event handlers, ``src``, ``data-*``, unknown names and
    external links are dropped; ``style``/paint URLs are scrubbed.
    """
    if not isinstance(name, str) or not isinstance(value, str):
        return None
    canon = canonical_attr(name)
    if canon is None:
        return None
    lower = canon.lower()
    if lower.startswith("on"):
        return None
    if lower == "src" or lower.startswith("data-"):
        return None
    if lower in ("href", "xlink:href"):
        target = value.strip()
        if not target.startswith("#"):
            return None
        return canon, target
    if lower in _URL_ATTRIBUTES:
        return canon, strip_css(value)
    return canon, value


def valid_viewbox(value: object) -> bool:
    """True for four finite numbers with positive width and height."""
    if not isinstance(value, str):
        return False
    parts = [part for part in _VIEWBOX_SPLIT_RE.split(value.strip()) if part]
    if len(parts) != 4:
        return False
    numbers: list[float] = []
    for part in parts:
        try:
            number = float(part)
        except (TypeError, ValueError):
            return False
        if not math.isfinite(number) or abs(number) > MAX_COORDINATE:
            return False
        numbers.append(number)
    return numbers[2] > 0 and numbers[3] > 0


def parse_number(value: object) -> float | None:
    """Parse a unitless/``px``/``pt`` numeric attribute into a finite float."""
    if not isinstance(value, str):
        return None
    match = _UNIT_NUMBER_RE.fullmatch(value)
    if match is None:
        return None
    try:
        number = float(match.group(1))
    except ValueError:
        return None
    if not math.isfinite(number):
        return None
    return number


def format_number(value: float) -> str:
    """Format a float for a viewBox without a noisy trailing ``.0``."""
    if value == int(value):
        return str(int(value))
    return repr(value)


def derive_viewbox(width: object, height: object) -> str:
    """Derive a viewBox from numeric width/height, else return the canvas default."""
    w = parse_number(width)
    h = parse_number(height)
    if (
        w is not None
        and h is not None
        and w > 0
        and h > 0
        and abs(w) <= MAX_COORDINATE
        and abs(h) <= MAX_COORDINATE
    ):
        return f"0 0 {format_number(w)} {format_number(h)}"
    return DEFAULT_VIEWBOX


def sanitize_document(svg: str) -> tuple[str, list[str]]:
    """Sanitize a complete SVG document with the same policy as the scanner.

    The live preview is built from sanitized ops, but the *final* document is
    repaired from raw model text (which may contain ``<script>``, ``onload`` or
    external references injected through the input image). Serve and store only
    the output of this function. Returns ``("", reasons)`` when nothing safe can
    be recovered.
    """
    import xml.etree.ElementTree as ET

    warnings: list[str] = []
    if not isinstance(svg, str) or not svg.strip():
        return "", ["empty document"]
    try:
        root = ET.fromstring(svg)
    except ET.ParseError as exc:
        return "", [f"unparseable SVG: {exc}"]

    def local(tag: str) -> str:
        return tag.rsplit("}", 1)[-1] if "}" in tag else tag

    def clean(element: ET.Element, is_root: bool = False) -> ET.Element | None:
        name = local(element.tag)
        canon = canonical_element(name)
        if canon is None or should_drop_element(name):
            if not is_root:
                warnings.append(f"dropped <{name}>")
            return None
        element.tag = f"{{{SVG_NAMESPACE}}}{canon}"
        for key in list(element.attrib):
            value = element.attrib[key]
            attr_name = local(key)
            if key.startswith(f"{{{XLINK_NAMESPACE}}}"):
                if attr_name == "href" and value.strip().startswith("#"):
                    del element.attrib[key]
                    element.set("href", value.strip())
                else:
                    del element.attrib[key]
                    warnings.append("dropped external xlink reference")
                continue
            if key.startswith("{"):
                del element.attrib[key]
                continue
            cleaned = sanitize_attr(attr_name, value)
            if cleaned is None:
                del element.attrib[key]
                if attr_name.lower() not in {"xmlns"}:
                    warnings.append(f"dropped attribute {attr_name}")
            else:
                canonical_name, canonical_value = cleaned
                if canonical_name != attr_name:
                    del element.attrib[key]
                element.set(canonical_name, canonical_value)
        if canon == "style" and element.text:
            element.text = strip_css(element.text)
        for child in list(element):
            if clean(child) is None:
                element.remove(child)
        return element

    if clean(root, is_root=True) is None:
        return "", warnings + ["dropped root element"]
    ET.register_namespace("", SVG_NAMESPACE)
    ET.register_namespace("xlink", XLINK_NAMESPACE)
    try:
        return ET.tostring(root, encoding="unicode"), warnings
    except Exception as exc:  # noqa: BLE001 - serialization must never raise
        return "", warnings + [f"could not serialize SVG: {exc}"]
