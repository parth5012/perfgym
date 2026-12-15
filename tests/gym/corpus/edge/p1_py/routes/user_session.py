"""Edge case: routes/user_session.py is NOT db/session.py and must still flag."""

from __future__ import annotations

from typing import Any


def finalize_order(session: Any) -> None:
    session.commit()
