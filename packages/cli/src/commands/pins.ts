/**
 * `perfgym doctor` pin verification (ticket #132).
 *
 * A consumer pins PerfGym's published packages in the usual dependency
 * manifests (`package.json` for npm, `requirements.txt` / `pyproject.toml`
 * for pip). The Dependabot template (`templates/ci/github-dependabot.yml`)
 * opens the bump PRs for those pins; this module verifies them.
 *
 * Two version sources exist, and they mirror the two pin sources:
 *
 * - **local** (always available, offline): the versions this perfgym install
 *   ships. In a checkout that is the release train (`perfgym`, both
 *   `@perfgym/eslint-*` packages, `perfgym-py`); in a packed install only the
 *   copies that ride along with the package are known.
 * - **registry** (opt-in, best-effort): npm / PyPI. The caller fetches the
 *   published versions and passes them in; a failed, offline or unpublished
 *   lookup is `unavailable`, never a problem. Nothing here fails offline.
 *
 * The range parser is a deliberately small semver subset (the operators a
 * dependency pin actually uses): `^`, `~`, `~=`, `>=`, `>`, `<=`, `<`, `=`,
 * `==` and plain versions, combined with commas or spaces. Anything else
 * (`workspace:*`, `file:`, git URLs, `!=`, `*`, `latest`, ...) is reported as
 * skipped instead of guessed.
 */

import * as fs from "node:fs";
import * as path from "node:path";

export type PinEcosystem = "npm" | "pip";

export interface DeclaredPin {
  ecosystem: PinEcosystem;
  /** Package name as written (`@perfgym/eslint-config`, `perfgym-py`). */
  name: string;
  /** Raw specifier as written (`^0.1.0`, `==0.1.0`, `>=0.1,<0.2`). */
  spec: string;
  /** Project-relative file that declared the pin (POSIX separators). */
  source: string;
}

export type PinStatus =
  | "current"
  | "outdated"
  | "ahead"
  | "unknown-version"
  | "unavailable"
  | "skipped";

export interface PinCheck {
  ecosystem: PinEcosystem;
  name: string;
  spec: string;
  source: string;
  /** Version this perfgym install ships, when it knows the package. */
  local?: string;
  /** Every version available to the check (local + registry), sorted. */
  known: string[];
  /** True when a registry lookup was requested for this package. */
  registryChecked: boolean;
  status: PinStatus;
  message: string;
}

/**
 * Published versions per package name. A key that is present but `null`
 * means "lookup attempted and failed" (offline, timeout, unpublished);
 * an absent key means "registry not consulted".
 */
export type RegistryVersions = Readonly<Record<string, readonly string[] | null>>;

export interface PinProblem {
  kind: "outdated-pin" | "unknown-pin";
  subject: string;
  message: string;
  fix: string;
}

// ============================================================================
// Semver subset
// ============================================================================

interface Semver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string;
}

const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

export function parseSemver(version: string): Semver | null {
  const match = SEMVER_RE.exec(version.trim());
  if (match === null) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ?? "",
  };
}

const comparePrerelease = (a: string, b: string): number => {
  // npm: a release outranks its prereleases; identifiers compare numerically
  // when both are numeric, lexicographically otherwise.
  if (a === b) return 0;
  if (a === "") return 1;
  if (b === "") return -1;
  const partsA = a.split(".");
  const partsB = b.split(".");
  for (let i = 0; i < Math.max(partsA.length, partsB.length); i += 1) {
    const left = partsA[i];
    const right = partsB[i];
    if (left === undefined) return -1;
    if (right === undefined) return 1;
    const numLeft = /^\d+$/.test(left) ? Number(left) : null;
    const numRight = /^\d+$/.test(right) ? Number(right) : null;
    if (numLeft !== null && numRight !== null) {
      if (numLeft !== numRight) return numLeft - numRight;
    } else if (left !== right) {
      return left < right ? -1 : 1;
    }
  }
  return 0;
};

export function compareSemver(a: string, b: string): number {
  const left = parseSemver(a);
  const right = parseSemver(b);
  if (left === null || right === null) return a < b ? -1 : a > b ? 1 : 0;
  if (left.major !== right.major) return left.major - right.major;
  if (left.minor !== right.minor) return left.minor - right.minor;
  if (left.patch !== right.patch) return left.patch - right.patch;
  return comparePrerelease(left.prerelease, right.prerelease);
}

