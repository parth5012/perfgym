# 🏛️ PerfGym Architecture Decision Records (ADRs)

This document records the architectural decisions, context, tradeoffs, and rationale established during the design and grilling sessions for **PerfGym**.

---

## ADR-001: Subsystem Wayfinder Maps Hierarchy
* **Status:** Accepted
* **Context:** Determining whether PerfGym's development roadmap should be a single monolithic issue map or broken down into subsystem-level maps.
* **Decision:** Split roadmap into 4 discrete Wayfinder Maps (one per core subsystem):
  1. Map 1 (#1): Workspace Sandbox & Rollback Sentinel
  2. Map 2 (#6): AST Pattern Linter & Anti-Cheating Gate
  3. Map 3 (#11): Invariant & Deterministic Fitness Pipeline
  4. Map 4 (#16): CLI Runner, Agent MCP Server & Autonomous Loop
* **Rationale:** Reduces coordination blast radius, allows parallel autonomous agent dispatch, and isolates subsystem frontiers.

---

## ADR-002: AST Pattern Linter Binding Engine
* **Status:** Accepted
* **Context:** Choosing between spawning `@ast-grep/cli` as an external subprocess vs embedding `@ast-grep/napi` in-process Node bindings.
* **Decision:** Embed `@ast-grep/napi` Tree-Sitter direct Node bindings.
* **Rationale:** Spawning Node/Rust subprocesses for every step adds 150-300ms overhead. Direct napi in-process scanning runs in <10ms, enabling sub-second step evaluations during rapid agent hill-climbing loops.

---

## ADR-003: Workspace Driver Seam and Dual Adapters
* **Status:** Accepted
* **Context:** Providing reliable filesystem and git isolation for agent mutations while ensuring tests do not touch actual git repos.
* **Decision:** Define a `WorkspaceDriver` interface with two concrete adapters:
  1. `GitWorktreeDriver`: Production adapter managing git worktrees, commit-per-win, and `git reset --hard` rollbacks.
  2. `InMemorySandboxDriver`: Test adapter using an in-memory `Map<string, string>` file map.
* **Rationale:** Satisfies the deep module seam rule ($N \ge 2$ real adapters). Enables fast (<5ms) unit testing of sandbox coordinators without disk or git subprocess overhead.

---

## ADR-004: Worktree Location & Base Working Tree Dirty State
* **Status:** Accepted (Affirmed in #21 Grilling Session)
* **Context:** Handling where worktrees are allocated, disk budget caps, and what to do if the developer's main working tree has uncommitted edits.
* **Decision:**
  - Worktrees are allocated in `.perfgym/worktrees/run-<id>/` by default, configurable in `.perfgym.yaml` (including support for OS temp directories).
  - **Dirty Base Working Tree Policy:** Worktrees branch directly off `HEAD` (`git worktree add <dir> HEAD`). Unstaged/uncommitted files in the main working tree are ignored and untouched, ensuring zero risk of data loss, stash conflicts, or dirty state pollution.
  - **Worktree Disk Budget & Quota:** Maximum disk cap of 2GB affirmed for `.perfgym/worktrees`. Full background disk calculation and LRU eviction are assigned to the CLI Runner & GC cohort (Map 4, #16), while atomic worktree pruning on stale recovery is implemented in Map 1.
* **Rationale:** Developers frequently run agents while experimenting on dirty branches. Never auto-stash or touch the user's active editor files. Enforcing a 2GB LRU cap avoids unbounded disk consumption across extended agent runs.

---

## ADR-005: Rollback Mechanism (Commit-Per-Win & Hard Reset)
* **Status:** Accepted
* **Context:** How to guarantee sub-30ms atomic rollbacks when an agent introduces a performance regression or broken invariant.
* **Decision:**
  - On every accepted step, commit to the isolated worktree branch: `git commit -am "perfgym(step): mutation #N"`.
  - On failure or regression: execute `git reset --hard HEAD && git clean -fd`.
* **Rationale:** Built-in git commands are rock-solid, handle directory additions/deletions atomically, and execute in under 30ms.

---

## ADR-006: Anti-Cheating Rule Actions & Configurable Thresholds
* **Status:** Accepted
* **Context:** Handling agent attempts to bypass compiler checks (e.g. injecting `// @ts-ignore`, `// @ts-nocheck`, or cast to `any`).
* **Decision:** Rules define `action: "disqualify" | "penalize"` in `.perfgym.yaml`:
  - `action: "disqualify"` (default for type suppression): Instantly sets $\text{Score} = -\infty$ and triggers rollback.
  - `action: "penalize"`: Deducts scalar penalty points $P_j$ from fitness percentage score.
* **Rationale:** Absolute zero-tolerance for compiler sabotage prevents agents from cheating the fitness function, while still allowing custom heuristic rules to apply softer penalties.

---

## ADR-007: Two-Tier Typechecking Strategy
* **Status:** Accepted
* **Context:** Balancing type safety against step latency (full `tsc --noEmit` takes 3-8s).
* **Decision:**
  - **Tier 1 (Per-Step):** Sub-50ms syntax, import, and type-suppression scan via Biome/Oxlint/AST patterns during each hill-climbing step.
  - **Tier 2 (Pre-Promotion):** Full project `tsc --noEmit` runs once before committing/promoting the winning branch into the user's workspace.
* **Rationale:** Keeps the inner agent mutation loop sub-second (~300-500ms total), while guaranteeing 100% type soundness before final merge.

---

## ADR-008: Invariant Flakiness & Retries Policy
* **Status:** Superseded by ADR-020 (zero-tolerance, no retries)
* **Context:** Handling sporadic test runner flakiness without accepting broken code.
* **Decision:** Configurable in `.perfgym.yaml` target settings via `invariants.retries: 0 | 1 | 2` (default 0).
* **Rationale:** Strict zero-tolerance by default ensures no regression leaks; configurable retries allow teams with complex integration tests to guard against transient network or timing blips.

---

## ADR-009: Full Distribution Capture & Tail Latency Guard
* **Status:** Accepted
* **Context:** Whether to trim metric extremes (min/max) or measure full distributions.
* **Decision:**
  - Capture the full statistical distribution across $N$ samples: `p50`, `p90`, `p95`, `p99`, `min`, `max`, `stddev`.
  - Enforce a **Tail Guard Ceiling**: Mutations that improve the target metric (e.g. p50) but trigger an unacceptable blowout in `p99` or `max` exceeding the baseline threshold are strictly rejected.
* **Rationale:** Performance optimizations frequently introduce tail degradation (e.g. GC pauses, lock contention, unindexed cache evictions). Trimming extremes blinds the agent to catastrophic edge-case regressions.

---

## ADR-010: Fitness Normalization Formula (Percentage - Penalties)
* **Status:** Accepted
* **Context:** How to combine benchmark improvements and AST linter violations into a single scalar fitness gradient.
* **Decision:**
  $$\text{Score} = \Delta \%_{\text{metric}} - \sum_{j} P_j$$
  Where $\Delta \% = \frac{\text{baseline} - \text{current}}{\text{baseline}} \times 100$ (for minimization metrics) and $P_j$ are discrete penalty points.
* **Rationale:** Intuitively interpretable: a +25% speedup with a 10-point AST penalty results in a net score of +15. Any score $\le 0$ triggers a rollback.

---

## ADR-011: Dual-Tier MCP Server Interface
* **Status:** Accepted
* **Context:** Designing the Model Context Protocol (MCP) tool surface for external AI coding agents (Claude Code, OpenCode, Cursor, T3 Code).
* **Decision:** Expose a Dual-Tier toolset:
  - **Tier 1 (Deep Default):**
    - `perfgym_baseline`: Initializes target, reads specs, records baseline.
    - `perfgym_step`: Evaluates mutation, runs 4-stage cascade, auto-reverts or commits, returns gradient.
    - `perfgym_status`: Reports iteration history, best score, active worktree.
  - **Tier 2 (Granular Advanced):**
    - `perfgym_test`, `perfgym_lint`, `perfgym_benchmark`, `perfgym_rollback`.
* **Rationale:** Deep tools hide complex worktree mechanics from agents by default, minimizing hallucination and token waste, while granular tools allow advanced custom multi-agent orchestrators.

---

## ADR-012: Hybrid Autonomous LLM Driver & Format Toggle
* **Status:** Accepted
* **Context:** How the autonomous runner (`perfgym run`) drives LLMs and formats outputs.
* **Decision:**
  - **Driver:** Hybrid model supporting direct LLM API calls (Vercel AI SDK / OpenAI / Anthropic / Gemini / Ollama) with an optional `--driver cli` flag to delegate to local agent CLIs (OpenCode, Claude Code).
  - **Format Toggle:** All CLI commands and MCP responses support `--format markdown` (rich human/agent readable text with AST line citations and negative memory) and `--format json` (machine-readable structured schema).
* **Rationale:** Flexibility for both autonomous standalone operation and seamless MCP tool usage inside modern coding harness environments.

---

## ADR-013: Atomic Lockfile with Heartbeat, PID Liveness, and Stale Recovery
* **Status:** Accepted (Affirmed in #21 Grilling Session)
* **Context:** A naive check-then-write lockfile suffers from TOCTOU races and permanent deadlocks if an agent process is killed or crashes.
* **Decision:**
  - Use atomic file creation (`O_EXCL` via `proper-lockfile` or atomic `mkdir .perfgym/.lock.d/`).
  - Lock data contains `{ pid, runId, startTime, heartbeat }`.
  - Heartbeat updated every 5 seconds.
  - **Crash Recovery Policy (Auto-reclaim dead PID):** If lock timestamp/heartbeat > 30s old AND `process.kill(pid, 0)` confirms process is dead, the runner automatically reclaims the lock, logs a warning, prunes orphaned worktrees via `git worktree prune`, and recovers cleanly.
* **Rationale:** Eliminates concurrency races between agents and prevents permanent runner deadlocks from orphaned lockfiles.

---

## ADR-014: Strict Path Whitelist & Blast Radius Enforcement
* **Status:** Accepted (Hardened via Adversarial Review)
* **Context:** An agent could modify `tsconfig.json`, tamper with invariant test files, inject global `declare module` shims, or traverse paths outside the project.
* **Decision:**
  - `WorkspaceDriver.writeFile()` strictly verifies that every write target matches the normalized relative glob in `target.files` defined in `.perfgym.yaml`.
  - Path traversal sequences (`../`, absolute paths, symlink tricks) throw an instant `ERR_PATH_TRAVERSAL` error.
  - `tsconfig.json`, `package.json`, `.perfgym.yaml`, and invariant test directories are cryptographically hashed at baseline; any detected mutation immediately disqualifies the step.
* **Rationale:** Completely blocks agents from cheating the grader or escaping the designated mutation boundary.

---

## ADR-015: Frozen Grader Snapshot & Anti-Tampering Isolation
* **Status:** Accepted (Hardened via Adversarial Review)
* **Context:** Agents could mock benchmark endpoints or short-circuit test assertions inside the worktree to fake speedups.
* **Decision:**
  - Invariant tests and benchmark suites are copied to a read-only mirror directory (`.perfgym/.harness/`) at baseline initialization.
  - Test and benchmark executions run against this frozen harness referencing the worktree's source code, preventing the agent from modifying the test assertions or benchmark timing logic.
* **Rationale:** Separates the grader from the graded code, providing absolute integrity against mock-based cheating.

---

## ADR-016: Statistically Sound Metric Variance & Minimum Significance Delta
* **Status:** Accepted (Hardened via Adversarial Review)
* **Context:** $N=5$ samples are mathematically insufficient to compute a valid `p99`, and natural OS variance causes agents to game random noise wins or thrash on false rollbacks.
* **Decision:**
  - For small sample sizes ($N < 30$), replace naive `p99` with **Median Absolute Deviation (MAD)** and **Interquartile Range (IQR)**:
    $$\text{Tail Ceiling} = \text{Baseline}_{\text{Median}} + 3 \times \text{MAD}$$
  - **Minimum Significance Threshold ($\Delta_{\min} = 2.5\%$):** A mutation must improve performance by at least $2.5\%$ to be accepted, preventing noise accumulation drift.
  - Outliers exceeding $3 \times \text{MAD}$ during warmups are flagged and trigger an automatic re-sample.
* **Rationale:** Stops false rollbacks from OS thread jitter while preventing agents from accumulating noisy micro-deltas without algorithmic value.

---

## ADR-017: Deep Aggressive Rollback (`git clean -ffd` & Submodule Reset)
* **Status:** Accepted (Hardened via Adversarial Review)
* **Context:** `git clean -fd` ignores untracked ignored files and nested submodules, potentially leaking poisoned cache files across steps.
* **Decision:**
  - Rollback executes `git reset --hard HEAD && git clean -ffd` (double `-f` forces removal of untracked ignored files and directories).
  - Explicit submodule reset: `git submodule foreach --recursive git reset --hard`.
* **Rationale:** Guarantees 100% pristine worktree state across mutations in sub-30ms.

---

## ADR-018: Effect 4.0 for Typed Error Channels & Exception Safety
* **Status:** Accepted
* **Context:** Traditional Promise-based error handling relies on throwing untyped exceptions (`catch (err: any)`), leading to silent bug leaks, unhandled rejections, missed edge cases, and runtime crashes during agent execution loops.
* **Decision:**
  - Standardize on **Effect 4.0** (`effect` ^4.0.0) across all core subsystem interfaces and pipelines.
  - All domain errors are strictly modeled as tagged errors using `Data.TaggedError` (`PathTraversalError`, `SandboxLockBusyError`, `GitCommandError`, `InvariantFailureError`, `DisqualificationError`, `TailGuardRegressionError`, `InsignificantDeltaError`).
  - Core pipelines return `Effect.Effect<Success, DomainError, Requirements>` rather than untyped Promises.
  - Use `Effect.catchTag` for granular typed recovery, `Effect.retry` with explicit retry schedules, and `Effect.acquireRelease` for guaranteed worktree teardown and lock release even under process interruption.
* **Rationale:** Compile-time enforced exception safety ensures that every possible failure mode across the sandbox, linter, and benchmark pipeline is accounted for and handled with zero untyped runtime exceptions.

---

## ADR-019: TanStack Store & Table for Reactive State and Tabular History
* **Status:** Accepted
* **Context:** The autonomous optimization loop needs a deterministic, reactive state store to track baseline metrics, step evaluations, and best scores across CLI, MCP tools, and Web adapters without coupling state to UI frameworks.
* **Decision:**
  - Adopt **TanStack Store** (`@tanstack/store`) for in-memory session state management (`SessionStore`).
  - The store manages active status, baseline distributions, step history, and active lock states with reactive subscriptions (`store.subscribe(...)`).
  - Adopt **TanStack Table** (`@tanstack/table-core`) to create deterministic tabular models of step history (`StepTableRow`), computing formatted deltas, decisions, and durations for terminal rendering and markdown/HTML reports.
* **Rationale:** Headless, framework-agnostic, and type-safe state and table architecture that works seamlessly across Node.js CLI, background workers, MCP servers, and Web adapters.



---

## ADR-020: Invariant Test Timeout & Flakiness Policy
* **Status:** Accepted (Grilling #25). Supersedes ADR-008.
* **Context:** Defining the invariant failure handling strategy for the 4-stage evaluation pipeline: whether flaky failures trigger retries, what the hard timeout ceiling is, which test scopes can run per-step, and how the invariant command is executed and interpreted.
* **Decision:**
  - **Zero-tolerance flakiness policy:** Any invariant failure (test failure, crash, or timeout) is a real failure on the first occurrence. **No retries.** Score = -inf, instant rollback. A "sporadic hiccup" from invariant code is itself a red flag — flaky invariants should be fixed, not masked by retries. This keeps accept/rollback deterministic and un-gameable (retry bands would let cheaters get bonus attempts).
  - **Timeout ceilings:** Default 10s per invariant command, 30s hard max. Breach = Score = -inf + immediate rollback — an agent-introduced infinite loop is a correctness bug by definition. Kill mechanism: child process spawned with detached process-group, SIGKILL the whole group on breach so no orphaned workers linger. Ceiling configurable in `.perfgym.yaml` (but hard max = 30s keeps the hill-climb loop responsive).
  - **Test scopes:** Only fast in-memory unit tests (Vitest default) run per-step. E2E suites (e.g. Playwright) can be declared as a **pre-flight certification pass** that runs once before the optimization loop starts (and optionally before final acceptance), never per-step — avoids injecting network/browser noise against the zero-tolerance policy.
  - **Command execution contract:** Invariants config declares a command (e.g. `vitest run --reporter=json invariants`) + runner kind. Raw exit-code protocol: exit 0 = pass, nonzero = fail, timeout-kill = fail. stdout/stderr captured raw text; no elaborate JSON contract required. This adds a runner seam adaptable for Android/Desktop platforms later and matches zero-tolerance semantics exactly.
* **Rationale:** Zero-tolerance + hard exit-code protocol + strict detachment/group-kill keeps the invariant gate deterministic, sub-10s, and impossible to game via retries, while the certification-pass distinction preserves deep regression fidelity without poisoning per-step throughput.

---

## ADR-021: Hybrid Timer-Stamp Requirement Policy & Exit Listener Hardening
* **Status:** Accepted
* **Context:** PerfGym's timer bootstrap (`TIMER_BOOTSTRAP_SOURCE` in `packages/core/src/pipeline/bootstrap.ts`) freezes Node.js timing globals and flushes a monotonic `__perfgym_stamp__` to stderr (`fd 2`) on process exit via `NODE_OPTIONS=--import`. However, two gaps remained: (1) benchmarks in non-Node runtimes (Python, Rust, Go, Kotlin, shell utilities) ignore `NODE_OPTIONS` and never emit stamps, so making missing stamps unconditionally fatal would break polyglot targets, while making missing stamps unconditionally valid allowed a Node benchmark to suppress its exit stamp (e.g., via `process.removeAllListeners("exit")`) and bypass the tripwire; and (2) `process.removeAllListeners`, `process.removeListener`, and `process.off` could strip the bootstrap's exit listener before the process terminated.
* **Decision:**
  - **Hybrid global + per-metric policy (`packages/core/src/index.ts`, `packages/core/src/pipeline/benchmark.ts`):**
    - Introduce `TimerStampPolicy = "auto" | "required" | "disabled"`, configured globally at `benchmark.timer_stamps` / `benchmark.timerStamps` (default `"auto"` when omitted or invalid) and overridden per metric by boolean `metrics[].require_timer_stamp` / `metrics[].requireTimerStamp`.
    - `resolveTimerStampRequirement(globalPolicy, metricFlag)` resolves an explicit per-metric boolean first; otherwise `"required"` maps to `true`, `"disabled"` to `false`, and `"auto"` or `undefined` to `undefined`.
  - **Runtime-evidence `"auto"` enforcement:** Under `"auto"` (`undefined`), `runBenchmark` tracks `sawStamp` across warm-up spawns and measured samples. Because `NODE_OPTIONS` is inherited by child processes (covering direct `node`, `npm run`, shell wrappers, and Node shebang scripts), any spawn emitting `__perfgym_stamp__` arms `sawStamp = true`. Once armed, any subsequent measured sample missing a stamp is rejected and re-collected within the shared `sampleCount` re-collection budget, tracked by `missingStampRejections` and surfacing a distinct `"missing required timer stamp"` budget-exhaustion error. Commands that never emit `__perfgym_stamp__` (e.g., Python, Rust, Go, Kotlin, or shell `echo`) pass unaffected under `"auto"` with `BenchmarkDistribution.timerStampsVerified` left unset (`undefined`).
  - **Unconditional present-stamp validation & checksum non-exemption:** Under `"disabled"` (`false`), missing stamps are permitted even if warm-up emitted stamps, yet `areTimerStampsValid` still validates every emitted stamp unconditionally—any tampered, zero-elapsed (`after <= before`), or non-monotonic stamp is always rejected. Verification sets `BenchmarkDistribution.timerStampsVerified: true` only when every accepted measured sample carried a valid `__perfgym_stamp__`. A valid `blackhole()` checksum never exempts a sample from a missing required timer stamp (stamp checks execute before stdout parsing and checksum verification).
  - **Exit-listener hardening:** `TIMER_BOOTSTRAP_SOURCE` wraps `process.removeAllListeners`, `process.removeListener`, and `process.off` (checking `isProcessReceiver(this)` so prototype-child or bootstrap-time shared-`_events` receivers like `Object.create(process)` cannot bypass the guard) and locks those own-properties on `process` via `Object.defineProperty` (`writable: false`, `configurable: false`) without mutating `EventEmitter.prototype` globally. `process.removeAllListeners()` / `process.removeAllListeners("exit")` remove other `"exit"` listeners in place while keeping `stampOnExit` registered first without firing `newListener`, and `process.removeAllListeners(undefined)` preserves Node's native behaviour of leaving named events like `"exit"` intact.
* **Rationale / Trade-offs:** Runtime-evidence `"auto"` enforcement avoids breaking polyglot targets and zero-config workflows while catching Node benchmarks that emit stamps during warm-up or early samples and attempt to suppress them later. Locking the wrapped removal methods directly on `process` preserves `EventEmitter` behavior for user objects while preventing trivial listener clearing. Strict `"required"` remains opt-in at either the benchmark or metric level for environments where every command is known to be Node-based, and `"disabled"` provides an explicit escape hatch without weakening tamper detection on emitted stamps.
* **Residual Limits:** Even with locked `process` listener-removal methods, a child process can still suppress `__perfgym_stamp__` output under `"disabled"` or exhaust the missing-stamp budget under `"required"`/`"auto"` via: (1) fatal signal termination (`SIGKILL`, `SIGTERM`, `SIGINT`, `process.abort()`, none of which fire `"exit"`), (2) `process.reallyExit()` (or `process._exit()` where available), (3) closing file descriptor `2` (stderr write is best-effort), (4) direct `EventEmitter.prototype.removeAllListeners.call(process, ...)` / `removeListener.call(process, ...)` / `off.call(process, ...)` (and note that the shared-`_events` half of `isProcessReceiver` uses a bootstrap-time snapshot of `process._events`, though prototype-chain detection remains live), `process.prependListener("exit", ...)` / `prependOnceListener("exit", ...)` preemption, `process.emit` replacement, or `delete process._events.exit` mutation, or (5) Node runtimes lacking `process.getBuiltinModule` (< 20.16 / < 22.3), where `fs` resolves to `null` and the bootstrap degrades to emitting no stamp rather than crashing child processes. Additionally, stderr `__perfgym_stamp__` lines are unauthenticated text (proving presence and monotonicity rather than cryptographic origin against an adversarial child that both bypasses the exit hook and writes a forged stamp). Pre-existing `--require` / `-r` preloads in `NODE_OPTIONS` execute before `--import` and are rejected fail-closed by `hasNodeRequirePreload`.
