"""Vela-seeded Ruff violations (mutable default B006, eval S307, broad pass S110, unused F401)."""

import json


def handle_payload(items: list[str] = []) -> object:
    try:
        return eval(items[0])
    except Exception:
        pass
    return None
