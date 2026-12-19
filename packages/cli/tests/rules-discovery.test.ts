import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { tmpdir } from "node:os";
import { formatRulesListMarkdown } from "../src/commands/rules.js";

const repoRoot = path.resolve(import.meta.dirname, "..", "..", "..");
const cliBin = path.join(repoRoot, "bin", "perfgym.js");
const PRESET = "perfgym:typescript-perf";

interface RuleListDoc {
  total: number;
  initialized: boolean;
  rules: Array<{
    id: string;
    source: "preset" | "override" | "local";
    preset?: string;
    severity: string;
    penalty: number;
    message: string;
    pattern: string;
  }>;
}

function runCliProc(
  cwd: string,
  args: string[],
): { status: number; stdout: string; stderr: string } {
  const res = spawnSync("node", [cliBin, ...args], {
    cwd,
    encoding: "utf8",
    timeout: 60000,
    env: { ...process.env, NO_COLOR: "1" },
  });
  return {
    status: res.status ?? -1,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
  };
}

function runJson<T = Record<string, unknown>>(
  cwd: string,
  args: string[],
): { status: number; doc: T } {
  const res = runCliProc(cwd, [...args, "--format", "json"]);
  expect(res.stderr).toBe("");
  return { status: res.status, doc: JSON.parse(res.stdout) as T };
}

function writeConfig(workDir: string, rulesBlock: string): void {
  fs.writeFileSync(
    path.join(workDir, ".perfgym.yaml"),
    [
      'version: "1.0"',
      "target:",
      '  name: "discovery"',
      '  language: "typescript"',
      '  files: ["src/**/*.ts"]',
      "invariants:",
      '  command: "node -e \\"process.exit(0)\\""',
      "metrics: []",
      `extends: ["${PRESET}"]`,
      rulesBlock,
      "",
    ].join("\n"),
    "utf8",
  );
}

