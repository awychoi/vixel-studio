"""Job snapshots and the on-disk output library.

Library layout (gitignored):

    library/<id>/svg.svg
    library/<id>/source.png
    library/<id>/meta.json
    library/<id>/trace.jsonl   # one {"d": "<token delta>"} per line, for replay tests

Entries are published by writing a hidden staging directory and renaming it into
place, so a reader (and a crashed process) never sees a half-written entry.
"""

from __future__ import annotations

import json
import math
import os
import re
import shutil
import time
import uuid
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any

ID_RE = re.compile(r"^[a-f0-9]{8,32}$")

#: Session names are short, single-line labels. They are stored in meta.json
#: and shown in the session list; they are never HTML.
MAX_TITLE_CHARS = 120


def clean_title(value: object) -> str | None:
    """Normalize a user-provided session name, or return None if it is empty.

    Collapses whitespace, drops control characters, trims, and caps the length.
    Both the job path and the rename API use this, so the stored title is the
    same no matter where it came from.
    """
    if not isinstance(value, str):
        return None
    text = "".join(ch for ch in value if ch.isprintable())
    text = " ".join(text.split())[:MAX_TITLE_CHARS].strip()
    return text or None

#: Prefix for in-progress writes. Deliberately does not match :data:`ID_RE`, so
#: ``list``/``count`` never publish a partially written directory.
STAGING_PREFIX = ".staging-"


@dataclass
class JobSnapshot:
    id: str
    state: str = "idle"
    backend: str = ""
    created: float = 0.0
    params: dict[str, Any] = field(default_factory=dict)
    stats: dict[str, Any] = field(default_factory=dict)
    valid: bool | None = None
    warnings: list[str] = field(default_factory=list)
    error: dict[str, Any] | None = None
    library_id: str | None = None

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


def _as_created(value: Any, fallback: float) -> float:
    """Coerce a meta ``created`` value to a finite float for ordering."""
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return fallback
    try:
        number = float(value)
    except (TypeError, ValueError, OverflowError):
        return fallback
    return number if math.isfinite(number) else fallback


