import * as fs from "node:fs";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { detectProjectLanguage } from "./project-language.js";

/**
 * `perfgym init --stack ...` scaffolding.
 *
 * The Phase 1 examples (`examples/minimal-ts`, `examples/minimal-py`,
 * `examples/full-stack`) are the reference output trees: every file written
 * here must be byte-identical (modulo checkout line endings) to its example
 * counterpart. Templates are read from `packages/lint-packs/` so there is a
 * single source of truth; `dist/lint-packs/` is a build-time copy for packed
 * installs (see `vite.config.ts`).
 */

export type InitStack = "typescript" | "python" | "fullstack";

export const INIT_STACKS: readonly InitStack[] = ["typescript", "python", "fullstack"] as const;

/** Phase 1 example tree each stack reproduces. */
export const EXAMPLE_DIR_BY_STACK: Readonly<Record<InitStack, string>> = {
  typescript: path.join("examples", "minimal-ts"),
  python: path.join("examples", "minimal-py"),
  fullstack: path.join("examples", "full-stack"),
};

/** POSIX on every platform: it is printed in JSON/markdown output. */
export const MANIFEST_PATH = ".perfgym/manifest.toml";

export const GATE_PACK_ID = "perfgym:gate";

/** The generic gate engine; `perfgym doctor` treats it as its own drift kind. */
export const GATE_ENGINE_PATH = "perfgym_gate.py";

/** The user-owned gate config; doctor checks its floors, never its checksum. */
export const GATE_CONFIG_PATH = "perfgym.toml";

/**
 * Detect the stack to scaffold from the project's own manifests:
 * `package.json` -> TypeScript, `pyproject.toml`/`requirements.txt` -> Python,
 * both -> full-stack (that precedence wins over everything else). With no
 * Node/Python manifest, reuse the shared `detectProjectLanguage` fallback so a
 * Cargo/go/Gradle-only project keeps the same starter language as plain
 * `perfgym init`; only TypeScript and Python lint packs exist, so any other
 * language still scaffolds the TypeScript gate.
 */
export function detectInitStack(rootDir: string): InitStack {
  const hasNode = fs.existsSync(path.join(rootDir, "package.json"));
  const hasPython =
    fs.existsSync(path.join(rootDir, "pyproject.toml")) ||
    fs.existsSync(path.join(rootDir, "requirements.txt"));
  if (hasNode && hasPython) return "fullstack";
  if (hasPython) return "python";
  if (hasNode) return "typescript";
  return detectProjectLanguage(rootDir) === "python" ? "python" : "typescript";
}

export function isInitStack(value: string): value is InitStack {
  return (INIT_STACKS as readonly string[]).includes(value);
}

/**
 * Locate the lint-pack template root.
 *
 * Two layouts are supported, mirroring the linter defaults resolution:
 * - source/tests: `packages/cli/src/scaffold.ts` -> `packages/lint-packs/`
 * - built: `dist/cli.js` -> `dist/lint-packs/` (copied by the Vite plugin)
 */
export function resolveLintPacksRoot(): string {
  const candidates = [
    new URL("../../lint-packs/", import.meta.url),
    new URL("./lint-packs/", import.meta.url),
  ];
  for (const candidate of candidates) {
    const dir = fileURLToPath(candidate);
    if (
      fs.existsSync(path.join(dir, "typescript", "manifest.json")) &&
      fs.existsSync(path.join(dir, "python", "manifest.json"))
    ) {
      return dir;
    }
  }
  throw new Error(
    "PerfGym lint pack templates were not found. Reinstall perfgym or run `perfgym init` from a full checkout.",
  );
}

/**
 * The CLI version pinned in the manifest. Read from the nearest package.json:
 * repo root in source/tests, package root in a packed install. Checking the
 * closest candidate first keeps a consumer's own package.json out of the way.
 */
export function readPerfgymVersion(): string {
  for (const rel of ["../package.json", "../../../package.json"]) {
    const candidate = fileURLToPath(new URL(rel, import.meta.url));
    if (!fs.existsSync(candidate)) continue;
    const parsed = JSON.parse(fs.readFileSync(candidate, "utf8")) as { name?: unknown; version?: unknown };
    if (typeof parsed.name === "string" && parsed.name === "perfgym" && typeof parsed.version === "string") {
      return parsed.version;
    }
  }
  return "0.0.0";
}

