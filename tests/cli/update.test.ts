import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { parse as parseYaml } from "yaml";
import { runInit } from "../../packages/cli/src/engine.js";
import { runDoctorCommand } from "../../packages/cli/src/commands/doctor.js";
import { program } from "../../packages/cli/src/index.js";
import {
  MANIFEST_PATH,
  collectScaffoldFiles,
  parseManifestToml,
  readCiTemplateMappings,
  sha256,
} from "../../packages/cli/src/scaffold.js";
import {
  applyUpdatePlan,
  classifyUpdate,
  diffLines,
  planUpdate,
  renderUpdateMarkdown,
  runUpdateCommand,
  updateJson,
} from "../../packages/cli/src/commands/update.js";

const repoRoot = path.resolve(import.meta.dirname, "..", "..");
const sourcePacks = path.join(repoRoot, "packages", "lint-packs");

const normalize = (contents: string): string => contents.replace(/\r\n/g, "\n");
const readNormalized = (file: string): string => normalize(fs.readFileSync(file, "utf8"));

function walkFiles(dir: string, base: string = dir): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full, base));
    else out.push(path.relative(base, full).split(path.sep).join("/"));
  }
  return out.sort();
}

const manifestText = (root: string): string => fs.readFileSync(path.join(root, MANIFEST_PATH), "utf8");
const readManifest = (root: string) => parseManifestToml(manifestText(root));

