"""Violation: direct os.environ read outside config module."""

from __future__ import annotations

import os


def read_secret() -> str:
    return os.environ["SECRET_KEY"]
