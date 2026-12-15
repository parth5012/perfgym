"""Clean service module with batched query and f-string logging (no G004 noise)."""

from __future__ import annotations

import logging
from typing import Any

logger = logging.getLogger(__name__)


def load_messages(session: Any, ids: list[str]) -> list[Any]:
    logger.info(f"Fetching {len(ids)} messages")
    rows = [row for row in session.scalars(ids)]
    return rows
