"""Local model registry and in-app 16-bit conversion.

The registry is a read-mostly view over ``models/``: every direct child that
contains ``config.json`` and at least one ``*.safetensors`` file is a model.
Nothing here imports ``mlx``; the HTTP layer and the generation worker own the
GPU side.

``ConversionManager`` runs ``tools/convert_model.py`` as a subprocess and turns
its progress markers into the SSE event stream. Only one conversion may run at a
time. The runner thread is deliberately isolated from the ``vixel-generation``
thread: the converter is a separate process, so it never touches the loaded
checkpoint.
"""

from __future__ import annotations

import asyncio
import codecs
import json
import logging
import os
import re
import selectors
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
import uuid
from collections import deque
from collections.abc import Callable
from dataclasses import asdict, dataclass, field, replace
from pathlib import Path
from typing import Any

from .config import REPO_ROOT
from .events import make_event

logger = logging.getLogger(__name__)

ACTIVE_FILE = "active.json"
MANIFEST_FILE = "manifest.json"
WORK_DIR_NAME = "_convert"
HF_HOME_NAME = "_hf"

CONVERSION_DTYPES = ("bfloat16", "float16")
DEFAULT_MODEL_NAMES = {
    "bfloat16": "Unlimited-SVG-bf16",
    "float16": "Unlimited-SVG-fp16",
}

#: Emit at most one ``log`` event per interval (the contract asks for ~10/s).
LOG_INTERVAL = 0.1
#: Keep the log batch bounded even if the converter floods stdout.
LOG_BATCH_CHARS = 64 * 1024
TERMINATE_GRACE_SECONDS = 5.0
READ_CHUNK = 64 * 1024
ERROR_TAIL_LINES = 8
ERROR_MESSAGE_LIMIT = 500
MAX_MODEL_NAME = 128

_ACTIVE_TMP_PREFIX = ".active-"
_PHASE_RE = re.compile(r"^\[vixel\]\s+phase=([A-Za-z0-9_-]+)\s*$")
_MODEL_RE = re.compile(r"^\[vixel\]\s+model=(.+?)\s*$")
_KNOWN_PHASES = {"download", "patch", "convert", "verify", "done"}


# ---------------------------------------------------------------------------
# Metadata helpers
# ---------------------------------------------------------------------------


def human_bytes(size: float) -> str:
    """Format a byte count with binary units, e.g. ``6.2 GiB``."""
    value = float(size)
    for unit in ("B", "KiB", "MiB", "GiB", "TiB"):
        if abs(value) < 1024.0 or unit == "TiB":
            if unit == "B":
                return f"{int(value)} B"
            return f"{value:.1f} {unit}"
        value /= 1024.0
    return f"{value:.1f} TiB"  # pragma: no cover - unreachable


def _read_json_object(path: Path) -> dict[str, Any] | None:
    try:
        if path.is_symlink() or not path.is_file():
            return None
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    return data if isinstance(data, dict) else None


def _int_or_none(value: Any) -> int | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    try:
        return int(value)
    except (TypeError, ValueError, OverflowError):
        return None


def _dtype_from_config(config: dict[str, Any]) -> str | None:
    candidates: list[Any] = [config.get("dtype"), config.get("torch_dtype")]
    for key in ("text_config", "language_config", "vision_config"):
        nested = config.get(key)
        if isinstance(nested, dict):
            candidates.extend((nested.get("dtype"), nested.get("torch_dtype")))
    for value in candidates:
        if isinstance(value, str) and value.strip():
            return value.strip()
    return None


def _quantization_from_config(config: dict[str, Any]) -> tuple[int | None, int | None]:
    quant = config.get("quantization")
    if not isinstance(quant, dict):
        quant = config.get("quantization_config")
    if not isinstance(quant, dict):
        return None, None
    bits = _int_or_none(quant.get("bits"))
    group_size = _int_or_none(quant.get("group_size"))
    if bits is None or group_size is None:
        nested = config.get("quantization_config")
        if isinstance(nested, dict):
            bits = bits if bits is not None else _int_or_none(nested.get("bits"))
            group_size = (
                group_size if group_size is not None else _int_or_none(nested.get("group_size"))
            )
    return bits, group_size


