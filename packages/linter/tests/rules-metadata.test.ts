import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { tmpdir } from "node:os";
import { createFormatter } from "../../core/src/index.js";
import {
  AstLinterEngine,
  RuleSchema,
  resolveRules,
  resolveRulesWithSource,
} from "../src/index.js";

describe("Rule fix, tier, provisional metadata & provenance (#136)", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(tmpdir(), "perfgym-linter-meta-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("validates fix, tier, and provisional fields and propagates provenance", () => {
    const parsed = RuleSchema.parse({
      id: "no-sync-read",
      message: "Avoid readFileSync in request paths",
      fix: "Use fs.promises.readFile instead",
      tier: "pattern",
      provisional: false,
      severity: "warning",
      penalty: 30,
      pattern: "readFileSync($$$)",
    });

    expect(parsed.fix).toBe("Use fs.promises.readFile instead");
    expect(parsed.tier).toBe("pattern");
    expect(parsed.provisional).toBe(false);

    const resolved = resolveRules({
      rules: [
        {
          id: "no-await-in-loops",
          fix: "Batch promises with Promise.all",
        },
        {
          id: "no-sync-read",
          message: "Avoid readFileSync",
          fix: "Use fs.promises.readFile",
          tier: "structural",
          provisional: true,
          severity: "warning",
          penalty: 25,
          pattern: "readFileSync($$$)",
        },
      ],
    });

    const overrideRule = resolved.find((r) => r.id === "no-await-in-loops");
    expect(overrideRule?.fix).toBe("Batch promises with Promise.all");

    const localRule = resolved.find((r) => r.id === "no-sync-read");
    expect(localRule?.tier).toBe("structural");
    expect(localRule?.provisional).toBe(true);

    const withSource = resolveRulesWithSource({
      rules: [
        { id: "no-await-in-loops", fix: "Use Promise.all" },
        {
          id: "local-only",
          message: "Local",
          fix: "Fix local",
          severity: "warning",
          penalty: 10,
          pattern: "console.log($$$)",
        },
      ],
    });
    expect(withSource.find((r) => r.rule.id === "no-await-in-loops")?.source).toBe("override");
    expect(withSource.find((r) => r.rule.id === "local-only")?.source).toBe("local");
    expect(withSource.find((r) => r.rule.id === "no-ts-ignore")?.source).toBe("preset");
  });

  it("accepts the structural tier fields and merges them from an override (#137)", () => {
    const parsed = RuleSchema.parse({
      id: "serial-await",
      message: "Do not await one by one",
      severity: "warning",
      penalty: 30,
      pattern: "await $F($$$ARGS)",
      kind: "await_expression",
      inside: ["for_statement", "for_in_statement"],
      has: "call_expression",
      not: "try_statement",
      follows: "expression_statement",
      tier: "structural",
    });
    expect(parsed.kind).toBe("await_expression");
    expect(parsed.inside).toEqual(["for_statement", "for_in_statement"]);
    expect(parsed.has).toBe("call_expression");
    expect(parsed.not).toBe("try_statement");
    expect(parsed.follows).toBe("expression_statement");

    // A kind-only rule is valid; a rule with neither pattern nor kind is not.
    expect(() =>
      RuleSchema.parse({
        id: "kind-only",
        message: "m",
        severity: "warning",
        penalty: 1,
        kind: "call_expression",
      }),
    ).not.toThrow();
    expect(() =>
      RuleSchema.parse({ id: "empty", message: "m", severity: "warning", penalty: 1 }),
    ).toThrow(/pattern or a kind/);

    const resolved = resolveRules({
      rules: [
        { id: "no-await-in-loops", has: "await_expression", tier: "structural" },
      ],
    });
    const merged = resolved.find((r) => r.id === "no-await-in-loops");
    expect(merged?.has).toBe("await_expression");
    expect(merged?.tier).toBe("structural");
    // the preset pattern and severity survive the partial override
    expect(merged?.pattern).toBeTruthy();
    expect(merged?.severity).toBe("error");
  });

  it("accepts whenType (and when_type) and merges it from an override (#138)", () => {
    const parsed = RuleSchema.parse({
      id: "promise-call",
      message: "Await the promise",
      severity: "warning",
      penalty: 10,
      pattern: "load($$$)",
      tier: "type-aware",
      provisional: true,
      when_type: "returns Promise",
    });
    expect(parsed.whenType).toBe("returns Promise");

    expect(() =>
      RuleSchema.parse({
        id: "bad-predicate",
        message: "m",
        severity: "warning",
        penalty: 1,
        pattern: "load($$$)",
        whenType: "matches Promise",
      }),
    ).toThrow(/invalid whenType/);

    const resolved = resolveRules({
      rules: [{ id: "no-await-in-loops", whenType: "returns Promise" }],
    });
    expect(resolved.find((r) => r.id === "no-await-in-loops")?.whenType).toBe("returns Promise");
  });

  it("propagates fix onto LintViolation and renders it in markdown and JSON formatters", async () => {
    const file = path.join(tmpDir, "sample.ts");
    fs.writeFileSync(file, "const data = legacyHelper('1 + 1');\n", "utf8");

    const engine = new AstLinterEngine([
      {
        id: "no-legacy-helper-fix",
        message: "Do not call legacyHelper",
        fix: "Replace legacyHelper with modernHelper",
        severity: "error",
        penalty: 40,
        action: "penalize",
        pattern: "legacyHelper($$$)",
      },
    ]);

    const scan = await engine.scan([file]);
    expect(scan.violations).toHaveLength(1);
    expect(scan.violations[0]?.fix).toBe("Replace legacyHelper with modernHelper");

    const md = createFormatter("markdown").formatLint(scan.violations);
    expect(md).toContain("Do not call legacyHelper");
    expect(md).toContain("*Fix: Replace legacyHelper with modernHelper*");

    const jsonDoc = JSON.parse(createFormatter("json").formatLint(scan.violations)) as {
      matches: Array<{ fix?: string }>;
    };
    expect(jsonDoc.matches[0]?.fix).toBe("Replace legacyHelper with modernHelper");
  });
});
