/**
 * `perfgym doctor` (ticket #125) — detect drift between a scaffolded project
 * and the pack sources it was generated from.
 *
 * `.perfgym/manifest.toml` (written by `perfgym init --stack`) is the seam:
 * it records the pack version pins and the sha256 of every scaffolded file.
 * Doctor re-reads the *current* pack sources and reports one line per
 * problem:
 *
 * - `stale-gate-engine` — the gate engine pin or copy is older than perfgym;
 * - `stale-pack`        — a lint pack pin or file is older than its source;
 * - `lowered-floor`     — a `perfgym.toml` floor sits below the committed one;
 * - `missing-pin`       — a pack the stack needs has no version pin;
 * - `outdated-pin` / `unknown-pin` — a declared PerfGym dependency pin
 *   (`package.json` npm, `requirements.txt`/`pyproject.toml` pip) is held
 *   back or cannot be satisfied by any known version (see `pins.ts`; the
 *   registry lookup behind it is opt-in and never fails offline);
 * - `modified-file` / `missing-file` / `missing-checksum` — local drift the
 *   manifest cannot explain on its own.
 *
 * Problems are sorted by kind, then subject, so the output is stable enough
 * to be the Phase 2 prototype-review surface. Exit codes follow the CLI
 * table: 0 clean, 1 problems found, 2 usage/config error (manifest missing
 * or invalid). The markdown report goes to stdout even when it exits 1; a
 * config error is a thrown `ConfigError` and books exit 2.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { ConfigError, ERR_CONFIG, type OutputFormat } from "../../../core/src/index.js";
import type { LifecycleCommandResult } from "./lifecycle.js";
import {
  checkPins,
  pinProblems,
  type PinCheck,
  type RegistryVersions,
} from "./pins.js";
import {
  GATE_ENGINE_PATH,
  GATE_PACK_ID,
  MANIFEST_PATH,
  collectScaffoldFiles,
  generateGateToml,
  hashExistingFile,
  isInitStack,
  parseManifestToml,
  parseTomlTable,
  readPerfgymVersion,
  resolveLintPacksRoot,
  sha256,
  type InitStack,
  type ParsedManifest,
} from "../scaffold.js";

export type DoctorProblemKind =
  | "stale-gate-engine"
  | "stale-pack"
  | "missing-pin"
  | "outdated-pin"
  | "unknown-pin"
  | "lowered-floor"
  | "modified-file"
  | "missing-file"
  | "missing-checksum";

export interface DoctorProblem {
  kind: DoctorProblemKind;
  /** File path, pack id or floor key the problem is about. */
  subject: string;
  /** What is wrong, in one sentence. */
  message: string;
  /** The command or edit that resolves it. */
  fix: string;
}

export interface DoctorSummary {
  packs: number;
  files: number;
  floors: number;
  /** Declared dependency pins that were inspected (npm + pip). */
  pins: number;
  problems: number;
}

export interface DoctorReport {
  ok: boolean;
  stack: InitStack;
  manifestPath: string;
  perfgymVersion: string;
  summary: DoctorSummary;
  /** PerfGym dependency pins declared by the project (empty when none). */
  pins: PinCheck[];
  problems: DoctorProblem[];
}

export interface DoctorCommandOptions {
  /** Project root to inspect (defaults to the process working directory). */
  cwd?: string;
  format: OutputFormat;
  /** Pack template root to compare against (defaults to the installed packs). */
  packsRoot?: string;
  /**
   * Published npm/PyPI versions per package, when the caller opted into a
   * registry check. Absent means offline: pins are verified against the
   * versions this install ships only.
   */
  registryVersions?: RegistryVersions;
}

const byCodeUnit = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** Display paths POSIX-style so reports are identical on every platform. */
const toPosix = (rel: string): string => rel.split(path.sep).join("/");

/** Short hash for human-scannable lines; the file itself is the source of truth. */
const shortSha = (digest: string): string => `${digest.slice(0, 19)}…`;

/** Stable problem order: headline kinds first, then subject. */
const KIND_ORDER: readonly DoctorProblemKind[] = [
  "stale-gate-engine",
  "stale-pack",
  "missing-pin",
  "outdated-pin",
  "unknown-pin",
  "lowered-floor",
  "modified-file",
  "missing-file",
  "missing-checksum",
];

