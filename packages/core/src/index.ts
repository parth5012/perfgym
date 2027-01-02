/**
 * @perfgym/core
 * Universal Gym Engine & Hill-Climbing Coordinator
 */

export * from "./errors.js";
export * from "./store/index.js";
export * from "./store/table.js";
export * from "./store/persist.js";
export * from "./store/render.js";
export * from "./sandbox/driver.js";
export * from "./sandbox/in-memory-driver.js";
export * from "./sandbox/git-worktree-driver.js";
export * from "./sandbox/coordinator.js";
export * from "./pipeline/invariants.js";
export * from "./pipeline/certification.js";
export * from "./pipeline/benchmark.js";
export * from "./bench/blackhole.js";
export * from "./pipeline/bootstrap.js";
export * from "./pipeline/fitness.js";
export * from "./pipeline/pipeline.js";
export * from "./pipeline/component.js";
export * from "./feedback/synthesizer.js";
export * from "./memory/index.js";
export * from "./formatter/index.js";
export * from "./llm/index.js";
export * from "./executor/index.js";
export * from "./gc/index.js";

export interface MetricResult {
  name: string;
  value: number;
  unit: "instructions" | "bytes" | "ms" | "count";
  improved: boolean;
  deltaPercent: number;
}

export interface InvariantResult {
  passed: boolean;
  output: string;
  durationMs: number;
  retriesUsed?: number;
  blocked?: boolean;
  backend?: string;
}

export interface LintViolation {
  ruleId: string;
  message: string;
  file: string;
  line: number;
  severity: "error" | "warning";
  penalty: number;
  action?: "disqualify" | "penalize";
  fix?: string;
}

export interface BenchmarkDistribution {
  readonly samples: readonly number[];
  readonly p50: number;
  readonly p90: number;
  readonly p95: number;
  readonly p99: number;
  readonly min: number;
  readonly max: number;
  readonly stddev: number;
  readonly mad: number;
  readonly iqr: number;
  readonly sampleCount: number;
  readonly unit: string;
  /**
   * Ticket #54 (FLAW-10): every sample's metric value matched the
   * `blackhole()` checksum stamped on stderr. Only set when true.
   */
  readonly checksumVerified?: boolean;
  /**
   * Tickets #86, #102: every accepted sample carried a valid bootstrap timer
   * stamp on stderr (`__perfgym_stamp__`). Only set when true.
   */
  readonly timerStampsVerified?: boolean;
  /**
   * Ticket #54 (FLAW-10): no checksum was published, so the metric may be
   * DCE-susceptible (V8 can eliminate an unconsumed computation). Only set
   * when true.
   */
  readonly dceSusceptible?: boolean;
  /**
   * Ticket #54: every sample collapsed to (near) zero — the metric is
   * `suspect` (suspiciously degenerate, likely a broken counter). Only set
   * when true.
   */
  readonly suspect?: boolean;
}

/**
 * Result of evaluating a candidate mutation step across all pipeline stages.
 *
 * NOTE: When rejected (e.g. invariant failure, anti-cheat disqualification,
 * or tail regression), `fitnessScore` is `-Infinity`. Because JSON does not
 * represent `Infinity` or `-Infinity`, `JSON.stringify` serializes `-Infinity`
 * to `null`. Consumers parsing serialized evaluations must treat
 * `accepted === false || fitnessScore === null` as rejected.
 */
export interface StepEvaluation {
  readonly iteration: number;
  readonly fitnessScore: number;
  readonly accepted: boolean;
  readonly isSignificant: boolean;
  readonly deltaPercent: number;
  readonly invariants: InvariantResult;
  readonly violations: readonly LintViolation[];
  readonly metrics: readonly MetricResult[];
  readonly baselineDistribution?: BenchmarkDistribution;
  readonly currentDistribution?: BenchmarkDistribution;
  readonly revertReason?: string;
  readonly executionTimeMs: number;
}

