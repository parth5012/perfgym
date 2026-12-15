"""Seeded Ruff violations (unused import, eval S307, broad try/except/pass S110)."""

import json


def parse_unsafe(raw: str) -> object:
    try:
        return eval(raw)
    except Exception:
        pass
    return None
