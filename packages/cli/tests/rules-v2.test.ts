import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { tmpdir } from "node:os";
import { formatRulesTrialMarkdown, runRulesAddCommand } from "../src/commands/rules.js";
import type { RulesTrialOutcome } from "../src/coordinator/rules.js";

const repoRoot = path.resolve(import.meta.dirname, "..", "..", "..");
const cliBin = path.join(repoRoot, "bin", "perfgym.js");
const PACK_REL = path.join("packages", "linter", "src", "defaults", "rules.yaml");
const FIXTURES_REL = path.join("packages", "linter", "tests", "fixtures");

function runCliProc(
  cwd: string,
  args: string[],
): { status: number; stdout: string; stderr: string } {
  const res = spawnSync("node", [cliBin, ...args], {
    cwd,
    encoding: "utf8",
    timeout: 120000,
    env: { ...process.env, NO_COLOR: "1" },
  });
  return { status: res.status ?? -1, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
}

function writeTsProject(project: string, source: string): void {
  fs.mkdirSync(path.join(project, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(project, "package.json"),
    JSON.stringify({ name: "rules-v2-fixture", version: "1.0.0", type: "module" }),
    "utf8",
  );
  fs.writeFileSync(
    path.join(project, "tsconfig.json"),
    JSON.stringify(
      { compilerOptions: { strict: true, noEmit: true, target: "ES2022", module: "ESNext", moduleResolution: "Bundler" }, include: ["src/**/*.ts"] },
      null,
      2,
    ),
    "utf8",
  );
  fs.writeFileSync(path.join(project, "src", "index.ts"), source, "utf8");
  execFileSync("git", ["init", "-q"], { cwd: project });
  execFileSync("git", ["config", "user.email", "test@perfgym.local"], { cwd: project });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: project });
  execFileSync("git", ["add", "-A"], { cwd: project });
  execFileSync("git", ["commit", "-q", "-m", "initial fixture"], { cwd: project });
}

describe("perfgym rules v2 E2E: type-aware tier (#138)", () => {
  let root: string;
  let checkout: string;
  let project: string;
  let packPath: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(tmpdir(), "perfgym-rules-v2-"));
    checkout = path.join(root, "checkout");
    project = path.join(checkout, "project");
    packPath = path.join(checkout, PACK_REL);
    fs.mkdirSync(path.dirname(packPath), { recursive: true });
    fs.copyFileSync(path.join(repoRoot, PACK_REL), packPath);
    fs.copyFileSync(path.join(repoRoot, "package.json"), path.join(checkout, "package.json"));
    fs.mkdirSync(path.join(checkout, FIXTURES_REL), { recursive: true });
    writeTsProject(
      project,
      [
        "interface User { id: string }",
        "export async function loadUser(id: string): Promise<User> { return { id }; }",
        "export function countUsers(): number { return 1; }",
        "export const loaded = loadUser('1');",
      ].join("\n") + "\n",
    );
    expect(runCliProc(project, ["init"]).status).toBe(0);
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("trials with the cost banner, refuses pack without a predicate and promotes with it", () => {
    const add = runCliProc(project, [
      "rules", "add",
      "--id", "promise-load",
      "--pattern", "loadUser($$$ARGS)",
      "--tier", "type-aware",
      "--message", "loadUser returns a Promise; await it",
      "--bad", "loadUser('x');",
      "--good", "countUsers();",
      "--yes", "--format", "json",
    ]);
    expect(add.status).toBe(0);
    const addDoc = JSON.parse(add.stdout) as { rule: { tier: string; provisional?: boolean; whenType?: string } };
    expect(addDoc.rule.tier).toBe("type-aware");
    expect(addDoc.rule.provisional).toBe(true);
    expect(addDoc.rule.whenType).toBeUndefined();

    // No predicate yet -> pack promotion stays refused, now pointing at --when-type.
    const refused = runCliProc(project, ["rules", "promote", "promise-load", "--to", "pack", "--format", "json"]);
    expect(refused.status).toBe(2);
    const refusedErr = JSON.parse(refused.stdout) as { error: { kind: string; message: string; details: { hint: string } } };
    expect(refusedErr.error.kind).toBe("RuleValidationError");
    expect(refusedErr.error.message).toContain("whenType");
    expect(refusedErr.error.details.hint).toContain("--when-type");

    const override = runCliProc(project, [
      "rules", "override", "promise-load", "--when-type", "returns Promise", "--yes", "--format", "json",
    ]);
    expect(override.status).toBe(0);
    expect(JSON.parse(override.stdout).changedKeys).toContain("when_type");

    const trial = runCliProc(project, ["rules", "trial", "promise-load", "--format", "json"]);
    expect(trial.status).toBe(0);
    const trialDoc = JSON.parse(trial.stdout) as RulesTrialOutcome & {
      typeAware: { predicate: string; checked: number; matched: number; costMs: number };
    };
    expect(trialDoc.typeAware.predicate).toBe("returns Promise");
    expect(trialDoc.typeAware.checked).toBeGreaterThan(0);
    expect(trialDoc.typeAware.matched).toBe(trialDoc.typeAware.checked);
    expect(trialDoc.typeAware.costMs).toBeGreaterThan(0);

    const banner = formatRulesTrialMarkdown(trialDoc);
    expect(banner).toContain("type-aware:");
    expect(banner).toContain("returns Promise");
    expect(banner).toContain("cost");

    const promoted = runCliProc(project, [
      "rules", "promote", "promise-load", "--to", "pack", "--yes", "--format", "json",
    ]);
    expect(promoted.status).toBe(0);
    expect(JSON.parse(promoted.stdout).status).toBe("promoted");
    expect(fs.readFileSync(packPath, "utf8")).toContain("when_type: returns Promise");
  }, 300_000);
});