export type ScaffoldAction = "create" | "skip" | "overwrite" | "conflict";

export interface ScaffoldPlanEntry {
  /** Path relative to the project root, always POSIX separators. */
  path: string;
  contents: string;
  sha256: string;
  /** Pack that owns the file (recorded in the manifest). */
  pack: string;
  packVersion: string;
  action: ScaffoldAction;
  /** Whether the manifest tracks this file's checksum. */
  tracked: boolean;
  /** POSIX permission bits for executable shims (ignored on Windows). */
  mode?: number;
}

export interface ScaffoldPlan {
  stack: InitStack;
  entries: ScaffoldPlanEntry[];
  manifestPath: string;
  manifestContents: string;
  conflicts: string[];
}

export interface ScaffoldFile {
  path: string;
  contents: string;
  pack: string;
  packVersion: string;
  /** POSIX permission bits for executable shims (ignored on Windows). */
  mode?: number;
  /**
   * Whether `.perfgym/manifest.toml` records this file's checksum. Pack/gate
   * wiring is tracked; user-owned starter output is not (it is meant to be
   * edited, like `.perfgym.yaml`).
   */
  tracked?: boolean;
  /**
   * Policy for an existing file: `"refuse"` (default) blocks the run unless
   * `--force`, `"skip"` leaves user-owned files untouched.
   */
  onExisting?: "refuse" | "skip";
}

export const sha256 = (contents: string | Buffer): string =>
  createHash("sha256").update(contents).digest("hex");

/** Normalise checkout line endings so output is identical on every platform. */
const toLf = (contents: string): string => contents.replace(/\r\n/g, "\n");

const readText = (file: string): string => toLf(fs.readFileSync(file, "utf8"));

/**
 * Hash an existing file the same way templates are hashed (LF-normalised), so
 * a checkout with `core.autocrlf=true` is not mistaken for a conflict or for
 * tampering.
 */
export const hashExistingFile = (file: string): string => sha256(readText(file));

interface PackManifest {
  id: string;
  version: string;
}

const readPackManifest = (packsRoot: string, pack: string): PackManifest => {
  const raw = JSON.parse(fs.readFileSync(path.join(packsRoot, pack, "manifest.json"), "utf8")) as {
    id?: unknown;
    version?: unknown;
  };
  if (typeof raw.id !== "string" || typeof raw.version !== "string") {
    throw new Error(`Invalid ${pack} lint pack manifest: expected string 'id' and 'version'.`);
  }
  return { id: raw.id, version: raw.version };
};

const listRuleFiles = (packsRoot: string): string[] => {
  const rulesDir = path.join(packsRoot, "typescript", "rules");
  return fs
    .readdirSync(rulesDir)
    .filter((file) => file.endsWith(".yml"))
    .sort()
    .map((file) => `rules/${file}`);
};

const typescriptPackFiles = (packsRoot: string): ScaffoldFile[] => {
  const manifest = readPackManifest(packsRoot, "typescript");
  const files = ["sgconfig.yml", "eslint.config.mjs", ".dependency-cruiser.cjs", ...listRuleFiles(packsRoot)];
  return files.map((rel) => ({
    path: rel,
    contents: readText(path.join(packsRoot, "typescript", rel)),
    pack: manifest.id,
    packVersion: manifest.version,
  }));
};

const pythonPackFiles = (packsRoot: string): ScaffoldFile[] => {
  const manifest = readPackManifest(packsRoot, "python");
  return ["ruff.base.toml", "ast_guards.py"].map((rel) => ({
    path: rel,
    contents: readText(path.join(packsRoot, "python", rel)),
    pack: manifest.id,
    packVersion: manifest.version,
  }));
};

