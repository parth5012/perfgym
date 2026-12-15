# PerfGym Gym Corpus (`tests/gym/corpus/`)

Verification corpus for `perfgym:typescript-lint`, `perfgym:typescript-perf`, and `perfgym:python-lint` (`#119`).

## Layout

```text
tests/gym/corpus/
├── expected.json                 # Master index of packs (p1_ts, p1_py) and rule IDs
├── rules/<ruleId>/expected.json  # Machine-readable expectations per rule (good / bad / edge)
├── good/{p1_ts,p1_py}/           # Must produce 0 false positives (FP = 0)
├── bad/{p1_ts,p1_py}/            # Seeded Vela & pack violations (100% recall required)
└── edge/{p1_ts,p1_py}/           # Exact file + ruleId + 1-based line matches (#116 contract)
```

## Expectation Contract

Each `rules/<ruleId>/expected.json` defines:
- `pack`: `"p1_ts"` or `"p1_py"`
- `engine`: `"ast-grep"` | `"perfgym-linter"` | `"python-ast"` | `"ruff"`
- `good`: relative corpus paths where this rule must record `0` hits
- `bad`: array of `{ "file", "ruleId", "line" }` (1-based line) expected to trigger
- `edge`: array of `{ "file", "ruleId", "line" }` (1-based line) pinning tricky syntax/boundary cases