class Library:
    def __init__(self, root: Path) -> None:
        self.root = Path(root)
        self.root.mkdir(parents=True, exist_ok=True)
        # Resolve once: count/list/get used to call root.resolve() per entry.
        self._root = self.root.resolve()
        # id -> (meta mtime_ns, meta size, svg mtime_ns) for the last valid get().
        self._valid: dict[str, tuple[int, int, int]] = {}

    def new_id(self) -> str:
        return uuid.uuid4().hex[:12]

    def _dir(self, library_id: str) -> Path:
        """Resolve a library id to its directory, refusing symlinks/escapes."""
        if not ID_RE.match(library_id):
            raise ValueError("invalid library id")
        raw = self.root / library_id
        # An entry is a real directory we created; a symlink is never an entry
        # (and could otherwise point outside the library).
        if raw.is_symlink():
            raise ValueError("invalid library id")
        path = raw.resolve()
        if path == self._root or self._root not in path.parents:
            raise ValueError("invalid library id")
        return path

    @staticmethod
    def _file(directory: Path, name: str) -> Path | None:
        """A regular file inside ``directory``, resolving but never escaping it."""
        path = directory / name
        try:
            resolved = path.resolve()
        except OSError:
            return None
        if directory not in resolved.parents:
            return None
        try:
            return resolved if resolved.is_file() else None
        except OSError:
            return None

    def save(
        self,
        library_id: str,
        *,
        svg: str,
        source_png: bytes | None,
        meta: dict[str, Any],
        trace: list[dict[str, Any]] | None = None,
    ) -> str:
        d = self._dir(library_id)
        staging = self.root / f"{STAGING_PREFIX}{library_id}-{uuid.uuid4().hex[:8]}"
        try:
            staging.mkdir(parents=False, exist_ok=False)
            (staging / "svg.svg").write_text(svg, encoding="utf-8")
            if source_png:
                (staging / "source.png").write_bytes(source_png)
            payload = dict(meta)
            payload.setdefault("id", library_id)
            payload.setdefault("created", time.time())
            payload["bytes"] = len(svg.encode("utf-8"))
            (staging / "meta.json").write_text(json.dumps(payload, indent=2), encoding="utf-8")
            if trace:
                with (staging / "trace.jsonl").open("w", encoding="utf-8") as fh:
                    for item in trace:
                        fh.write(json.dumps(item, ensure_ascii=False) + "\n")
            # Publish the whole entry at once. Readers either see the previous
            # state (normally: nothing) or the complete directory.
            os.replace(staging, d)
        except BaseException:
            shutil.rmtree(staging, ignore_errors=True)
            raise
        return library_id

    def rename(self, library_id: str, title: object) -> dict[str, Any] | None:
        """Set the display name on a saved session. Returns the updated item.

        ``meta.json`` is rewritten through a temporary file in the same
        directory and ``os.replace``, so a reader never sees a truncated JSON
        document. An empty name raises ``ValueError``; an unknown/invalid id
        returns ``None``.
        """
        cleaned = clean_title(title)
        if cleaned is None:
            raise ValueError("a session name is required")
        try:
            d = self._dir(library_id)
        except ValueError:
            return None
        meta_path = self._file(d, "meta.json")
        if meta_path is None:
            return None
        try:
            meta = json.loads(meta_path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return None
        if not isinstance(meta, dict):
            return None
        meta["title"] = cleaned
        temp = d / f".meta-{uuid.uuid4().hex}.json"
        try:
            temp.write_text(json.dumps(meta, indent=2), encoding="utf-8")
            os.replace(temp, meta_path)
        except BaseException:
            temp.unlink(missing_ok=True)
            raise
        return self.get(library_id)

    def get(self, library_id: str) -> dict[str, Any] | None:
        try:
            d = self._dir(library_id)
        except ValueError:
            return None
        meta_path = self._file(d, "meta.json")
        if meta_path is None or self._file(d, "svg.svg") is None:
            return None
        try:
            meta = json.loads(meta_path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            # ValueError covers JSONDecodeError and invalid UTF-8: a corrupt
            # meta must make the entry invisible, never break the whole list.
            return None
        if not isinstance(meta, dict):
            return None

        source_path = self.source_path(library_id)
        trace_path = self.trace_path(library_id)
        meta["id"] = library_id
        meta["created"] = _as_created(meta.get("created"), self._fallback_created(d))
        edit_path = self.edit_path(library_id)
        meta["has_source"] = source_path is not None
        meta["has_trace"] = trace_path is not None
        meta["has_edit"] = edit_path is not None
        meta["edited_at"] = (
            edit_path.stat().st_mtime if edit_path is not None else None
        )
        meta["url_svg"] = f"/api/library/{library_id}/svg"
        meta["url_source"] = f"/api/library/{library_id}/source"
        meta["url_edit"] = (
            f"/api/library/{library_id}/edit" if meta["has_edit"] else None
        )
        meta["url_trace"] = (
            f"/api/library/{library_id}/trace" if meta["has_trace"] else None
        )
        # Documented in CONTRACT.md §5 as ``svg`` / ``source``.
        meta["svg"] = meta["url_svg"]
        meta["source"] = meta["url_source"] if meta["has_source"] else None
        return meta

    @staticmethod
    def _fallback_created(directory: Path) -> float:
        try:
            return float(directory.stat().st_mtime)
        except OSError:
            return 0.0

    def list(self, limit: int = 60) -> list[dict[str, Any]]:
        items: list[dict[str, Any]] = []
        if not self.root.is_dir():
            return items
        try:
            children = list(self.root.iterdir())
        except OSError:  # pragma: no cover - unreadable library directory
            return items
        for child in children:
            if not child.is_dir() or not ID_RE.match(child.name):
                continue
            meta = self.get(child.name)
            if meta:
                items.append(meta)
        items.sort(key=lambda m: (m["created"], m["id"]), reverse=True)
        if limit <= 0:
            return []
        return items[:limit]

    def svg_path(self, library_id: str) -> Path | None:
        try:
            d = self._dir(library_id)
        except ValueError:
            return None
        return self._file(d, "svg.svg")

    def edit_path(self, library_id: str) -> Path | None:
        """The saved edited copy of the SVG, when the session has one."""
        try:
            d = self._dir(library_id)
        except ValueError:
            return None
        return self._file(d, "edit.svg")

    def read_edit(self, library_id: str) -> str | None:
        path = self.edit_path(library_id)
        if path is None:
            return None
        try:
            return path.read_text(encoding="utf-8")
        except OSError:
            return None

    def save_edit(self, library_id: str, svg: str) -> bool:
        """Atomically replace the session's edited copy."""
        try:
            d = self._dir(library_id)
        except ValueError:
            return False
        if not d.is_dir() or self._file(d, "svg.svg") is None:
            return False
        temp = d / f".edit-{uuid.uuid4().hex[:8]}.svg"
        try:
            temp.write_text(svg, encoding="utf-8")
            os.replace(temp, d / "edit.svg")
        except OSError:
            temp.unlink(missing_ok=True)
            return False
        return True

    def delete_edit(self, library_id: str) -> bool:
        path = self.edit_path(library_id)
        if path is None:
            return False
        try:
            path.unlink()
        except OSError:
            return False
        return True

    def source_path(self, library_id: str) -> Path | None:
        try:
            d = self._dir(library_id)
        except ValueError:
            return None
        return self._file(d, "source.png")

    def trace_path(self, library_id: str) -> Path | None:
        try:
            d = self._dir(library_id)
        except ValueError:
            return None
        return self._file(d, "trace.jsonl")

    def trace(
        self, library_id: str, *, max_chars: int = 2_000_000
    ) -> dict[str, Any] | None:
        """Reconstruct the raw model stream saved as ``trace.jsonl``.

        The trace is a best-effort replay artifact: a corrupt or unreadable
        line is skipped, never raised. Missing sessions (or sessions saved
        without a trace) return ``None``. When the concatenated text exceeds
        ``max_chars`` only its tail is returned - the end of the stream is the
        useful part for inspection - while ``tokens`` still counts the whole
        file.
        """
        meta = self.get(library_id)
        if meta is None:
            return None
        path = self.trace_path(library_id)
        if path is None:
            return None
        stats = meta.get("stats") if isinstance(meta.get("stats"), dict) else {}
        attempts = stats.get("attempts") or meta.get("attempts") or 1
        try:
            attempts = max(1, int(attempts))
        except (TypeError, ValueError):
            attempts = 1
        tokens = 0
        parts: list[str] = []
        try:
            handle = path.open("r", encoding="utf-8", errors="replace")
        except OSError:
            return None
        try:
            with handle:
                for line in handle:
                    line = line.strip()
                    if not line:
                        continue
                    try:
                        item = json.loads(line)
                    except ValueError:
                        continue
                    if not isinstance(item, dict):
                        continue
                    delta = item.get("d")
                    if not isinstance(delta, str):
                        delta = item.get("text")
                    if not isinstance(delta, str):
                        continue
                    tokens += 1
                    parts.append(delta)
        except OSError:  # pragma: no cover - a read error keeps what was parsed
            pass
        text = "".join(parts)
        truncated = len(text) > max_chars
        if truncated:
            text = text[-max_chars:] if max_chars > 0 else ""
        return {
            "tokens": tokens,
            "bytes": len(text.encode("utf-8")),
            "text": text,
            # ``capped`` is the 2M-character tail cap, NOT model truncation.
            # ``truncated`` stays as a documented legacy alias.
            "capped": truncated,
            "truncated": truncated,
            "attempt": attempts,
            "attempts": attempts,
        }

    def delete(self, library_id: str) -> bool:
        try:
            d = self._dir(library_id)
        except ValueError:
            return False
        if not d.is_dir():
            return False
        shutil.rmtree(d, ignore_errors=True)
        # rmtree(ignore_errors=True) hides permission failures; only report
        # success when the entry is actually gone.
        return not d.exists()

    def sweep(self) -> int:
        """Delete library entries left behind by an interrupted save.

        A valid entry has a readable ``meta.json`` and ``svg.svg``. Anything
        else under the library root with a valid id (but no live job) is
        unrecoverable junk from a crash or a hard shutdown; remove it at
        startup so the on-disk library matches what the API lists.
        """
        removed = 0
        if not self.root.is_dir():
            return removed
        for child in list(self.root.iterdir()):
            if not child.is_dir() or not ID_RE.match(child.name):
                continue
            if self.get(child.name) is None:
                shutil.rmtree(child, ignore_errors=True)
                removed += 1
        return removed

    def count(self) -> int:
        """Number of entries that ``list`` would return (never includes junk).

        Health polls this every few seconds. A full ``get()`` per entry reads and
        parses every ``meta.json``; cache the validated set by the (mtime, size)
        signature of the two files that decide visibility and only re-validate
        entries that changed. Corrupt/missing meta still drops the entry.
        """
        if not self.root.is_dir():
            self._valid.clear()
            return 0
        try:
            children = list(self.root.iterdir())
        except OSError:  # pragma: no cover - unreadable library directory
            return 0
        total = 0
        seen: set[str] = set()
        for child in children:
            if not child.is_dir() or not ID_RE.match(child.name):
                continue
            if child.is_symlink():
                continue
            try:
                meta = (child / "meta.json").stat()
                svg = (child / "svg.svg").stat()
            except OSError:
                self._valid.pop(child.name, None)
                continue
            signature = (meta.st_mtime_ns, meta.st_size, svg.st_mtime_ns)
            seen.add(child.name)
            if self._valid.get(child.name) == signature:
                total += 1
                continue
            # Only a new or changed entry pays the full validation.
            if self.get(child.name) is not None:
                self._valid[child.name] = signature
                total += 1
            else:
                self._valid.pop(child.name, None)
        for stale in set(self._valid) - seen:
            self._valid.pop(stale, None)
        return total