/** The stack-specific `perfgym.toml` gate config (matches the Phase 1 examples). */
export function generateGateToml(stack: InitStack): string {
  if (stack === "typescript") {
    return [
      "[floors]",
      "min_lint_score = 100",
      "",
      "[[steps]]",
      'name = "ts-ast-grep"',
      'kind = "ast-grep"',
      'config = "sgconfig.yml"',
      'paths = ["src"]',
      "",
    ].join("\n");
  }
  if (stack === "python") {
    return [
      "[floors]",
      "min_lint_score = 100",
      "",
      "[[steps]]",
      'name = "py-ruff"',
      'kind = "ruff"',
      'config = "ruff.base.toml"',
      'paths = ["src"]',
      "",
      "[[steps]]",
      'name = "py-ast-guards"',
      'kind = "python-ast"',
      'script = "ast_guards.py"',
      'paths = ["src"]',
      "",
    ].join("\n");
  }
  return [
    "[floors]",
    "min_lint_score = 100",
    "",
    "[[steps]]",
    'name = "frontend-ast-grep"',
    'kind = "ast-grep"',
    'config = "sgconfig.yml"',
    'paths = ["frontend/src"]',
    "",
    "[[steps]]",
    'name = "backend-ruff"',
    'kind = "ruff"',
    'config = "ruff.base.toml"',
    'paths = ["backend/src"]',
    "",
    "[[steps]]",
    'name = "backend-ast-guards"',
    'kind = "python-ast"',
    'script = "ast_guards.py"',
    'paths = ["backend/src"]',
    "",
  ].join("\n");
}

const gateFiles = (packsRoot: string, stack: InitStack, perfgymVersion: string): ScaffoldFile[] => {
  const shim = stack === "typescript" ? "gate-ts.sh" : stack === "python" ? "gate-py.sh" : "gate.sh";
  return [
    {
      path: GATE_ENGINE_PATH,
      contents: readText(path.join(packsRoot, "templates", "gate", "perfgym_gate.py")),
      pack: GATE_PACK_ID,
      packVersion: perfgymVersion,
      mode: 0o755,
    },
    {
      path: `scripts/${shim}`,
      contents: readText(path.join(packsRoot, "templates", "gate", "shims", shim)),
      pack: GATE_PACK_ID,
      packVersion: perfgymVersion,
      mode: 0o755,
    },
  ];
};

/**
 * Optional CI caller templates (ticket #128): the pack ships a reusable
 * PerfGym workflow and thin callers for GitHub Actions and Woodpecker.
 *
 * The source -> destination mapping is DATA (`templates/ci/manifest.json`),
 * never a hardcoded path list: dropping a new caller template into the pack
 * directory + a mapping entry is enough, no code or doc edit. They are
 * user-owned starter files (untracked, skipped when present) because a
 * consumer is expected to adapt CI triggers to its own repo.
 */
export interface CiTemplateMapping {
  /** File name under `packages/lint-packs/templates/ci/`. */
  source: string;
  /** Project-relative destination, POSIX separators. */
  destination: string;
}

const CI_TEMPLATES_DIR = path.join("templates", "ci");

const isSafeRelativeDestination = (rel: string): boolean =>
  rel.length > 0 &&
  !path.isAbsolute(rel) &&
  !/^[a-zA-Z]:/.test(rel) &&
  rel.split(/[\\/]/).every((part) => part !== "" && part !== "." && part !== "..");

/** Read the data-driven CI template mapping; absent manifest => no templates. */
export function readCiTemplateMappings(packsRoot: string): CiTemplateMapping[] {
  const manifestFile = path.join(packsRoot, CI_TEMPLATES_DIR, "manifest.json");
  if (!fs.existsSync(manifestFile)) return [];
  const raw = JSON.parse(fs.readFileSync(manifestFile, "utf8")) as { templates?: unknown };
  if (!Array.isArray(raw.templates)) {
    throw new Error(`Invalid ${manifestFile}: expected a "templates" array.`);
  }
  return raw.templates.map((entry: unknown, index: number) => {
    const candidate = entry as { source?: unknown; destination?: unknown };
    if (typeof candidate.source !== "string" || typeof candidate.destination !== "string") {
      throw new Error(`Invalid ${manifestFile}: templates[${index}] needs string 'source' and 'destination'.`);
    }
    if (!isSafeRelativeDestination(candidate.destination)) {
      throw new Error(`Invalid ${manifestFile}: templates[${index}].destination must stay inside the project.`);
    }
    return { source: candidate.source, destination: candidate.destination };
  });
}

