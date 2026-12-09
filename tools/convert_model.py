#!/usr/bin/env python3
"""One-time self-conversion of baidu/Unlimited-SVG to an MLX checkpoint.

Why this exists: Unlimited-SVG ships as a PyTorch/Transformers checkpoint whose
``config.json`` does not advertise a ``model_type`` that ``mlx_vlm`` knows how to
build. The community workaround is a config patch:

    "model_type": ...  ->  "model_type": "deepseekocr"

The processor metadata needs the same treatment. ``mlx_vlm`` resolves the
processor from ``config.json``'s ``architectures``/``auto_map``; leaving
``UnlimitedSVGForCausalLM`` + the custom ``auto_map`` there makes conversion save
``UnlimitedSVGProcessor`` in the sidecars, and a later ``mlx_vlm.load`` (which
only knows ``DeepseekOCRProcessor``) fails with "Unrecognized processing class".
The tool therefore also:

* sets top-level ``architectures`` to ``["DeepseekOCRForCausalLM"]`` and drops
  ``auto_map`` (mirroring the known-good community checkpoint);
* forces ``processor_class`` in both ``tokenizer_config.json`` and
  ``processor_config.json`` to ``DeepseekOCRProcessor``;
* keeps the Unlimited-SVG 2048/no-crop preprocessing values in
  ``processor_config.json`` so switching to the base processor class does not
  silently fall back to 640/1024/cropping.

All patches happen on a *copy* of the upstream snapshot (leaving the original and
the Hugging Face cache untouched); the diff is printed, then ``mlx_vlm.convert``
runs.

    # 8-bit (default, smaller, faster to load)
    .venv/bin/python tools/convert_model.py

    # bf16 (larger, closest to upstream; --bf16 is an alias)
    .venv/bin/python tools/convert_model.py --dtype bfloat16

    # fp16 (experimental) / fp32 (diagnostics only)
    .venv/bin/python tools/convert_model.py --dtype float16
    .venv/bin/python tools/convert_model.py --dtype float32

Requires the ``mlx`` extra: ``uv sync --extra dev --extra mlx`` (Apple Silicon).
Nothing is downloaded or imported from the network at module import time and
``--dry-run`` performs no network or disk writes.
"""

from __future__ import annotations

import argparse
import difflib
import hashlib
import importlib.metadata
import importlib.util
import json
import os
import re
import shlex
import shutil
import subprocess
import sys
from datetime import UTC, datetime
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[1]

UPSTREAM_REPO = "baidu/Unlimited-SVG"
UPSTREAM_LICENSE = "MIT"
UPSTREAM_RELEASE = "2026-12-01"
PATCHED_MODEL_TYPE = "deepseekocr"
PATCHED_ARCHITECTURES = ["DeepseekOCRForCausalLM"]
PATCHED_PROCESSOR_CLASS = "DeepseekOCRProcessor"
# DeepseekOCRProcessor's class defaults are 1024/640/cropping=True (its
# DeepSeek-OCR training shape). Unlimited-SVG uses one uncropped 2048 canvas, so
# keep those overrides in the processor config when we switch classes.
UNLIMITED_SVG_PREPROCESSING = {"base_size": 2048, "image_size": 2048, "cropping": False}
REQUIRED_SIDECARS = ("tokenizer.json", "tokenizer_config.json", "processor_config.json")

DEFAULT_OUT_8BIT = "models/Unlimited-SVG-8bit"
DEFAULT_OUT_BF16 = "models/Unlimited-SVG-bf16"
DEFAULT_OUT_FP16 = "models/Unlimited-SVG-fp16"
DEFAULT_OUT_FP32 = "models/Unlimited-SVG-fp32"
DEFAULT_WORK_DIR = "models/_convert"
DEFAULT_MANIFEST = "models/manifest.json"
MODEL_MARKER = ".vixel-model.json"

# ``None`` means the default 8-bit quantized path; the others are passed
# straight through to mlx_vlm.convert --dtype.
CONVERSION_DTYPES = ("bfloat16", "float16", "float32")
DEFAULT_OUT_BY_DTYPE: dict[str | None, str] = {
    None: DEFAULT_OUT_8BIT,
    "bfloat16": DEFAULT_OUT_BF16,
    "float16": DEFAULT_OUT_FP16,
    "float32": DEFAULT_OUT_FP32,
}
QUANTIZATION_8BIT = {"mode": "affine", "bits": 8, "group_size": 64}

