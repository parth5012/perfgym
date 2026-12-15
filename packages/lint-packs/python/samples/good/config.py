"""Config boundary: allowed to read environment variables."""

from __future__ import annotations

import os


def get_database_url() -> str:
    return os.getenv("DATABASE_URL", "sqlite:///local.db")
