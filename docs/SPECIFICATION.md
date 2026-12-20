# PerfGym Technical Specification

## 1. Declarative Schema (`.perfgym.yaml`)

Every repository defines its optimization target through `.perfgym.yaml`.

```yaml
version: "1.0"
target:
  name: string
  language: "typescript" | "javascript" | "python" | "go" | "kotlin" | "rust"
  files: string[]

invariants:
  command: string
  timeout_ms?: number

rules:
  - id: string
    message: string
    severity: "error" | "warning"
    penalty: number
    pattern: string

metrics:
  - name: string
    command: string
    goal: "minimize" | "maximize"
    weight: number
    require_checksum?: boolean  # strict opt-in: re-collect/fail on a missing or mismatched blackhole() checksum (FLAW-10)
    require_timer_stamp?: boolean  # per-metric override over benchmark.timer_stamps (camelCase: requireTimerStamp) (FLAW-09)

agent_budget:
  max_iterations?: number
  rollback_on_failure?: boolean
  negative_memory_size?: number  # bounds the negative memory (failed strategies), default 5

benchmark:
  warmup_iterations?: number  # discarded warm-up spawns before sampling; default 5, range 0-20
  timer_stamps?: "auto" | "required" | "disabled"  # global timer-stamp policy; default "auto" (camelCase: timerStamps)

components:
  - name: string
    selector: string
    metric: "render_duration_ms" | "wasted_renders" | "phase_count"
    threshold: number
```

**Warm-up isolation & immutable timers.** Before the first measured sample the
runner executes `benchmark.warmup_iterations` (default 5, clamped 0–20)
*discarded* process spawns with an identical command and environment; their
outputs are never stored or counted. Every spawn is additionally injected —
automatically, with no opt-in — with `TIMER_BOOTSTRAP_SOURCE` via
`NODE_OPTIONS=--import data:text/javascript,...` before user code loads,
freezing `Date`, `Date.prototype.getTime`, `globalThis.performance`,
`process.hrtime` and `process.hrtime.bigint` (originals reachable through the
documented escape hatch `globalThis.__perfgymOriginalTimers`), and flushing a
monotonic before/after `__perfgym_stamp__{...}` line synchronously to fd 2 on
process exit. To prevent user code from stripping the exit stamp listener, the
bootstrap wraps `process.removeAllListeners`, `process.removeListener`, and
`process.off` (covering prototype-child receivers such as `Object.create(process)`)
and locks those own-properties on `process` via
`Object.defineProperty` (`writable: false`, `configurable: false`) without
mutating `EventEmitter.prototype` globally, so `stampOnExit` survives
`process.removeAllListeners("exit")`, `process.removeAllListeners()`,
`process.removeAllListeners(undefined)`, `process.removeListener("exit", fn)`,
and `process.off("exit", fn)` (with `stampOnExit` kept in place rather than
re-added). Any tampered, zero-elapsed (`after <= before`),
or non-monotonic stamp unconditionally rejects the sample and re-collects it
within the shared `sampleCount` re-collection budget.

**Hybrid timer-stamp policy (`benchmark.timer_stamps` & `metrics[].require_timer_stamp`).**
`TimerStampPolicy` supports `"auto" | "required" | "disabled"`, configured
globally via `benchmark.timer_stamps` (or `benchmark.timerStamps`, defaulting
to `"auto"` when omitted or invalid) and overridden per metric by boolean
`metrics[].require_timer_stamp` (or `metrics[].requireTimerStamp`).
`resolveTimerStampRequirement(globalPolicy, metricFlag)` resolves an explicit
per-metric boolean first (`true` requires stamps; `false` disables missing-stamp
rejection); otherwise `"required"` resolves to `true`, `"disabled"` to `false`,
and `"auto"` / `undefined` to `undefined`:
- **Runtime-evidence `"auto"` mode (`undefined`, default):** `runBenchmark`
  tracks `sawStamp` across warm-up spawns and measured samples. Because
  `NODE_OPTIONS` is inherited by child processes (covering direct `node`,
  `npm run`, shell wrappers, and Node shebang scripts), any spawn emitting
  `__perfgym_stamp__` sets `sawStamp = true`. Once armed, any subsequent
  measured sample missing a stamp is rejected and re-collected within the shared
  `sampleCount` budget (tracked by `missingStampRejections`, failing on budget
  exhaustion with a distinct `"missing required timer stamp"` error). Non-Node
  commands (e.g., Python, Rust, Go, Kotlin, or shell `echo`) ignore
  `NODE_OPTIONS`, never emit `__perfgym_stamp__`, and pass unaffected under
  `"auto"` with `BenchmarkDistribution.timerStampsVerified` left unset
  (`undefined`).
