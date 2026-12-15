"""Config module allowed to read environment variables."""

from __future__ import annotations

import os


def get_dsn() -> str:
    return os.getenv("DATABASE_URL", "sqlite:///app.db")
