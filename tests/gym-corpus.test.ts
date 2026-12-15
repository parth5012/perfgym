import { describe, it, expect } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { AstLinterEngine, resolveRules } from "../packages/linter/src/index.js";

const repoRoot = path.resolve(import.meta.dirname, "..");
const corpusRoot = path.join(repoRoot, "tests/gym/corpus");
const tsPackConfig = path.join(repoRoot, "packages/lint-packs/typescript/sgconfig.yml");
const pyGuardsScript = path.join(repoRoot, "packages/lint-packs/python/ast_guards.py");
const pyRuffConfig = path.join(repoRoot, "packages/lint-packs/python/ruff.base.toml");

interface ExpectationPoint {
  file: string;
  ruleId: string;
  line: number;
}

interface RuleExpectation {
  ruleId: string;
  pack: "p1_ts" | "p1_py";
  engine: "ast-grep" | "perfgym-linter" | "python-ast" | "ruff";
  good: string[];
  bad: ExpectationPoint[];
  edge: ExpectationPoint[];
}

interface MasterExpected {
  version: string;
  locationMatch: string;
  packs: { p1_ts: string[]; p1_py: string[] };
  rules: string[];
}

function resolveRuffRunner(): { cmd: string; prefix: string[] } | null {
  const direct = spawnSync("ruff", ["--version"], { encoding: "utf8", timeout: 5000 });
  if (direct.status === 0) return { cmd: "ruff", prefix: [] };
  const uvx = spawnSync("uvx", ["ruff", "--version"], { encoding: "utf8", timeout: 10000 });
  if (uvx.status === 0) return { cmd: "uvx", prefix: ["ruff"] };
  return null;
}

function groupByFile(points: ExpectationPoint[]): Map<string, string[]> {
  const byFile = new Map<string, string[]>();
  for (const pt of points) {
    const arr = byFile.get(pt.file) ?? [];
    arr.push(`${pt.ruleId}@${pt.line}`);
    byFile.set(pt.file, arr);
  }
  for (const [k, arr] of byFile) {
    byFile.set(k, arr.sort());
  }
  return byFile;
}

