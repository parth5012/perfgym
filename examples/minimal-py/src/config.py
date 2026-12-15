from __future__ import annotations

import os


def get_env_name() -> str:
    return os.getenv("APP_ENV", "dev")