const ciTemplateFiles = (packsRoot: string, perfgymVersion: string): ScaffoldFile[] =>
  readCiTemplateMappings(packsRoot).map((mapping) => ({
    path: mapping.destination,
    contents: readText(path.join(packsRoot, CI_TEMPLATES_DIR, mapping.source)),
    pack: GATE_PACK_ID,
    packVersion: perfgymVersion,
    tracked: false,
    onExisting: "skip",
  }));

/**
 * Minimal clean starter files so the generated gate has something to scan
 * right after init (ruff/ast-grep exit non-zero on a missing path). They are
 * user-owned: never tracked in the manifest and never clobbered unless
 * `--force`.
 */
const starterFiles = (stack: InitStack, perfgymVersion: string): ScaffoldFile[] => {
  const starter = (rel: string, contents: string): ScaffoldFile => ({
    path: rel,
    contents,
    pack: "perfgym:init",
    packVersion: perfgymVersion,
    tracked: false,
    onExisting: "skip",
  });
  const files: ScaffoldFile[] = [];
  if (stack === "python") files.push(starter("src/__init__.py", ""));
  if (stack === "fullstack") {
    files.push(starter("backend/src/__init__.py", ""));
    files.push(starter("frontend/src/main.ts", "export {};\n"));
  }
  return files;
};

/** Every pack/gate file a stack scaffolds, before conflict resolution. */
export function collectScaffoldFiles(
  stack: InitStack,
  packsRoot: string = resolveLintPacksRoot(),
  perfgymVersion: string = readPerfgymVersion(),
): ScaffoldFile[] {
  const files: ScaffoldFile[] = [];
  if (stack === "typescript" || stack === "fullstack") files.push(...typescriptPackFiles(packsRoot));
  if (stack === "python" || stack === "fullstack") files.push(...pythonPackFiles(packsRoot));
  files.push({
    path: GATE_CONFIG_PATH,
    contents: generateGateToml(stack),
    pack: GATE_PACK_ID,
    packVersion: perfgymVersion,
    tracked: false,
    onExisting: "skip",
  });
  files.push(...gateFiles(packsRoot, stack, perfgymVersion));
  files.push(...ciTemplateFiles(packsRoot, perfgymVersion));
  files.push(...starterFiles(stack, perfgymVersion));
  return files;
}

/** Render the `.perfgym/manifest.toml` body for a set of planned files. */
export function renderManifestToml(
  stack: InitStack,
  perfgymVersion: string,
  files: ReadonlyArray<Pick<ScaffoldPlanEntry, "path" | "sha256" | "pack" | "packVersion">>,
): string {
  const packs = new Map<string, string>();
  for (const file of files) packs.set(file.pack, file.packVersion);
  const byCodeUnit = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
  const lines = [
    "# Generated by `perfgym init`. Do not edit by hand.",
    "# Records the scaffolded pack versions (pins) and per-file sha256 checksums.",
    "version = 1",
    `stack = ${JSON.stringify(stack)}`,
    `perfgym_version = ${JSON.stringify(perfgymVersion)}`,
    "",
    "[packs]",
    ...[...packs.entries()].sort(([a], [b]) => byCodeUnit(a, b)).map(([id, version]) => `${JSON.stringify(id)} = ${JSON.stringify(version)}`),
    "",
    "[files]",
    ...[...files]
      .sort((a, b) => byCodeUnit(a.path, b.path))
      .map((file) => `${JSON.stringify(file.path)} = ${JSON.stringify(`sha256:${file.sha256}`)}`),
    "",
  ];
  return lines.join("\n");
}

export interface BuildScaffoldPlanOptions {
  cwd: string;
  stack: InitStack;
  /** Serialized `.perfgym.yaml`; never clobbered unless `force`. */
  configFile: { path: string; contents: string };
  force?: boolean;
}

