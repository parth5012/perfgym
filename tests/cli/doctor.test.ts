import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { tmpdir } from "node:os";
import { runInit } from "../../packages/cli/src/engine.js";
import { runDoctorCommand } from "../../packages/cli/src/commands/doctor.js";
import {
  GATE_ENGINE_PATH,
  INIT_STACKS,
  MANIFEST_PATH,
  parseManifestToml,
  sha256,
  type InitStack,
} from "../../packages/cli/src/scaffold.js";

describe("perfgym doctor (#125)", () => {
  let testDir: string;

  beforeEach(() => {
    testDir = fs.mkdtempSync(path.join(tmpdir(), "perfgym-doctor-"));
  });

  afterEach(() => {
    fs.rmSync(testDir, { recursive: true, force: true });
  });

  const scaffold = (stack: InitStack = "typescript"): void => {
    const res = runInit({ cwd: testDir, stack });
    expect(res.success).toBe(true);
  };

  const abs = (rel: string): string => path.join(testDir, rel);

  const readManifest = (): string => fs.readFileSync(abs(MANIFEST_PATH), "utf8");

  const writeManifest = (contents: string): void => fs.writeFileSync(abs(MANIFEST_PATH), contents, "utf8");

  const editFile = (rel: string, edit: (contents: string) => string): void => {
    fs.writeFileSync(abs(rel), edit(fs.readFileSync(abs(rel), "utf8")), "utf8");
  };

  /** Record the current on-disk hash for `rel` (as if it had been scaffolded). */
  const pinCurrentFile = (rel: string): void => {
    const digest = `sha256:${sha256(fs.readFileSync(abs(rel)))}`;
    writeManifest(
      readManifest()
        .split("\n")
        .map((line) => (line.startsWith(`"${rel}" =`) ? `"${rel}" = ${JSON.stringify(digest)}` : line))
        .join("\n"),
    );
  };

  /** Rewrite one `[packs]` pin without hardcoding the current versions. */
  const replacePin = (pack: string, version: string): void => {
    const current = parseManifestToml(readManifest()).packs[pack];
    expect(current).toBeTruthy();
    writeManifest(readManifest().replace(`"${pack}" = "${current}"`, `"${pack}" = "${version}"`));
  };

  const run = (format: "markdown" | "json" = "markdown") =>
    runDoctorCommand({ cwd: testDir, format });

  /** Assert the command throws a tagged ConfigError with the given reason. */
  const expectConfigError = (pattern: RegExp, reason: "missing" | "invalid"): void => {
    let thrown: unknown;
    try {
      run();
    } catch (error: unknown) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toMatch(pattern);
    expect((thrown as { _tag?: string })._tag).toBe("ConfigError");
    expect((thrown as { reason?: string }).reason).toBe(reason);
  };

  it.each(INIT_STACKS)("%s: a clean scaffolded project passes (exit 0)", (stack) => {
    scaffold(stack);

    const res = run();

    expect(res.exitCode).toBe(0);
    expect(res.failed).toBe(false);
    expect(res.text).toContain("**Problems:** 0");
    expect(res.text).toContain("✅");

    const json = JSON.parse(run("json").text) as { ok: boolean; problems: unknown[] };
    expect(json.ok).toBe(true);
    expect(json.problems).toEqual([]);
  });

  it("reports a stale gate engine copy with a fix hint and exit 1", () => {
    scaffold();
    fs.writeFileSync(abs(GATE_ENGINE_PATH), "# an older gate engine\n", "utf8");
    pinCurrentFile(GATE_ENGINE_PATH);

    const res = run();

    expect(res.exitCode).toBe(1);
    expect(res.failed).toBe(false);
    expect(res.text).toContain("**stale gate engine** `perfgym_gate.py`");
    expect(res.text).toContain("Fix: run `perfgym update --yes`");
    expect(res.text).not.toContain("--force");

    const json = JSON.parse(run("json").text) as {
      ok: boolean;
      problems: Array<{ kind: string; subject: string; fix: string }>;
    };
    expect(json.ok).toBe(false);
    expect(json.problems).toHaveLength(1);
    expect(json.problems[0]).toMatchObject({ kind: "stale-gate-engine", subject: GATE_ENGINE_PATH });
    expect(json.problems[0].fix).toContain("perfgym update --yes");
    expect(json.problems[0].fix).not.toContain("--force");
  });

  it("reports a stale gate engine pin", () => {
    scaffold();
    replacePin("perfgym:gate", "0.0.1");

    const json = JSON.parse(run("json").text) as {
      problems: Array<{ kind: string; subject: string; fix: string }>;
    };

    expect(json.problems).toHaveLength(1);
    expect(json.problems[0]).toMatchObject({ kind: "stale-gate-engine", subject: "perfgym:gate" });
    expect(json.problems[0].fix).toContain("perfgym update --yes");
    expect(json.problems[0].fix).not.toContain("--force");
  });

  it("reports a stale lint-pack pin and a stale pack file", () => {
    scaffold();
    replacePin("perfgym:typescript-lint", "0.0.1");

    const pinned = JSON.parse(run("json").text) as {
      problems: Array<{ kind: string; subject: string; fix: string }>;
    };
    expect(pinned.problems).toEqual([
      expect.objectContaining({
        kind: "stale-pack",
        subject: "perfgym:typescript-lint",
        fix: expect.stringContaining("perfgym update --yes"),
      }),
    ]);
    expect(pinned.problems[0].fix).not.toContain("--force");

    // A pack file that still matches its recorded checksum but not the source.
    replacePin("perfgym:typescript-lint", "0.1.0");
    fs.writeFileSync(abs("rules/ts-single-owner.yml"), "# older rule body\n", "utf8");
    pinCurrentFile("rules/ts-single-owner.yml");

    const stale = JSON.parse(run("json").text) as {
      problems: Array<{ kind: string; subject: string; fix: string }>;
    };
    expect(stale.problems).toEqual([
      expect.objectContaining({
        kind: "stale-pack",
        subject: "rules/ts-single-owner.yml",
        fix: expect.stringContaining("perfgym update --yes"),
      }),
    ]);
    expect(stale.problems[0].fix).not.toContain("--force");
  });

  it("suggests perfgym update --yes for stale manifest checksum, extra pin, and untracked file", () => {
    scaffold();
    // Disk matches source, manifest checksum is stale.
    writeManifest(
      readManifest()
        .split("\n")
        .map((line) => (line.startsWith('"sgconfig.yml" =') ? '"sgconfig.yml" = "sha256:0000"' : line))
        .join("\n"),
    );
    const staleChecksum = JSON.parse(run("json").text) as {
      problems: Array<{ kind: string; subject: string; fix: string }>;
    };
    expect(staleChecksum.problems).toEqual([
      expect.objectContaining({
        kind: "stale-pack",
        subject: "sgconfig.yml",
        fix: expect.stringContaining("perfgym update --yes"),
      }),
    ]);
    expect(staleChecksum.problems[0].fix).not.toContain("--force");

    // Extra pack pin not part of the stack.
    scaffold();
    writeManifest(readManifest().replace("[packs]\n", '[packs]\n"perfgym:python-lint" = "0.1.0"\n'));
    const extraPin = JSON.parse(run("json").text) as {
      problems: Array<{ kind: string; subject: string; fix: string }>;
    };
    expect(extraPin.problems).toEqual([
      expect.objectContaining({
        kind: "stale-pack",
        subject: "perfgym:python-lint",
        fix: expect.stringContaining("perfgym update --yes"),
      }),
    ]);
    expect(extraPin.problems[0].fix).not.toContain("--force");

    // File tracked in the manifest but no longer shipped by the pack.
    scaffold();
    const removedRel = "rules/removed-rule.yml";
    fs.writeFileSync(abs(removedRel), "# removed\n", "utf8");
    const removedDigest = `sha256:${sha256(fs.readFileSync(abs(removedRel)))}`;
    writeManifest(`${readManifest().trimEnd()}\n"${removedRel}" = "${removedDigest}"\n`);
    const untracked = JSON.parse(run("json").text) as {
      problems: Array<{ kind: string; subject: string; fix: string }>;
    };
    expect(untracked.problems).toEqual([
      expect.objectContaining({
        kind: "stale-pack",
        subject: removedRel,
        fix: expect.stringContaining("perfgym update --yes"),
      }),
    ]);
    expect(untracked.problems[0].fix).not.toContain("--force");
  });

  it("reports a lowered floor with the committed and current values", () => {
    scaffold();
    editFile("perfgym.toml", (contents) => contents.replace("min_lint_score = 100", "min_lint_score = 90"));

    const res = run();

    expect(res.exitCode).toBe(1);
    expect(res.text).toContain("**lowered floor** `floors.min_lint_score`");
    expect(res.text).toContain("lowered from 100 to 90");
    expect(res.text).toContain("Fix: restore `min_lint_score = 100` in `perfgym.toml`");
    expect(res.text).not.toContain("**modified file** `perfgym.toml`");
    expect(res.text.match(/❌/g)).toHaveLength(1);
  });

  it("allows customising perfgym.toml without drift, including on legacy manifests", () => {
    scaffold();
    const originalDigest = `sha256:${sha256(fs.readFileSync(abs("perfgym.toml")))}`;
    editFile(
      "perfgym.toml",
      (contents) =>
        `${contents}\n[[steps]]\nname = "ts-eslint"\nkind = "eslint"\nconfig = "eslint.config.mjs"\npaths = ["src"]\n`,
    );

    const fresh = run();
    expect(fresh.exitCode).toBe(0);
    expect(fresh.text).toContain("**Problems:** 0");

    // Simulate a manifest written before #167 that still records perfgym.toml.
    writeManifest(`${readManifest().trimEnd()}\n"perfgym.toml" = "${originalDigest}"\n`);
    const legacy = run();
    expect(legacy.exitCode).toBe(0);
    expect(legacy.text).toContain("**Problems:** 0");

    // Lowering a floor on that legacy manifest reports only lowered-floor.
    editFile("perfgym.toml", (contents) => contents.replace("min_lint_score = 100", "min_lint_score = 90"));
    const lowered = JSON.parse(run("json").text) as {
      ok: boolean;
      problems: Array<{ kind: string; subject: string }>;
    };
    expect(lowered.ok).toBe(false);
    expect(lowered.problems).toEqual([
      expect.objectContaining({ kind: "lowered-floor", subject: "floors.min_lint_score" }),
    ]);
  });

  it("reports a missing perfgym.toml once even if tracked in a legacy manifest", () => {
    scaffold();
    const originalDigest = `sha256:${sha256(fs.readFileSync(abs("perfgym.toml")))}`;
    writeManifest(`${readManifest().trimEnd()}\n"perfgym.toml" = "${originalDigest}"\n`);
    fs.rmSync(abs("perfgym.toml"));

    const res = run();
    expect(res.exitCode).toBe(1);
    const json = JSON.parse(run("json").text) as {
      ok: boolean;
      problems: Array<{ kind: string; subject: string }>;
    };
    expect(json.ok).toBe(false);
    expect(json.problems).toEqual([
      expect.objectContaining({ kind: "missing-file", subject: "perfgym.toml" }),
    ]);
  });

  it("reports a removed floor as lowered", () => {
    scaffold();
    editFile("perfgym.toml", (contents) => contents.replace("min_lint_score = 100\n", ""));

    const json = JSON.parse(run("json").text) as {
      problems: Array<{ kind: string; message: string; fix: string }>;
    };

    expect(json.problems).toEqual([
      expect.objectContaining({
        kind: "lowered-floor",
        message: expect.stringContaining("missing"),
        fix: expect.stringContaining("restore `min_lint_score = 100` in `perfgym.toml`"),
      }),
    ]);
  });

  it("reports a missing pack pin", () => {
    scaffold();
    writeManifest(
      readManifest()
        .split("\n")
        .filter((line) => !line.startsWith('"perfgym:typescript-lint" ='))
        .join("\n"),
    );

    const json = JSON.parse(run("json").text) as {
      problems: Array<{ kind: string; subject: string; fix: string }>;
    };

    expect(json.problems).toEqual([
      expect.objectContaining({
        kind: "missing-pin",
        subject: "perfgym:typescript-lint",
        fix: expect.stringContaining("perfgym update --yes"),
      }),
    ]);
    expect(json.problems[0].fix).not.toContain("--force");
  });

  it("reports a modified file and a missing file", () => {
    scaffold();
    fs.appendFileSync(abs("sgconfig.yml"), "\n# local edit\n", "utf8");

    const modified = JSON.parse(run("json").text) as {
      problems: Array<{ kind: string; subject: string; fix: string }>;
    };
    expect(modified.problems).toEqual([
      expect.objectContaining({
        kind: "modified-file",
        subject: "sgconfig.yml",
        fix: expect.stringContaining("perfgym init --stack typescript --force"),
      }),
    ]);

    fs.rmSync(abs("sgconfig.yml"));
    const missing = JSON.parse(run("json").text) as {
      problems: Array<{ kind: string; subject: string; fix: string }>;
    };
    expect(missing.problems).toEqual([
      expect.objectContaining({
        kind: "missing-file",
        subject: "sgconfig.yml",
        fix: expect.stringContaining("perfgym init --stack typescript --force"),
      }),
    ]);
  });

  it("reports a file shipped by the pack but absent from the manifest", () => {
    scaffold();
    writeManifest(
      readManifest()
        .split("\n")
        .filter((line) => !line.startsWith('"sgconfig.yml" ='))
        .join("\n"),
    );

    const json = JSON.parse(run("json").text) as {
      problems: Array<{ kind: string; subject: string; fix: string }>;
    };
    expect(json.problems).toEqual([
      expect.objectContaining({
        kind: "missing-checksum",
        subject: "sgconfig.yml",
        fix: expect.stringContaining("perfgym update --yes"),
      }),
    ]);
    expect(json.problems[0].fix).not.toContain("--force");
  });

  it("throws a ConfigError when the project has no manifest", () => {
    const res = runInit({ cwd: testDir });
    expect(res.success).toBe(true);

    expectConfigError(/perfgym init --stack/, "missing");
  });

  it("throws a ConfigError for an unknown manifest stack", () => {
    scaffold();
    writeManifest(readManifest().replace('stack = "typescript"', 'stack = "ruby"'));

    expectConfigError(/unknown stack/, "invalid");
  });

  it("throws a ConfigError for a manifest with malformed TOML", () => {
    scaffold();
    // An invalid JSON escape inside a TOML string: the minimal parser throws
    // a raw SyntaxError, which doctor must book as a config error (exit 2).
    writeManifest(readManifest().replace('stack = "typescript"', 'stack = "type\\qscript"'));

    expectConfigError(/not valid TOML/, "invalid");
  });

  it("does not flag a CRLF checkout as drift", () => {
    scaffold();
    const rel = "sgconfig.yml";
    const lf = fs.readFileSync(abs(rel), "utf8").replace(/\r\n/g, "\n");
    fs.writeFileSync(abs(rel), lf.replace(/\n/g, "\r\n"), "utf8");

    const res = run();

    expect(res.exitCode).toBe(0);
    expect(res.text).toContain("**Problems:** 0");
  });

  it.each(["python", "fullstack"] as const)(
    "%s: user-owned starter files are never drift",
    (stack) => {
      scaffold(stack);
      const starters =
        stack === "python"
          ? ["src/__init__.py"]
          : ["backend/src/__init__.py", "frontend/src/main.ts"];
      for (const rel of starters) {
        expect(fs.existsSync(abs(rel)), `${rel} should be scaffolded`).toBe(true);
        fs.appendFileSync(abs(rel), "\n# user edit\n", "utf8");
      }

      const res = run();

      expect(res.exitCode).toBe(0);
      expect(res.text).toContain("**Problems:** 0");
    },
  );

  it("is stable: the same project renders byte-identical reports", () => {
    scaffold();
    editFile("perfgym.toml", (contents) => contents.replace("min_lint_score = 100", "min_lint_score = 90"));
    fs.rmSync(abs("sgconfig.yml"));

    expect(run().text).toBe(run().text);
    expect(run("json").text).toBe(run("json").text);
  });
});
