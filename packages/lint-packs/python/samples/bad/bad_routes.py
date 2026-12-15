"""Seeded bad Python module violating Ruff + all 3 AST guards."""

from __future__ import annotations

import os
from typing import Any


def handle_items(session: Any, item_ids: list[str]) -> list[Any]:
    api_key = os.getenv("API_KEY", "")
    if not api_key:
        raise ValueError("missing API key")
    results: list[Any] = []
    for item_id in item_ids:
        results.append(session.get(item_id))
    session.commit()
    return results
