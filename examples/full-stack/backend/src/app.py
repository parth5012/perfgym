from __future__ import annotations

from typing import Any


def list_items(session: Any, stmt: Any) -> list[Any]:
    return list(session.scalars(stmt))
