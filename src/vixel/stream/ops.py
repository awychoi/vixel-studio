"""Op constructors shared by the stream core and the tests.

Ops are plain dicts so they serialize straight into SSE payloads. The web
core replays them onto a live ``<svg>``.
"""

from __future__ import annotations

from typing import Any, Literal, TypedDict

OpKind = Literal["root", "open", "start", "attr", "grow", "text", "add", "close"]


class Op(TypedDict, total=False):
    k: OpKind
    name: str
    attrs: dict[str, str]
    value: str


def root(attrs: dict[str, str]) -> Op:
    return {"k": "root", "attrs": attrs}


def open_(name: str, attrs: dict[str, str] | None = None) -> Op:
    return {"k": "open", "name": name, "attrs": attrs or {}}


def start(name: str) -> Op:
    return {"k": "start", "name": name}


def attr(name: str, value: str) -> Op:
    return {"k": "attr", "name": name, "value": value}


def grow(name: str, value: str) -> Op:
    return {"k": "grow", "name": name, "value": value}


def text(value: str) -> Op:
    return {"k": "text", "value": value}


def add(name: str, attrs: dict[str, str]) -> Op:
    return {"k": "add", "name": name, "attrs": attrs}


def close(name: str) -> Op:
    return {"k": "close", "name": name}


def is_structural(op: dict[str, Any]) -> bool:
    """True for ops that change the tree shape (grow is a paint-only update)."""
    return op.get("k") != "grow"
