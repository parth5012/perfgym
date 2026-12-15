"""Clean service module passing Ruff base (including f-string logging) and AST guards."""

from __future__ import annotations

import logging
from typing import Any

logger = logging.getLogger(__name__)


def load_users_batched(session: Any, user_ids: list[str]) -> list[Any]:
    logger.info(f"Loading {len(user_ids)} users in one query")
    return list(session.scalars(user_ids))
