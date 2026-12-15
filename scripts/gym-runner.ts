#!/usr/bin/env tsx
/**
 * PerfGym Lint Pack Gym Runner & Champion Gate (#120).
 *
 * Implements the #116 signed-off scoring contract:
 *   - Good corpus: FP = 0
 *   - Bad corpus: 100% recall (FN = 0)
 *   - Edge corpus: exact file + ruleId + 1-based line match
 *   - Timing: 1 warmup + median of N=5 runs; fails if median > champion * 1.20 AND delta > 15ms
 *   - Reporting unit: per-rule TP/FP/FN/Edge/median_ms/delta
 */

import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AstLinterEngine, resolveRules, type AstRule } from "../packages/linter/src/index.js";

export interface ExpectationPoint {
  file: string;
  ruleId: string;
  line: number;
}

export interface RuleExpectation {
  ruleId: string;
  pack: "p1_ts" | "p1_py";
  engine: "ast-grep" | "perfgym-linter" | "python-ast" | "ruff";
  good: string[];
  bad: ExpectationPoint[];
  edge: ExpectationPoint[];
}

export interface MasterExpected {
  version: string;
  locationMatch: string;
  packs: { p1_ts: string[]; p1_py: string[] };
  rules: string[];
}

export interface ChampionRuleBaseline {
  ruleId: string;
  pack: "p1_ts" | "p1_py";
  engine: RuleExpectation["engine"];
  medianMs: number;
  tp: number;
  fp: number;
  fn: number;
}

export interface ChampionBaselineFile {
  version: string;
  samples: number;
  warmup: number;
  ceilingRatio: number;
  noiseFloorMs: number;
  rules: Record<string, ChampionRuleBaseline>;
}

export interface RuleGymResult {
  ruleId: string;
  pack: "p1_ts" | "p1_py";
  engine: RuleExpectation["engine"];
  tp: number;
  fp: number;
  fn: number;
  edgeMatched: number;
  edgeTotal: number;
  medianMs: number;
  championMs: number | null;
  deltaMs: number | null;
  deltaPct: number | null;
  timingFailed: boolean;
  passed: boolean;
  failures: string[];
}

export interface GymRunReport {
  passed: boolean;
  samples: number;
  warmup: number;
  ceilingRatio: number;
  noiseFloorMs: number;
  baselinePath: string;
  baselineFound: boolean;
  rules: RuleGymResult[];
}

const DEFAULT_SAMPLES = 5;
const DEFAULT_WARMUP = 1;
const CEILING_RATIO = 1.2;
const NOISE_FLOOR_MS = 15;

export function computeMedian(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 0) {
    return (sorted[mid - 1]! + sorted[mid]!) / 2;
  }
  return sorted[mid]!;
}

function roundMs(ms: number): number {
  return Math.round(ms * 100) / 100;
}

function resolveRuffRunner(): { cmd: string; prefix: string[] } | null {
  const direct = spawnSync("ruff", ["--version"], { encoding: "utf8", timeout: 5000 });
  if (direct.status === 0) return { cmd: "ruff", prefix: [] };
  const uvx = spawnSync("uvx", ["ruff", "--version"], { encoding: "utf8", timeout: 10000 });
  if (uvx.status === 0) return { cmd: "uvx", prefix: ["ruff"] };
  return null;
}

type HitPoint = { file: string; ruleId: string; line: number };

function runToolSync(cmd: string, args: readonly string[], label: string): string {
  const res = spawnSync(cmd, args, { encoding: "utf8", timeout: 15000 });
  if (res.error) {
    throw new Error(`${label} error: ${res.error.message}`);
  }
  if (res.status !== 0 && res.status !== 1) {
    throw new Error(`${label} failed (exit ${res.status}): ${res.stderr}`);
  }
  return res.stdout || "[]";
}


function runAstGrep(
  corpusRoot: string,
  sgConfig: string,
  relFiles: readonly string[],
  ruleIdFilter?: string,
): HitPoint[] {
  const absFiles = relFiles.map((f) => path.join(corpusRoot, f));
  const args = ["scan", "--config", sgConfig, "--json"];
  if (ruleIdFilter) {
    args.push("--filter", `^${ruleIdFilter}(-tsx|-ts)?$`);
  }
  args.push(...absFiles);
  const stdout = runToolSync("ast-grep", args, "ast-grep");
  const parsed = JSON.parse(stdout) as Array<{
    ruleId: string;
    file: string;
    range: { start: { line: number } };
  }>;
  return parsed.map((m) => ({
    file: path.relative(corpusRoot, path.resolve(m.file)).replace(/\\/g, "/"),
    ruleId: m.ruleId,
    line: m.range.start.line + 1,
  }));
}