describe("CLI perfgym rules discovery view (#134)", () => {
  let workDir: string;

  beforeEach(() => {
    workDir = fs.mkdtempSync(path.join(tmpdir(), "perfgym-rules-discovery-"));
    fs.mkdirSync(path.join(workDir, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(workDir, "package.json"),
      JSON.stringify({ name: "rules-discovery", version: "1.0.0", type: "module" }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(workDir, "src", "snippet.ts"),
      "for (const row of rows) { await handle(row); }\n",
      "utf8",
    );
  });

  afterEach(() => {
    fs.rmSync(workDir, { recursive: true, force: true });
  });

  it("lists preset rules pre-init with preset filter and structured errors", () => {
    const list = runJson<RuleListDoc>(workDir, ["rules", "list"]);
    expect(list.status).toBe(0);
    expect(list.doc.initialized).toBe(false);
    expect(list.doc.total).toBeGreaterThan(0);
    const awaitRule = list.doc.rules.find((r) => r.id === "no-await-in-loops");
    expect(awaitRule?.source).toBe("preset");
    expect(awaitRule?.preset).toBe(PRESET);
    for (const rule of list.doc.rules) {
      expect(rule.id).toBeTruthy();
      expect(rule.severity).toBeTruthy();
      expect(typeof rule.penalty).toBe("number");
      expect(rule.message).toBeTruthy();
    }

    const markdown = formatRulesListMarkdown({
      total: 1,
      initialized: false,
      rules: [
        {
          id: "no-await-in-loops",
          source: "preset",
          preset: PRESET,
          severity: "error",
          penalty: 50,
          action: "penalize",
          pattern: "for (const $VAR of $ARR) { await $FUNC($$$ARGS); }",
          message: "Avoid serial awaits inside loops",
        },
      ],
    });
    expect(markdown).toContain("| id | source | severity | penalty | message |");
    expect(markdown).toContain("pre-init preset preview");

    const byPreset = runJson<RuleListDoc>(workDir, ["rules", "list", "--preset", PRESET]);
    expect(byPreset.status).toBe(0);
    expect(byPreset.doc.total).toBe(list.doc.total);

    const badPreset = runJson<{ error: { kind: string; details: { hint: string } } }>(
      workDir,
      ["rules", "list", "--preset", "not-a-preset"],
    );
    expect(badPreset.status).toBe(2);
    expect(badPreset.doc.error.kind).toBe("RuleValidationError");
    expect(badPreset.doc.error.details.hint).toContain(PRESET);
  });

  it("badges example matches and shows a rule pre-init", () => {
    const search = runJson<{
      matches: Array<{ id: string; matchesExample: boolean; exampleLines: number[] }>;
    }>(workDir, ["rules", "search", "--example", "src/snippet.ts"]);
    expect(search.status).toBe(0);
    expect(search.doc.matches[0]?.id).toBe("no-await-in-loops");
    expect(search.doc.matches[0]?.matchesExample).toBe(true);
    expect(search.doc.matches[0]?.exampleLines).toEqual([1]);

    const show = runJson<{ rule: { id: string; source: string }; fixtures: { files: unknown[] } }>(
      workDir,
      ["rules", "show", "no-await-in-loops"],
    );
    expect(show.status).toBe(0);
    expect(show.doc.rule.source).toBe("preset");
    expect(show.doc.fixtures.files).toEqual([]);

    const missing = runJson<{ error: { kind: string; details: { hint: string } } }>(
      workDir,
      ["rules", "show", "not-a-rule"],
    );
    expect(missing.status).toBe(2);
    expect(missing.doc.error.kind).toBe("RuleValidationError");
    expect(missing.doc.error.details.hint).toBeTruthy();

    const emptySearch = runJson<{ error: { details: { field: string; hint: string } } }>(
      workDir,
      ["rules", "search"],
    );
    expect(emptySearch.status).toBe(2);
    expect(emptySearch.doc.error.details.field).toBe("query");
    expect(emptySearch.doc.error.details.hint).toContain("--example");
  });

  it("marks local overrides, keeps merged preset provenance, and filters by source", () => {
    writeConfig(
      workDir,
      [
        "rules:",
        "  - id: no-await-in-loops",
        "    severity: warning",
        "    penalty: 7",
        '    message: "Local override message"',
        "  - id: no-console-debug",
        '    message: "Avoid console.debug in shipped code"',
        "    severity: warning",
        "    penalty: 12",
        '    pattern: "console.debug($$$)"',
      ].join("\n"),
    );

    const list = runJson<RuleListDoc>(workDir, ["rules", "list"]);
    expect(list.status).toBe(0);
    expect(list.doc.initialized).toBe(true);
    const overridden = list.doc.rules.find((r) => r.id === "no-await-in-loops");
    expect(overridden?.source).toBe("override");
    expect(overridden?.preset).toBe(PRESET);
    expect(overridden?.severity).toBe("warning");
    expect(overridden?.penalty).toBe(7);
    expect(overridden?.message).toBe("Local override message");
    expect(overridden?.pattern).toContain("for (const $VAR of $ARR)");
    const local = list.doc.rules.find((r) => r.id === "no-console-debug");
    expect(local?.source).toBe("local");
    expect(local?.preset).toBeUndefined();

    const overridesOnly = runJson<RuleListDoc>(workDir, ["rules", "list", "--source", "override"]);
    expect(overridesOnly.doc.rules.map((r) => r.id)).toEqual(["no-await-in-loops"]);

    const localOnly = runJson<RuleListDoc>(workDir, ["rules", "list", "--source", "local"]);
    expect(localOnly.doc.rules.map((r) => r.id)).toEqual(["no-console-debug"]);

    const search = runJson<{ matches: Array<{ id: string }> }>(workDir, [
      "rules",
      "search",
      "override",
    ]);
    expect(search.doc.matches[0]?.id).toBe("no-await-in-loops");
  });
});
