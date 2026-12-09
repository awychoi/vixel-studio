"""Image preparation for the generation core.

Every uploaded image is normalised to the single canvas Unlimited-SVG was
trained on: a 2048x2048 RGB PNG, letterboxed on the grey (127,127,127)
background with Pillow's bicubic resize.

The prepared PNG bytes are the identity of the image: the SHA-256 digest is
both the vision-cache key used by the MLX backend and the ``source_sha256``
carried through the event protocol / library metadata.

HEIC/HEIF (iPhone photos) and AVIF uploads are decoded through pillow-heif, a
core dependency. They go through exactly the same flatten/letterbox/PNG path,
so the prepared canvas and its SHA-256 are indistinguishable from a PNG upload
of the same pixels.
"""

from __future__ import annotations

import hashlib
import io
import logging
from dataclasses import dataclass

from PIL import Image, ImageOps, UnidentifiedImageError

from .base import PreparedImage

logger = logging.getLogger(__name__)

# Pillow's decompression-bomb guard. Reject anything larger than this many
# pixels before decoding the raster data (the header still has to be parsed).
MAX_IMAGE_PIXELS = 80_000_000
Image.MAX_IMAGE_PIXELS = MAX_IMAGE_PIXELS

TARGET_SIZE = (2048, 2048)
PAD_COLOR = (127, 127, 127)

#: Long-edge bound for the browser preview PNG. The preview is deliberately
#: much smaller than the 2048 model canvas: it is only a thumbnail, never
#: traced, and its PNG is returned inline as a data URL.
PREVIEW_MAX_EDGE = 900

# Formats we are willing to normalise. Pillow identifies a few exotic formats
# we do not want to feed through the studio; report those as unsupported.
SUPPORTED_FORMATS = frozenset(
    {
        "PNG",
        "JPEG",
        "MPO",
        "WEBP",
        "GIF",
        "BMP",
        "TIFF",
        "ICO",
        "PPM",
        "TGA",
        # pillow-heif reports HEIC/HEIF files as "HEIF" (there is no "HEIC"
        # Image.format); AVIF is "AVIF". Keep all three for Pillow versions
        # that use the container/extension name directly.
        "HEIF",
        "HEIC",
        "AVIF",
    }
)

# pillow-heif supplies the HEIC/HEIF codec (common for iPhone photos). It is a
# core dependency now, but registration must never take the whole app down: if
# the codec cannot load, those uploads are rejected with unsupported_format.
try:  # pragma: no cover - exercised only by a broken pillow-heif install
    import pillow_heif  # type: ignore[import-not-found]

    pillow_heif.register_heif_opener()
except Exception as exc:  # noqa: BLE001 - a bad codec must never be fatal
    logger.warning(
        "pillow-heif is unavailable (%s: %s); HEIC/HEIF uploads will be rejected",
        type(exc).__name__,
        exc,
    )


class PreprocessError(ValueError):
    """Raised when an upload cannot be turned into a model-ready canvas.

    ``code`` matches one of the protocol error codes (``invalid_image``,
    ``unsupported_format``, ``image_too_large``, ``internal``).
    """

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


@dataclass(frozen=True)
class PreviewImage:
    """A browser-safe thumbnail of an upload, plus its original geometry.

    ``png`` is PNG bytes no larger than :data:`PREVIEW_MAX_EDGE` on the long
    edge. It keeps an alpha channel when the source had one, so a transparent
    upload renders transparently in the browser instead of on a flat colour.
    ``width``/``height`` are the full-resolution, EXIF-corrected dimensions of
    the source (before the thumbnail).
    """

    png: bytes
    width: int
    height: int
    alpha: bool


def _too_large(width: int, height: int) -> PreprocessError:
    return PreprocessError(
        "image_too_large",
        f"image is too large: {width}x{height} exceeds the {MAX_IMAGE_PIXELS:,}-pixel limit",
    )


def _has_transparency(img: Image.Image) -> bool:
    """True when the image carries an alpha channel or a ``transparency`` key.

    Palette images (``P``) report transparency through ``img.info`` rather than
    through their mode, so checking the mode alone is not enough.
    """
    if img.mode in ("RGBA", "LA", "PA", "RGBa", "La"):
        return True
    return "transparency" in img.info


def _flatten_on_white(img: Image.Image) -> Image.Image:
    """Composite any transparency over solid white and return an RGB image."""
    rgba = img.convert("RGBA")
    background = Image.new("RGBA", rgba.size, (255, 255, 255, 255))
    background.alpha_composite(rgba)
    return background.convert("RGB")


