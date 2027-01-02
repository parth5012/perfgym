import { describe, it, expect, vi, afterEach } from "vitest";
import { writeFileSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { CommandExecutor, ExecOptions, ExecResult } from "../../core/src/index.js";
import { AstLinterEngine } from "../src/engine.js";
import * as matcher from "../src/matcher.js";
import { DEFAULT_RULES } from "../src/rules.js";

const TMP = join(process.cwd(), ".tmp", "engine-test");

function setup(files: Record<string, string>): string[] {
  rmSync(TMP, { recursive: true, force: true });
  mkdirSync(TMP, { recursive: true });
  const paths: string[] = [];
  for (const [name, content] of Object.entries(files)) {
    const p = join(TMP, name);
    writeFileSync(p, content, "utf8");
    paths.push(p);
  }
  return paths;
}

describe("AstLinterEngine", () => {
  it("detects serial awaits in loops", async () => {
    const files = setup({
      "a.ts": "async function f(arr: any[]) {\n  for (const x of arr) {\n    await doWork(x);\n  }\n}\n",
    });
    const engine = new AstLinterEngine(DEFAULT_RULES);
    const res = await engine.scan(files);
    expect(res.violations.some((v) => v.ruleId === "no-await-in-loops" || v.ruleId === "no-await-in-loops-let")).toBe(true);
    expect(res.totalPenalty).toBeGreaterThan(0);
  });

  it("detects unindexed collection scans", async () => {
    const files = setup({
      "b.ts": "const r = collection.find().filter((x) => x.active);\n",
    });
    const engine = new AstLinterEngine(DEFAULT_RULES);
    const res = await engine.scan(files);
    expect(res.violations.some((v) => v.ruleId === "no-unindexed-filter")).toBe(true);
  });

  it("returns passed true for clean code", async () => {
    const files = setup({
      "c.ts": "export const x = 1;\n",
    });
    const engine = new AstLinterEngine(DEFAULT_RULES);
    const res = await engine.scan(files);
    expect(res.passed).toBe(true);
    expect(res.violations).toHaveLength(0);
    expect(res.totalPenalty).toBe(0);
  });

  it("flags type suppression as typeError", async () => {
    const files = setup({
      "d.ts": "// @ts-ignore\nconst x: any = 1;\n",
    });
    const engine = new AstLinterEngine(DEFAULT_RULES);
    const res = await engine.scan(files);
    expect(res.passed).toBe(false);
    expect(res.typeErrors.length).toBeGreaterThan(0);
  });

  it("scan interface returns required fields", async () => {
    const files = setup({ "e.ts": "const x = 1;\n" });
    const engine = new AstLinterEngine([]);
    const res = await engine.scan(files);
    expect(res).toHaveProperty("passed");
    expect(res).toHaveProperty("violations");
    expect(res).toHaveProperty("totalPenalty");
    expect(res).toHaveProperty("typeErrors");
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("skips Tier-2 tsc --noEmit by default on scan() and runs it when tier2: true or runTier2Typecheck() is called (ADR-007)", async () => {
    const files = setup({
      "tsconfig.json": JSON.stringify({ compilerOptions: { strict: true, noEmit: true } }),
      "src.ts": "export const ok: number = 1;\n",
    });
    const tsFile = files[1]!;
    const execCalls: string[] = [];
    const stubExecutor: CommandExecutor = {
      backend: "stub",
      async exec(command: string, _opts?: ExecOptions): Promise<ExecResult> {
        execCalls.push(command);
        return {
          code: 1,
          stdout: "src.ts(1,14): error TS2322: Type 'string' is not assignable to type 'number'.",
          stderr: "",
          durationMs: 1,
          timedOut: false,
          blocked: false,
          backend: "stub",
        };
      },
    };

    const engine = new AstLinterEngine(DEFAULT_RULES, TMP, stubExecutor);
    const stepScan = await engine.scan([tsFile]);
    expect(stepScan.passed).toBe(true);
    expect(execCalls).toHaveLength(0);

    const optInScan = await engine.scan([tsFile], { tier2: true });
    expect(optInScan.passed).toBe(false);
    expect(optInScan.typeErrors.some((e) => e.includes("TS2322"))).toBe(true);
    expect(execCalls).toHaveLength(1);

    const helperRes = await engine.runTier2Typecheck();
    expect(helperRes.passed).toBe(false);
    expect(execCalls).toHaveLength(2);

    const optInEngine = new AstLinterEngine(DEFAULT_RULES, TMP, stubExecutor, { tier2: true });
    const defaultOnScan = await optInEngine.scan([tsFile]);
    expect(defaultOnScan.passed).toBe(false);
    expect(execCalls).toHaveLength(3);
  });

  it("parses each TS file once across multiple compiled rules and preserves per-rule errors", async () => {
    const files = setup({
      "multi.ts": [
        "async function run(urls: string[]) {",
        "  for (const u of urls) {",
        "    await fetch(u);",
        "  }",
        "  const bad = collection.find().filter((x) => x.ok);",
        "}",
      ].join("\n"),
    });

    const parseSpy = vi.spyOn(matcher, "parseSource");
    const rules = [
      ...DEFAULT_RULES,
      {
        id: "invalid-empty-rule",
        message: "should report compile error",
        severity: "error" as const,
        penalty: 10,
      },
      {
        id: "invalid-pattern-rule",
        message: "should report pattern error",
        severity: "error" as const,
        penalty: 10,
        pattern: "$$$",
      },
    ];

    const engine = new AstLinterEngine(rules);
    const res = await engine.scan(files);

    expect(parseSpy).toHaveBeenCalledTimes(1);
    expect(res.violations.some((v) => v.ruleId === "no-fetch-in-loop")).toBe(true);
    expect(res.violations.some((v) => v.ruleId === "no-unindexed-filter")).toBe(true);
    expect(res.scanErrors.some((e) => e.includes("invalid-empty-rule"))).toBe(true);
    expect(res.scanErrors.some((e) => e.includes("invalid-pattern-rule"))).toBe(true);
    expect(res.passed).toBe(false);
  });

  it("detects tsconfig tampering before first scan() by default, and supports deferred initBaseline()", async () => {
    const files = setup({
      "tsconfig.json": JSON.stringify({ compilerOptions: { strict: true }, include: ["a.ts"] }),
      "a.ts": "export const a = 1;\n",
    });
    const tsFile = files[1]!;

    const engine = new AstLinterEngine([], TMP);
    writeFileSync(
      files[0]!,
      JSON.stringify({ compilerOptions: { strict: true }, include: ["b.ts"] }),
      "utf8",
    );
    const tamperedScan = await engine.scan([tsFile]);
    expect(tamperedScan.passed).toBe(false);
    expect(tamperedScan.typeErrors.some((e) => e.includes("Config tampering detected: tsconfig.json"))).toBe(true);

    const lazyEngine = new AstLinterEngine([], TMP, undefined, { initBaseline: false });
    lazyEngine.initBaseline();
    writeFileSync(
      files[0]!,
      JSON.stringify({ compilerOptions: { strict: true }, include: ["c.ts"] }),
      "utf8",
    );
    const afterInitScan = await lazyEngine.scan([tsFile]);
    expect(afterInitScan.passed).toBe(false);
    expect(afterInitScan.typeErrors.some((e) => e.includes("Config tampering detected: tsconfig.json"))).toBe(true);
  });
});
