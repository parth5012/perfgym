import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { tmpdir } from "node:os";
import { handleRulesFix } from "../src/coordinator/rules.js";
import { RuleValidationError } from "../../core/src/index.js";

describe("perfgym rules fix path containment (#138)", () => {
  let root: string;
  let project: string;
  let outside: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(tmpdir(), "perfgym-fix-path-"));
    project = path.join(root, "project");
    outside = path.join(root, "outside.ts");
    fs.mkdirSync(path.join(project, "src"), { recursive: true });
    fs.writeFileSync(outside, "legacyCall(9);\n", "utf8");
    fs.writeFileSync(path.join(project, "src", "index.ts"), "legacyCall(1);\n", "utf8");
    fs.writeFileSync(
      path.join(project, ".perfgym.yaml"),
      [
        'version: "1.0"',
        "target:",
        "  name: fix-path",
        '  files: ["src/**/*.ts"]',
        "  language: typescript",
        "invariants:",
        '  command: "true"',
        "metrics: []",
        "rules:",
        "  - id: modernize-call",
        "    message: Use modernCall",
        "    severity: warning",
        "    penalty: 30",
        "    pattern: legacyCall($A)",
        "    fix: modernCall($A)",
      ].join("\n") + "\n",
      "utf8",
    );
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("refuses to rewrite a --files path outside the project root", () => {
    expect(() =>
      handleRulesFix({ cwd: project, id: "modernize-call", files: ["../outside.ts"], apply: true }),
    ).toThrowError(RuleValidationError);
    expect(fs.readFileSync(outside, "utf8")).toBe("legacyCall(9);\n");
  });

  it("still rewrites a path inside the project root", () => {
    const outcome = handleRulesFix({
      cwd: project,
      id: "modernize-call",
      files: ["src/index.ts"],
      apply: true,
    });
    expect(outcome.fixedFiles).toEqual(["src/index.ts"]);
    expect(fs.readFileSync(path.join(project, "src", "index.ts"), "utf8")).toBe("modernCall(1);\n");
  });
});
