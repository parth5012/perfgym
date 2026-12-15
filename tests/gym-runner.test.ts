import { describe, it, expect } from "vitest";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import {
  computeMedian,
  formatMarkdownReport,
  runGym,
  writeChampionBaseline,
  type ChampionBaselineFile,
} from "../scripts/gym-runner.js";

const repoRoot = path.resolve(import.meta.dirname, "..");

function hasRuff(): boolean {
  const direct = spawnSync("ruff", ["--version"], { encoding: "utf8", timeout: 5000 });
  if (direct.status === 0) return true;
  const uvx = spawnSync("uvx", ["ruff", "--version"], { encoding: "utf8", timeout: 10000 });
  return uvx.status === 0;
}

describe("Gym runner & champion baseline gate (#120)", () => {
  const ruffAvailable = hasRuff();

  it("computes median deterministically for odd and even sample counts", () => {
    expect(computeMedian([10, 2, 5])).toBe(5);
    expect(computeMedian([10, 2, 4, 8])).toBe(6);
    expect(computeMedian([])).toBe(0);
  });

  it.skipIf(!ruffAvailable)("runs idempotently across two consecutive runs against champion baseline", async () => {
    const first = await runGym({ repoRoot, samples: 3, warmup: 1, requireRuff: true });
    const second = await runGym({ repoRoot, samples: 3, warmup: 1, requireRuff: true });

    expect(first.baselineFound).toBe(true);
    expect(first.passed).toBe(true);
    expect(second.passed).toBe(true);

    const project = (r: typeof first) =>
      r.rules.map((rule) => ({
        ruleId: rule.ruleId,
        tp: rule.tp,
        fp: rule.fp,
        fn: rule.fn,
        edgeMatched: rule.edgeMatched,
        edgeTotal: rule.edgeTotal,
        passed: rule.passed,
      }));
    expect(project(first)).toEqual(project(second));

    const table = formatMarkdownReport(first);
    expect(table).toContain("| Rule | Pack | Engine | TP | FP | FN |");
    expect(table).toContain("ts-single-owner");
    expect(table).toContain("ruff-base");
  });

  it.skipIf(!ruffAvailable)("fails gate when good corpus gets a false positive (FP > 0) or bad recall drops (FN > 0)", async () => {
    const tmpRoot = mkdtempSync(path.join(tmpdir(), "perfgym-gym-fail-"));
    try {
      const corpusCopy = path.join(tmpRoot, "corpus");
      cpSync(path.join(repoRoot, "tests/gym/corpus"), corpusCopy, { recursive: true });
      const baselineCopy = path.join(tmpRoot, "champion-baseline.json");
      cpSync(path.join(repoRoot, "tests/gym/champion-baseline.json"), baselineCopy);

      // Inject an FP into good/p1_ts/ts-single-owner.ts and remove violation in bad/p1_py/graph.py
      writeFileSync(path.join(corpusCopy, "good/p1_ts/ts-single-owner.ts"), "export let badGlobal = 1;\n");
      writeFileSync(path.join(corpusCopy, "bad/p1_py/graph.py"), "def ok():\n    return 1\n");

      const report = await runGym({
        repoRoot,
        corpusRoot: corpusCopy,
        baselinePath: baselineCopy,
        samples: 1,
        warmup: 0,
        requireRuff: true,
      });

      expect(report.passed).toBe(false);
      const tsSingle = report.rules.find((r) => r.ruleId === "ts-single-owner");
      const pyCommit = report.rules.find((r) => r.ruleId === "py-commit-outside-owner");
      expect(tsSingle?.fp).toBeGreaterThan(0);
      expect(tsSingle?.passed).toBe(false);
      expect(pyCommit?.fn).toBeGreaterThan(0);
      expect(pyCommit?.passed).toBe(false);
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it.skipIf(!ruffAvailable)("enforces relative timing ceiling + 15ms noise floor against champion baseline", async () => {
    const tmpRoot = mkdtempSync(path.join(tmpdir(), "perfgym-gym-timing-"));
    try {
      const baselineCopy = path.join(tmpRoot, "champion-baseline.json");
      const raw = JSON.parse(
        readFileSync(path.join(repoRoot, "tests/gym/champion-baseline.json"), "utf8"),
      ) as ChampionBaselineFile;

      // Force champion median for py-commit-outside-owner artificially low (1ms) -> real run (>20ms) exceeds 1.2x AND +15ms
      raw.rules["ruff-base"] = {
        ...raw.rules["ruff-base"]!,
        medianMs: 1.0,
      };
      writeFileSync(baselineCopy, JSON.stringify(raw, null, 2));

      const report = await runGym({
        repoRoot,
        baselinePath: baselineCopy,
        samples: 3,
        warmup: 0,
        requireRuff: true,
      });
      const ruffRule = report.rules.find((r) => r.ruleId === "ruff-base");
      expect(ruffRule?.timingFailed).toBe(true);
      expect(ruffRule?.passed).toBe(false);
      expect(report.passed).toBe(false);

      // Verify writeChampionBaseline writes sorted deterministic JSON
      const outPath = path.join(tmpRoot, "promoted.json");
      const written = writeChampionBaseline(report, outPath);
      expect(Object.keys(written.rules)).toEqual(Object.keys(written.rules).sort());
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
