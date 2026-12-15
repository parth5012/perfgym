"""Vela-seeded violation: commit called outside db/session.py owner."""

from __future__ import annotations

from typing import Any


def persist_graph_node(session: Any, node: dict[str, str]) -> None:
    session.add(node)
    session.commit()
