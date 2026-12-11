# Agent Instructions (PerfGym)

## E2E Verification — test like Parth (do not stop at "tests pass")

Goal: prove the feature works end-to-end, the way Parth would manually.

### Default local verification (this machine)
1. Install/build if needed: `pnpm install` (only if deps missing), `pnpm build`.
2. Run real checks:
   - `pnpm test`
   - `node bin/perfgym.js --help` (CLI boots)
   - `node bin/perfgym-mcp.js` MCP stdio sanity: initialize + `tools/list` (must return perfgym tools)
3. For perf-loop changes, run the actual flow, not just unit tests:
   - `npx perfgym init` in a temp fixture/project (or use `demo/`/`examples/` as appropriate)
   - `perfgym baseline` then make/observe a mutation then `perfgym step`
   - confirm invariant gate, rule/lint output, metric delta, and rollback/checkpoint behavior with real command output/artifacts.
4. Report evidence: commands run, exit codes, key output lines, artifact paths. Never claim PASS without running it.

### Cross-repo lint + performance-ratchet verification (public repos, disposable worktrees)
Purpose: prove `perfgym lint`, the invariant gate, and the performance ratchet behave correctly on real, non-fixture code — not just the local fixtures. Run them in throwaway worktrees of Parth's public GitHub repos, deliberately break the rules, and confirm PerfGym catches and blocks the damage; then prove it accepts a real improvement.

Candidate public repos (`github.com/parth5012/<name>`):
- TypeScript (full AST rules + tier-1 typecheck): `Vela`, `OpenAgentsControl`, `t3-plugins`, `FleetPulse`, `artify-bharat-sih`
- Python: `FusionClip`, `warden`, `orca-marine-intelligence`, `voice-t3-relay`
- Rust: `texure`, `mrspace`
- Kotlin: `VelaVoice`

Hard rules:
1. Never mutate the primary checkout and never push/open a PR from a harness worktree.
2. Work only in disposable copies under `/tmp/opencode/perfgym-ratchet/<repo>-<utc>`. Fetch fresh; worktrees are cheap and reproducible.
3. Build the CLI first: `pnpm --dir /home/parth/projects/perfgym build`, then invoke it by absolute path: `PERFGYM="node /home/parth/projects/perfgym/bin/perfgym.js"`.
4. Scratch branches are named `perfgym/ratchet-check-<utc>` and are deleted after the run.

Setup (fresh clone + worktree):
```bash
REPO=Vela
UTC=$(date -u +%Y%m%dT%H%M%SZ)
ROOT=/tmp/opencode/perfgym-ratchet/$REPO-$UTC
git clone --depth 1 https://github.com/parth5012/$REPO.git "$ROOT/src"
git -C "$ROOT/src" worktree add -b "perfgym/ratchet-check-$UTC" "$ROOT/wt" HEAD
cd "$ROOT/wt"
$PERFGYM init --force
# edit .perfgym.yaml:
#   invariants.command -> the project's real test command (+ timeout_ms)
#   target.files       -> the module that will be mutated
#   rules              -> patterns for the repo's language
#   metrics            -> a deterministic local benchmark command
$PERFGYM baseline -s 5 --format json
```
If a local checkout already exists, use `git -C <checkout> worktree add "$ROOT/wt" -b perfgym/ratchet-check-$UTC origin/main` instead of cloning.

A) Break AST lint rules
- Configure and verify the pattern first. ast-grep patterns are structural and fail silently on a mismatch; the shipped `no-await-in-loops` pattern `for ($VAR of $ARR) { ... }` does **not** match a TS `for (const x of xs)` header. Use a pattern that does, e.g. `for (const $V of $A) { await $F($$$ARGS); }` (the await must be the loop body's only statement), and confirm it fires before trusting a clean report.
- TS/JS mutation under `target.files`: add `for (const row of rows) { await handle(row); }`, plus `x as any` (tier-1 reports `no-any-cast` as a disqualifier).
- Python/Rust: add the equivalent serial-await loop or avoidable full-collection scan, again with a pattern verified to match.
- Expect: `$PERFGYM lint --files <file> --format json` reports the exact rule id and penalty with `passed:false`; markdown `lint` exits `1` on any `error`-severity or disqualifying violation (warnings alone still exit `0`); `step` rejects or penalises the mutation. Zero matches is not a pass — fix the pattern or the mutation first.

B) Break the performance ratchet
- Insert a deliberate slowdown in the target file (timer/`setTimeout` await, busy loop, extra copy/allocation, N+1 query) or swap in a slower implementation of the benchmarked path.
- `$PERFGYM benchmark --metric <name> -s 5 --format json` -> current p50 worse than the stored baseline.
- `$PERFGYM step --files <file> --format json` -> negative delta beyond `--min-delta` (default `2.5`), no checkpoint.
- `$PERFGYM ci --format json` -> `passed:false` and exit `1`; this is the ratchet blocking the regression.
- `$PERFGYM status` shows the rejected step; add `--record-negative-memory` to `step` and check `$PERFGYM memory show`; `$PERFGYM rollback` restores the last approved state.

