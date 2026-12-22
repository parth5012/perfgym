import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { runInit } from "../../packages/cli/src/engine.js";
import {
  detectInitStack,
  parseManifestToml,
  verifyManifestChecksums,
  EXAMPLE_DIR_BY_STACK,
  GATE_CONFIG_PATH,
  INIT_STACKS,
  MANIFEST_PATH,
  type InitStack,
} from "../../packages/cli/src/scaffold.js";

const repoRoot = path.resolve(import.meta.dirname, "..", "..");

/** Normalise checkout line endings (core.autocrlf on Windows rewrites files). */
const normalize = (contents: string): string => contents.replace(/\r\n/g, "\n");

const readNormalized = (file: string): string => normalize(fs.readFileSync(file, "utf8"));

const toPosix = (rel: string): string => rel.split(path.sep).join("/");

function walkFiles(dir: string, base: string = dir): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkFiles(full, base));
    } else {
      out.push(toPosix(path.relative(base, full)));
    }
  }
  return out.sort();
}

function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rel of walkFiles(dir)) out[rel] = fs.readFileSync(path.join(dir, rel), "utf8");
  return out;
}

const sha256 = (contents: string | Buffer): string => createHash("sha256").update(contents).digest("hex");

/** First Python launcher that actually runs (`python3` is a broken shim on some Windows boxes). */
function findPython(): string | null {
  for (const cmd of ["python3", "python"]) {
    const res = spawnSync(cmd, ["--version"], { encoding: "utf8", timeout: 5000 });
    if (res.status === 0) return cmd;
  }
  return null;
}

function hasRuff(): boolean {
  const direct = spawnSync("ruff", ["--version"], { encoding: "utf8", timeout: 5000 });
  if (direct.status === 0) return true;
  const uvx = spawnSync("uvx", ["ruff", "--version"], { encoding: "utf8", timeout: 10000 });
  return uvx.status === 0;
}

function hasAstGrep(): boolean {
  const res = spawnSync("ast-grep", ["--version"], { encoding: "utf8", timeout: 5000 });
  return res.status === 0;
}

/** Files a stack's example tree carries on top of the init scaffold. */
const expectedExampleExtras = (stack: InitStack, rel: string): boolean => {
  if (rel === "README.md") return true;
  if (stack === "fullstack") return rel.startsWith("backend/src/") || rel.startsWith("frontend/src/");
  return rel.startsWith("src/");
};