const sortProblems = (problems: readonly DoctorProblem[]): DoctorProblem[] =>
  [...problems].sort(
    (a, b) =>
      KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind) || byCodeUnit(a.subject, b.subject),
  );

const manifestConfigError = (reason: "missing" | "invalid", message: string): ConfigError =>
  new ConfigError({ code: ERR_CONFIG, configPath: MANIFEST_PATH, reason, message });

/**
 * Compare a project against the pack sources installed with this perfgym.
 *
 * Throws `ConfigError` (exit 2) when there is nothing usable to compare:
 * no manifest, an unsupported manifest version, or an unknown stack.
 */
export function inspectProject(
  cwd: string = process.cwd(),
  packsRoot: string = resolveLintPacksRoot(),
  registryVersions?: RegistryVersions,
): DoctorReport {
  const root = path.resolve(cwd);
  const manifestFile = path.join(root, MANIFEST_PATH);
  if (!fs.existsSync(manifestFile)) {
    throw manifestConfigError(
      "missing",
      `No \`${MANIFEST_PATH}\` found under ${root}. Run \`perfgym init --stack <stack>\` to scaffold a project first.`,
    );
  }

  let manifest: ParsedManifest;
  try {
    manifest = parseManifestToml(fs.readFileSync(manifestFile, "utf8"));
  } catch (error: unknown) {
    // A malformed TOML value (e.g. an invalid JSON escape) is a config error,
    // not an unknown failure: keep the documented exit 2 contract.
    throw manifestConfigError(
      "invalid",
      `\`${MANIFEST_PATH}\` is not valid TOML: ${error instanceof Error ? error.message : String(error)}. Re-run \`perfgym init --stack <stack> --force\`.`,
    );
  }
  if (manifest.version !== 1) {
    throw manifestConfigError(
      "invalid",
      `Unsupported \`${MANIFEST_PATH}\` version ${manifest.version ?? "(missing)"}; expected 1. Re-run \`perfgym init --stack <stack> --force\`.`,
    );
  }
  const stack = manifest.stack;
  if (stack === undefined || !isInitStack(stack)) {
    throw manifestConfigError(
      "invalid",
      `\`${MANIFEST_PATH}\` records unknown stack ${stack === undefined ? "(missing)" : `"${stack}"`}; expected typescript, python or fullstack.`,
    );
  }

  const perfgymVersion = readPerfgymVersion();
  const expectedFiles = collectScaffoldFiles(stack, packsRoot, perfgymVersion);
  // `collectScaffoldFiles` also returns user-owned starter output (tracked:
  // false): init writes it, but it is deliberately absent from the manifest
  // and meant to be edited, so it must never count as drift.
  const trackedFiles = expectedFiles.filter((file) => file.tracked !== false);
  const sourceByPath = new Map(expectedFiles.map((file) => [file.path, file] as const));
  const expectedPacks = new Map<string, string>();
  for (const file of trackedFiles) {
    expectedPacks.set(file.pack, file.packVersion);
  }

  const problems: DoctorProblem[] = [];
  const reinit = `run \`perfgym init --stack ${stack} --force\``;
  const update = "run `perfgym update --yes`";

  // --- Pins: every pack the stack scaffolds must be pinned at its source version.
  for (const [pack, version] of [...expectedPacks.entries()].sort(([a], [b]) => byCodeUnit(a, b))) {
    const pinned = manifest.packs[pack];
    if (pinned === undefined) {
      problems.push({
        kind: "missing-pin",
        subject: pack,
        message: `\`${pack}\` has no version pin in the manifest (expected ${version})`,
        fix: update,
      });
      continue;
    }
    if (pinned !== version) {
      const isGate = pack === GATE_PACK_ID;
      problems.push({
        kind: isGate ? "stale-gate-engine" : "stale-pack",
        subject: pack,
        message: isGate
          ? `gate engine is pinned at ${pinned} but this perfgym ships ${version}`
          : `lint pack \`${pack}\` is pinned at ${pinned} but the current pack ships ${version}`,
        fix: update,
      });
    }
  }
  for (const pack of Object.keys(manifest.packs).sort(byCodeUnit)) {
    if (!expectedPacks.has(pack)) {
      problems.push({
        kind: "stale-pack",
        subject: pack,
        message: `\`${pack}\` is pinned but is not part of the ${stack} stack`,
        fix: `remove the pin or ${update}`,
      });
    }
  }

  // --- Checksums: manifest vs disk vs the current pack source.
  for (const rel of Object.keys(manifest.files).sort(byCodeUnit)) {
    const recorded = manifest.files[rel];
    const target = path.join(root, rel);
    const actual = fs.existsSync(target) ? `sha256:${hashExistingFile(target)}` : null;
    const source = sourceByPath.get(rel);
    const sourceSha = source === undefined ? undefined : `sha256:${sha256(source.contents)}`;
    const staleKind: DoctorProblemKind = rel === GATE_ENGINE_PATH ? "stale-gate-engine" : "stale-pack";

    if (actual === null) {
      problems.push({
        kind: "missing-file",
        subject: rel,
        message: "recorded in the manifest but missing on disk",
        fix: `restore it from the pack or ${reinit}`,
      });
    } else if (actual !== recorded) {
      if (sourceSha !== undefined && actual === sourceSha) {
        problems.push({
          kind: staleKind,
          subject: rel,
          message: "matches the current pack source but the manifest checksum is out of date",
          fix: update,
        });
      } else {
        problems.push({
          kind: "modified-file",
          subject: rel,
          message: "was modified after scaffolding (checksum mismatch)",
          fix: `review the edit, then ${reinit} to restore the pack copy`,
        });
      }
    } else if (sourceSha === undefined) {
      problems.push({
        kind: staleKind,
        subject: rel,
        message: "is tracked but no longer shipped by the current pack sources",
        fix: `delete it or ${update}`,
      });
    } else if (recorded !== sourceSha) {
      problems.push({
        kind: staleKind,
        subject: rel,
        message: `copy is older than the current pack source (${shortSha(recorded)} → ${shortSha(sourceSha)})`,
        fix: update,
      });
    }
  }
  for (const file of trackedFiles) {
    if (manifest.files[file.path] === undefined) {
      problems.push({
        kind: "missing-checksum",
        subject: file.path,
        message: "the current pack ships this file but the manifest has no checksum for it",
        fix: update,
      });
    }
  }

  // --- Floors: compare the project's gate floors with the committed scaffold.
  const gateConfigPath = path.join(root, "perfgym.toml");
  const expectedFloors = parseTomlTable(generateGateToml(stack), "floors");
  const floorKeys = Object.keys(expectedFloors).sort(byCodeUnit);
  if (fs.existsSync(gateConfigPath)) {
    const currentFloors = parseTomlTable(fs.readFileSync(gateConfigPath, "utf8"), "floors");
    for (const key of floorKeys) {
      const expected = expectedFloors[key];
      if (typeof expected !== "number") continue;
      const raw = currentFloors[key];
      const current = typeof raw === "number" ? raw : undefined;
      if (current === undefined) {
        problems.push({
          kind: "lowered-floor",
          subject: `floors.${key}`,
          message: `floor \`${key}\` is missing (the scaffold commits ${expected})`,
          fix: `restore \`${key} = ${expected}\` in \`perfgym.toml\``,
        });
      } else if (current < expected) {
        problems.push({
          kind: "lowered-floor",
          subject: `floors.${key}`,
          message: `floor \`${key}\` was lowered from ${expected} to ${current}`,
          fix: `restore \`${key} = ${expected}\` in \`perfgym.toml\``,
        });
      }
    }
  }

  // --- Pins: PerfGym dependency pins the consumer declares in its own
  // manifests. Offline this only knows the versions this install ships; the
  // registry lookup is opt-in and an unavailable lookup is never a problem.
  const pins = checkPins({
    root,
    packsRoot,
    ...(registryVersions === undefined ? {} : { registryVersions }),
  });
  for (const pinProblem of pinProblems(pins)) {
    problems.push({
      kind: pinProblem.kind,
      subject: pinProblem.subject,
      message: pinProblem.message,
      fix: pinProblem.fix,
    });
  }

  // A lowered floor also changes perfgym.toml's checksum; report the specific
  // floor line instead of a duplicate generic drift line for that file. A
  // deliberately raised floor keeps the generic line (the manifest drifted).
  const hasFloorProblem = problems.some((problem) => problem.kind === "lowered-floor");
  const filtered = hasFloorProblem
    ? problems.filter(
        (problem) =>
          problem.subject !== "perfgym.toml" ||
          (problem.kind !== "modified-file" && problem.kind !== "stale-pack"),
      )
    : problems;

  const sorted = sortProblems(filtered);
  return {
    ok: sorted.length === 0,
    stack,
    manifestPath: toPosix(MANIFEST_PATH),
    perfgymVersion,
    summary: {
      packs: expectedPacks.size,
      files: trackedFiles.length,
      floors: floorKeys.length,
      pins: pins.length,
      problems: sorted.length,
    },
    pins,
    problems: sorted,
  };
}

