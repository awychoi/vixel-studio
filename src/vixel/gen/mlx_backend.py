"""MLX backend for Baidu Unlimited-SVG.

Nothing here imports ``mlx`` or ``mlx_vlm`` at module import time: the studio
must boot (and demo mode must work) on a machine where MLX is absent or the
checkpoint is not downloaded. Loading happens lazily in :meth:`MLXBackend.load`.

The checkpoint ships ``unlimited_svg_mlx.py``, a proven runner for this exact
8-bit affine checkpoint. We follow that path rather than ``mlx_vlm``'s generic
``stream_generate``:

1. Patch DeepSeek-OCR SAM attention to build its relative-position bias a few
   rows at a time; the stock layer materialises heads x 16384 x 16384 bias at
   2048 px and OOMs.
2. Cast the SAM encoder, vision encoder and projector to float32.
3. Prefill exactly as the runner does::

       inputs = processor(text="<image> SVG:", images=[pil_image],
                          inference_mode=False, image_size=2048,
                          base_size=2048, cropping=False)
       pixels = mx.array(np.asarray(pil_image, np.float32) / 127.5 - 1.0)
       pixels = pixels.transpose(2, 0, 1)[None]
       embeds = model.get_input_embeddings(
           inputs["input_ids"],
           [inputs["images"][0], pixels],
           inputs["images_spatial_crop"],
           inputs["images_seq_mask"],
       ).inputs_embeds
       cache = [KVCache() for _ in model.language_model.layers]
       logits = model.language_model(
           inputs["input_ids"], inputs_embeds=embeds, cache=cache
       ).logits[:, -1]

4. Decode greedily (``temperature == 0``) or with categorical sampling, EOS 1,
   emitting text deltas through an incremental detokeniser.

The prefill embeddings are optionally cached under
``cache_dir/<checkpoint>/<sha256>.safetensors`` (per model, so switching checkpoints
can never reuse another model's embeddings).
so a repeat of the same image skips the 3-4 s vision encode. Set
``VIXEL_VISION_CACHE=0`` to disable.
"""

from __future__ import annotations

import codecs
import io
import logging
import os
import threading
from collections.abc import Iterator
from pathlib import Path
from typing import Any

from .base import BackendUnavailable, GenChunk, GenerationParams, PreparedImage

logger = logging.getLogger(__name__)

SIZE = 2048
PROMPT = "<image> SVG:"
EOS_ID = 1
SAM_ROWS = 8
EXPECTED_VISION_TOKENS = 1024
FETCH_COMMAND = "uv run vixel fetch-model"
CACHE_ENV = "VIXEL_VISION_CACHE"

_stock_sam_attention: Any | None = None
_sam_patch_lock = threading.Lock()

_LAYOUT_HINT = (
    "the installed mlx-vlm does not match the Unlimited-SVG checkpoint; "
    "use mlx-vlm 0.8.x or re-run the vendored checkpoint runner"
)


# --------------------------------------------------------------------------
# Incremental detokenisation
# --------------------------------------------------------------------------


def _build_byte_decoder() -> dict[str, int]:
    """The GPT-2 byte-level alphabet, as used by ``tokenizers.ByteLevel``.

    Byte values that are printable ASCII map to themselves; the rest map into
    the U+0100..U+0185 private range so every byte has a printable character.
    """
    char_to_bytes: dict[str, int] = {}
    limits = [0, ord("!"), ord("~") + 1, ord("¡"), ord("¬") + 1, ord("®"), ord("ÿ") + 1]
    n = 0
    for index, (start, stop) in enumerate(zip(limits, limits[1:], strict=False)):
        if index % 2 == 0:
            for value in range(start, stop):
                char_to_bytes[chr(2**8 + n)] = value
                n += 1
        else:
            for value in range(start, stop):
                char_to_bytes[chr(value)] = value
    return char_to_bytes


