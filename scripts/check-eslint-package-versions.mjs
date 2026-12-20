#!/usr/bin/env node
/**
 * Guards the release-train invariant: every publishable npm package in this
 * repository shares one X.Y.Z version. Optionally compares against a
 * RELEASE_VERSION environment variable supplied by the release workflow.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const packageFiles = [
  "packages/eslint-plugin-perfgym/package.json",
  "packages/eslint-config/package.json",
];

const versions = packageFiles.map((file) => {
  const pkg = JSON.parse(readFileSync(path.join(repoRoot, file), "utf8"));
  if (typeof pkg.version !== "string" || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(pkg.version)) {
    console.error(`${file}: invalid semver version ${JSON.stringify(pkg.version)}`);
    process.exit(1);
  }
  return { file, name: pkg.name, version: pkg.version };
});

const unique = new Set(versions.map((entry) => entry.version));
if (unique.size !== 1) {
  console.error("npm packages must share one release-train version:");
  for (const entry of versions) {
    console.error(`  ${entry.name} (${entry.file}): ${entry.version}`);
  }
  process.exit(1);
}

const shared = versions[0].version;
const expected = process.env.RELEASE_VERSION;
if (expected && expected !== shared) {
  console.error(`Release version mismatch: workflow RELEASE_VERSION=${expected}, packages=${shared}`);
  process.exit(1);
}

console.log(`Shared npm release version: ${shared} (${versions.map((entry) => entry.name).join(", ")})`);
