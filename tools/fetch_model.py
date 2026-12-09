#!/usr/bin/env python3
"""Fetch an MLX build of Unlimited-SVG from Hugging Face into ``models/``.

The studio loads a *local* MLX checkpoint. This script is the fast path: it
downloads a community-converted 8-bit build with ``huggingface_hub`` and checks
that the files the loader needs are present.

    .venv/bin/python tools/fetch_model.py
    .venv/bin/python tools/fetch_model.py --repo Xylolabs/Unlimited-SVG-MLX-8bit \
        --dir models/Unlimited-SVG-8bit --revision <commit>

For a reproducible, self-converted bf16 or 8-bit checkpoint use
``tools/convert_model.py`` instead.

No network access happens at import time and ``--dry-run`` does not import
``huggingface_hub`` at all, so the help text works in a core-only environment.
"""

from __future__ import annotations

import argparse
import importlib.util
import json
import sys
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[1]

DEFAULT_REPO = "Xylolabs/Unlimited-SVG-MLX-8bit"
DEFAULT_DIR = "models/Unlimited-SVG-8bit"

# Only the files an MLX VLM checkpoint needs. Keep this list in sync with the
# conversion output (config/tokenizer json, sharded safetensors, processor code).
ALLOW_PATTERNS = ["*.json", "*.safetensors", "*.model", "*.txt", "*.py"]

HUB_INSTALL_HINT = (
    "Install the tooling dependencies first:\n"
    "  uv sync --extra tooling\n"
    "or install just the download client:\n"
    "  uv pip install 'huggingface_hub>=0.30'"
)


class CheckpointError(RuntimeError):
    """The downloaded directory is not a usable MLX checkpoint."""


def human_bytes(size: float) -> str:
    """Format a byte count with binary units, e.g. ``3.7 GiB``."""
    value = float(size)
    for unit in ("B", "KiB", "MiB", "GiB", "TiB"):
        if abs(value) < 1024.0 or unit == "TiB":
            if unit == "B":
                return f"{int(value)} B"
            return f"{value:.1f} {unit}"
        value /= 1024.0
    return f"{value:.1f} TiB"  # pragma: no cover - unreachable


def resolve_path(raw: str) -> Path:
    """Resolve a CLI path against the repository root, not the caller's cwd."""
    path = Path(raw).expanduser()
    if not path.is_absolute():
        path = REPO_ROOT / path
    return path.resolve()


def _tree_files(root: Path) -> list[Path]:
    """Files that make up the checkpoint, skipping the Hub download cache."""
    files: list[Path] = []
    for path in root.rglob("*"):
        if not path.is_file():
            continue
        if ".cache" in path.parts:
            continue
        files.append(path)
    return files


def inspect_checkpoint(root: Path) -> tuple[dict, list[Path], int]:
    """Validate ``root`` and return ``(config, weight_files, total_bytes)``."""
    config_path = root / "config.json"
    if not config_path.is_file():
        raise CheckpointError(
            f"config.json is missing from {root}. "
            "The download may be incomplete; re-run this script."
        )
    try:
        config = json.loads(config_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise CheckpointError(f"config.json is not valid JSON: {exc}") from exc

    weights = sorted(root.rglob("*.safetensors"), key=lambda p: p.stat().st_size, reverse=True)
    weights = [p for p in weights if ".cache" not in p.parts and p.is_file()]
    if not weights:
        raise CheckpointError(
            f"No *.safetensors weights found under {root}. "
            "Check that --repo points at an MLX-format checkpoint, not the PyTorch upstream."
        )

    total = sum(path.stat().st_size for path in _tree_files(root))
    return config, weights, total


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description=(
            "Download an MLX Unlimited-SVG checkpoint from Hugging Face and verify it. "
            "Relative paths are resolved against the repository root."
        ),
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog=(
            "Examples:\n"
            "  .venv/bin/python tools/fetch_model.py --dry-run\n"
            "  .venv/bin/python tools/fetch_model.py\n"
            "  .venv/bin/python tools/fetch_model.py --repo Xylolabs/Unlimited-SVG-MLX-8bit \\\n"
            "      --dir models/Unlimited-SVG-8bit --revision <commit>\n"
            "\n"
            "Then start the studio:\n"
            "  uv run vixel serve\n"
        ),
    )
    parser.add_argument("--repo", default=DEFAULT_REPO, help=f"HF repo id (default: {DEFAULT_REPO}).")
    parser.add_argument(
        "--dir",
        default=DEFAULT_DIR,
        help=f"Destination directory, repo-relative unless absolute (default: {DEFAULT_DIR}).",
    )
    parser.add_argument(
        "--revision",
        default=None,
        help="Git revision, branch, or tag to download (default: the repo's default branch).",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Print the download and validation plan; do not touch the network or disk.",
    )
    return parser


