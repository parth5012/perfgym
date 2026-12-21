import { describe, it, expect } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const repoRoot = path.resolve(import.meta.dirname, "..");
const gateDir = path.join(repoRoot, "packages/lint-packs/templates/gate");
const gateScript = path.join(gateDir, "perfgym_gate.py");
const tsPackDir = path.join(repoRoot, "packages/lint-packs/typescript");
const pyPackDir = path.join(repoRoot, "packages/lint-packs/python");

// Resolve a working Python interpreter: some hosts ship a broken `python3`
// stub (e.g. the Windows Store alias) while `python` works.
const pythonBin =
  ["python3", "python"].find(
    (bin) => spawnSync(bin, ["-c", "import sys"], { encoding: "utf8", timeout: 5000 }).status === 0,
  ) ?? "python3";

// On Windows the npm `ast-grep` bin shim is a shell script that Python's
// subprocess cannot execute. Prefer the real platform executable's directory
// on PATH so the gate's ast-grep step runs on every host.
function astGrepExeDir(): string | null {
  if (process.platform !== "win32") return null;
  const pnpmDir = path.join(repoRoot, "node_modules/.pnpm");
  if (!existsSync(pnpmDir)) return null;
  for (const entry of readdirSync(pnpmDir)) {
    if (!entry.startsWith("@ast-grep+cli-win32")) continue;
    const candidate = path.join(pnpmDir, entry, "node_modules/@ast-grep/cli-win32-x64-msvc");
    if (existsSync(path.join(candidate, "ast-grep.exe"))) return candidate;
  }
  return null;
}
const astGrepDir = astGrepExeDir();
if (astGrepDir) process.env.PATH = `${astGrepDir}${path.delimiter}${process.env.PATH ?? ""}`;

function hasRuff(): boolean {
  const direct = spawnSync("ruff", ["--version"], { encoding: "utf8", timeout: 5000 });
  if (direct.status === 0) return true;
  const uvx = spawnSync("uvx", ["ruff", "--version"], { encoding: "utf8", timeout: 10000 });
  return uvx.status === 0;
}

function initGitProject(dir: string): void {
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@perfgym.local"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "PerfGym Test"], { cwd: dir });
}