C) Prove the ratchet also accepts improvement
- Revert the bad mutation and apply a real optimisation (memoize, `Promise.all`, batched query, index use).
- Re-run `benchmark`, `step`, `ci`; expect a positive delta, a checkpoint, and `ci` exit `0`.
- `step` also enforces the `--min-delta` significance floor (default `2.5`) and the tail guard, so a small win can legitimately report `REVERTED`/non-significant while `ci` passes. Raise samples (not the threshold) until the improvement is real and stable; record the observed delta instead of forcing a checkpoint.

Never weaken a check to make it pass. If a metric is noisy, raise `-s`/`timeout_ms` or enable `requireChecksum`/`requireTimerStamp` instead of deleting metrics. Non-TS repos: pattern rules and the metric ratchet still apply; tier-1 typecheck is TypeScript-only, so record that limitation rather than reporting a pass.

Cleanup + evidence:
```bash
git -C "$ROOT/wt" status --porcelain   # record before removal
git -C "$ROOT/src" worktree remove --force "$ROOT/wt"
git -C "$ROOT/src" branch -D "perfgym/ratchet-check-$UTC"
rm -rf "$ROOT"
```
Persist evidence under `.tmp/ratchet-evidence/<repo>-<utc>/`: command lines, exit codes, `--format json` outputs, the `.perfgym.yaml`, and the diff of both the broken and the fixed file. Report repo, branch, each command + exit code, and pass/fail per step. Lint/ratchet changes are not DONE until at least one red run (violation/regression blocked) and one green run (improvement accepted) are demonstrated in a real repo worktree, in addition to `pnpm test`.

### Device / simulator / Android perf verification (MANDATORY routing)
When verification needs an Android emulator/device, app pairing, or on-device performance measuring:
- **NEVER spawn/start an Android emulator, ADB server, or install emulator tooling on a Debian/low-RAM worker box.** This host is not capable.
- The **only Android device host is Parth's laptop `DESKTOP-IJO3ROS` (T3 environment `0f8b5665-9725-4688-948d-a35d93fddeb9`)**.
- If laptop T3 link is expired/unreachable, ask Parth to re-enable/re-link it (manual unblock). Do not fall back to local emulator.
- Once linked, run the test on the laptop via T3:
  - `t3_environment_links` to confirm laptop is linked.
  - `delegate_task` with `target.environmentId="0f8b5665-9725-4688-948d-a35d93fddeb9"` and a task that performs the device flow on that machine.
  - On the laptop session: call `device_open` with the laptop hostId/deviceId, then use the returned `agent-device` CLI for launch/relaunch, deep link, tap/text, screenshots, recording, perf capture. Use `device_screenshot` to inspect.
  - `ssh/simctl/adb` are fine on the laptop only for build/install/logs/port-forward or things agent-device cannot do (never for the interactive device control flow that device tools cover).
- End-to-end device flow to verify when relevant: boot/attach simulator on laptop -> install/launch target app/build -> pair/connect PerfGym measurement -> run the benchmark/profile -> capture metrics + screenshots/logs -> confirm pairing, performance numbers, and regression/pass-fail decision. Save artifacts and report paths.

### What "working" means
- CLI/MCP commands execute for real.
- Baseline/step loop produces a real fitness decision (checkpoint or rollback) with reason.
- Any device/perf claim is backed by a real run on the laptop device/simulator (not assumed).
