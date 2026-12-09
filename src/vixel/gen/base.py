"""Backend protocol shared by the demo (fake) and MLX generation paths."""

from __future__ import annotations

import threading
from collections.abc import Iterator
from dataclasses import dataclass, field
from typing import Protocol, runtime_checkable


class BackendUnavailable(RuntimeError):
    """Raised when a backend cannot be loaded (missing deps or weights)."""


class Busy(RuntimeError):
    """Raised when a job is requested while another one holds the slot."""

    def __init__(self, job_id: str | None = None) -> None:
        super().__init__("a job is already running")
        self.job_id = job_id


@dataclass(frozen=True)
class GenerationParams:
    temperature: float = 0.2
    max_tokens: int = 20000
    seed: int | None = None

    def normalized(self) -> GenerationParams:
        t = min(max(float(self.temperature), 0.0), 1.5)
        m = min(max(int(self.max_tokens), 256), 30000)
        seed = None if self.seed is None else int(self.seed)
        return GenerationParams(temperature=t, max_tokens=m, seed=seed)


@dataclass(frozen=True)
class PreparedImage:
    """The exact 2048x2048 RGB canvas the model sees, plus identity for caching."""

    png: bytes
    sha256: str
    width: int
    height: int
    original_width: int = 0
    original_height: int = 0


@dataclass
class GenChunk:
    """One decoded step. `text` is a delta, never cumulative."""

    text: str
    tokens: int = 1
    first: bool = False
    meta: dict = field(default_factory=dict)


@runtime_checkable
class Backend(Protocol):
    id: str

    def load(self) -> None: ...

    def ready(self) -> bool: ...

    def describe(self) -> dict: ...

    def generate(
        self,
        image: PreparedImage | None,
        params: GenerationParams,
        cancel: threading.Event,
    ) -> Iterator[GenChunk]: ...
