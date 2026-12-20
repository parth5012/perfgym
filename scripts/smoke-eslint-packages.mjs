#!/usr/bin/env node
/**
 * Re-runnable packaging smoke test for the ESLint packages in this ticket:
 * `@perfgym/eslint-config` and `@perfgym/eslint-plugin-perfgym`.
 *
 * Packs both workspace packages with `pnpm pack` (which swaps the
 * `workspace:` dependency protocol for a real version), installs the
 * tarballs plus ESLint into a fresh temp consumer, then proves:
 * - every documented preset subpath (`base`, `node`, `expo`) loads,
 * - clean samples are green and seeded bad samples are red (including
 *   `perfgym/no-comments`),
 * - the dependency-cruiser `base.json` is importable via its subpath export,
 * - the packed manifests carry no `workspace:` protocol.
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const isWin = process.platform === "win32";
const pnpmCmd = isWin ? "pnpm.cmd" : "pnpm";
const tempRoot = mkdtempSync(path.join(tmpdir(), "perfgym-eslint-pack-smoke-"));
const packDir = path.join(tempRoot, "pack");
const consumerDir = path.join(tempRoot, "consumer");
const eslintBin = path.join(consumerDir, "node_modules", "eslint", "bin", "eslint.js");

function quoteCmdArg(arg) {
  return `"${String(arg).replace(/"/g, '""')}"`;
}

function runBinSync(cmd, args, options = {}) {
  if (!isWin) {
    return execFileSync(cmd, args, options);
  }
  const commandLine = [cmd, ...args].map(quoteCmdArg).join(" ");
  return execFileSync(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", `"${commandLine}"`], {
    ...options,
    windowsVerbatimArguments: true,
  });
}

function packPackage(packageDir) {
  const pkg = JSON.parse(readFileSync(path.join(packageDir, "package.json"), "utf8"));
  const tarball = path.join(
    packDir,
    `${pkg.name.replace(/^@/, "").replace("/", "-")}-${pkg.version}.tgz`,
  );
  runBinSync(pnpmCmd, ["pack", "--pack-destination", packDir], {
    cwd: packageDir,
    stdio: "inherit",
  });
  assert.ok(existsSync(tarball), `Expected packed tarball: ${tarball}`);
  return tarball;
}

function runEslint(configFile, files) {
  const res = spawnSync(
    process.execPath,
    [eslintBin, "--no-config-lookup", "-c", configFile, "--format", "json", ...files],
    {
      cwd: consumerDir,
      encoding: "utf8",
      timeout: 60000,
    },
  );
  const report = JSON.parse(res.stdout || "[]");
  return { status: res.status, report, stderr: res.stderr };
}

function ruleIds(report) {
  return new Set(report.flatMap((file) => file.messages.map((message) => message.ruleId)));
}

function writeConsumerFile(name, content) {
  writeFileSync(path.join(consumerDir, name), content, "utf8");
}

try {
  mkdirSync(packDir, { recursive: true });
  mkdirSync(consumerDir, { recursive: true });

  const pluginTarball = packPackage(path.join(repoRoot, "packages/eslint-plugin-perfgym"));
  const configTarball = packPackage(path.join(repoRoot, "packages/eslint-config"));

  writeConsumerFile(
    "package.json",
    JSON.stringify(
      {
        name: "perfgym-eslint-smoke-consumer",
        private: true,
        type: "module",
        dependencies: {
          "@perfgym/eslint-config": `file:../pack/${path.basename(configTarball)}`,
          "@perfgym/eslint-plugin-perfgym": `file:../pack/${path.basename(pluginTarball)}`,
          eslint: "^10.17.0",
          typescript: "^5.6.0",
        },
      },
      null,
      2,
    ),
  );
  writeConsumerFile(
    "pnpm-workspace.yaml",
    `overrides:\n  '@perfgym/eslint-plugin-perfgym': file:../pack/${path.basename(pluginTarball)}\n`,
  );
  runBinSync(pnpmCmd, ["install", "--no-frozen-lockfile"], { cwd: consumerDir, stdio: "inherit" });

  const installedConfig = path.join(consumerDir, "node_modules", "@perfgym", "eslint-config");
  assert.ok(existsSync(path.join(installedConfig, "depcruise", "base.json")), "depcruise/base.json missing from tarball");
  assert.ok(existsSync(path.join(installedConfig, "dist", "expo.js")), "dist/expo.js missing from tarball");
  assert.ok(
    existsSync(path.join(consumerDir, "node_modules", "@perfgym", "eslint-plugin-perfgym", "dist", "index.js")),
    "plugin dist/index.js missing from tarball",
  );
  for (const manifest of [
    path.join(installedConfig, "package.json"),
    path.join(consumerDir, "node_modules", "@perfgym", "eslint-plugin-perfgym", "package.json"),
  ]) {
    const raw = readFileSync(manifest, "utf8");
    assert.equal(raw.includes("workspace:"), false, `workspace: protocol leaked into ${manifest}`);
  }

  writeConsumerFile("eslint.config.mjs", 'import base from "@perfgym/eslint-config/base";\nexport default base;\n');
  writeConsumerFile("eslint.node.config.mjs", 'import node from "@perfgym/eslint-config/node";\nexport default node;\n');
  writeConsumerFile("eslint.expo.config.mjs", 'import expo from "@perfgym/eslint-config/expo";\nexport default expo;\n');

  writeConsumerFile(
    "clean.ts",
    "export function add(a: number, b: number): number {\n  return a + b;\n}\n",
  );
  writeConsumerFile(
    "bad.ts",
    [
      "// seeded comment that no-comments must flag",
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
      "export const weakened = (value: unknown) => value as any;",
      "",
    ].join("\n"),
  );
  writeConsumerFile(
    "clean.tsx",
    [
      "import { useState } from 'react';",
      "",
      "export function Counter() {",
      "  const [count, setCount] = useState(0);",
      "  return <button onClick={() => setCount(count + 1)}>{count}</button>;",
      "}",
      "",
    ].join("\n"),
  );
  writeConsumerFile(
    "bad-hooks.tsx",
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
  );

  const clean = runEslint("eslint.config.mjs", ["clean.ts"]);
  assert.equal(
    clean.status,
    0,
    `base preset must be green on clean code (stderr: ${clean.stderr}): ${JSON.stringify(clean.report)}`,
  );

  const bad = runEslint("eslint.config.mjs", ["bad.ts"]);
  assert.equal(bad.status, 1, "base preset must be red on seeded bad code");
  const badRuleIds = ruleIds(bad.report);
  for (const id of [
    "perfgym/no-comments",
    "perfgym/single-owner",
    "perfgym/empty-catch",
    "perfgym/env-read",
    "perfgym/raw-fetch",
    "@typescript-eslint/no-explicit-any",
  ]) {
    assert.ok(badRuleIds.has(id), `expected ${id} in the red run, got: ${[...badRuleIds].join(", ")}`);
  }

  const nodeClean = runEslint("eslint.node.config.mjs", ["clean.ts"]);
  assert.equal(nodeClean.status, 0, `node preset must be green on clean code: ${JSON.stringify(nodeClean.report)}`);

  const expoClean = runEslint("eslint.expo.config.mjs", ["clean.tsx"]);
  assert.equal(expoClean.status, 0, `expo preset must be green on clean TSX: ${JSON.stringify(expoClean.report)}`);

  const expoBad = runEslint("eslint.expo.config.mjs", ["bad-hooks.tsx"]);
  assert.equal(expoBad.status, 1, "expo preset must be red on a hook inside a condition");
  assert.ok(ruleIds(expoBad.report).has("react-hooks/rules-of-hooks"), "expected react-hooks/rules-of-hooks");

  writeConsumerFile(
    "check-depcruise.cjs",
    [
      'const assert = require("node:assert/strict");',
      'const config = require("@perfgym/eslint-config/depcruise/base.json");',
      'const names = config.forbidden.map((rule) => rule.name);',
      'assert.ok(names.includes("no-circular"));',
      'assert.ok(names.includes("domain-no-infra-or-ui"));',
      'assert.ok(names.includes("shared-no-upper-layers"));',
      'console.log("depcruise subpath ok: " + names.join(", "));',
      "",
    ].join("\n"),
  );
  const depcruiseOut = execFileSync(process.execPath, [path.join(consumerDir, "check-depcruise.cjs")], {
    cwd: consumerDir,
    encoding: "utf8",
  }).trim();

  console.log(depcruiseOut);
  console.log(
    "ESLint packaging smoke passed: base/node/expo presets green on clean, red on seeded bad (incl. perfgym/no-comments), depcruise subpath importable.",
  );
} finally {
  rmSync(tempRoot, { recursive: true, force: true });
}