describe("init --stack scaffolding (#123)", () => {
  let testDir: string;

  beforeEach(() => {
    testDir = fs.mkdtempSync(path.join(tmpdir(), "perfgym-init-stack-"));
  });

  afterEach(() => {
    fs.rmSync(testDir, { recursive: true, force: true });
  });

  const touch = (rel: string, contents = ""): void => {
    const target = path.join(testDir, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, contents, "utf8");
  };

  describe("detectInitStack", () => {
    it("detects typescript from package.json", () => {
      touch("package.json", "{}");
      expect(detectInitStack(testDir)).toBe("typescript");
    });

    it("detects python from pyproject.toml", () => {
      touch("pyproject.toml", "");
      expect(detectInitStack(testDir)).toBe("python");
    });

    it("detects python from requirements.txt", () => {
      touch("requirements.txt", "");
      expect(detectInitStack(testDir)).toBe("python");
    });

    it("detects fullstack when both manifests exist", () => {
      touch("package.json", "{}");
      touch("pyproject.toml", "");
      expect(detectInitStack(testDir)).toBe("fullstack");
    });

    it("falls back to typescript with no manifest", () => {
      expect(detectInitStack(testDir)).toBe("typescript");
    });
  });

  it("prints the exact write plan on --dry-run and touches nothing", () => {
    touch("package.json", "{}");
    const before = snapshot(testDir);

    const res = runInit({ cwd: testDir, stack: "typescript", dryRun: true });

    expect(res.success).toBe(true);
    expect(res.dryRun).toBe(true);
    expect(res.stack).toBe("typescript");
    expect(res.manifestPath).toBe(MANIFEST_PATH);
    expect(snapshot(testDir)).toEqual(before);

    const planned = (res.files ?? []).map((file) => file.path);
    expect(planned).toEqual(
      expect.arrayContaining([
        ".perfgym.yaml",
        "sgconfig.yml",
        "eslint.config.mjs",
        ".dependency-cruiser.cjs",
        "rules/ts-single-owner.yml",
        "perfgym.toml",
        "perfgym_gate.py",
        "scripts/gate-ts.sh",
      ]),
    );
    expect((res.files ?? []).every((file) => file.action === "create")).toBe(true);
  });

  it.each(INIT_STACKS)("%s: a real run reproduces the Phase 1 example tree", (stack) => {
    if (stack !== "python") touch("package.json", "{}");
    if (stack !== "typescript") touch("pyproject.toml", "");

    const res = runInit({ cwd: testDir, stack: "auto" });

    expect(res.success).toBe(true);
    expect(res.stack).toBe(stack);
    expect(fs.existsSync(path.join(testDir, ".perfgym.yaml"))).toBe(true);

    const exampleDir = path.join(repoRoot, EXAMPLE_DIR_BY_STACK[stack]);
    const tracked = (res.files ?? []).filter((file) => file.tracked);
    expect(tracked.length).toBeGreaterThan(0);
    const parityFiles = (res.files ?? []).filter(
      (file) => file.tracked || file.path === GATE_CONFIG_PATH,
    );

    // Every scaffolded pack/gate file exists in the reference example and is diff-clean.
    for (const file of parityFiles) {
      const exampleFile = path.join(exampleDir, file.path);
      expect(fs.existsSync(exampleFile), `${stack} example is missing ${file.path}`).toBe(true);
      expect(readNormalized(path.join(testDir, file.path)), `${stack}: ${file.path} drifted`).toBe(
        readNormalized(exampleFile),
      );
    }

    // The example's only extra files are its demo sources and README.
    const extras = walkFiles(exampleDir).filter((rel) => !parityFiles.some((file) => file.path === rel));
    for (const rel of extras) {
      expect(expectedExampleExtras(stack, rel), `${stack} example has unexpected extra ${rel}`).toBe(true);
    }
  });

  it.each(INIT_STACKS)("%s: writes a manifest whose checksums verify", (stack) => {
    const res = runInit({ cwd: testDir, stack });
    expect(res.success).toBe(true);

    const manifestFile = path.join(testDir, MANIFEST_PATH);
    expect(fs.existsSync(manifestFile)).toBe(true);

    const manifest = parseManifestToml(fs.readFileSync(manifestFile, "utf8"));
    expect(manifest.version).toBe(1);
    expect(manifest.stack).toBe(stack);
    expect(manifest.perfgymVersion).toBe(
      (JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8")) as { version: string }).version,
    );
    expect(Object.keys(manifest.packs).length).toBeGreaterThan(0);
    // The stack's own lint pack is pinned (full-stack pins both).
    if (stack !== "python") expect(manifest.packs["perfgym:typescript-lint"]).toBeTruthy();
    if (stack !== "typescript") expect(manifest.packs["perfgym:python-lint"]).toBeTruthy();

    const verification = verifyManifestChecksums(testDir);
    expect(verification.mismatches).toEqual([]);
    expect(verification.ok).toBe(true);

    // Independent re-hash: the manifest records the real on-disk checksums.
    for (const [rel, expected] of Object.entries(manifest.files)) {
      expect(expected).toBe(`sha256:${sha256(fs.readFileSync(path.join(testDir, rel)))}`);
    }

    // `.perfgym.yaml` and `perfgym.toml` are user-owned config and are deliberately not tracked.
    expect(manifest.files[".perfgym.yaml"]).toBeUndefined();
    expect(manifest.files[GATE_CONFIG_PATH]).toBeUndefined();
  });

  it("is idempotent: a second run writes nothing", () => {
    touch("package.json", "{}");
    expect(runInit({ cwd: testDir, stack: "typescript" }).success).toBe(true);
    const afterFirst = snapshot(testDir);

    const second = runInit({ cwd: testDir, stack: "typescript" });

    expect(second.success).toBe(true);
    expect(second.message).toContain("already up to date");
    expect((second.files ?? []).every((file) => file.action === "skip")).toBe(true);
    expect(snapshot(testDir)).toEqual(afterFirst);
  });

  it("refuses to clobber a modified pack file without --force", () => {
    touch("package.json", "{}");
    expect(runInit({ cwd: testDir, stack: "typescript" }).success).toBe(true);
    const rulePath = path.join(testDir, "rules", "ts-single-owner.yml");
    fs.writeFileSync(rulePath, "# local edit\n", "utf8");

    const refused = runInit({ cwd: testDir, stack: "typescript" });

    expect(refused.success).toBe(false);
    expect(refused.message).toContain("Refusing to overwrite");
    expect(refused.message).toContain("rules/ts-single-owner.yml");
    expect(fs.readFileSync(rulePath, "utf8")).toBe("# local edit\n");

    const forced = runInit({ cwd: testDir, stack: "typescript", force: true });
    expect(forced.success).toBe(true);
    expect(readNormalized(rulePath)).toBe(
      readNormalized(path.join(repoRoot, "examples", "minimal-ts", "rules", "ts-single-owner.yml")),
    );
  });

  it("never clobbers an existing .perfgym.yaml unless --force", () => {
    touch("package.json", "{}");
    expect(runInit({ cwd: testDir, stack: "typescript" }).success).toBe(true);
    const configPath = path.join(testDir, ".perfgym.yaml");
    fs.appendFileSync(configPath, "# user edit\n", "utf8");

    const kept = runInit({ cwd: testDir, stack: "typescript" });
    expect(kept.success).toBe(true);
    expect(fs.readFileSync(configPath, "utf8")).toContain("# user edit");

    const forced = runInit({ cwd: testDir, stack: "typescript", force: true });
    expect(forced.success).toBe(true);
    expect(fs.readFileSync(configPath, "utf8")).not.toContain("# user edit");
  });

  it("never clobbers an existing perfgym.toml unless --force", () => {
    touch("package.json", "{}");
    expect(runInit({ cwd: testDir, stack: "typescript" }).success).toBe(true);
    const gateConfigPath = path.join(testDir, GATE_CONFIG_PATH);
    fs.appendFileSync(gateConfigPath, '\n[[steps]]\nname = "custom-eslint"\n', "utf8");

    const kept = runInit({ cwd: testDir, stack: "typescript" });
    expect(kept.success).toBe(true);
    expect(fs.readFileSync(gateConfigPath, "utf8")).toContain("custom-eslint");

    const forced = runInit({ cwd: testDir, stack: "typescript", force: true });
    expect(forced.success).toBe(true);
    expect(fs.readFileSync(gateConfigPath, "utf8")).not.toContain("custom-eslint");
  });

  it("refuses a stack change that would keep another stack's untouched gate config", () => {
    touch("package.json", "{}");
    expect(runInit({ cwd: testDir, stack: "typescript" }).success).toBe(true);
    touch("pyproject.toml", "[project]\nname = \"example\"\n");

    const refused = runInit({ cwd: testDir, stack: "auto" });
    expect(refused.success).toBe(false);
    expect(refused.message).toContain("perfgym.toml");
    expect(refused.message).toContain("--force");

    const forced = runInit({ cwd: testDir, stack: "auto", force: true });
    expect(forced.success).toBe(true);
    expect(fs.readFileSync(path.join(testDir, GATE_CONFIG_PATH), "utf8")).toContain("backend-ast-guards");
  });

  it("keeps the legacy init behaviour when no stack is requested", () => {
    const res = runInit({ cwd: testDir });

    expect(res.success).toBe(true);
    expect(fs.existsSync(path.join(testDir, ".perfgym.yaml"))).toBe(true);
    expect(fs.existsSync(path.join(testDir, "perfgym.toml"))).toBe(false);
    expect(fs.existsSync(path.join(testDir, MANIFEST_PATH))).toBe(false);
  });

  it("rejects an unknown stack without writing", () => {
    const res = runInit({ cwd: testDir, stack: "ruby" as never });
    expect(res.success).toBe(false);
    expect(res.message).toContain("Unknown --stack 'ruby'");
    expect(walkFiles(testDir)).toEqual([]);
  });

  it("detects checksum drift after a scaffolded file changes", () => {
    touch("package.json", "{}");
    expect(runInit({ cwd: testDir, stack: "typescript" }).success).toBe(true);
    fs.appendFileSync(path.join(testDir, "perfgym_gate.py"), "# tampered\n", "utf8");

    const verification = verifyManifestChecksums(testDir);
    expect(verification.ok).toBe(false);
    expect(verification.mismatches.map((mismatch) => mismatch.path)).toEqual(["perfgym_gate.py"]);
  });

  it("treats CRLF checkouts as unchanged in the clobber check and checksum verification", () => {
    touch("package.json", "{}");
    expect(runInit({ cwd: testDir, stack: "typescript" }).success).toBe(true);

    // Simulate a `core.autocrlf=true` checkout of the committed scaffold.
    const rulePath = path.join(testDir, "rules", "ts-single-owner.yml");
    const crlfRule = fs.readFileSync(rulePath, "utf8").replace(/\r?\n/g, "\r\n");
    fs.writeFileSync(rulePath, crlfRule, "utf8");

    const rerun = runInit({ cwd: testDir, stack: "typescript" });
    expect(rerun.success).toBe(true);
    expect((rerun.files ?? []).every((file) => file.action === "skip")).toBe(true);
    expect(verifyManifestChecksums(testDir).ok).toBe(true);

    // A CRLF manifest is not rewritten either.
    const manifestFile = path.join(testDir, MANIFEST_PATH);
    const crlfManifest = fs.readFileSync(manifestFile, "utf8").replace(/\r?\n/g, "\r\n");
    fs.writeFileSync(manifestFile, crlfManifest, "utf8");
    expect(runInit({ cwd: testDir, stack: "typescript" }).success).toBe(true);
    expect(fs.readFileSync(manifestFile, "utf8")).toBe(crlfManifest);
  });

  it("reports the manifest path with POSIX separators on every platform", () => {
    touch("package.json", "{}");
    const res = runInit({ cwd: testDir, stack: "typescript", dryRun: true });
    expect(res.manifestPath).toBe(".perfgym/manifest.toml");
    expect(res.manifestPath).not.toContain("\\");
  });

  it("auto keeps the shared language detection when no Node/Python manifest exists", () => {
    touch("Cargo.toml", "");
    // No Rust lint pack exists yet, so the scaffold stays TypeScript...
    expect(detectInitStack(testDir)).toBe("typescript");
    // ...but the starter config matches plain `perfgym init` (rust).
    const res = runInit({ cwd: testDir, stack: "auto", dryRun: true });
    expect(res.stack).toBe("typescript");
    expect(res.config?.target.language).toBe("rust");
  });

  const pythonCmd = findPython();
  const ruffAvailable = hasRuff();

  it.skipIf(pythonCmd === null || !ruffAvailable)(
    "python: scaffolds src/ so the generated gate is green right after init",
    () => {
      touch("pyproject.toml", "");
      expect(runInit({ cwd: testDir, stack: "python" }).success).toBe(true);
      expect(fs.existsSync(path.join(testDir, "src", "__init__.py"))).toBe(true);

      const res = spawnSync(pythonCmd as string, ["perfgym_gate.py", "--config", "perfgym.toml"], {
        cwd: testDir,
        encoding: "utf8",
        timeout: 60000,
      });
      expect(res.status, res.stdout + res.stderr).toBe(0);
      expect(res.stdout).toContain("[PASS] py-ruff");
      expect(res.stdout).toContain("[PASS] py-ast-guards");
    },
  );

  it("fullstack: scaffolds starter sources for both sides", () => {
    touch("package.json", "{}");
    touch("pyproject.toml", "");
    expect(runInit({ cwd: testDir, stack: "fullstack" }).success).toBe(true);
    expect(fs.existsSync(path.join(testDir, "frontend", "src", "main.ts"))).toBe(true);
    expect(fs.existsSync(path.join(testDir, "backend", "src", "__init__.py"))).toBe(true);
  });

  const astGrepAvailable = hasAstGrep();

  it.skipIf(pythonCmd === null || !ruffAvailable || !astGrepAvailable)(
    "fullstack: the generated gate is green right after init",
    () => {
      touch("package.json", "{}");
      touch("pyproject.toml", "");
      expect(runInit({ cwd: testDir, stack: "fullstack" }).success).toBe(true);

      const res = spawnSync(pythonCmd as string, ["perfgym_gate.py", "--config", "perfgym.toml"], {
        cwd: testDir,
        encoding: "utf8",
        timeout: 60000,
        env: process.env,
      });
      expect(res.status, res.stdout + res.stderr).toBe(0);
      expect(res.stdout).toContain("[PASS] frontend-ast-grep");
      expect(res.stdout).toContain("[PASS] backend-ruff");
      expect(res.stdout).toContain("[PASS] backend-ast-guards");
    },
  );
});
