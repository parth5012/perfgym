# Minimal TypeScript Smoke Example

Demonstrates copy-paste adoption of `perfgym:typescript-lint` + `perfgym_gate.py`.

## Files copied from PerfGym

| Local path | Copied from |
|---|---|
| `sgconfig.yml`, `rules/*.yml` | `packages/lint-packs/typescript/` |
| `eslint.config.mjs`, `.dependency-cruiser.cjs` | `packages/lint-packs/typescript/` |
| `perfgym_gate.py` | `packages/lint-packs/templates/gate/perfgym_gate.py` |
| `scripts/gate-ts.sh` | `packages/lint-packs/templates/gate/shims/gate-ts.sh` |

## Run the gate

```bash
bash scripts/gate-ts.sh
```

- Clean code exits `0` (`[PASS] ts-ast-grep (ast-grep): 0 findings`).
- Seeded violation (`export let leaked = 1;`) exits `1` with `ts-single-owner@1`.
