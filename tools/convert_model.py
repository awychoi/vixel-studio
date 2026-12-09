#!/usr/bin/env python3
"""One-time self-conversion of baidu/Unlimited-SVG to an MLX checkpoint.

Why this exists: Unlimited-SVG ships as a PyTorch/Transformers checkpoint whose
``config.json`` does not advertise a ``model_type`` that ``mlx_vlm`` knows how to
build. The community workaround is a one-line config patch:

    "model_type": ...  ->  "model_type": "deepseekocr"

This tool performs that patch on a *copy* of the upstream snapshot (leaving the
original and the Hugging Face cache untouched), prints the diff, then invokes
``mlx_vlm.convert``.

    # 8-bit (default, smaller, faster to load)
    .venv/bin/python tools/convert_model.py

    # bf16 (larger, closest to upstream)
    .venv/bin/python tools/convert_model.py --bf16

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

DEFAULT_OUT_8BIT = "models/Unlimited-SVG-8bit"
DEFAULT_OUT_BF16 = "models/Unlimited-SVG-bf16"
DEFAULT_WORK_DIR = "models/_convert"
DEFAULT_MANIFEST = "models/manifest.json"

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
            "  .venv/bin/python tools/convert_model.py                  # 8-bit\n"
            "  .venv/bin/python tools/convert_model.py --bf16           # unquantized\n"
            "  .venv/bin/python tools/convert_model.py --bf16 \\\n"
            "      --out models/Unlimited-SVG-bf16 --revision <commit>\n"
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
            f"{DEFAULT_OUT_8BIT}, or {DEFAULT_OUT_BF16} with --bf16)."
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
        "--bf16",
        action="store_true",
        help="Keep bf16 weights instead of quantizing to 8 bits (larger, closer to upstream).",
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


def print_plan(args: argparse.Namespace, out: Path, work_dir: Path, manifest: Path) -> None:
    patched = work_dir / "patched"
    cmd = build_convert_command(patched, out, bf16=args.bf16)
    print("convert_model plan (dry run, no files written):")
    print(f"  upstream repo : {args.repo}")
    print(f"  revision      : {args.revision or '<default branch>'}")
    print(f"  work dir      : {work_dir}")
    print(f"  snapshot      : {work_dir / 'upstream'}")
    print(f"  patched copy  : {patched}")
    print(f"  output        : {out}")
    print(f"  weights       : {'bfloat16' if args.bf16 else '8-bit, group size 64'}")
    print(f"  manifest      : {manifest}")
    print()
    print("Steps:")
    print("  1. huggingface_hub.snapshot_download(... allow_patterns=" + ", ".join(ALLOW_PATTERNS) + ")")
    print(f"  2. copy the snapshot to {patched} (skips .cache)")
    print('  3. back up config.json -> config.orig.json and patch model_type -> "deepseekocr"')
    print("  4. print a unified diff of the config change")
    print("  5. run:")
    print("       " + shlex.join(cmd))
    print("  6. verify config.json + safetensors, sha256 the largest weight, write the manifest")
    print()
    print("Requires the mlx extra: uv sync --extra dev --extra mlx")
    print("Next after a real run: uv run vixel serve")


def build_convert_command(patched: Path, out: Path, *, bf16: bool) -> list[str]:
    # Prefer the console script installed next to this interpreter; fall back to
    # the module entry point used by older/newer mlx-vlm releases.
    console_script = Path(sys.executable).with_name("mlx_vlm.convert")
    if console_script.is_file() and os.access(console_script, os.X_OK):
        base = [str(console_script)]
    else:
        base = [sys.executable, "-m", "mlx_vlm.convert"]
    cmd = [*base, "--hf-path", str(patched), "--mlx-path", str(out)]
    if bf16:
        cmd += ["--dtype", "bfloat16"]
    else:
        cmd += ["--quantize", "--q-bits", "8", "--q-group-size", "64"]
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


def verify_output(out: Path) -> tuple[dict, list[Path], Path]:
    config_path = out / "config.json"
    if not config_path.is_file():
        raise ConvertError(f"conversion finished but {config_path} is missing")
    try:
        config = json.loads(config_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise ConvertError(f"converted config.json is unreadable: {exc}") from exc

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
                f'patch to "{PATCHED_MODEL_TYPE}" is a compatibility bet; verify the conversion '
                "with tools/parity.py before trusting it."
            ),
        },
        "model": {
            "repo": args.repo,
            "path": str(relative_out),
            "revision": args.revision,
            "dtype": "bfloat16" if args.bf16 else (config.get("dtype") or None),
            "bits": None if args.bf16 else 8,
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
            "quantize": not args.bf16,
            "q_bits": None if args.bf16 else 8,
            "q_group_size": None if args.bf16 else 64,
            "model_type_patch": {"from": original_model_type, "to": PATCHED_MODEL_TYPE},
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


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)

    out = resolve_path(args.out or (DEFAULT_OUT_BF16 if args.bf16 else DEFAULT_OUT_8BIT))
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

    print("[2/6] Copying the snapshot to a working directory")
    try:
        copy_snapshot(snapshot_dir, patched_dir)
    except ConvertError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1

    print("[3/6] Patching config.json")
    try:
        _diff, original_model_type = patch_config(patched_dir)
    except AlreadyPatchedError as exc:
        print(f"error: {exc}", file=sys.stderr)
        # The copy is useless now; leave it for inspection but be explicit.
        return 1
    except ConvertError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1

    cmd = build_convert_command(patched_dir, out, bf16=args.bf16)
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

    print("[5/6] Verifying the converted checkpoint")
    try:
        config, weights, largest = verify_output(out)
    except ConvertError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1
    largest_size = largest.stat().st_size
    print(f"      config.json : model_type={config.get('model_type', '<missing>')}")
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
            weights=weights,
            largest=largest,
            largest_sha256=largest_sha256,
            command=cmd,
        )
    except OSError as exc:
        print(f"error: could not write manifest {manifest_path}: {exc}", file=sys.stderr)
        return 1

    print()
    print(f"Conversion complete: {out}")
    print(f"  weights sha256: {largest_sha256}")
    print(f"  manifest      : {manifest_path}")
    print()
    print("Next steps:")
    print(f"  VIXEL_MODEL_DIR={out} uv run vixel serve")
    print("  .venv/bin/python tools/parity.py --record   # after adding fixtures/parity/*.png")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