def read_checkpoint_metadata(path: Path) -> dict[str, Any]:
    """Read dtype/quantization metadata from a checkpoint's ``config.json``.

    Returns a dict with ``dtype`` (str or None), ``bits`` and ``group_size``
    (ints or None). Missing or malformed configs yield all ``None`` values
    instead of raising: metadata must never make a model page fail.
    """
    config = _read_json_object(path / "config.json")
    if config is None:
        return {"dtype": None, "bits": None, "group_size": None}
    bits, group_size = _quantization_from_config(config)
    return {
        "dtype": _dtype_from_config(config),
        "bits": bits,
        "group_size": group_size,
    }


def _is_checkpoint(path: Path) -> bool:
    try:
        if path.is_symlink() or not path.is_dir():
            return False
        if not (path / "config.json").is_file():
            return False
        return any(weight.is_file() for weight in path.glob("*.safetensors"))
    except OSError:
        return False


def _safe_name(name: object) -> bool:
    """A single, non-hidden directory component (no traversal, no symlinks later)."""
    if not isinstance(name, str):
        return False
    if not name or name in {".", ".."} or len(name) > MAX_MODEL_NAME:
        return False
    if name.startswith(".") or name.startswith("_"):
        return False
    if "/" in name or "\\" in name or "\x00" in name:
        return False
    return True


def _model_size(path: Path) -> tuple[int, int]:
    """Return (size_bytes, weight_file_count) for the direct weight shards."""
    total = 0
    count = 0
    try:
        weights = sorted(path.glob("*.safetensors"))
    except OSError:
        return 0, 0
    for weight in weights:
        try:
            if weight.is_file():
                total += weight.stat().st_size
                count += 1
        except OSError:
            continue
    return total, count


def _directory_mtime(path: Path) -> float:
    try:
        return float(path.stat().st_mtime)
    except OSError:
        return 0.0


# ---------------------------------------------------------------------------
# Registry
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class ModelInfo:
    """One local checkpoint, serialized for the models API."""

    id: str
    name: str
    path: str
    dtype: str | None
    bits: int | None
    group_size: int | None
    size_bytes: int
    size_human: str
    source: str
    active: bool
    valid: bool
    modified: float

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


