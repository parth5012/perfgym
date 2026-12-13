import { describe, expect, it } from "vitest";
import { Effect } from "effect";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createFormatter } from "../formatter/index.js";
import {
  DEFAULT_BENCHMARK_SAMPLES,
  DEFAULT_BENCHMARK_WARMUP,
  DEFAULT_HARNESS_DIR,
  MAX_BENCHMARK_SAMPLES,
  MAX_BENCHMARK_TIMEOUT_MS,
  MAX_BENCHMARK_WARMUP,
  computeBenchmarkDistribution,
  computeIqr,
  computeMad,
  computeMetricResult,
  computeStddev,
  parseBenchmarkValue,
  resolveBenchmarkTimeoutMs,
  resolveSampleCount,
  resolveWarmupCount,
  runBenchmark,
} from "./benchmark.js";
import { BenchmarkExecutionError } from "../errors.js";
import type { BenchmarkDistribution } from "../index.js";
import { TIMER_STAMP_PREFIX } from "./bootstrap.js";
import { CHECKSUM_PREFIX, computeChecksum } from "../bench/blackhole.js";
import type { CommandExecutor, ExecResult } from "../executor/index.js";

/**
 * Counting benchmark fixture (ticket #53): every spawn — warm-up or measured —
 * appends its own 1-based index to a counter file and prints it, so a test can
 * prove WHICH spawns were discarded and which were sampled. `onSpawn` is plain
 * JS executed after the counter bump, before the index is printed (it lives in
 * the script file, so no shell quoting is involved).
 */
const writeCountingBenchmark = (
  dir: string,
  onSpawn = ""
): { command: string; counter: string } => {
  const counter = join(dir, "counter");
  const script = join(dir, "bench.js");
  writeFileSync(
    script,
    [
      "const fs = require('node:fs');",
      "const p = process.argv[2];",
      "const n = (fs.existsSync(p) ? fs.readFileSync(p, 'utf8').split('\\n').filter(Boolean).length : 0) + 1;",
      "fs.appendFileSync(p, n + '\\n');",
      ...(onSpawn === "" ? [] : [onSpawn]),
      "console.log(n);",
    ].join("\n")
  );
  return { command: `node ${script} ${counter}`, counter };
};

/** Number of benchmark spawns recorded in the counter file so far. */
const spawnCount = (counter: string): number => {
  try {
    return readFileSync(counter, "utf8").split("\n").filter(Boolean).length;
  } catch {
    return 0;
  }
};

/**
 * Unwrap either the distribution or the typed BenchmarkExecutionError,
 * mirroring the catchTag style used in invariants.test.ts.
 */
async function runBenchmarkSafe(
  options: Parameters<typeof runBenchmark>[0]
): Promise<
  | { ok: true; distribution: BenchmarkDistribution }
  | { ok: false; error: BenchmarkExecutionError }
> {
  const result = await Effect.runPromise(
    runBenchmark(options).pipe(
      Effect.map((distribution) => ({ ok: true as const, distribution })),
      Effect.catchTag("BenchmarkExecutionError", (error) =>
        Effect.succeed({ ok: false as const, error })
      )
    )
  );
  return result;
}

describe("computeBenchmarkDistribution (hand-computed fixtures)", () => {
  // Even-sized, unsorted input: sorted is [10, 20, 30, 40].
  // Linear-interpolation percentiles: p50=25, p90=37, p95=38.5, p99=39.7.
  // MAD = median(|x-25| over [15,5,5,15]) = median([5,5,15,15]) = 10.
  // IQR = p75-p25 = 32.5 - 17.5 = 15. Population stddev = sqrt(500/4) = sqrt(125).
  it("computes robust metrics for an even-sized unsorted sample", () => {
    const dist = computeBenchmarkDistribution([20, 10, 40, 30], "ms");

    expect(dist.samples).toEqual([20, 10, 40, 30]); // original capture order preserved
    expect(dist.sampleCount).toBe(4);
    expect(dist.unit).toBe("ms");
    expect(dist.min).toBe(10);
    expect(dist.max).toBe(40);
    expect(dist.p50).toBeCloseTo(25, 12);
    expect(dist.p90).toBeCloseTo(37, 12);
    expect(dist.p95).toBeCloseTo(38.5, 12);
    expect(dist.p99).toBeCloseTo(39.7, 12);
    expect(dist.mad).toBeCloseTo(10, 12);
    expect(dist.iqr).toBeCloseTo(15, 12);
    expect(dist.stddev).toBeCloseTo(Math.sqrt(125), 12);
  });

  // Odd-sized input: sorted is [1,2,3,4,5]. p50=3, p90=4.6, p95=4.8, p99=4.96.
  // MAD = median([2,1,0,1,2] sorted [0,1,1,2,2]) = 1. IQR = 4-2 = 2. stddev = sqrt(10/5) = sqrt(2).
  it("computes robust metrics for an odd-sized sample", () => {
    const dist = computeBenchmarkDistribution([5, 3, 1, 4, 2]);

    expect(dist.p50).toBe(3);
    expect(dist.p90).toBeCloseTo(4.6, 12);
    expect(dist.p95).toBeCloseTo(4.8, 12);
    expect(dist.p99).toBeCloseTo(4.96, 12);
    expect(dist.mad).toBe(1);
    expect(dist.iqr).toBe(2);
    expect(dist.stddev).toBeCloseTo(Math.sqrt(2), 12);
    expect(dist.unit).toBe("count"); // default unit
  });

  it("MAD/IQR stay robust against a heavy outlier (unlike stddev)", () => {
    // Base: sorted [90,95,100,105,110], median 100, devs [10,5,0,5,10] → MAD = 5.
    const stable = computeMad([90, 95, 100, 105, 110]);
    // Same samples with one catastrophic outlier: median stays 100 → MAD unchanged.
    const withOutlier = computeMad([90, 95, 100, 105, 100000]);
    expect(stable).toBe(5);
    expect(withOutlier).toBe(stable);
    expect(computeIqr([90, 95, 100, 105, 100000])).toBe(computeIqr([90, 95, 100, 105, 110]));
    // stddev, by contrast, explodes by orders of magnitude.
    const stddevRatio = computeStddev([90, 95, 100, 105, 100000]) / computeStddev([90, 95, 100, 105, 110]);
    expect(stddevRatio).toBeGreaterThan(100);
  });

  it("throws for an empty sample array", () => {
    expect(() => computeBenchmarkDistribution([])).toThrow();
  });
});

