"""Importable library surface for PerfGym Python AST guards (``perfgym-py``)."""

from __future__ import annotations

import importlib.util
import sys
from pathlib import Path

from ._ruff_pin import RUFF_CONSTRAINT, RUFF_REQUIRED_VERSION, RUFF_VERSION

_PACK_ROOT = Path(__file__).resolve().parent.parent

try:  # installed wheel: ``ast_guards.py`` ships as a top-level module
    from ast_guards import (
        GuardViolation,
        check_commit_outside_owner,
        check_db_call_in_loop,
        check_env_access,
        main,
        scan_file,
        scan_paths,
        scan_source,
    )
except ImportError:  # source checkout or a shadowing module: load the shipped script by path
    _GUARDS_PATH = _PACK_ROOT / "ast_guards.py"
    _SPEC = importlib.util.spec_from_file_location("_perfgym_ast_guards", _GUARDS_PATH)
    if _SPEC is None or _SPEC.loader is None:
        _err_msg = f"Failed to load Python AST guards module from {_GUARDS_PATH}"
        raise ImportError(_err_msg) from None
    _MOD = importlib.util.module_from_spec(_SPEC)
    sys.modules[_SPEC.name] = _MOD
    _SPEC.loader.exec_module(_MOD)

    GuardViolation = _MOD.GuardViolation
    check_commit_outside_owner = _MOD.check_commit_outside_owner
    check_db_call_in_loop = _MOD.check_db_call_in_loop
    check_env_access = _MOD.check_env_access
    scan_source = _MOD.scan_source
    scan_file = _MOD.scan_file
    scan_paths = _MOD.scan_paths
    main = _MOD.main


def ruff_base_path() -> Path:
    """Return the installed path of the shared ``ruff.base.toml`` base config."""
    candidates = (
        Path(__file__).resolve().parent / "ruff.base.toml",
        _PACK_ROOT / "ruff.base.toml",
    )
    for candidate in candidates:
        if candidate.is_file():
            return candidate
    _err_msg = "ruff.base.toml is not installed with perfgym-py"
    raise FileNotFoundError(_err_msg)


def ruff_base_text() -> str:
    """Return the shared Ruff base config as text (``extend = ...`` target)."""
    return ruff_base_path().read_text(encoding="utf-8")


__all__ = [
    "RUFF_CONSTRAINT",
    "RUFF_REQUIRED_VERSION",
    "RUFF_VERSION",
    "GuardViolation",
    "check_commit_outside_owner",
    "check_db_call_in_loop",
    "check_env_access",
    "main",
    "ruff_base_path",
    "ruff_base_text",
    "scan_file",
    "scan_paths",
    "scan_source",
]