- **`"required"` (`true`):** Every measured sample must emit a valid
  `__perfgym_stamp__`; missing stamps increment `missingStampRejections` and
  trigger re-collection until accepted or budget-exhausted.
- **`"disabled"` (`false`):** Missing stamps are permitted even if warm-up
  spawns or earlier samples emitted stamps, while present-stamp validation
  (`areTimerStampsValid`) remains unconditional so any tampered, zero-elapsed,
  or non-monotonic stamp is still rejected.
- **Verification & checksum non-exemption:** `BenchmarkDistribution.timerStampsVerified`
  is set to `true` only when every accepted measured sample carried a valid
  `__perfgym_stamp__`. Stamp verification runs before stdout parsing and
  checksum checks, so a valid `blackhole()` checksum never exempts a sample from
  a missing required timer stamp.
- **Documented & residual limits:** Each sample is a separate process spawn, so
  in-process V8 JIT warm-up remains the harness's responsibility. Non-Node
  commands are unaffected by `NODE_OPTIONS` under `"auto"` and `"disabled"`.
  Pre-existing `--require` / `-r` preloads in `NODE_OPTIONS` run before
  `--import` and are rejected fail-closed (`hasNodeRequirePreload`). Residual
  ways a Node child can still suppress `__perfgym_stamp__` emission (while
  frozen timer surfaces remain un-modifiable) are fatal signal termination
  (`SIGKILL`, `SIGTERM`, `SIGINT`, `process.abort()`), `process.reallyExit()`
  (or `process._exit()` where available), closing fd 2, `process.emit` or
  `delete process._events.exit` manipulation, `process.prependListener` /
  `prependOnceListener` preemption, calling
  `EventEmitter.prototype.removeAllListeners.call(process, ...)` /
  `removeListener.call(process, ...)` / `off.call(process, ...)` directly, and Node runtimes lacking
  `process.getBuiltinModule` (< 20.16 / < 22.3), where the guard degrades to
  emitting no stamp rather than crashing child processes. Note also that
  `__perfgym_stamp__` proves stamp presence and monotonicity rather than
  cryptographic origin if a child both bypasses the exit hook and writes a
  forged stamp line.

**Black-hole sink & checksum verification (FLAW-10).** A benchmark command whose
metric value is never consumed may be eliminated by V8's dead-code elimination,
silently reporting a wrong (often all-zero) number. Metric scripts can defend
against this by consuming the value through `blackhole(value)` (exported from
the core entry, `packages/core/src/index.ts`; benchmark scripts inside this
repository import it as `import { blackhole } from "@perfgym/core"`, resolved
by the TS/Vite path aliases — the root package now ships an `exports` map for
`.` and `./bench`, but type declarations are not yet emitted by the build, so
alias-free TypeScript consumption is still limited): the sink
returns the value
unchanged and, on process exit, publishes an FNV-1a checksum of it on stderr
(`__perfgym_checksum__{...}`). The runner verifies the published checksum
against the value parsed from stdout and re-collects a mismatching or missing
sample within the same budget as a bad timer stamp. The sunk value must be the
value the benchmark reports as the metric: for an execution-time metric, sink
the reported elapsed value itself — sinking only the computation's payload
publishes a checksum of a different value, which a `require_checksum` run
rejects as a mismatch (decoupling the sink from the reported metric is
deferred to the packaging/policy follow-ups). Set
`metrics[].require_checksum: true` to enforce this strictly (the run fails
with a clear error when the budget is exhausted); without it, a sample with no
checksum still runs but is reported as `dceSusceptible` (surfaced in markdown
and JSON reports), and a distribution whose samples all collapse to ~0 is
flagged `suspect`.