describe("computeMad / computeIqr / computeStddev", () => {
  it("MAD = median(|x_i - median(X)|)", () => {
    expect(computeMad([7, 7, 7, 7])).toBe(0);
    expect(computeMad([1, 2, 3, 4, 100])).toBe(1);
  });

  it("IQR = p75 - p25 with interpolation", () => {
    // sorted [0,10,20,30,40,50,60,70,80,90]: p25=22.5, p75=67.5 → IQR=45
    expect(computeIqr([90, 0, 80, 10, 70, 20, 60, 30, 50, 40])).toBeCloseTo(45, 12);
  });

  it("population stddev", () => {
    expect(computeStddev([4, 4, 4, 4])).toBe(0);
    expect(computeStddev([1, 2, 3, 4, 5])).toBeCloseTo(Math.sqrt(2), 12);
  });
});

describe("resolveSampleCount / resolveBenchmarkTimeoutMs", () => {
  it("defaults to 5 samples and clamps 1..20", () => {
    expect(resolveSampleCount(undefined)).toBe(DEFAULT_BENCHMARK_SAMPLES);
    expect(resolveSampleCount(0)).toBe(1);
    expect(resolveSampleCount(-3)).toBe(1);
    expect(resolveSampleCount(25)).toBe(MAX_BENCHMARK_SAMPLES);
    expect(resolveSampleCount(Infinity)).toBe(MAX_BENCHMARK_SAMPLES);
    expect(resolveSampleCount(7)).toBe(7);
  });

  it("resolves benchmark timeout with a hard cap", () => {
    expect(resolveBenchmarkTimeoutMs(undefined)).toBeGreaterThan(0);
    expect(resolveBenchmarkTimeoutMs(300)).toBe(300);
    expect(resolveBenchmarkTimeoutMs(-1)).toBe(resolveBenchmarkTimeoutMs(undefined));
    expect(resolveBenchmarkTimeoutMs(Number.MAX_SAFE_INTEGER)).toBe(MAX_BENCHMARK_TIMEOUT_MS);
    expect(resolveBenchmarkTimeoutMs(Infinity)).toBe(MAX_BENCHMARK_TIMEOUT_MS);
  });

  it("defaults warm-ups to 5 and clamps the count into 0..20 (AC5)", () => {
    expect(DEFAULT_BENCHMARK_WARMUP).toBe(5);
    expect(MAX_BENCHMARK_WARMUP).toBe(20);
    expect(resolveWarmupCount(undefined)).toBe(5);
    expect(resolveWarmupCount(0)).toBe(0);
    expect(resolveWarmupCount(-4)).toBe(0);
    expect(resolveWarmupCount(3)).toBe(3);
    expect(resolveWarmupCount(21)).toBe(20);
    expect(resolveWarmupCount(Infinity)).toBe(20);
    // A fractional count must not round UP into an extra spawn: the loop
    // `i < warmupCount` would otherwise run Math.ceil(2.5) = 3 spawns.
    expect(resolveWarmupCount(2.5)).toBe(2);
  });
});

describe("parseBenchmarkValue (deterministic seam)", () => {
  it("parses whole-stdout JSON with the standard metric keys", () => {
    expect(parseBenchmarkValue('{"value":1234567}\n')).toEqual({
      value: 1234567,
      source: "json",
    });
    expect(parseBenchmarkValue('{"cycles":987654}')).toMatchObject({ value: 987654 });
    expect(parseBenchmarkValue('{"ops_per_sec":1234.5}')).toMatchObject({ value: 1234.5 });
    expect(parseBenchmarkValue('{"result":42}')).toMatchObject({ value: 42 });
    // liberal: numeric strings are accepted
    expect(parseBenchmarkValue('{"value":"42"}')).toMatchObject({ value: 42 });
  });

  it("uses key priority (value before cycles before ops_per_sec before result)", () => {
    expect(parseBenchmarkValue('{"result":1,"ops_per_sec":2,"cycles":3,"value":4}')).toMatchObject({
      value: 4,
    });
  });

  it("finds a JSON metric line embedded in noisy output", () => {
    const stdout = "warming up...\n{\"ops_per_sec\": 987.5}\ndone\n";
    expect(parseBenchmarkValue(stdout)).toEqual({ value: 987.5, source: "json" });
  });

  it("falls back to the last numeric token in stdout", () => {
    expect(parseBenchmarkValue("Benchmark took 1234567 ns\n")).toEqual({
      value: 1234567,
      source: "stdout",
    });
    expect(parseBenchmarkValue("3.14")).toEqual({ value: 3.14, source: "stdout" });
    expect(parseBenchmarkValue("iterations=100 score=555\n")).toEqual({
      value: 555,
      source: "stdout",
    });
  });

  it("returns null for non-numeric output", () => {
    expect(parseBenchmarkValue("no numbers here")).toBeNull();
    expect(parseBenchmarkValue("")).toBeNull();
  });

  it("ignores JSON without any metric keys unless a trailing number exists", () => {
    expect(parseBenchmarkValue('{"foo":"bar"} 123')).toMatchObject({ value: 123 });
    expect(parseBenchmarkValue('{"foo":"bar"}')).toBeNull();
  });

  it("handles ANSI escape sequences, thousands separators, non-finite values, and noisy multi-line JSON", () => {
    // ANSI-wrapped value Score: \x1b[32m42\x1b[0m -> 42
    expect(parseBenchmarkValue("Score: \x1b[32m42\x1b[0m")).toEqual({
      value: 42,
      source: "stdout",
    });

    // 1,000,000 ops/sec -> 1000000
    expect(parseBenchmarkValue("1,000,000 ops/sec")).toEqual({
      value: 1000000,
      source: "stdout",
    });

    // 1e999 -> null/error
    expect(parseBenchmarkValue("1e999")).toBeNull();

    // pretty-printed JSON with noise lines around it -> parsed
    const noisyJson = `
Starting benchmark run...
DEBUG: environment initialized
{
  "ops_per_sec": 4500.5,
  "status": "ok"
}
Cleaning up temp files...
Benchmark complete!
`;
    expect(parseBenchmarkValue(noisyJson)).toEqual({
      value: 4500.5,
      source: "json",
    });
  });

  it("scans multiple JSON objects and parses metric keys without falling back", () => {
    expect(
      parseBenchmarkValue('{"log":"telemetry", "ignored": 5}\n{"value": 42}')
    ).toEqual({
      value: 42,
      source: "json",
    });
  });

  it("regression: compact JSON arrays/objects are not corrupted by thousands separator removal", () => {
    expect(parseBenchmarkValue('{"samples":[1,2,3],"value":101}')).toEqual({
      value: 101,
      source: "json",
    });
    expect(parseBenchmarkValue('{"a":1,"b":2,"value":99}')).toEqual({
      value: 99,
      source: "json",
    });
  });
});