ALLOW_PATTERNS = ["*.json", "*.safetensors", "*.model", "*.txt", "*.py"]
IGNORE_COPY = shutil.ignore_patterns(".cache", ".git", "__pycache__")

MLX_INSTALL_HINT = (
    "This step needs the MLX extra (Apple Silicon macOS):\n"
    "  uv sync --extra dev --extra mlx\n"
    "The conversion runs in this Python environment, so mlx_vlm must be importable here."
)
HUB_INSTALL_HINT = (
    "This step needs huggingface_hub:\n"
    "  uv sync --extra tooling\n"
    "or:  uv pip install 'huggingface_hub>=0.30'"
)


class ConvertError(RuntimeError):
    """A user-actionable failure (bad config, missing deps, output collision)."""


class AlreadyPatchedError(ConvertError):
    """The upstream config already declares the patched model type."""


def human_bytes(size: float) -> str:
    value = float(size)
    for unit in ("B", "KiB", "MiB", "GiB", "TiB"):
        if abs(value) < 1024.0 or unit == "TiB":
            if unit == "B":
                return f"{int(value)} B"
            return f"{value:.1f} {unit}"
        value /= 1024.0
    return f"{value:.1f} TiB"  # pragma: no cover - unreachable


def resolve_path(raw: str) -> Path:
    path = Path(raw).expanduser()
    if not path.is_absolute():
        path = REPO_ROOT / path
    return path.resolve()


def sha256_file(path: Path, *, chunk_size: int = 8 * 1024 * 1024) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as fh:
        while True:
            block = fh.read(chunk_size)
            if not block:
                break
            digest.update(block)
    return digest.hexdigest()


def package_version(name: str) -> str | None:
    try:
        return importlib.metadata.version(name)
    except importlib.metadata.PackageNotFoundError:
        return None


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description=(
            "Convert baidu/Unlimited-SVG to MLX once: download, patch config.json "
            "(model_type -> deepseekocr), run mlx_vlm.convert, verify, and record a manifest."
        ),
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog=(
            "Requires the mlx extra: uv sync --extra dev --extra mlx (Apple Silicon).\n"
            "\n"
            "Examples:\n"
            "  .venv/bin/python tools/convert_model.py --dry-run\n"
            "  .venv/bin/python tools/convert_model.py                        # 8-bit\n"
            "  .venv/bin/python tools/convert_model.py --bf16                 # bf16 alias\n"
            "  .venv/bin/python tools/convert_model.py --dtype float16        # experimental\n"
            "  .venv/bin/python tools/convert_model.py --dtype bfloat16 \\\n"
            "      --out models/Unlimited-SVG-bf16 --revision <commit>\n"
            "\n"
            "Output defaults: 8-bit -> models/Unlimited-SVG-8bit, bfloat16 ->\n"
            "models/Unlimited-SVG-bf16, float16 -> models/Unlimited-SVG-fp16, float32 ->\n"
            "models/Unlimited-SVG-fp32.\n"
            "\n"
            "The upstream snapshot is copied to <work-dir>/patched; the copy is what gets\n"
            "patched, so the Hugging Face cache and the snapshot itself stay pristine.\n"
            "The conversion manifest defaults to models/manifest.json and is gitignored;\n"
            "the checked-in manifest.json at the repo root is the public metadata record.\n"
        ),
    )
    parser.add_argument(
        "--repo",
        default=UPSTREAM_REPO,
        help=f"Upstream HF repo (default: {UPSTREAM_REPO}).",
    )
    parser.add_argument(
        "--revision",
        default=None,
        help="Upstream revision/commit to convert (default: the repo's default branch).",
    )
    parser.add_argument(
        "--out",
        default=None,
        help=(
            "MLX output directory (default: "
            f"{DEFAULT_OUT_8BIT}, {DEFAULT_OUT_BF16} for bfloat16, "
            f"{DEFAULT_OUT_FP16} for float16, {DEFAULT_OUT_FP32} for float32)."
        ),
    )
    parser.add_argument(
        "--work-dir",
        default=DEFAULT_WORK_DIR,
        help=f"Download/copy workspace (default: {DEFAULT_WORK_DIR}).",
    )
    parser.add_argument(
        "--manifest",
        default=DEFAULT_MANIFEST,
        help=f"Conversion manifest to write (default: {DEFAULT_MANIFEST}).",
    )
    parser.add_argument(
        "--dtype",
        choices=CONVERSION_DTYPES,
        default=None,
        help=(
            "Save unquantized weights in this dtype. Omit it for the default 8-bit "
            "quantized path (--quantize --q-bits 8 --q-group-size 64)."
        ),
    )
    parser.add_argument(
        "--bf16",
        action="store_true",
        help="Alias for --dtype bfloat16 (larger than 8-bit, closest to upstream).",
    )
    parser.add_argument(
        "--overwrite",
        action="store_true",
        help="Replace an existing non-empty --out directory.",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Print every command and path; do not download, copy, convert, or write.",
    )
    return parser