---

## 2. Mathematical Objective Function

The fitness function evaluates whether an agent's code change should be kept:

$$\text{Score}(M) = \begin{cases}
-\infty & \text{if Invariant Tests Fail} \\
\sum_{i} w_i \cdot \Delta_i - \sum_{j} P_j & \text{if Invariants Pass}
\end{cases}$$

Where:
- $w_i$: Normalized weight of metric $i$.
- $\Delta_i$: Percentage improvement in metric $i$ relative to baseline.
- $P_j$: Penalty value for each violated AST pattern rule $j$.

---

## 3. CLI Command Specification

### `perfgym init`
Generates a starter `.perfgym.yaml` with language detection. With `--stack <typescript|python|fullstack|auto>` it also scaffolds the Phase 1 lint packs, the generic gate (`perfgym.toml`, `perfgym_gate.py`, `scripts/gate-*.sh`) and `.perfgym/manifest.toml` (pack versions, pins, sha256 checksums); `--dry-run` prints the write plan without touching disk.

### `perfgym doctor`
Re-reads `.perfgym/manifest.toml` and compares it against the pack sources shipped with this perfgym and the project's committed gate floors. Reports one line per problem with a fix hint: stale gate engine, stale pack, lowered floors, missing pins, plus modified/missing files and checksums. It also verifies the PerfGym dependency pins declared by the project (`package.json` for npm, `requirements.txt`/`pyproject.toml` for pip) against the local release-train versions; `--registry` additionally checks them against the published npm/PyPI versions, best-effort (offline or unpublished is reported as unavailable, never as a problem). `--format json` emits the same report as a document. Exit codes: `0` clean, `1` problems found, `2` missing or invalid manifest.

### `perfgym update`
Moves a scaffolded project to the pack versions this perfgym ships, without hand-editing generated files. Built on the same manifest seam as `init --stack` and `doctor`. It classifies every file by three hashes (base from the manifest, local on disk, source from the pack): upstream-only changes are applied, local-only changes are kept, and when both sides changed the local file is preserved with the upstream copy written to `.perfgym/conflicts/<path>` (no `--force` clobber). Files the new pack no longer ships are deleted with their pins, and the manifest is rewritten atomically with stable order. Comparisons are LF-normalised, so a CRLF checkout is not drift. It previews by default (`--dry-run` is the default); `--yes` applies. `--format json` emits the plan (per-file action, hashes and line-diff counts) and the applied summary. Exit codes: `0` clean or applied, `1` conflicts (never auto-applied), `2` missing or invalid manifest.

### `perfgym baseline`
Runs the target test suite and benchmark command to record baseline scores. Stores state in `.perfgym/state.json`.

### `perfgym step`
Evaluates the currently active mutation:
1. Runs invariant command. If it fails, exits with non-zero and prints test errors.
2. Runs AST linter on modified files.
3. Runs benchmark command and calculates $\Delta\%$.
4. Computes total fitness score.

### `perfgym rollback`
Restores the sandbox worktree to the latest approved commit.

---

## 4. MCP Server Interface

Exposes tools for autonomous coding agents:

```json
{
  "name": "perfgym_eval",
  "description": "Evaluate current code changes against invariants, linters, and performance benchmarks",
  "inputSchema": {
    "type": "object",
    "properties": {
      "target": { "type": "string" }
    }
  }
}
```
