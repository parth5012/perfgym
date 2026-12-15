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