type ComparatorOp = ">=" | ">" | "<=" | "<" | "=";

interface Comparator {
  op: ComparatorOp;
  version: Semver;
}

export interface VersionRange {
  comparators: Comparator[];
  /** The specifier this range was parsed from. */
  source: string;
}

const versionAt = (version: Semver): string =>
  `${version.major}.${version.minor}.${version.patch}${
    version.prerelease === "" ? "" : `-${version.prerelease}`
  }`;

const bump = (version: Semver, part: "major" | "minor" | "patch"): Semver => {
  if (part === "major") return { major: version.major + 1, minor: 0, patch: 0, prerelease: "" };
  if (part === "minor") return { major: version.major, minor: version.minor + 1, patch: 0, prerelease: "" };
  return { major: version.major, minor: version.minor, patch: version.patch + 1, prerelease: "" };
};

/**
 * The first version after an x-range prefix: `1` -> 2.0.0, `1.2` -> 1.3.0.
 * `parts` is how many components the spec named.
 */
const nextPrefix = (version: Semver, parts: number): Semver =>
  parts <= 1 ? bump(version, "major") : parts === 2 ? bump(version, "minor") : bump(version, "patch");

/**
 * Caret upper bound (npm): a caret on a partial never moves more than the
 * specified prefix. `^0` < 1.0.0, `^0.0` < 0.1.0, `^0.0.3` < 0.0.4,
 * `^0.1.2` < 0.2.0, `^1.2.3` < 2.0.0.
 */
const caretUpper = (version: Semver, parts: number): Semver => {
  if (parts <= 1) return bump(version, "major");
  if (parts === 2) return version.major > 0 ? bump(version, "major") : bump(version, "minor");
  if (version.major > 0) return bump(version, "major");
  if (version.minor > 0) return bump(version, "minor");
  return bump(version, "patch");
};

const PARTIAL_VERSION_RE = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?$/;

/** Range bounds accept partial versions (`0.1` = `0.1.0`); real versions do not. */
const parseRangeVersion = (raw: string): { version: Semver; parts: number } | null => {
  const exact = parseSemver(raw);
  if (exact !== null) return { version: exact, parts: 3 };
  const partial = PARTIAL_VERSION_RE.exec(raw);
  if (partial === null) return null;
  return {
    version: {
      major: Number(partial[1]),
      minor: Number(partial[2] ?? 0),
      patch: Number(partial[3] ?? 0),
      prerelease: "",
    },
    parts: partial[3] === undefined ? (partial[2] === undefined ? 1 : 2) : 3,
  };
};

const COMPARATOR_RE = /^(\^|~=|~|>=|<=|>|<|==|=)?\s*(.+)$/;

const parseComparatorToken = (token: string): Comparator[] | null => {
  const match = COMPARATOR_RE.exec(token);
  if (match === null) return null;
  const operator = match[1] ?? "";
  const parsed = parseRangeVersion(match[2].replace(/\s+/g, ""));
  if (parsed === null) return null;
  const { version, parts } = parsed;
  switch (operator) {
    case "^":
      return [
        { op: ">=", version },
        { op: "<", version: caretUpper(version, parts) },
      ];
    case "~":
      // npm: ~1.2.3 and ~1.2 -> <1.3.0, ~1 -> <2.0.0.
      return [
        { op: ">=", version },
        { op: "<", version: parts <= 1 ? bump(version, "major") : bump(version, "minor") },
      ];
    case "~=":
      // pip compatible release: ~=1.2 -> <2.0, ~=1.2.3 -> <1.3.0.
      return [
        { op: ">=", version },
        { op: "<", version: parts <= 2 ? bump(version, "major") : bump(version, "minor") },
      ];
    case ">=":
    case "<":
      // A partial lower bound pads with zeros; `<1.2` is `<1.2.0`.
      return [{ op: operator, version }];
    case ">":
      // npm x-range: >1.2 means "after every 1.2.x", i.e. >=1.3.0.
      return parts === 3 ? [{ op: ">", version }] : [{ op: ">=", version: nextPrefix(version, parts) }];
    case "<=":
      // npm x-range: <=1.2 means "below 1.3.0".
      return parts === 3 ? [{ op: "<=", version }] : [{ op: "<", version: nextPrefix(version, parts) }];
    default:
      // Bare or `=` spec: a partial is an x-range (0.1 -> >=0.1.0 <0.2.0).
      return parts === 3
        ? [{ op: "=", version }]
        : [
            { op: ">=", version },
            { op: "<", version: nextPrefix(version, parts) },
          ];
  }
};

