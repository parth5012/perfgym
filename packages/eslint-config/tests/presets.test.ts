import { createRequire } from "node:module";
import path from "node:path";
import { ESLint, type Linter } from "eslint";
import { describe, expect, it } from "vitest";
import { base, expo, node } from "../src/index.js";

const require = createRequire(import.meta.url);
const packageRoot = path.resolve(import.meta.dirname, "..");
const repoRoot = path.resolve(packageRoot, "../..");

async function lint(config: Linter.Config[], code: string, filePath: string) {
  const eslint = new ESLint({
    cwd: packageRoot,
    overrideConfigFile: true,
    overrideConfig: config,
  });
  const [result] = await eslint.lintText(code, { filePath: path.join(packageRoot, filePath) });
  return result;
}

function flat(config: Linter.Config[]): Linter.Config[] {
  return config.flat(Infinity) as Linter.Config[];
}

function globalsOf(config: Linter.Config[]): Record<string, unknown> {
  return Object.assign(
    {},
    ...flat(config).map(
      (entry) => (entry.languageOptions?.globals ?? {}) as Record<string, unknown>,
    ),
  );
}

describe("preset shape", () => {
  it("base, node and expo are flat-config arrays with ignores and the perfgym plugin", () => {
    for (const preset of [base, node, expo]) {
      expect(Array.isArray(preset)).toBe(true);
      const configs = flat(preset);
      expect(configs.some((config) => config.ignores?.includes("dist/**"))).toBe(true);
      expect(configs.some((config) => config.plugins?.perfgym)).toBe(true);
    }
  });

  it("base enables the TypeScript pack rules through the perfgym plugin", () => {
    const rules = Object.assign({}, ...flat(base).map((config) => config.rules ?? {})) as Record<
      string,
      unknown
    >;
    for (const id of [
      "perfgym/no-comments",
      "perfgym/empty-catch",
      "perfgym/single-owner",
      "perfgym/env-read",
      "perfgym/raw-fetch",
      "@typescript-eslint/no-explicit-any",
      "eqeqeq",
      "no-var",
      "prefer-const",
    ]) {
      expect(rules).toHaveProperty(id);
    }
    expect(rules["perfgym/no-comments"]).toBe("error");
  });

  it("node adds Node globals and expo adds browser globals plus react-hooks", () => {
    expect(globalsOf(node)).toHaveProperty("process");

    const expoConfigs = flat(expo);
    expect(globalsOf(expo)).toHaveProperty("window");
    expect(
      expoConfigs.some(
        (config) =>
          (
            config.languageOptions?.parserOptions as
              | { ecmaFeatures?: { jsx?: boolean } }
              | undefined
          )?.ecmaFeatures?.jsx,
      ),
    ).toBe(true);
    expect(expoConfigs.some((config) => config.plugins?.["react-hooks"])).toBe(true);
    expect(
      expoConfigs.some((config) => config.rules?.["react-hooks/rules-of-hooks"] === "error"),
    ).toBe(true);
  });
});

describe("presets lint real code", () => {
  it("base is green on clean code", async () => {
    const result = await lint(
      base,
      "export function add(a: number, b: number): number {\n  return a + b;\n}\n",
      "src/clean.ts",
    );
    expect(result.messages).toEqual([]);
  });

  it("base is red on seeded bad code and fires every perfgym rule", async () => {
    const code = [
      "// plain comment",
      "export let counter = 0;",
      "",
      "export function readSecret(): string | undefined {",
      "  return process.env.SECRET;",
      "}",
      "",
      "try {",
      "  counter += 1;",
      "} catch {}",
      "",
      "export const response = fetch('https://example.com');",
      "",
    ].join("\n");
    const result = await lint(base, code, "src/bad.ts");
    const ruleIds = result.messages.map((message) => message.ruleId);
    expect(ruleIds).toEqual(
      expect.arrayContaining([
        "perfgym/no-comments",
        "perfgym/single-owner",
        "perfgym/env-read",
        "perfgym/empty-catch",
        "perfgym/raw-fetch",
      ]),
    );
  });

  it("no-comments keeps tooling pragmas allowed", async () => {
    const result = await lint(
      base,
      "// eslint-disable-next-line @typescript-eslint/no-explicit-any\nexport const value: any = 1;\n",
      "src/pragmas.ts",
    );
    expect(result.messages.filter((message) => message.ruleId === "perfgym/no-comments")).toEqual(
      [],
    );
  });

  it("node preset accepts Node globals", async () => {
    const result = await lint(
      node,
      "export function cwd(): string {\n  return process.cwd();\n}\n",
      "src/cwd.ts",
    );
    expect(result.messages).toEqual([]);
  });

  it("expo preset parses TSX and enforces react-hooks rules", async () => {
    const clean = await lint(
      expo,
      [
        "import { useState } from 'react';",
        "",
        "export function Counter() {",
        "  const [count, setCount] = useState(0);",
        "  return <button onClick={() => setCount(count + 1)}>{count}</button>;",
        "}",
        "",
      ].join("\n"),
      "src/Counter.tsx",
    );
    expect(clean.messages).toEqual([]);

    const broken = await lint(
      expo,
      [
        "import { useState } from 'react';",
        "",
        "export function Broken({ enabled }: { enabled: boolean }) {",
        "  if (enabled) {",
        "    const [value] = useState(0);",
        "    return <span>{value}</span>;",
        "  }",
        "  return null;",
        "}",
        "",
      ].join("\n"),
      "src/Broken.tsx",
    );
    expect(broken.messages.map((message) => message.ruleId)).toContain("react-hooks/rules-of-hooks");
  });
});

describe("dependency-cruiser base config", () => {
  type DepcruiseConfig = {
    forbidden: Array<{ name: string; severity: string }>;
    options: Record<string, unknown>;
  };

  it("is importable through the documented subpath export", () => {
    const config = require("@perfgym/eslint-config/depcruise/base.json") as DepcruiseConfig;
    expect(config.forbidden.map((rule) => rule.name)).toContain("no-circular");
    expect(config.options).toBeTruthy();
  });

  it("stays in sync with the TypeScript lint pack template", () => {
    const shipped = require("@perfgym/eslint-config/depcruise/base.json") as DepcruiseConfig;
    const packTemplate = require(
      path.join(repoRoot, "packages/lint-packs/typescript/.dependency-cruiser.cjs"),
    ) as DepcruiseConfig;
    expect(shipped.forbidden.map((rule) => rule.name)).toEqual(
      packTemplate.forbidden.map((rule) => rule.name),
    );
    expect(shipped.forbidden.map((rule) => rule.severity)).toEqual(
      packTemplate.forbidden.map((rule) => rule.severity),
    );
    expect(shipped.options).toEqual(packTemplate.options);
  });
});

describe("release metadata", () => {
  it("shares one version with the eslint plugin package", () => {
    const configPkg = require("../package.json") as {
      version: string;
      exports: Record<string, unknown>;
      peerDependencies: Record<string, string>;
    };
    const pluginPkg = require("@perfgym/eslint-plugin-perfgym/package.json") as { version: string };
    expect(configPkg.version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(configPkg.version).toBe(pluginPkg.version);
    expect(Object.keys(configPkg.exports)).toEqual(
      expect.arrayContaining([".", "./base", "./expo", "./node", "./depcruise/base.json"]),
    );
    expect(configPkg.peerDependencies.eslint).toBe(">=10");
  });
});