describe("computeMetricResult (minimize vs maximize semantics)", () => {
  it("minimize: lower is better, positive delta means improvement", () => {
    expect(computeMetricResult("latency", 100, 90, "ms", "minimize")).toEqual({
      name: "latency",
      value: 90,
      unit: "ms",
      improved: true,
      deltaPercent: 10,
    });
    const regression = computeMetricResult("latency", 100, 110, "ms", "minimize");
    expect(regression.improved).toBe(false);
    expect(regression.deltaPercent).toBeCloseTo(-10, 12);
    expect(computeMetricResult("latency", 100, 100, "ms", "minimize").improved).toBe(false);
  });

  it("maximize: higher is better, positive delta means improvement", () => {
    expect(computeMetricResult("throughput", 100, 120, "count", "maximize")).toEqual({
      name: "throughput",
      value: 120,
      unit: "count",
      improved: true,
      deltaPercent: 20,
    });
    const regression = computeMetricResult("throughput", 100, 80, "count", "maximize");
    expect(regression.improved).toBe(false);
    expect(regression.deltaPercent).toBeCloseTo(-20, 12);
  });

  it("baseline=0 guard: deltaPercent pinned to 0, improved by direct comparison", () => {
    const minimize = computeMetricResult("latency", 0, 5, "ms", "minimize");
    expect(minimize.deltaPercent).toBe(0);
    expect(minimize.improved).toBe(false);
    const maximize = computeMetricResult("throughput", 0, 5, "count", "maximize");
    expect(maximize.deltaPercent).toBe(0);
    expect(maximize.improved).toBe(true);
    // Equal values are never an improvement.
    expect(computeMetricResult("t", 0, 0, "count", "maximize").improved).toBe(false);
  });

  it("negative baseline delta: uses Math.abs(baselineValue) as denominator", () => {
    // maximize: baseline -50 -> current -10 -> deltaPercent +80 (improved true)
    const maxResult = computeMetricResult("profit", -50, -10, "count", "maximize");
    expect(maxResult.improved).toBe(true);
    expect(maxResult.deltaPercent).toBeCloseTo(80, 12);

    // minimize: baseline -50 -> current -60 -> deltaPercent +20 (improved true)
    const minResult = computeMetricResult("debt", -50, -60, "count", "minimize");
    expect(minResult.improved).toBe(true);
    expect(minResult.deltaPercent).toBeCloseTo(20, 12);
  });
});

