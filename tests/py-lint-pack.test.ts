import { describe, it, expect } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const repoRoot = path.resolve(import.meta.dirname, "..");
const packDir = path.join(repoRoot, "packages/lint-packs/python");

function resolveRuffRunner(): { cmd: string; prefix: string[] } | null {
  const direct = spawnSync("ruff", ["--version"], { encoding: "utf8", timeout: 5000 });
  if (direct.status === 0) return { cmd: "ruff", prefix: [] };
  const uvx = spawnSync("uvx", ["ruff", "--version"], { encoding: "utf8", timeout: 10000 });
  if (uvx.status === 0) return { cmd: "uvx", prefix: ["ruff"] };
  return null;
}

/** Windows has no `python3` shim; prefer it when present and fall back to `python`. */
function resolvePython(): string {
  for (const candidate of ["python3", "python"]) {
    const probe = spawnSync(candidate, ["--version"], { encoding: "utf8", timeout: 5000 });
    if (probe.status === 0) return candidate;
  }
  throw new Error("Python interpreter not found (tried python3, python)");
}

const pythonBin = resolvePython();

describe("Python lint pack (perfgym:python-lint)", () => {
  it("documents stable rule IDs, select-set rationale, and engine choice across manifest and README", () => {
    const manifest = JSON.parse(readFileSync(path.join(packDir, "manifest.json"), "utf8")) as {
      id: string;
      ruffConfig: string;
      guardsModule: string;
      guardsScript: string;
      rules: Array<{ id: string }>;
    };
    const readme = readFileSync(path.join(packDir, "README.md"), "utf8");

    expect(manifest.id).toBe("perfgym:python-lint");
    expect(existsSync(path.join(packDir, manifest.ruffConfig))).toBe(true);
    expect(existsSync(path.join(packDir, manifest.guardsScript))).toBe(true);
    expect(existsSync(path.join(packDir, manifest.guardsModule, "__init__.py"))).toBe(true);

    for (const rule of manifest.rules) {
      expect(readme).toContain(rule.id);
    }
    expect(readme).toContain("G001");
    expect(readme).toContain("Semgrep");
    expect(readme).toContain("extend");
  });

  it("validates ruff.base.toml via Python tomllib and excludes G001-G004", () => {
    const script = [
      "import tomllib, json, pathlib",
      `data = tomllib.loads(pathlib.Path(${JSON.stringify(path.join(packDir, "ruff.base.toml"))}).read_text())`,
      "print(json.dumps(data))",
    ].join("\n");
    const parsed = JSON.parse(execFileSync(pythonBin, ["-c", script], { encoding: "utf8" })) as {
      lint: { select: string[]; ignore: string[] };
    };
    for (const code of ["E", "F", "I", "UP", "B", "SIM", "RUF", "ASYNC", "C901", "TRY", "EM", "PGH"]) {
      expect(parsed.lint.select).toContain(code);
    }
    for (const gCode of ["G001", "G002", "G003", "G004"]) {
      expect(parsed.lint.ignore).toContain(gCode);
      expect(parsed.lint.select).not.toContain(gCode);
    }
  });

  it("AST guard library passes good samples and catches commit-outside-owner, db-call-in-loop, env-access", () => {
    const goodOut = execFileSync(
      pythonBin,
      [path.join(packDir, "ast_guards.py"), "--format", "json", path.join(packDir, "samples/good")],
      { encoding: "utf8", timeout: 10000 },
    );
    expect(JSON.parse(goodOut)).toEqual([]);

    const badRun = spawnSync(
      pythonBin,
      [path.join(packDir, "ast_guards.py"), "--format", "json", path.join(packDir, "samples/bad")],
      { encoding: "utf8", timeout: 10000 },
    );
    expect(badRun.status).toBe(1);
    const findings = JSON.parse(badRun.stdout) as Array<{ rule_id: string }>;
    expect(new Set(findings.map((f) => f.rule_id))).toEqual(
      new Set(["py-commit-outside-owner", "py-db-call-in-loop", "py-env-access"]),
    );

    const importOut = execFileSync(
      pythonBin,
      [
        "-c",
        [
          "import json, perfgym_py_guards as g",
          `hits = g.scan_paths([${JSON.stringify(path.join(packDir, "samples/bad"))}])`,
          "print(json.dumps([h.rule_id for h in hits]))",
        ].join("\n"),
      ],
      {
        cwd: packDir,
        env: { ...process.env, PYTHONPATH: packDir },
        encoding: "utf8",
        timeout: 10000,
      },
    );
    expect(new Set(JSON.parse(importOut) as string[])).toEqual(
      new Set(["py-commit-outside-owner", "py-db-call-in-loop", "py-env-access"]),
    );
  });

  it("ruff check with ruff.base.toml passes good samples (zero G001-G004 noise) and flags bad samples", () => {
    const runner = resolveRuffRunner();
    if (!runner) return;

    const ruffConfig = path.join(packDir, "ruff.base.toml");
    const goodRun = spawnSync(
      runner.cmd,
      [...runner.prefix, "check", "--config", ruffConfig, path.join(packDir, "samples/good")],
      { encoding: "utf8", timeout: 15000 },
    );
    expect(goodRun.status).toBe(0);

    const badRun = spawnSync(
      runner.cmd,
      [
        ...runner.prefix,
        "check",
        "--config",
        ruffConfig,
        "--output-format",
        "json",
        path.join(packDir, "samples/bad"),
      ],
      { encoding: "utf8", timeout: 15000 },
    );
    expect(badRun.status).toBe(1);
    const diagnostics = JSON.parse(badRun.stdout) as Array<{ code: string }>;
    const codes = new Set(diagnostics.map((d) => d.code));
    expect(codes.has("S307")).toBe(true);
    expect(codes.has("S110")).toBe(true);
    expect(codes.has("F401")).toBe(true);
    expect(codes.has("TRY003")).toBe(true);
    expect(codes.has("EM101")).toBe(true);
  });

  it("handles loop iterators vs comprehensions, path segment boundaries, imported env aliases, and missing paths", () => {
    const cases = {
      batched_iter: ["for row in session.scalars(q):\n    pass\n", "app/service.py"],
      list_comp: ["items = [session.get(i) for i in ids]\n", "app/service.py"],
      user_session_commit: ["session.commit()\n", "routes/user_session.py"],
      dotenv_env: ["import os\nx = os.getenv('K')\n", "services/dotenv.py"],
      rel_config_dir: ["import os\nx = os.getenv('K')\n", "config/database.py"],
      from_os_environ: ["from os import environ\nx = environ['K']\n", "app/routes.py"],
    };
    const pyScript = [
      "import json, sys, perfgym_py_guards as g",
      "cases = json.load(sys.stdin)",
      "print(json.dumps({k: [v.rule_id for v in g.scan_source(src, fp)] for k, (src, fp) in cases.items()}))",
    ].join("\n");
    const out = JSON.parse(
      execFileSync(pythonBin, ["-c", pyScript], {
        cwd: packDir,
        env: { ...process.env, PYTHONPATH: packDir },
        input: JSON.stringify(cases),
        encoding: "utf8",
      }),
    ) as Record<string, string[]>;
    expect(out.batched_iter).toEqual([]);
    expect(out.list_comp).toEqual(["py-db-call-in-loop"]);
    expect(out.user_session_commit).toEqual(["py-commit-outside-owner"]);
    expect(out.dotenv_env).toEqual(["py-env-access"]);
    expect(out.rel_config_dir).toEqual([]);
    expect(out.from_os_environ).toEqual(["py-env-access"]);

    const missing = spawnSync(
      pythonBin,
      [path.join(packDir, "ast_guards.py"), "--format", "json", path.join(packDir, "does_not_exist.py")],
      { encoding: "utf8" },
    );
    expect(missing.status).toBe(2);
  });

  it("keeps the committed Ruff pin artifacts current and idempotent (update-ruff flow)", () => {
    const script = path.join(packDir, "scripts/update_ruff.py");
    const check = spawnSync(pythonBin, [script, "--check"], { encoding: "utf8", timeout: 15000 });
    expect(check.status).toBe(0);
    expect(check.stdout).toContain("current");

    const pin = readFileSync(path.join(packDir, "perfgym_py_guards/_ruff_pin.py"), "utf8");
    const version = /^RUFF_VERSION = "([^"]+)"$/m.exec(pin)?.[1];
    expect(version).toBeTruthy();
    const ruffConfig = readFileSync(path.join(packDir, "ruff.base.toml"), "utf8");
    expect(ruffConfig).toContain(`required-version = ">=${version}"`);
  });

  it("falls back to the shipped guards when a shadowing ast_guards module lacks the API", () => {
    const shadowDir = mkdtempSync(path.join(tmpdir(), "perfgym-shadow-"));
    try {
      writeFileSync(path.join(shadowDir, "ast_guards.py"), "SHADOW = True\n");
      const out = execFileSync(
        pythonBin,
        [
          "-c",
          [
            "import json, perfgym_py_guards as g",
            "hits = g.scan_source('session.commit()\\n', 'app/routes.py')",
            "print(json.dumps([h.rule_id for h in hits]))",
          ].join("\n"),
        ],
        {
          cwd: shadowDir,
          env: { ...process.env, PYTHONPATH: packDir },
          encoding: "utf8",
          timeout: 10000,
        },
      );
      expect(JSON.parse(out)).toEqual(["py-commit-outside-owner"]);
    } finally {
      rmSync(shadowDir, { recursive: true, force: true });
    }
  });

  it("normalizes orphan pin comments so update-ruff converges on the second run", () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), "perfgym-pin-"));
    try {
      mkdirSync(path.join(tempDir, "scripts"));
      mkdirSync(path.join(tempDir, "perfgym_py_guards"));
      copyFileSync(
        path.join(packDir, "scripts/update_ruff.py"),
        path.join(tempDir, "scripts/update_ruff.py"),
      );
      copyFileSync(
        path.join(packDir, "perfgym_py_guards/_ruff_pin.py"),
        path.join(tempDir, "perfgym_py_guards/_ruff_pin.py"),
      );
      const configPath = path.join(tempDir, "ruff.base.toml");
      const source = readFileSync(path.join(packDir, "ruff.base.toml"), "utf8");
      expect(source).toMatch(/^# ruff pin/m);
      // Keep the generated marker but drop the required-version line: an orphan block.
      writeFileSync(configPath, source.replace(/^required-version = .*\n/m, ""));
      const script = path.join(tempDir, "scripts/update_ruff.py");

      const first = spawnSync(pythonBin, [script], { encoding: "utf8", timeout: 15000 });
      expect(first.status).toBe(0);
      const afterFirst = readFileSync(configPath, "utf8");
      expect(afterFirst.match(/^required-version = /gm)?.length).toBe(1);
      expect(afterFirst.match(/^# ruff pin/gm)?.length).toBe(1);

      const second = spawnSync(pythonBin, [script], { encoding: "utf8", timeout: 15000 });
      expect(second.status).toBe(0);
      expect(readFileSync(configPath, "utf8")).toBe(afterFirst);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