class ModelRegistry:
    """Scan, describe, and select checkpoints under a ``models/`` root."""

    def __init__(self, root: Path) -> None:
        self.root = Path(root)
        self._lock = threading.Lock()

    # ------------------------------------------------------------- scanning

    def _scan_raw(self) -> list[ModelInfo]:
        root = self.root
        try:
            if not root.is_dir():
                return []
            children = sorted(root.iterdir(), key=lambda child: child.name)
        except OSError:
            return []

        infos: list[ModelInfo] = []
        for child in children:
            if not _safe_name(child.name):
                continue
            try:
                if child.is_symlink() or not child.is_dir():
                    continue
            except OSError:
                continue
            info = self._info_for(child)
            if info is not None:
                infos.append(info)
        return infos

    def _info_for(self, directory: Path) -> ModelInfo | None:
        if not _is_checkpoint(directory):
            return None
        size_bytes, weight_count = _model_size(directory)
        if weight_count == 0:
            return None
        metadata = read_checkpoint_metadata(directory)
        source = "converted" if (directory / ".vixel-model.json").is_file() else "community"
        return ModelInfo(
            id=directory.name,
            name=directory.name,
            path=str(directory),
            dtype=metadata["dtype"],
            bits=metadata["bits"],
            group_size=metadata["group_size"],
            size_bytes=size_bytes,
            size_human=human_bytes(size_bytes),
            source=source,
            active=False,
            valid=True,
            modified=_directory_mtime(directory),
        )

    def scan(self) -> list[ModelInfo]:
        """Return every valid model, marked with the resolved active flag."""
        infos = self._scan_raw()
        active_id = self._resolve_active_id(infos)
        return [replace(info, active=(info.id == active_id)) for info in infos]

    # The registry also reads naturally as a collection.
    def items(self) -> list[ModelInfo]:
        return self.scan()

    def list_models(self) -> list[ModelInfo]:
        return self.scan()

    def __len__(self) -> int:
        return len(self._scan_raw())

    # ----------------------------------------------------------- path safety

    def path_for(self, model_id: str) -> Path | None:
        """Resolve an id to a direct, non-symlink child directory."""
        if not _safe_name(model_id):
            return None
        try:
            root = self.root.resolve()
        except OSError:
            return None
        candidate = root / model_id
        try:
            if candidate.is_symlink():
                return None
            resolved = candidate.resolve()
        except OSError:
            return None
        if resolved.parent != root:
            return None
        try:
            if not resolved.is_dir():
                return None
        except OSError:
            return None
        return resolved

    def get(self, model_id: str) -> ModelInfo | None:
        """Return metadata for a valid model id, or ``None``."""
        path = self.path_for(model_id)
        if path is None:
            return None
        info = self._info_for(path)
        if info is None:
            return None
        active_id = self._resolve_active_id(self._scan_raw())
        return replace(info, active=(info.id == active_id))

    # --------------------------------------------------------------- active

    @property
    def active_id(self) -> str | None:
        return self._resolve_active_id(self._scan_raw())

    def read_active(self) -> str | None:
        """Read ``active.json``; malformed or unsafe ids are ignored."""
        path = self.root / ACTIVE_FILE
        data = _read_json_object(path)
        if data is None:
            return None
        model_id = data.get("id")
        return model_id if _safe_name(model_id) else None

    def _resolve_active_id(self, infos: list[ModelInfo], preferred: str | None = None) -> str | None:
        ids = {info.id for info in infos}
        if preferred:
            return preferred if preferred in ids else None
        stored = self.read_active()
        if stored in ids:
            return stored
        return infos[0].id if infos else None

    def resolve_active(
        self, preferred: str | Path | None = None
    ) -> ModelInfo | None:
        """Resolve the active checkpoint.

        With ``preferred``, only that id (or path) is considered and ``None`` is
        returned if it is not a valid model. Without it: ``active.json`` wins
        when it names a valid model, otherwise the first valid model is used.
        """
        infos = self._scan_raw()
        if preferred is not None:
            if isinstance(preferred, Path):
                try:
                    target = preferred.expanduser().resolve()
                except OSError:
                    target = preferred
                for info in infos:
                    if Path(info.path) == target:
                        return replace(info, active=True)
                model_id = preferred.name
            else:
                model_id = str(preferred)
            for info in infos:
                if info.id == model_id:
                    return replace(info, active=True)
            return None
        active_id = self._resolve_active_id(infos)
        if active_id is None:
            return None
        for info in infos:
            if info.id == active_id:
                return replace(info, active=True)
        return None

    def write_active(self, model_id: str) -> None:
        """Atomically persist ``{"id": model_id}`` after validating the model."""
        if self.get(model_id) is None:
            raise ValueError(f"not a valid model id: {model_id!r}")
        payload = json.dumps({"id": model_id}, separators=(",", ":")) + "\n"
        with self._lock:
            self.root.mkdir(parents=True, exist_ok=True)
            fd, tmp_name = tempfile.mkstemp(
                prefix=f"{_ACTIVE_TMP_PREFIX}{uuid.uuid4().hex[:8]}-",
                suffix=".tmp",
                dir=self.root,
            )
            tmp_path = Path(tmp_name)
            try:
                with os.fdopen(fd, "w", encoding="utf-8") as handle:
                    handle.write(payload)
                    handle.flush()
                    os.fsync(handle.fileno())
                os.replace(tmp_path, self.root / ACTIVE_FILE)
            except BaseException:
                try:
                    tmp_path.unlink(missing_ok=True)
                except OSError:
                    pass
                raise

    def set_active(self, model_id: str) -> ModelInfo:
        """Persist and return the newly active model."""
        self.write_active(model_id)
        info = self.get(model_id)
        if info is None:  # pragma: no cover - write_active validated it
            raise ValueError(f"not a valid model id: {model_id!r}")
        return replace(info, active=True)


# ---------------------------------------------------------------------------
# Conversions
# ---------------------------------------------------------------------------


class ConversionError(RuntimeError):
    """Base error for a conversion request."""

    code = "internal"


class ConversionConflict(ConversionError):
    """Another job/switch/conversion currently owns the machine."""

    def __init__(self, message: str, *, code: str = "busy") -> None:
        super().__init__(message)
        self.code = code


class ConversionRequestError(ConversionError):
    """The request itself is invalid (bad dtype/name)."""

    def __init__(self, message: str, *, code: str = "invalid_request") -> None:
        super().__init__(message)
        self.code = code


@dataclass
class ConversionSession:
    """One in-flight conversion and the queue its SSE route drains."""

    id: str
    dtype: str
    name: str
    out: Path
    started: float
    queue: asyncio.Queue[dict[str, Any] | None]
    loop: asyncio.AbstractEventLoop
    seq: int = 0
    phase: str = "starting"
    model_path: Path | None = None
    repo: str | None = None
    finished: bool = False
    cancel_event: threading.Event = field(default_factory=threading.Event)
    marker: Path | None = None
    pid: int | None = None

    def snapshot(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "dtype": self.dtype,
            "phase": self.phase,
            "started": self.started,
        }


