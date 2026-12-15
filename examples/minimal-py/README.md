# Minimal Python Smoke Example

Demonstrates copy-paste adoption of `perfgym:python-lint` (`ruff.base.toml` + `ast_guards.py`) + `perfgym_gate.py`.

## Files copied from PerfGym

| Local path | Copied from |
|---|---|
| `ruff.base.toml`, `ast_guards.py` | `packages/lint-packs/python/` |
| `perfgym_gate.py` | `packages/lint-packs/templates/gate/perfgym_gate.py` |
| `scripts/gate-py.sh` | `packages/lint-packs/templates/gate/shims/gate-py.sh` |

## Run the gate

```bash
bash scripts/gate-py.sh
```

- Clean code exits `0` (`[PASS] py-ruff`, `[PASS] py-ast-guards`).
- Seeded violation (`session.commit()` inside `src/service.py`) exits `1` with `py-commit-outside-owner`.
