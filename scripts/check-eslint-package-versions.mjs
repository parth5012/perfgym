#!/usr/bin/env node
/**
 * Guards the release-train invariant: every publishable package in this
 * repository shares one X.Y.Z version. Optionally compares against a
 * RELEASE_VERSION environment variable supplied by the release workflow.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function readJsonVersion(file) {
  const pkg = JSON.parse(readFileSync(path.join(repoRoot, file), "utf8"));
  return { file, name: pkg.name, version: pkg.version };
}

function readPyprojectVersion(file) {
  const lines = readFileSync(path.join(repoRoot, file), "utf8").split(/\r?\n/);
  let inProject = false;
  for (const line of lines) {
    const section = line.match(/^\[(.+)]\s*$/);
    if (section) {
      inProject = section[1] === "project";
      continue;
    }
    if (!inProject) {
      continue;
    }
    const version = line.match(/^version\s*=\s*"([^"]+)"/);
    if (version) {
      return { file, name: "perfgym-py", version: version[1] };
    }
  }
  throw new Error(`${file}: no [project] version found`);
}

const entries = [
  readJsonVersion("package.json"),
  readJsonVersion("packages/eslint-plugin-perfgym/package.json"),
  readJsonVersion("packages/eslint-config/package.json"),
  readPyprojectVersion("packages/lint-packs/python/pyproject.toml"),
];

for (const entry of entries) {
  if (typeof entry.version !== "string" || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(entry.version)) {
    console.error(`${entry.file}: invalid semver version ${JSON.stringify(entry.version)}`);
    process.exit(1);
  }
}

const unique = new Set(entries.map((entry) => entry.version));
if (unique.size !== 1) {
  console.error("Packages must share one release-train version:");
  for (const entry of entries) {
    console.error(`  ${entry.name} (${entry.file}): ${entry.version}`);
  }
  process.exit(1);
}

const shared = entries[0].version;
const expected = process.env.RELEASE_VERSION;
if (expected && expected !== shared) {
  console.error(`Release version mismatch: RELEASE_VERSION=${expected}, packages=${shared}`);
  process.exit(1);
}

console.log(
  `Shared release version: ${shared} (${entries.map((entry) => entry.name).join(", ")})`,
);
