# PerfGym Lint Pack Gym & Champion Baseline

Automated scoring gate and frozen champion baseline for `perfgym:typescript-lint`, `perfgym:typescript-perf`, and `perfgym:python-lint` (`#116`, `#120`).

## Scoring Contract (`#116` Sign-Off)

- **Reporting unit:** Per-rule `TP / FP / FN / Edge / medianMs / deltaVsChampion`.
- **Correctness gates:**
  - `FP = 0` on every good fixture and safe decoy line.
  - `100%` recall (`FN = 0`) on every seeded bad fixture.
  - Exact `file + ruleId + 1-based line` match on every edge fixture.
- **Timing gate:**
  - `1` warmup run + median of `N = 5` timed runs per rule.
  - Fails if `candidate_median_ms > champion_median_ms * 1.20` **and** `(candidate_median_ms - champion_median_ms) > 15ms`.

## Champion Freeze & Promote Policy

- The frozen reference results live in [`tests/gym/champion-baseline.json`](./champion-baseline.json).
- CI runs `pnpm gym` read-only and **never** auto-updates the champion baseline.
- To promote a faster or newly added rule pack into the champion baseline:
  1. Ensure all correctness and timing gates pass (`pnpm gym`).
  2. Run `pnpm gym:promote` locally.
  3. Commit the updated `tests/gym/champion-baseline.json` in a reviewed PR with the before/after table.
  - `--promote` refuses with exit code `1` if any rule fails correctness or exceeds the timing ceiling.