function commitAll(dir: string, message: string): void {
  execFileSync("git", ["add", "-A"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", message], { cwd: dir });
}

function runGateCli(dir: string, extraArgs: string[] = []) {
  return spawnSync(pythonBin, [path.join(dir, "perfgym_gate.py"), "--root", dir, "--format", "json", ...extraArgs], {
    encoding: "utf8",
    timeout: 20000,
  });
}

describe("Generic gate engine & templates (#121)", () => {
  const ruffAvailable = hasRuff();

  it("includes shims, pre-commit template, GitHub workflow template, and README", () => {
    expect(existsSync(path.join(gateDir, "perfgym_gate.py"))).toBe(true);
    expect(existsSync(path.join(gateDir, "perfgym.toml.tmpl"))).toBe(true);
    expect(existsSync(path.join(gateDir, "shims/gate.sh"))).toBe(true);
    expect(existsSync(path.join(gateDir, "shims/gate-ts.sh"))).toBe(true);
    expect(existsSync(path.join(gateDir, "shims/gate-py.sh"))).toBe(true);
    expect(existsSync(path.join(gateDir, ".pre-commit-config.yaml.tmpl"))).toBe(true);
    expect(existsSync(path.join(gateDir, "ci-gate.yml.tmpl"))).toBe(true);
    expect(readFileSync(path.join(gateDir, "README.md"), "utf8")).toContain("Exit Code");
  });

  it("exits 0 on clean sample project via shim, exits 1 on bad code & lowered floor, exits 2 on misconfiguration", () => {
    const tmpDir = mkdtempSync(path.join(tmpdir(), "perfgym-gate-e2e-"));
    try {
      initGitProject(tmpDir);
      mkdirSync(path.join(tmpDir, "src"), { recursive: true });
      mkdirSync(path.join(tmpDir, "scripts"), { recursive: true });

      cpSync(gateScript, path.join(tmpDir, "perfgym_gate.py"));
      cpSync(path.join(gateDir, "shims/gate.sh"), path.join(tmpDir, "scripts/gate.sh"));
      cpSync(path.join(tsPackDir, "sgconfig.yml"), path.join(tmpDir, "sgconfig.yml"));
      cpSync(path.join(tsPackDir, "rules"), path.join(tmpDir, "rules"), { recursive: true });
      cpSync(path.join(pyPackDir, "ast_guards.py"), path.join(tmpDir, "ast_guards.py"));

      writeFileSync(
        path.join(tmpDir, "perfgym.toml"),
        [
          "[floors]",
          "min_score = 90",
          "",
          "[[steps]]",
          'name = "ts-ast"',
          'kind = "ast-grep"',
          'config = "sgconfig.yml"',
          'paths = ["src"]',
          "",
          "[[steps]]",
          'name = "py-guards"',
          'kind = "python-ast"',
          'script = "ast_guards.py"',
          'paths = ["src"]',
          "",
        ].join("\n"),
      );
      writeFileSync(path.join(tmpDir, "src/clean.ts"), "export const ok = (x: number): number => x + 1;\n");
      writeFileSync(path.join(tmpDir, "src/clean.py"), "def ok(x: int) -> int:\n    return x + 1\n");
      commitAll(tmpDir, "initial clean commit");

      // 1. Green via thin shim
      const shimRun = spawnSync("bash", [path.join(tmpDir, "scripts/gate.sh"), "--format", "json"], {
        encoding: "utf8",
        timeout: 20000,
      });
      expect(shimRun.status).toBe(0);
      expect((JSON.parse(shimRun.stdout) as { passed: boolean }).passed).toBe(true);

      // 2. Seeded bad TS + Python code -> exit 1
      writeFileSync(path.join(tmpDir, "src/clean.ts"), "export let badGlobal = 1;\n");
      writeFileSync(path.join(tmpDir, "src/clean.py"), "def bad(session):\n    session.commit()\n");
      const badRun = runGateCli(tmpDir);
      expect(badRun.status).toBe(1);
      const badReport = JSON.parse(badRun.stdout) as { passed: boolean; steps: Array<{ passed: boolean }> };
      expect(badReport.passed).toBe(false);
      expect(badReport.steps.every((s) => !s.passed)).toBe(true);

      // Restore clean code, then lower floor -> exit 1
      writeFileSync(path.join(tmpDir, "src/clean.ts"), "export const ok = (x: number): number => x + 1;\n");
      writeFileSync(path.join(tmpDir, "src/clean.py"), "def ok(x: int) -> int:\n    return x + 1\n");
      writeFileSync(
        path.join(tmpDir, "perfgym.toml"),
        readFileSync(path.join(tmpDir, "perfgym.toml"), "utf8").replace("min_score = 90", "min_score = 85"),
      );
      const floorRun = runGateCli(tmpDir);
      expect(floorRun.status).toBe(1);
      const floorReport = JSON.parse(floorRun.stdout) as { floor_errors: string[] };
      expect(floorReport.floor_errors[0]).toContain("min_score");

      // 3. Misconfigurations -> exit 2
      const missingCfg = runGateCli(tmpDir, ["--config", "missing.toml"]);
      expect(missingCfg.status).toBe(2);

      writeFileSync(path.join(tmpDir, "broken.toml"), "invalid = [unclosed\n");
      const badToml = runGateCli(tmpDir, ["--config", "broken.toml"]);
      expect(badToml.status).toBe(2);

      writeFileSync(
        path.join(tmpDir, "bad-kind.toml"),
        '[[steps]]\nname = "x"\nkind = "unknown-kind"\n',
      );
      const badKind = runGateCli(tmpDir, ["--config", "bad-kind.toml"]);
      expect(badKind.status).toBe(2);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it.skipIf(!ruffAvailable)("supports changed-lines Ruff mode and external floors_file monotonic check", () => {
    const tmpDir = mkdtempSync(path.join(tmpdir(), "perfgym-gate-ruff-"));
    try {
      initGitProject(tmpDir);
      mkdirSync(path.join(tmpDir, "src"), { recursive: true });
      cpSync(gateScript, path.join(tmpDir, "perfgym_gate.py"));
      cpSync(path.join(pyPackDir, "ruff.base.toml"), path.join(tmpDir, "ruff.base.toml"));

      writeFileSync(path.join(tmpDir, "floors.json"), JSON.stringify({ min_coverage: 80 }, null, 2));
      writeFileSync(
        path.join(tmpDir, "perfgym.toml"),
        [
          "[gate]",
          'floors_file = "floors.json"',
          "",
          "[[steps]]",
          'name = "ruff-changed"',
          'kind = "ruff"',
          'config = "ruff.base.toml"',
          'paths = ["src"]',
          "changed_lines_only = true",
          "",
        ].join("\n"),
      );
      // Pre-existing unused import on line 1 committed in HEAD
      writeFileSync(
        path.join(tmpDir, "src/legacy.py"),
        "import json\n\n\ndef add(a: int, b: int) -> int:\n    return a + b\n",
      );
      commitAll(tmpDir, "baseline with legacy issue");

      // Edit line 5 cleanly -> legacy line 1 must NOT fail changed-lines Ruff mode
      writeFileSync(
        path.join(tmpDir, "src/legacy.py"),
        "import json\n\n\ndef add(a: int, b: int) -> int:\n    return a + b + 0\n",
      );
      const cleanChange = runGateCli(tmpDir);
      expect(cleanChange.status).toBe(0);

      // Introduce an issue on a changed line -> MUST fail with exit 1
      writeFileSync(
        path.join(tmpDir, "src/legacy.py"),
        "import json\n\n\ndef add(a: int, b: int) -> object:\n    return eval('1')\n",
      );
      const dirtyChange = runGateCli(tmpDir);
      expect(dirtyChange.status).toBe(1);

      // Fix code, then lower floor in external floors.json -> MUST fail with exit 1
      writeFileSync(
        path.join(tmpDir, "src/legacy.py"),
        "import json\n\n\ndef add(a: int, b: int) -> int:\n    return a + b\n",
      );
      writeFileSync(path.join(tmpDir, "floors.json"), JSON.stringify({ min_coverage: 75 }, null, 2));
      const loweredExt = runGateCli(tmpDir);
      expect(loweredExt.status).toBe(1);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("catches deleted [floors]/floors_file, normalises ./perfgym.toml, rejects invalid --base-ref with exit 2, and works in subdir --root", () => {
    const tmpDir = mkdtempSync(path.join(tmpdir(), "perfgym-gate-edge-"));
    try {
      initGitProject(tmpDir);
      const pkgDir = path.join(tmpDir, "packages/svc");
      mkdirSync(path.join(pkgDir, "src"), { recursive: true });
      cpSync(gateScript, path.join(pkgDir, "perfgym_gate.py"));
      cpSync(path.join(pyPackDir, "ast_guards.py"), path.join(pkgDir, "ast_guards.py"));
      writeFileSync(path.join(pkgDir, "floors.json"), JSON.stringify({ min_coverage: 80 }));
      writeFileSync(
        path.join(pkgDir, "perfgym.toml"),
        [
          "[gate]",
          'floors_file = "floors.json"',
          "",
          "[floors]",
          "min_score = 95",
          "",
          "[[steps]]",
          'name = "py-guards"',
          'kind = "python-ast"',
          'script = "ast_guards.py"',
          'paths = ["src"]',
          "",
        ].join("\n"),
      );
      writeFileSync(path.join(pkgDir, "src/app.py"), "def ok() -> int:\n    return 1\n");
      commitAll(tmpDir, "monorepo pkg clean");

      // Normalised ./perfgym.toml works cleanly
      const cleanRel = spawnSync(
        pythonBin,
        [path.join(pkgDir, "perfgym_gate.py"), "--root", pkgDir, "--config", "./perfgym.toml", "--format", "json"],
        { encoding: "utf8" },
      );
      expect(cleanRel.status).toBe(0);

      // Removing [floors] and gate.floors_file must still fail monotonic check (exit 1)
      writeFileSync(
        path.join(pkgDir, "perfgym.toml"),
        ['[[steps]]', 'name = "py-guards"', 'kind = "python-ast"', 'script = "ast_guards.py"', 'paths = ["src"]'].join("\n") + "\n",
      );
      const removedFloors = spawnSync(
        pythonBin,
        [path.join(pkgDir, "perfgym_gate.py"), "--root", pkgDir, "--config", "./perfgym.toml", "--format", "json"],
        { encoding: "utf8" },
      );
      expect(removedFloors.status).toBe(1);
      const remJson = JSON.parse(removedFloors.stdout) as { floor_errors: string[] };
      expect(remJson.floor_errors.some((e) => e.includes("min_score"))).toBe(true);
      expect(remJson.floor_errors.some((e) => e.includes("min_coverage"))).toBe(true);


      // Invalid explicit --base-ref even without changed_lines_only Ruff step must exit 2
      const badFloorRef = spawnSync(
        pythonBin,
        [path.join(pkgDir, "perfgym_gate.py"), "--root", pkgDir, "--base-ref", "origin/missing-ref", "--format", "json"],
        { encoding: "utf8" },
      );
      expect(badFloorRef.status).toBe(2);

      // Dotfile floors_file (.floors.json) preserves leading dot during git show
      writeFileSync(path.join(pkgDir, ".floors.json"), JSON.stringify({ min_dot: 70 }));
      writeFileSync(
        path.join(pkgDir, "perfgym.toml"),
        [
          "[gate]",
          'floors_file = ".floors.json"',
          "[[steps]]",
          'name = "py-guards"',
          'kind = "python-ast"',
          'script = "ast_guards.py"',
          'paths = ["src"]',
        ].join("\n") + "\n",
      );
      commitAll(tmpDir, "commit dotfile floors");
      writeFileSync(path.join(pkgDir, ".floors.json"), JSON.stringify({ min_dot: 60 }));
      const dotLowered = spawnSync(
        pythonBin,
        [path.join(pkgDir, "perfgym_gate.py"), "--root", pkgDir, "--format", "json"],
        { encoding: "utf8" },
      );
      expect(dotLowered.status).toBe(1);

      // Missing --base-ref with changed_lines_only Ruff step exits 2 (not silent 0)
      if (ruffAvailable) {
        cpSync(path.join(pyPackDir, "ruff.base.toml"), path.join(pkgDir, "ruff.base.toml"));
        writeFileSync(
          path.join(pkgDir, "perfgym.toml"),
          [
            "[[steps]]",
            'name = "ruff"',
            'kind = "ruff"',
            'config = "ruff.base.toml"',
            'paths = ["src"]',
            "changed_lines_only = true",
          ].join("\n") + "\n",
        );
        const badRef = spawnSync(
          pythonBin,
          [path.join(pkgDir, "perfgym_gate.py"), "--root", pkgDir, "--base-ref", "origin/nonexistent", "--format", "json"],
          { encoding: "utf8" },
        );
        expect(badRef.status).toBe(2);
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("emits ASCII headline and safe UTF-8 output under cp1252 and streams without reconfigure (#163)", () => {
    const tmpDir = mkdtempSync(path.join(tmpdir(), "perfgym-gate-utf8-"));
    try {
      cpSync(gateScript, path.join(tmpDir, "perfgym_gate.py"));
      const noopStep = [
        "[[steps]]",
        'name = "noop"',
        'kind = "command"',
        `command = "${pythonBin.replaceAll("\\", "\\\\")} -c 'print(1)'"`,
        "",
      ].join("\n");
      writeFileSync(path.join(tmpDir, "perfgym.toml"), noopStep, "utf8");

      // 1. Default text output under PYTHONIOENCODING=cp1252 must be clean ASCII in the headline
      const cp1252Run = spawnSync(pythonBin, [path.join(tmpDir, "perfgym_gate.py"), "--root", tmpDir], {
        env: { ...process.env, PYTHONIOENCODING: "cp1252" },
        encoding: "buffer",
        timeout: 15000,
      });
      expect(cp1252Run.status, cp1252Run.stderr.toString("utf8")).toBe(0);
      const utf8Out = cp1252Run.stdout.toString("utf8");
      const latin1Out = cp1252Run.stdout.toString("latin1");
      const headline = utf8Out.split(/\r?\n/)[0];
      expect(headline).toBe("PerfGym Gate (PASSED) - perfgym.toml");
      expect(latin1Out.split(/\r?\n/)[0]).toBe("PerfGym Gate (PASSED) - perfgym.toml");
      expect(utf8Out).not.toContain("\u2014");
      expect(utf8Out).not.toContain("\ufffd");

      // 2. Non-cp1252 character in config path must not raise UnicodeEncodeError under cp1252
      const unicodeCfg = "perfgym-\u03c0.toml";
      writeFileSync(path.join(tmpDir, unicodeCfg), noopStep, "utf8");
      const unicodeRun = spawnSync(
        pythonBin,
        [path.join(tmpDir, "perfgym_gate.py"), "--root", tmpDir, "--config", unicodeCfg],
        {
          env: { ...process.env, PYTHONIOENCODING: "cp1252" },
          encoding: "utf8",
          timeout: 15000,
        },
      );
      expect(unicodeRun.status, unicodeRun.stderr).toBe(0);
      expect(unicodeRun.stdout).toContain("PerfGym Gate (PASSED) - perfgym-\u03c0.toml");

      // 3. Streams without .reconfigure() (e.g. io.StringIO) must not crash
      const stringIoCheck = spawnSync(
        pythonBin,
        [
          "-c",
          [
            "import contextlib, io, sys",
            `sys.path.insert(0, ${JSON.stringify(tmpDir)})`,
            "import perfgym_gate",
            "out, err = io.StringIO(), io.StringIO()",
            "with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):",
            `    code = perfgym_gate.main(["--root", ${JSON.stringify(tmpDir)}])`,
            "assert code == 0, (code, err.getvalue())",
            'assert out.getvalue().splitlines()[0] == "PerfGym Gate (PASSED) - perfgym.toml", out.getvalue()',
          ].join("\n"),
        ],
        { encoding: "utf8", timeout: 15000 },
      );
      expect(stringIoCheck.status, stringIoCheck.stderr).toBe(0);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("reports an actionable PATH error when ast-grep is missing and preserves exit 2 for other missing executables (#164)", () => {
    const tmpDir = mkdtempSync(path.join(tmpdir(), "perfgym-gate-missing-bin-"));
    try {
      cpSync(gateScript, path.join(tmpDir, "perfgym_gate.py"));
      writeFileSync(path.join(tmpDir, "sgconfig.yml"), "ruleDirs:\n  - rules\n", "utf8");
      writeFileSync(
        path.join(tmpDir, "perfgym.toml"),
        [
          "[[steps]]",
          'name = "ts-ast"',
          'kind = "ast-grep"',
          'config = "sgconfig.yml"',
          'paths = ["."]',
          "",
        ].join("\n"),
        "utf8",
      );

      // Omit any PATH directory holding an ast-grep binary (even after module-load injection)
      const filteredPath = (process.env.PATH ?? "")
        .split(path.delimiter)
        .filter((dir) => {
          if (!dir) return false;
          return !["ast-grep", "ast-grep.exe", "ast-grep.cmd"].some((bin) =>
            existsSync(path.join(dir, bin)),
          );
        })
        .join(path.delimiter);
      const envNoAstGrep: NodeJS.ProcessEnv = {};
      for (const [key, value] of Object.entries(process.env)) {
        if (key.toUpperCase() !== "PATH") envNoAstGrep[key] = value;
      }
      envNoAstGrep.PATH = filteredPath;

      // Text output
      const textRun = spawnSync(pythonBin, [path.join(tmpDir, "perfgym_gate.py"), "--root", tmpDir], {
        env: envNoAstGrep,
        encoding: "utf8",
        timeout: 15000,
      });
      expect(textRun.status).toBe(2);
      expect(textRun.stderr).toContain("ast-grep");
      expect(textRun.stderr).toContain("@ast-grep/cli");
      expect(textRun.stderr).toContain("ast-grep.exe");
      expect(textRun.stderr).toContain("PATH");
      expect(textRun.stderr).toContain("pnpm .bin");
      expect(textRun.stderr).not.toContain("WinError");

      // JSON output
      const jsonRun = spawnSync(
        pythonBin,
        [path.join(tmpDir, "perfgym_gate.py"), "--root", tmpDir, "--format", "json"],
        { env: envNoAstGrep, encoding: "utf8", timeout: 15000 },
      );
      expect(jsonRun.status).toBe(2);
      const payload = JSON.parse(jsonRun.stdout) as { passed: boolean; exit_code: number; error: string };
      expect(payload.passed).toBe(false);
      expect(payload.exit_code).toBe(2);
      expect(payload.error).toContain("@ast-grep/cli");
      expect(payload.error).toContain("ast-grep.exe");
      expect(payload.error).toContain("PATH");
      expect(payload.error).not.toContain("WinError");

      // Non-ast-grep missing executable keeps exit 2 and clear message
      writeFileSync(
        path.join(tmpDir, "missing-cmd.toml"),
        [
          "[[steps]]",
          'name = "missing-bin"',
          'kind = "command"',
          'command = "definitely-not-a-real-perfgym-binary --version"',
          "",
        ].join("\n"),
        "utf8",
      );
      const otherRun = spawnSync(
        pythonBin,
        [path.join(tmpDir, "perfgym_gate.py"), "--root", tmpDir, "--config", "missing-cmd.toml"],
        { env: envNoAstGrep, encoding: "utf8", timeout: 15000 },
      );
      expect(otherRun.status).toBe(2);
      expect(otherRun.stderr).toContain("Failed to execute 'definitely-not-a-real-perfgym-binary'");
      expect(otherRun.stderr).not.toContain("@ast-grep/cli");
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