_BYTE_DECODER = _build_byte_decoder()
# id(tokenizer) -> (tokenizer, byte table). The strong reference keeps the id
# from being reused while the entry exists; the table is built once per tokenizer
# (~130 ms for the 128k-entry checkpoint vocab) instead of once per job.
_BYTE_TOKEN_TABLES: dict[int, tuple[Any, list[bytes | None]]] = {}


def clear_byte_token_cache() -> None:
    """Drop cached tokenizer tables (call when a model is switched away)."""
    _BYTE_TOKEN_TABLES.clear()


def _byte_level_token_table(tokenizer: Any) -> list[bytes | None] | None:
    """Return ``id -> token bytes`` for a plain byte-level tokenizer, else None.

    Only a direct ``ByteLevel`` decoder is accepted. SentencePiece and
    composite decoders need their own normalisation rules, so they keep using
    the window decoder below.
    """
    # Cache hit first: ``tokenizer.vocab`` rebuilds a 128k-entry dict and cost
    # ~40 ms per job even when the table was already built.
    key = id(tokenizer)
    cached = _BYTE_TOKEN_TABLES.get(key)
    if cached is not None and cached[0] is tokenizer:
        return cached[1]

    backend = getattr(tokenizer, "backend_tokenizer", None)
    if backend is None:
        backend = getattr(tokenizer, "_tokenizer", None)
    decoder = getattr(backend, "decoder", None)
    if decoder is None or type(decoder).__name__ != "ByteLevel":
        return None
    if getattr(tokenizer, "clean_up_tokenization_spaces", False):
        # HF's decode() would post-process spaces; a raw byte concatenation
        # would then no longer match it.
        return None
    vocab = getattr(tokenizer, "vocab", None)
    convert = getattr(tokenizer, "convert_ids_to_tokens", None)
    if not isinstance(vocab, dict) or not callable(convert):
        return None

    try:
        max_id = max((int(value) for value in vocab.values()), default=-1)
    except (TypeError, ValueError):
        return None
    if max_id < 0:
        return None

    table: list[bytes | None] = [None] * (max_id + 1)
    for token, raw_id in vocab.items():
        try:
            token_id = int(raw_id)
        except (TypeError, ValueError):
            continue
        if not 0 <= token_id <= max_id:
            continue
        value = token
        try:
            converted = convert(token_id)
        except Exception:  # noqa: BLE001 - fall back to the vocab spelling
            converted = None
        if isinstance(converted, str) and converted:
            value = converted
        if not isinstance(value, str):
            continue
        if all(char in _BYTE_DECODER for char in value):
            table[token_id] = bytes(_BYTE_DECODER[char] for char in value)
        else:
            # Added/special tokens are emitted literally by ByteLevel.
            try:
                table[token_id] = value.encode("utf-8")
            except UnicodeEncodeError:  # pragma: no cover - defensive
                table[token_id] = None

    _BYTE_TOKEN_TABLES[key] = (tokenizer, table)
    return table


