"""Streaming SVG core: scanner, sanitizer, repair and validation.

The public surface is intentionally small so the generation worker and tests can
depend on it without reaching into internals::

    from vixel.stream import SvgScanner, repair_svg, validate_svg

``SvgScanner`` turns arbitrary text chunks into DOM ops; ``repair_svg`` builds a
parseable document from raw model output; ``validate_svg`` reports whether that
document is paintable.
"""

from .paths import trim_path_prefix, trim_points_prefix
from .repair import repair_svg
from .sanitize import strip_css
from .scanner import SvgScanner, decode_entities, escape_bare_ampersands
from .validate import Validation, validate_svg

__all__ = [
    "SvgScanner",
    "Validation",
    "decode_entities",
    "escape_bare_ampersands",
    "repair_svg",
    "strip_css",
    "trim_path_prefix",
    "trim_points_prefix",
    "validate_svg",
]