class ConversionManager:
    """Run at most one ``tools/convert_model.py`` subprocess at a time."""

    def __init__(
        self,
        root: Path,
        *,
        registry: ModelRegistry | None = None,
        repo_root: Path | None = None,
        guard: Callable[[], str | None] | None = None,
        python: str | None = None,
        script: Path | None = None,
    ) -> None:
        self.root = Path(root)
        self.registry = registry if registry is not None else ModelRegistry(self.root)
        self.repo_root = Path(repo_root) if repo_root is not None else REPO_ROOT
        self.guard = guard
        self.python = python or sys.executable
        self.script = Path(script) if script is not None else None
        self._lock = threading.Lock()
        self._active: ConversionSession | None = None
        self._thread: threading.Thread | None = None

    # -------------------------------------------------------------- state

    @property
    def active(self) -> dict[str, Any] | None:
        """The GET /api/models ``converting`` snapshot, or ``None``."""
        with self._lock:
            session = self._active
            return session.snapshot() if session is not None else None

    @property
    def is_active(self) -> bool:
        with self._lock:
            return self._active is not None


    # ------------------------------------------------------------ markers
    #
    # A conversion writes ``models/.vixel-convert-<id>.json`` before it starts.
    # The marker records the output directory and the converter PID so a later
    # startup can kill an orphaned subprocess and delete its partial output.

    def _marker_path(self, session: ConversionSession) -> Path:
        return self.root / f".vixel-convert-{session.id}.json"

    def _write_marker(self, session: ConversionSession) -> None:
        if session.marker is None:
            session.marker = self._marker_path(session)
        payload = {
            "id": session.id,
            "pid": session.pid,
            "out": str(session.out),
            "dtype": session.dtype,
            "name": session.name,
            "started": session.started,
        }
        try:
            self.root.mkdir(parents=True, exist_ok=True)
            fd, tmp_name = tempfile.mkstemp(
                prefix=".vixel-convert-", suffix=".tmp", dir=str(self.root)
            )
            with os.fdopen(fd, "w", encoding="utf-8") as fh:
                json.dump(payload, fh, indent=2)
                fh.write("\n")
            os.replace(tmp_name, session.marker)
        except OSError:
            logger.warning("could not write conversion marker %s", session.marker, exc_info=True)

    def _remove_marker(self, session: ConversionSession) -> None:
        marker = session.marker
        session.marker = None
        if marker is None:
            return
        try:
            marker.unlink(missing_ok=True)
        except OSError:
            logger.warning("could not remove conversion marker %s", marker, exc_info=True)

    @staticmethod
    def _within_root(root: Path, path: Path) -> bool:
        try:
            resolved = path.resolve()
            base = root.resolve()
        except OSError:
            return False
        return resolved != base and resolved.is_relative_to(base)

    @staticmethod
    def _dir_size(path: Path) -> int:
        if not path.exists():
            return 0
        if path.is_file():
            try:
                return path.stat().st_size
            except OSError:
                return 0
        total = 0
        for child in path.rglob("*"):
            try:
                if child.is_file():
                    total += child.stat().st_size
            except OSError:
                continue
        return total

    def _delete_tree(self, path: Path, *, reason: str) -> int:
        if not self._within_root(self.root, path) or not path.exists():
            return 0
        size = self._dir_size(path)
        try:
            shutil.rmtree(path, ignore_errors=True)
            logger.info("cleaned %s (%s, %s bytes)", path, reason, size)
        except OSError:
            logger.warning("could not clean %s", path, exc_info=True)
            return 0
        return size

    def _cleanup_work(self) -> int:
        """Delete the regenerable patched copy left by a finished run."""
        work = self.root / WORK_DIR_NAME
        freed = self._delete_tree(work / "patched", reason="converter workspace")
        for stale in (work / "config.orig.json",):
            try:
                if stale.is_file():
                    freed += stale.stat().st_size
                    stale.unlink(missing_ok=True)
            except OSError:
                pass
        return freed

    def _pid_is_converter(self, pid: int) -> bool:
        try:
            result = subprocess.run(
                ["ps", "-p", str(pid), "-o", "command="],
                capture_output=True,
                text=True,
                timeout=2,
            )
        except (OSError, subprocess.SubprocessError):
            return False
        command = result.stdout or ""
        if "convert_model.py" in command:
            return True
        # Test/alternate converter scripts are also ours to reap.
        try:
            script = self._resolve_script()
        except Exception:  # noqa: BLE001 - identification is best effort
            script = None
        return bool(script and script.name in command)

    def _terminate_pid(self, pid: int) -> None:
        if not self._pid_is_converter(pid):
            return
        logger.warning("stopping orphaned converter pid %s", pid)
        try:
            os.kill(pid, signal.SIGTERM)
        except OSError:
            return
        deadline = time.monotonic() + TERMINATE_GRACE_SECONDS
        while time.monotonic() < deadline:
            try:
                os.kill(pid, 0)
            except OSError:
                return
            time.sleep(0.1)
        try:
            os.kill(pid, signal.SIGKILL)
        except OSError:
            pass

    def _read_marker(self, marker: Path) -> dict[str, Any]:
        try:
            data = json.loads(marker.read_text(encoding="utf-8"))
            return data if isinstance(data, dict) else {}
        except (OSError, json.JSONDecodeError):
            return {}

    def sweep_stale(self, *, cleanup_orphans: bool = True) -> list[str]:
        """Remove abandoned conversion state. Safe to call only when idle.

        - kills an orphaned converter PID recorded in a marker,
        - keeps a completed model (it has ``.vixel-model.json``),
        - deletes every other partial output and the marker,
        - removes the regenerable ``_convert/patched`` copy,
        - deletes stale ``Unlimited-SVG-*`` dirs that are not valid models
          and are older than one hour (never a live conversion).
        """
        if self.is_active:
            return []
        removed: list[str] = []
        for marker in sorted(self.root.glob(".vixel-convert-*.json")):
            data = self._read_marker(marker)
            pid = data.get("pid")
            if isinstance(pid, int) and pid > 0:
                self._terminate_pid(pid)
            raw_out = data.get("out")
            out = Path(str(raw_out)) if raw_out else None
            if out is not None and self._within_root(self.root, out) and out.exists():
                completed = _is_checkpoint(out) and (out / ".vixel-model.json").is_file()
                if completed:
                    logger.info("recovered completed conversion %s", out)
                else:
                    self._delete_tree(out, reason="abandoned conversion")
                    removed.append(str(out))
            try:
                marker.unlink(missing_ok=True)
            except OSError:
                pass
        self._cleanup_work()
        if cleanup_orphans:
            for directory in self._orphan_dirs():
                try:
                    age = time.time() - directory.stat().st_mtime
                except OSError:
                    continue
                if age >= 3600:
                    self._delete_tree(directory, reason="stale partial model")
                    removed.append(str(directory))
        return removed

    def _orphan_dirs(self) -> list[Path]:
        """Directories that look like our converter output but are not models."""
        found: list[Path] = []
        if not self.root.is_dir():
            return found
        special = {WORK_DIR_NAME, HF_HOME_NAME}
        for child in sorted(self.root.iterdir()):
            if not child.is_dir() or child.name in special or child.name.startswith("."):
                continue
            if _is_checkpoint(child):
                continue
            if child.name.startswith("Unlimited-SVG-") or (child / ".vixel-model.json").is_file():
                found.append(child)
        return found

    def cleanup_preview(self) -> dict[str, Any]:
        markers = list(self.root.glob(".vixel-convert-*.json")) if self.root.is_dir() else []
        orphans = self._orphan_dirs()
        work = self.root / WORK_DIR_NAME
        patched = work / "patched"
        download = work / "upstream"
        hf = self.root / HF_HOME_NAME
        work_bytes = self._dir_size(patched) + (
            (work / "config.orig.json").stat().st_size
            if (work / "config.orig.json").is_file()
            else 0
        )
        download_bytes = self._dir_size(download) + self._dir_size(hf)
        orphan_bytes = sum(self._dir_size(item) for item in orphans)
        return {
            "stale_runs": len(markers),
            "stale_run_bytes": sum(self._dir_size(p) for p in markers),
            "orphan_models": [{"path": str(p), "bytes": self._dir_size(p)} for p in orphans],
            "work_bytes": work_bytes,
            "download_bytes": download_bytes,
            # Leftovers only; the optional download cache is reported apart.
            "total_bytes": work_bytes + orphan_bytes,
            "conversion_active": self.is_active,
        }

    def cleanup(
        self,
        *,
        include_orphans: bool = True,
        include_downloads: bool = False,
    ) -> dict[str, Any]:
        if self.is_active:
            raise ConversionConflict("a conversion is running", code="converting")
        removed: list[dict[str, Any]] = []

        def take(path: Path, reason: str) -> None:
            size = self._dir_size(path)
            if size or path.exists():
                freed = self._delete_tree(path, reason=reason)
                removed.append({"path": str(path), "reason": reason, "bytes": freed})

        # sweep_stale deletes old partial outputs without returning their size,
        # so measure the candidates first for accurate "freed" reporting.
        sizes: dict[str, int] = {}
        for marker in self.root.glob(".vixel-convert-*.json"):
            raw = self._read_marker(marker).get("out")
            if raw:
                out_path = Path(str(raw))
                if self._within_root(self.root, out_path):
                    sizes[str(out_path)] = self._dir_size(out_path)
        for directory in self._orphan_dirs():
            sizes[str(directory)] = self._dir_size(directory)

        for out in self.sweep_stale(cleanup_orphans=True):
            removed.append(
                {
                    "path": out,
                    "reason": "abandoned conversion",
                    "bytes": sizes.get(out, 0),
                }
            )
        take(self.root / WORK_DIR_NAME / "patched", "converter workspace")
        if include_orphans:
            for directory in self._orphan_dirs():
                take(directory, "orphan model directory")
        if include_downloads:
            take(self.root / WORK_DIR_NAME / "upstream", "cached download")
            take(self.root / HF_HOME_NAME, "cached download")
        total = sum(item["bytes"] for item in removed)
        return {"freed_bytes": total, "removed": removed}

    # -------------------------------------------------------------- start

    def start(
        self,
        dtype: str,
        *,
        name: str | None = None,
        repo: str | None = None,
    ) -> ConversionSession:
        """Validate the request, claim the single slot, and spawn the converter."""
        dtype = str(dtype).strip().lower() if isinstance(dtype, str) else ""
        if dtype not in CONVERSION_DTYPES:
            raise ConversionRequestError(
                f"dtype must be one of {', '.join(CONVERSION_DTYPES)}",
                code="invalid_dtype",
            )

        if name is not None:
            if not isinstance(name, str) or not name.strip():
                raise ConversionRequestError("name must be a non-empty string", code="invalid_name")
            base = name.strip()
        else:
            base = DEFAULT_MODEL_NAMES[dtype]
        if not _safe_name(base):
            raise ConversionRequestError(
                "name must be a single directory name without leading '.' or '_'",
                code="invalid_name",
            )
        if repo is not None and not isinstance(repo, str):
            raise ConversionRequestError("repo must be a string", code="invalid_request")

        loop = asyncio.get_running_loop()

        with self._lock:
            if self._active is not None:
                raise ConversionConflict(
                    "a conversion is already running", code="converting"
                )
            if self.guard is not None:
                try:
                    reason = self.guard()
                except Exception:  # noqa: BLE001 - a status probe must not block conversion
                    logger.warning("conversion guard failed", exc_info=True)
                    reason = None
                if reason:
                    code = "converting" if reason == "converting" else "busy"
                    raise ConversionConflict(
                        "a job or model switch is in progress", code=code
                    )
            out = self._choose_out(base)
            session = ConversionSession(
                id=uuid.uuid4().hex,
                dtype=dtype,
                name=out.name,
                out=out,
                started=time.time(),
                queue=asyncio.Queue(),
                loop=loop,
                seq=1,
                repo=repo,
            )
            self._active = session
            self._write_marker(session)
            self._thread = threading.Thread(
                target=self._run,
                args=(session,),
                name="vixel-convert",
                daemon=True,
            )
            # The first event is queued from the loop thread before the worker
            # starts, so it is always seq 1.
            session.queue.put_nowait(
                make_event(
                    session.seq,
                    "convert",
                    id=session.id,
                    dtype=session.dtype,
                    name=session.name,
                    out=self._display_path(session.out),
                )
            )
            self._thread.start()
        return session

    def _choose_out(self, base: str) -> Path:
        candidate = self.root / base
        suffix = 2
        while os.path.lexists(candidate):
            candidate = self.root / f"{base}-{suffix}"
            suffix += 1
        return candidate

    def _display_path(self, path: Path) -> str:
        try:
            return str(path.resolve().relative_to(self.repo_root.resolve()))
        except (OSError, ValueError):
            return str(path)

    # ------------------------------------------------------------- cancel

    def cancel(self, session: ConversionSession | None = None) -> bool:
        """Ask the active conversion to terminate; True when one was running."""
        with self._lock:
            active = self._active
            if active is None:
                return False
            if session is not None and active is not session:
                return False
            active.cancel_event.set()
            return True

    def shutdown(self, timeout: float = 12.0) -> None:
        """Cancel a running conversion and wait for its cleanup to finish."""
        self.cancel()
        thread = self._thread
        if thread is not None and thread.is_alive():
            thread.join(timeout)

    def close(self) -> None:
        """Best-effort shutdown: stop a conversion if one is still running."""
        self.shutdown()

    # -------------------------------------------------------------- events

    def _emit(self, session: ConversionSession, event_type: str, **fields: Any) -> None:
        if session.finished and event_type not in {"error", "cancelled", "done"}:
            return
        session.seq += 1
        event = make_event(session.seq, event_type, **fields)
        try:
            session.loop.call_soon_threadsafe(session.queue.put_nowait, event)
        except RuntimeError:  # the event loop is gone; nobody can consume it
            pass

    def _finish(self, session: ConversionSession, event_type: str, **fields: Any) -> None:
        """Emit exactly one terminal event, the sentinel, and release the slot."""
        if session.finished:
            return
        session.finished = True
        if event_type in {"cancelled", "error"}:
            self._delete_tree(session.out, reason=f"{event_type} conversion")
        self._remove_marker(session)
        self._cleanup_work()
        self._emit(session, event_type, **fields)
        try:
            session.loop.call_soon_threadsafe(session.queue.put_nowait, None)
        except RuntimeError:
            pass
        with self._lock:
            if self._active is session:
                self._active = None

    # ------------------------------------------------------------- runner

    def _resolve_script(self) -> Path | None:
        raw = os.environ.get("VIXEL_CONVERT_SCRIPT", "").strip()
        if raw:
            script = Path(raw).expanduser()
            if not script.is_absolute():
                script = self.repo_root / script
        elif self.script is not None:
            script = self.script.expanduser()
            if not script.is_absolute():
                script = self.repo_root / script
        else:
            script = self.repo_root / "tools" / "convert_model.py"
        try:
            return script.resolve() if script.is_file() else None
        except OSError:
            return None

    def _command(self, session: ConversionSession, script: Path, repo: str | None) -> list[str]:
        command = [
            self.python,
            str(script),
            "--dtype",
            session.dtype,
            "--out",
            str(session.out),
            "--work-dir",
            str(self.root / WORK_DIR_NAME),
            "--manifest",
            str(self.root / MANIFEST_FILE),
        ]
        if repo:
            command.extend(["--repo", repo])
        return command

    def _run(self, session: ConversionSession) -> None:
        try:
            script = self._resolve_script()
            if script is None:
                self._finish(
                    session,
                    "error",
                    code="converter_missing",
                    message="tools/convert_model.py is missing",
                )
                return
            if session.cancel_event.is_set():
                self._finish(session, "cancelled")
                return
            command = self._command(session, script, session.repo)
            self._stream_process(session, command)
        except Exception as exc:  # noqa: BLE001 - always terminate the stream cleanly
            logger.exception("conversion %s failed", session.id)
            self._finish(
                session,
                "error",
                code="internal",
                message=_short_message(exc),
            )

    def _stream_process(self, session: ConversionSession, command: list[str]) -> None:
        env = os.environ.copy()
        env["PYTHONUNBUFFERED"] = "1"
        env["HF_HOME"] = str(self.root / HF_HOME_NAME)
        # The work dir is created by the converter; only the HF cache and root
        # need to exist for --out defaults / manifest writes.
        try:
            self.root.mkdir(parents=True, exist_ok=True)
        except OSError as exc:
            self._finish(session, "error", code="internal", message=_short_message(exc))
            return

        try:
            process = subprocess.Popen(
                command,
                cwd=str(self.repo_root),
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                env=env,
            )
        except FileNotFoundError as exc:
            self._finish(
                session,
                "error",
                code="converter_missing",
                message=_short_message(exc),
            )
            return
        except OSError as exc:
            self._finish(session, "error", code="internal", message=_short_message(exc))
            return

        session.pid = process.pid
        self._write_marker(session)

        selector = selectors.DefaultSelector()
        decoder = codecs.getincrementaldecoder("utf-8")("replace")
        tail: deque[str] = deque(maxlen=ERROR_TAIL_LINES)
        pending_log: list[str] = []
        pending_chars = 0
        buffer = ""
        started = time.monotonic()
        last_log = started
        terminate_at: float | None = None
        killed = False
        stream = process.stdout

        def flush_logs(force: bool = False) -> None:
            nonlocal pending_chars, last_log
            if not pending_log:
                return
            now = time.monotonic()
            if not force and now - last_log < LOG_INTERVAL:
                return
            text = "\n".join(pending_log)
            pending_log.clear()
            pending_chars = 0
            last_log = now
            self._emit(session, "log", text=text)

        def handle_line(raw_line: str) -> None:
            nonlocal pending_chars
            line = raw_line.rstrip("\r")
            phase_match = _PHASE_RE.match(line)
            if phase_match:
                phase = phase_match.group(1)
                if phase in _KNOWN_PHASES:
                    session.phase = phase
                    self._emit(session, "phase", phase=phase)
                    return
            model_match = _MODEL_RE.match(line)
            if model_match:
                try:
                    session.model_path = Path(model_match.group(1)).expanduser().resolve()
                except OSError:
                    session.model_path = Path(model_match.group(1))
                return
            if not line.strip():
                return
            tail.append(line)
            pending_log.append(line)
            pending_chars += len(line) + 1
            if pending_chars >= LOG_BATCH_CHARS:
                flush_logs(force=True)

        try:
            if stream is not None:
                selector.register(stream, selectors.EVENT_READ)
            while True:
                now = time.monotonic()
                if session.cancel_event.is_set() and process.poll() is None:
                    if terminate_at is None:
                        logger.info("terminating conversion %s", session.id)
                        try:
                            process.terminate()
                        except OSError:
                            pass
                        terminate_at = now
                    elif not killed and now - terminate_at >= TERMINATE_GRACE_SECONDS:
                        logger.warning("killing conversion %s after grace period", session.id)
                        try:
                            process.kill()
                        except OSError:
                            pass
                        killed = True

                events = selector.select(0.1 if stream is not None else 0.0)
                if events:
                    try:
                        chunk = os.read(stream.fileno(), READ_CHUNK)
                    except OSError:
                        chunk = b""
                    if chunk:
                        buffer += decoder.decode(chunk)
                        # Split once per chunk. The old split("\n", 1) loop
                        # copied the unprocessed tail once per line (O(n²)).
                        lines = buffer.split("\n")
                        buffer = lines.pop()
                        for line in lines:
                            handle_line(line)
                    else:
                        break
                elif stream is None:
                    break
                flush_logs()

            # Drain the decoder and any final unterminated line.
            buffer += decoder.decode(b"", final=True)
            if buffer:
                handle_line(buffer)
                buffer = ""
            flush_logs(force=True)
            try:
                returncode = process.wait(timeout=TERMINATE_GRACE_SECONDS)
            except subprocess.TimeoutExpired:
                try:
                    process.kill()
                except OSError:
                    pass
                returncode = process.wait()
        finally:
            try:
                selector.close()
            except Exception:  # noqa: BLE001 - cleanup only
                pass
            if stream is not None:
                try:
                    stream.close()
                except OSError:
                    pass
            if session.cancel_event.is_set() and process.poll() is None:
                try:
                    process.kill()
                except OSError:
                    pass
                try:
                    process.wait(timeout=TERMINATE_GRACE_SECONDS)
                except subprocess.TimeoutExpired:  # pragma: no cover - truly stuck
                    logger.warning("conversion %s did not exit after kill", session.id)

        if session.cancel_event.is_set():
            self._finish(session, "cancelled")
            return
        if returncode != 0:
            detail = _tail_message(tail)
            message = f"converter exited with code {returncode}"
            if detail:
                message = f"{message}: {detail}"
            self._finish(
                session,
                "error",
                code="conversion_failed",
                message=_short_message_string(message),
            )
            return

        info = self._refresh_model(session)
        if info is None:
            self._finish(
                session,
                "error",
                code="conversion_failed",
                message="converter exited successfully but produced no valid model",
            )
            return
        self._finish(session, "done", model=info.to_dict())

    def _refresh_model(self, session: ConversionSession) -> ModelInfo | None:
        infos = self.registry.scan()
        target = session.model_path or session.out
        try:
            target_path = target.resolve()
        except OSError:
            target_path = target
        for info in infos:
            if Path(info.path) == target_path:
                return info
        for info in infos:
            if info.id == session.out.name:
                return info
        return None


def _short_message(exc: BaseException) -> str:
    return _short_message_string(str(exc).strip() or type(exc).__name__)


def _short_message_string(message: str) -> str:
    if len(message) > ERROR_MESSAGE_LIMIT:
        return message[: ERROR_MESSAGE_LIMIT - 1] + "…"
    return message


def _tail_message(lines: deque[str]) -> str:
    text = " | ".join(line for line in lines if line.strip())
    return _short_message_string(text)
