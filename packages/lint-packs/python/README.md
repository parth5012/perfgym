# PerfGym Python Lint Pack (`perfgym:python-lint`)

Copy-paste v0 lint pack for Python projects: a shared Ruff base config and zero-dependency stdlib AST guard helpers.

## Files in this pack

| File | Purpose |
|------|---------|
| `ruff.base.toml` | Shared Ruff config (`extend = "ruff.base.toml"`) |
| `ast_guards.py` | Standalone Python 3.11+ stdlib AST guard checker + CLI |
| `perfgym_py_guards/` | Importable Python package wrapper for the AST guards |
| `manifest.json` | Machine-readable rule IDs and config references |

## Ruff select-set rationale

`ruff.base.toml` mirrors the Vela-proven baseline:

- **Core correctness & hygiene (`E`, `F`, `I`, `UP`, `B`, `SIM`, `RUF`, `ASYNC`)**: catches unused imports/variables, import ordering, modern Python syntax, bugbear footguns, simplifications, and async hazards.
- **Security subset (`S102`, `S104`–`S107`, `S110`, `S112`, `S301`, `S307`, `S311`, `S324`, `S501`, `S602`, `S603`, `S608`)**: blocks `exec`, `eval`, hardcoded secrets, `shell=True`, weak hashes, SQL string formatting, and silent `try/except/pass` without `S101` assert noise in tests.
- **Complexity & exception hygiene (`C901`, `TRY`, `EM`, `PGH`)**: enforces max McCabe complexity `10`, clean exception raising, and explicit `type: ignore` / `noqa` codes.
- **No `G001`–`G004`**: flake8-logging-format rules are explicitly excluded (`ignore = ["E501", "G001", "G002", "G003", "G004"]`) so structured/f-string logging does not generate noisy false positives.

### Extend instead of forking

In your project's `ruff.toml` or `pyproject.toml`:

```toml
extend = "ruff.base.toml"

[lint]
# Add repo-specific rules or per-file ignores without copying the base list.
```

## AST Guard Rules & Engine Decision (Map 17 Fog Resolution)

**Decision:** Phase 1 Python guards use **Python stdlib `ast` (`ast_guards.py`) + Ruff** rather than Semgrep or ast-grep.

- **Why stdlib `ast`:** Parses Python identically to CPython, handles scope/nesting (`for` / `async for` vs nested function scopes) and path-aware ownership (`db/session.py`, `config.py`) in `<5ms` with zero external binary/license requirements.
- **When to escalate to Semgrep:** Only when future Phase 2/3 rules require multi-hop inter-procedural taint tracking (source → sink across assignments/functions).

| Rule ID | Severity | What it catches | Source pattern |
|---------|----------|-----------------|----------------|
| `py-commit-outside-owner` | `error` | `session.commit()` / `db.commit()` outside session owner modules (`db/session.py`) | Vela `db/session.py` |
| `py-db-call-in-loop` | `error` | DB/ORM calls (`.execute`, `.query`, `.get`, `.find`, etc.) inside loops | Vela N+1 loop guard |
| `py-env-access` | `warning` | Direct `os.environ` / `os.getenv` outside `config.py` / `settings.py` | Vela `env-access` |

## Copy-paste usage

```bash
ruff check --config ruff.base.toml src/
python3 ast_guards.py --format json src/
```
