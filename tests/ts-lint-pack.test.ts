import { describe, it, expect } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { parse as parseYaml, parseAllDocuments } from "yaml";
import {
  AstLinterEngine,
  TYPESCRIPT_LINT_PRESET,
  getBuiltinPresetNames,
  resolveRules,
  type PresetDefinition,
} from "../packages/linter/src/index.js";
import { runLintCommand } from "../packages/cli/src/commands/lifecycle.js";

const repoRoot = path.resolve(import.meta.dirname, "..");
const packDir = path.join(repoRoot, "packages/lint-packs/typescript");
const require = createRequire(import.meta.url);

function hasAstGrep(): boolean {
  const res = spawnSync("ast-grep", ["--version"], { encoding: "utf8", timeout: 5000 });
  return res.status === 0;
}

describe("TS lint pack (perfgym:typescript-lint)", () => {
  const astGrepAvailable = hasAstGrep();
  it("keeps manifest, rule YAMLs, preset YAML, and README rule IDs in sync", () => {
    const manifest = JSON.parse(readFileSync(path.join(packDir, "manifest.json"), "utf8")) as {
      id: string;
      rules: Array<{ id: string; file: string }>;
    };
    const presetRaw = parseYaml(readFileSync(path.join(packDir, "preset.yaml"), "utf8")) as {
      preset: string;
      extends: string[];
      rules: Array<{ id: string }>;
    };
    const readme = readFileSync(path.join(packDir, "README.md"), "utf8");

    expect(manifest.id).toBe("perfgym:typescript-lint");
    expect(presetRaw.preset).toBe("perfgym:typescript-lint");
    expect(presetRaw.extends).toContain("perfgym:typescript-perf");

    const manifestIds = manifest.rules.map((r) => r.id).sort();
    const presetIds = presetRaw.rules.map((r) => r.id).sort();
    expect(presetIds).toEqual(manifestIds);

    for (const entry of manifest.rules) {
      const rulePath = path.join(packDir, entry.file);
      expect(existsSync(rulePath)).toBe(true);
      const docs = parseAllDocuments(readFileSync(rulePath, "utf8")).map(
        (d) => d.toJS() as { id: string },
      );
      expect(docs.length).toBeGreaterThanOrEqual(1);
      expect(docs[0]?.id).toBe(entry.id);
      expect(readme).toContain(entry.id);
    }
  });

  it("registers perfgym:typescript-lint as a built-in preset usable without passing presets", () => {
    expect(getBuiltinPresetNames()).toContain(TYPESCRIPT_LINT_PRESET);
    const resolved = resolveRules({ extends: [TYPESCRIPT_LINT_PRESET] });
    const ids = resolved.map((r) => r.id);
    expect(ids).toContain("no-any-cast");
    expect(ids).toContain("no-await-in-loops");
    expect(ids).toContain("ts-single-owner");
    expect(ids).toContain("ts-env-read");
    expect(ids).toContain("ts-hooks-in-callback");
    expect(ids).toContain("ts-empty-catch");
    expect(ids).toContain("ts-raw-fetch");
  });

  it("runLintCommand enforces perfgym:typescript-lint rules when extended from .perfgym.yaml", async () => {
    const tmpDir = mkdtempSync(path.join(tmpdir(), "perfgym-ts-preset-lint-"));
    try {
      writeFileSync(
        path.join(tmpDir, ".perfgym.yaml"),
        [
          'version: "1.0"',
          "target:",
          '  name: "ts-preset-e2e"',
          '  language: "typescript"',
          '  files: ["src/**/*.ts"]',
          "invariants:",
          '  command: "node -e \'process.exit(0)\'"',
          "extends:",
          '  - "perfgym:typescript-lint"',
          "metrics:",
          '  - name: "latency"',
          '    command: "node -e \'console.log(1)\'"',
          '    goal: "minimize"',
          "    weight: 1",
          "",
        ].join("\n"),
        "utf8",
      );
      const targetFile = path.join(tmpDir, "bad.ts");
      writeFileSync(targetFile, "export let x = 1;\n", "utf8");

      const res = await runLintCommand({ cwd: tmpDir, files: ["bad.ts"], format: "json" });
      expect(res.exitCode).toBe(1);
      const report = JSON.parse(res.text) as {
        passed: boolean;
        matches: Array<{ ruleId: string; line: number }>;
      };
      expect(report.passed).toBe(false);
      expect(report.matches.some((m) => m.ruleId === "ts-single-owner" && m.line === 1)).toBe(true);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("composes perfgym:typescript-lint on top of perfgym:typescript-perf via resolveRules", () => {
    const presetRaw = parseYaml(readFileSync(path.join(packDir, "preset.yaml"), "utf8")) as PresetDefinition;
    const resolved = resolveRules({
      extends: ["perfgym:typescript-lint"],
      presets: { "perfgym:typescript-lint": presetRaw },
    });
    const ids = resolved.map((r) => r.id);
    expect(ids).toContain("no-any-cast");
    expect(ids).toContain("no-await-in-loops");
    expect(ids).toContain("ts-single-owner");
    expect(ids).toContain("ts-env-read");
    expect(ids).toContain("ts-hooks-in-callback");
    expect(ids).toContain("ts-empty-catch");
    expect(ids).toContain("ts-raw-fetch");
  });

  it.skipIf(!astGrepAvailable)("ast-grep scan passes clean on good samples and catches all 5 rule IDs on bad samples", () => {
    const sgConfig = path.join(packDir, "sgconfig.yml");
    const goodOut = execFileSync(
      "ast-grep",
      ["scan", "--config", sgConfig, "--json", path.join(packDir, "samples/good")],
      { encoding: "utf8", timeout: 15000 },
    );
    const goodMatches = JSON.parse(goodOut) as Array<{ ruleId: string }>;
    expect(goodMatches).toEqual([]);

    const badScan = spawnSync(
      "ast-grep",
      ["scan", "--config", sgConfig, "--json", path.join(packDir, "samples/bad")],
      { encoding: "utf8", timeout: 15000 },
    );
    const badMatches = JSON.parse(badScan.stdout) as Array<{ ruleId: string }>;
    const foundIds = new Set(badMatches.map((m) => m.ruleId));
    expect(foundIds).toEqual(
      new Set(["ts-single-owner", "ts-env-read", "ts-hooks-in-callback", "ts-empty-catch", "ts-raw-fetch"]),
    );
  });

  it("ESLint flat-config template lints good samples cleanly and flags bad TS code", () => {
    const eslintBin = path.join(repoRoot, "node_modules/.bin/eslint");
    const eslintConfig = path.join(packDir, "eslint.config.mjs");

    const goodRun = spawnSync(eslintBin, ["-c", eslintConfig, path.join(packDir, "samples/good")], {
      encoding: "utf8",
      timeout: 15000,
    });
    expect(goodRun.status).toBe(0);

    const tmpDir = mkdtempSync(path.join(tmpdir(), "perfgym-ts-eslint-"));
    try {
      symlinkSync(path.join(repoRoot, "node_modules"), path.join(tmpDir, "node_modules"), "dir");
      const tmpConfig = path.join(tmpDir, "eslint.config.mjs");
      writeFileSync(tmpConfig, readFileSync(eslintConfig, "utf8"));
      writeFileSync(
        path.join(tmpDir, "bad.ts"),
        "export const x: any = eval('1');\ntry { console.log(x); } catch {}\n",
      );
      const badRun = spawnSync(eslintBin, ["--no-config-lookup", "-c", tmpConfig, "--format", "json", "bad.ts"], {
        cwd: tmpDir,
        encoding: "utf8",
        timeout: 15000,
      });
      expect(badRun.status).toBe(1);
      const report = JSON.parse(badRun.stdout) as Array<{ messages: Array<{ ruleId: string }> }>;
      const ruleIds = new Set(report[0]?.messages.map((m) => m.ruleId) ?? []);
      expect(ruleIds.has("@typescript-eslint/no-explicit-any")).toBe(true);
      expect(ruleIds.has("no-eval")).toBe(true);
      expect(ruleIds.has("no-empty")).toBe(true);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("dependency-cruiser base config defines layered boundary rules", () => {
    const config = require(path.join(packDir, ".dependency-cruiser.cjs")) as {
      forbidden: Array<{ name: string; severity: string; from: Record<string, unknown>; to: Record<string, unknown> }>;
      options: Record<string, unknown>;
    };
    const ruleNames = config.forbidden.map((r) => r.name);
    expect(ruleNames).toContain("no-circular");
    expect(ruleNames).toContain("domain-no-infra-or-ui");
    expect(ruleNames).toContain("shared-no-upper-layers");
    expect(config.options).toBeTruthy();
  });

  it("AstLinterEngine scans good and bad TS samples using preset.yaml rules", async () => {
    const presetRaw = parseYaml(readFileSync(path.join(packDir, "preset.yaml"), "utf8")) as PresetDefinition;
    const resolved = resolveRules({
      extends: ["perfgym:typescript-lint"],
      presets: { "perfgym:typescript-lint": presetRaw },
    });
    const engine = new AstLinterEngine(resolved);
    const goodScan = await engine.scan([path.join(packDir, "samples/good/domain/order.ts")]);
    expect(goodScan.passed).toBe(true);
    expect(goodScan.violations).toEqual([]);

    const badScan = await engine.scan([path.join(packDir, "samples/bad/bad-violations.ts")]);
    const hitIds = new Set(badScan.violations.map((v) => v.ruleId));
    expect(hitIds.has("ts-single-owner")).toBe(true);
    expect(hitIds.has("ts-env-read")).toBe(true);
    expect(hitIds.has("ts-empty-catch")).toBe(true);
    expect(hitIds.has("ts-raw-fetch")).toBe(true);
  });
});
