import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { tmpdir } from "node:os";
import { ConfigError, InMemorySandboxDriver, type PerfGymConfig } from "../packages/core/src/index.js";
import {
  DEFAULT_PRESET,
  DEFAULT_RULES,
  resolveRules,
  type PresetDefinition,
} from "../packages/linter/src/index.js";
import { generateStarterConfig, loadConfig, resolveConfigRules } from "../packages/cli/src/engine.js";
import { McpServerCoordinator } from "../packages/cli/src/coordinator/index.js";
import { runLintCommand } from "../packages/cli/src/commands/lifecycle.js";
import { runComponentCommand } from "../packages/cli/src/commands/component.js";
import { runWatchCommand } from "../packages/cli/src/commands/watch.js";
import { AstLinterEngine } from "../packages/linter/src/index.js";

describe("Preset composition semantics (Tickets #111 / #115)", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(tmpdir(), "perfgym-preset-test-"));
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("uses champion defaults as implicit base when extends is omitted and supports extends: [] opt-out", () => {
    const implicit = resolveRules({
      language: "typescript",
      rules: [
        {
          id: "no-console-log",
          message: "Avoid console.log",
          severity: "warning",
          penalty: 10,
          pattern: "console.log($$$)",
        },
      ],
    });

    expect(implicit.some((r) => r.id === "no-ts-ignore")).toBe(true);
    expect(implicit.some((r) => r.id === "no-await-in-loops")).toBe(true);
    expect(implicit.some((r) => r.id === "no-console-log")).toBe(true);
    expect(implicit.length).toBe(DEFAULT_RULES.length + 1);

    const optedOut = resolveRules({
      language: "typescript",
      extends: [],
      rules: [
        {
          id: "only-custom",
          message: "Custom only",
          severity: "warning",
          penalty: 5,
          pattern: "debugger",
        },
      ],
    });
    expect(optedOut.map((r) => r.id)).toEqual(["only-custom"]);
  });

  it("generateStarterConfig emits an extendable preset reference for TypeScript", () => {
    const tsStarter = generateStarterConfig("typescript");
    expect(tsStarter.extends).toEqual([DEFAULT_PRESET]);
    expect(tsStarter.rules).toBeUndefined();

    const resolved = resolveConfigRules(tsStarter);
    expect(resolved.map((r) => r.id)).toEqual(DEFAULT_RULES.map((r) => r.id));
  });

  it("resolves transitive extends left-to-right and merges by rule id preserving first-appearance order", () => {
    const presets: Record<string, PresetDefinition> = {
      "test:base": {
        rules: [
          { id: "r1", message: "base r1", severity: "warning", penalty: 10, pattern: "foo()" },
          { id: "r2", message: "base r2", severity: "warning", penalty: 20, pattern: "bar()" },
        ],
      },
      "test:overlay": {
        extends: "test:base",
        rules: [
          { id: "r2", penalty: 35 },
          { id: "r3", message: "overlay r3", severity: "error", penalty: 40, pattern: "baz()" },
        ],
      },
      "test:addon": {
        rules: [
          { id: "r1", message: "addon r1", severity: "error", penalty: 50 },
          { id: "r4", message: "addon r4", severity: "warning", penalty: 15, pattern: "qux()" },
        ],
      },
    };

    const resolved = resolveRules({
      extends: ["test:overlay", "test:addon"],
      rules: [{ id: "r3", penalty: 60 }],
      presets,
    });

    expect(resolved.map((r) => r.id)).toEqual(["r1", "r2", "r3", "r4"]);
    expect(resolved[0]).toMatchObject({ id: "r1", message: "addon r1", severity: "error", penalty: 50, pattern: "foo()" });
    expect(resolved[1]).toMatchObject({ id: "r2", message: "base r2", severity: "warning", penalty: 35, pattern: "bar()" });
    expect(resolved[2]).toMatchObject({ id: "r3", penalty: 60, pattern: "baz()" });
    expect(resolved[3]).toMatchObject({ id: "r4", penalty: 15, pattern: "qux()" });
  });

  it("supports partial overrides, disabling unfloored rules, and adding new custom rules", () => {
    const resolved = resolveRules({
      extends: [DEFAULT_PRESET],
      rules: [
        { id: "no-unindexed-filter", penalty: 15 },
        { id: "no-sync-methods", enabled: false },
        {
          id: "no-console-log",
          message: "Remove console.log",
          severity: "warning",
          penalty: 10,
          action: "penalize",
          pattern: "console.log($$$)",
        },
      ],
    });

    expect(resolved.find((r) => r.id === "no-unindexed-filter")).toMatchObject({
      penalty: 15,
      pattern: "$COLL.find().filter($FN)",
      severity: "warning",
    });
    expect(resolved.some((r) => r.id === "no-sync-methods")).toBe(false);
    expect(resolved.find((r) => r.id === "no-console-log")).toMatchObject({
      severity: "warning",
      penalty: 10,
    });
  });

  it("enforces monotonic severity floors and blocks disabling or weakening floored rules", () => {
    const presets: Record<string, PresetDefinition> = {
      "test:py-base": {
        rules: [
          {
            id: "py-no-eval",
            message: "Dynamic eval forbidden",
            severity: "error",
            severityFloor: "error",
            penalty: 0,
            action: "disqualify",
            language: "python",
            pattern: "eval($$$)",
          },
        ],
      },
      "test:py-perf": {
        extends: ["test:py-base"],
        rules: [
          {
            id: "py-no-requests-in-loop",
            message: "Avoid synchronous requests inside loops",
            severity: "error",
            severityFloor: "warning",
            penalty: 50,
            action: "penalize",
            language: "python",
            pattern: "requests.$METHOD($$$)",
          },
        ],
      },
    };

    // Allowed: error -> warning meets severityFloor: "warning"
    const allowed = resolveRules({
      extends: ["test:py-perf"],
      rules: [{ id: "py-no-requests-in-loop", severity: "warning", penalty: 25 }],
      presets,
    });
    expect(allowed.find((r) => r.id === "py-no-requests-in-loop")).toMatchObject({
      severity: "warning",
      severityFloor: "warning",
      penalty: 25,
    });

    // Forbidden: disable floored rule
    expect(() =>
      resolveRules({
        extends: ["test:py-perf"],
        rules: [{ id: "py-no-requests-in-loop", enabled: false }],
        presets,
      }),
    ).toThrow(ConfigError);

    // Forbidden: disable champion anti-cheat rule
    expect(() =>
      resolveRules({
        extends: [DEFAULT_PRESET],
        rules: [{ id: "no-ts-ignore", enabled: false }],
      }),
    ).toThrow(ConfigError);

    // Forbidden: lower severity below error floor
    expect(() =>
      resolveRules({
        extends: [DEFAULT_PRESET],
        rules: [{ id: "no-any-cast", severity: "warning" }],
      }),
    ).toThrow(ConfigError);

    // Forbidden: weaken disqualify action under error floor
    expect(() =>
      resolveRules({
        extends: ["test:py-perf"],
        rules: [{ id: "py-no-eval", action: "penalize" }],
        presets,
      }),
    ).toThrow(ConfigError);

    // Forbidden: lower severityFloor itself
    expect(() =>
      resolveRules({
        extends: ["test:py-perf"],
        rules: [{ id: "py-no-eval", severityFloor: "warning" }],
        presets,
      }),
    ).toThrow(ConfigError);
  });

  it("rejects duplicate ids in the same list, cycles, unknown presets, and unknown partial overrides", () => {
    expect(() =>
      resolveRules({
        extends: [],
        rules: [
          { id: "dup", message: "a", severity: "warning", penalty: 1, pattern: "a()" },
          { id: "dup", message: "b", severity: "warning", penalty: 2, pattern: "b()" },
        ],
      }),
    ).toThrow(/Duplicate rule id "dup"/);

    expect(() =>
      resolveRules({
        extends: ["a"],
        presets: {
          a: { extends: ["b"], rules: [] },
          b: { extends: ["a"], rules: [] },
        },
      }),
    ).toThrow(/Cyclic preset extends/);

    expect(() =>
      resolveRules({
        extends: ["perfgym:does-not-exist"],
      }),
    ).toThrow(/Unknown preset "perfgym:does-not-exist"/);

    expect(() =>
      resolveRules({
        extends: [DEFAULT_PRESET],
        rules: [{ id: "no-await-in-loop", penalty: 10 }],
      }),
    ).toThrow(/Unknown rule id "no-await-in-loop"/);

    expect(() =>
      resolveRules({
        extends: [DEFAULT_PRESET],
        rules: [{ id: "nonexistent", enabled: false }],
      }),
    ).toThrow(/Unknown rule id "nonexistent"/);
  });

  it("integrates with loadConfig() and McpServerCoordinator handleLint()", async () => {
    fs.writeFileSync(
      path.join(tempDir, ".perfgym.yaml"),
      `
version: "1.0"
target:
  name: "composed-app"
  language: "typescript"
  files: ["src/**/*.ts"]
invariants:
  command: "node -e 'process.exit(0)'"
extends:
  - "perfgym:typescript-perf"
rules:
  - id: no-unindexed-filter
    penalty: 12
  - id: no-sync-methods
    enabled: false
  - id: no-debugger
    message: "Remove debugger statement"
    severity: warning
    penalty: 5
    action: penalize
    pattern: "debugger"
metrics:
  - name: "latency"
    command: "node -e 'console.log(100)'"
    goal: "minimize"
    weight: 1
`,
      "utf8",
    );

    const config: PerfGymConfig = loadConfig(tempDir);
    const driver = new InMemorySandboxDriver({
      allowedGlobs: ["src/**/*.ts"],
      initialFiles: {
        "src/app.ts": [
          "import fs from 'node:fs';",
          "const data = fs.readFileSync('a.txt', 'utf8');", // disabled via no-sync-methods: enabled: false
          "const items = db.find().filter((x) => x > 0);", // penalty overridden to 12
          "debugger;", // new custom rule, penalty 5
          "// @ts-ignore", // inherited floored champion rule (disqualify)
        ].join("\n"),
      },
    });

    const coordinator = new McpServerCoordinator({ rootDir: tempDir, driver, config });
    const outcome = await coordinator.handleLint({ files: ["src/app.ts"] });

    expect(outcome.passed).toBe(false);
    expect(outcome.disqualified).toBe(true);
    expect(outcome.violations.map((v) => v.ruleId)).toEqual(
      expect.arrayContaining(["no-unindexed-filter", "no-debugger", "no-ts-ignore"]),
    );
    expect(outcome.violations.some((v) => v.ruleId === "no-sync-methods")).toBe(false);
    expect(outcome.totalPenalty).toBe(17);
  });

  it("loadConfig rejects floor violations in .perfgym.yaml with ConfigError", () => {
    fs.writeFileSync(
      path.join(tempDir, ".perfgym.yaml"),
      `
version: "1.0"
target:
  name: "bad-floor-app"
  language: "typescript"
  files: ["src/**/*.ts"]
invariants:
  command: "node -e 'process.exit(0)'"
rules:
  - id: no-ts-ignore
    enabled: false
metrics:
  - name: "latency"
    command: "node -e 'console.log(100)'"
    goal: "minimize"
    weight: 1
`,
      "utf8",
    );

    expect(() => loadConfig(tempDir)).toThrow(ConfigError);
  });

  it("blocks raising severityFloor while weakening disqualify and adding floor to disabled rule", () => {
    const presets: Record<string, PresetDefinition> = {
      "test:unfloored": {
        rules: [
          {
            id: "no-eval-custom",
            message: "No eval",
            severity: "error",
            penalty: 0,
            action: "disqualify",
            pattern: "eval($$$)",
          },
          {
            id: "soft-rule",
            message: "Soft rule",
            severity: "warning",
            penalty: 10,
            pattern: "foo()",
          },
        ],
      },
      "test:disables": {
        extends: ["test:unfloored"],
        rules: [{ id: "soft-rule", enabled: false }],
      },
    };

    expect(() =>
      resolveRules({
        extends: ["test:unfloored"],
        rules: [{ id: "no-eval-custom", severityFloor: "error", action: "penalize" }],
        presets,
      }),
    ).toThrow(ConfigError);

    expect(() =>
      resolveRules({
        extends: ["test:disables"],
        rules: [{ id: "soft-rule", severityFloor: "warning" }],
        presets,
      }),
    ).toThrow(ConfigError);
  });

  it("runLintCommand and McpServerCoordinator do not swallow ConfigError('invalid') from disk", async () => {
    fs.mkdirSync(path.join(tempDir, "src"), { recursive: true });
    fs.writeFileSync(path.join(tempDir, "src/index.ts"), "export const x = 1;\n", "utf8");
    fs.writeFileSync(
      path.join(tempDir, ".perfgym.yaml"),
      `
version: "1.0"
target:
  name: "invalid-preset"
  language: "typescript"
  files: ["src/**/*.ts"]
invariants:
  command: "node -e 'process.exit(0)'"
rules:
  - id: no-ts-ignore
    enabled: false
metrics:
  - name: "latency"
    command: "node -e 'console.log(100)'"
    goal: "minimize"
    weight: 1
`,
      "utf8",
    );

    expect(() => new McpServerCoordinator({ rootDir: tempDir })).toThrow(ConfigError);
    const res = await runLintCommand({ cwd: tempDir, format: "json" });
    expect(res.failed).toBe(true);
    expect(res.exitCode).toBe(2);
    expect(res.text).toContain("ConfigError");
  });

  it("rejects inherited Object keys as unknown presets and preserves state on updateConfig failure", async () => {
    for (const key of ["constructor", "toString", "__proto__"]) {
      let caught: unknown;
      try {
        resolveRules({ extends: [key] });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(ConfigError);
      expect((caught as ConfigError).reason).toBe("invalid");
    }

    fs.mkdirSync(path.join(tempDir, "src"), { recursive: true });
    fs.writeFileSync(path.join(tempDir, "src/index.ts"), "export const x = (1 as any);\n", "utf8");
    const driver = new InMemorySandboxDriver({
      allowedGlobs: ["src/**/*"],
      initialFiles: { "src/index.ts": "export const x = (1 as any);\n" },
    });
    const validConfig: PerfGymConfig = {
      version: "1.0",
      target: { name: "atomic-update", language: "typescript", files: ["src/**/*.ts"] },
      extends: ["perfgym:typescript-perf"],
      invariants: { command: "node -e 'process.exit(0)'" },
      metrics: [{ name: "latency", command: "node -e 'console.log(1)'", goal: "minimize", weight: 1 }],
    };
    const coordinator = new McpServerCoordinator({ rootDir: tempDir, config: validConfig, driver });

    expect(() =>
      coordinator.updateConfig({
        ...validConfig,
        invariants: { command: "node -e 'process.exit(1)'" },
        extends: ["perfgym:typo"],
      }),
    ).toThrow(ConfigError);

    const testOutcome = await coordinator.handleTest({});
    expect(testOutcome.passed).toBe(true);
    const lintOutcome = await coordinator.handleLint({ files: ["src/index.ts"] });
    expect(lintOutcome.disqualified).toBe(true);
  });

  it("rejects conflicting dual floors and duplicate preset entries in extends", () => {
    expect(() =>
      resolveRules({
        extends: [],
        rules: [
          {
            id: "dual-floor",
            message: "Conflict",
            severity: "error",
            severityFloor: "warning",
            severity_floor: "error",
            penalty: 10,
            pattern: "foo()",
          },
        ],
      }),
    ).toThrow(ConfigError);

    expect(() =>
      resolveRules({
        extends: ["perfgym:typescript-perf", "perfgym:typescript-perf"],
      }),
    ).toThrow(ConfigError);
  });

  it("AstLinterEngine skips rules with enabled: false and loadConfig parses string timeout_ms", async () => {
    fs.mkdirSync(path.join(tempDir, "src"), { recursive: true });
    const targetFile = path.join(tempDir, "src/index.ts");
    fs.writeFileSync(targetFile, "export const x = foo();\n", "utf8");

    const engine = new AstLinterEngine([
      {
        id: "disabled-custom",
        message: "No foo",
        severity: "error",
        penalty: 0,
        action: "disqualify",
        pattern: "foo()",
        enabled: false,
      },
    ]);
    const scan = await engine.scan([targetFile]);
    expect(scan.passed).toBe(true);
    expect(scan.violations).toHaveLength(0);

    fs.writeFileSync(
      path.join(tempDir, ".perfgym.yaml"),
      `
version: "1.0"
target:
  name: "string-timeout"
  language: "typescript"
  files: ["src/**/*.ts"]
invariants:
  command: "node -e 'process.exit(0)'"
  timeout_ms: "25000"
metrics:
  - name: "latency"
    command: "node -e 'console.log(1)'"
    goal: "minimize"
    weight: 1
`,
      "utf8",
    );
    expect(loadConfig(tempDir).invariants.timeoutMs).toBe(25000);
  });

  it("runComponentCommand and runWatchCommand surface ConfigError('invalid') instead of swallowing it", () => {
    fs.writeFileSync(
      path.join(tempDir, ".perfgym.yaml"),
      `
version: "1.0"
target:
  name: "bad-preset"
  language: "typescript"
  files: ["src/**/*.ts"]
extends:
  - "perfgym:typo"
invariants:
  command: "node -e 'process.exit(0)'"
metrics:
  - name: "latency"
    command: "node -e 'console.log(1)'"
    goal: "minimize"
    weight: 1
`,
      "utf8",
    );

    const prevCwd = process.cwd();
    try {
      process.chdir(tempDir);
      expect(() => runComponentCommand()).toThrow(ConfigError);
      expect(() => runWatchCommand()).toThrow(ConfigError);
    } finally {
      process.chdir(prevCwd);
    }

    const repoRoot = path.resolve(__dirname, "..");
    const tsxBin = path.join(repoRoot, "node_modules/.bin/tsx");
    const cliEntry = path.join(repoRoot, "packages/cli/src/index.ts");
    for (const cmd of ["component", "watch"]) {
      const proc = spawnSync(tsxBin, [cliEntry, cmd, "--format", "json"], {
        cwd: tempDir,
        encoding: "utf8",
        timeout: 15000,
      });
      expect(proc.status).toBe(2);
      const parsed = JSON.parse(proc.stdout) as { error: { kind: string; message: string } };
      expect(parsed.error.kind).toBe("ConfigError");
      expect(parsed.error.message).toContain("perfgym:typo");
    }

    fs.writeFileSync(path.join(tempDir, ".perfgym.yaml"), "version: [unclosed", "utf8");
    const yamlProc = spawnSync(tsxBin, [cliEntry, "component", "--format", "json"], {
      cwd: tempDir,
      encoding: "utf8",
      timeout: 15000,
    });
    expect(yamlProc.status).toBe(2);
    const yamlErr = JSON.parse(yamlProc.stdout) as { error: { kind: string; message: string } };
    expect(yamlErr.error.kind).toBe("ConfigError");
    expect(yamlErr.error.message).toContain("Invalid YAML");
  });

  it("rejects fractional timeout_ms, closes partial watch handles on startup failure, and filters disabled handleLint options.rules", async () => {
    fs.mkdirSync(path.join(tempDir, "src"), { recursive: true });
    fs.writeFileSync(path.join(tempDir, "src/index.ts"), "export const x = foo();\n", "utf8");

    fs.writeFileSync(
      path.join(tempDir, ".perfgym.yaml"),
      `
version: "1.0"
target:
  name: "fractional-timeout"
  language: "typescript"
  files: ["src/**/*.ts"]
invariants:
  command: "node -e 'process.exit(0)'"
  timeout_ms: "1000.5"
metrics:
  - name: "latency"
    command: "node -e 'console.log(1)'"
    goal: "minimize"
    weight: 1
`,
      "utf8",
    );
    expect(() => loadConfig(tempDir)).toThrow(ConfigError);

    // Partial watch startup failure closes existing watchers instead of keeping CLI alive
    fs.writeFileSync(
      path.join(tempDir, ".perfgym.yaml"),
      `
version: "1.0"
target:
  name: "partial-watch"
  language: "typescript"
  files: ["src/**/*.ts", "missing_dir/**/*.ts"]
invariants:
  command: "node -e 'process.exit(0)'"
metrics:
  - name: "latency"
    command: "node -e 'console.log(1)'"
    goal: "minimize"
    weight: 1
`,
      "utf8",
    );
    const repoRoot = path.resolve(__dirname, "..");
    const tsxBin = path.join(repoRoot, "node_modules/.bin/tsx");
    const cliEntry = path.join(repoRoot, "packages/cli/src/index.ts");
    const watchProc = spawnSync(tsxBin, [cliEntry, "watch", "--format", "json"], {
      cwd: tempDir,
      encoding: "utf8",
      timeout: 15000,
    });
    expect(watchProc.signal).toBeNull();
    expect(watchProc.status).toBe(1);
    const watchErr = JSON.parse(watchProc.stdout) as { error: { message: string } };
    expect(watchErr.error.message).toMatch(/ENOENT|missing_dir/);

    // Explicit options.rules with enabled: false are filtered in handleLint
    const driver = new InMemorySandboxDriver({
      allowedGlobs: ["src/**/*"],
      initialFiles: { "src/index.ts": "export const x = foo();\n" },
    });
    const coordinator = new McpServerCoordinator({
      rootDir: tempDir,
      driver,
      config: {
        version: "1.0",
        target: { name: "lint-explicit", language: "typescript", files: ["src/**/*.ts"] },
        extends: [],
        invariants: { command: "node -e 'process.exit(0)'" },
        metrics: [{ name: "latency", command: "node -e 'console.log(1)'", goal: "minimize", weight: 1 }],
      },
    });
    const lintRes = await coordinator.handleLint({
      files: ["src/index.ts"],
      rules: [
        {
          id: "disabled-foo",
          message: "No foo",
          severity: "error",
          penalty: 50,
          action: "penalize",
          pattern: "foo()",
          enabled: false,
        },
      ],
    });
    expect(lintRes.passed).toBe(true);
    expect(lintRes.violations).toHaveLength(0);
  });
});