/**
 * Resolve what `init --stack` would do to `cwd`, without writing anything.
 *
 * Policy: identical files are skipped (idempotent re-runs); a differing pack
 * file is a conflict unless `--force`; `.perfgym.yaml` is user-owned and is
 * only ever skipped or (with `--force`) overwritten, never a conflict.
 */
export function buildScaffoldPlan(options: BuildScaffoldPlanOptions): ScaffoldPlan {
  const { cwd, stack, configFile, force = false } = options;
  const perfgymVersion = readPerfgymVersion();
  const scaffoldFiles = collectScaffoldFiles(stack, resolveLintPacksRoot(), perfgymVersion);

  const entries: ScaffoldPlanEntry[] = [];
  for (const file of scaffoldFiles) {
    const target = path.join(cwd, file.path);
    const sha = sha256(file.contents);
    const tracked = file.tracked ?? true;
    let action: ScaffoldAction;
    if (!fs.existsSync(target)) {
      action = "create";
    } else if (hashExistingFile(target) === sha) {
      action = "skip";
    } else if (file.onExisting === "skip") {
      action = force ? "overwrite" : "skip";
    } else {
      action = force ? "overwrite" : "conflict";
    }
    entries.push({ ...file, sha256: sha, action, tracked });
  }

  const configTarget = path.join(cwd, configFile.path);
  const configSha = sha256(configFile.contents);
  const configEntry: ScaffoldPlanEntry = {
    path: configFile.path,
    contents: configFile.contents,
    sha256: configSha,
    pack: "perfgym:init",
    packVersion: perfgymVersion,
    action: !fs.existsSync(configTarget)
      ? "create"
      : force
        ? "overwrite"
        : "skip",
    tracked: false,
  };
  entries.unshift(configEntry);

  const tracked = entries.filter((entry) => entry.tracked);
  return {
    stack,
    entries,
    manifestPath: MANIFEST_PATH,
    manifestContents: renderManifestToml(stack, perfgymVersion, tracked),
    conflicts: entries.filter((entry) => entry.action === "conflict").map((entry) => entry.path),
  };
}

export interface WriteScaffoldResult {
  written: string[];
  skipped: string[];
  manifestWritten: boolean;
}

/** Apply a conflict-free plan to disk (pack files, then the manifest). */
export function writeScaffoldPlan(cwd: string, plan: ScaffoldPlan): WriteScaffoldResult {
  if (plan.conflicts.length > 0) {
    throw new Error(`Refusing to write: conflicting files ${plan.conflicts.join(", ")}. Re-run with --force.`);
  }
  const written: string[] = [];
  const skipped: string[] = [];
  for (const entry of plan.entries) {
    if (entry.action === "create" || entry.action === "overwrite") {
      const target = path.join(cwd, entry.path);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, entry.contents, "utf8");
      if (entry.mode !== undefined && process.platform !== "win32") fs.chmodSync(target, entry.mode);
      written.push(entry.path);
    } else {
      skipped.push(entry.path);
    }
  }

  const manifestTarget = path.join(cwd, plan.manifestPath);
  const manifestWritten =
    !fs.existsSync(manifestTarget) || toLf(fs.readFileSync(manifestTarget, "utf8")) !== plan.manifestContents;
  if (manifestWritten) {
    fs.mkdirSync(path.dirname(manifestTarget), { recursive: true });
    fs.writeFileSync(manifestTarget, plan.manifestContents, "utf8");
  }
  return { written, skipped, manifestWritten };
}

export interface ParsedManifest {
  version?: number;
  stack?: string;
  perfgymVersion?: string;
  packs: Record<string, string>;
  files: Record<string, string>;
}

/** Strip a TOML comment, honouring strings and escapes. */
const stripTomlComment = (line: string): string => {
  let inString = false;
  let escaped = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (escaped) {
      escaped = false;
    } else if (ch === "\\") {
      escaped = inString;
    } else if (ch === '"') {
      inString = !inString;
    } else if (ch === "#" && !inString) {
      return line.slice(0, i);
    }
  }
  return line;
};