class IncrementalDetokenizer:
    """Detokenise a growing token stream without re-decoding the whole prefix.

    Byte-level BPE tokenizers (including the Unlimited-SVG/DeepSeek tokenizer)
    are handled by decoding each token to bytes and feeding an incremental
    UTF-8 decoder. That is exact: the concatenated deltas equal
    ``tokenizer.decode(all_ids)`` even when a multi-byte character is split
    across several tokens (a naive window decode emits U+FFFD or duplicates
    text there).

    Other tokenizers fall back to decoding a bounded window of recent ids and
    emitting only the new suffix. ``window`` only affects that fallback.
    """

    def __init__(self, tokenizer: Any, window: int = 32) -> None:
        self._tokenizer = tokenizer
        self._window = max(2, int(window))
        self._ids: list[int] = []
        self._emitted = ""
        self._byte_table = _byte_level_token_table(tokenizer)
        self._utf8: Any = (
            codecs.getincrementaldecoder("utf-8")("replace")
            if self._byte_table is not None
            else None
        )
        self._finished = False

    @property
    def text(self) -> str:
        return self._emitted

    @property
    def byte_level(self) -> bool:
        """True when the exact byte-level path is in use."""
        return self._byte_table is not None

    def push(self, token_id: int) -> str:
        token_id = int(token_id)

        if self._byte_table is not None:
            if self._finished or not 0 <= token_id < len(self._byte_table):
                return ""
            token_bytes = self._byte_table[token_id]
            if not token_bytes:
                return ""
            text = self._utf8.decode(token_bytes, final=False)
            self._emitted += text
            return text

        # Decode the token ids that will still be in the window after the push
        # (dropping the oldest one if the window is full). That text is exactly
        # the prefix of the fresh window decode, even when consecutive tokens
        # decode to identical text.
        previous_ids = self._ids[-self._window :]
        if len(previous_ids) == self._window:
            prefix_ids = previous_ids[1:]
        else:
            prefix_ids = previous_ids
        prefix = self._decode(prefix_ids) if prefix_ids else ""

        self._ids.append(token_id)
        tail = self._decode(self._ids[-self._window :])
        if tail.startswith(prefix):
            delta = tail[len(prefix) :]
        else:
            # Tokenizers with sequence-boundary normalisation can re-render the
            # retained prefix; fall back to the overlap with emitted text.
            delta = self._overlap_delta(tail)
        self._emitted += delta
        return delta

    def finish(self) -> str:
        """Flush any incomplete trailing bytes (byte-level path only)."""
        if self._byte_table is None or self._finished:
            return ""
        self._finished = True
        text = self._utf8.decode(b"", final=True)
        self._emitted += text
        return text

    def _decode(self, ids: list[int]) -> str:
        text = self._tokenizer.decode(ids)
        return text if isinstance(text, str) else str(text)

    def _overlap_delta(self, tail: str) -> str:
        if not tail:
            return ""
        if not self._emitted:
            return tail
        # The common case is that the window grew by one token, so the first
        # candidate overlaps almost completely and the loop exits immediately.
        limit = min(len(tail), len(self._emitted))
        for size in range(limit, 0, -1):
            if self._emitted.endswith(tail[:size]):
                return tail[size:]
        return tail


# --------------------------------------------------------------------------
# SAM attention patch (vendored from the checkpoint's unlimited_svg_mlx.py)
# --------------------------------------------------------------------------


def _patch_sam_attention(sam: Any) -> None:
    """Install the chunked SAM attention once per process.

    Adapted from ``models/Unlimited-SVG-8bit/unlimited_svg_mlx.py`` (the
    runner shipped with Baidu's Unlimited-SVG MLX checkpoint). The stock layer
    builds heads x N x N relative-position bias values at once (N = 16,384 at
    2048 px), which needs several GB; this version computes the same result
    eight query rows at a time.
    """
    global _stock_sam_attention

    with _sam_patch_lock:
        attention = getattr(sam, "Attention", None)
        if attention is None:
            raise BackendUnavailable(f"mlx-vlm is missing deepseekocr SAM support; {_LAYOUT_HINT}")
        if getattr(attention, "_vixel_patched", False):
            return
        _stock_sam_attention = attention.__call__

        def sam_global_attention(self, x):
            import mlx.core as mx

            batch, height, width, _ = x.shape
            num_tokens = height * width
            if not self.use_rel_pos or num_tokens <= 4096:
                return _stock_sam_attention(self, x)

            heads = self.num_heads
            qkv = self.qkv(x).reshape(batch, num_tokens, 3, heads, -1).transpose(
                2, 0, 3, 1, 4
            )
            q, k, v = qkv[0], qkv[1], qkv[2]
            dim = q.shape[-1]
            rel_h = sam.get_rel_pos(height, height, self.rel_pos_h)
            rel_w = sam.get_rel_pos(width, width, self.rel_pos_w)
            grid = q.reshape(batch, heads, height, width, dim)
            out = []
            for top in range(0, height, SAM_ROWS):
                rows = grid[:, :, top : top + SAM_ROWS]
                n = rows.shape[2]
                bias_h = mx.einsum("bnhwc,hkc->bnhwk", rows, rel_h[top : top + n])
                bias_w = mx.einsum("bnhwc,wkc->bnhwk", rows, rel_w)
                bias = (bias_h[..., :, None] + bias_w[..., None, :]).reshape(
                    batch, heads, n * width, num_tokens
                )
                part = mx.fast.scaled_dot_product_attention(
                    rows.reshape(batch, heads, n * width, dim),
                    k,
                    v,
                    scale=self.scale,
                    mask=bias.astype(q.dtype),
                )
                mx.eval(part)
                out.append(part)
            y = mx.concatenate(out, axis=2)
            y = y.reshape(batch, heads, height, width, dim).transpose(0, 2, 3, 1, 4)
            y = y.reshape(batch, height, width, -1)
            return self.proj(y)

        attention.__call__ = sam_global_attention
        attention._vixel_patched = True
        logger.debug("patched DeepSeek-OCR SAM attention with the chunked implementation")


