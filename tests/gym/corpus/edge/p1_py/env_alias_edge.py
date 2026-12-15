"""Edge case: from os import environ alias must flag."""

from __future__ import annotations

from os import environ


def read_token() -> str | None:
    return environ.get("API_TOKEN")