def resolve_dtype(args: argparse.Namespace, parser: argparse.ArgumentParser) -> str | None:
    """Resolve the ``--bf16`` alias against ``--dtype`` (None means 8-bit).

    ``--bf16 --dtype bfloat16`` is redundant but consistent, so it is accepted;
    any other combination is a user error and gets argparse's exit code 2.
    """
    if not args.bf16:
        return args.dtype
    if args.dtype not in (None, "bfloat16"):
        parser.error(
            "--bf16 is an alias for --dtype bfloat16; "
            f"do not combine it with --dtype {args.dtype}"
        )
    return "bfloat16"


def default_out(dtype: str | None) -> str:
    """Default output directory for a resolved dtype (None = 8-bit)."""
    return DEFAULT_OUT_BY_DTYPE[dtype]


def print_plan(args: argparse.Namespace, out: Path, work_dir: Path, manifest: Path) -> None:
    patched = work_dir / "patched"
    dtype = args.dtype
    cmd = build_convert_command(patched, out, dtype=dtype)
    weights = "8-bit quantized (group size 64)" if dtype is None else dtype
    print("convert_model plan (dry run, no files written):")
    print(f"  upstream repo : {args.repo}")
    print(f"  revision      : {args.revision or '<default branch>'}")
    print(f"  work dir      : {work_dir}")
    print(f"  snapshot      : {work_dir / 'upstream'}")
    print(f"  patched copy  : {patched}")
    print(f"  output        : {out}")
    print(f"  dtype         : {weights}")
    print(f"  quantization  : {'affine, 8-bit, group size 64' if dtype is None else 'none'}")
    print(f"  manifest      : {manifest}")
    print()
    print("Steps:")
    print("  1. huggingface_hub.snapshot_download(... allow_patterns=" + ", ".join(ALLOW_PATTERNS) + ")")
    print(f"  2. copy the snapshot to {patched} (skips .cache)")
    print(
        '  3. back up config.json -> config.orig.json and patch '
        'model_type -> "deepseekocr", architectures -> ["DeepseekOCRForCausalLM"], '
        "drop auto_map"
    )
    print(
        '  4. patch tokenizer_config.json + processor_config.json '
        'processor_class -> "DeepseekOCRProcessor" (keeping 2048/no-crop preprocessing) '
        "and print the config diff"
    )
    print("  5. run:")
    print("       " + shlex.join(cmd))
    print(
        "  6. verify config.json, tokenizer/processor sidecars, and safetensors; "
        "sha256 the largest weight; write the manifest"
    )
    print()
    print("Requires the mlx extra: uv sync --extra dev --extra mlx")
    print("Next after a real run: uv run vixel serve")


def build_convert_command(patched: Path, out: Path, *, dtype: str | None) -> list[str]:
    # Prefer the console script installed next to this interpreter; fall back to
    # the module entry point used by older/newer mlx-vlm releases.
    console_script = Path(sys.executable).with_name("mlx_vlm.convert")
    if console_script.is_file() and os.access(console_script, os.X_OK):
        base = [str(console_script)]
    else:
        base = [sys.executable, "-m", "mlx_vlm.convert"]
    cmd = [*base, "--hf-path", str(patched), "--mlx-path", str(out)]
    if dtype is None:
        cmd += ["--quantize", "--q-bits", "8", "--q-group-size", "64"]
    else:
        cmd += ["--dtype", dtype]
    return cmd


