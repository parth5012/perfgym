from __future__ import annotations

from typing import Any


def fetch_batch(session: Any, stmt: Any) -> list[Any]:
    return list(session.scalars(stmt))
