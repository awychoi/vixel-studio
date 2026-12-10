"""Runtime settings. Everything is local-path based so the app can be moved as a folder."""

from __future__ import annotations

import os
from dataclasses import dataclass, field, replace
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
VERSION = "0.1.0"


def _env_path(name: str, default: Path) -> Path:
    raw = os.environ.get(name)
    return Path(raw).expanduser().resolve() if raw else default


def _env_int(name: str, default: int) -> int:
    try:
        return int(os.environ.get(name, default))
    except ValueError:
        return default


def _env_float(name: str, default: float) -> float:
    try:
        return float(os.environ.get(name, default))
    except ValueError:
        return default


@dataclass(frozen=True)
class Settings:
    root: Path = REPO_ROOT
    host: str = "127.0.0.1"
    port: int = 8765
    backend: str = "auto"  # auto | mlx | fake
    model_dir: Path = field(default_factory=lambda: REPO_ROOT / "models")
    library_dir: Path = field(default_factory=lambda: REPO_ROOT / "library")
    web_dir: Path = field(default_factory=lambda: REPO_ROOT / "web")
    fixtures_dir: Path = field(default_factory=lambda: REPO_ROOT / "fixtures")
    max_upload_mb: int = 30
    max_tokens: int = 20000
    demo_rate: float = 420.0
    demo_trace: str = "real-sunset.jsonl"
    # A real generation that degenerates into a repetition loop is retried once
    # at a higher temperature: greedy decoding on photos is the documented
    # failure mode, and the vision embedding is cached so the retry is decode-only.
    retry_loops: bool = True
    loop_retry_temperature: float = 0.6
    #: Stop growing one path/points value past this many coordinate sets.  A
    #: runaway attribute is bounded so it cannot monopolise a job.
    max_path_points: int = 1500

    @classmethod
    def from_env(cls) -> Settings:
        base = cls()
        return replace(
            base,
            host=os.environ.get("VIXEL_HOST", base.host),
            port=_env_int("VIXEL_PORT", base.port),
            backend=os.environ.get("VIXEL_BACKEND", base.backend).lower(),
            model_dir=_env_path("VIXEL_MODEL_DIR", base.model_dir),
            library_dir=_env_path("VIXEL_LIBRARY_DIR", base.library_dir),
            max_upload_mb=_env_int("VIXEL_MAX_UPLOAD_MB", base.max_upload_mb),
            demo_rate=_env_float("VIXEL_DEMO_RATE", base.demo_rate),
        )

    def with_overrides(self, **kw) -> Settings:
        return replace(self, **kw)

    def ensure_dirs(self) -> None:
        self.library_dir.mkdir(parents=True, exist_ok=True)