def copy_snapshot(snapshot: Path, patched: Path) -> None:
    if patched.exists():
        print(f"Replacing previous working copy: {patched}")
        shutil.rmtree(patched)
    print(f"Copying snapshot -> {patched} (this can take a while for bf16 weights)")
    try:
        shutil.copytree(snapshot, patched, ignore=IGNORE_COPY)
    except OSError as exc:
        raise ConvertError(f"could not copy the snapshot to {patched}: {exc}") from exc


def patch_config(patched: Path) -> tuple[str, object]:
    """Patch model_type in a copied config.json.

    Returns ``(unified_diff, original_model_type)``.
    """
    config_path = patched / "config.json"
    if not config_path.is_file():
        raise ConvertError(f"config.json is missing from the snapshot copy: {patched}")
    original_text = config_path.read_text(encoding="utf-8")
    try:
        config = json.loads(original_text)
    except json.JSONDecodeError as exc:
        raise ConvertError(f"upstream config.json is not valid JSON: {exc}") from exc
    if not isinstance(config, dict):
        raise ConvertError("upstream config.json is not a JSON object")

    current = config.get("model_type")
    if current == PATCHED_MODEL_TYPE:
        raise AlreadyPatchedError(
            f'config.json already declares model_type="{PATCHED_MODEL_TYPE}"; '
            "refusing to patch it twice. Use the upstream repo as-is, or delete "
            f"{patched} to start from a fresh copy."
        )

    # Keep the backup outside the copied tree: mlx_vlm.convert copies every
    # *.json sidecar into the output directory, and a stale config sidecar
    # there would be confusing.
    backup = patched.parent / "config.orig.json"

    # Replace just the model_type value when possible so the printed diff is the
    # one-line change a reviewer wants to see (re-serialising the whole config
    # would bury it in whitespace noise).
    pattern = re.compile(r'("model_type"\s*:\s*")[^"]*(")')
    matches = list(pattern.finditer(original_text))
    if len(matches) == 1:
        match = matches[0]
        patched_text = (
            original_text[: match.start()]
            + match.group(1)
            + PATCHED_MODEL_TYPE
            + match.group(2)
            + original_text[match.end() :]
        )
    else:
        # Nested configs (text_config/vision_config) may carry their own
        # "model_type". Only the top-level key is ours to patch; fall back to a
        # JSON round-trip and keep the nested values intact.
        config["model_type"] = PATCHED_MODEL_TYPE
        patched_text = json.dumps(config, indent=2, ensure_ascii=False) + "\n"
        if matches:
            print(
                'note: found multiple "model_type" keys (nested configs); '
                "patched only the top-level key and rewrote the file."
            )
        else:
            print('note: config.json had no "model_type" key; inserted it and rewrote the file.')

    try:
        check = json.loads(patched_text)
    except json.JSONDecodeError as exc:  # defensive: regex replacement should stay valid JSON
        raise ConvertError(f"patched config.json failed to parse: {exc}") from exc
    if check.get("model_type") != PATCHED_MODEL_TYPE:
        raise ConvertError("internal error: patched config.json does not have the expected model_type")

    shutil.copy2(config_path, backup)
    config_path.write_text(patched_text, encoding="utf-8")

    diff_lines = difflib.unified_diff(
        original_text.splitlines(keepends=True),
        patched_text.splitlines(keepends=True),
        fromfile="config.json (upstream)",
        tofile="config.json (patched)",
    )
    diff = "".join(diff_lines)
    print(f'Patched model_type: {current!r} -> "{PATCHED_MODEL_TYPE}"')
    print(f"Original backed up to: {backup}")
    print("config.json diff:")
    print(diff.rstrip() if diff else "(no textual change)")
    return diff, current


def _load_json_object(path: Path) -> dict:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except OSError as exc:
        raise ConvertError(f"could not read {path}: {exc}") from exc
    except json.JSONDecodeError as exc:
        raise ConvertError(f"{path.name} is not valid JSON: {exc}") from exc
    if not isinstance(data, dict):
        raise ConvertError(f"{path.name} is not a JSON object")
    return data