async function runPerfLinter(
  corpusRoot: string,
  rules: readonly AstRule[],
  relFiles: readonly string[],
): Promise<HitPoint[]> {
  const engine = new AstLinterEngine([...rules]);
  const absFiles = relFiles.map((f) => path.join(corpusRoot, f));
  const scan = await engine.scan(absFiles);
  const deduped = new Map<string, HitPoint>();
  for (const v of scan.violations) {
    const rel = path.relative(corpusRoot, path.resolve(v.file)).replace(/\\/g, "/");
    deduped.set(`${rel}:${v.ruleId}:${v.line}`, { file: rel, ruleId: v.ruleId, line: v.line });
  }
  return Array.from(deduped.values());
}

class PythonGuardWorker {
  private proc: ChildProcessWithoutNullStreams;
  private buffer = "";
  private pending: Array<{ resolve: (hits: HitPoint[]) => void; reject: (err: Error) => void }> = [];

  constructor(private readonly corpusRoot: string, guardsScript: string) {
    const guardsDir = path.dirname(guardsScript);
    const pyBootstrap = [
      "import json, sys",
      `sys.path.insert(0, ${JSON.stringify(guardsDir)})`,
      "import ast_guards",
      "for line in sys.stdin:",
      "    line = line.strip()",
      "    if not line: continue",
      "    files = json.loads(line)",
      "    hits = [v.to_dict() for v in ast_guards.scan_paths(files)]",
      "    sys.stdout.write(json.dumps(hits) + '\\n')",
      "    sys.stdout.flush()",
    ].join("\n");
    this.proc = spawn("python3", ["-u", "-c", pyBootstrap], { stdio: ["pipe", "pipe", "pipe"] });
    this.proc.stdout.setEncoding("utf8");
    this.proc.stdout.on("data", (chunk: string) => {
      this.buffer += chunk;
      let nl = this.buffer.indexOf("\n");
      while (nl !== -1) {
        const line = this.buffer.slice(0, nl);
        this.buffer = this.buffer.slice(nl + 1);
        const waiter = this.pending.shift();
        if (waiter) {
          try {
            const parsed = JSON.parse(line) as Array<{ rule_id: string; file: string; line: number }>;
            waiter.resolve(
              parsed.map((m) => ({
                file: path.relative(this.corpusRoot, path.resolve(m.file)).replace(/\\/g, "/"),
                ruleId: m.rule_id,
                line: m.line,
              })),
            );
          } catch (err) {
            waiter.reject(err instanceof Error ? err : new Error(String(err)));
          }
        }
        nl = this.buffer.indexOf("\n");
      }
    });
    this.proc.on("error", (err) => {
      while (this.pending.length > 0) this.pending.shift()?.reject(err);
    });
  }

  scan(absFiles: readonly string[]): Promise<HitPoint[]> {
    return new Promise((resolve, reject) => {
      this.pending.push({ resolve, reject });
      this.proc.stdin.write(JSON.stringify(absFiles) + "\n");
    });
  }

  close(): void {
    this.proc.stdin.end();
    this.proc.kill();
  }
}

function runRuff(
  corpusRoot: string,
  ruffRunner: { cmd: string; prefix: string[] },
  ruffConfig: string,
  relFiles: readonly string[],
): HitPoint[] {
  const absFiles = relFiles.map((f) => path.join(corpusRoot, f));
  const stdout = runToolSync(
    ruffRunner.cmd,
    [...ruffRunner.prefix, "check", "--config", ruffConfig, "--output-format", "json", ...absFiles],
    "ruff",
  );
  const parsed = JSON.parse(stdout) as Array<{
    code: string;
    filename: string;
    location: { row: number };
  }>;
  return parsed.map((m) => ({
    file: path.relative(corpusRoot, path.resolve(m.filename)).replace(/\\/g, "/"),
    ruleId: m.code,
    line: m.location.row,
  }));
}

export interface RunGymOptions {
  repoRoot?: string;
  corpusRoot?: string;
  baselinePath?: string;
  samples?: number;
  warmup?: number;
  ceilingRatio?: number;
  noiseFloorMs?: number;
  requireRuff?: boolean;
}

