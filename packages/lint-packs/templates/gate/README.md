# PerfGym Generic Gate Engine & Templates (`perfgym.toml`)

Parameterised gate engine (`perfgym_gate.py`) replacing repo-specific scripts with a single `perfgym.toml`-driven entrypoint (`#121`).

## Exit-Code Contract

| Exit Code | Meaning |
|-----------|---------|
| `0` | All enabled steps passed and all floors are monotonic vs `--base-ref` |
| `1` | Findings reported (Ruff / ast-grep / Python AST guards / command) or a floor was lowered |
| `2` | Misconfiguration (missing `perfgym.toml`, invalid TOML, invalid step config, missing `floors_file`) |

## Features

- **Stack steps (`[[steps]]`)**: Supports `ast-grep`, `ruff`, `python-ast`, `perfgym-lint`, and arbitrary `command` steps with `paths` and `enabled` toggles.
- **Changed-lines Ruff mode (`changed_lines_only = true`)**: Computes added/modified lines via `git diff --unified=0 <base-ref>` + untracked files so legacy lines outside the PR diff do not block while new/edited lines must be clean.
- **Monotonic floors (`[floors]` / `gate.floors_file`)**: Compares current numeric floors against committed `git show <base-ref>:...`; lowering or removing a committed floor fails with exit `1`.

## Templates included

- `perfgym_gate.py` — Standalone Python 3.11+ engine (zero external Python deps).
- `perfgym.toml.tmpl` — Starter `perfgym.toml`.
- `shims/gate.sh`, `shims/gate-ts.sh`, `shims/gate-py.sh` — Thin POSIX wrapper shims.
- `.pre-commit-config.yaml.tmpl` — Local pre-commit hook template.
- `ci-gate.yml.tmpl` — GitHub Actions workflow template.
- `../ci/` — data-driven CI caller templates (`manifest.json` mapping): a GitHub caller for the reusable `.github/workflows/perfgym-gate.yml` workflow and a Woodpecker pipeline; scaffolded by `perfgym init`, kept as user-owned files.
