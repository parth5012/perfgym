#!/usr/bin/env bash
set -euo pipefail
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# Prefer a working python3; fall back to python (some hosts ship a broken python3 stub).
if python3 -c 'import sys' >/dev/null 2>&1; then PY=python3; else PY=python; fi
exec "$PY" "$ROOT_DIR/perfgym_gate.py" --root "$ROOT_DIR" --config perfgym.toml "$@"