export async function runGym(options: RunGymOptions = {}): Promise<GymRunReport> {
  const repoRoot = options.repoRoot ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const corpusRoot = options.corpusRoot ?? path.join(repoRoot, "tests/gym/corpus");
  const baselinePath = options.baselinePath ?? path.join(repoRoot, "tests/gym/champion-baseline.json");
  const samples = options.samples ?? DEFAULT_SAMPLES;
  const warmup = options.warmup ?? DEFAULT_WARMUP;
  const ceilingRatio = options.ceilingRatio ?? CEILING_RATIO;
  const noiseFloorMs = options.noiseFloorMs ?? NOISE_FLOOR_MS;

  const sgConfig = path.join(repoRoot, "packages/lint-packs/typescript/sgconfig.yml");
  const guardsScript = path.join(repoRoot, "packages/lint-packs/python/ast_guards.py");
  const ruffConfig = path.join(repoRoot, "packages/lint-packs/python/ruff.base.toml");
  const perfRules = resolveRules({ extends: ["perfgym:typescript-perf"] });

  const master = JSON.parse(readFileSync(path.join(corpusRoot, "expected.json"), "utf8")) as MasterExpected;
  const specs: RuleExpectation[] = master.rules.map((id) =>
    JSON.parse(readFileSync(path.join(corpusRoot, "rules", id, "expected.json"), "utf8")) as RuleExpectation,
  );

  const baselineFound = existsSync(baselinePath);
  const baseline: ChampionBaselineFile | null = baselineFound
    ? (JSON.parse(readFileSync(baselinePath, "utf8")) as ChampionBaselineFile)
    : null;

  const ruffRunner = resolveRuffRunner();
  if (!ruffRunner && options.requireRuff) {
    throw new Error("Ruff is required for gym run but neither `ruff` nor `uvx ruff` is available.");
  }

  const pyWorker = new PythonGuardWorker(corpusRoot, guardsScript);
  const ruleResults: RuleGymResult[] = [];
  try {

  for (const spec of specs) {
    const allFiles = Array.from(
      new Set([...spec.good, ...spec.bad.map((b) => b.file), ...spec.edge.map((e) => e.file)]),
    );
    const matchingPerfRule = perfRules.filter((r) => r.id === spec.ruleId);

    const executePass = async (): Promise<HitPoint[]> => {
      switch (spec.engine) {
        case "ast-grep":
          return runAstGrep(corpusRoot, sgConfig, allFiles, spec.ruleId);
        case "perfgym-linter":
          return (await runPerfLinter(corpusRoot, matchingPerfRule, allFiles)).filter((h) => h.ruleId === spec.ruleId);
        case "python-ast":
          return (await pyWorker.scan(allFiles.map((f) => path.join(corpusRoot, f)))).filter((h) => h.ruleId === spec.ruleId);
        case "ruff":
          if (!ruffRunner) return [];
          return runRuff(corpusRoot, ruffRunner, ruffConfig, allFiles);
      }
    };

    if (spec.engine === "ruff" && !ruffRunner) {
      ruleResults.push({
        ruleId: spec.ruleId,
        pack: spec.pack,
        engine: spec.engine,
        tp: 0,
        fp: 0,
        fn: spec.bad.length,
        edgeMatched: 0,
        edgeTotal: spec.edge.length,
        medianMs: 0,
        championMs: baseline?.rules[spec.ruleId]?.medianMs ?? null,
        deltaMs: null,
        deltaPct: null,
        timingFailed: false,
        passed: false,
        failures: ["ruff unavailable"],
      });
      continue;
    }

    for (let w = 0; w < warmup; w++) {
      await executePass();
    }

    const timings: number[] = [];
    let latestHits: HitPoint[] = [];
    for (let s = 0; s < samples; s++) {
      const start = performance.now();
      latestHits = await executePass();
      timings.push(performance.now() - start);
    }

    const medianMs = roundMs(computeMedian(timings));
    const goodSet = new Set(spec.good);
    const badSet = new Set(spec.bad.map((b) => `${b.file}:${b.ruleId}:${b.line}`));
    const edgeSet = new Set(spec.edge.map((e) => `${e.file}:${e.ruleId}:${e.line}`));
    const actualKeys = new Set(latestHits.map((h) => `${h.file}:${h.ruleId}:${h.line}`));

    const goodFp = latestHits.filter((h) => goodSet.has(h.file)).length;
    const decoyFp = latestHits.filter(
      (h) => !goodSet.has(h.file) && !badSet.has(`${h.file}:${h.ruleId}:${h.line}`) && !edgeSet.has(`${h.file}:${h.ruleId}:${h.line}`),
    ).length;
    const fp = goodFp + decoyFp;
    const tp = Array.from(badSet).filter((k) => actualKeys.has(k)).length;
    const fn = spec.bad.length - tp;
    const edgeMatched = Array.from(edgeSet).filter((k) => actualKeys.has(k)).length;
    const edgeTotal = spec.edge.length;

    const champ = baseline?.rules[spec.ruleId];
    const championMs = champ ? champ.medianMs : null;
    const deltaMs = championMs !== null ? roundMs(medianMs - championMs) : null;
    const deltaPct =
      championMs !== null && championMs > 0 ? roundMs(((medianMs - championMs) / championMs) * 100) : null;

    const timingFailed =
      championMs !== null &&
      deltaMs !== null &&
      medianMs > championMs * ceilingRatio &&
      deltaMs > noiseFloorMs;

    const failures: string[] = [];
    if (fp > 0) failures.push(`FP=${fp} (expected 0)`);
    if (fn > 0) failures.push(`FN=${fn} (recall < 100%)`);
    if (edgeMatched < edgeTotal) failures.push(`edge=${edgeMatched}/${edgeTotal}`);
    if (timingFailed) failures.push(`timing ${medianMs}ms > ceiling (${championMs}ms*${ceilingRatio} + ${noiseFloorMs}ms)`);

    ruleResults.push({
      ruleId: spec.ruleId,
      pack: spec.pack,
      engine: spec.engine,
      tp,
      fp,
      fn,
      edgeMatched,
      edgeTotal,
      medianMs,
      championMs,
      deltaMs,
      deltaPct,
      timingFailed,
      passed: failures.length === 0,
      failures,
    });
  }

  } finally {
    pyWorker.close();
  }

  return {
    passed: ruleResults.every((r) => r.passed),
    samples,
    warmup,
    ceilingRatio,
    noiseFloorMs,
    baselinePath,
    baselineFound,
    rules: ruleResults,
  };
}