describe("perfgym rules v2 E2E: autofix application (#138)", () => {
  let project: string;

  beforeEach(() => {
    project = fs.mkdtempSync(path.join(tmpdir(), "perfgym-rules-fix-"));
    writeTsProject(project, "legacyCall(1);\nlegacyCall(2);\n");
    expect(runCliProc(project, ["init"]).status).toBe(0);
    const add = runCliProc(project, [
      "rules", "add",
      "--id", "modernize-call",
      "--pattern", "legacyCall($A)",
      "--fix", "modernCall($A)",
      "--message", "Use modernCall",
      "--bad", "legacyCall(1);",
      "--good", "modernCall(1);",
      "--yes", "--format", "json",
    ]);
    expect(add.status).toBe(0);
    const broken = runCliProc(project, [
      "rules", "add",
      "--id", "stuck-call",
      "--pattern", "legacyCall($A)",
      "--fix", "legacyCall($A)",
      "--message", "Identity fix must be rejected",
      "--bad", "legacyCall(1);",
      "--good", "modernCall(1);",
      "--yes", "--format", "json",
    ]);
    expect(broken.status).toBe(0);
  });

  afterEach(() => {
    fs.rmSync(project, { recursive: true, force: true });
  });

  it("previews, applies, is idempotent on the second apply, and rejects a non-idempotent template", () => {
    const target = path.join(project, "src", "index.ts");
    const original = fs.readFileSync(target, "utf8");

    // Trial proves the good fix template and rejects the identity template.
    const goodTrial = runCliProc(project, ["rules", "trial", "modernize-call", "--format", "json"]);
    expect(goodTrial.status).toBe(0);
    const goodDoc = JSON.parse(goodTrial.stdout) as { fixCheck: { checked: number; passed: boolean } | null };
    expect(goodDoc.fixCheck?.passed).toBe(true);
    expect(goodDoc.fixCheck?.checked).toBeGreaterThan(0);

    const brokenTrial = runCliProc(project, ["rules", "trial", "stuck-call", "--format", "json"]);
    expect(brokenTrial.status).toBe(1);
    const brokenDoc = JSON.parse(brokenTrial.stdout) as {
      passed: boolean;
      fixCheck: { passed: boolean; failures: string[] } | null;
    };
    expect(brokenDoc.passed).toBe(false);
    expect(brokenDoc.fixCheck?.passed).toBe(false);
    expect(brokenDoc.fixCheck?.failures.join("\n")).toContain("re-lint");

    // Preview writes nothing.
    const preview = runCliProc(project, ["rules", "fix", "modernize-call", "--format", "json"]);
    expect(preview.status).toBe(0);
    const previewDoc = JSON.parse(preview.stdout) as { dryRun: boolean; fixedFiles: string[] };
    expect(previewDoc.dryRun).toBe(true);
    expect(previewDoc.fixedFiles).toContain("src/index.ts");
    expect(fs.readFileSync(target, "utf8")).toBe(original);

    // Apply rewrites the seeded fixture...
    const apply = runCliProc(project, ["rules", "fix", "modernize-call", "--apply", "--format", "json"]);
    expect(apply.status).toBe(0);
    const applied = fs.readFileSync(target, "utf8");
    expect(applied).toBe("modernCall(1);\nmodernCall(2);\n");

    // ...and a second apply is a no-op (idempotence on disk).
    const second = runCliProc(project, ["rules", "fix", "modernize-call", "--apply", "--format", "json"]);
    expect(second.status).toBe(0);
    const secondDoc = JSON.parse(second.stdout) as { files: Array<{ status: string; applied: number }> };
    expect(secondDoc.files.every((f) => f.status === "clean" && f.applied === 0)).toBe(true);
    expect(fs.readFileSync(target, "utf8")).toBe(applied);

    // A rejected template leaves the file byte-identical (rollback semantics).
    const seeded = "legacyCall(9);\n";
    fs.writeFileSync(target, seeded, "utf8");
    const rejected = runCliProc(project, ["rules", "fix", "stuck-call", "--apply", "--format", "json"]);
    expect(rejected.status).toBe(1);
    const rejectedDoc = JSON.parse(rejected.stdout) as { files: Array<{ status: string; reason?: string }> };
    expect(rejectedDoc.files[0]?.status).toBe("rejected");
    expect(rejectedDoc.files[0]?.reason).toContain("re-lint");
    expect(fs.readFileSync(target, "utf8")).toBe(seeded);
  }, 300_000);
});

describe("perfgym rules add --generate offline guard (#138)", () => {
  it("fails before any network call when no API key is configured", async () => {
    const originalEnv = { ...process.env };
    delete process.env.OPENAI_API_KEY;
    delete process.env.PERFGYM_API_KEY;
    const workDir = fs.mkdtempSync(path.join(tmpdir(), "perfgym-rules-generate-"));
    try {
      await expect(
        runRulesAddCommand({
          cwd: workDir,
          id: "generated-rule",
          message: "Generated",
          bad: "legacyCall(1);",
          generate: true,
          format: "json",
        }),
      ).rejects.toThrow(/Missing API key/);
    } finally {
      process.env = originalEnv;
      fs.rmSync(workDir, { recursive: true, force: true });
    }
  });
});