const KIND_LABEL: Readonly<Record<DoctorProblemKind, string>> = {
  "stale-gate-engine": "stale gate engine",
  "stale-pack": "stale pack",
  "missing-pin": "missing pin",
  "outdated-pin": "outdated pin",
  "unknown-pin": "unknown pin",
  "lowered-floor": "lowered floor",
  "modified-file": "modified file",
  "missing-file": "missing file",
  "missing-checksum": "missing checksum",
};

/** One compact line for the dependency pins, or none when nothing is pinned. */
const renderPinSummary = (pins: readonly PinCheck[]): string[] => {
  if (pins.length === 0) return [];
  const count = (status: PinCheck["status"]): number =>
    pins.filter((pin) => pin.status === status).length;
  const npm = pins.filter((pin) => pin.ecosystem === "npm").length;
  const lines = [
    `- **Pins:** ${pins.length} declared (npm ${npm}, pip ${pins.length - npm}): ${count("current")} current, ${count("outdated")} outdated, ${count("ahead")} ahead, ${count("unknown-version")} unresolved, ${count("unavailable")} registry-unavailable, ${count("skipped")} skipped`,
  ];
  if (pins.every((pin) => !pin.registryChecked)) {
    lines.push(
      "  - Registry lookup is opt-in: re-run `perfgym doctor --registry` to check pins against npm/PyPI (best-effort, never fails offline).",
    );
  }
  return lines;
};