describe("perfgym update (#128)", () => {
  let testDir: string;
  let projectDir: string;
  let packsDir: string;

  beforeEach(() => {
    testDir = fs.mkdtempSync(path.join(tmpdir(), "perfgym-update-"));
    projectDir = path.join(testDir, "project");
    packsDir = path.join(testDir, "packs");
    fs.mkdirSync(projectDir, { recursive: true });
    fs.cpSync(sourcePacks, packsDir, { recursive: true });
    fs.writeFileSync(path.join(projectDir, "package.json"), "{}", "utf8");
    const init = runInit({ cwd: projectDir, stack: "typescript" });
    expect(init.success, init.message).toBe(true);
  });

  afterEach(() => {
    fs.rmSync(testDir, { recursive: true, force: true });
  });

  const abs = (rel: string): string => path.join(projectDir, rel);
  const packAbs = (rel: string): string => path.join(packsDir, rel);

  const editPackFile = (rel: string, edit: (contents: string) => string): string => {
    const target = packAbs(rel);
    const next = edit(fs.readFileSync(target, "utf8"));
    fs.writeFileSync(target, next, "utf8");
    return next;
  };

  const bumpPackVersion = (pack: "typescript" | "python", version: string): void => {
    const file = packAbs(`${pack}/manifest.json`);
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as { version: string };
    parsed.version = version;
    fs.writeFileSync(file, `${JSON.stringify(parsed, null, 2)}\n`, "utf8");
  };

  const update = (
    options: { yes?: boolean; format?: "markdown" | "json"; dryRun?: boolean; perfgymVersion?: string } = {},
  ) =>
    runUpdateCommand({
      cwd: projectDir,
      packsRoot: packsDir,
      format: options.format ?? "json",
      ...(options.yes === undefined ? {} : { yes: options.yes }),
      ...(options.dryRun === undefined ? {} : { dryRun: options.dryRun }),
      ...(options.perfgymVersion === undefined ? {} : { perfgymVersion: options.perfgymVersion }),
    });

  const doctor = () => runDoctorCommand({ cwd: projectDir, packsRoot: packsDir, format: "json" });

  const json = (res: { text: string }) =>
    JSON.parse(res.text) as {
      ok: boolean;
      dryRun: boolean;
      conflicts: string[];
      packChanges: Array<{ pack: string; from?: string; to?: string }>;
      summary: Record<string, number>;
      files: Array<{
        path: string;
        action: string;
        conflictPath?: string;
        diff?: { added: number; removed: number };
      }>;
      applied: {
        written: string[];
        deleted: string[];
        conflicts: string[];
        preservedConflicts: string[];
        manifestWritten: boolean;
      } | null;
    };

  // ---------------------------------------------------------------- classify

  it("classifies every base/local/source combination without guessing", () => {
    const b = "sha256:base";
    const l = "sha256:local";
    const s = "sha256:source";

    // No base pin yet.
    expect(classifyUpdate(null, null, s)).toBe("create");
    expect(classifyUpdate(null, s, s)).toBe("pin");
    expect(classifyUpdate(null, l, s)).toBe("conflict");
    expect(classifyUpdate(null, l, null)).toBe("keep-local");

    // Upstream still ships the file.
    expect(classifyUpdate(b, s, s)).toBe("pin");
    expect(classifyUpdate(b, b, b)).toBe("unchanged");
    expect(classifyUpdate(b, b, s)).toBe("update");
    expect(classifyUpdate(b, l, b)).toBe("keep-local");
    expect(classifyUpdate(b, l, s)).toBe("conflict");
    // A locally deleted managed file is a local edit, never a silent re-create.
    expect(classifyUpdate(b, null, s)).toBe("conflict");

    // Upstream no longer ships the file.
    expect(classifyUpdate(b, b, null)).toBe("delete");
    expect(classifyUpdate(b, null, null)).toBe("drop-pin");
    expect(classifyUpdate(b, l, null)).toBe("conflict");
  });

  it("computes exact line-diff counts and caps the hunk text", () => {
    const before = ["a", "b", "c", "d", "e"].join("\n");
    const after = ["a", "B", "c", "d", "E", "f"].join("\n");

    const diff = diffLines(before, after, { path: "x.txt" });

    expect(diff.added).toBe(3);
    expect(diff.removed).toBe(2);
    expect(diff.lines[0]).toBe("--- a/x.txt");
    expect(diff.lines[1]).toBe("+++ b/x.txt");
    expect(diff.lines.some((line) => line.startsWith("@@"))).toBe(true);

    const tiny = diffLines(before, after, { maxLines: 3 });
    expect(tiny.truncated).toBe(true);
    expect(tiny.lines).toHaveLength(4); // 3 kept lines + the truncation notice
    expect(tiny.added).toBe(3); // counts always cover the whole file
  });

  // ------------------------------------------------------------------ update

  it("is a clean no-op when the project already matches the packs", () => {
    const before = manifestText(projectDir);

    const res = update();
    const doc = json(res);

    expect(res.exitCode).toBe(0);
    expect(doc.ok).toBe(true);
    expect(doc.summary.unchanged).toBeGreaterThan(0);
    expect(doc.summary.pin).toBe(0);
    expect(doc.summary.packPins).toBe(0);
    expect(doc.files.every((file) => file.action === "unchanged")).toBe(true);
    expect(update({ format: "markdown" }).text).toContain("0 re-pin");
    expect(manifestText(projectDir)).toBe(before);
  });

  it("counts advancing pack pins in the plan summary for a pin-only bump", () => {
    bumpPackVersion("typescript", "9.9.9");

    const previewJson = update({ perfgymVersion: "9.9.9" });
    const doc = json(previewJson);
    expect(previewJson.exitCode).toBe(0);
    expect(doc.files.every((file) => file.action === "unchanged")).toBe(true);
    expect(doc.packChanges).toHaveLength(2);
    expect(doc.summary.pin).toBe(0);
    expect(doc.summary.packPins).toBe(2);

    const previewMd = update({ format: "markdown", perfgymVersion: "9.9.9" });
    expect(previewMd.exitCode).toBe(0);
    expect(previewMd.text).toContain("2 re-pin");
    expect(previewMd.text).not.toContain("0 re-pin");

    expect(update({ yes: true, perfgymVersion: "9.9.9" }).exitCode).toBe(0);
    const afterDoc = json(update({ perfgymVersion: "9.9.9" }));
    expect(afterDoc.packChanges).toEqual([]);
    expect(afterDoc.summary.pin).toBe(0);
    expect(afterDoc.summary.packPins).toBe(0);
    expect(update({ format: "markdown", perfgymVersion: "9.9.9" }).text).toContain("0 re-pin");
  });

  it("does not count removed pack pins as re-pins", () => {
    const plan = {
      ...planUpdate({ cwd: projectDir, packsRoot: packsDir }),
      packChanges: [{ pack: "perfgym:typescript-lint", from: "0.1.0" }],
    };

    expect(renderUpdateMarkdown(plan)).toContain("0 re-pin");
    expect(json({ text: updateJson(plan) }).summary.packPins).toBe(0);
  });

  it("applies an upstream pack change and advances pins/checksums atomically", () => {
    const rel = "rules/ts-single-owner.yml";
    const newContents = normalize(
      editPackFile(`typescript/${rel}`, (contents) => `${contents}# upstream change\n`),
    );
    bumpPackVersion("typescript", "9.9.9");

    const preview = update();
    const previewDoc = json(preview);
    expect(preview.exitCode).toBe(0);
    expect(previewDoc.dryRun).toBe(true);
    expect(previewDoc.applied).toBeNull();
    const planned = previewDoc.files.find((file) => file.path === rel);
    expect(planned?.action).toBe("update");
    expect(planned?.diff?.added).toBe(1);
    expect(readNormalized(abs(rel))).not.toBe(newContents); // dry run wrote nothing

    const appliedRes = update({ yes: true });
    const appliedDoc = json(appliedRes);
    expect(appliedRes.exitCode).toBe(0);
    expect(appliedDoc.applied?.written).toContain(rel);
    expect(appliedDoc.applied?.manifestWritten).toBe(true);
    expect(readNormalized(abs(rel))).toBe(newContents);

    const manifest = readManifest(projectDir);
    expect(manifest.files[rel]).toBe(`sha256:${sha256(newContents)}`);
    expect(manifest.packs["perfgym:typescript-lint"]).toBe("9.9.9");

    const doctorRes = doctor();
    expect(doctorRes.exitCode, doctorRes.text).toBe(0);
  });

  it("preserves a local edit and never rewrites the manifest for it", () => {
    const rel = "rules/ts-single-owner.yml";
    const local = "# my local tuning\n";
    fs.writeFileSync(abs(rel), local, "utf8");
    const before = manifestText(projectDir);

    const res = update({ yes: true });
    const doc = json(res);

    expect(res.exitCode).toBe(0);
    expect(doc.files.find((file) => file.path === rel)?.action).toBe("keep-local");
    expect(doc.applied?.written).not.toContain(rel);
    expect(fs.readFileSync(abs(rel), "utf8")).toBe(local);
    expect(manifestText(projectDir)).toBe(before);
  });

  it("reports a conflict when both sides changed, keeping the local file", () => {
    const rel = "rules/ts-single-owner.yml";
    const local = "# my local tuning\n";
    fs.writeFileSync(abs(rel), local, "utf8");
    const manifestBefore = readManifest(projectDir);
    const upstream = normalize(
      editPackFile(`typescript/${rel}`, (contents) => `${contents}# upstream change\n`),
    );

    const preview = update({ format: "markdown" });
    expect(preview.exitCode).toBe(1);
    expect(preview.text).toContain("conflict");
    expect(preview.text).toContain(`.perfgym/conflicts/${rel}`);

    const appliedRes = update({ yes: true });
    const doc = json(appliedRes);
    expect(appliedRes.exitCode).toBe(1);
    expect(doc.files.find((file) => file.path === rel)?.action).toBe("conflict");
    // The local file is untouched; the upstream copy lands in the conflict dir.
    expect(fs.readFileSync(abs(rel), "utf8")).toBe(local);
    expect(readNormalized(path.join(projectDir, ".perfgym", "conflicts", rel))).toBe(upstream);
    // The pin still describes the scaffolded base, not the unmerged upstream.
    expect(readManifest(projectDir).files[rel]).toBe(manifestBefore.files[rel]);
  });

  it("deletes files the new pack no longer ships, with their pins", () => {
    const rel = "rules/ts-raw-fetch.yml";
    expect(readManifest(projectDir).files[rel]).toBeTruthy();
    fs.rmSync(packAbs(`typescript/${rel}`));

    const preview = json(update());
    expect(preview.files.find((file) => file.path === rel)?.action).toBe("delete");
    expect(preview.files.find((file) => file.path === rel)?.diff?.removed).toBeGreaterThan(0);

    const appliedRes = update({ yes: true });
    const doc = json(appliedRes);
    expect(appliedRes.exitCode).toBe(0);
    expect(doc.applied?.deleted).toContain(rel);
    expect(fs.existsSync(abs(rel))).toBe(false);
    expect(readManifest(projectDir).files[rel]).toBeUndefined();
    expect(doctor().exitCode).toBe(0);
  });

  it("keeps a locally edited file when the pack deletes it (conflict, no invented copy)", () => {
    const rel = "rules/ts-raw-fetch.yml";
    fs.writeFileSync(abs(rel), "# local edit\nsecond line\n", "utf8");
    fs.rmSync(packAbs(`typescript/${rel}`));

    const previewRes = update({ format: "markdown" });
    const preview = json(update());
    const planned = preview.files.find((file) => file.path === rel);

    // The upstream side is a deletion: no upstream copy exists, so none is
    // reported, and the diff shows what deleting would remove.
    expect(previewRes.exitCode).toBe(1);
    expect(planned?.action).toBe("conflict");
    expect(planned?.conflictPath).toBeUndefined();
    expect(planned?.diff?.removed).toBe(2);
    expect(previewRes.text).toContain("deleted upstream; your edited copy was kept");
    expect(previewRes.text).not.toContain(`.perfgym/conflicts/${rel}`);

    const res = update({ yes: true });
    const doc = json(res);

    expect(res.exitCode).toBe(1);
    expect(doc.applied?.conflicts).toContain(rel);
    expect(fs.existsSync(path.join(projectDir, ".perfgym", "conflicts", rel))).toBe(false);
    expect(fs.readFileSync(abs(rel), "utf8")).toBe("# local edit\nsecond line\n");
    expect(readManifest(projectDir).files[rel]).toBeTruthy();
  });

  it("never overwrites an existing conflict copy on a repeated --yes run", () => {
    const rel = "rules/ts-single-owner.yml";
    fs.writeFileSync(abs(rel), "# local tuning\n", "utf8");
    editPackFile(`typescript/${rel}`, (contents) => `${contents}# upstream change\n`);

    const first = json(update({ yes: true }));
    expect(first.applied?.conflicts).toEqual([`.perfgym/conflicts/${rel}`]);

    // The user starts merging in the conflict copy.
    const copyPath = path.join(projectDir, ".perfgym", "conflicts", rel);
    fs.writeFileSync(copyPath, "# partial merge work\n", "utf8");

    const second = json(update({ yes: true }));

    expect(second.applied?.preservedConflicts).toEqual([`.perfgym/conflicts/${rel}`]);
    expect(second.applied?.conflicts).toEqual([]);
    expect(fs.readFileSync(copyPath, "utf8")).toBe("# partial merge work\n");
    expect(fs.readFileSync(abs(rel), "utf8")).toBe("# local tuning\n");
  });

  it("creates new pack files and pins them", () => {
    const rel = "rules/ts-brand-new.yml";
    fs.writeFileSync(
      packAbs(`typescript/${rel}`),
      "id: ts-brand-new\nlanguage: TypeScript\nseverity: warning\nmessage: new\nrule:\n  pattern: $X\n",
      "utf8",
    );

    const appliedRes = update({ yes: true });
    const doc = json(appliedRes);

    expect(appliedRes.exitCode).toBe(0);
    expect(doc.files.find((file) => file.path === rel)?.action).toBe("create");
    expect(fs.existsSync(abs(rel))).toBe(true);
    expect(readManifest(projectDir).files[rel]).toBe(
      `sha256:${sha256(fs.readFileSync(packAbs(`typescript/${rel}`)))}`,
    );
    expect(doctor().exitCode).toBe(0);
  });

  it("is idempotent: a second applied run changes nothing", () => {
    editPackFile("typescript/rules/ts-env-read.yml", (contents) => `${contents}# upstream\n`);
    expect(update({ yes: true }).exitCode).toBe(0);
    const manifestAfterFirst = manifestText(projectDir);
    const treeAfterFirst = walkFiles(projectDir).map((rel) => [rel, readNormalized(abs(rel))] as const);

    const second = update({ yes: true });
    const doc = json(second);

    expect(second.exitCode).toBe(0);
    expect(doc.files.every((file) => file.action === "unchanged")).toBe(true);
    expect(doc.applied?.manifestWritten).toBe(false);
    expect(manifestText(projectDir)).toBe(manifestAfterFirst);
    expect(walkFiles(projectDir).map((rel) => [rel, readNormalized(abs(rel))] as const)).toEqual(treeAfterFirst);
  });

  it("treats a CRLF (core.autocrlf=true) checkout as unchanged and keeps the manifest bytes", () => {
    for (const rel of walkFiles(projectDir)) {
      const target = abs(rel);
      const crlf = fs.readFileSync(target, "utf8").replace(/\r\n/g, "\n").replace(/\n/g, "\r\n");
      fs.writeFileSync(target, crlf, "utf8");
    }
    const manifestBefore = manifestText(projectDir);
    expect(manifestBefore).toContain("\r\n");

    const res = update({ yes: true });
    const doc = json(res);

    expect(res.exitCode).toBe(0);
    expect(doc.files.every((file) => file.action === "unchanged")).toBe(true);
    expect(manifestText(projectDir)).toBe(manifestBefore);
    expect(doctor().exitCode).toBe(0);
  });

  it("writes the manifest last: a failed file write leaves the old manifest intact", () => {
    const rel = "rules/ts-single-owner.yml";
    editPackFile(`typescript/${rel}`, (contents) => `${contents}# upstream\n`);
    const plan = planUpdate({ cwd: projectDir, packsRoot: packsDir });
    const manifestBefore = manifestText(projectDir);

    // A directory where the plan wants to write a file makes the write throw.
    fs.rmSync(abs(rel));
    fs.mkdirSync(abs(rel));

    expect(() => applyUpdatePlan(plan)).toThrow();
    expect(manifestText(projectDir)).toBe(manifestBefore);
  });

  it("leaves no temp file behind when the manifest rename fails", () => {
    editPackFile("typescript/rules/ts-single-owner.yml", (contents) => `${contents}# upstream\n`);
    const plan = planUpdate({ cwd: projectDir, packsRoot: packsDir });

    // Replace the manifest file with a directory so the final rename fails.
    fs.rmSync(abs(MANIFEST_PATH));
    fs.mkdirSync(abs(MANIFEST_PATH));

    expect(() => applyUpdatePlan(plan)).toThrow();
    const leftovers = fs.readdirSync(abs(".perfgym")).filter((name) => name.includes(".tmp-"));
    expect(leftovers).toEqual([]);
  });

  it("reports a real per-file diff with added/removed counts before applying", () => {
    editPackFile("typescript/rules/ts-raw-fetch.yml", (contents) =>
      contents.replace(/\n/g, "\n# shifted\n"),
    );

    const preview = update({ format: "markdown" });
    expect(preview.exitCode).toBe(0);
    expect(preview.text).toContain("| File | Action | Added | Removed |");
    expect(preview.text).toContain("```diff");
    expect(preview.text).toContain("Dry run: nothing written");
  });

  it("throws the documented ConfigError when there is no manifest", () => {
    fs.rmSync(abs(MANIFEST_PATH));

    let thrown: unknown;
    try {
      update();
    } catch (error: unknown) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toMatch(/perfgym init --stack/);
    expect((thrown as { _tag?: string })._tag).toBe("ConfigError");
    expect((thrown as { reason?: string }).reason).toBe("missing");
  });

  it("throws the documented ConfigError for an unknown manifest stack", () => {
    const text = manifestText(projectDir).replace('stack = "typescript"', 'stack = "ruby"');
    fs.writeFileSync(abs(MANIFEST_PATH), text, "utf8");

    expect(() => update()).toThrow(/unknown stack/);
  });

  it("works from a packed install (node bin/perfgym.js update)", () => {
    const distCli = path.join(repoRoot, "dist", "cli.js");
    if (!fs.existsSync(distCli)) return;

    const res = spawnSync(
      process.execPath,
      [path.join(repoRoot, "bin", "perfgym.js"), "update", "--format", "json"],
      { cwd: projectDir, encoding: "utf8" },
    );

    expect(res.status, res.stderr).toBe(0);
    const doc = JSON.parse(res.stdout) as { ok: boolean; files: Array<{ action: string }> };
    expect(doc.ok).toBe(true);
    expect(doc.files.every((file) => file.action === "unchanged")).toBe(true);
  });

  it("registers the update command with preview/apply/format options", () => {
    const command = program.commands.find((candidate) => candidate.name() === "update");
    expect(command).toBeDefined();
    const flags = (command?.options ?? []).map((option) => option.long);
    expect(flags).toEqual(expect.arrayContaining(["--dry-run", "--yes", "--format"]));
    expect(command?.description()).toMatch(/preview by default/);
  });

  const astGrepAvailable = spawnSync("ast-grep", ["--version"], { encoding: "utf8", timeout: 5000 }).status === 0;

  it.skipIf(!astGrepAvailable)(
    "end-to-end: an updated example project keeps gate and doctor green",
    () => {
      editPackFile("typescript/rules/ts-single-owner.yml", (contents) => `${contents}# upstream change\n`);
      bumpPackVersion("typescript", "9.9.9");
      expect(update({ yes: true }).exitCode).toBe(0);

      const gate = spawnSync("bash", [path.join(projectDir, "scripts", "gate-ts.sh"), "--format", "json"], {
        cwd: projectDir,
        encoding: "utf8",
        timeout: 60000,
      });
      expect(gate.status, gate.stdout + gate.stderr).toBe(0);
      expect((JSON.parse(gate.stdout) as { passed: boolean }).passed).toBe(true);
      expect(doctor().exitCode).toBe(0);
    },
  );

  // ------------------------------------------------------------- CI templates

  it("drops a legacy perfgym.toml manifest pin without deleting or conflicting with the file", () => {
    const gatePath = abs("perfgym.toml");
    const baseDigest = `sha256:${sha256(fs.readFileSync(gatePath))}`;
    // Simulate a pre-#167 manifest with an unmodified perfgym.toml.
    fs.writeFileSync(
      abs(MANIFEST_PATH),
      `${manifestText(projectDir).trimEnd()}\n"perfgym.toml" = "${baseDigest}"\n`,
      "utf8",
    );

    const preview = json(update());
    expect(preview.ok).toBe(true);
    expect(preview.conflicts).toEqual([]);
    expect(preview.files.find((file) => file.path === "perfgym.toml")?.action).toBe("drop-pin");

    const appliedRes = update({ yes: true });
    const appliedDoc = json(appliedRes);
    expect(appliedRes.exitCode).toBe(0);
    expect(appliedDoc.applied?.deleted).toEqual([]);
    expect(fs.existsSync(gatePath)).toBe(true);
    expect(readManifest(projectDir).files["perfgym.toml"]).toBeUndefined();
    expect(doctor().exitCode).toBe(0);

    // Repeat with a customised perfgym.toml and a legacy pin.
    const customStep = '\n[[steps]]\nname = "custom-eslint"\nkind = "eslint"\nconfig = "eslint.config.mjs"\npaths = ["src"]\n';
    fs.appendFileSync(gatePath, customStep, "utf8");
    fs.writeFileSync(
      abs(MANIFEST_PATH),
      `${manifestText(projectDir).trimEnd()}\n"perfgym.toml" = "${baseDigest}"\n`,
      "utf8",
    );

    const customRes = update({ yes: true });
    const customDoc = json(customRes);
    expect(customRes.exitCode).toBe(0);
    expect(customDoc.conflicts).toEqual([]);
    expect(customDoc.files.find((file) => file.path === "perfgym.toml")?.action).toBe("drop-pin");
    expect(fs.readFileSync(gatePath, "utf8")).toContain("custom-eslint");
    expect(readManifest(projectDir).files["perfgym.toml"]).toBeUndefined();
    expect(doctor().exitCode).toBe(0);
  });

  it("leaves a customised perfgym.toml untouched and untracked on update", () => {
    const gatePath = abs("perfgym.toml");
    fs.appendFileSync(
      gatePath,
      '\n[[steps]]\nname = "custom-eslint"\nkind = "eslint"\nconfig = "eslint.config.mjs"\npaths = ["src"]\n',
      "utf8",
    );
    const before = manifestText(projectDir);

    const res = update({ yes: true });
    const doc = json(res);

    expect(res.exitCode).toBe(0);
    expect(doc.ok).toBe(true);
    expect(doc.files.find((file) => file.path === "perfgym.toml")).toBeUndefined();
    expect(fs.readFileSync(gatePath, "utf8")).toContain("custom-eslint");
    expect(manifestText(projectDir)).toBe(before);
    expect(doctor().exitCode).toBe(0);
  });

  it("scaffolds the CI caller templates as user-owned starter files", () => {
    expect(fs.existsSync(abs(".github/workflows/perfgym.yml"))).toBe(true);
    expect(fs.existsSync(abs(".woodpecker.yml"))).toBe(true);

    // They are deliberately untracked, so update/doctor never manage them...
    expect(readManifest(projectDir).files[".github/workflows/perfgym.yml"]).toBeUndefined();
    // ...and a consumer edit is never clobbered by a re-run.
    fs.appendFileSync(abs(".woodpecker.yml"), "# consumer edit\n", "utf8");
    expect(runInit({ cwd: projectDir, stack: "typescript" }).success).toBe(true);
    expect(fs.readFileSync(abs(".woodpecker.yml"), "utf8")).toContain("# consumer edit");
  });

  it("reads the source->destination mapping from data, not code", () => {
    fs.writeFileSync(
      packAbs("templates/ci/manifest.json"),
      JSON.stringify({
        templates: [{ source: "woodpecker-perfgym.yml", destination: "ci/custom-pipeline.yml" }],
      }),
      "utf8",
    );

    const files = collectScaffoldFiles("typescript", packsDir);
    const mapped = files.find((file) => file.path === "ci/custom-pipeline.yml");

    expect(mapped).toBeDefined();
    expect(mapped?.tracked).toBe(false);
    expect(readCiTemplateMappings(packsDir)).toEqual([
      { source: "woodpecker-perfgym.yml", destination: "ci/custom-pipeline.yml" },
    ]);
  });

  it("rejects a CI template mapping that escapes the project root", () => {
    fs.writeFileSync(
      packAbs("templates/ci/manifest.json"),
      JSON.stringify({ templates: [{ source: "woodpecker-perfgym.yml", destination: "../evil.yml" }] }),
      "utf8",
    );

    expect(() => readCiTemplateMappings(packsDir)).toThrow(/inside the project/);
  });

  it("ships valid, wireable GitHub reusable workflow and callers", () => {
    const reusablePath = path.join(repoRoot, ".github", "workflows", "perfgym-gate.yml");
    const githubCallerPath = path.join(sourcePacks, "templates", "ci", "github-perfgym.yml");
    const woodpeckerPath = path.join(sourcePacks, "templates", "ci", "woodpecker-perfgym.yml");

    const reusable = parseYaml(fs.readFileSync(reusablePath, "utf8")) as {
      on: { workflow_call?: { inputs?: Record<string, unknown> } };
      jobs: Record<string, { steps?: Array<{ run?: string }> }>;
    };
    expect(reusable.on.workflow_call).toBeDefined();
    expect(Object.keys(reusable.on.workflow_call?.inputs ?? {})).toEqual(
      expect.arrayContaining(["base-ref", "config"]),
    );
    expect(reusable.jobs.gate?.steps?.some((step) => step.run?.includes("perfgym_gate.py"))).toBe(true);

    const caller = parseYaml(fs.readFileSync(githubCallerPath, "utf8")) as {
      jobs: Record<string, { uses?: string; with?: Record<string, string> }>;
    };
    const callerJob = Object.values(caller.jobs)[0];
    expect(callerJob?.uses).toMatch(/^parth5012\/perfgym\/\.github\/workflows\/perfgym-gate\.yml@/);
    expect(callerJob?.with?.config).toBeTruthy();

    const woodpecker = parseYaml(fs.readFileSync(woodpeckerPath, "utf8")) as {
      steps: Record<string, { image?: string; commands?: string[] }>;
    };
    const step = Object.values(woodpecker.steps)[0];
    expect(step?.image).toBeTruthy();
    expect(step?.commands?.some((command) => command.includes("perfgym_gate.py"))).toBe(true);
  });

  it("keeps the CI template mapping and its sources in sync", () => {
    const mappings = readCiTemplateMappings(sourcePacks);
    expect(mappings.length).toBeGreaterThanOrEqual(2);
    for (const mapping of mappings) {
      expect(fs.existsSync(path.join(sourcePacks, "templates", "ci", mapping.source))).toBe(true);
      expect(mapping.destination).not.toContain("\\");
    }
  });
});
