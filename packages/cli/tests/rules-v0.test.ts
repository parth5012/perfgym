import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { tmpdir } from "node:os";

const repoRoot = path.resolve(import.meta.dirname, "..", "..", "..");
const cliBin = path.join(repoRoot, "bin", "perfgym.js");

function runCliProc(
  cwd: string,
  args: string[],
): { status: number; stdout: string; stderr: string } {
  const res = spawnSync("node", [cliBin, ...args], {
    cwd,
    encoding: "utf8",
    timeout: 20000,
    env: { ...process.env, NO_COLOR: "1" },
  });
  return {
    status: res.status ?? -1,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
  };
}

describe("CLI perfgym rules v0 E2E flow (#136)", () => {
  let workDir: string;

  beforeEach(() => {
    workDir = fs.mkdtempSync(path.join(tmpdir(), "perfgym-rules-e2e-"));
    fs.mkdirSync(path.join(workDir, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(workDir, "package.json"),
      JSON.stringify({ name: "rules-fixture", version: "1.0.0", type: "module" }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(workDir, "src", "index.ts"),
      [
        "export function parseLegacy(input: string): unknown {",
        "  return JSON.stringify(input);",
        "}",
        "export function triggerHere(x: string): void {",
        "  legacySyncCall(x);",
        "}",
        "function legacySyncCall(_s: string): void {}",
      ].join("\n") + "\n",
      "utf8",
    );
    execFileSync("git", ["init", "-q"], { cwd: workDir });
    execFileSync("git", ["config", "user.email", "test@perfgym.local"], { cwd: workDir });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: workDir });
    execFileSync("git", ["add", "-A"], { cwd: workDir });
    execFileSync("git", ["commit", "-q", "-m", "initial fixture"], { cwd: workDir });
  });

  afterEach(() => {
    fs.rmSync(workDir, { recursive: true, force: true });
  });

  it("supports pre-init list/search/show and full add -> test -> trial -> promote -> lint -> remove flow preserving comments", () => {
    // 0. Pre-init read-only discovery works without .perfgym.yaml
    const preList = runCliProc(workDir, ["rules", "list", "--format", "json"]);
    expect(preList.status).toBe(0);
    const preListDoc = JSON.parse(preList.stdout) as { initialized: boolean; rules: Array<{ id: string }> };
    expect(preListDoc.initialized).toBe(false);
    expect(preListDoc.rules.some((r) => r.id === "no-await-in-loops")).toBe(true);

    const searchRes = runCliProc(workDir, ["rules", "search", "await", "--format", "json"]);
    expect(searchRes.status).toBe(0);
    const searchDoc = JSON.parse(searchRes.stdout) as { matches: Array<{ id: string }> };
    expect(searchDoc.matches[0]?.id).toBe("no-await-in-loops");

    const showRes = runCliProc(workDir, ["rules", "show", "no-await-in-loops", "--format", "json"]);
    expect(showRes.status).toBe(0);
    expect(JSON.parse(showRes.stdout).rule.id).toBe("no-await-in-loops");

    // 1. init + inject a YAML comment that must survive every write operation
    const initRes = runCliProc(workDir, ["init"]);
    expect(initRes.status).toBe(0);
    const configPath = path.join(workDir, ".perfgym.yaml");
    const originalYaml = fs.readFileSync(configPath, "utf8");
    const commentedYaml = `# KEEP THIS USER COMMENT\n${originalYaml}\n# TRAILING COMMENT\n`;
    fs.writeFileSync(configPath, commentedYaml, "utf8");

    // 2. --dry-run + --yes conflict exits 2 with RuleValidationError JSON
    const conflict = runCliProc(workDir, [
      "rules",
      "add",
      "--id",
      "no-legacy-sync",
      "--pattern",
      "legacySyncCall($$$)",
      "--message",
      "Avoid legacySyncCall",
      "--bad",
      "legacySyncCall('a');",
      "--dry-run",
      "--yes",
      "--format",
      "json",
    ]);
    expect(conflict.status).toBe(2);
    const conflictErr = JSON.parse(conflict.stdout) as { error: { kind: string; details: { hint: string } } };
    expect(conflictErr.error.kind).toBe("RuleValidationError");
    expect(conflictErr.error.details.hint).toBeTruthy();

    // 3. rules add without --yes -> preview only (exit 0, writes nothing)
    const addArgs = [
      "rules",
      "add",
      "--id",
      "no-legacy-sync",
      "--pattern",
      "legacySyncCall($$$)",
      "--message",
      "Avoid legacySyncCall in handlers",
      "--fix",
      "Use asyncCall instead",
      "--bad",
      "legacySyncCall('a');",
      "--good",
      "asyncCall('a');",
      "--edge-flag",
      "if (ok) { legacySyncCall(item); }",
      "--edge-clean",
      "const fn = 'legacySyncCall';",
    ];
    const previewRes = runCliProc(workDir, [...addArgs, "--format", "json"]);
    expect(previewRes.status).toBe(0);
    const previewDoc = JSON.parse(previewRes.stdout) as { status: string; passed: boolean; createdFiles: string[] };
    expect(previewDoc.status).toBe("preview");
    expect(previewDoc.passed).toBe(true);
    expect(previewDoc.createdFiles).toEqual([]);
    expect(fs.existsSync(path.join(workDir, ".perfgym-rules", "no-legacy-sync"))).toBe(false);
    expect(fs.readFileSync(configPath, "utf8")).toBe(commentedYaml);

    // 4. good-fixture-flagged on add exits 1 naming the fixture and writes nothing
    const badGoodRes = runCliProc(workDir, [
      "rules",
      "add",
      "--id",
      "no-legacy-sync",
      "--pattern",
      "legacySyncCall($$$)",
      "--message",
      "Avoid legacySyncCall",
      "--bad",
      "legacySyncCall('a');",
      "--good",
      "legacySyncCall('oops');",
      "--yes",
      "--format",
      "markdown",
    ]);
    expect(badGoodRes.status).toBe(1);
    expect(badGoodRes.stdout).toContain("good.ts");
    expect(fs.existsSync(path.join(workDir, ".perfgym-rules", "no-legacy-sync"))).toBe(false);

    // 5. rules add --yes creates fixtures + appends rule preserving YAML comments + ends with Undo:
    const createRes = runCliProc(workDir, [...addArgs, "--yes", "--format", "markdown"]);
    expect(createRes.status).toBe(0);
    expect(createRes.stdout.trimEnd().endsWith("Undo: perfgym rules remove no-legacy-sync --yes")).toBe(true);
    expect(fs.existsSync(path.join(workDir, ".perfgym-rules", "no-legacy-sync", "bad.ts"))).toBe(true);
    expect(fs.existsSync(path.join(workDir, ".perfgym-rules", "no-legacy-sync", "good.ts"))).toBe(true);
    expect(fs.existsSync(path.join(workDir, ".perfgym-rules", "no-legacy-sync", "edge-flag.ts"))).toBe(true);
    expect(fs.existsSync(path.join(workDir, ".perfgym-rules", "no-legacy-sync", "edge-clean.ts"))).toBe(true);
    const yamlAfterAdd = fs.readFileSync(configPath, "utf8");
    expect(yamlAfterAdd).toContain("# KEEP THIS USER COMMENT");
    expect(yamlAfterAdd).toContain("# TRAILING COMMENT");
    expect(yamlAfterAdd).toContain("no-legacy-sync");

    // 6. duplicate --id re-run exits 2 with RuleExistsError JSON
    const dupRes = runCliProc(workDir, [...addArgs, "--yes", "--format", "json"]);
    expect(dupRes.status).toBe(2);
    const dupErr = JSON.parse(dupRes.stdout) as { error: { kind: string; code: string; details: { hint: string } } };
    expect(dupErr.error.kind).toBe("RuleExistsError");
    expect(dupErr.error.code).toBe("ERR_RULE_EXISTS");
    expect(dupErr.error.details.hint).toBeTruthy();

    // 7. rules test catches bad + edge-flag and keeps good + edge-clean clean
    const testOk = runCliProc(workDir, ["rules", "test", "no-legacy-sync", "--format", "json"]);
    expect(testOk.status).toBe(0);
    expect(JSON.parse(testOk.stdout).passed).toBe(true);

    // 8. rules trial writes .perfgym/rule-trials/<id>.json and shows candidate-only new violations
    const trialRes = runCliProc(workDir, ["rules", "trial", "no-legacy-sync", "--format", "json"]);
    expect(trialRes.status).toBe(0);
    const trialDoc = JSON.parse(trialRes.stdout) as {
      withoutCount: number;
      withCount: number;
      newViolations: Array<{ ruleId: string; file: string; line: number; fix?: string }>;
      trialPath: string;
    };
    expect(trialDoc.withoutCount).toBe(0);
    expect(trialDoc.withCount).toBe(1);
    expect(trialDoc.newViolations).toHaveLength(1);
    expect(trialDoc.newViolations[0]?.ruleId).toBe("no-legacy-sync");
    expect(trialDoc.newViolations[0]?.fix).toBe("Use asyncCall instead");
    expect(fs.existsSync(path.join(workDir, trialDoc.trialPath))).toBe(true);

    // 9. promote --to pack outside a PerfGym checkout exits 2 naming the pack path
    const packRefusal = runCliProc(workDir, ["rules", "promote", "no-legacy-sync", "--to", "pack", "--format", "json"]);
    expect(packRefusal.status).toBe(2);
    const packErr = JSON.parse(packRefusal.stdout) as { error: { kind: string; message: string; details: { hint: string } } };
    expect(packErr.error.kind).toBe("RuleValidationError");
    expect(packErr.error.message).toContain("packages/linter/src/defaults/rules.yaml");
    expect(packErr.error.details.hint).toContain("--to error");

    // 10. promote --to error updates .perfgym.yaml preserving comments, and perfgym lint exits 1 with fix rendered
    const promoteRes = runCliProc(workDir, ["rules", "promote", "no-legacy-sync", "--to", "error"]);
    expect(promoteRes.status).toBe(0);
    expect(promoteRes.stdout).toContain("Undo:");
    expect(fs.readFileSync(configPath, "utf8")).toContain("# KEEP THIS USER COMMENT");

    const lintRed = runCliProc(workDir, ["lint", "--files", "src/index.ts"]);
    expect(lintRed.status).toBe(1);
    expect(lintRed.stdout).toContain("no-legacy-sync");
    expect(lintRed.stdout).toContain("Use asyncCall instead");

    // 11. mutate good.ts to trigger good-fixture-flagged -> rules test exits 1 naming good.ts
    const goodFile = path.join(workDir, ".perfgym-rules", "no-legacy-sync", "good.ts");
    fs.writeFileSync(goodFile, "legacySyncCall('flagged');\n", "utf8");
    const testRed = runCliProc(workDir, ["rules", "test", "no-legacy-sync"]);
    expect(testRed.status).toBe(1);
    expect(testRed.stdout).toContain("good.ts");

    // 12. provisional structural tier stamps tier + provisional: true
    const structRes = runCliProc(workDir, [
      "rules",
      "add",
      "--id",
      "no-nested-foo",
      "--pattern",
      "foo($$$)",
      "--message",
      "Provisional structural rule",
      "--tier",
      "structural",
      "--bad",
      "foo(1);",
      "--yes",
      "--format",
      "json",
    ]);
    expect(structRes.status).toBe(0);
    const structDoc = JSON.parse(structRes.stdout) as { rule: { tier: string; provisional?: boolean } };
    expect(structDoc.rule.tier).toBe("structural");
    expect(structDoc.rule.provisional).toBe(true);

    // 13. rules remove --yes cleans rule, fixtures, trial file, preserves comment -> lint passes
    const removeRes = runCliProc(workDir, ["rules", "remove", "no-legacy-sync", "--yes"]);
    expect(removeRes.status).toBe(0);
    expect(removeRes.stdout).toContain("Undo:");
    expect(fs.existsSync(path.join(workDir, ".perfgym-rules", "no-legacy-sync"))).toBe(false);
    expect(fs.existsSync(path.join(workDir, ".perfgym", "rule-trials", "no-legacy-sync.json"))).toBe(false);
    expect(fs.readFileSync(configPath, "utf8")).toContain("# KEEP THIS USER COMMENT");

    const lintClean = runCliProc(workDir, ["lint", "--files", "src/index.ts"]);
    expect(lintClean.status).toBe(0);

    // 14. path-traversal & invalid enum flags fail cleanly with exit 2 and RuleValidationError
    const traversal = runCliProc(workDir, [
      "rules",
      "add",
      "--id",
      "no-traversal",
      "--pattern",
      "foo($$$)",
      "--message",
      "Traversal test",
      "--bad",
      "../../etc/passwd",
      "--format",
      "json",
    ]);
    expect(traversal.status).toBe(2);
    expect(JSON.parse(traversal.stdout).error.kind).toBe("RuleValidationError");

    const badEnum = runCliProc(workDir, [
      "rules",
      "list",
      "--source",
      "bogus",
      "--format",
      "json",
    ]);
    expect(badEnum.status).toBe(2);
    expect(JSON.parse(badEnum.stdout).error.kind).toBe("RuleValidationError");

    // Rules commands never commit or hold sandbox lock
    const headMsg = execFileSync("git", ["log", "-1", "--pretty=%s"], { cwd: workDir, encoding: "utf8" }).trim();
    expect(headMsg).toBe("initial fixture");
    expect(fs.existsSync(path.join(workDir, ".perfgym", ".lock.d"))).toBe(false);
  });
});