export function renderDoctorMarkdown(report: DoctorReport): string {
  const lines = [
    "### 🩺 PerfGym Doctor",
    "",
    `- **Manifest:** \`${report.manifestPath}\` (stack \`${report.stack}\`)`,
    `- **Checked:** ${report.summary.packs} pack pin(s), ${report.summary.files} file(s), ${report.summary.floors} floor(s), ${report.summary.pins} dependency pin(s)`,
    `- **Problems:** ${report.summary.problems}`,
    ...renderPinSummary(report.pins),
  ];
  if (report.ok) {
    lines.push(
      "",
      "✅ Pins, checksums and floors all match the pack sources this perfgym ships.",
    );
    return lines.join("\n");
  }
  for (const problem of report.problems) {
    lines.push(
      "",
      `- ❌ **${KIND_LABEL[problem.kind]}** \`${problem.subject}\` — ${problem.message}.`,
      `  - Fix: ${problem.fix}.`,
    );
  }
  return lines.join("\n");
}

export function doctorJson(report: DoctorReport): string {
  return JSON.stringify(
    {
      ok: report.ok,
      stack: report.stack,
      manifestPath: report.manifestPath,
      perfgymVersion: report.perfgymVersion,
      summary: report.summary,
      pins: report.pins,
      problems: report.problems,
    },
    null,
    2,
  );
}

/**
 * Run `perfgym doctor` in `cwd`.
 *
 * A report with problems is still a normal result (exit 1, markdown on
 * stdout); only an unusable project throws `ConfigError` (exit 2).
 */
export function runDoctorCommand(options: DoctorCommandOptions): LifecycleCommandResult {
  const report = inspectProject(options.cwd, options.packsRoot, options.registryVersions);
  return {
    text: options.format === "json" ? doctorJson(report) : renderDoctorMarkdown(report),
    exitCode: report.ok ? 0 : 1,
    failed: false,
  };
}