export function writeChampionBaseline(report: GymRunReport, baselinePath: string): ChampionBaselineFile {
  const rulesRecord: Record<string, ChampionRuleBaseline> = {};
  for (const r of [...report.rules].sort((a, b) => a.ruleId.localeCompare(b.ruleId))) {
    rulesRecord[r.ruleId] = {
      ruleId: r.ruleId,
      pack: r.pack,
      engine: r.engine,
      medianMs: r.medianMs,
      tp: r.tp,
      fp: r.fp,
      fn: r.fn,
    };
  }
  const doc: ChampionBaselineFile = {
    version: "1.0",
    samples: report.samples,
    warmup: report.warmup,
    ceilingRatio: report.ceilingRatio,
    noiseFloorMs: report.noiseFloorMs,
    rules: rulesRecord,
  };
  writeFileSync(baselinePath, JSON.stringify(doc, null, 2) + "\n", "utf8");
  return doc;
}

export function formatMarkdownReport(report: GymRunReport): string {
  const lines: string[] = [
    `PerfGym Lint Pack Gym Report (${report.passed ? "PASSED" : "FAILED"})`,
    `Samples: median of N=${report.samples} (warmup=${report.warmup}) | Ceiling: >${Math.round(report.ceilingRatio * 100)}% and >+${report.noiseFloorMs}ms`,
    "",
    "| Rule | Pack | Engine | TP | FP | FN | Edge | Median (ms) | Champion (ms) | Delta | Status |",
    "|------|------|--------|----|----|----|------|-------------|---------------|-------|--------|",
  ];
  for (const r of report.rules) {
    const champ = r.championMs === null ? "-" : r.championMs.toFixed(2);
    const delta = r.deltaMs === null ? "-" : `${r.deltaMs >= 0 ? "+" : ""}${r.deltaMs.toFixed(2)}ms`;
    const status = r.passed ? "PASS" : `FAIL (${r.failures.join("; ")})`;
    lines.push(
      `| ${r.ruleId} | ${r.pack} | ${r.engine} | ${r.tp} | ${r.fp} | ${r.fn} | ${r.edgeMatched}/${r.edgeTotal} | ${r.medianMs.toFixed(2)} | ${champ} | ${delta} | ${status} |`,
    );
  }
  return lines.join("\n");
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const formatJson = args.includes("--format=json") || (args.includes("--format") && args[args.indexOf("--format") + 1] === "json");
  const promote = args.includes("--promote");

  const report = await runGym({ requireRuff: true });
  if (promote) {
    const correctnessOk = report.rules.every((r) => r.fp === 0 && r.fn === 0 && r.edgeMatched === r.edgeTotal);
    if (!correctnessOk || !report.passed) {
      if (formatJson) {
        console.log(JSON.stringify({ ...report, promoted: false }, null, 2));
      } else {
        console.error(formatMarkdownReport(report));
        console.error("\nRefusing --promote: gym gates failed.");
      }
      process.exit(1);
    }
    writeChampionBaseline(report, report.baselinePath);
  }

  if (formatJson) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatMarkdownReport(report));
    if (promote) {
      console.log(`\nChampion baseline promoted: ${report.baselinePath}`);
    }
  }
  process.exit(report.passed ? 0 : 1);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