/**
 * Global timer-stamp enforcement policy for `benchmark.timer_stamps` /
 * `benchmark.timerStamps` (tickets #86, #103).
 */
export type TimerStampPolicy = "auto" | "required" | "disabled";

export interface PerfGymConfig {
  version: string;
  target: {
    name: string;
    language: "typescript" | "javascript" | "python" | "go" | "kotlin" | "rust";
    files: string[];
  };
  invariants: {
    command: string;
    timeoutMs?: number;
    retries?: 0 | 1 | 2;
  };
  /**
   * Preset composition chain (`extends: "perfgym:typescript-perf"` or ordered
   * list of preset names). Omit to inherit the champion defaults for
   * `target.language`; pass `[]` to start with zero inherited rules.
   */
  extends?: string | string[];
  rules?: Array<{
    id: string;
    message?: string;
    severity?: "error" | "warning";
    severityFloor?: "error" | "warning";
    severity_floor?: "error" | "warning";
    penalty?: number;
    action?: "disqualify" | "penalize";
    pattern?: string;
    language?: string;
    enabled?: boolean;
    inside?: string | string[];
    kind?: string;
    has?: string | string[];
    not?: string | string[];
    follows?: string | string[];
    fix?: string;
    tier?: "pattern" | "structural" | "type-aware";
    provisional?: boolean;
    whenType?: string;
  }>;
  metrics: Array<{
    name: string;
    command: string;
    goal: "minimize" | "maximize";
    weight: number;
    /** Measured unit of the metric command's output (defaults to "count"). */
    unit?: "instructions" | "bytes" | "ms" | "count";
    /** Per-metric execution timeout in milliseconds. */
    timeoutMs?: number;
    /**
     * Immutable benchmark-runner scripts to snapshot into the frozen
     * `.perfgym/.harness` grader directory at initializeHarness (#15).
     */
    harnessScripts?: string[];
    /**
     * Ticket #54 (FLAW-10): require the `blackhole()` checksum on stderr —
     * a sample without a matching checksum is re-collected (same
     * `rejectedSamples` budget as a malformed timer stamp) and, on
     * exhaustion, the run fails with a clear "checksum" error instead of
     * accepting a possibly DCE-eliminated number.
     */
    requireChecksum?: boolean;
    /**
     * Ticket #86: require a timer stamp for this metric. A sample without
     * any stamp (e.g. suppressed via removeAllListeners) is rejected.
     */
    requireTimerStamp?: boolean;
  }>;
  /**
   * Relative MAD floor of the tail guard (defaults to 0.01 = 1% of the
   * baseline p50, ticket #52): effectiveMAD = max(MAD, floorCoefficient ×
   * p50). Keeps a constant (MAD = 0) baseline from collapsing the tail
   * ceiling onto p50. Applies to the ceiling only — never to the
   * significance threshold or the fitness score.
   */
  floorCoefficient?: number;
  /**
   * The search budget of the agent. The YAML spells it `agent_budget`
   * (snake_case, as documented in docs/SPECIFICATION.md) and the CLI
   * normalises it onto this camelCase shape.
   */
  agentBudget?: {
    /**
     * How many failed mutation strategies the negative memory may keep
     * (defaults to 5 — the "top 5 anti-patterns" bound of FLAW-13).
     */
    readonly negativeMemorySize?: number;
    /**
     * Maximum number of optimization iterations (YAML `max_iterations`).
     * Used as fallback when CLI `--iterations` is not explicitly provided.
     */
    readonly maxIterations?: number;
    readonly max_iterations?: number;
    /**
     * Whether failed mutations roll back (YAML `rollback_on_failure`).
     */
    readonly rollbackOnFailure?: boolean;
    readonly rollback_on_failure?: boolean;
  };
  /**
   * Benchmark-runner controls (tickets #53, #86, #103). The YAML spells them
   * `benchmark.warmup_iterations` and `benchmark.timer_stamps` (snake_case,
   * matching the `agent_budget` convention) and the CLI normalises them onto
   * this camelCase shape (`warmupIterations`, `timerStamps`).
   */
  benchmark?: {
    /**
     * Discarded warm-up spawns issued before the first measured sample
     * (defaults to 5, clamped to 0..20 — warm-up isolation, FLAW-12).
     */
    warmupIterations?: number;
    /**
     * Global timer-stamp enforcement policy (defaults to `"auto"` when
     * omitted): `"auto"` | `"required"` | `"disabled"`. Overridden per
     * metric by `metrics[].requireTimerStamp` (`require_timer_stamp`).
     */
    timerStamps?: TimerStampPolicy;
  };
  llm?: {
    driver?: "api" | "cli" | string;
    provider?: string;
    model?: string;
    baseUrl?: string;
    apiKeyEnv?: string;
    cliCommand?: string;
    cliArgs?: string[];
    timeoutMs?: number;
    pricing?: Record<string, { promptPerMillion: number; completionPerMillion: number }>;
  };
  sandbox?: {
    /**
     * Active command confinement backend (ticket #56).
     * Probes mxc -> bwrap -> node-permission -> plain.
     */
    command_backend?: "auto" | "node-permission" | "mxc" | "bwrap" | "none" | "plain";
    commandBackend?: "auto" | "node-permission" | "mxc" | "bwrap" | "none" | "plain";
    /**
     * Maximum disk budget in megabytes for .perfgym/worktrees (defaults to 2048 = 2GB per ADR-004).
     */
    disk_budget_mb?: number;
    diskBudgetMb?: number;
  };
  gc?: {
    /**
     * Whether LRU worktree garbage collection and pre-flight budget enforcement are active (defaults to true).
     */
    enabled?: boolean;
    /**
     * Whether unmerged worktree branches are pruned on eviction (defaults to false).
     */
    prune_branches?: boolean;
    pruneBranches?: boolean;
  };
  /**
   * Component-level budgets (Map 15, #94). Evaluated by `perfgym component
   * --metrics <file>` or `EvaluationPipeline.evaluateStep({ componentMetrics })`.
   * The Playwright `ReactProfilerCollector` lives in `@perfgym/adapter-web`;
   * CLI `step`/`run` do not yet auto-invoke it.
   */
  components?: Array<{
    name: string;
    selector: string;
    metric: "render_duration_ms" | "wasted_renders" | "phase_count";
    threshold: number;
  }>;
  /**
   * ADR-020 (map #74): the E2E certification pre-flight pass. Runs once
   * before the optimization loop and — with `beforePromotion` — once more
   * before the winning worktree is promoted. Never per-step. The plain
   * command + exit-code protocol of the invariant gate; a sandbox policy
   * denial is reported `blocked`, never as a test failure. The result can
   * only BLOCK — it never enters the fitness score.
   *
   * The YAML spells the block `certification` with `timeout_ms` /
   * `before_promotion` (snake_case, matching the `agent_budget` convention);
   * the CLI normalises both spellings. An absent block disables the pass.
   */
  certification?: {
    /** The E2E suite command (e.g. `npx playwright test`). */
    command: string;
    /** Per-pass timeout in milliseconds (defaults to 120000). */
    timeoutMs?: number;
    /** A failed pass aborts the run / blocks promotion (defaults to true). */
    required?: boolean;
    /** Run a second pass before promoting the winner (defaults to true). */
    beforePromotion?: boolean;
  };
}

/**
 * Deep-module seam for platform adapters (Map 15). A collector hides its
 * collection mechanics behind `collect()` and returns either a single
 * `MetricResult` or a full `BenchmarkDistribution`.
 */
export interface MetricCollector {
  readonly name: string;
  collect(): Promise<MetricResult | BenchmarkDistribution>;
}