describe("Gym corpus fixtures & expected.json (#119)", () => {
  const master = JSON.parse(readFileSync(path.join(corpusRoot, "expected.json"), "utf8")) as MasterExpected;
  const ruleSpecs: RuleExpectation[] = master.rules.map((id) =>
    JSON.parse(readFileSync(path.join(corpusRoot, "rules", id, "expected.json"), "utf8")) as RuleExpectation,
  );
  const ruffRunner = resolveRuffRunner();
  const astGrepAvailable = spawnSync("ast-grep", ["--version"], { encoding: "utf8", timeout: 5000 }).status === 0;

  it("covers every pack rule in manifest + defaults with good, bad, and edge fixtures", () => {
    const tsManifest = JSON.parse(
      readFileSync(path.join(repoRoot, "packages/lint-packs/typescript/manifest.json"), "utf8"),
    ) as { rules: Array<{ id: string }> };
    const pyManifest = JSON.parse(
      readFileSync(path.join(repoRoot, "packages/lint-packs/python/manifest.json"), "utf8"),
    ) as { rules: Array<{ id: string }> };
    const perfDefaults = resolveRules({ extends: ["perfgym:typescript-perf"] });

    for (const r of tsManifest.rules) expect(master.packs.p1_ts).toContain(r.id);
    for (const r of perfDefaults) expect(master.packs.p1_ts).toContain(r.id);
    for (const r of pyManifest.rules) expect(master.packs.p1_py).toContain(r.id);

    for (const spec of ruleSpecs) {
      expect(spec.good.length).toBeGreaterThanOrEqual(1);
      expect(spec.bad.length).toBeGreaterThanOrEqual(1);
      expect(spec.edge.length).toBeGreaterThanOrEqual(1);
      for (const rel of [...spec.good, ...spec.bad.map((b) => b.file), ...spec.edge.map((e) => e.file)]) {
        expect(existsSync(path.join(corpusRoot, rel))).toBe(true);
      }
    }
  });

  it.skipIf(!astGrepAvailable)("verifies ast-grep TS pack rules with exact file+ruleId+line matching (FP=0 on good & decoy lines)", () => {
    const astGrepRules = ruleSpecs.filter((s) => s.engine === "ast-grep");
    const goodFiles = Array.from(new Set(astGrepRules.flatMap((s) => s.good))).map((f) => path.join(corpusRoot, f));
    const goodOut = execFileSync("ast-grep", ["scan", "--config", tsPackConfig, "--json", ...goodFiles], {
      encoding: "utf8",
    });
    expect(JSON.parse(goodOut)).toEqual([]);

    const byFile = groupByFile(astGrepRules.flatMap((s) => [...s.bad, ...s.edge]));
    for (const [rel, expected] of byFile) {
      const abs = path.join(corpusRoot, rel);
      const res = spawnSync("ast-grep", ["scan", "--config", tsPackConfig, "--json", abs], { encoding: "utf8" });
      const hits = JSON.parse(res.stdout) as Array<{ ruleId: string; range: { start: { line: number } } }>;
      const actual = hits.map((h) => `${h.ruleId}@${h.range.start.line + 1}`).sort();
      expect(actual, `Exact match failed for ${rel}`).toEqual(expected);
    }
  });

  it("verifies perfgym:typescript-perf rules via AstLinterEngine with exact file+ruleId+line matching", async () => {
    const perfRules = ruleSpecs.filter((s) => s.engine === "perfgym-linter");
    const rules = resolveRules({ extends: ["perfgym:typescript-perf"] });
    const engine = new AstLinterEngine(rules);

    const goodFiles = Array.from(new Set(perfRules.flatMap((s) => s.good))).map((f) => path.join(corpusRoot, f));
    const goodScan = await engine.scan(goodFiles);
    expect(goodScan.violations).toEqual([]);

    const byFile = groupByFile(perfRules.flatMap((s) => [...s.bad, ...s.edge]));
    for (const [rel, expected] of byFile) {
      const abs = path.join(corpusRoot, rel);
      const scan = await engine.scan([abs]);
      // Deduplicate ruleId@line when tier1Scan and AstRule both fire on the exact same bad line.
      const actual = Array.from(new Set(scan.violations.map((v) => `${v.ruleId}@${v.line}`))).sort();
      expect(actual, `Exact match failed for ${rel}`).toEqual(expected);
    }
  });

  it("verifies Python AST guard rules with exact file+ruleId+line matching (FP=0 on good & decoy lines)", () => {
    const pyAstRules = ruleSpecs.filter((s) => s.engine === "python-ast");
    const goodFiles = Array.from(new Set(pyAstRules.flatMap((s) => s.good))).map((f) => path.join(corpusRoot, f));
    const goodOut = execFileSync("python3", [pyGuardsScript, "--format", "json", ...goodFiles], {
      encoding: "utf8",
    });
    expect(JSON.parse(goodOut)).toEqual([]);

    const byFile = groupByFile(pyAstRules.flatMap((s) => [...s.bad, ...s.edge]));
    for (const [rel, expected] of byFile) {
      const abs = path.join(corpusRoot, rel);
      const res = spawnSync("python3", [pyGuardsScript, "--format", "json", abs], { encoding: "utf8" });
      const hits = JSON.parse(res.stdout) as Array<{ rule_id: string; line: number }>;
      const actual = hits.map((h) => `${h.rule_id}@${h.line}`).sort();
      expect(actual, `Exact match failed for ${rel}`).toEqual(expected);
    }
  });

  it.skipIf(!ruffRunner)("verifies Python Ruff base rules with exact file+ruleId+line matching", () => {
    if (!ruffRunner) return;

    const ruffSpecs = ruleSpecs.filter((s) => s.engine === "ruff");
    const goodFiles = Array.from(new Set(ruffSpecs.flatMap((s) => s.good))).map((f) => path.join(corpusRoot, f));
    const goodRun = spawnSync(
      ruffRunner.cmd,
      [...ruffRunner.prefix, "check", "--config", pyRuffConfig, ...goodFiles],
      { encoding: "utf8" },
    );
    expect(goodRun.status).toBe(0);

    const byFile = groupByFile(ruffSpecs.flatMap((s) => [...s.bad, ...s.edge]));
    for (const [rel, expected] of byFile) {
      const abs = path.join(corpusRoot, rel);
      const res = spawnSync(
        ruffRunner.cmd,
        [...ruffRunner.prefix, "check", "--config", pyRuffConfig, "--output-format", "json", abs],
        { encoding: "utf8" },
      );
      const hits = JSON.parse(res.stdout) as Array<{ code: string; location: { row: number } }>;
      const actual = hits.map((h) => `${h.code}@${h.location.row}`).sort();
      expect(actual, `Exact match failed for ${rel}`).toEqual(expected);
    }
  });
});
