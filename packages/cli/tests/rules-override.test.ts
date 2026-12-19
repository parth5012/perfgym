import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { tmpdir } from "node:os";
import { loadConfig, resolveConfigRules } from "../src/engine.js";
import { McpServerCoordinator } from "../src/coordinator/index.js";

const repoRoot = path.resolve(import.meta.dirname, "..", "..", "..");
const cliBin = path.join(repoRoot, "bin", "perfgym.js");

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

describe("perfgym rules override (#137)", () => {
  let workDir: string;
  let configPath: string;

  beforeEach(() => {
    workDir = fs.mkdtempSync(path.join(tmpdir(), "perfgym-rules-override-"));
    fs.mkdirSync(path.join(workDir, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(workDir, "package.json"),
      JSON.stringify({ name: "override-fixture", version: "1.0.0", type: "module" }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(workDir, "src", "index.ts"),
      "export const cast = (value: unknown) => value as any;\nexport const run = () => eval('1');\n",
      "utf8",
    );
    configPath = path.join(workDir, ".perfgym.yaml");
    expect(runCliProc(workDir, ["init"]).status).toBe(0);
  });

  afterEach(() => {
    fs.rmSync(workDir, { recursive: true, force: true });
  });

  it("writes one override entry and keeps every preset disqualifier in lint, step, and run config loading", async () => {
    const originalYaml = fs.readFileSync(configPath, "utf8");

    // preview writes nothing
    const preview = runCliProc(workDir, [
      "rules",
      "override",
      "no-any-cast",
      "--penalty",
      "99",
      "--format",
      "json",
    ]);
    expect(preview.status).toBe(0);
    const previewDoc = JSON.parse(preview.stdout) as {
      status: string;
      configDiff: string;
      previousRule: { action: string; severityFloor?: string };
      effectiveRule: { action: string; penalty: number };
    };
    expect(previewDoc.status).toBe("preview");
    expect(previewDoc.configDiff).toContain("+  - id: no-any-cast");
    expect(previewDoc.configDiff).toContain("+    penalty: 99");
    expect(previewDoc.previousRule.action).toBe("disqualify");
    expect(previewDoc.effectiveRule.action).toBe("disqualify");
    expect(fs.readFileSync(configPath, "utf8")).toBe(originalYaml);

    const apply = runCliProc(workDir, [
      "rules",
      "override",
      "no-any-cast",
      "--penalty",
      "99",
      "--yes",
      "--format",
      "json",
    ]);
    expect(apply.status).toBe(0);
    const applyDoc = JSON.parse(apply.stdout) as { status: string; created: boolean };
    expect(applyDoc.status).toBe("updated");
    expect(applyDoc.created).toBe(true);

    const yamlAfter = fs.readFileSync(configPath, "utf8");
    expect(yamlAfter).toContain("- id: no-any-cast");
    expect(yamlAfter).toContain("penalty: 99");
    // a partial override, not a duplicated preset rule
    expect(yamlAfter).not.toContain("pattern: $_ as any");
    expect(yamlAfter).not.toContain("action: disqualify");

    // The shared config-loading path of lint, step and run keeps the preset
    // disqualifier, severity floor and language while applying the penalty.
    const rule = resolveConfigRules(loadConfig(workDir)).find((r) => r.id === "no-any-cast");
    expect(rule).toBeDefined();
    expect(rule?.action).toBe("disqualify");
    expect(rule?.severity).toBe("error");
    expect(rule?.severityFloor).toBe("error");
    expect(rule?.language).toBe("typescript");
    expect(rule?.pattern).toBe("$_ as any");
    expect(rule?.penalty).toBe(99);

    // lint path: the disqualifying violation is still reported, with the new penalty
    const lint = runCliProc(workDir, ["lint", "--files", "src/index.ts", "--format", "json"]);
    const lintDoc = JSON.parse(lint.stdout) as {
      matches: Array<{ ruleId: string; action?: string; penalty: number }>;
    };
    const anyCast = lintDoc.matches.filter((m) => m.ruleId === "no-any-cast");
    expect(anyCast.length).toBeGreaterThan(0);
    expect(anyCast.some((m) => m.action === "disqualify")).toBe(true);
    expect(anyCast.some((m) => m.penalty === 99)).toBe(true);
    // the other preset disqualifier is untouched
    expect(lintDoc.matches.some((m) => m.ruleId === "no-dynamic-eval" && m.action === "disqualify")).toBe(true);

    // The coordinator is the lint stage shared by step and run: it must see
    // the same merged rule (disqualifier kept, penalty applied).
    const coordinator = new McpServerCoordinator({ rootDir: workDir });
    const coordinatorLint = await coordinator.handleLint({ files: ["src/index.ts"] });
    const coordinatorAnyCast = coordinatorLint.violations.filter((v) => v.ruleId === "no-any-cast");
    expect(coordinatorAnyCast.some((v) => v.action === "disqualify" && v.penalty === 99)).toBe(true);
    expect(coordinatorLint.disqualified).toBe(true);

    // second override updates the same entry instead of appending a duplicate
    const second = runCliProc(workDir, [
      "rules",
      "override",
      "no-any-cast",
      "--penalty",
      "120",
      "--yes",
      "--format",
      "json",
    ]);
    expect(second.status).toBe(0);
    expect((JSON.parse(second.stdout) as { created: boolean }).created).toBe(false);
    const yamlSecond = fs.readFileSync(configPath, "utf8");
    expect(yamlSecond.match(/- id: no-any-cast/g)).toHaveLength(1);
    expect(yamlSecond).toContain("penalty: 120");
    expect(resolveConfigRules(loadConfig(workDir)).find((r) => r.id === "no-any-cast")?.action).toBe(
      "disqualify",
    );

    // the severity floor still refuses to be lowered
    const lowered = runCliProc(workDir, [
      "rules",
      "override",
      "no-any-cast",
      "--severity",
      "warning",
      "--yes",
      "--format",
      "json",
    ]);
    expect(lowered.status).toBe(2);
    expect(fs.readFileSync(configPath, "utf8")).toBe(yamlSecond);
  });

  it("requires at least one field and an existing rule id", () => {
    const empty = runCliProc(workDir, ["rules", "override", "no-any-cast", "--format", "json"]);
    expect(empty.status).toBe(2);
    expect(JSON.parse(empty.stdout).error.kind).toBe("RuleValidationError");

    const unknown = runCliProc(workDir, [
      "rules",
      "override",
      "does-not-exist",
      "--penalty",
      "1",
      "--format",
      "json",
    ]);
    expect(unknown.status).toBe(2);
    expect(JSON.parse(unknown.stdout).error.kind).toBe("RuleValidationError");
  });
});
