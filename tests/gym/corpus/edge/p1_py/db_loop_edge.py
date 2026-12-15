"""Edge case: batched loop iterable must NOT flag; comprehension body MUST flag."""

from __future__ import annotations

from typing import Any


def edge_queries(session: Any, ids: list[str]) -> list[Any]:
    batched = [row for row in session.scalars(ids)]
    nested = [session.get(i) for i in ids]
    return batched + nested
