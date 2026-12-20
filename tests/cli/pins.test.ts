import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { tmpdir } from "node:os";
import { parse as parseYaml } from "yaml";
import {
  checkPin,
  checkPins,
  compareSemver,
  discoverDeclaredPins,
  discoverLocalVersions,
  fetchRegistryVersions,
  parseSemver,
  parseVersionRange,
  pinProblems,
  satisfiesRange,
  type DeclaredPin,
} from "../../packages/cli/src/commands/pins.js";
import { collectScaffoldFiles, readCiTemplateMappings } from "../../packages/cli/src/scaffold.js";
import { runDoctorCommand } from "../../packages/cli/src/commands/doctor.js";
import { runInit } from "../../packages/cli/src/engine.js";
import { program } from "../../packages/cli/src/index.js";

const repoRoot = path.resolve(import.meta.dirname, "..", "..");
const sourcePacks = path.join(repoRoot, "packages", "lint-packs");

const pin = (name: string, spec: string, ecosystem: "npm" | "pip" = "npm"): DeclaredPin => ({
  ecosystem,
  name,
  spec,
  source: ecosystem === "npm" ? "package.json" : "requirements.txt",
});

describe("pin verification (#132)", () => {
  let testDir: string;

  beforeEach(() => {
    testDir = fs.mkdtempSync(path.join(tmpdir(), "perfgym-pins-"));
  });

  afterEach(() => {
    fs.rmSync(testDir, { recursive: true, force: true });
  });

  const write = (rel: string, contents: string): void => {
    const target = path.join(testDir, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, contents, "utf8");
  };

  // ------------------------------------------------------------- semver subset

  it("parses and orders semver versions, prereleases below their release", () => {
    expect(parseSemver("1.2.3")).toMatchObject({ major: 1, minor: 2, patch: 3, prerelease: "" });
    expect(parseSemver("v1.2.3-beta.1")).toMatchObject({ major: 1, minor: 2, patch: 3, prerelease: "beta.1" });
    expect(parseSemver("1.2")).toBeNull();
    expect(parseSemver("latest")).toBeNull();

    expect(compareSemver("0.1.0", "0.2.0")).toBeLessThan(0);
    expect(compareSemver("0.1.0", "0.1.0")).toBe(0);
    expect(compareSemver("1.0.0-beta.2", "1.0.0-beta.10")).toBeLessThan(0);
    expect(compareSemver("1.0.0", "1.0.0-rc.1")).toBeGreaterThan(0);
  });

  it("satisfies the operators a dependency pin actually uses", () => {
    const ok = (spec: string, version: string): boolean => {
      const range = parseVersionRange(spec);
      expect(range, spec).not.toBeNull();
      return satisfiesRange(range!, version);
    };

    expect(ok("^0.1.0", "0.1.0")).toBe(true);
    expect(ok("^0.1.0", "0.1.9")).toBe(true);
    expect(ok("^0.1.0", "0.2.0")).toBe(false);
    expect(ok("^0.0.9", "0.1.0")).toBe(false);
    expect(ok("~0.1.0", "0.1.9")).toBe(true);
    expect(ok("~0.1.0", "0.2.0")).toBe(false);
    expect(ok(">=0.1.0 <0.2.0", "0.1.5")).toBe(true);
    expect(ok("==0.1.0", "0.1.0")).toBe(true);
    expect(ok("==0.1.0", "0.1.1")).toBe(false);
    expect(ok("~=0.1.0", "0.1.9")).toBe(true);
    expect(ok("~=0.1.0", "0.2.0")).toBe(false);
    expect(ok("0.1.0", "0.1.0")).toBe(true);
    expect(ok(">=0.1,<0.2", "0.1.4")).toBe(true);
  });

  it("applies npm x-range semantics to partial versions", () => {
    const ok = (spec: string, version: string): boolean => satisfiesRange(parseVersionRange(spec)!, version);

    // Bare partials are ranges, not exact versions.
    expect(ok("0.1", "0.1.5")).toBe(true);
    expect(ok("0.1", "0.2.0")).toBe(false);
    expect(ok("1", "1.4.0")).toBe(true);
    expect(ok("1", "2.0.0")).toBe(false);
    // Caret on a partial never moves more than the named prefix.
    expect(ok("^0", "0.5.0")).toBe(true);
    expect(ok("^0", "1.0.0")).toBe(false);
    expect(ok("^0.0", "0.0.9")).toBe(true);
    expect(ok("^0.0", "0.1.0")).toBe(false);
    expect(ok("^0.0.3", "0.0.3")).toBe(true);
    expect(ok("^0.0.3", "0.0.4")).toBe(false);
    expect(ok("^0.1", "0.1.9")).toBe(true);
    expect(ok("^0.1", "0.2.0")).toBe(false);
    // Strict comparators with a partial use the x-range boundary too.
    expect(ok(">1.2", "1.3.0")).toBe(true);
    expect(ok(">1.2", "1.2.9")).toBe(false);
    expect(ok("<=1.2", "1.2.9")).toBe(true);
    expect(ok("<=1.2", "1.3.0")).toBe(false);
    expect(ok(">=0.1", "0.1.0")).toBe(true);
    expect(ok("<0.1", "0.0.9")).toBe(true);
    expect(ok("<0.1", "0.1.0")).toBe(false);
    // Operator whitespace is normalised.
    expect(ok(">= 0.1.0", "0.1.0")).toBe(true);
    expect(ok(">= 0.1.0 < 0.2.0", "0.1.5")).toBe(true);
  });

  it("keeps npm's prerelease rule: an unnamed prerelease never matches", () => {
    const ok = (spec: string, version: string): boolean => satisfiesRange(parseVersionRange(spec)!, version);

    expect(ok("^0.1.0", "0.1.1-beta.2")).toBe(false);
    expect(ok("^0.1.0", "0.1.0")).toBe(true);
    // A range that names the prerelease on the same tuple does match it...
    expect(ok(">=0.1.0-beta.1", "0.1.0-beta.2")).toBe(true);
    // ...but not a prerelease of a different tuple.
    expect(ok(">=0.1.0-beta.1", "0.1.1-beta.2")).toBe(false);
  });

  it("refuses to guess non-semver specifiers", () => {
    for (const spec of ["workspace:*", "file:../pack", "git+https://example.com/repo", "*", "latest", "!=0.1.0", "^1.0.0 || ^2.0.0", ""]) {
      expect(parseVersionRange(spec), spec).toBeNull();
    }
  });

  it("registers --registry on the doctor command", () => {
    const command = program.commands.find((candidate) => candidate.name() === "doctor");
    expect(command?.options.map((option) => option.long)).toContain("--registry");
  });

  // ------------------------------------------------------------ declared pins

  it("discovers npm and pip pins from the consumer manifests only", () => {
    write(
      "package.json",
      JSON.stringify({
        dependencies: { perfgym: "^0.1.0", chalk: "^5.0.0" },
        devDependencies: { "@perfgym/eslint-config": "~0.1.0" },
        peerDependencies: { "@perfgym/eslint-plugin-perfgym": ">=0.1.0" },
        optionalDependencies: { left: "0.1.0" },
      }),
    );
    write(
      "requirements.txt",
      [
        "# comments are ignored",
        "perfgym-py==0.1.0  # exact pin",
        "perfgym-py[guards]>=0.1,<0.2 ; python_version >= '3.11'",
        "requests==2.0.0",
        "-r other.txt",
      ].join("\n"),
    );
    write("pyproject.toml", ['[project]', 'dependencies = ["perfgym-py~=0.1.0", "ruff>=0.1"]'].join("\n"));

    const pins = discoverDeclaredPins(testDir);

    expect(pins).toEqual([
      expect.objectContaining({ ecosystem: "npm", name: "@perfgym/eslint-config", spec: "~0.1.0", source: "package.json" }),
      expect.objectContaining({ ecosystem: "npm", name: "@perfgym/eslint-plugin-perfgym", spec: ">=0.1.0", source: "package.json" }),
      expect.objectContaining({ ecosystem: "npm", name: "perfgym", spec: "^0.1.0", source: "package.json" }),
      expect.objectContaining({ ecosystem: "pip", name: "perfgym-py", spec: "~=0.1.0", source: "pyproject.toml" }),
      expect.objectContaining({ ecosystem: "pip", name: "perfgym-py", spec: "==0.1.0", source: "requirements.txt" }),
      expect.objectContaining({ ecosystem: "pip", name: "perfgym-py", spec: ">=0.1,<0.2", source: "requirements.txt" }),
    ]);
    expect(pins.some((candidate) => candidate.name === "chalk" || candidate.name === "requests")).toBe(false);
  });

  it("discovers Poetry-style pyproject pins", () => {
    write(
      "pyproject.toml",
      [
        "[tool.poetry.dependencies]",
        'perfgym-py = "^0.1.0"',
        'perfgym_py = { version = "~0.1.0", optional = true }',
        'ruff = "^0.1.0"',
      ].join("\n"),
    );

    expect(discoverDeclaredPins(testDir)).toEqual([
      expect.objectContaining({ ecosystem: "pip", name: "perfgym-py", spec: "^0.1.0", source: "pyproject.toml" }),
      expect.objectContaining({ ecosystem: "pip", name: "perfgym-py", spec: "~0.1.0", source: "pyproject.toml" }),
    ]);
  });

  it("has no pins and no checks for a project without PerfGym dependencies", () => {
    write("package.json", JSON.stringify({ dependencies: { chalk: "^5.0.0" } }));
    expect(discoverDeclaredPins(testDir)).toEqual([]);
    expect(checkPins({ root: testDir, packsRoot: sourcePacks })).toEqual([]);
  });

  // ------------------------------------------------------------ local versions

  it("reads the release train from the checkout, anchored on the pack root", () => {
    const versions = discoverLocalVersions(sourcePacks);
    const byName = new Map(versions.map((entry) => [entry.name, entry]));

    expect(byName.get("perfgym")?.version).toBe(
      (JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8")) as { version: string }).version,
    );
    expect(byName.get("@perfgym/eslint-config")?.version).toBe("0.1.0");
    expect(byName.get("@perfgym/eslint-plugin-perfgym")?.version).toBe("0.1.0");
    expect(byName.get("perfgym-py")).toMatchObject({ ecosystem: "pip", version: "0.1.0" });
  });

  it("never mistakes a consumer manifest for a PerfGym package", () => {
    const packsCopy = path.join(testDir, "packs");
    fs.cpSync(sourcePacks, packsCopy, { recursive: true });
    fs.writeFileSync(
      path.join(testDir, "package.json"),
      JSON.stringify({ name: "consumer-app", version: "9.9.9" }),
      "utf8",
    );

    const names = discoverLocalVersions(packsCopy).map((entry) => entry.name);

    expect(names).not.toContain("consumer-app");
    // Only the Python metadata rides in the pack copy; npm packages need the
    // checkout's packages/ tree.
    expect(names).toEqual(["perfgym-py"]);
  });

  // ------------------------------------------------------------- check verdicts

  it("classifies current, outdated, ahead, unknown and unavailable pins", () => {
    const name = "@perfgym/eslint-config";

    expect(checkPin(pin(name, "^0.1.0"), "0.1.0").status).toBe("current");

    const outdated = checkPin(pin(name, "^0.1.0"), "0.1.0", { [name]: ["0.1.0", "0.2.0"] });
    expect(outdated.status).toBe("outdated");
    expect(outdated.message).toContain("0.2.0 is available");

    expect(checkPin(pin(name, "^0.2.0"), "0.1.0").status).toBe("ahead");
    // A failed registry lookup never turns "ahead" into a problem...
    expect(checkPin(pin(name, "^0.2.0"), "0.1.0", { [name]: null }).status).toBe("ahead");
    // ...but an answer without the version does.
    expect(checkPin(pin(name, "^0.2.0"), "0.1.0", { [name]: ["0.1.0"] }).status).toBe(
      "unknown-version",
    );

    const unknown = checkPin(pin(name, "^0.0.9"), "0.1.0");
    expect(unknown.status).toBe("unknown-version");
    expect(unknown.message).toContain("no known version satisfies");

    const unavailable = checkPin(pin(name, "^0.1.0"), undefined, { [name]: null });
    expect(unavailable).toMatchObject({ status: "unavailable", registryChecked: true });

    expect(checkPin(pin(name, "workspace:*"), "0.1.0").status).toBe("skipped");
    expect(checkPin(pin(name, "^0.1.0"), undefined).status).toBe("skipped");
  });

  it("turns only held-back or unresolvable pins into doctor problems", () => {
    const name = "@perfgym/eslint-config";
    const checks = [
      checkPin(pin(name, "^0.1.0"), "0.1.0"),
      checkPin(pin(name, "^0.1.0"), "0.1.0", { [name]: ["0.1.0", "0.2.0"] }),
      checkPin(pin(name, "^0.0.9"), "0.1.0"),
      checkPin(pin(name, "^0.1.0"), undefined, { [name]: null }),
    ];

    expect(pinProblems(checks)).toEqual([
      expect.objectContaining({ kind: "outdated-pin", subject: name }),
      expect.objectContaining({ kind: "unknown-pin", subject: name }),
    ]);
  });

  // ------------------------------------------------------------ registry lookup

  const response = (body: unknown, ok = true): Response =>
    ({ ok, json: async () => body }) as Response;

  it("fetches npm and PyPI versions with the right URLs", async () => {
    const urls: string[] = [];
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = String(input);
      urls.push(url);
      if (url.startsWith("https://registry.npmjs.org/")) {
        return response({ versions: { "0.1.0": {}, "0.1.1": {}, "0.2.0": {}, "weird": {} } });
      }
      return response({ releases: { "0.1.0": [], "0.1.1": [] } });
    }) as typeof fetch;

    const versions = await fetchRegistryVersions(
      [pin("@perfgym/eslint-config", "^0.1.0"), pin("perfgym-py", "==0.1.0", "pip")],
      { fetchImpl, timeoutMs: 1000 },
    );

    expect(urls).toEqual(
      expect.arrayContaining([
        "https://registry.npmjs.org/@perfgym%2Feslint-config",
        "https://pypi.org/pypi/perfgym-py/json",
      ]),
    );
    expect(versions["@perfgym/eslint-config"]).toEqual(["0.1.0", "0.1.1", "0.2.0"]);
    expect(versions["perfgym-py"]).toEqual(["0.1.0", "0.1.1"]);
  });

  it("treats a 200 without a versions table as unavailable, not as an empty answer", async () => {
    const fetchImpl = (async () => response({ message: "a proxy page, not a packument" })) as typeof fetch;

    expect(await fetchRegistryVersions([pin("perfgym", "^0.1.0")], { fetchImpl })).toEqual({
      perfgym: null,
    });
  });

  it("never fails offline: network errors, non-OK responses and no fetch become null", async () => {
    const pins = [pin("perfgym", "^0.1.0"), pin("perfgym-py", "==0.1.0", "pip")];

    const throwing = (async () => {
      throw new Error("getaddrinfo ENOTFOUND");
    }) as unknown as typeof fetch;
    expect(await fetchRegistryVersions(pins, { fetchImpl: throwing })).toEqual({
      perfgym: null,
      "perfgym-py": null,
    });

    const notFound = (async () => response({}, false)) as unknown as typeof fetch;
    expect(await fetchRegistryVersions(pins, { fetchImpl: notFound })).toEqual({
      perfgym: null,
      "perfgym-py": null,
    });
  });

  // ------------------------------------------------------- doctor integration

  it("doctor reports the pins it checked and gates on unresolvable ones", () => {
    fs.writeFileSync(path.join(testDir, "package.json"), "{}", "utf8");
    expect(runInit({ cwd: testDir, stack: "typescript" }).success).toBe(true);
    const localVersion = discoverLocalVersions(sourcePacks).find(
      (entry) => entry.name === "@perfgym/eslint-config",
    )?.version;
    expect(localVersion).toBeTruthy();

    fs.writeFileSync(
      path.join(testDir, "package.json"),
      JSON.stringify({ dependencies: { "@perfgym/eslint-config": `^${localVersion}` } }),
      "utf8",
    );

    const clean = runDoctorCommand({ cwd: testDir, format: "json" });
    expect(clean.exitCode).toBe(0);
    const cleanDoc = JSON.parse(clean.text) as {
      ok: boolean;
      summary: { pins: number };
      pins: Array<{ status: string; name: string }>;
      problems: unknown[];
    };
    expect(cleanDoc.ok).toBe(true);
    expect(cleanDoc.summary.pins).toBe(1);
    expect(cleanDoc.pins).toEqual([
      expect.objectContaining({ name: "@perfgym/eslint-config", status: "current" }),
    ]);

    fs.writeFileSync(
      path.join(testDir, "package.json"),
      JSON.stringify({ dependencies: { "@perfgym/eslint-config": "^0.0.1" } }),
      "utf8",
    );

    const stale = runDoctorCommand({ cwd: testDir, format: "markdown" });
    expect(stale.exitCode).toBe(1);
    expect(stale.text).toContain("**unknown pin** `@perfgym/eslint-config`");
    expect(stale.text).toContain("**Pins:** 1 declared");

    // A failed registry lookup is never a problem on its own: the pin is
    // reported as unavailable and doctor stays green.
    fs.writeFileSync(
      path.join(testDir, "package.json"),
      JSON.stringify({ dependencies: { "@perfgym/future-package": "^0.1.0" } }),
      "utf8",
    );
    const offline = runDoctorCommand({
      cwd: testDir,
      format: "json",
      registryVersions: { "@perfgym/future-package": null },
    });
    expect(offline.exitCode).toBe(0);
    expect(
      (JSON.parse(offline.text) as { pins: Array<{ status: string }> }).pins[0].status,
    ).toBe("unavailable");

    // A registry that knows the pin resolves it...
    const published = runDoctorCommand({
      cwd: testDir,
      format: "json",
      registryVersions: { "@perfgym/future-package": ["0.1.0"] },
    });
    expect(published.exitCode).toBe(0);

    // ...and a newer published release turns a healthy pin into an outdated one.
    const outdated = runDoctorCommand({
      cwd: testDir,
      format: "json",
      registryVersions: { "@perfgym/future-package": ["0.1.0", "0.2.0"] },
    });
    expect(outdated.exitCode).toBe(1);
    expect(
      (JSON.parse(outdated.text) as { problems: Array<{ kind: string }> }).problems,
    ).toContainEqual(expect.objectContaining({ kind: "outdated-pin" }));
  });

  // -------------------------------------------------------- dependabot template

  it("ships a Dependabot template for npm and pip pins through the CI mapping", () => {
    const mappings = readCiTemplateMappings(sourcePacks);
    expect(mappings).toContainEqual({
      source: "github-dependabot.yml",
      destination: ".github/dependabot.yml",
    });

    const file = path.join(sourcePacks, "templates", "ci", "github-dependabot.yml");
    const doc = parseYaml(fs.readFileSync(file, "utf8")) as {
      version: number;
      updates: Array<{ "package-ecosystem": string; directory: string; groups?: Record<string, { patterns?: string[] }> }>;
    };
    expect(doc.version).toBe(2);
    const ecosystems = doc.updates.map((entry) => entry["package-ecosystem"]);
    expect(ecosystems).toEqual(expect.arrayContaining(["npm", "pip"]));
    for (const entry of doc.updates) expect(entry.directory).toBe("/");
    const npmGroups = doc.updates.find((entry) => entry["package-ecosystem"] === "npm")?.groups;
    expect(Object.values(npmGroups ?? {}).some((group) => group.patterns?.includes("@perfgym/*"))).toBe(true);
    const pipGroups = doc.updates.find((entry) => entry["package-ecosystem"] === "pip")?.groups;
    expect(Object.values(pipGroups ?? {}).some((group) => group.patterns?.includes("perfgym-py"))).toBe(true);
  });

  it.each(["typescript", "python", "fullstack"] as const)(
    "%s: scaffolds .github/dependabot.yml as an untracked starter file",
    (stack) => {
      const files = collectScaffoldFiles(stack, sourcePacks);
      const template = files.find((file) => file.path === ".github/dependabot.yml");

      expect(template).toBeDefined();
      expect(template?.tracked).toBe(false);
      expect(template?.onExisting).toBe("skip");
      expect(template?.contents).toContain("version: 2");
    },
  );
});