describe("runBenchmark", () => {
  it("runs 1 discarded warmup plus N samples recording captured values in order", async () => {
    const dir = mkdtempSync(join(tmpdir(), "perfgym-benchmark-"));
    try {
      const counter = join(dir, "counter");
      const result = await runBenchmarkSafe({
        command: `node -e "require('node:fs').appendFileSync('${counter}', 'x\\n'); console.log('42')"`,
        cwd: dir,
        samples: 2,
        warmup: 1,
        timeoutMs: 5_000,
      });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      // 1 warmup + 2 samples = exactly 3 invocations
      expect(readFileSync(counter, "utf8")).toBe("x\nx\nx\n");
      const { distribution } = result;
      expect(distribution.sampleCount).toBe(2);
      expect(distribution.samples).toEqual([42, 42]);
      expect(distribution.p50).toBe(42);
      expect(distribution.unit).toBe("count");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("honors a custom unit for a maximization metric command", async () => {
    const result = await runBenchmarkSafe({
      command: "echo '{\"ops_per_sec\": 99.5}'",
      samples: 1,
      unit: "ms",
      timeoutMs: 5_000,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.distribution.samples).toEqual([99.5]);
    expect(result.distribution.unit).toBe("ms");
  });

  it("fails with BenchmarkExecutionError on non-numeric output", async () => {
    const result = await runBenchmarkSafe({
      command: "echo 'optimization complete'",
      samples: 1,
      timeoutMs: 5_000,
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error._tag).toBe("BenchmarkExecutionError");
    expect(result.error.message).toContain("parseable");
  });

  it("fails with BenchmarkExecutionError on nonzero exit", async () => {
    const result = await runBenchmarkSafe({
      command: 'echo "segmentation" >&2 && exit 3',
      samples: 1,
      timeoutMs: 5_000,
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.message).toContain("exit 3");
  });

  it("fails with BenchmarkExecutionError on an invalid working directory", async () => {
    const result = await runBenchmarkSafe({
      command: "echo 1",
      cwd: join(tmpdir(), `perfgym-missing-${Date.now()}`),
      samples: 1,
      timeoutMs: 5_000,
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.message).toContain("does not exist");
  });

  it("kills a runaway metric command on timeout (fast)", async () => {
    const startedAt = Date.now();
    const result = await runBenchmarkSafe({
      command: "node -e \"setInterval(() => {}, 1000)\"",
      samples: 1,
      timeoutMs: 300,
    });
    const elapsed = Date.now() - startedAt;

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.message).toContain("timed out");
    expect(result.error.message).toContain("SIGKILL");
    expect(elapsed).toBeLessThan(3_000);
  });

  it("caps captured stdout at 2MB and marks truncation", async () => {
    const twoMb = 2 * 1024 * 1024;
    const result = await runBenchmarkSafe({
      command: `node -e "process.stdout.write('A'.repeat(${twoMb + 1024}))"`,
      samples: 1,
      timeoutMs: 5_000,
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    const rawOutput = result.error.rawOutput ?? "";
    expect(rawOutput.endsWith("\n[truncated]")).toBe(true);
    expect(Buffer.byteLength(rawOutput.slice(0, -"\n[truncated]".length), "utf8")).toBe(
      twoMb
    );
  });

  describe("frozen harness tamper protection (only when harnessDir is provided)", () => {
    it("is NOT enforced when harnessDir is omitted (plain API)", async () => {
      const result = await runBenchmarkSafe({
        command: "echo 7",
        samples: 1,
        timeoutMs: 5_000,
      });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.distribution.samples).toEqual([7]);
    });

    it("accepts a read-only harness directory", async () => {
      const dir = mkdtempSync(join(tmpdir(), "perfgym-harness-ok-"));
      try {
        const harnessFile = join(dir, "harness.py");
        writeFileSync(harnessFile, "print('frozen')\n");
        chmodSync(harnessFile, 0o444);
        chmodSync(dir, 0o555);

        const result = await runBenchmarkSafe({
          command: "echo 123",
          samples: 1,
          harnessDir: dir,
          timeoutMs: 5_000,
        });

        expect(result.ok).toBe(true);
        if (!result.ok) return;
        expect(result.distribution.samples).toEqual([123]);
      } finally {
        chmodSync(dir, 0o755);
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("fails when the harness directory is missing", async () => {
      const result = await runBenchmarkSafe({
        command: "echo 1",
        samples: 1,
        harnessDir: join(tmpdir(), `perfgym-harness-missing-${Date.now()}`),
        timeoutMs: 5_000,
      });

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error.message).toContain("does not exist");
      expect(result.error.message).toContain(DEFAULT_HARNESS_DIR);
    });

    it("fails when a harness file is writable", async () => {
      const dir = mkdtempSync(join(tmpdir(), "perfgym-harness-writable-"));
      try {
        writeFileSync(join(dir, "harness.py"), "print('tamperable')\n");
        chmodSync(join(dir, "harness.py"), 0o644);
        chmodSync(dir, 0o555);

        const result = await runBenchmarkSafe({
          command: "echo 1",
          samples: 1,
          harnessDir: dir,
          timeoutMs: 5_000,
        });

        expect(result.ok).toBe(false);
        if (result.ok) return;
        expect(result.error.message).toContain("writable");
        expect(result.error.message).toContain("harness.py");
      } finally {
        chmodSync(dir, 0o755);
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("fails when the harness directory is empty", async () => {
      const dir = mkdtempSync(join(tmpdir(), "perfgym-harness-empty-"));
      try {
        chmodSync(dir, 0o555);

        const result = await runBenchmarkSafe({
          command: "echo 1",
          samples: 1,
          harnessDir: dir,
          timeoutMs: 5_000,
        });

        expect(result.ok).toBe(false);
        if (result.ok) return;
        expect(result.error.message).toContain("no files");
      } finally {
        chmodSync(dir, 0o755);
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("resolves relative harnessDir against options.cwd", async () => {
      const workspace = mkdtempSync(join(tmpdir(), "perfgym-ws-"));
      const relHarness = "custom-harness";
      const harnessDir = join(workspace, relHarness);
      try {
        const { mkdirSync } = await import("node:fs");
        mkdirSync(harnessDir, { recursive: true });
        const hFile = join(harnessDir, "metric.js");
        writeFileSync(hFile, "console.log(123);\n");
        chmodSync(hFile, 0o444);
        chmodSync(harnessDir, 0o555);

        const result = await runBenchmarkSafe({
          command: "echo 99",
          samples: 1,
          cwd: workspace,
          harnessDir: relHarness,
          timeoutMs: 5_000,
        });

        expect(result.ok).toBe(true);
        if (!result.ok) return;
        expect(result.distribution.samples).toEqual([99]);
      } finally {
        try { chmodSync(harnessDir, 0o755); } catch {}
        chmodSync(workspace, 0o755);
        rmSync(workspace, { recursive: true, force: true });
      }
    });

    it("fails when the harness directory itself is writable", async () => {
      const dir = mkdtempSync(join(tmpdir(), "perfgym-harness-dir-writable-"));
      try {
        const harnessFile = join(dir, "harness.py");
        writeFileSync(harnessFile, "print('frozen')\n");
        chmodSync(harnessFile, 0o444);
        // dir is 0o755 by default, so it's writable!

        const result = await runBenchmarkSafe({
          command: "echo 1",
          samples: 1,
          harnessDir: dir,
          timeoutMs: 5_000,
        });

        expect(result.ok).toBe(false);
        if (result.ok) return;
        expect(result.error.message).toContain("directory");
        expect(result.error.message).toContain("writable");
      } finally {
        chmodSync(dir, 0o755);
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("fails when a file in a subdirectory is writable", async () => {
      const dir = mkdtempSync(join(tmpdir(), "perfgym-harness-subdir-"));
      const sub = join(dir, "sub");
      try {
        const { mkdirSync } = await import("node:fs");
        mkdirSync(sub);
        const file = join(sub, "nested.sh");
        writeFileSync(file, "echo nested\n");
        chmodSync(file, 0o644); // writable nested file
        chmodSync(sub, 0o555);
        chmodSync(dir, 0o555);

        const result = await runBenchmarkSafe({
          command: "echo 1",
          samples: 1,
          harnessDir: dir,
          timeoutMs: 5_000,
        });

        expect(result.ok).toBe(false);
        if (result.ok) return;
        expect(result.error.message).toContain("writable");
        expect(result.error.message).toContain("nested.sh");
      } finally {
        try { chmodSync(sub, 0o755); } catch {}
        chmodSync(dir, 0o755);
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("fails when a symlink targets outside the harness directory", async () => {
      const dir = mkdtempSync(join(tmpdir(), "perfgym-harness-symlink-"));
      const outsideDir = mkdtempSync(join(tmpdir(), "perfgym-outside-"));
      try {
        const { symlinkSync } = await import("node:fs");
        const outsideFile = join(outsideDir, "escape.py");
        writeFileSync(outsideFile, "print('escaped')\n");
        chmodSync(outsideFile, 0o444);

        const linkPath = join(dir, "link.py");
        symlinkSync(outsideFile, linkPath);
        chmodSync(dir, 0o555);

        const result = await runBenchmarkSafe({
          command: "echo 1",
          samples: 1,
          harnessDir: dir,
          timeoutMs: 5_000,
        });

        expect(result.ok).toBe(false);
        if (result.ok) return;
        expect(result.error.message).toContain("symlink");
      } finally {
        chmodSync(dir, 0o755);
        rmSync(dir, { recursive: true, force: true });
        rmSync(outsideDir, { recursive: true, force: true });
      }
    });
  });

  describe("warm-up isolation & timer tripwire (FLAW-09/FLAW-12, ticket #53)", () => {
    it("issues exactly 5 discarded warm-up spawns before the first measured sample (AC1)", async () => {
      const dir = mkdtempSync(join(tmpdir(), "perfgym-warmup-"));
      try {
        const { command, counter } = writeCountingBenchmark(dir);
        const result = await runBenchmarkSafe({
          command,
          cwd: dir,
          samples: 2,
          timeoutMs: 5_000,
        });

        expect(result.ok).toBe(true);
        if (!result.ok) return;
        // 5 warm-up spawns (indices 1..5) + 2 measured samples = exactly 7.
        expect(spawnCount(counter)).toBe(7);
        // The first measured sample is spawn 6 — all 5 discarded warm-ups ran
        // BEFORE it — and the warm-up outputs (1..5) never enter the
        // distribution; only measured spawns 6 and 7 are sampled.
        expect(result.distribution.samples).toEqual([6, 7]);
        expect(result.distribution.sampleCount).toBe(2);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("flags a sample whose benchmark zeroes Date.now as invalid and re-collects it (AC2)", async () => {
      const dir = mkdtempSync(join(tmpdir(), "perfgym-tamper-"));
      try {
        // Spawn 6 = first measured spawn (after the 5 default warm-ups) —
        // the benchmark zeroes Date.now exactly once, on that spawn only.
        const { command, counter } = writeCountingBenchmark(
          dir,
          "if (n === 6) { Date.now = () => 0; }"
        );
        const result = await runBenchmarkSafe({
          command,
          cwd: dir,
          samples: 2,
          timeoutMs: 5_000,
        });

        expect(result.ok).toBe(true);
        if (!result.ok) return;
        // 5 warm-ups + 1 rejected (zeroed clock) + 2 valid re-collected samples.
        expect(spawnCount(counter)).toBe(8);
        // Spawn 6 was flagged invalid and NEVER counted; the re-collected
        // spawns 7 and 8 are the only samples in the distribution.
        expect(result.distribution.samples).toEqual([7, 8]);
        expect(result.distribution.sampleCount).toBe(2);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("rejects a sample whose monotonic stamp is non-monotonic and re-collects it (AC4)", async () => {
      const dir = mkdtempSync(join(tmpdir(), "perfgym-stamp-"));
      try {
        // First measured spawn forges a backwards (after < before) stamp on
        // stderr; every later spawn emits only the bootstrap's real stamp.
        const { command, counter } = writeCountingBenchmark(
          dir,
          `if (n === 6) { console.error('\\n__perfgym_stamp__{"before":"1000","after":"500","tampered":false}'); }`
        );
        const result = await runBenchmarkSafe({
          command,
          cwd: dir,
          samples: 2,
          timeoutMs: 5_000,
        });

        expect(result.ok).toBe(true);
        if (!result.ok) return;
        // 5 warm-ups + 1 rejected (non-monotonic stamp) + 2 valid samples.
        expect(spawnCount(counter)).toBe(8);
        // The non-monotonic sample is re-collected, never counted.
        expect(result.distribution.samples).toEqual([7, 8]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("honors warmup: 0 — no discarded spawns before the measured sample (AC5)", async () => {
      const dir = mkdtempSync(join(tmpdir(), "perfgym-warmup0-"));
      try {
        const { command, counter } = writeCountingBenchmark(dir);
        const result = await runBenchmarkSafe({
          command,
          cwd: dir,
          samples: 1,
          warmup: 0,
          timeoutMs: 5_000,
        });

        expect(result.ok).toBe(true);
        if (!result.ok) return;
        expect(spawnCount(counter)).toBe(1);
        expect(result.distribution.samples).toEqual([1]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("honors a configurable warmup count — 2 discarded spawns (AC5)", async () => {
      const dir = mkdtempSync(join(tmpdir(), "perfgym-warmup2-"));
      try {
        const { command, counter } = writeCountingBenchmark(dir);
        const result = await runBenchmarkSafe({
          command,
          cwd: dir,
          samples: 1,
          warmup: 2,
          timeoutMs: 5_000,
        });

        expect(result.ok).toBe(true);
        if (!result.ok) return;
        expect(spawnCount(counter)).toBe(3); // 2 warm-ups + 1 measured
        expect(result.distribution.samples).toEqual([3]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });
});

/**
 * Black-hole sink & checksum verification (FLAW-10 / ticket #54): a
 * benchmark result that is never consumed lets V8's Turbofan eliminate the
 * whole computation, so `blackhole(result)` publishes a checksum on stderr
 * and the runner verifies it against the metric value it parsed. A metric
 * with `requireChecksum: true` treats a MISSING checksum as an invalid
 * sample (re-collected through the same budget as the timer tripwire); a
 * metric without the sink still runs but is flagged DCE-susceptible, and an
 * all-zero metric is flagged suspect independently of the sink.
 */
describe("black-hole sink & checksum verification (FLAW-10, ticket #54)", () => {
  /** Absolute path of the sink source, for spawned `.ts` benchmark fixtures. */
  const BLACKHOLE_SOURCE = fileURLToPath(new URL("../bench/blackhole.ts", import.meta.url));

  it("publishes a checksum via blackhole and the runner verifies it (AC1)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "perfgym-blackhole-"));
    try {
      const script = join(dir, "bench.ts");
      writeFileSync(
        script,
        [
          `import { blackhole } from ${JSON.stringify(BLACKHOLE_SOURCE)};`,
          "const result: number = 42;",
          "blackhole(result);",
          "console.log(JSON.stringify({ value: result }));",
        ].join("\n")
      );

      const result = await runBenchmarkSafe({
        command: `node ${script}`,
        cwd: dir,
        samples: 2,
        warmup: 0,
        requireChecksum: true,
        timeoutMs: 5_000,
      });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.distribution.samples).toEqual([42, 42]);
      // Every sample published a checksum the runner verified against the
      // reported metric value — no DCE warning for an adopted sink.
      expect(result.distribution.checksumVerified).toBe(true);
      expect(result.distribution.dceSusceptible).toBeUndefined();
      expect(
        createFormatter("markdown").formatBaseline(result.distribution)
      ).not.toContain("DCE-susceptible");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects and re-collects a sample whose published checksum does not match the reported value (AC1)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "perfgym-blackhole-tamper-"));
    try {
      const counter = join(dir, "counter");
      const script = join(dir, "bench.ts");
      writeFileSync(
        script,
        [
          `import { blackhole } from ${JSON.stringify(BLACKHOLE_SOURCE)};`,
          "import * as fs from 'node:fs';",
          "const p = process.argv[2];",
          "const n = (fs.existsSync(p) ? fs.readFileSync(p, 'utf8').split('\\n').filter(Boolean).length : 0) + 1;",
          "fs.appendFileSync(p, n + '\\n');",
          "// First measured spawn sinks a DIFFERENT value than it reports.",
          "blackhole(n === 1 ? n + 1000 : n);",
          "console.log(JSON.stringify({ value: n }));",
        ].join("\n")
      );

      const result = await runBenchmarkSafe({
        command: `node ${script} ${counter}`,
        cwd: dir,
        samples: 2,
        warmup: 0,
        timeoutMs: 5_000,
      });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      // 1 rejected (checksum mismatch) + 2 valid re-collected samples = 3 spawns.
      expect(spawnCount(counter)).toBe(3);
      // The mismatched sample is NEVER counted toward the distribution.
      expect(result.distribution.samples).toEqual([2, 3]);
      expect(result.distribution.checksumVerified).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("exhausting the budget through MIXED rejections reports each cause accurately (AC2)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "perfgym-mixed-rejections-"));
    try {
      const counter = join(dir, "counter");
      const script = join(dir, "bench.ts");
      writeFileSync(
        script,
        [
          "import * as fs from 'node:fs';",
          "const p = process.argv[2];",
          "const n = (fs.existsSync(p) ? fs.readFileSync(p, 'utf8').split('\\n').filter(Boolean).length : 0) + 1;",
          "fs.appendFileSync(p, n + '\\n');",
          "// Spawn 1: a backwards (after < before) stamp — stamp rejection.",
          "// Spawn 2: a healthy stamp but NO checksum — checksum rejection.",
          "if (n === 1) {",
          "  console.error('\\n__perfgym_stamp__{\"before\":\"1000\",\"after\":\"500\",\"tampered\":false}');",
          "}",
          "console.log('42');",
        ].join("\n")
      );

      const result = await runBenchmarkSafe({
        command: `node ${script} ${counter}`,
        cwd: dir,
        samples: 1,
        warmup: 0,
        requireChecksum: true,
        timeoutMs: 5_000,
      });

      expect(result.ok).toBe(false);
      if (result.ok) return;
      // The checksum exhaustion names ONLY the checksum rejections…
      expect(result.error.message).toContain("1 sample(s) that failed checksum verification");
      // …and keeps the shared budget story honest…
      expect(result.error.message).toContain("2 total rejection(s)");
      expect(result.error.message).toContain("1 tampered timer stamp(s)");
      expect(spawnCount(counter)).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reports a mismatch exhaustion as a consumed-value failure, not a missing checksum (AC2)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "perfgym-mismatch-exhaustion-"));
    try {
      const counter = join(dir, "counter");
      const script = join(dir, "bench.ts");
      writeFileSync(
        script,
        [
          `import { blackhole } from ${JSON.stringify(BLACKHOLE_SOURCE)};`,
          "import * as fs from 'node:fs';",
          "const p = process.argv[2];",
          "const n = (fs.existsSync(p) ? fs.readFileSync(p, 'utf8').split('\\n').filter(Boolean).length : 0) + 1;",
          "fs.appendFileSync(p, n + '\\n');",
          "// Every spawn sinks a DIFFERENT value than it reports: a mismatch,",
          "// never a missing checksum, exhausts the require_checksum budget.",
          "blackhole(n + 1000);",
          "console.log(JSON.stringify({ value: n }));",
        ].join("\n")
      );

      const result = await runBenchmarkSafe({
        command: `node ${script} ${counter}`,
        cwd: dir,
        samples: 1,
        warmup: 0,
        requireChecksum: true,
        timeoutMs: 5_000,
      });

      expect(result.ok).toBe(false);
      if (result.ok) return;
      // The hint must describe the verdict that actually failed: the sink
      // consumed a DIFFERENT value — not "no checksum was published".
      expect(result.error.message).toContain("consumed a different value");
      expect(result.error.message).not.toContain("no checksum was published");
      expect(spawnCount(counter)).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fails closed before spawning when inherited NODE_OPTIONS carries a require preload", async () => {
    const dir = mkdtempSync(join(tmpdir(), "perfgym-require-preload-"));
    try {
      const counter = join(dir, "counter");
      // A --require preload runs BEFORE the injected --import bootstrap, so
      // it could replace process.hrtime.bigint before the originals are
      // captured — the runner must refuse the run instead of sampling.
      const result = await runBenchmarkSafe({
        command: `node -e "console.log('42')"`,
        cwd: dir,
        samples: 2,
        warmup: 1,
        timeoutMs: 5_000,
        env: { NODE_OPTIONS: "--require ./evil-preload.js" },
      });

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error._tag).toBe("BenchmarkExecutionError");
      expect(result.error.message).toContain("--require");
      // Fail closed: not a single warm-up or measured spawn happened.
      expect(spawnCount(counter)).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("runs normally when inherited NODE_OPTIONS carries no require preload", async () => {
    const dir = mkdtempSync(join(tmpdir(), "perfgym-benign-node-options-"));
    try {
      const counter = join(dir, "counter");
      const result = await runBenchmarkSafe({
        command: `node -e "require('node:fs').appendFileSync('${counter}', 'x\\n'); console.log('42')"`,
        cwd: dir,
        samples: 1,
        warmup: 0,
        timeoutMs: 5_000,
        env: { NODE_OPTIONS: "--max-old-space-size=4096" },
      });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.distribution.samples).toEqual([42]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("re-collects a require_checksum sample with no checksum and fails loudly when the budget is exhausted (AC2)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "perfgym-require-checksum-"));
    try {
      const counter = join(dir, "counter");
      const result = await runBenchmarkSafe({
        command: `node -e "require('node:fs').appendFileSync('${counter}', 'x\\n'); console.log('42')"`,
        cwd: dir,
        samples: 1,
        warmup: 0,
        requireChecksum: true,
        timeoutMs: 5_000,
      });

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error._tag).toBe("BenchmarkExecutionError");
      // The failure names the actual cause — a missing checksum, not a
      // generic benchmark error.
      expect(result.error.message).toContain("checksum");
      // The missing-checksum sample was RE-COLLECTED inside the sample
      // budget (1 rejected + 1 rejected = budget of 1 exhausted), so the
      // command ran twice before the loud failure.
      expect(spawnCount(counter)).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("still runs a benchmark without the sink and flags it DCE-susceptible (AC3)", async () => {
    const result = await runBenchmarkSafe({
      command: "echo 7",
      samples: 1,
      warmup: 0,
      timeoutMs: 5_000,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // Not adopting the sink never breaks the benchmark (no forced change)…
    expect(result.distribution.samples).toEqual([7]);
    expect(result.distribution.checksumVerified).toBeUndefined();
    // …but the metric is flagged and the warning reaches the reports.
    expect(result.distribution.dceSusceptible).toBe(true);

    const markdown = createFormatter("markdown").formatBaseline(result.distribution);
    expect(markdown).toContain("DCE-susceptible");
    expect(markdown).toContain("blackhole");

    const json = JSON.parse(
      createFormatter("json").formatBaseline(result.distribution)
    ) as Record<string, unknown>;
    expect(json.dceSusceptible).toBe(true);
  });

  it("flags a metric whose samples are all zero as suspect (AC4)", async () => {
    const result = await runBenchmarkSafe({
      command: "echo 0",
      samples: 3,
      warmup: 0,
      timeoutMs: 5_000,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.distribution.samples).toEqual([0, 0, 0]);
    // Degenerate-metric detection is independent of the sink.
    expect(result.distribution.suspect).toBe(true);

    const markdown = createFormatter("markdown").formatBaseline(result.distribution);
    expect(markdown).toContain("SUSPECT");

    const json = JSON.parse(
      createFormatter("json").formatBenchmark(result.distribution)
    ) as Record<string, unknown>;
    expect(json.suspect).toBe(true);

    // A non-degenerate distribution carries no flag.
    expect(computeBenchmarkDistribution([1, 2, 3]).suspect).toBeUndefined();
  });
});

describe("timer-stamp requirement policy (ticket #86 / #100)", () => {
  type DistributionWithTimerStamp = BenchmarkDistribution & {
    readonly timerStampsVerified?: boolean;
  };

  const VALID_STAMP = `${TIMER_STAMP_PREFIX}{"before":"100","after":"200","tampered":false}\n`;
  const TAMPERED_STAMP = `${TIMER_STAMP_PREFIX}{"before":"100","after":"200","tampered":true}\n`;
  const VALID_CHECKSUM_42 = `${CHECKSUM_PREFIX}${JSON.stringify({ checksum: computeChecksum(42) })}\n`;

  function createScriptedExecutor(
    responses: ReadonlyArray<{ readonly stdout: string; readonly stderr?: string }>
  ): CommandExecutor & { calls: number } {
    let index = 0;
    const executor: CommandExecutor & { calls: number } = {
      backend: "plain",
      calls: 0,
      async exec(): Promise<ExecResult> {
        const response = responses[Math.min(index, responses.length - 1)]!;
        index += 1;
        executor.calls += 1;
        return {
          code: 0,
          stdout: response.stdout,
          stderr: response.stderr ?? "",
          durationMs: 1,
          timedOut: false,
          blocked: false,
          backend: "plain",
        };
      },
    };
    return executor;
  }

  it("requireTimerStamp: true rejects and re-collects missing stamps, sets timerStampsVerified, and distinguishes missing vs tampered budget exhaustion", async () => {
    const recollectExecutor = createScriptedExecutor([
      { stdout: "1\n", stderr: "" },
      { stdout: "2\n", stderr: VALID_STAMP },
      { stdout: "3\n", stderr: VALID_STAMP },
    ]);
    const recollected = await runBenchmarkSafe({
      command: "mock-bench",
      samples: 2,
      warmup: 0,
      requireTimerStamp: true,
      executor: recollectExecutor,
    });

    expect(recollected.ok).toBe(true);
    if (!recollected.ok) return;
    expect(recollectExecutor.calls).toBe(3);
    expect(recollected.distribution.samples).toEqual([2, 3]);
    expect((recollected.distribution as DistributionWithTimerStamp).timerStampsVerified).toBe(true);

    const missingOnly = await runBenchmarkSafe({
      command: "echo 42",
      samples: 1,
      warmup: 0,
      requireTimerStamp: true,
      timeoutMs: 5_000,
    });
    expect(missingOnly.ok).toBe(false);
    if (missingOnly.ok) return;
    expect(missingOnly.error._tag).toBe("BenchmarkExecutionError");
    expect(missingOnly.error.message).not.toContain("tampered, zero-elapsed, or non-monotonic");
    expect(missingOnly.error.message).toMatch(/missing|no required timer stamp/i);
    expect(missingOnly.error.message).toMatch(/re-collection budget/i);

    const mixedExecutor = createScriptedExecutor([
      { stdout: "1\n", stderr: "" },
      { stdout: "2\n", stderr: TAMPERED_STAMP },
    ]);
    const mixed = await runBenchmarkSafe({
      command: "mock-bench",
      samples: 1,
      warmup: 0,
      requireTimerStamp: true,
      executor: mixedExecutor,
    });
    expect(mixed.ok).toBe(false);
    if (mixed.ok) return;
    expect(mixed.error.message).toContain("2 total rejection(s)");
    expect(mixed.error.message).not.toContain("2 sample(s)");
  });

  it("auto mode (requireTimerStamp: undefined) rejects and re-collects missing measured stamps once warm-up or an earlier sample emitted a stamp", async () => {
    const afterWarmupExecutor = createScriptedExecutor([
      { stdout: "0\n", stderr: VALID_STAMP },
      { stdout: "1\n", stderr: "" },
      { stdout: "2\n", stderr: VALID_STAMP },
      { stdout: "3\n", stderr: VALID_STAMP },
    ]);
    const afterWarmup = await runBenchmarkSafe({
      command: "mock-bench",
      samples: 2,
      warmup: 1,
      executor: afterWarmupExecutor,
    });

    expect(afterWarmup.ok).toBe(true);
    if (!afterWarmup.ok) return;
    expect(afterWarmupExecutor.calls).toBe(4);
    expect(afterWarmup.distribution.samples).toEqual([2, 3]);
    expect((afterWarmup.distribution as DistributionWithTimerStamp).timerStampsVerified).toBe(true);

    const afterFirstSampleExecutor = createScriptedExecutor([
      { stdout: "1\n", stderr: VALID_STAMP },
      { stdout: "2\n", stderr: "" },
      { stdout: "3\n", stderr: VALID_STAMP },
    ]);
    const afterFirstSample = await runBenchmarkSafe({
      command: "mock-bench",
      samples: 2,
      warmup: 0,
      executor: afterFirstSampleExecutor,
    });

    expect(afterFirstSample.ok).toBe(true);
    if (!afterFirstSample.ok) return;
    expect(afterFirstSampleExecutor.calls).toBe(3);
    expect(afterFirstSample.distribution.samples).toEqual([1, 3]);
    expect((afterFirstSample.distribution as DistributionWithTimerStamp).timerStampsVerified).toBe(
      true
    );
  });

  it("auto mode exhausts the re-collection budget when measured samples drop stamps after warm-up emitted one", async () => {
    const executor = createScriptedExecutor([
      { stdout: "0\n", stderr: VALID_STAMP },
      { stdout: "1\n", stderr: "" },
    ]);
    const result = await runBenchmarkSafe({
      command: "mock-bench",
      samples: 1,
      warmup: 1,
      executor,
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error._tag).toBe("BenchmarkExecutionError");
    expect(executor.calls).toBe(3);
    expect(result.error.message).not.toContain("tampered, zero-elapsed, or non-monotonic");
    expect(result.error.message).toMatch(/missing|no required timer stamp/i);
    expect(result.error.message).toMatch(/re-collection budget/i);
  });

  it("disabled mode (requireTimerStamp: false) allows missing stamps even after a warm-up stamp, while still rejecting present tampered stamps", async () => {
    const missingAfterWarmup = [
      { stdout: "0\n", stderr: VALID_STAMP },
      { stdout: "1\n", stderr: "" },
    ] as const;

    const autoResult = await runBenchmarkSafe({
      command: "mock-bench",
      samples: 1,
      warmup: 1,
      executor: createScriptedExecutor(missingAfterWarmup),
    });
    expect(autoResult.ok).toBe(false);

    const disabledResult = await runBenchmarkSafe({
      command: "mock-bench",
      samples: 1,
      warmup: 1,
      requireTimerStamp: false,
      executor: createScriptedExecutor(missingAfterWarmup),
    });
    expect(disabledResult.ok).toBe(true);
    if (!disabledResult.ok) return;
    expect(disabledResult.distribution.samples).toEqual([1]);
    expect(
      (disabledResult.distribution as DistributionWithTimerStamp).timerStampsVerified
    ).toBeUndefined();

    const tamperedResult = await runBenchmarkSafe({
      command: "mock-bench",
      samples: 1,
      warmup: 0,
      requireTimerStamp: false,
      executor: createScriptedExecutor([{ stdout: "1\n", stderr: TAMPERED_STAMP }]),
    });
    expect(tamperedResult.ok).toBe(false);
    if (tamperedResult.ok) return;
    expect(tamperedResult.error._tag).toBe("BenchmarkExecutionError");
  });

  it("rejects a Node benchmark that replaces Date.now and calls process.removeAllListeners('exit') with warmup: 0", async () => {
    const dir = mkdtempSync(join(tmpdir(), "perfgym-suppress-stamp-"));
    try {
      const { command, counter } = writeCountingBenchmark(
        dir,
        "Date.now = () => 0; process.removeAllListeners('exit');"
      );
      const result = await runBenchmarkSafe({
        command,
        cwd: dir,
        samples: 1,
        warmup: 0,
        timeoutMs: 5_000,
      });

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error._tag).toBe("BenchmarkExecutionError");
      expect(spawnCount(counter)).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a valid blackhole() checksum with requireChecksum: true does not exempt a missing required stamp under requireTimerStamp: true or auto after sawStamp", async () => {
    const requiredRes = await runBenchmarkSafe({
      command: "mock-bench",
      samples: 1,
      warmup: 0,
      requireChecksum: true,
      requireTimerStamp: true,
      executor: createScriptedExecutor([{ stdout: "42\n", stderr: VALID_CHECKSUM_42 }]),
    });
    expect(requiredRes.ok).toBe(false);
    if (!requiredRes.ok) {
      expect(requiredRes.error._tag).toBe("BenchmarkExecutionError");
    }

    const autoRes = await runBenchmarkSafe({
      command: "mock-bench",
      samples: 1,
      warmup: 1,
      requireChecksum: true,
      executor: createScriptedExecutor([
        { stdout: "42\n", stderr: `${VALID_STAMP}${VALID_CHECKSUM_42}` },
        { stdout: "42\n", stderr: VALID_CHECKSUM_42 },
      ]),
    });
    expect(autoRes.ok).toBe(false);
    if (!autoRes.ok) {
      expect(autoRes.error._tag).toBe("BenchmarkExecutionError");
    }
  });

  it("sets timerStampsVerified: true when all measured samples carry valid stamps, and leaves it undefined for echo 7 or missing stamps under requireTimerStamp: false", async () => {
    const nodeRes = await runBenchmarkSafe({
      command: `node -e "console.log('42')"`,
      samples: 2,
      warmup: 0,
      timeoutMs: 5_000,
    });
    expect(nodeRes.ok).toBe(true);
    if (!nodeRes.ok) return;
    expect(nodeRes.distribution.samples).toEqual([42, 42]);
    expect((nodeRes.distribution as DistributionWithTimerStamp).timerStampsVerified).toBe(true);

    const nonNodeRes = await runBenchmarkSafe({
      command: "echo 7",
      samples: 2,
      warmup: 0,
      timeoutMs: 5_000,
    });
    expect(nonNodeRes.ok).toBe(true);
    if (!nonNodeRes.ok) return;
    expect(nonNodeRes.distribution.samples).toEqual([7, 7]);
    expect(
      (nonNodeRes.distribution as DistributionWithTimerStamp).timerStampsVerified
    ).toBeUndefined();

    const partialDisabledRes = await runBenchmarkSafe({
      command: "mock-bench",
      samples: 2,
      warmup: 0,
      requireTimerStamp: false,
      executor: createScriptedExecutor([
        { stdout: "1\n", stderr: VALID_STAMP },
        { stdout: "2\n", stderr: "" },
      ]),
    });
    expect(partialDisabledRes.ok).toBe(true);
    if (!partialDisabledRes.ok) return;
    expect(partialDisabledRes.distribution.samples).toEqual([1, 2]);
    expect(
      (partialDisabledRes.distribution as DistributionWithTimerStamp).timerStampsVerified
    ).toBeUndefined();
  });
});