def preprocess_image(data: bytes) -> PreparedImage:
    """Normalise arbitrary image bytes into the 2048x2048 RGB model canvas.

    Raises :class:`PreprocessError` with a protocol error code. The caller
    enforces the raw upload byte cap before calling this function.
    """
    if not data:
        raise PreprocessError("invalid_image", "empty image data")

    try:
        with Image.open(io.BytesIO(data)) as opened:
            fmt = (opened.format or "").upper()
            if fmt not in SUPPORTED_FORMATS:
                raise PreprocessError(
                    "unsupported_format",
                    f"unsupported image format: {fmt or 'unknown'}",
                )

            original_width, original_height = opened.size
            if original_width <= 0 or original_height <= 0:
                raise PreprocessError("invalid_image", "image has no usable dimensions")
            if original_width * original_height > MAX_IMAGE_PIXELS:
                raise _too_large(original_width, original_height)

            # Force decoding while the context manager can still clean up.
            opened.load()
            img = ImageOps.exif_transpose(opened)
            if img is None:  # pragma: no cover - Pillow always returns an image
                img = opened
            if img.width * img.height > MAX_IMAGE_PIXELS:
                raise _too_large(img.width, img.height)

            if _has_transparency(img):
                rgb = _flatten_on_white(img)
            else:
                rgb = img.convert("RGB")

        canvas = ImageOps.pad(
            rgb,
            TARGET_SIZE,
            method=Image.Resampling.BICUBIC,
            color=PAD_COLOR,
        )
        if canvas.mode != "RGB":  # pragma: no cover - convert above guarantees RGB
            canvas = canvas.convert("RGB")

        buffer = io.BytesIO()
        canvas.save(buffer, format="PNG")
        png = buffer.getvalue()
        digest = hashlib.sha256(png).hexdigest()
        return PreparedImage(
            png=png,
            sha256=digest,
            width=canvas.width,
            height=canvas.height,
            original_width=original_width,
            original_height=original_height,
        )
    except PreprocessError:
        raise
    except Image.DecompressionBombError as exc:
        raise PreprocessError("image_too_large", f"image is too large: {exc}") from exc
    except UnidentifiedImageError as exc:
        raise PreprocessError("invalid_image", "could not identify image format") from exc
    except (OSError, ValueError) as exc:
        # Pillow raises OSError for truncated/corrupt data and ValueError for a
        # few malformed headers; both are a bad upload rather than a bug.
        raise PreprocessError("invalid_image", f"could not decode image: {exc}") from exc
    except Exception as exc:  # noqa: BLE001 - convert unexpected failures to a code
        logger.exception("unexpected error while preprocessing an image")
        raise PreprocessError("internal", f"image preprocessing failed: {exc}") from exc


def _decode_failure(exc: Exception) -> PreprocessError:
    """Map a Pillow decode failure onto the protocol error codes."""
    if isinstance(exc, Image.DecompressionBombError):
        return PreprocessError("image_too_large", f"image is too large: {exc}")
    if isinstance(exc, UnidentifiedImageError):
        return PreprocessError("invalid_image", "could not identify image format")
    if isinstance(exc, (OSError, ValueError)):
        # Pillow raises OSError for truncated/corrupt data and ValueError for a
        # few malformed headers; both are a bad upload rather than a bug.
        return PreprocessError("invalid_image", f"could not decode image: {exc}")
    logger.exception("unexpected error while previewing an image")
    return PreprocessError("internal", f"image preprocessing failed: {exc}")


def preview_image(data: bytes) -> PreviewImage:
    """Decode an upload into a small, EXIF-corrected browser preview.

    This is the ``/api/preview`` counterpart of :func:`preprocess_image`: it
    validates the same formats and pixel budget but does no model work, adds no
    letterbox padding, and never writes the 2048 canvas. The source's alpha
    channel (or palette transparency) is preserved so transparent pixels stay
    transparent in the returned PNG.

    Raises :class:`PreprocessError` with a protocol error code. The caller
    enforces the raw upload byte cap before calling this function.
    """
    if not data:
        raise PreprocessError("invalid_image", "empty image data")

    try:
        with Image.open(io.BytesIO(data)) as opened:
            fmt = (opened.format or "").upper()
            if fmt not in SUPPORTED_FORMATS:
                raise PreprocessError(
                    "unsupported_format",
                    f"unsupported image format: {fmt or 'unknown'}",
                )

            width, height = opened.size
            if width <= 0 or height <= 0:
                raise PreprocessError("invalid_image", "image has no usable dimensions")
            if width * height > MAX_IMAGE_PIXELS:
                raise _too_large(width, height)

            # Force decoding while the context manager can still clean up.
            opened.load()
            img = ImageOps.exif_transpose(opened)
            if img is None:  # pragma: no cover - Pillow always returns an image
                img = opened

            # The preview mirrors what the browser shows: the EXIF-transposed
            # orientation, at full resolution, with alpha kept rather than
            # flattened onto white (the model canvas still flattens later).
            width, height = img.size
            if width * height > MAX_IMAGE_PIXELS:
                raise _too_large(width, height)
            alpha = _has_transparency(img)
            preview = img.convert("RGBA" if alpha else "RGB")
    except PreprocessError:
        raise
    except Exception as exc:  # noqa: BLE001 - convert failures to a protocol code
        raise _decode_failure(exc) from exc

    # thumbnail() only shrinks: a source already within the bound is returned
    # at its own size, and the aspect ratio is always preserved.
    preview.thumbnail((PREVIEW_MAX_EDGE, PREVIEW_MAX_EDGE), Image.Resampling.LANCZOS)
    buffer = io.BytesIO()
    preview.save(buffer, format="PNG")
    return PreviewImage(
        png=buffer.getvalue(),
        width=width,
        height=height,
        alpha=alpha,
    )
