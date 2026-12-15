"""Owner module allowed to call commit()."""

from __future__ import annotations

from typing import Any


def commit_tx(session: Any) -> None:
    session.commit()
