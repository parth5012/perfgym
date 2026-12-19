import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { readFileSync, existsSync } from "node:fs";
import path from "node:path";

const repoRoot = path.resolve(__dirname, "..");

describe("Consumer packaging contract (Ticket #112)", () => {
  it("package.json declares files allowlist, types, and dist exports", () => {
    const pkg = JSON.parse(readFileSync(path.join(repoRoot, "package.json"), "utf8")) as {
      main?: string;
      types?: string;
      files?: string[];
      bin?: Record<string, string>;
      exports?: Record<string, { types?: string; import?: string }>;
    };

    expect(pkg.main).toBe("./dist/core.js");
    expect(pkg.types).toMatch(/^\.\/dist\/types\/.*\.d\.ts$/);
    expect(pkg.files).toEqual(expect.arrayContaining(["bin", "dist"]));
    expect(pkg.files).not.toContain("packages");
    expect(pkg.files).not.toContain("tests");

    expect(pkg.bin).toEqual({
      perfgym: "./bin/perfgym.js",
      "perfgym-mcp": "./bin/perfgym-mcp.js",
    });

    expect(pkg.exports?.["."]?.import).toBe("./dist/core.js");
    expect(pkg.exports?.["."]?.types).toMatch(/^\.\/dist\/types\/.*\.d\.ts$/);
    expect(pkg.exports?.["./bench"]?.import).toBe("./dist/bench.js");
    expect(pkg.exports?.["./bench"]?.types).toMatch(/^\.\/dist\/types\/.*\.d\.ts$/);
  });

  it("bin entrypoints import built dist modules instead of spawning tsx on packages/", () => {
    const cliBin = readFileSync(path.join(repoRoot, "bin/perfgym.js"), "utf8");
    const mcpBin = readFileSync(path.join(repoRoot, "bin/perfgym-mcp.js"), "utf8");

    expect(cliBin).toContain("../dist/cli.js");
    expect(cliBin).not.toContain("tsx");
    expect(cliBin).not.toContain("packages/");

    expect(mcpBin).toContain("../dist/mcp-server.js");
    expect(mcpBin).not.toContain("tsx");
    expect(mcpBin).not.toContain("packages/");
  });

  it("tsconfig.build.json and scripts/smoke-pack.mjs exist", () => {
    expect(existsSync(path.join(repoRoot, "tsconfig.build.json"))).toBe(true);
    expect(existsSync(path.join(repoRoot, "scripts/smoke-pack.mjs"))).toBe(true);
  });

  it("bin/perfgym.js boots built dist/cli.js directly when dist is built", () => {
    const distCli = path.join(repoRoot, "dist/cli.js");
    if (!existsSync(distCli)) return;
    const out = execFileSync(process.execPath, [path.join(repoRoot, "bin/perfgym.js"), "--help"], {
      cwd: repoRoot,
      encoding: "utf8",
    });
    expect(out).toContain("perfgym");
    expect(out).toContain("ci");
  });

  it("ships the init scaffold templates under dist/lint-packs when dist is built", () => {
    if (!existsSync(path.join(repoRoot, "dist", "cli.js"))) return;
    const distPacks = path.join(repoRoot, "dist", "lint-packs");
    expect(existsSync(path.join(distPacks, "typescript", "manifest.json"))).toBe(true);
    expect(existsSync(path.join(distPacks, "python", "manifest.json"))).toBe(true);
    expect(existsSync(path.join(distPacks, "templates", "gate", "perfgym_gate.py"))).toBe(true);
  });
});