const splitTomlAssignment = (line: string): [string, string] | null => {
  let inString = false;
  let escaped = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (escaped) {
      escaped = false;
    } else if (ch === "\\") {
      escaped = inString;
    } else if (ch === '"') {
      inString = !inString;
    } else if (ch === "=" && !inString) {
      return [line.slice(0, i), line.slice(i + 1)];
    }
  }
  return null;
};

const parseTomlKey = (raw: string): string => {
  const trimmed = raw.trim();
  return trimmed.startsWith('"') && trimmed.endsWith('"') ? (JSON.parse(trimmed) as string) : trimmed;
};

const parseTomlValue = (raw: string): string | number | undefined => {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) return JSON.parse(trimmed) as string;
  const numeric = Number(trimmed);
  return Number.isFinite(numeric) ? numeric : undefined;
};

/**
 * Read the scalar entries of one TOML table (e.g. `[floors]`) from a
 * document. Same minimal subset as `parseManifestToml`: string and finite
 * number values, comments stripped, arrays/inline tables ignored.
 */
export function parseTomlTable(contents: string, table: string): Record<string, string | number> {
  const values: Record<string, string | number> = {};
  let section = "";
  for (const rawLine of contents.split(/\r?\n/)) {
    const line = stripTomlComment(rawLine).trim();
    if (line.length === 0) continue;
    if (line.startsWith("[") && line.endsWith("]")) {
      section = line.slice(1, -1).trim();
      continue;
    }
    if (section !== table) continue;
    const assignment = splitTomlAssignment(line);
    if (assignment === null) continue;
    const value = parseTomlValue(assignment[1]);
    if (value !== undefined) values[parseTomlKey(assignment[0])] = value;
  }
  return values;
}

/**
 * Minimal reader for the manifest subset written by `renderManifestToml`
 * (top-level scalars plus `[packs]` / `[files]` string tables). Full TOML is
 * not needed here and no TOML dependency exists in the repo.
 */
export function parseManifestToml(contents: string): ParsedManifest {
  const manifest: ParsedManifest = { packs: {}, files: {} };
  let section: "root" | "packs" | "files" = "root";
  for (const rawLine of contents.split(/\r?\n/)) {
    const line = stripTomlComment(rawLine).trim();
    if (line.length === 0) continue;
    if (line.startsWith("[") && line.endsWith("]")) {
      const name = line.slice(1, -1).trim();
      section = name === "packs" ? "packs" : name === "files" ? "files" : "root";
      continue;
    }
    const assignment = splitTomlAssignment(line);
    if (assignment === null) continue;
    const key = parseTomlKey(assignment[0]);
    const value = parseTomlValue(assignment[1]);
    if (value === undefined) continue;
    if (section === "packs" || section === "files") {
      manifest[section][key] = String(value);
    } else if (key === "version" && typeof value === "number") {
      manifest.version = value;
    } else if (key === "stack" && typeof value === "string") {
      manifest.stack = value;
    } else if (key === "perfgym_version" && typeof value === "string") {
      manifest.perfgymVersion = value;
    }
  }
  return manifest;
}

export interface ManifestMismatch {
  path: string;
  expected: string;
  actual: string | null;
}

export interface ManifestVerification {
  ok: boolean;
  checked: number;
  mismatches: ManifestMismatch[];
}

/** Re-hash every file recorded in `.perfgym/manifest.toml` and report drift. */
export function verifyManifestChecksums(rootDir: string): ManifestVerification {
  const manifestFile = path.join(rootDir, MANIFEST_PATH);
  if (!fs.existsSync(manifestFile)) {
    return { ok: false, checked: 0, mismatches: [{ path: MANIFEST_PATH, expected: "present", actual: null }] };
  }
  const manifest = parseManifestToml(fs.readFileSync(manifestFile, "utf8"));
  const mismatches: ManifestMismatch[] = [];
  const entries = Object.entries(manifest.files);
  for (const [rel, expected] of entries) {
    const target = path.join(rootDir, rel);
    const actual = fs.existsSync(target) ? `sha256:${hashExistingFile(target)}` : null;
    if (actual !== expected) mismatches.push({ path: rel, expected, actual });
  }
  return { ok: entries.length > 0 && mismatches.length === 0, checked: entries.length, mismatches };
}