def print_summary(root: Path, config: dict, weights: list[Path], total: int) -> None:
    model_type = config.get("model_type", "<missing>")
    print()
    print(f"Checkpoint ready: {root}")
    print(f"  total size : {human_bytes(total)}")
    print(f"  model_type : {model_type}")
    if config.get("dtype"):
        print(f"  dtype      : {config['dtype']}")
    if config.get("torch_dtype"):
        print(f"  torch dtype: {config['torch_dtype']}")
    quant = config.get("quantization")
    if isinstance(quant, dict):
        print(
            "  quantization: "
            f"{quant.get('bits', '?')} bits, group size {quant.get('group_size', '?')}"
        )
    print(f"  weights    : {len(weights)} file(s), largest {human_bytes(weights[0].stat().st_size)}")
    print()
    print("Next steps:")
    print("  uv run vixel serve")
    resolved = root.resolve()
    default_dir = (REPO_ROOT / DEFAULT_DIR).resolve()
    if resolved != default_dir:
        print(f"  VIXEL_MODEL_DIR={resolved} uv run vixel serve")
    print("  # then open http://127.0.0.1:8765")


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    dest = resolve_path(args.dir)
    revision = args.revision or "<default branch>"

    if args.dry_run:
        print("fetch_model plan (dry run, no files written):")
        print(f"  repo        : {args.repo}")
        print(f"  revision    : {revision}")
        print(f"  destination : {dest}")
        print("  patterns    : " + ", ".join(ALLOW_PATTERNS))
        print()
        print("Then validate:")
        print("  config.json exists and parses")
        print("  at least one *.safetensors weight file exists")
        print("  print total size, model_type, and the next command")
        print()
        print("Next steps:")
        print("  uv run vixel serve")
        return 0

    if importlib.util.find_spec("huggingface_hub") is None:
        print("error: huggingface_hub is not installed.", file=sys.stderr)
        print(HUB_INSTALL_HINT, file=sys.stderr)
        return 1

    from huggingface_hub import snapshot_download  # lazy: keeps --help/--dry-run offline

    print(f"Downloading {args.repo} ({revision}) -> {dest}")
    dest.mkdir(parents=True, exist_ok=True)
    try:
        snapshot_download(
            repo_id=args.repo,
            revision=args.revision,
            local_dir=str(dest),
            allow_patterns=ALLOW_PATTERNS,
        )
    except Exception as exc:  # Hugging Face raises a family of errors; keep the message short.
        print(f"error: download failed for {args.repo} ({revision}).", file=sys.stderr)
        print(f"  {type(exc).__name__}: {exc}", file=sys.stderr)
        print(
            "Check the repo id and --revision, that the repo is accessible, and your network.",
            file=sys.stderr,
        )
        return 1

    try:
        config, weights, total = inspect_checkpoint(dest)
    except CheckpointError as exc:
        print(f"error: invalid checkpoint: {exc}", file=sys.stderr)
        return 1

    print_summary(dest, config, weights, total)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
