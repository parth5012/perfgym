# PerfGym Python Lint Pack (`perfgym:python-lint`)

Python lint pack for PerfGym projects: a shared Ruff base config, a committed
Ruff pin, and zero-dependency stdlib AST guard helpers. Installable from PyPI as
[`perfgym-py`](https://pypi.org/project/perfgym-py/).

## Files in this pack

| File | Purpose |
|------|---------|
| `pyproject.toml` | `perfgym-py` package metadata (hatchling build) |
| `ruff.base.toml` | Shared Ruff config (`extend = "ruff.base.toml"`), carries the generated pin |
| `ast_guards.py` | Standalone Python 3.11+ stdlib AST guard checker + CLI |
| `perfgym_py_guards/` | Importable Python package wrapper for the AST guards |
| `perfgym_py_guards/_ruff_pin.py` | Generated Ruff pin constants (do not edit by hand) |
| `scripts/update_ruff.py` | Regenerates the pin artifacts (idempotent) |
| `manifest.json` | Machine-readable rule IDs and config references |
| `samples/` | Good/bad fixtures used by the pack tests |

## Install

```bash
uv add perfgym-py
# or
pip install perfgym-py
```

The package ships exactly what the gate needs:

- `ast_guards` (top-level module) and `perfgym_py_guards` (importable API).
- `perfgym_py_guards/ruff.base.toml` as package data, reachable with
  `perfgym_py_guards.ruff_base_path()`.
- The Ruff pin: `perfgym_py_guards.RUFF_VERSION`,
  `RUFF_REQUIRED_VERSION` and `RUFF_CONSTRAINT` (`ruff==<version>`).

## Quick start

Use the installed base config and guards in a gate:

```bash
# The exact Ruff version pinned by the package (the config enforces the floor itself).
python -c "from perfgym_py_guards import RUFF_CONSTRAINT; print(RUFF_CONSTRAINT)"  # ruff==0.14.4
uv tool install "ruff==$(python -c 'from perfgym_py_guards import RUFF_VERSION; print(RUFF_VERSION)')"

# Ruff with the installed base config.
ruff check --config "$(python -c 'from perfgym_py_guards import ruff_base_path; print(ruff_base_path())')" src/

# AST guards (exit 0 clean, 1 on error-severity findings, 2 on I/O or syntax errors).
perfgym-py-guards --format json src/
python -m perfgym_py_guards src/
```

In your project's `ruff.toml` or `pyproject.toml`:

```toml
extend = "ruff.base.toml"

[lint]
# Add repo-specific rules or per-file ignores without copying the base list.
```

Or extend the installed copy directly:

```toml
extend = "/path/to/site-packages/perfgym_py_guards/ruff.base.toml"
```

## Ruff pin and the `update-ruff` flow

The Ruff version is a **committed-generated pin**. The single source of truth is
`perfgym_py_guards/_ruff_pin.py`; `ruff.base.toml` gets a generated
`required-version` floor from the same value.

```bash
cd packages/lint-packs/python

# Regenerate from the current pin (no-op when fresh - idempotent).
uv run --no-project scripts/update_ruff.py

# Bump the pin (then commit the generated diff).
uv run --no-project scripts/update_ruff.py --version 0.15.0

# Or read the Ruff version installed on PATH.
uv run --no-project scripts/update_ruff.py --from-installed

# CI guard: exit 1 when committed artifacts are stale.
uv run --no-project scripts/update_ruff.py --check
```

A bump is one generated diff: `_ruff_pin.py` plus the `required-version` line in
`ruff.base.toml`. Never edit either artifact by hand.

## Release

Policy (HITL #129): PyPI name `perfgym-py`, 0.1.0 start, 0.x during the pilot,
shared `X.Y.Z` across the release train, `workflow_dispatch` only, PyPI trusted
publishing (OIDC, no tokens), rollback by yanking (never unpublish). The bare
name `perfgym` stays reserved.

1. Bump `version` in `pyproject.toml` (and `manifest.json`) on a PR; run the gate.
2. Merge to `main`.
3. Dispatch the release workflow (dry run by default):

   ```bash
   gh workflow run release.yml
   # publish after the dry run is green:
   gh workflow run release.yml -f publish=true
   ```

The workflow gates first (`pnpm gym`, `pnpm test`, `pnpm typecheck`,
`pnpm lint`, `pnpm smoke:pack`), builds with `uv build`, then publishes via
`pypa/gh-action-pypi-publish` using OIDC. One-time setup: add a trusted
publisher for `perfgym-py` on PyPI pointing at this repo, workflow
`release.yml`, environment `pypi`.

To yank a bad release, use the PyPI web UI ("Yank") - files stay downloadable by
exact pin, so nothing is ever deleted.

Local pre-flight before dispatching (no credentials needed):

```bash
cd packages/lint-packs/python
uv build
uv venv .tmp/venv && uv pip install --python .tmp/venv dist/perfgym_py-*.whl
```

## Ruff select-set rationale

`ruff.base.toml` mirrors the Vela-proven baseline:

- **Core correctness & hygiene (`E`, `F`, `I`, `UP`, `B`, `SIM`, `RUF`, `ASYNC`)**: catches unused imports/variables, import ordering, modern Python syntax, bugbear footguns, simplifications, and async hazards.
- **Security subset (`S102`, `S104`–`S107`, `S110`, `S112`, `S301`, `S307`, `S311`, `S324`, `S501`, `S602`, `S603`, `S608`)**: blocks `exec`, `eval`, hardcoded secrets, `shell=True`, weak hashes, SQL string formatting, and silent `try/except/pass` without `S101` assert noise in tests.
- **Complexity & exception hygiene (`C901`, `TRY`, `EM`, `PGH`)**: enforces max McCabe complexity `10`, clean exception raising, and explicit `type: ignore` / `noqa` codes.
- **No `G001`–`G004`**: flake8-logging-format rules are explicitly excluded (`ignore = ["E501", "G001", "G002", "G003", "G004"]`) so structured/f-string logging does not generate noisy false positives.

## AST Guard Rules & Engine Decision (Map 17 Fog Resolution)

**Decision:** Phase 1 Python guards use **Python stdlib `ast` (`ast_guards.py`) + Ruff** rather than Semgrep or ast-grep.

- **Why stdlib `ast`:** Parses Python identically to CPython, handles scope/nesting (`for` / `async for` vs nested function scopes) and path-aware ownership (`db/session.py`, `config.py`) in `<5ms` with zero external binary/license requirements.
- **When to escalate to Semgrep:** Only when future Phase 2/3 rules require multi-hop inter-procedural taint tracking (source → sink across assignments/functions).

| Rule ID | Severity | What it catches | Source pattern |
|---------|----------|-----------------|----------------|
| `py-commit-outside-owner` | `error` | `session.commit()` / `db.commit()` outside session owner modules (`db/session.py`) | Vela `db/session.py` |
| `py-db-call-in-loop` | `error` | DB/ORM calls (`.execute`, `.query`, `.get`, `.find`, etc.) inside loops | Vela N+1 loop guard |
| `py-env-access` | `warning` | Direct `os.environ` / `os.getenv` outside `config.py` / `settings.py` | Vela `env-access` |

## Source-checkout (copy-paste) usage

```bash
ruff check --config ruff.base.toml src/
python3 ast_guards.py --format json src/
```
