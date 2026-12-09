"""Job snapshots and the on-disk output library.

Library layout (gitignored):

    library/<id>/svg.svg
    library/<id>/source.png
    library/<id>/meta.json
    library/<id>/trace.jsonl   # one {"d": "<token delta>"} per line, for replay tests
"""

from __future__ import annotations

import json
import re
import shutil
import time
import uuid
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any

ID_RE = re.compile(r"^[a-f0-9]{8,32}$")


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


class Library:
    def __init__(self, root: Path) -> None:
        self.root = Path(root)
        self.root.mkdir(parents=True, exist_ok=True)

    def new_id(self) -> str:
        return uuid.uuid4().hex[:12]

    def _dir(self, library_id: str) -> Path:
        if not ID_RE.match(library_id):
            raise ValueError("invalid library id")
        path = (self.root / library_id).resolve()
        if self.root.resolve() not in path.parents:
            raise ValueError("invalid library id")
        return path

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
        d.mkdir(parents=True, exist_ok=True)
        (d / "svg.svg").write_text(svg, encoding="utf-8")
        if source_png:
            (d / "source.png").write_bytes(source_png)
        payload = dict(meta)
        payload.setdefault("id", library_id)
        payload.setdefault("created", time.time())
        payload["bytes"] = len(svg.encode("utf-8"))
        (d / "meta.json").write_text(json.dumps(payload, indent=2), encoding="utf-8")
        if trace:
            with (d / "trace.jsonl").open("w", encoding="utf-8") as fh:
                for item in trace:
                    fh.write(json.dumps(item, ensure_ascii=False) + "\n")
        return library_id

    def get(self, library_id: str) -> dict[str, Any] | None:
        try:
            d = self._dir(library_id)
        except ValueError:
            return None
        meta_path = d / "meta.json"
        if not meta_path.is_file() or not (d / "svg.svg").is_file():
            return None
        try:
            meta = json.loads(meta_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            return None
        meta["has_source"] = (d / "source.png").is_file()
        meta["url_svg"] = f"/api/library/{library_id}/svg"
        meta["url_source"] = f"/api/library/{library_id}/source"
        return meta

    def list(self, limit: int = 60) -> list[dict[str, Any]]:
        items: list[dict[str, Any]] = []
        if not self.root.is_dir():
            return items
        for child in self.root.iterdir():
            if not child.is_dir() or not ID_RE.match(child.name):
                continue
            meta = self.get(child.name)
            if meta:
                items.append(meta)
        items.sort(key=lambda m: m.get("created", 0), reverse=True)
        return items[:limit]

    def svg_path(self, library_id: str) -> Path | None:
        try:
            p = self._dir(library_id) / "svg.svg"
        except ValueError:
            return None
        return p if p.is_file() else None

    def source_path(self, library_id: str) -> Path | None:
        try:
            p = self._dir(library_id) / "source.png"
        except ValueError:
            return None
        return p if p.is_file() else None

    def delete(self, library_id: str) -> bool:
        try:
            d = self._dir(library_id)
        except ValueError:
            return False
        if not d.is_dir():
            return False
        shutil.rmtree(d, ignore_errors=True)
        return True

    def count(self) -> int:
        if not self.root.is_dir():
            return 0
        return sum(1 for c in self.root.iterdir() if c.is_dir() and ID_RE.match(c.name))