/**
 * Parse a dependency specifier into AND-combined comparators, or `null` when
 * it is not a range this module can verify (never guess: a wrong verdict is
 * worse than a skipped check).
 */
export function parseVersionRange(spec: string): VersionRange | null {
  const source = spec.trim();
  if (source === "") return null;
  if (/^(workspace|file|link|portal|git|github|http|https|npm):/i.test(source)) return null;
  if (source === "*" || source === "latest" || source === "next") return null;
  if (source.includes("||") || source.includes(" - ") || source.includes("!=")) return null;
  // `>= 0.1.0` is the same pin as `>=0.1.0`: glue operators to their version
  // before splitting on whitespace.
  const tokens = source
    .replace(/(\^|~=|~|>=|<=|>|<|==|=)\s+/g, "$1")
    .split(/[\s,]+/)
    .map((token) => token.trim())
    .filter((token) => token.length > 0);
  if (tokens.length === 0) return null;
  const comparators: Comparator[] = [];
  for (const token of tokens) {
    const parsed = parseComparatorToken(token);
    if (parsed === null) return null;
    comparators.push(...parsed);
  }
  return { comparators, source };
}

export function satisfiesRange(range: VersionRange, version: string): boolean {
  const parsed = parseSemver(version);
  if (parsed === null) return false;
  // npm: a prerelease only satisfies a range that names a prerelease on the
  // same major.minor.patch tuple, so ^0.1.0 never matches 0.1.1-beta.2.
  if (parsed.prerelease !== "") {
    const named = range.comparators.some(
      (comparator) =>
        comparator.version.prerelease !== "" &&
        comparator.version.major === parsed.major &&
        comparator.version.minor === parsed.minor &&
        comparator.version.patch === parsed.patch,
    );
    if (!named) return false;
  }
  for (const comparator of range.comparators) {
    const order = compareSemver(versionAt(parsed), versionAt(comparator.version));
    const ok =
      comparator.op === ">="
        ? order >= 0
        : comparator.op === ">"
          ? order > 0
          : comparator.op === "<="
            ? order <= 0
            : comparator.op === "<"
              ? order < 0
              : order === 0;
    if (!ok) return false;
  }
  return true;
}

/** Lowest version the range admits, used only to tell "ahead" from "unknown". */
const rangeFloor = (range: VersionRange): Semver | null => {
  let floor: Semver | null = null;
  for (const comparator of range.comparators) {
    if (comparator.op !== ">=" && comparator.op !== "=" && comparator.op !== ">") continue;
    if (floor === null || compareSemver(versionAt(comparator.version), versionAt(floor)) > 0) {
      floor = comparator.version;
    }
  }
  return floor;
};

// ============================================================================
// Declared pins (consumer manifests)
// ============================================================================

const normalizePipName = (name: string): string => name.trim().toLowerCase().replace(/[_.]+/g, "-");

const isPerfgymNpmName = (name: string): boolean => name === "perfgym" || name.startsWith("@perfgym/");

const isPerfgymPipName = (name: string): boolean => normalizePipName(name) === "perfgym-py";

const NPM_DEPENDENCY_SECTIONS = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
  "peerDependencies",
] as const;

const readNpmPins = (root: string, pins: DeclaredPin[]): void => {
  const file = path.join(root, "package.json");
  if (!fs.existsSync(file)) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return;
  }
  if (parsed === null || typeof parsed !== "object") return;
  const record = parsed as Record<string, unknown>;
  for (const section of NPM_DEPENDENCY_SECTIONS) {
    const deps = record[section];
    if (deps === null || typeof deps !== "object") continue;
    for (const [name, spec] of Object.entries(deps as Record<string, unknown>)) {
      if (typeof spec !== "string" || !isPerfgymNpmName(name)) continue;
      pins.push({ ecosystem: "npm", name, spec, source: "package.json" });
    }
  }
};

const REQUIREMENT_RE = /^([A-Za-z0-9][A-Za-z0-9._-]*)(?:\[[^\]]*\])?\s*(.*)$/;