# --------------------------------------------------------------------------
# Backend
# --------------------------------------------------------------------------


class MLXBackend:
    """Lazy wrapper around an MLX Unlimited-SVG checkpoint."""

    id = "mlx"

    def __init__(self, model_dir: Path, cache_dir: Path) -> None:
        self.model_dir = Path(model_dir)
        self.cache_dir = Path(cache_dir)
        self._model: Any | None = None
        self._processor: Any | None = None
        self._config: Any | None = None
        self._model_path: Path | None = None
        self._loaded = False
        self._error: str | None = None
        self._meta_path: Path | None = None
        self._meta: dict[str, Any] = {}
        self.last_vision_tokens: int | None = None
        self.last_prompt_tokens: int | None = None
        self.warning: str | None = None

    # ---------------------------------------------------------------- loading

    def _resolve_checkpoint(self) -> Path:
        """Find a converted checkpoint (exact directory or first child)."""
        root = self.model_dir
        if root.is_dir():
            if (root / "config.json").is_file() and any(root.glob("*.safetensors")):
                return root
            for child in sorted(root.iterdir()):
                if not child.is_dir():
                    continue
                if (child / "config.json").is_file() and any(child.glob("*.safetensors")):
                    return child
        raise BackendUnavailable(
            f"no MLX checkpoint found under {root} "
            f"(expected a directory with config.json and *.safetensors); "
            f"download the model with `{FETCH_COMMAND}`"
        )

    def load(self) -> None:
        """Resolve, validate, patch and load the checkpoint."""
        if self._loaded and self.ready():
            return
        path = self._resolve_checkpoint()
        try:
            import mlx.core as mx
            import mlx_vlm
            from mlx.utils import tree_map
            from mlx_vlm.models.cache import KVCache
            from mlx_vlm.models.deepseekocr import sam

            loaded = mlx_vlm.load(str(path))
            if isinstance(loaded, tuple) and len(loaded) >= 2:
                model, processor = loaded[0], loaded[1]
                config = loaded[2] if len(loaded) > 2 else getattr(model, "config", None)
            else:
                model = loaded
                processor = getattr(loaded, "processor", None)
                config = getattr(model, "config", None)

            if processor is None or not hasattr(processor, "tokenizer"):
                raise BackendUnavailable(f"mlx_vlm.load() returned no processor/tokenizer; {_LAYOUT_HINT}")
            for name in (
                "sam_model",
                "vision_model",
                "projector",
                "language_model",
                "get_input_embeddings",
            ):
                if not hasattr(model, name):
                    raise BackendUnavailable(
                        f"checkpoint is missing model.{name}; {_LAYOUT_HINT}"
                    )
            if not hasattr(model.language_model, "layers"):
                raise BackendUnavailable(
                    f"checkpoint language_model has no .layers; {_LAYOUT_HINT}"
                )

            _patch_sam_attention(sam)
            # The runner runs the vision stack in float32; the quantized
            # language model stays as converted.
            for name in ("sam_model", "vision_model", "projector"):
                part = getattr(model, name)
                part.update(tree_map(lambda p: p.astype(mx.float32), part.parameters()))

            if config is None:
                try:
                    from mlx_vlm.utils import load_config

                    config = load_config(str(path))
                except Exception:  # noqa: BLE001 - config is informational only
                    logger.debug("could not load model config from %s", path, exc_info=True)
                    config = {}

            self._model = model
            self._processor = processor
            self._config = config
            self._model_path = path
            self._kv_cache_cls = KVCache
            self._loaded = True
            self._error = None
            logger.info("loaded MLX model from %s", path)
        except BackendUnavailable:
            raise
        except Exception as exc:  # noqa: BLE001 - translate every load failure
            self._error = f"{type(exc).__name__}: {exc}" if str(exc) else type(exc).__name__
            self._loaded = False
            self._model = None
            self._processor = None
            raise BackendUnavailable(
                f"could not load MLX model from {path}: {self._error}"
            ) from exc

    # ----------------------------------------------------------------- status

    def ready(self) -> bool:
        return self._loaded and self._model is not None and self._processor is not None

    def _describe_path(self) -> Path:
        """The checkpoint directory this backend is showing in metadata.

        Before ``load()`` this resolves the same way :meth:`_resolve_checkpoint`
        does (the directory itself, else the first valid child) so health shows
        a real model name/path instead of the container ``models/`` directory.
        """
        if self._model_path is not None:
            return self._model_path
        root = self.model_dir

        def looks_like_checkpoint(path: Path) -> bool:
            try:
                return (path / "config.json").is_file() and any(
                    weight.is_file() for weight in path.glob("*.safetensors")
                )
            except OSError:
                return False

        try:
            if looks_like_checkpoint(root):
                return root
            if root.is_dir():
                for child in sorted(root.iterdir()):
                    if not child.is_symlink() and looks_like_checkpoint(child):
                        return child
        except OSError:
            pass
        return root

    def _checkpoint_metadata(self, path: Path) -> dict[str, Any]:
        if self._meta_path == path:
            return self._meta
        metadata: dict[str, Any] = {"dtype": None, "bits": None, "group_size": None}
        try:
            from ..models import read_checkpoint_metadata

            metadata.update(read_checkpoint_metadata(path))
        except Exception:  # noqa: BLE001 - metadata is descriptive only
            logger.debug("could not read checkpoint metadata from %s", path, exc_info=True)
        self._meta_path = path
        self._meta = metadata
        return metadata

    def describe(self) -> dict:
        path = self._describe_path()
        metadata = self._checkpoint_metadata(path)
        data: dict[str, Any] = {
            "id": self.id,
            "name": path.name,
            "model": path.name,
            "path": str(path),
            "loaded": self.ready(),
            "embedding_cache": self._cache_enabled(),
            "dtype": metadata.get("dtype"),
            "bits": metadata.get("bits"),
        }
        if metadata.get("group_size") is not None:
            data["group_size"] = metadata["group_size"]
        if self.last_vision_tokens is not None:
            data["vision_tokens"] = self.last_vision_tokens
        if self.warning:
            data["warning"] = self.warning
        if self._error:
            data["error"] = self._error
        return data

    # ------------------------------------------------------------- generation

    def generate(
        self,
        image: PreparedImage | None,
        params: GenerationParams,
        cancel: threading.Event,
    ) -> Iterator[GenChunk]:
        if image is None:
            raise BackendUnavailable("this backend requires an image")
        if not self.ready():
            detail = f": {self._error}" if self._error else ""
            raise BackendUnavailable(f"MLX model is not loaded{detail}")
        if cancel.is_set():
            return

        try:
            import mlx.core as mx
            import numpy as np
        except Exception as exc:  # noqa: BLE001 - package missing despite load()
            raise BackendUnavailable(f"mlx/numpy import failed: {exc}") from exc

        if params.seed is not None:
            # mlx.random.seed() rejects negative integers; the HTTP edge accepts
            # any int, so fold the seed into the unsigned 32-bit space.
            try:
                mx.random.seed(int(params.seed) & 0xFFFFFFFF)
            except Exception:  # noqa: BLE001 - seeding is best effort
                logger.debug("could not seed mlx random generator", exc_info=True)

        kv_cache: list[Any] | None = None
        logits: Any | None = None
        embeds: Any | None = None
        try:
            embeds, input_ids, vision_tokens, cache_hit = self._prepare_inputs(image, mx, np)
            prompt_tokens = self._sequence_length(input_ids)
            self._record_vision(vision_tokens, prompt_tokens)
            if cancel.is_set():
                return

            # The expensive vision encode ends here. The zero-token marker lets
            # the worker attribute the time before it to `encoding` and the
            # language-model prefill that follows to `prefill`.
            diagnostic: dict[str, Any] = {
                "phase": "prefill",
                "prompt_tokens": prompt_tokens,
                "vision_tokens": vision_tokens,
                "cache_hit": cache_hit,
            }
            if self.warning:
                diagnostic["warnings"] = [self.warning]
            yield GenChunk(text="", tokens=0, meta=diagnostic)
            if cancel.is_set():
                return

            try:
                kv_cache = [self._kv_cache_cls() for _ in self._model.language_model.layers]
                logits = self._model.language_model(
                    input_ids, inputs_embeds=embeds, cache=kv_cache
                ).logits[:, -1]
            except (AttributeError, TypeError) as exc:
                raise BackendUnavailable(
                    f"checkpoint prefill failed ({type(exc).__name__}: {exc}); {_LAYOUT_HINT}"
                ) from exc

            detokenizer = IncrementalDetokenizer(self._processor.tokenizer)
            first = True
            for _ in range(max(0, int(params.max_tokens))):
                if cancel.is_set():
                    return
                try:
                    if params.temperature > 0:
                        token = mx.random.categorical(
                            logits.astype(mx.float32) / float(params.temperature)
                        )
                    else:
                        token = mx.argmax(logits, axis=-1)
                    mx.eval(token)
                    token_id = int(token.item())
                except Exception as exc:  # noqa: BLE001 - surface a useful message
                    raise RuntimeError(f"MLX sampling failed: {exc}") from exc
                if token_id == EOS_ID:
                    break

                delta = detokenizer.push(token_id)
                yield GenChunk(text=delta, tokens=1, first=first)
                first = False
                if cancel.is_set():
                    return
                try:
                    logits = self._model.language_model(token[None], cache=kv_cache).logits[:, -1]
                except (AttributeError, TypeError) as exc:
                    raise BackendUnavailable(
                        f"checkpoint decode failed ({type(exc).__name__}: {exc}); {_LAYOUT_HINT}"
                    ) from exc

            # Flush a trailing incomplete UTF-8 sequence so the concatenated
            # deltas always equal tokenizer.decode(ids). This is not a token.
            tail = detokenizer.finish()
            if tail:
                yield GenChunk(text=tail, tokens=0)
        finally:
            # Drop the KV cache (which can be several GB) before returning to
            # the worker, whether we finished, cancelled or raised.
            kv_cache = None
            logits = None
            embeds = None
            try:
                mx.clear_cache()
            except Exception:  # noqa: BLE001 - cleanup must not mask errors
                logger.debug("mx.clear_cache() failed", exc_info=True)

    # -------------------------------------------------------------- prefill

    def _prepare_inputs(
        self,
        image: PreparedImage,
        mx: Any,
        np: Any,
    ) -> tuple[Any, Any, int | None, bool]:
        """Return (inputs_embeds, input_ids, vision_tokens, cache_hit)."""
        cache_slug = (self._model_path or self.model_dir).name
        cache_path = self.cache_dir / cache_slug / f"{image.sha256}.safetensors"
        if self._cache_enabled():
            hit = self._load_cached_embeddings(cache_path, mx, np)
            if hit is not None:
                embeds, input_ids, _mask, cached_vision = hit
                # Do not infer the count from the mask on a cache hit: the mask
                # covers row/view separators too (1057 vs 1024), which would
                # emit a bogus "expected 1024" warning. Unknown stays unknown.
                vision_tokens = cached_vision
                logger.debug("vision embedding cache hit for %s", image.sha256)
                return embeds, input_ids, vision_tokens, True
            logger.debug("vision embedding cache miss for %s", image.sha256)

        pil_image = self._pil_image(image)
        try:
            inputs = self._processor(
                text=PROMPT,
                images=[pil_image],
                inference_mode=False,
                image_size=SIZE,
                base_size=SIZE,
                cropping=False,
            )
        except TypeError as exc:
            raise BackendUnavailable(
                f"processor call rejected the checkpoint arguments: {exc}; {_LAYOUT_HINT}"
            ) from exc
        except Exception as exc:  # noqa: BLE001
            raise BackendUnavailable(f"image preprocessing failed: {exc}") from exc

        try:
            pixels = mx.array(np.asarray(pil_image, dtype=np.float32) / 127.5 - 1.0)
            pixels = pixels.transpose(2, 0, 1)[None]
            input_ids = inputs["input_ids"]
            mask = inputs["images_seq_mask"]
            embeds = self._model.get_input_embeddings(
                input_ids,
                [inputs["images"][0], pixels],
                inputs["images_spatial_crop"],
                mask,
            ).inputs_embeds
            mx.eval(embeds)
        except KeyError as exc:
            raise BackendUnavailable(
                f"processor output is missing {exc}; {_LAYOUT_HINT}"
            ) from exc
        except AttributeError as exc:
            raise BackendUnavailable(
                f"vision embedding failed (missing attribute: {exc}); {_LAYOUT_HINT}"
            ) from exc

        vision_tokens = self._vision_tokens(inputs, mask, np)
        if self._cache_enabled():
            self._save_cached_embeddings(
                cache_path, embeds, input_ids, mask, vision_tokens, mx
            )
        return embeds, input_ids, vision_tokens, False

    def _pil_image(self, image: PreparedImage) -> Any:
        """Open the *exact* prepared canvas the processor/cache key describe."""
        from PIL import Image

        with Image.open(io.BytesIO(image.png)) as opened:
            opened.load()
            return opened.convert("RGB")

    @staticmethod
    def _sequence_length(input_ids: Any) -> int:
        try:
            return int(input_ids.shape[-1])
        except Exception:  # noqa: BLE001 - token count is descriptive only
            return 0

    @staticmethod
    def _vision_tokens(inputs: Any, mask: Any, np: Any) -> int | None:
        """Return visual feature tokens, excluding row/view separators.

        DeepSeek-OCR marks ``images_seq_mask`` for the separators as well, so a
        2048 px image has 1024 visual tokens but 1057 masked positions
        (32*32 patches + 32 row separators + 1 view separator). The processor
        reports the real count in ``num_image_tokens``; prefer it and keep the
        mask sum only as a fallback.
        """
        raw: Any = None
        try:
            raw = inputs["num_image_tokens"]
        except (KeyError, TypeError, IndexError):
            raw = None
        if isinstance(raw, (int, float)):
            return int(raw)
        if isinstance(raw, (list, tuple)):
            try:
                return sum(int(value) for value in raw)
            except (TypeError, ValueError):
                pass
        if raw is not None and np is not None:
            try:
                return int(np.asarray(raw).sum())
            except Exception:  # noqa: BLE001 - warning is best effort
                pass
        if np is None:
            return None
        try:
            return int(np.asarray(mask).sum())
        except Exception:  # noqa: BLE001 - warning is best effort
            return None

    def _record_vision(self, vision_tokens: int | None, prompt_tokens: int) -> None:
        self.last_vision_tokens = vision_tokens
        self.last_prompt_tokens = prompt_tokens or None
        if vision_tokens is not None:
            if vision_tokens != EXPECTED_VISION_TOKENS:
                self.warning = (
                    f"vision prefix encoded {vision_tokens} tokens; expected "
                    f"{EXPECTED_VISION_TOKENS}"
                )
            else:
                self.warning = None
        elif prompt_tokens and prompt_tokens < 1000:
            self.warning = (
                f"prompt has only {prompt_tokens} tokens; expected a "
                f"{EXPECTED_VISION_TOKENS}-token vision prefix"
            )
        else:
            self.warning = None

    # -------------------------------------------------------------- cache

    @staticmethod
    def _cache_enabled() -> bool:
        return os.environ.get(CACHE_ENV, "1").strip().lower() not in {
            "0",
            "false",
            "no",
            "off",
        }

    def _load_cached_embeddings(
        self, path: Path, mx: Any, np: Any
    ) -> tuple[Any, Any, Any, int | None] | None:
        if not path.is_file():
            return None
        try:
            data = mx.load(str(path))
            embeds = data["inputs_embeds"]
            input_ids = data["input_ids"]
            mask = data["image_seq_mask"]
            if int(embeds.ndim) != 3 or int(input_ids.ndim) != 2:
                raise ValueError("unexpected cache tensor rank")
            if int(mask.ndim) != 2:
                raise ValueError("unexpected cache mask rank")
            if int(embeds.shape[0]) != 1 or int(input_ids.shape[0]) != 1:
                raise ValueError("unexpected cache batch size")
            if int(embeds.shape[2]) <= 0:
                raise ValueError("cache embeddings have no hidden dimension")
            if int(embeds.shape[1]) != int(input_ids.shape[1]):
                raise ValueError("cache embedding/token length mismatch")
            if int(mask.shape[-1]) != int(input_ids.shape[1]):
                raise ValueError("cache mask/token length mismatch")
            cached_vision: int | None = None
            if "num_image_tokens" in data:
                try:
                    count = int(np.asarray(data["num_image_tokens"]).sum())
                except Exception:  # noqa: BLE001 - older cache format
                    count = -1
                # -1 records "unknown"; older caches stored 0 for it.
                cached_vision = count if count > 0 else None
            return embeds, input_ids, mask, cached_vision
        except Exception:  # noqa: BLE001 - a corrupt cache is simply a miss
            logger.debug("ignoring invalid embedding cache %s", path, exc_info=True)
            return None

    def _save_cached_embeddings(
        self,
        path: Path,
        embeds: Any,
        input_ids: Any,
        mask: Any,
        vision_tokens: int | None,
        mx: Any,
    ) -> None:
        save = getattr(mx, "save_safetensors", None)
        if save is None:
            logger.debug("mlx.core.save_safetensors is unavailable; not caching embeddings")
            return
        # mx.save_safetensors appends ".safetensors" when the filename does not
        # already end with it, so the temp file must carry the real extension
        # before it is atomically renamed into place.
        tmp = path.with_name(f"{path.stem}.tmp.safetensors")
        # Keep the exact dtype the prefill used. Coercing to bf16 here would
        # make a cache hit subtly different from a cache miss for models whose
        # vision features are float32, and greedy token ids could diverge.
        token_count = -1 if vision_tokens is None else int(vision_tokens)
        try:
            self.cache_dir.mkdir(parents=True, exist_ok=True)
            save(
                str(tmp),
                {
                    "inputs_embeds": mx.array(embeds),
                    "input_ids": mx.array(input_ids).astype(mx.int32),
                    "image_seq_mask": mx.array(mask).astype(mx.int32),
                    "num_image_tokens": mx.array([token_count], dtype=mx.int32),
                },
            )
            tmp.replace(path)
            logger.debug("cached vision embeddings at %s", path)
        except Exception:  # noqa: BLE001 - caching must never break generation
            logger.debug("could not write embedding cache %s", path, exc_info=True)
            try:
                tmp.unlink(missing_ok=True)
            except OSError:
                pass
