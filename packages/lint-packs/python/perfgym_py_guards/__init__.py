"""Importable library surface for PerfGym Python AST guards."""

from __future__ import annotations

import importlib.util
import sys
from pathlib import Path

_GUARDS_PATH = Path(__file__).resolve().parent.parent / "ast_guards.py"
_SPEC = importlib.util.spec_from_file_location("_perfgym_ast_guards", _GUARDS_PATH)
if _SPEC is None or _SPEC.loader is None:
    _err_msg = f"Failed to load Python AST guards module from {_GUARDS_PATH}"
    raise ImportError(_err_msg)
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

__all__ = [
    "GuardViolation",
    "check_commit_outside_owner",
    "check_db_call_in_loop",
    "check_env_access",
    "main",
    "scan_file",
    "scan_paths",
    "scan_source",
]