const readRequirementsPins = (root: string, pins: DeclaredPin[]): void => {
  const file = path.join(root, "requirements.txt");
  if (!fs.existsSync(file)) return;
  for (const rawLine of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "").trim();
    if (line.length === 0 || line.startsWith("-")) continue;
    const match = REQUIREMENT_RE.exec(line);
    if (match === null || !isPerfgymPipName(match[1])) continue;
    const spec = match[2].split(";")[0].trim();
    pins.push({
      ecosystem: "pip",
      name: normalizePipName(match[1]),
      spec: spec === "" ? "*" : spec,
      source: "requirements.txt",
    });
  }
};

/**
 * Minimal `pyproject.toml` reader for the two shapes a PerfGym pin takes:
 * a quoted requirement string (`"perfgym-py>=0.1"`, PEP 621 / uv) and a
 * Poetry-style key (`perfgym-py = "^0.1.0"` or an inline table with a
 * `version` key).
 */
const readPyprojectPins = (root: string, pins: DeclaredPin[]): void => {
  const file = path.join(root, "pyproject.toml");
  if (!fs.existsSync(file)) return;
  const push = (name: string, spec: string): void => {
    pins.push({
      ecosystem: "pip",
      name: normalizePipName(name),
      spec: spec.trim() === "" ? "*" : spec.trim(),
      source: "pyproject.toml",
    });
  };
  for (const rawLine of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    if (rawLine.trimStart().startsWith("#")) continue;
    const poetry = /^\s*(perfgym[-_.]py)\s*=\s*(.+)$/i.exec(rawLine);
    if (poetry !== null && isPerfgymPipName(poetry[1])) {
      const inline = /version\s*=\s*["']([^"']+)["']/.exec(poetry[2]);
      const bare = /^["']([^"']*)["']/.exec(poetry[2]);
      const spec = inline?.[1] ?? bare?.[1];
      if (spec !== undefined) push(poetry[1], spec);
      continue;
    }
    const match = /["'](perfgym-py)(?:\[[^\]]*\])?\s*([^"']*)["']/i.exec(rawLine);
    if (match === null || !isPerfgymPipName(match[1])) continue;
    push(match[1], match[2]);
  }
};

/** Every PerfGym pin declared in the consumer's dependency manifests. */
export function discoverDeclaredPins(root: string): DeclaredPin[] {
  const pins: DeclaredPin[] = [];
  readNpmPins(root, pins);
  readRequirementsPins(root, pins);
  readPyprojectPins(root, pins);
  const byCodeUnit = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
  return pins.sort(
    (a, b) => byCodeUnit(a.source, b.source) || byCodeUnit(a.name, b.name) || byCodeUnit(a.spec, b.spec),
  );
}

// ============================================================================
// Local versions (what this install ships)
// ============================================================================

export interface LocalPackageVersion {
  ecosystem: PinEcosystem;
  name: string;
  version: string;
  /** File the version was read from, relative to the resolved root. */
  source: string;
}

const readJsonPackage = (file: string): { name?: unknown; version?: unknown } | null => {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
    if (parsed === null || typeof parsed !== "object") return null;
    return parsed as { name?: unknown; version?: unknown };
  } catch {
    return null;
  }
};

const readPyprojectPackage = (file: string): { name: string; version: string } | null => {
  if (!fs.existsSync(file)) return null;
  let section = "";
  let name: string | undefined;
  let version: string | undefined;
  for (const rawLine of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "").trim();
    const header = /^\[(.+)]$/.exec(line);
    if (header !== null) {
      section = header[1];
      continue;
    }
    if (section !== "project") continue;
    const named = /^name\s*=\s*"([^"]+)"/.exec(line);
    if (named !== null) name = named[1];
    const versioned = /^version\s*=\s*"([^"]+)"/.exec(line);
    if (versioned !== null) version = versioned[1];
  }
  return name === undefined || version === undefined ? null : { name, version };
};

/**
 * Versions shipped by this perfgym install.
 *
 * The pack root anchors the search so consumer manifests can never be
 * mistaken for PerfGym's own:
 * - source/tests: `packages/lint-packs` -> repo root (release train manifests);
 * - packed install: `dist/lint-packs` -> package root (root `package.json`).
 * Python metadata rides inside the pack directory in both layouts.
 */
