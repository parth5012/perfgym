"""Session owner module: allowed to commit transactions."""

from __future__ import annotations

from typing import Any


def commit_unit_of_work(session: Any) -> None:
    session.commit()
