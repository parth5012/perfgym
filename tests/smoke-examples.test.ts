import { describe, it, expect } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const repoRoot = path.resolve(import.meta.dirname, "..");

function hasAstGrep(): boolean {
  const res = spawnSync("ast-grep", ["--version"], { encoding: "utf8", timeout: 5000 });
  return res.status === 0;
}

function hasRuff(): boolean {
  const direct = spawnSync("ruff", ["--version"], { encoding: "utf8", timeout: 5000 });
  if (direct.status === 0) return true;
  const uvx = spawnSync("uvx", ["ruff", "--version"], { encoding: "utf8", timeout: 10000 });
  return uvx.status === 0;
}

function initCleanExampleCopy(exampleName: string): string {
  const tmpDir = mkdtempSync(path.join(tmpdir(), `perfgym-smoke-${exampleName}-`));
  cpSync(path.join(repoRoot, "examples", exampleName), tmpDir, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: tmpDir });
  execFileSync("git", ["config", "user.email", "smoke@perfgym.local"], { cwd: tmpDir });
  execFileSync("git", ["config", "user.name", "Smoke Test"], { cwd: tmpDir });
  execFileSync("git", ["add", "-A"], { cwd: tmpDir });
  execFileSync("git", ["commit", "-q", "-m", "clean baseline"], { cwd: tmpDir });
  return tmpDir;
}

describe("Example smoke projects (#122)", () => {
  const ruffAvailable = hasRuff();
  const astGrepAvailable = hasAstGrep();

  it("keeps copied-in pack & gate files in sync with packages/lint-packs/ and provides READMEs", () => {
    const pairs: Array<[string, string]> = [
      ["examples/minimal-ts/sgconfig.yml", "packages/lint-packs/typescript/sgconfig.yml"],
      ["examples/minimal-ts/perfgym_gate.py", "packages/lint-packs/templates/gate/perfgym_gate.py"],
      ["examples/minimal-ts/scripts/gate-ts.sh", "packages/lint-packs/templates/gate/shims/gate-ts.sh"],
      ["examples/minimal-py/ruff.base.toml", "packages/lint-packs/python/ruff.base.toml"],
      ["examples/minimal-py/ast_guards.py", "packages/lint-packs/python/ast_guards.py"],
      ["examples/minimal-py/perfgym_gate.py", "packages/lint-packs/templates/gate/perfgym_gate.py"],
      ["examples/minimal-py/scripts/gate-py.sh", "packages/lint-packs/templates/gate/shims/gate-py.sh"],
      ["examples/full-stack/sgconfig.yml", "packages/lint-packs/typescript/sgconfig.yml"],
      ["examples/full-stack/ruff.base.toml", "packages/lint-packs/python/ruff.base.toml"],
      ["examples/full-stack/ast_guards.py", "packages/lint-packs/python/ast_guards.py"],
      ["examples/full-stack/perfgym_gate.py", "packages/lint-packs/templates/gate/perfgym_gate.py"],
      ["examples/full-stack/scripts/gate.sh", "packages/lint-packs/templates/gate/shims/gate.sh"],
    ];
    for (const [exPath, srcPath] of pairs) {
      expect(readFileSync(path.join(repoRoot, exPath), "utf8")).toBe(
        readFileSync(path.join(repoRoot, srcPath), "utf8"),
      );
    }
    for (const ex of ["minimal-ts", "minimal-py", "full-stack"]) {
      expect(existsSync(path.join(repoRoot, "examples", ex, "README.md"))).toBe(true);
      expect(existsSync(path.join(repoRoot, "examples", ex, "perfgym.toml"))).toBe(true);
    }
  });

  it.skipIf(!astGrepAvailable)("minimal-ts: gate green on clean code, red (ts-single-owner) on seeded bad code", () => {
    const tmpDir = initCleanExampleCopy("minimal-ts");
    try {
      const green = spawnSync("bash", [path.join(tmpDir, "scripts/gate-ts.sh"), "--format", "json"], {
        encoding: "utf8",
        timeout: 15000,
      });
      expect(green.status).toBe(0);
      expect((JSON.parse(green.stdout) as { passed: boolean }).passed).toBe(true);

      writeFileSync(path.join(tmpDir, "src/index.ts"), "export let leaked = 1;\n");
      const red = spawnSync("bash", [path.join(tmpDir, "scripts/gate-ts.sh"), "--format", "json"], {
        encoding: "utf8",
        timeout: 15000,
      });
      expect(red.status).toBe(1);
      const report = JSON.parse(red.stdout) as { passed: boolean; steps: Array<{ summary: string }> };
      expect(report.passed).toBe(false);
      expect(report.steps[0]?.summary).toContain("ts-single-owner");
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it.skipIf(!ruffAvailable)("minimal-py: gate green on clean code, red (py-commit-outside-owner) on seeded bad code", () => {
    const tmpDir = initCleanExampleCopy("minimal-py");
    try {
      const green = spawnSync("bash", [path.join(tmpDir, "scripts/gate-py.sh"), "--format", "json"], {
        encoding: "utf8",
        timeout: 15000,
      });
      expect(green.status).toBe(0);
      expect((JSON.parse(green.stdout) as { passed: boolean }).passed).toBe(true);

      writeFileSync(
        path.join(tmpDir, "src/service.py"),
        "from typing import Any\n\n\ndef bad_commit(session: Any) -> None:\n    session.commit()\n",
      );
      const red = spawnSync("bash", [path.join(tmpDir, "scripts/gate-py.sh"), "--format", "json"], {
        encoding: "utf8",
        timeout: 15000,
      });
      expect(red.status).toBe(1);
      const report = JSON.parse(red.stdout) as { passed: boolean; steps: Array<{ name: string; summary: string }> };
      expect(report.passed).toBe(false);
      expect(report.steps.find((s) => s.name === "py-ast-guards")?.summary).toContain("py-commit-outside-owner");
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it.skipIf(!ruffAvailable || !astGrepAvailable)("full-stack: gate green on clean code, red (ts-empty-catch + py-db-call-in-loop) on seeded bad code", () => {
    const tmpDir = initCleanExampleCopy("full-stack");
    try {
      const green = spawnSync("bash", [path.join(tmpDir, "scripts/gate.sh"), "--format", "json"], {
        encoding: "utf8",
        timeout: 15000,
      });
      expect(green.status).toBe(0);
      expect((JSON.parse(green.stdout) as { passed: boolean }).passed).toBe(true);

      writeFileSync(
        path.join(tmpDir, "frontend/src/index.ts"),
        "export function bad(): void {\n  try { Math.random(); } catch (e) {}\n}\n",
      );
      writeFileSync(
        path.join(tmpDir, "backend/src/app.py"),
        "from typing import Any\n\n\ndef bad_loop(session: Any, ids: list[str]) -> list[Any]:\n    return [session.get(i) for i in ids]\n",
      );
      const red = spawnSync("bash", [path.join(tmpDir, "scripts/gate.sh"), "--format", "json"], {
        encoding: "utf8",
        timeout: 15000,
      });
      expect(red.status).toBe(1);
      const report = JSON.parse(red.stdout) as { passed: boolean; steps: Array<{ name: string; summary: string }> };
      expect(report.passed).toBe(false);
      expect(report.steps.find((s) => s.name === "frontend-ast-grep")?.summary).toContain("ts-empty-catch");
      expect(report.steps.find((s) => s.name === "backend-ast-guards")?.summary).toContain("py-db-call-in-loop");
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
