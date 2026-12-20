import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { tmpdir } from "node:os";
import { parseAndMatchSpec, parseRules } from "../../linter/src/index.js";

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
    timeout: 30000,
    env: { ...process.env, NO_COLOR: "1" },
  });
  return { status: res.status ?? -1, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
}

describe("perfgym rules promote --to pack (#137)", () => {
  let root: string;
  let checkout: string;
  let project: string;
  let packPath: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(tmpdir(), "perfgym-pack-promote-"));
    checkout = path.join(root, "checkout");
    project = path.join(checkout, "project");
    packPath = path.join(checkout, PACK_REL);
    fs.mkdirSync(path.dirname(packPath), { recursive: true });
    fs.copyFileSync(path.join(repoRoot, PACK_REL), packPath);
    fs.copyFileSync(path.join(repoRoot, "package.json"), path.join(checkout, "package.json"));
    fs.mkdirSync(path.join(checkout, FIXTURES_REL), { recursive: true });
    fs.mkdirSync(path.join(project, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(project, "package.json"),
      JSON.stringify({ name: "pack-promote-fixture", version: "1.0.0", type: "module" }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(project, "src", "index.ts"),
      [
        "export async function run(users: string[]) {",
        "  for (const user of users) { await load(user); }",
        "  await Promise.all(users.map((user) => load(user)));",
        "}",
        "async function load(user: string) { return user; }",
      ].join("\n") + "\n",
      "utf8",
    );
    execFileSync("git", ["init", "-q"], { cwd: project });
    execFileSync("git", ["config", "user.email", "test@perfgym.local"], { cwd: project });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: project });
    execFileSync("git", ["add", "-A"], { cwd: project });
    execFileSync("git", ["commit", "-q", "-m", "initial fixture"], { cwd: project });
    expect(runCliProc(project, ["init"]).status).toBe(0);
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  const addStructuralRule = (id = "no-serial-await-in-loop"): void => {
    const res = runCliProc(project, [
      "rules",
      "add",
      "--id",
      id,
      "--pattern",
      "await $F($$$ARGS)",
      "--inside",
      "for_statement",
      "for_in_statement",
      "--tier",
      "structural",
      "--message",
      "Do not await one by one in a loop; use Promise.all",
      "--bad",
      "for (const user of users) { await load(user); }",
      "--good",
      "await Promise.all(users.map((user) => load(user)));",
      "--yes",
      "--format",
      "json",
    ]);
    expect(res.status).toBe(0);
  };

  it("trials and promotes a structural rule, moving fixtures and generating a runnable vitest stub", () => {
    addStructuralRule();

    // trial: the loop await is new, the Promise.all await is not flagged
    const trial = runCliProc(project, ["rules", "trial", "no-serial-await-in-loop", "--format", "json"]);
    expect(trial.status).toBe(0);
    const trialDoc = JSON.parse(trial.stdout) as {
      newViolations: Array<{ ruleId: string; line: number }>;
      corpusSummary: { passed: boolean } | null;
    };
    expect(trialDoc.corpusSummary?.passed).toBe(true);
    expect(trialDoc.newViolations.filter((v) => v.ruleId === "no-serial-await-in-loop")).toHaveLength(1);

    // preview writes nothing
    const originalPack = fs.readFileSync(packPath, "utf8");
    const preview = runCliProc(project, [
      "rules",
      "promote",
      "no-serial-await-in-loop",
      "--to",
      "pack",
      "--format",
      "json",
    ]);
    expect(preview.status).toBe(0);
    const previewDoc = JSON.parse(preview.stdout) as {
      status: string;
      configDiff: string;
      bump: { level: string };
    };
    expect(previewDoc.status).toBe("preview");
    expect(previewDoc.configDiff).toContain("+  - id: no-serial-await-in-loop");
    expect(previewDoc.bump.level).toBe("minor");
    expect(fs.readFileSync(packPath, "utf8")).toBe(originalPack);

    const apply = runCliProc(project, [
      "rules",
      "promote",
      "no-serial-await-in-loop",
      "--to",
      "pack",
      "--yes",
      "--format",
      "json",
    ]);
    expect(apply.status).toBe(0);
    const applyDoc = JSON.parse(apply.stdout) as {
      status: string;
      testStubPath: string;
      nextSteps: string[];
      message: string;
    };
    expect(applyDoc.status).toBe("promoted");
    expect(applyDoc.message).toContain("Nothing was committed");
    expect(applyDoc.nextSteps.join("\n")).toContain("git -C");

    // the pack catalog now carries the structural rule under the commented section
    const packText = fs.readFileSync(packPath, "utf8");
    expect(packText).toContain("# --- Promoted project rules");
    const packRules = parseRules(packText);
    const packRule = packRules.find((r) => r.id === "no-serial-await-in-loop");
    expect(packRule).toBeDefined();
    expect(packRule?.inside).toEqual(["for_statement", "for_in_statement"]);
    expect(packRule?.tier).toBe("structural");

    // fixtures moved, not copied
    const fixturesDir = path.join(checkout, FIXTURES_REL, "no-serial-await-in-loop");
    expect(fs.existsSync(path.join(fixturesDir, "bad.ts"))).toBe(true);
    expect(fs.existsSync(path.join(fixturesDir, "good.ts"))).toBe(true);
    expect(fs.existsSync(path.join(project, ".perfgym-rules", "no-serial-await-in-loop"))).toBe(false);

    // the generated stub is real: same expectations as the promoted rule
    const stub = fs.readFileSync(path.join(fixturesDir, "rule.test.ts"), "utf8");
    expect(stub).toContain('const RULE_ID = "no-serial-await-in-loop"');
    expect(stub).toContain("parseAndMatchSpec");
    const bad = parseAndMatchSpec(
      packRule!,
      fs.readFileSync(path.join(fixturesDir, "bad.ts"), "utf8"),
      "typescript",
    );
    const good = parseAndMatchSpec(
      packRule!,
      fs.readFileSync(path.join(fixturesDir, "good.ts"), "utf8"),
      "typescript",
    );
    expect(bad.matches.length).toBeGreaterThan(0);
    expect(good.matches).toHaveLength(0);

    // never auto-commits and never bumps package.json
    const headMsg = execFileSync("git", ["log", "-1", "--pretty=%s"], {
      cwd: project,
      encoding: "utf8",
    }).trim();
    expect(headMsg).toBe("initial fixture");
    expect(fs.readFileSync(path.join(checkout, "package.json"), "utf8")).toBe(
      fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"),
    );
  });

  it("refuses a type-aware rule without a predicate, then accepts it once whenType exists", () => {
    const add = runCliProc(project, [
      "rules",
      "add",
      "--id",
      "typed-await",
      "--pattern",
      "await $F($$$ARGS)",
      "--tier",
      "type-aware",
      "--message",
      "Needs types",
      "--bad",
      "await load('x');",
      "--yes",
      "--format",
      "json",
    ]);
    expect(add.status).toBe(0);

    const res = runCliProc(project, ["rules", "promote", "typed-await", "--to", "pack", "--format", "json"]);
    expect(res.status).toBe(2);
    const err = JSON.parse(res.stdout) as { error: { kind: string; message: string; details: { hint: string } } };
    expect(err.error.kind).toBe("RuleValidationError");
    expect(err.error.message).toContain("whenType");
    expect(err.error.details.hint).toContain("--when-type");

    const override = runCliProc(project, [
      "rules", "override", "typed-await", "--when-type", "returns Promise", "--yes", "--format", "json",
    ]);
    expect(override.status).toBe(0);

    const promoted = runCliProc(project, [
      "rules", "promote", "typed-await", "--to", "pack", "--yes", "--format", "json",
    ]);
    expect(promoted.status).toBe(0);
    const promotedDoc = JSON.parse(promoted.stdout) as { status: string };
    expect(promotedDoc.status).toBe("promoted");
    const packText = fs.readFileSync(packPath, "utf8");
    expect(packText).toContain("id: typed-await");
    expect(packText).toContain("when_type: returns Promise");
  });

  it("refuses a duplicate pack id with a side-by-side conflict", () => {
    const override = runCliProc(project, [
      "rules",
      "override",
      "no-await-in-loops",
      "--message",
      "Project-specific message",
      "--yes",
      "--format",
      "json",
    ]);
    expect(override.status).toBe(0);

    const res = runCliProc(project, ["rules", "promote", "no-await-in-loops", "--to", "pack", "--format", "json"]);
    expect(res.status).toBe(2);
    const err = JSON.parse(res.stdout) as { error: { kind: string; message: string } };
    expect(err.error.kind).toBe("RuleValidationError");
    expect(err.error.message).toContain("already exists in the built-in pack");
    expect(err.error.message).toContain("project");
    expect(err.error.message).toContain("pack");
    expect(err.error.message).toContain("Project-specific message");
    expect(err.error.message).toContain("Avoid serial awaits inside loops");
  });
});
