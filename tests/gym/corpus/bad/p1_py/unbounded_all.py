"""Vela-seeded violation: N+1 DB calls inside loop."""

from __future__ import annotations

from typing import Any


def hydrate_orders(session: Any, order_ids: list[str]) -> list[Any]:
    out: list[Any] = []
    for oid in order_ids:
        out.append(session.get(oid))
    return out
