import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { Effect } from "effect";
import { stringify as stringifyYaml } from "yaml";
import {
  BenchmarkExecutionError,
  InvariantFailureError,
  InMemorySandboxDriver,
  GitSandboxCoordinator,
  type CommandExecutor,
  type PerfGymConfig,
} from "../../core/src/index.js";
import { exitCodeForError } from "../src/engine.js";
import {
  McpServerCoordinator,
  type BaselineOutcome,
  type StepEvaluation,
  type StatusReport,
  type InvariantResult,
  type LintOutcome,
  type BenchmarkOutcome,
  type RollbackOutcome,
} from "../src/coordinator/index.js";
import { liveSessionFor } from "../src/live-session.js";

describe("McpServerCoordinator Deep Module (Ticket #43)", () => {
  let testDir: string;
  let lockDir: string;
  let driver: InMemorySandboxDriver;
  let sandbox: GitSandboxCoordinator;
  let coordinator: McpServerCoordinator;
  let config: PerfGymConfig;

  beforeEach(() => {
    testDir = path.join(
      tmpdir(),
      `perfgym-coord-test-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
    );
    fs.mkdirSync(testDir, { recursive: true });
    lockDir = path.join(testDir, ".perfgym", ".lock.d");

    // Sample config using reliable shell inline commands
    config = {
      version: "1.0",
      target: {
        name: "test-target",
        language: "typescript",
        files: ["src/**/*.ts"],
      },
      invariants: {
        command: "node -e 'process.exit(0)'",
        timeoutMs: 5000,
      },
      rules: [
        {
          id: "no-any",
          message: "any type is forbidden",
          severity: "error",
          penalty: 50,
          pattern: "let $VAR: any = $VAL",
        },
      ],
      metrics: [
        {
          name: "latency",
          command: "node -e 'console.log(JSON.stringify({ value: 100 }))'",
          goal: "minimize",
          weight: 1,
          unit: "ms",
        },
      ],
    };

    fs.writeFileSync(path.join(testDir, ".perfgym.yaml"), stringifyYaml(config), "utf8");

    driver = new InMemorySandboxDriver({
      allowedGlobs: ["src/**/*.ts"],
      initialFiles: {
        "src/index.ts": "export const value = 1;\n",
      },
    });

    sandbox = new GitSandboxCoordinator(driver, {
      lockDir,
      repoRoot: testDir,
    });

    coordinator = new McpServerCoordinator({
      rootDir: testDir,
      sandbox,
      driver,
      config,
    });
  });

  afterEach(async () => {
    if (sandbox.isLocked()) {
      await Effect.runPromise(sandbox.release());
    }
    try {
      fs.rmSync(testDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup error
    }
  });

  it("handles status when not initialized without throwing or creating state file", async () => {
    const statePath = path.join(testDir, ".perfgym", "state.json");
    expect(fs.existsSync(statePath)).toBe(false);

    const status = await coordinator.handleStatus();
    expect(status.initialized).toBe(false);
    expect(status.sessionStatus).toBe("not_initialized");
    expect(status.currentStep).toBe(0);
    expect(status.stepHistory).toEqual([]);
    expect(status.lockState.locked).toBe(false);

    // Hard requirement 4 & AC 3: handleStatus is read-only and does NOT write state file
    expect(fs.existsSync(statePath)).toBe(false);
  });

  it("handles baseline and returns structured BaselineOutcome", async () => {
    const outcome = await coordinator.handleBaseline({ samples: 3 });

    expect(outcome.targetName).toBe("test-target");
    expect(outcome.invariantsPassed).toBe(true);
    expect(outcome.baselineMetrics.latency).toBe(100);
    expect(outcome.distributions.latency).toBeDefined();
    expect(outcome.distributions.latency.p50).toBe(100);
    expect(outcome.state).toBeDefined();
    expect(outcome.state.bestFitnessScore).toBe(0);

    // State file is created by baseline
    const statePath = path.join(testDir, ".perfgym", "state.json");
    expect(fs.existsSync(statePath)).toBe(true);
  });

  it("handles step evaluation with mutation and updates state + history", async () => {
    await coordinator.handleBaseline({ samples: 2 });

    // Faster metric command: latency dropped from 100 to 50
    const fasterConfig = {
      ...config,
      metrics: [
        {
          name: "latency",
          command: "node -e 'console.log(JSON.stringify({ value: 50 }))'",
          goal: "minimize" as const,
          weight: 1,
          unit: "ms" as const,
        },
      ],
    };
    coordinator.updateConfig(fasterConfig);

    const step = await coordinator.handleStep({
      mutations: [
        { relPath: "src/index.ts", content: "export const value = 2;\n" },
      ],
      samples: 2,
    });

    expect(step.accepted).toBe(true);
    expect(step.fitnessScore).toBeGreaterThan(0);
    expect(step.deltaPercent).toBe(50);
    expect(await Effect.runPromise(driver.readFile("src/index.ts"))).toBe("export const value = 2;\n");

    const status = await coordinator.handleStatus();
    expect(status.currentStep).toBe(1);
    expect(status.bestStep).toBe(1);
    expect(status.bestFitnessScore).toBe(step.fitnessScore);
    expect(status.stepHistory.length).toBe(1);
    expect(status.stepHistory[0].status).toBe("ACCEPTED");
  });

  it("handles test without side-effects (leaves worktree and state untouched)", async () => {
    await coordinator.handleBaseline({ samples: 2 });
    const stateFile = path.join(testDir, ".perfgym", "state.json");
    const stateBefore = fs.readFileSync(stateFile, "utf8");
    const fileBefore = await Effect.runPromise(driver.readFile("src/index.ts"));

    const testRes = await coordinator.handleTest();
    expect(testRes.passed).toBe(true);
    expect(testRes.durationMs).toBeGreaterThanOrEqual(0);

    // State and worktree are untouched
    expect(fs.readFileSync(stateFile, "utf8")).toBe(stateBefore);
    expect(await Effect.runPromise(driver.readFile("src/index.ts"))).toBe(fileBefore);
  });

  it("handles lint without side-effects (leaves worktree and state untouched)", async () => {
    await coordinator.handleBaseline({ samples: 2 });
    const stateFile = path.join(testDir, ".perfgym", "state.json");
    const stateBefore = fs.readFileSync(stateFile, "utf8");

    // Write a violation into the driver
    await Effect.runPromise(driver.writeFile("src/index.ts", "let x: any = 10;\n"));
    const fileBefore = await Effect.runPromise(driver.readFile("src/index.ts"));

    const lintOutcome = await coordinator.handleLint({
      files: ["src/index.ts"],
    });

    expect(lintOutcome.passed).toBe(false);
    expect(lintOutcome.violations.length).toBeGreaterThan(0);
    expect(lintOutcome.totalPenalty).toBeGreaterThan(0);

    // State and worktree are untouched
    expect(fs.readFileSync(stateFile, "utf8")).toBe(stateBefore);
    expect(await Effect.runPromise(driver.readFile("src/index.ts"))).toBe(fileBefore);
  });

  it("handles benchmark without side-effects (leaves worktree and state untouched)", async () => {
    await coordinator.handleBaseline({ samples: 2 });
    const stateFile = path.join(testDir, ".perfgym", "state.json");
    const stateBefore = fs.readFileSync(stateFile, "utf8");
    const fileBefore = await Effect.runPromise(driver.readFile("src/index.ts"));

    const benchOutcome = await coordinator.handleBenchmark({
      samples: 2,
    });

    expect(benchOutcome.metricName).toBe("latency");
    expect(benchOutcome.distribution).toBeDefined();
    expect(benchOutcome.currentValue).toBe(100);
    expect(benchOutcome.deltaPercent).toBe(0);

    // State and worktree are untouched
    expect(fs.readFileSync(stateFile, "utf8")).toBe(stateBefore);
    expect(await Effect.runPromise(driver.readFile("src/index.ts"))).toBe(fileBefore);
  });

  it("handles rollback restoring worktree to last approved state and rewinds pointer", async () => {
    await coordinator.handleBaseline({ samples: 2 });

    // Step 1: Accepted improvement
    const fasterConfig = {
      ...config,
      metrics: [
        {
          name: "latency",
          command: "node -e 'console.log(JSON.stringify({ value: 50 }))'",
          goal: "minimize" as const,
          weight: 1,
          unit: "ms" as const,
        },
      ],
    };
    coordinator.updateConfig(fasterConfig);

    await coordinator.handleStep({
      mutations: [{ relPath: "src/index.ts", content: "export const value = 2;\n" }],
      samples: 2,
    });
    expect(await Effect.runPromise(driver.readFile("src/index.ts"))).toBe("export const value = 2;\n");

    // Step 2: Another mutation accepted
    const evenFasterConfig = {
      ...config,
      metrics: [
        {
          name: "latency",
          command: "node -e 'console.log(JSON.stringify({ value: 30 }))'",
          goal: "minimize" as const,
          weight: 1,
          unit: "ms" as const,
        },
      ],
    };
    coordinator.updateConfig(evenFasterConfig);

    await coordinator.handleStep({
      mutations: [{ relPath: "src/index.ts", content: "export const value = 3;\n" }],
      samples: 2,
    });
    expect(await Effect.runPromise(driver.readFile("src/index.ts"))).toBe("export const value = 3;\n");

    // Rollback step 2 -> should rewind to step 1
    const rollbackRes = await coordinator.handleRollback();
    expect(rollbackRes.success).toBe(true);
    expect(rollbackRes.status).toBe("ROLLED_BACK");
    expect(rollbackRes.rolledBackStep).toBe(2);
    expect(rollbackRes.restoredStep).toBe(1);

    // Worktree restored to step 1 state
    expect(await Effect.runPromise(driver.readFile("src/index.ts"))).toBe("export const value = 2;\n");

    // Status shows history kept, step 2 marked ROLLED_BACK, pointer rewound
    const status = await coordinator.handleStatus();
    expect(status.currentStep).toBe(1);
    expect(status.stepHistory.length).toBe(2);
    expect(status.stepHistory[0].status).toBe("ACCEPTED");
    expect(status.stepHistory[1].status).toBe("ROLLED_BACK");

    // Rollback step 1 -> should rewind to baseline (step 0)
    const rollbackRes2 = await coordinator.handleRollback();
    expect(rollbackRes2.success).toBe(true);
    expect(rollbackRes2.rolledBackStep).toBe(1);
    expect(rollbackRes2.restoredStep).toBe(0);

    // Worktree restored to initial baseline state
    expect(await Effect.runPromise(driver.readFile("src/index.ts"))).toBe("export const value = 1;\n");

    const status2 = await coordinator.handleStatus();
    expect(status2.currentStep).toBe(0);
    expect(status2.stepHistory.length).toBe(2);
    expect(status2.stepHistory[0].status).toBe("ROLLED_BACK");
  });

  it("proves handleRollback REFUSES while another holder owns the lock and message says 'lock busy'", async () => {
    // Simulate another process holding the lock
    fs.mkdirSync(lockDir, { recursive: true });
    const activeLockMeta = {
      pid: process.pid, // current running process PID
      runId: "alien-run-12345",
      startTime: Date.now(),
      heartbeat: Date.now(),
    };
    fs.writeFileSync(
      path.join(lockDir, "metadata.json"),
      JSON.stringify(activeLockMeta),
      "utf8"
    );

    // A separate coordinator instance attempting rollback must refuse
    const otherDriver = new InMemorySandboxDriver();
    const otherSandbox = new GitSandboxCoordinator(otherDriver, {
      lockDir,
      repoRoot: testDir,
    });
    const alienCoordinator = new McpServerCoordinator({
      rootDir: testDir,
      sandbox: otherSandbox,
      driver: otherDriver,
      config,
    });

    await expect(alienCoordinator.handleRollback()).rejects.toThrow(/lock busy/i);
  });
});

// ============================================================================
// Review round 2 — findings F1–F10
// ============================================================================

import { hashMutatedFiles } from "../../core/src/index.js";
import {
  loadNegativeMemory,
  loadSession,
  saveSession,
} from "../src/engine.js";
import { inspectLockState } from "../src/coordinator/handlers.js";
import { GitWorktreeDriver } from "../../core/src/sandbox/git-worktree-driver.js";

describe("McpServerCoordinator review fixes (F1–F10)", () => {
  let testDir: string;
  let lockDir: string;
  let driver: InMemorySandboxDriver;
  let sandbox: GitSandboxCoordinator;
  let coordinator: McpServerCoordinator;
  let config: PerfGymConfig;

  /** Metered config factory: metric command is configurable per step. */
  const makeConfig = (latencyValue: number): PerfGymConfig => ({
    version: "1.0",
    target: { name: "test-target", language: "typescript", files: ["src/**/*.ts"] },
    invariants: { command: "node -e 'process.exit(0)'", timeoutMs: 5000 },
    metrics: [
      {
        name: "latency",
        command: `node -e 'console.log(JSON.stringify({ value: ${latencyValue} }))'`,
        goal: "minimize",
        weight: 1,
        unit: "ms",
      },
    ],
  });

  beforeEach(() => {
    testDir = path.join(
      tmpdir(),
      `perfgym-coord-fix-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
    );
    fs.mkdirSync(testDir, { recursive: true });
    lockDir = path.join(testDir, ".perfgym", ".lock.d");

    config = makeConfig(100);
    fs.writeFileSync(path.join(testDir, ".perfgym.yaml"), stringifyYaml(config), "utf8");

    driver = new InMemorySandboxDriver({
      allowedGlobs: ["src/**/*.ts"],
      initialFiles: { "src/index.ts": "export const value = 1;\n" },
    });

    sandbox = new GitSandboxCoordinator(driver, { lockDir, repoRoot: testDir });
    coordinator = new McpServerCoordinator({ rootDir: testDir, sandbox, driver, config });
  });

  afterEach(async () => {
    if (sandbox.isLocked()) await Effect.runPromise(sandbox.release());
    try {
      fs.rmSync(testDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup error
    }
  });

  // --- F1 -------------------------------------------------------------------
  it("F1: negative memory stores the failed candidate mutation, not the reverted original", async () => {
    await coordinator.handleBaseline({ samples: 2 });

    // Regressing metric command (300 vs baseline 100) forces rejection
    coordinator.updateConfig(makeConfig(300));

    const mutation = { relPath: "src/index.ts", content: "export const value = 99;\n" };
    const step = await coordinator.handleStep({
      mutations: [mutation],
      samples: 2,
      recordNegativeMemory: true,
    });
    expect(step.accepted).toBe(false);

    // The recorded fingerprint must hash the FAILED MUTATION CONTENT.
    const cache = loadNegativeMemory(testDir, config.target.name);
    const entries = cache.entries();
    expect(entries.length).toBe(1);
    expect(entries[0].id).toBe(hashMutatedFiles([mutation]));
  });

  // --- F2 -------------------------------------------------------------------
  it("F2: baseline persists baselineCommit (outcome + state) and rollback-to-baseline targets it", async () => {
    const outcome = await coordinator.handleBaseline({ samples: 2 });

    // Outcome carries the baseline commit reference (in-memory pseudo-commit here)
    expect(typeof outcome.commitHash).toBe("string");
    expect(outcome.commitHash!.length).toBeGreaterThan(0);

    // State file carries it too
    const state = loadSession(testDir) as { baselineCommit?: string };
    expect(state.baselineCommit).toBe(outcome.commitHash);

    // All-rejected history: rollback rewinds to baseline targeting baselineCommit,
    // never a literal "HEAD" fallback.
    coordinator.updateConfig(makeConfig(300)); // regression → rejected step
    const step = await coordinator.handleStep({
      mutations: [{ relPath: "src/index.ts", content: "export const value = 77;\n" }],
      samples: 2,
    });
    expect(step.accepted).toBe(false);

    const rollbackRes = await coordinator.handleRollback();
    expect(rollbackRes.success).toBe(true);
    expect(rollbackRes.restoredStep).toBe(0);
    expect(rollbackRes.targetCommit).toBe(outcome.commitHash);
    expect(rollbackRes.targetCommit).not.toBe("HEAD");
    expect(await Effect.runPromise(driver.readFile("src/index.ts"))).toBe("export const value = 1;\n");
  });

  // --- F3 -------------------------------------------------------------------
  it("F3: rollback restores current metric values/deltas consistent with the restored state", async () => {
    await coordinator.handleBaseline({ samples: 2 }); // latency 100

    coordinator.updateConfig(makeConfig(50)); // step 1 → +50%
    await coordinator.handleStep({
      mutations: [{ relPath: "src/index.ts", content: "export const value = 2;\n" }],
      samples: 2,
    });

    coordinator.updateConfig(makeConfig(30)); // step 2 → +70%
    await coordinator.handleStep({
      mutations: [{ relPath: "src/index.ts", content: "export const value = 3;\n" }],
      samples: 2,
    });

    // Roll back the tip (step 2): current values must reflect restored step 1
    await coordinator.handleRollback();
    let status = await coordinator.handleStatus();
    expect(status.currentValues.latency).toBe(50);
    expect(status.metricDeltas.latency).toBeCloseTo(50);

    // Roll back step 1 too: back to baseline values/deltas
    await coordinator.handleRollback();
    status = await coordinator.handleStatus();
    expect(status.currentValues.latency).toBe(100);
    expect(status.metricDeltas.latency).toBe(0);
  });

  // --- R1 + F4 ----------------------------------------------------------------
  it("R1/F4: targeted middle-step rollback cascades and best/pointers recompute over surviving ACCEPTED steps", async () => {
    await coordinator.handleBaseline({ samples: 2 }); // latency 100

    coordinator.updateConfig(makeConfig(40)); // step 1: +60%
    const step1 = await coordinator.handleStep({
      mutations: [{ relPath: "src/index.ts", content: "export const value = 2;\n" }],
      samples: 2,
    });

    coordinator.updateConfig(makeConfig(97)); // step 2: +3% → score 3 (barely significant)
    const step2 = await coordinator.handleStep({
      mutations: [{ relPath: "src/index.ts", content: "export const value = 3;\n" }],
      samples: 2,
    });

    coordinator.updateConfig(makeConfig(50)); // step 3: +50% → score 50
    const step3 = await coordinator.handleStep({
      mutations: [{ relPath: "src/index.ts", content: "export const value = 4;\n" }],
      samples: 2,
    });

    expect(step1.accepted).toBe(true);
    expect(step2.accepted).toBe(true);
    expect(step3.accepted).toBe(true);

    // R1 (cascade semantics): a targeted rollback to step 2 restores the worktree
    // to the latest ACCEPTED step BEFORE 2 (step 1) and marks step 2 AND every
    // later ACCEPTED step (3) ROLLED_BACK. The old code kept step 3 accepted and
    // "restored" step 3 — step 2's mutation stayed in the worktree.
    await coordinator.handleRollback({ stepNumber: 2 });

    expect(await Effect.runPromise(driver.readFile("src/index.ts"))).toBe("export const value = 2;\n");
    const status = await coordinator.handleStatus();
    expect(status.stepHistory[0].status).toBe("ACCEPTED");
    expect(status.stepHistory[1].status).toBe("ROLLED_BACK");
    expect(status.stepHistory[2].status).toBe("ROLLED_BACK");
    expect(status.currentStep).toBe(1); // pointer rewounds to the restored step

    // F4: best fitness/step is recomputed as the max over ALL remaining
    // ACCEPTED entries — here only step 1 survives.
    expect(status.bestFitnessScore).toBe(step1.fitnessScore);
    expect(status.bestStep).toBe(1);
    // The metric tail matches the restored step 1 state (value 40, +60%).
    expect(status.currentValues.latency).toBe(40);
    expect(status.metricDeltas.latency).toBeCloseTo(60);
  });

  // --- F5 -------------------------------------------------------------------
  it("F5: rollback on uninitialized / empty-history workspace never leaks the lock", async () => {
    // Uninitialized: no state.json at all. No lock may be created or held.
    await expect(coordinator.handleRollback()).rejects.toThrow(/No baseline/);
    expect(sandbox.isLocked()).toBe(false);
    expect(fs.existsSync(lockDir)).toBe(false);

    // Initialized but empty history. The lock must still not leak.
    saveSession(
      testDir,
      {
        version: "1.0",
        initializedAt: Date.now(),
        updatedAt: Date.now(),
        targetName: config.target.name,
        baselineMetrics: { latency: 100 },
        invariantsPassed: true,
        bestFitnessScore: 0,
        acceptedStepCount: 0,
        totalStepCount: 0,
        history: [],
      } as never
    );
    await expect(coordinator.handleRollback()).rejects.toThrow(/No step history/);
    expect(sandbox.isLocked()).toBe(false);
    expect(fs.existsSync(lockDir)).toBe(false);
  });

  // --- F6 -------------------------------------------------------------------
  it("F6: default rollback target selects the most recent ACCEPTED step, never a REJECTED one", async () => {
    await coordinator.handleBaseline({ samples: 2 }); // latency 100

    // Step 1: accepted improvement
    coordinator.updateConfig(makeConfig(50));
    await coordinator.handleStep({
      mutations: [{ relPath: "src/index.ts", content: "export const value = 2;\n" }],
      samples: 2,
    });

    // Step 2: rejected regression
    coordinator.updateConfig(makeConfig(300));
    const rejected = await coordinator.handleStep({
      mutations: [{ relPath: "src/index.ts", content: "export const value = 9;\n" }],
      samples: 2,
    });
    expect(rejected.accepted).toBe(false);

    // Default rollback must undo step 1 (the last APPLIED/approved step),
    // restoring the baseline — not no-op on the never-applied step 2.
    const rollbackRes = await coordinator.handleRollback();
    expect(rollbackRes.rolledBackStep).toBe(1);
    expect(rollbackRes.restoredStep).toBe(0);
    expect(await Effect.runPromise(driver.readFile("src/index.ts"))).toBe("export const value = 1;\n");

    const status = await coordinator.handleStatus();
    expect(status.stepHistory[0].status).toBe("ROLLED_BACK");
    expect(status.stepHistory[1].status).toBe("REJECTED");
  });

  // --- F8 -------------------------------------------------------------------
  it("F8: rejected step leaves the host disk clean (mutated file restored, created file removed)", async () => {
    await coordinator.handleBaseline({ samples: 2 });

    coordinator.updateConfig(makeConfig(300)); // regression → rejected
    const step = await coordinator.handleStep({
      mutations: [
        { relPath: "src/index.ts", content: "export const value = 99;\n" },
        { relPath: "src/extra.ts", content: "export const extra = true;\n" },
      ],
      samples: 2,
    });
    expect(step.accepted).toBe(false);

    // In-memory driver state reverted...
    expect(await Effect.runPromise(driver.readFile("src/index.ts"))).toBe("export const value = 1;\n");
    await expect(Effect.runPromise(driver.readFile("src/extra.ts"))).rejects.toThrow();

    // ...and the HOST DISK is clean too: mutated file restored, created file gone.
    const diskIndex = fs.readFileSync(path.join(testDir, "src", "index.ts"), "utf8");
    expect(diskIndex).toBe("export const value = 1;\n");
    expect(fs.existsSync(path.join(testDir, "src", "extra.ts"))).toBe(false);
  });
});

// --- F9 (pure function) -----------------------------------------------------
describe("inspectLockState lock semantics (F9)", () => {
  let testDir: string;
  let lockDir: string;

  beforeEach(() => {
    testDir = path.join(tmpdir(), `perfgym-lock-f9-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
    fs.mkdirSync(testDir, { recursive: true });
    lockDir = path.join(testDir, ".lock.d");
  });

  afterEach(() => {
    try {
      fs.rmSync(testDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });

  it("reports unlocked + stale when a live holder's heartbeat is older than the threshold", () => {
    fs.mkdirSync(lockDir, { recursive: true });
    fs.writeFileSync(
      path.join(lockDir, "metadata.json"),
      JSON.stringify({
        pid: process.pid, // alive, but dead in spirit: heartbeat is 40s old
        runId: "zombie",
        startTime: Date.now() - 60_000,
        heartbeat: Date.now() - 40_000,
      }),
      "utf8"
    );

    const report = inspectLockState(lockDir, false, 30_000);
    expect(report.isStale).toBe(true);
    expect(report.locked).toBe(false);
    expect(report.pid).toBe(process.pid);
  });

  it("reports unlocked + stale for a dead holder even with a fresh heartbeat", () => {
    fs.mkdirSync(lockDir, { recursive: true });
    fs.writeFileSync(
      path.join(lockDir, "metadata.json"),
      JSON.stringify({
        pid: 99999999, // dead
        runId: "corpse",
        startTime: Date.now() - 5_000,
        heartbeat: Date.now(),
      }),
      "utf8"
    );

    const report = inspectLockState(lockDir, false, 30_000);
    expect(report.isStale).toBe(true);
    expect(report.locked).toBe(false);
  });

  it("reports locked for a live holder with a fresh heartbeat", () => {
    fs.mkdirSync(lockDir, { recursive: true });
    fs.writeFileSync(
      path.join(lockDir, "metadata.json"),
      JSON.stringify({
        pid: process.pid,
        runId: "active",
        startTime: Date.now(),
        heartbeat: Date.now(),
      }),
      "utf8"
    );

    const report = inspectLockState(lockDir, false, 30_000);
    expect(report.locked).toBe(true);
    expect(report.isStale).toBe(false);
  });
});

// --- F7 (real git worktree driver) ------------------------------------------
describe("handleRollback git restore failure surfaces (F7)", () => {
  let repoDir: string;
  let lockDir: string;

  beforeEach(() => {
    repoDir = path.join(tmpdir(), `perfgym-f7-repo-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
    fs.mkdirSync(repoDir, { recursive: true });
    const run = (args: string[]) => execFileSync("git", args, { cwd: repoDir, stdio: "ignore" });
    try {
      run(["init", "-b", "main"]);
    } catch {
      run(["init"]);
    }
    run(["config", "user.name", "F7 Bot"]);
    run(["config", "user.email", "f7@test.dev"]);
    fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
    fs.writeFileSync(path.join(repoDir, "src", "index.ts"), "export const value = 1;\n", "utf8");
    run(["add", "-A"]);
    run(["commit", "-m", "initial"]);
    lockDir = path.join(repoDir, ".perfgym", ".lock.d");
  });

  afterEach(() => {
    try {
      fs.rmSync(repoDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });

  it("throws a descriptive error instead of claiming success when the git restore fails", async () => {
    const config = {
      version: "1.0",
      target: { name: "f7-target", language: "typescript" as const, files: ["src/**/*.ts"] },
      invariants: { command: "node -e 'process.exit(0)'", timeoutMs: 5000 },
      metrics: [
        {
          name: "latency",
          command: "node -e 'console.log(JSON.stringify({ value: 20 }))'",
          goal: "minimize" as const,
          weight: 1,
          unit: "ms" as const,
        },
      ],
    };

    const driver = new GitWorktreeDriver({ repoRoot: repoDir, allowedGlobs: ["src/**/*"] });
    const sandbox = new GitSandboxCoordinator(driver, { lockDir, repoRoot: repoDir });
    const coordinator = new McpServerCoordinator({
      rootDir: repoDir,
      sandbox,
      driver,
      config,
    });

    try {
      await coordinator.handleBaseline({ samples: 2 });
      await coordinator.handleStep({
        mutations: [{ relPath: "src/index.ts", content: "export const value = 2;\n" }],
        samples: 2,
      });

      // Sabotage git in the worktree: .git is a FILE in worktrees — corrupt it.
      const worktreeDir = sandbox.getContext()!.workingDir;
      fs.writeFileSync(path.join(worktreeDir, ".git"), "this is not a valid gitdir", "utf8");

      // F7: the failure must SURFACE, not be swallowed into a success report.
      await expect(coordinator.handleRollback()).rejects.toThrow(/git|rollback failed/i);
    } finally {
      if (sandbox.isLocked()) await Effect.runPromise(sandbox.release());
    }
  });
});

// ============================================================================
// Review round 3 — findings R1–R8
// ============================================================================

describe("McpServerCoordinator round-3 fixes (R1–R8)", () => {
  let testDir: string;
  let lockDir: string;
  let driver: InMemorySandboxDriver;
  let sandbox: GitSandboxCoordinator;
  let coordinator: McpServerCoordinator;
  let config: PerfGymConfig;

  const makeConfig = (latencyValue: number): PerfGymConfig => ({
    version: "1.0",
    target: { name: "r3-target", language: "typescript", files: ["src/**/*.ts"] },
    invariants: { command: "node -e 'process.exit(0)'", timeoutMs: 5000 },
    metrics: [
      {
        name: "latency",
        command: `node -e 'console.log(JSON.stringify({ value: ${latencyValue} }))'`,
        goal: "minimize",
        weight: 1,
        unit: "ms",
      },
    ],
  });

  beforeEach(() => {
    testDir = path.join(
      tmpdir(),
      `perfgym-coord-r3-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
    );
    fs.mkdirSync(testDir, { recursive: true });
    lockDir = path.join(testDir, ".perfgym", ".lock.d");

    config = makeConfig(100);
    fs.writeFileSync(path.join(testDir, ".perfgym.yaml"), stringifyYaml(config), "utf8");

    driver = new InMemorySandboxDriver({
      allowedGlobs: ["src/**/*.ts"],
      initialFiles: { "src/index.ts": "export const value = 1;\n" },
    });

    sandbox = new GitSandboxCoordinator(driver, { lockDir, repoRoot: testDir });
    coordinator = new McpServerCoordinator({ rootDir: testDir, sandbox, driver, config });
  });

  afterEach(async () => {
    if (sandbox.isLocked()) await Effect.runPromise(sandbox.release());
    try {
      fs.rmSync(testDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });

  /** baseline(100) → accept step 1 (cfg 40) → accept step 2 (cfg 20) → accept step 3 (cfg 15). */
  const seedThreeAcceptedSteps = async () => {
    await coordinator.handleBaseline({ samples: 2 });
    for (const [cfg, content] of [
      [40, "export const value = 2;\n"],
      [20, "export const value = 3;\n"],
      [15, "export const value = 4;\n"],
    ] as Array<[number, string]>) {
      coordinator.updateConfig(makeConfig(cfg));
      const step = await coordinator.handleStep({
        mutations: [{ relPath: "src/index.ts", content }],
        samples: 2,
      });
      expect(step.accepted).toBe(true);
    }
    coordinator.updateConfig(config);
  };

  // --- R3 -------------------------------------------------------------------
  it("R3: a pre-existing target file untouched by any mutation survives a full rollback", async () => {
    // A legit target-glob file that the coordinator never wrote via a mutation.
    fs.writeFileSync(
      path.join(testDir, "src", "keep.ts"),
      "export const keep = true;\n",
      "utf8"
    );

    await coordinator.handleBaseline({ samples: 2 });

    // Accepted step that CREATES a new file (goes into the driver + snapshots).
    coordinator.updateConfig(makeConfig(30));
    const step = await coordinator.handleStep({
      mutations: [
        { relPath: "src/index.ts", content: "export const value = 2;\n" },
        { relPath: "src/extra.ts", content: "export const extra =true;\n" },
      ],
      samples: 2,
    });
    expect(step.accepted).toBe(true);
    coordinator.updateConfig(config);

    // Roll everything back to baseline.
    await coordinator.handleRollback();

    expect(fs.existsSync(path.join(testDir, "src", "extra.ts"))).toBe(false);
    expect(await Effect.runPromise(driver.readFile("src/index.ts"))).toBe("export const value = 1;\n");

    // The bug: removeDiskFilesNotInSnapshot deleted keep.ts just because the
    // baseline in-memory snapshot never contained it. It must survive.
    expect(fs.existsSync(path.join(testDir, "src", "keep.ts"))).toBe(true);
    expect(fs.readFileSync(path.join(testDir, "src", "keep.ts"), "utf8")).toBe(
      "export const keep = true;\n"
    );
  });

  // --- R2 -------------------------------------------------------------------
  it("R2: step numbers stay monotonic after a full rewind (no duplicate stepNumbers)", async () => {
    await coordinator.handleBaseline({ samples: 2 });

    // Accept steps 1 and 2.
    coordinator.updateConfig(makeConfig(40)); // step 1: +60%
    const step1 = await coordinator.handleStep({
      mutations: [{ relPath: "src/index.ts", content: "export const value = 2;\n" }],
      samples: 2,
    });
    expect(step1.accepted).toBe(true);

    coordinator.updateConfig(makeConfig(20)); // step 2: +80%
    const step2 = await coordinator.handleStep({
      mutations: [{ relPath: "src/index.ts", content: "export const value = 3;\n" }],
      samples: 2,
    });
    expect(step2.accepted).toBe(true);

    // Roll back all the way to the baseline.
    const rb1 = await coordinator.handleRollback(); // undoes step 2 → restored 1
    expect(rb1.rolledBackStep).toBe(2);
    const rb2 = await coordinator.handleRollback(); // undoes step 1 → restored 0
    expect(rb2.rolledBackStep).toBe(1);

    // Run a fresh step: it must be numbered 3 (next after the highest
    // history stepNumber), NOT 1 (the rewound pointer) — the old bug reused
    // the rewound totalStepCount and produced duplicate step numbers.
    coordinator.updateConfig(makeConfig(20));
    const step3 = await coordinator.handleStep({
      mutations: [{ relPath: "src/index.ts", content: "export const value = 5;\n" }],
      samples: 2,
    });
    expect(step3.accepted).toBe(true);
    expect(step3.iteration).toBe(3);

    const status = await coordinator.handleStatus();
    const numbers = status.stepHistory.map((h) => h.stepNumber);
    expect(new Set(numbers).size).toBe(numbers.length);
    expect(numbers[numbers.length - 1]).toBe(3);
    expect(status.stepHistory[2].status).toBe("ACCEPTED");
  });

  // --- R4 (coordinator-level honesty guard) ----------------------------------
  it("R4: rollback with no restore material (fresh in-memory coordinator) refuses instead of lying", async () => {
    await seedThreeAcceptedSteps();

    // Simulate an MCP-style FRESH coordinator: seeded state on disk (with
    // history) but no in-session snapshots and no recorded commit hashes.
    const freshDriver = new InMemorySandboxDriver({
      allowedGlobs: ["src/**/*.ts"],
      initialFiles: { "src/index.ts": "export const value = 1;\n" },
    });
    const freshSandbox = new GitSandboxCoordinator(freshDriver, {
      lockDir,
      repoRoot: testDir,
    });
    const fresh = new McpServerCoordinator({
      rootDir: testDir,
      sandbox: freshSandbox,
      driver: freshDriver,
      config,
    });

    // Strip commit material so nothing can be restored.
    const state = loadSession(testDir) as { history?: Array<{ commitHash?: string }> };
    for (const h of state.history ?? []) delete h.commitHash;
    saveSession(testDir, state as never);

    // The seeding session holds the sandbox lock (baseline acquired it);
    // release it so the FRESH coordinator is not refused with "lock busy"
    // (the simulated MCP call happens in another process / later session).
    await Effect.runPromise(sandbox.release());

    await expect(fresh.handleRollback()).rejects.toThrow(
      /no .*snapshot|restore material|Rollback failed/i
    );

    // The lie must not be able to happen: the state file still marks the
    // steps ACCEPTED (the failed rollback must not have mutated history).
    const after = loadSession(testDir) as {
      history?: Array<{ stepNumber: number; status: string }>;
    };
    expect(after.history?.every((h) => h.status === "ACCEPTED")).toBe(true);
    expect(freshSandbox.isLocked()).toBe(false);
  });

  // --- R5 -------------------------------------------------------------------
  it("R5: acceptedStepCount counts every accepted step, not only new-best ones", async () => {
    await coordinator.handleBaseline({ samples: 2 });

    coordinator.updateConfig(makeConfig(40)); // step 1: +60% → new best
    const step1 = await coordinator.handleStep({
      mutations: [{ relPath: "src/index.ts", content: "export const value = 2;\n" }],
      samples: 2,
    });
    expect(step1.accepted).toBe(true);

    coordinator.updateConfig(makeConfig(45)); // step 2: worse than current 40, yet +55% vs baseline → still accepted
    const step2 = await coordinator.handleStep({
      mutations: [{ relPath: "src/index.ts", content: "export const value = 3;\n" }],
      samples: 2,
    });
    expect(step2.accepted).toBe(true);

    const status = await coordinator.handleStatus();
    expect(status.stepHistory.filter((h) => h.status === "ACCEPTED").length).toBe(2);
    expect(status.currentStep).toBe(2);

    // The old bug: acceptedStepCount only bumped on a new best (would be 1).
    expect(status).toHaveProperty("bestStep", 1);
    const written = fs.readFileSync(
      path.join(testDir, ".perfgym", "state.json"),
      "utf8"
    );
    const state = JSON.parse(written) as { acceptedStepCount: number; bestStep?: number };
    expect(state.acceptedStepCount).toBe(2);
    expect(state.bestStep).toBe(1);
  });

  // --- R6 -------------------------------------------------------------------
  it("R6: handleLint surfaces rule/parse errors via scanErrors and fails the scan", async () => {
    await coordinator.handleBaseline({ samples: 2 });

    const outcome = await coordinator.handleLint({
      files: ["src/index.ts"],
      rules: [
        {
          id: "broken-pattern",
          message: "malformed rule config",
          severity: "warning",
          penalty: 0,
          pattern: "$$$X",
          // An unsupported language makes parseAndMatch throw (ast-grep
          // itself is parse-error tolerant, so this exercises the error path).
          language: "not-a-real-language",
        },
      ],
    });

    expect(outcome.passed).toBe(false);
    expect(outcome.scanErrors!.length).toBeGreaterThanOrEqual(1);
    expect(outcome.scanErrors![0]).toContain("broken-pattern");
  });

  it("applies a rule's inside relation: fetch outside a loop is not flagged", async () => {
    fs.mkdirSync(path.join(testDir, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(testDir, "src", "api.ts"),
      "for (const url of urls) {\n  await fetch(url);\n}\nawait fetch(single);\n",
      "utf8",
    );

    const outcome = await coordinator.handleLint({
      files: ["src/api.ts"],
      rules: [
        {
          id: "no-fetch-in-loop",
          message: "network fetch inside a loop",
          severity: "error",
          penalty: 50,
          pattern: "fetch($$$ARGS)",
          inside: ["for_in_statement", "for_statement"],
        },
      ],
    });

    // Only the fetch inside the loop (1-based line 2), never the one after it.
    expect(outcome.violations.map((v) => v.line)).toEqual([2]);
  });

  // --- R7 -------------------------------------------------------------------
  it("R7: handleBenchmark throws when an unknown metric name is requested", async () => {
    await coordinator.handleBaseline({ samples: 2 });

    await expect(coordinator.handleBenchmark({ metric: "does-not-exist" })).rejects.toThrow(
      /Unknown metric 'does-not-exist'\. Configured: latency/
    );
  });

  // --- coverage gap (review follow-up): best ≠ most-recent after cascade ------
  it("recovers best as max over survivors after cascade — not the most recent survivor", async () => {
    await coordinator.handleBaseline({ samples: 2 });

    coordinator.updateConfig(makeConfig(40)); // step 1: +60% → score 60 (best)
    const step1 = await coordinator.handleStep({
      mutations: [{ relPath: "src/index.ts", content: "export const value = 2;\n" }],
      samples: 2,
    });

    coordinator.updateConfig(makeConfig(50)); // step 2: +50% → score 50
    const step2 = await coordinator.handleStep({
      mutations: [{ relPath: "src/index.ts", content: "export const value = 5;\n" }],
      samples: 2,
    });

    coordinator.updateConfig(makeConfig(45)); // step 3: +55% → score 55
    const step3 = await coordinator.handleStep({
      mutations: [{ relPath: "src/index.ts", content: "export const value = 6;\n" }],
      samples: 2,
    });

    expect(step1.accepted && step2.accepted && step3.accepted).toBe(true);

    // Roll back step 3: survivors are {1: 60, 2: 50}. The most recent
    // survivor is step 2 (50), but the BEST is step 1 (60) — the recomputation
    // must scan all survivors, not just take the last one.
    await coordinator.handleRollback({ stepNumber: 3 });
    const status = await coordinator.handleStatus();

    expect(status.stepHistory[0].status).toBe("ACCEPTED");
    expect(status.stepHistory[1].status).toBe("ACCEPTED");
    expect(status.stepHistory[2].status).toBe("ROLLED_BACK");
    expect(status.bestFitnessScore).toBe(60);
    expect(status.bestStep).toBe(1);
    expect(status.currentStep).toBe(2); // pointer rewounds to the restored step 2
    expect(status.currentValues.latency).toBe(50);
  });

  // --- R8 (imports-free check lives in commands.test.ts) ---------------------
});

describe("McpServerCoordinator live-session wiring (Ticket #48)", () => {
  let testDir: string;
  let lockDir: string;
  let driver: InMemorySandboxDriver;
  let sandbox: GitSandboxCoordinator;
  let coordinator: McpServerCoordinator;
  let config: PerfGymConfig;
  let makeConfig: (value: number) => PerfGymConfig;

  beforeEach(() => {
    testDir = path.join(
      tmpdir(),
      `perfgym-coord-live-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    );
    fs.mkdirSync(testDir, { recursive: true });
    lockDir = path.join(testDir, ".perfgym", ".lock.d");

    makeConfig = (value: number): PerfGymConfig => ({
      version: "1.0",
      target: { name: "live-target", language: "typescript", files: ["src/**/*.ts"] },
      invariants: { command: "node -e 'process.exit(0)'", timeoutMs: 5000 },
      metrics: [
        {
          name: "latency",
          command: `node -e 'console.log(JSON.stringify({ value: ${value} }))'`,
          goal: "minimize",
          weight: 1,
          unit: "ms",
        },
      ],
    });
    config = makeConfig(100);

    fs.writeFileSync(path.join(testDir, ".perfgym.yaml"), stringifyYaml(config), "utf8");

    driver = new InMemorySandboxDriver({
      allowedGlobs: ["src/**/*.ts"],
      initialFiles: { "src/index.ts": "export const value = 1;\n" },
    });
    sandbox = new GitSandboxCoordinator(driver, { lockDir, repoRoot: testDir });
    coordinator = new McpServerCoordinator({ rootDir: testDir, sandbox, driver, config });
  });

  afterEach(async () => {
    if (sandbox.isLocked()) await Effect.runPromise(sandbox.release());
    try {
      fs.rmSync(testDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup errors
    }
  });

  const liveBlob = (dir: string): Record<string, unknown> => {
    const doc = JSON.parse(
      fs.readFileSync(path.join(dir, ".perfgym", "state.json"), "utf8"),
    ) as Record<string, unknown>;
    return (doc.session as Record<string, unknown>) ?? {};
  };

  it("handleStep records the session store transitions and serializes the acquired lock (P2)", async () => {
    await coordinator.handleBaseline({ samples: 2 });
    expect(liveBlob(testDir).status).toBe("idle"); // baseline completed
    // Release the baseline's lock so handleStep has to acquire FRESH — that
    // is the acquire whose metadata must be serialized (P2).
    await Effect.runPromise(sandbox.release());

    coordinator.updateConfig(makeConfig(50));
    await coordinator.handleStep({
      mutations: [{ relPath: "src/index.ts", content: "export const value = 2;\n" }],
      samples: 2,
    });

    const session = liveBlob(testDir);
    expect(session.status).toBe("accepted");
    expect(session.bestScore).toBe(50); // +50% delta from a 100 baseline
    expect(session.bestStep).toBe(1);
    expect((session.history as unknown[]).length).toBe(1);

    // P2 + S2: the lock metadata of the ALREADY-ACQUIRED sandbox lock is
    // serialized into the state file — and the snapshot mirrors the REAL
    // lockfile metadata, it never guesses.
    const realMeta = JSON.parse(
      fs.readFileSync(path.join(lockDir, "metadata.json"), "utf8"),
    ) as { pid: number; runId: string };
    expect(session.lock).not.toBeNull();
    expect((session.lock as { pid: number }).pid).toBe(realMeta.pid);
    expect((session.lock as { runId: string }).runId).toBe(realMeta.runId);
  });

  it("handleStep marks a rejected step rolled back in the live history", async () => {
    await coordinator.handleBaseline({ samples: 2 });
    coordinator.updateConfig(makeConfig(150)); // regression → rejected

    await coordinator.handleStep({
      mutations: [{ relPath: "src/index.ts", content: "export const value = 3;\n" }],
      samples: 2,
    });

    const session = liveBlob(testDir);
    expect((session.history as Array<Record<string, unknown>>)[0].rolledBack).toBe(true);
  });

  it("handleStatus reports the live session, last-updated timestamp and lock heartbeat", async () => {
    await coordinator.handleBaseline({ samples: 2 });
    coordinator.updateConfig(makeConfig(50));
    await coordinator.handleStep({
      mutations: [{ relPath: "src/index.ts", content: "export const value = 2;\n" }],
      samples: 2,
    });

    const stateFile = path.join(testDir, ".perfgym", "state.json");
    const before = fs.readFileSync(stateFile, "utf8");
    const status = await coordinator.handleStatus();

    expect(status.sessionStatus).toBe("running");
    expect(status.lastUpdatedAt).toBeGreaterThan(0);
    expect(status.liveSession).not.toBeNull();
    expect(status.liveSession!.history).toHaveLength(1);
    expect(status.liveSession!.history[0].accepted).toBe(true);
    expect(status.liveSession!.lastUpdatedAt).toBeGreaterThan(0);
    expect(status.liveSession!.lock).not.toBeNull();
    expect(status.liveSession!.lock!.runId).toBe((liveBlob(testDir).lock as { runId: string }).runId);

    // After release, non-completed live session with no lock reports idle
    await Effect.runPromise(coordinator.getSandbox().release());
    const idleStatus = await coordinator.handleStatus();
    expect(idleStatus.sessionStatus).toBe("idle");

    // Read-only invariant of #48: status never writes the state file.
    expect(fs.readFileSync(stateFile, "utf8")).toBe(before);
  });

  it("handleStatus derives sessionStatus: completed from live status, running from active lock, idle otherwise", async () => {
    await coordinator.handleBaseline({ samples: 2 });
    await Effect.runPromise(coordinator.getSandbox().release());

    const live = liveSessionFor(testDir);
    live.setStatus("completed");
    let status = await coordinator.handleStatus();
    expect(status.sessionStatus).toBe("completed");

    // When mutating or evaluating but no lock held (e.g. crashed process), reports idle
    live.setStatus("mutating");
    status = await coordinator.handleStatus();
    expect(status.sessionStatus).toBe("idle");
  });

  it("handleRollback marks the session steps rolled back from the target and reconciles the best", async () => {
    await coordinator.handleBaseline({ samples: 2 });

    coordinator.updateConfig(makeConfig(40)); // step 1: +60% → 60
    await coordinator.handleStep({
      mutations: [{ relPath: "src/index.ts", content: "export const value = 2;\n" }],
      samples: 2,
    });
    coordinator.updateConfig(makeConfig(50)); // step 2: +50% → 50
    await coordinator.handleStep({
      mutations: [{ relPath: "src/index.ts", content: "export const value = 5;\n" }],
      samples: 2,
    });

    // Release the surrounding session lock: the rollback then performs its
    // own acquire/release cycle, which the serialized snapshot must follow.
    await Effect.runPromise(sandbox.release());

    await coordinator.handleRollback({ stepNumber: 2 });

    const session = liveBlob(testDir);
    const history = session.history as Array<Record<string, unknown>>;
    expect(history[0].rolledBack).toBeUndefined();
    expect(history[1].rolledBack).toBe(true);
    // Reconciled best: the surviving accepted step, not the rolled-back one.
    expect(session.bestStep).toBe(1);
    expect(session.bestScore).toBe(60);

    // The rollback acquired AND released the lock: the serialized lock clears.
    expect(session.lock).toBeNull();
  });

  it("handleRollback clears the serialized lock when IT acquired and released it", async () => {
    await coordinator.handleBaseline({ samples: 2 });
    // A genuine improvement so the rollback target is an ACCEPTED step.
    coordinator.updateConfig(makeConfig(50));
    await coordinator.handleStep({
      mutations: [{ relPath: "src/index.ts", content: "export const value = 2;\n" }],
      samples: 2,
    });

    // Release the surrounding session lock first, so the rollback performs
    // its own acquire/release cycle (F5) — the serialized snapshot must
    // follow the real lock, i.e. end up cleared.
    await Effect.runPromise(sandbox.release());

    await coordinator.handleRollback({ stepNumber: 1 });

    expect(liveBlob(testDir).lock).toBeNull();
  });

  it("a failed baseline leaves NO state file on disk — no fake initialized session (CR3)", async () => {
    const stateFile = path.join(testDir, ".perfgym", "state.json");
    expect(fs.existsSync(stateFile)).toBe(false);

    coordinator.updateConfig({
      ...config,
      invariants: { command: "node -e 'process.exit(1)'", timeoutMs: 5000 },
    });
    await expect(coordinator.handleBaseline({ samples: 2 })).rejects.toThrow(
      /Invariant gate failed during baseline/,
    );

    // Nothing was persisted: the disk must not impersonate an initialized
    // session (the B1 guarantee of #46 holds even when the baseline fails).
    expect(fs.existsSync(stateFile)).toBe(false);
    expect(loadSession(testDir)).toBeNull();
    const status = await coordinator.handleStatus();
    expect(status.initialized).toBe(false);
    expect(status.sessionStatus).toBe("not_initialized");
  });

  it("uses ONE fallback runId for the lock, the live session and its lock snapshot (CR4)", async () => {
    // A ticking clock: every Date.now() call returns a value one second AFTER
    // the previous one, so two independently evaluated fallback runIds differ.
    const realNow = Date.now;
    let ticks = 0;
    const clockSpy = vi.spyOn(Date, "now").mockImplementation(() => realNow() + ticks++ * 1000);
    try {
      await coordinator.handleBaseline({ samples: 2 });
    } finally {
      clockSpy.mockRestore();
    }

    const session = liveBlob(testDir);
    const metaRunId = (
      JSON.parse(fs.readFileSync(path.join(lockDir, "metadata.json"), "utf8")) as { runId: string }
    ).runId;
    expect(session.runId).toBe(metaRunId);
    expect((session.lock as { runId: string }).runId).toBe(metaRunId);
    expect(session.status).toBe("idle");
  });

  it("a baseline-rewind rollback also rolls the live session back to a clean slate (F2)", async () => {
    await coordinator.handleBaseline({ samples: 2 });
    // Two genuine improvements so two live steps are recorded.
    coordinator.updateConfig(makeConfig(50));
    await coordinator.handleStep({
      mutations: [{ relPath: "src/index.ts", content: "export const value = 2;\n" }],
      samples: 2,
    });
    coordinator.updateConfig(makeConfig(30));
    await coordinator.handleStep({
      mutations: [{ relPath: "src/index.ts", content: "export const value = 3;\n" }],
      samples: 2,
    });

    // Rewind ALL the way to baseline: roll the last step back, then again —
    // the second rollback has no accepted legacy steps left, so `targetIndex`
    // is undefined and the live blob mirror used to be skipped entirely.
    await Effect.runPromise(sandbox.release());
    await coordinator.handleRollback();
    await coordinator.handleRollback();

    const blob = liveBlob(testDir);
    expect(blob.status).toBe("rolled_back");
    for (const entry of blob.history as Array<{ rolledBack?: boolean }>) {
      expect(entry.rolledBack).toBe(true);
    }
    // The undone best must not survive: a later run must seed from the
    // baseline, not Math.max(blob-best, legacy-best) of the dead session.
    expect((blob as { bestScore: number | null }).bestScore).toBeNull();
    expect((blob as { bestStep: number | null }).bestStep).toBeNull();
  });

  it("handleBaseline and handleBenchmark enforce benchmark.timerStamps: required and honor per-metric requireTimerStamp: false (ticket #104)", async () => {
    const requiredConfig: PerfGymConfig = {
      ...config,
      benchmark: { warmupIterations: 0, timerStamps: "required" },
      metrics: [
        {
          ...config.metrics[0]!,
          command: "echo 42",
        },
      ],
    };
    coordinator.updateConfig(requiredConfig);

    await expect(coordinator.handleBaseline({ samples: 1 })).rejects.toThrow(
      /missing required timer stamp/i,
    );
    await expect(coordinator.handleBenchmark({ samples: 1 })).rejects.toThrow(
      /missing required timer stamp/i,
    );

    const overrideConfig: PerfGymConfig = {
      ...requiredConfig,
      metrics: [
        {
          ...requiredConfig.metrics[0]!,
          requireTimerStamp: false,
        },
      ],
    };
    coordinator.updateConfig(overrideConfig);

    const baselineOutcome = await coordinator.handleBaseline({ samples: 1 });
    expect(baselineOutcome.baselineMetrics.latency).toBe(42);

    const benchOutcome = await coordinator.handleBenchmark({ samples: 1 });
    expect(benchOutcome.currentValue).toBe(42);
  });

  it("handleBaseline releases sandbox lock and preserves typed errors on invariant or benchmark failure", async () => {
    coordinator.updateConfig({
      ...config,
      invariants: { command: "node -e 'process.exit(1)'", timeoutMs: 5000 },
    });
    let invErr: unknown;
    try {
      await coordinator.handleBaseline({ samples: 1 });
    } catch (err) {
      invErr = err;
    }
    expect(invErr).toBeInstanceOf(InvariantFailureError);
    expect(exitCodeForError(invErr)).toBe(5);
    expect(sandbox.isLocked()).toBe(false);

    coordinator.updateConfig({
      ...config,
      invariants: { command: "node -e 'process.exit(0)'", timeoutMs: 5000 },
      metrics: [{ ...config.metrics[0]!, command: "node -e 'process.exit(1)'" }],
    });
    let benchErr: unknown;
    try {
      await coordinator.handleBaseline({ samples: 1 });
    } catch (err) {
      benchErr = err;
    }
    expect(benchErr).toBeInstanceOf(BenchmarkExecutionError);
    expect(exitCodeForError(benchErr)).toBe(5);
    expect(sandbox.isLocked()).toBe(false);
  });

  it("handleBaseline and handleTest forward the injected executor", async () => {
    const execSpy = vi.fn<CommandExecutor["exec"]>().mockImplementation(async (cmd) => ({
      code: 0,
      stdout: cmd.includes("echo") ? "42\n" : "ok\n",
      stderr: "",
      durationMs: 1,
      timedOut: false,
      blocked: false,
      backend: "plain",
    }));
    const spyExecutor: CommandExecutor = {
      backend: "plain",
      exec: execSpy,
    };
    const spyCoord = new McpServerCoordinator({
      rootDir: testDir,
      lockDir,
      driver,
      sandbox,
      executor: spyExecutor,
      config: {
        ...config,
        benchmark: { warmupIterations: 0 },
        metrics: [{ ...config.metrics[0]!, command: "echo 42" }],
      },
    });

    await spyCoord.handleTest();
    expect(execSpy).toHaveBeenCalledTimes(1);

    await spyCoord.handleBaseline({ samples: 1 });
    expect(execSpy.mock.calls.length).toBeGreaterThanOrEqual(3);
  });
});