def _write_json_object(path: Path, data: dict) -> None:
    try:
        path.write_text(json.dumps(data, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    except OSError as exc:
        raise ConvertError(f"could not write {path}: {exc}") from exc


def patch_processor_metadata(patched: Path) -> dict:
    """Patch the metadata mlx-vlm uses to pick the processor and preprocessing.

    ``mlx_vlm`` resolves the processor class from ``config.json``'s
    ``architectures``/``auto_map``. The upstream values select
    ``UnlimitedSVGProcessor``, which the app's ``mlx_vlm.load`` does not know;
    mirror the community checkpoint instead. Returns a JSON-serialisable record
    of what changed for the conversion manifest.
    """
    record: dict[str, object] = {}

    # 1. config.json: architectures + auto_map.
    config_path = patched / "config.json"
    config = _load_json_object(config_path)
    original_architectures = config.get("architectures")
    config_changed = False
    if original_architectures != PATCHED_ARCHITECTURES:
        config["architectures"] = list(PATCHED_ARCHITECTURES)
        config_changed = True
        print(
            f"Patched architectures: {original_architectures!r} -> {PATCHED_ARCHITECTURES!r}"
        )
    auto_map = config.pop("auto_map", None)
    if auto_map is not None:
        config_changed = True
        print("Dropped top-level auto_map (custom UnlimitedSVG code is not loadable by mlx-vlm).")
    if config_changed:
        _write_json_object(config_path, config)
    record["architectures"] = {
        "from": original_architectures,
        "to": list(PATCHED_ARCHITECTURES),
    }
    record["auto_map_dropped"] = auto_map is not None

    # 2. tokenizer_config.json: processor_class. ProcessorMixin.save_pretrained
    #    copies the loaded processor's class name here during conversion, so
    #    this keeps the copy consistent even if the converter preserves it.
    tokenizer_config_path = patched / "tokenizer_config.json"
    if not tokenizer_config_path.is_file():
        print(
            "warning: tokenizer_config.json is missing from the snapshot copy; "
            "the converter should generate it, and verification will require it."
        )
        record["tokenizer_config_processor_class"] = {
            "from": None,
            "to": PATCHED_PROCESSOR_CLASS,
            "patched": False,
        }
    else:
        tokenizer_config = _load_json_object(tokenizer_config_path)
        previous = tokenizer_config.get("processor_class")
        if previous != PATCHED_PROCESSOR_CLASS:
            tokenizer_config["processor_class"] = PATCHED_PROCESSOR_CLASS
            _write_json_object(tokenizer_config_path, tokenizer_config)
            print(
                "Patched tokenizer_config.json processor_class: "
                f'{previous!r} -> "{PATCHED_PROCESSOR_CLASS}"'
            )
        record["tokenizer_config_processor_class"] = {
            "from": previous,
            "to": PATCHED_PROCESSOR_CLASS,
            "patched": previous != PATCHED_PROCESSOR_CLASS,
        }

    # 3. processor_config.json: processor_class + Unlimited-SVG preprocessing.
    #    DeepseekOCRProcessor defaults to 1024/640/cropping=True, so dropping
    #    UnlimitedSVGProcessor without carrying these values would silently
    #    change the canvas the vision encoder sees.
    processor_config_path = patched / "processor_config.json"
    if not processor_config_path.is_file():
        print(
            "warning: processor_config.json is missing from the snapshot copy; "
            "the converter should generate it, and verification will require it."
        )
        record["processor_config"] = {
            "processor_class": {"from": None, "to": PATCHED_PROCESSOR_CLASS},
            "preprocessing": dict(UNLIMITED_SVG_PREPROCESSING),
            "patched": False,
        }
    else:
        processor_config = _load_json_object(processor_config_path)
        previous_class = processor_config.get("processor_class")
        changed = []
        if previous_class != PATCHED_PROCESSOR_CLASS:
            processor_config["processor_class"] = PATCHED_PROCESSOR_CLASS
            changed.append(f"processor_class {previous_class!r} -> {PATCHED_PROCESSOR_CLASS!r}")
        for key, value in UNLIMITED_SVG_PREPROCESSING.items():
            previous = processor_config.get(key)
            if previous != value:
                processor_config[key] = value
                changed.append(f"{key} {previous!r} -> {value!r}")
        if changed:
            _write_json_object(processor_config_path, processor_config)
            print("Patched processor_config.json: " + "; ".join(changed))
        record["processor_config"] = {
            "processor_class": {
                "from": previous_class,
                "to": PATCHED_PROCESSOR_CLASS,
            },
            "preprocessing": dict(UNLIMITED_SVG_PREPROCESSING),
            "patched": bool(changed),
        }

    return record


def verify_output(out: Path) -> tuple[dict, list[Path], Path]:
    config_path = out / "config.json"
    if not config_path.is_file():
        raise ConvertError(f"conversion finished but {config_path} is missing")
    config = _load_json_object(config_path)

    missing = [name for name in REQUIRED_SIDECARS if not (out / name).is_file()]
    if missing:
        raise ConvertError(
            "conversion finished but required tokenizer/processor file(s) are missing: "
            + ", ".join(missing)
        )

    tokenizer_config = _load_json_object(out / "tokenizer_config.json")
    processor_config = _load_json_object(out / "processor_config.json")

    if config.get("architectures") != PATCHED_ARCHITECTURES:
        raise ConvertError(
            "converted config.json architectures must be "
            f"{PATCHED_ARCHITECTURES!r} for mlx-vlm, got {config.get('architectures')!r}"
        )
    if "auto_map" in config:
        raise ConvertError(
            "converted config.json still has a top-level auto_map; mlx-vlm resolves it to "
            "custom UnlimitedSVG code instead of DeepseekOCR"
        )
    for name, sidecar in (
        ("tokenizer_config.json", tokenizer_config),
        ("processor_config.json", processor_config),
    ):
        if sidecar.get("processor_class") != PATCHED_PROCESSOR_CLASS:
            raise ConvertError(
                f"converted {name} processor_class must be {PATCHED_PROCESSOR_CLASS!r}, "
                f"got {sidecar.get('processor_class')!r}; mlx_vlm.load will reject it"
            )
    for key, expected in UNLIMITED_SVG_PREPROCESSING.items():
        if processor_config.get(key) != expected:
            raise ConvertError(
                f"converted processor_config.json {key} must be {expected!r} "
                f"(Unlimited-SVG's 2048/no-crop canvas), got {processor_config.get(key)!r}"
            )

    weights = sorted(out.rglob("*.safetensors"), key=lambda p: p.stat().st_size, reverse=True)
    weights = [p for p in weights if p.is_file()]
    if not weights:
        raise ConvertError(f"conversion finished but no *.safetensors weights exist under {out}")
    return config, weights, weights[0]


def write_manifest(
    *,
    manifest_path: Path,
    out: Path,
    work_dir: Path,
    args: argparse.Namespace,
    config: dict,
    original_model_type: object,
    processor_patch: dict,
    weights: list[Path],
    largest: Path,
    largest_sha256: str,
    command: list[str],
) -> None:
    relative_out = out.relative_to(REPO_ROOT) if out.is_relative_to(REPO_ROOT) else out
    relative_work = work_dir.relative_to(REPO_ROOT) if work_dir.is_relative_to(REPO_ROOT) else work_dir
    files: dict[str, dict[str, object]] = {}
    for path in sorted(weights):
        rel = str(path.relative_to(out))
        files[rel] = {
            "bytes": path.stat().st_size,
            "sha256": largest_sha256 if path == largest else None,
        }
    config_rel = "config.json"
    if (out / config_rel).is_file():
        files[config_rel] = {"bytes": (out / config_rel).stat().st_size, "sha256": None}

    dtype = args.dtype
    quantization = dict(QUANTIZATION_8BIT) if dtype is None else None
    # 8-bit weights still compute in the checkpoint dtype (bf16); the explicit
    # dtype modes cast the weights themselves.
    compute_dtype = dtype or config.get("dtype") or config.get("torch_dtype") or "bfloat16"

    record = {
        "schema": 1,
        "generated_by": "tools/convert_model.py",
        "generated_at": datetime.now(UTC).isoformat(timespec="seconds"),
        "upstream": {
            "repo": args.repo,
            "license": UPSTREAM_LICENSE,
            "release": UPSTREAM_RELEASE,
            "commit": args.revision,
            "note": (
                "Self-converted from the upstream PyTorch checkpoint. The config model_type "
                f'patch to "{PATCHED_MODEL_TYPE}", the architectures/auto_map replacement, and '
                f"the {PATCHED_PROCESSOR_CLASS} processor metadata are compatibility bets; "
                "verify the conversion with tools/parity.py before trusting it."
            ),
        },
        "model": {
            "repo": args.repo,
            "path": str(relative_out),
            "revision": args.revision,
            "dtype": dtype or compute_dtype,
            "compute_dtype": compute_dtype,
            "quantization": quantization,
            "bits": None if dtype is not None else 8,
            "params": None,
            "vision_tokens": 1024,
            "canvas": 2048,
            "prompt": "<image> SVG:",
        },
        "runtime": {
            "python": f"{sys.version_info.major}.{sys.version_info.minor}.{sys.version_info.micro}",
            "mlx_vlm": package_version("mlx-vlm"),
            "mlx": package_version("mlx"),
        },
        "conversion": {
            "command": shlex.join(command),
            "work_dir": str(relative_work),
            "patched_copy": str(relative_work / "patched"),
            "dtype": dtype,
            "quantization": quantization,
            "quantize": dtype is None,
            "q_bits": None if dtype is not None else 8,
            "q_group_size": None if dtype is not None else 64,
            "model_type_patch": {"from": original_model_type, "to": PATCHED_MODEL_TYPE},
            "processor_patch": processor_patch,
            "config_backup": str(relative_work / "config.orig.json"),
        },
        "files": files,
        "checksums": {
            "algorithm": "sha256",
            "largest_safetensors": str(largest.relative_to(out)),
            "largest_safetensors_sha256": largest_sha256,
        },
    }
    manifest_path.parent.mkdir(parents=True, exist_ok=True)
    tmp = manifest_path.with_suffix(manifest_path.suffix + ".tmp")
    tmp.write_text(json.dumps(record, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    os.replace(tmp, manifest_path)


def write_model_marker(
    out: Path,
    *,
    upstream: str,
    revision: str | None,
    dtype: str | None,
) -> Path:
    """Write ``<out>/.vixel-model.json`` to mark this directory as self-converted.

    The app uses the marker's existence for ``source: "converted"``; the other
    fields make the directory self-describing when the manifest is elsewhere.
    """
    marker = out / MODEL_MARKER
    record = {
        "source": "converted",
        "upstream": upstream,
        "revision": revision,
        # 8-bit weights still compute in bf16; the model page derives the
        # quantization from config.json, as it does for community builds.
        "dtype": dtype or "bfloat16",
        "created": datetime.now(UTC).isoformat(timespec="seconds"),
        "converter": "tools/convert_model.py",
    }
    tmp = marker.with_name(marker.name + ".tmp")
    tmp.write_text(json.dumps(record, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    os.replace(tmp, marker)
    return marker


def progress_phase(phase: str) -> None:
    """Emit a flushed, machine-readable phase line for the in-app converter log."""
    print(f"[vixel] phase={phase}", flush=True)


def main(argv: list[str] | None = None) -> int:
    # The in-app converter streams our stdout to a terminal pane, so make every
    # line available promptly even when stdout is a pipe rather than a TTY.
    if hasattr(sys.stdout, "reconfigure"):
        try:
            sys.stdout.reconfigure(line_buffering=True)
        except (OSError, ValueError):  # pragma: no cover - exotic stdout wrappers
            pass

    parser = build_parser()
    args = parser.parse_args(argv)
    args.dtype = resolve_dtype(args, parser)

    out = resolve_path(args.out or default_out(args.dtype))
    work_dir = resolve_path(args.work_dir)
    manifest_path = resolve_path(args.manifest)

    if args.dry_run:
        print_plan(args, out, work_dir, manifest_path)
        return 0

    if importlib.util.find_spec("huggingface_hub") is None:
        print("error: huggingface_hub is not installed.", file=sys.stderr)
        print(HUB_INSTALL_HINT, file=sys.stderr)
        return 1
    if importlib.util.find_spec("mlx_vlm") is None:
        print("error: mlx_vlm is not installed.", file=sys.stderr)
        print(MLX_INSTALL_HINT, file=sys.stderr)
        return 1
    if sys.platform != "darwin":
        print("error: MLX requires macOS on Apple Silicon.", file=sys.stderr)
        return 1

    if out.exists() and any(out.iterdir()):
        if not args.overwrite:
            print(f"error: output directory is not empty: {out}", file=sys.stderr)
            print("Pass --overwrite to replace it, or choose another --out.", file=sys.stderr)
            return 1
        print(f"Removing existing output directory: {out}")
        shutil.rmtree(out)
    out.mkdir(parents=True, exist_ok=True)

    snapshot_dir = work_dir / "upstream"
    patched_dir = work_dir / "patched"
    work_dir.mkdir(parents=True, exist_ok=True)

    from huggingface_hub import snapshot_download  # lazy, after --help/--dry-run

    progress_phase("download")
    print(f"[1/6] Downloading {args.repo} ({args.revision or 'default branch'}) -> {snapshot_dir}")
    try:
        snapshot_download(
            repo_id=args.repo,
            revision=args.revision,
            local_dir=str(snapshot_dir),
            allow_patterns=ALLOW_PATTERNS,
        )
    except Exception as exc:
        print(f"error: download failed: {type(exc).__name__}: {exc}", file=sys.stderr)
        print("Check the repo id/revision, access, and network.", file=sys.stderr)
        return 1
    if not (snapshot_dir / "config.json").is_file():
        print(f"error: {snapshot_dir / 'config.json'} is missing after download.", file=sys.stderr)
        return 1

    # The app's phase stepper has four phases; the copy is part of preparing
    # the patched snapshot, so it belongs to "patch".
    progress_phase("patch")
    print("[2/6] Copying the snapshot to a working directory")
    try:
        copy_snapshot(snapshot_dir, patched_dir)
    except ConvertError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1

    print("[3/6] Patching config.json and processor metadata")
    try:
        _diff, original_model_type = patch_config(patched_dir)
        processor_patch = patch_processor_metadata(patched_dir)
    except AlreadyPatchedError as exc:
        print(f"error: {exc}", file=sys.stderr)
        # The copy is useless now; leave it for inspection but be explicit.
        return 1
    except ConvertError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1

    cmd = build_convert_command(patched_dir, out, dtype=args.dtype)
    progress_phase("convert")
    print("[4/6] Running the converter")
    print("      " + shlex.join(cmd))
    completed = subprocess.run(cmd, cwd=str(REPO_ROOT), check=False)
    if completed.returncode != 0:
        hint = (
            "If the converter module is missing, try the newer CLI form:\n"
            f"  {sys.executable} -m mlx_vlm convert --hf-path {patched_dir} --mlx-path {out}"
        )
        print(
            f"error: mlx_vlm.convert failed with exit code {completed.returncode}.",
            file=sys.stderr,
        )
        print(hint, file=sys.stderr)
        return completed.returncode or 1

    progress_phase("verify")
    print("[5/6] Verifying the converted checkpoint")
    try:
        config, weights, largest = verify_output(out)
    except ConvertError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1
    largest_size = largest.stat().st_size
    print(
        f"      config.json : model_type={config.get('model_type', '<missing>')} "
        f"architectures={config.get('architectures')!r}"
    )
    print(
        "      sidecars    : "
        + ", ".join(REQUIRED_SIDECARS)
        + f" (processor_class={PATCHED_PROCESSOR_CLASS})"
    )
    print(f"      weights     : {len(weights)} safetensors file(s)")
    print(f"      largest     : {largest.name} ({human_bytes(largest_size)})")
    print("      sha256      : hashing the largest weight file (this can take a minute)")

    print("[6/6] Writing the conversion manifest")
    largest_sha256 = sha256_file(largest)
    try:
        write_manifest(
            manifest_path=manifest_path,
            out=out,
            work_dir=work_dir,
            args=args,
            config=config,
            original_model_type=original_model_type,
            processor_patch=processor_patch,
            weights=weights,
            largest=largest,
            largest_sha256=largest_sha256,
            command=cmd,
        )
    except OSError as exc:
        print(f"error: could not write manifest {manifest_path}: {exc}", file=sys.stderr)
        return 1

    try:
        marker = write_model_marker(
            out,
            upstream=args.repo,
            revision=args.revision,
            dtype=args.dtype,
        )
    except OSError as exc:
        print(f"error: could not write {out / MODEL_MARKER}: {exc}", file=sys.stderr)
        return 1

    print()
    print(f"Conversion complete: {out}")
    print(f"  weights sha256: {largest_sha256}")
    print(f"  manifest      : {manifest_path}")
    print(f"  source marker : {marker}")
    # The in-app converter parses these two lines (order matters: model first).
    print(f"[vixel] model={out}", flush=True)
    progress_phase("done")
    print()
    print("Next steps:")
    print(f"  VIXEL_MODEL_DIR={out} uv run vixel serve")
    print("  .venv/bin/python tools/parity.py --record   # after adding fixtures/parity/*.png")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