export function discoverLocalVersions(packsRoot: string): LocalPackageVersion[] {
  const root = path.resolve(packsRoot, "..", "..");
  const versions: LocalPackageVersion[] = [];

  const rootPackage = path.join(root, "package.json");
  if (fs.existsSync(rootPackage)) {
    const pkg = readJsonPackage(rootPackage);
    if (
      pkg !== null &&
      typeof pkg.name === "string" &&
      isPerfgymNpmName(pkg.name) &&
      typeof pkg.version === "string"
    ) {
      versions.push({ ecosystem: "npm", name: pkg.name, version: pkg.version, source: "package.json" });
    }
  }

  const packagesDir = path.join(root, "packages");
  if (fs.existsSync(packagesDir)) {
    for (const entry of fs.readdirSync(packagesDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const file = path.join(packagesDir, entry.name, "package.json");
      if (!fs.existsSync(file)) continue;
      const pkg = readJsonPackage(file);
      if (
        pkg === null ||
        typeof pkg.name !== "string" ||
        !isPerfgymNpmName(pkg.name) ||
        typeof pkg.version !== "string"
      ) {
        continue;
      }
      versions.push({
        ecosystem: "npm",
        name: pkg.name,
        version: pkg.version,
        source: `packages/${entry.name}/package.json`,
      });
    }
  }

  const pyproject = path.join(packsRoot, "python", "pyproject.toml");
  const python = readPyprojectPackage(pyproject);
  if (python !== null) {
    versions.push({
      ecosystem: "pip",
      name: normalizePipName(python.name),
      version: python.version,
      source: toPosix(path.relative(root, pyproject)),
    });
  }

  return versions;
}

const toPosix = (rel: string): string => rel.split(path.sep).join("/");

const pinKey = (ecosystem: PinEcosystem, name: string): string =>
  `${ecosystem}:${ecosystem === "pip" ? normalizePipName(name) : name}`;

// ============================================================================
// Checking
// ============================================================================

const uniqueSorted = (versions: Iterable<string>): string[] =>
  [...new Set(versions)].filter((version) => parseSemver(version) !== null).sort(compareSemver);

export interface CheckPinsOptions {
  /** Consumer project root that declares the pins. */
  root: string;
  /** Pack root used to find the local release-train versions. */
  packsRoot: string;
  registryVersions?: RegistryVersions;
}

/** Verify every declared PerfGym pin against the local and registry versions. */
export function checkPins(options: CheckPinsOptions): PinCheck[] {
  const pins = discoverDeclaredPins(options.root);
  if (pins.length === 0) return [];
  const local = new Map<string, string>();
  for (const pkg of discoverLocalVersions(options.packsRoot)) {
    local.set(pinKey(pkg.ecosystem, pkg.name), pkg.version);
  }
  return pins.map((pin) =>
    checkPin(pin, local.get(pinKey(pin.ecosystem, pin.name)), options.registryVersions),
  );
}

export function checkPin(
  pin: DeclaredPin,
  local: string | undefined,
  registryVersions?: RegistryVersions,
): PinCheck {
  const registryEntry = registryVersions === undefined ? undefined : registryVersions[pin.name];
  const registryChecked = registryVersions !== undefined && Object.hasOwn(registryVersions, pin.name);
  // A failed lookup (null) must never turn a pin into a problem: only an
  // answer from the registry can confirm that a version does not exist.
  const registryAnswered = Array.isArray(registryEntry);
  const registryVersionsList = registryAnswered ? uniqueSorted(registryEntry) : [];
  const known = uniqueSorted([...(local === undefined ? [] : [local]), ...registryVersionsList]);
  const base = {
    ecosystem: pin.ecosystem,
    name: pin.name,
    spec: pin.spec,
    source: pin.source,
    ...(local === undefined ? {} : { local }),
    known,
    registryChecked,
  };
  const range = parseVersionRange(pin.spec);
  if (range === null) {
    return { ...base, status: "skipped", message: `\`${pin.spec}\` is not a verifiable semver range` };
  }
  if (known.length === 0) {
    return registryChecked
      ? {
          ...base,
          status: "unavailable",
          message: "registry lookup failed or the package is not published; pin not verified",
        }
      : { ...base, status: "skipped", message: "no local or registry version to compare against" };
  }
  const satisfying = known.filter((version) => satisfiesRange(range, version));
  const newest = known[known.length - 1];
  if (satisfying.length > 0) {
    return satisfiesRange(range, newest)
      ? { ...base, status: "current", message: `\`${pin.spec}\` resolves to ${newest}` }
      : {
          ...base,
          status: "outdated",
          message: `\`${pin.spec}\` holds at ${satisfying[satisfying.length - 1]} but ${newest} is available`,
        };
  }
  const floor = rangeFloor(range);
  if (!registryAnswered && floor !== null && compareSemver(versionAt(floor), newest) > 0) {
    return {
      ...base,
      status: "ahead",
      message: `\`${pin.spec}\` is newer than every known version (newest ${newest}); no registry answer to confirm it`,
    };
  }
  return {
    ...base,
    status: "unknown-version",
    message: `no known version satisfies \`${pin.spec}\` (known: ${known.join(", ")})`,
  };
}

/** Doctor problems for pins that are broken or held back (never for unknowns). */
export function pinProblems(checks: readonly PinCheck[]): PinProblem[] {
  const problems: PinProblem[] = [];
  for (const check of checks) {
    if (check.status === "outdated") {
      problems.push({
        kind: "outdated-pin",
        subject: check.name,
        message: check.message,
        fix: `bump \`${check.name}\` in \`${check.source}\` (a Dependabot PR from the CI template does this)`,
      });
    } else if (check.status === "unknown-version") {
      problems.push({
        kind: "unknown-pin",
        subject: check.name,
        message: check.message,
        fix: `correct the pin in \`${check.source}\` or restore the previous version (rollback runbook: packages/lint-packs/README.md)`,
      });
    }
  }
  return problems;
}

// ============================================================================
// Registry lookup (opt-in, best-effort)
// ============================================================================

const NPM_REGISTRY = "https://registry.npmjs.org";
const PYPI_REGISTRY = "https://pypi.org/pypi";

const npmPackageUrl = (name: string): string =>
  `${NPM_REGISTRY}/${name.startsWith("@") ? name.replace("/", "%2F") : encodeURIComponent(name)}`;

const pypiPackageUrl = (name: string): string => `${PYPI_REGISTRY}/${encodeURIComponent(name)}/json`;

/**
 * Published versions from a registry document, or `null` when the document
 * has no versions table. A 200 without the table is not an authoritative
 * "nothing is published" answer, so it must stay unavailable.
 */
const extractPublishedVersions = (ecosystem: PinEcosystem, body: unknown): string[] | null => {
  if (body === null || typeof body !== "object") return null;
  const record = body as Record<string, unknown>;
  const table = ecosystem === "npm" ? record.versions : record.releases;
  if (table === null || typeof table !== "object") return null;
  const versions = uniqueSorted(Object.keys(table as Record<string, unknown>));
  return versions.length === 0 ? null : versions;
};

export interface RegistryFetchOptions {
  /** Per-request timeout (default 3000 ms). */
  timeoutMs?: number;
  /** Injectable for tests; defaults to the global fetch. */
  fetchImpl?: typeof fetch;
}

/**
 * Fetch published versions for every pin name. Never throws: offline, a
 * timeout, a 404 or a malformed response all become `null` ("unavailable"),
 * so doctor can stay green without a network.
 */
export async function fetchRegistryVersions(
  pins: readonly DeclaredPin[],
  options: RegistryFetchOptions = {},
): Promise<RegistryVersions> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? 3000;
  const unique = new Map<string, DeclaredPin>();
  for (const pin of pins) {
    if (!unique.has(pin.name)) unique.set(pin.name, pin);
  }
  const out: Record<string, readonly string[] | null> = {};
  await Promise.all(
    [...unique.values()].map(async (pin) => {
      if (typeof fetchImpl !== "function") {
        out[pin.name] = null;
        return;
      }
      try {
        const url = pin.ecosystem === "npm" ? npmPackageUrl(pin.name) : pypiPackageUrl(pin.name);
        const response = await fetchImpl(url, {
          headers: { accept: "application/json" },
          signal: AbortSignal.timeout(timeoutMs),
        });
        out[pin.name] = response.ok
          ? extractPublishedVersions(pin.ecosystem, await response.json())
          : null;
      } catch {
        out[pin.name] = null;
      }
    }),
  );
  return out;
}
