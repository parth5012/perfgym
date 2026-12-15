# Full-Stack (TS + Python) Smoke Example

Demonstrates copy-paste adoption of both `perfgym:typescript-lint` and `perfgym:python-lint` behind one unified `perfgym.toml` gate.

## Files copied from PerfGym

| Local path | Copied from |
|---|---|
| `sgconfig.yml`, `rules/*.yml`, `eslint.config.mjs`, `.dependency-cruiser.cjs` | `packages/lint-packs/typescript/` |
| `ruff.base.toml`, `ast_guards.py` | `packages/lint-packs/python/` |
| `perfgym_gate.py` | `packages/lint-packs/templates/gate/perfgym_gate.py` |
| `scripts/gate.sh` | `packages/lint-packs/templates/gate/shims/gate.sh` |

## Run the gate

```bash
bash scripts/gate.sh
```

- Clean code exits `0` (`frontend-ast-grep`, `backend-ruff`, `backend-ast-guards`).
- Seeded violations (`try {} catch (e) {}` in `frontend/src/index.ts` and loop `session.get(...)` in `backend/src/app.py`) exit `1` with `ts-empty-catch` and `py-db-call-in-loop`.
