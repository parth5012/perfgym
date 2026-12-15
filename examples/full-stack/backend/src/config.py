from __future__ import annotations

import os


def get_port() -> str:
    return os.getenv("PORT", "8000")
