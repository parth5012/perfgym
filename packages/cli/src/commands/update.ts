/**
 * `perfgym update` (ticket #128) — move a scaffolded project to the pack
 * versions this perfgym ships, without hand-editing generated files.
 *
 * Built on the same manifest seam as `perfgym init --stack` and
 * `perfgym doctor` (`.perfgym/manifest.toml` = pack pins + per-file sha256).
 * It does not wrap Copier or any other generator.
 *
 * ## Three-way merge strategy (documented decision)
 *
 * A real textual merge needs three copies: base (the scaffolded version),
 * local (on disk) and upstream (the new pack source). The manifest stores
 * only the base *hash*; old template contents are not kept anywhere.
 * Therefore this command classifies every file by hash comparison:
 *
 * | base | local | source | meaning                          | action      |
 * |------|-------|--------|----------------------------------|-------------|
 * | =    | =     | !=     | upstream changed                 | update      |
 * | =    | !=    | =      | local changed                    | keep-local  |
 * | =    | !=    | !=     | both changed                     | conflict    |
 * | -    | -     | any    | new pack file                    | create      |
 * | any  | =     | gone   | upstream deleted, local clean    | delete      |
 * | any  | !=    | gone   | upstream deleted, local edited   | conflict    |
 *
 * When the pinned pack version still equals the installed one, base ==
 * source, so a local edit can never be mistaken for an upstream change.
 * When both sides changed the command never guesses: it keeps the local file
 * untouched and writes the upstream copy to `.perfgym/conflicts/<path>` for a
 * manual merge (an existing conflict copy is never overwritten - it may hold
 * partial merge work). If upstream deleted the file, the local edit is kept
 * and there is no upstream copy to write; the report says so instead of
 * naming a file that does not exist. There is deliberately no `--force`
 * clobber.
 *
 * All comparisons and hashes are LF-normalised (`hashExistingFile`), so a
 * `core.autocrlf=true` checkout verifies clean. The manifest is rewritten
 * atomically (temp file + rename) with stable, sorted order.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { ConfigError, ERR_CONFIG, type OutputFormat } from "../../../core/src/index.js";
import type { LifecycleCommandResult } from "./lifecycle.js";
import {
  GATE_CONFIG_PATH,
  GATE_PACK_ID,
  MANIFEST_PATH,
  collectScaffoldFiles,
  hashExistingFile,
  isInitStack,
  parseManifestToml,
  readPerfgymVersion,
  renderManifestToml,
  resolveLintPacksRoot,
  sha256,
  type InitStack,
  type ParsedManifest,
} from "../scaffold.js";

export type UpdateAction =
  | "unchanged"
  | "update"
  | "create"
  | "pin"
  | "delete"
  | "drop-pin"
  | "keep-local"
  | "conflict";

export interface LineDiff {
  added: number;
  removed: number;
  /** Unified-diff lines (headers, hunks), truncated to a display budget. */
  lines: string[];
  truncated: boolean;
}

export interface UpdateFilePlan {
  path: string;
  pack: string;
  action: UpdateAction;
  /** Manifest checksum of the scaffolded version, or null when untracked. */
  base: string | null;
  /** Checksum of the file on disk, or null when missing. */
  local: string | null;
  /** Checksum of the current pack source, or null when no longer shipped. */
  source: string | null;
  /** Upstream copy written on conflict (never over the local file). */
  conflictPath?: string;
  diff?: LineDiff;
  /** New source text for `create` / `update` (and the conflict copy). */
  contents?: string;
  mode?: number;
}

export interface UpdatePackChange {
  pack: string;
  from?: string;
  to?: string;
}

export interface UpdatePlan {
  root: string;
  stack: InitStack;
  manifestPath: string;
  fromPerfgymVersion?: string;
  toPerfgymVersion: string;
  packChanges: UpdatePackChange[];
  files: UpdateFilePlan[];
  conflicts: string[];
  manifestContents: string;
  manifestChanged: boolean;
}

export interface UpdateApplyResult {
  written: string[];
  deleted: string[];
  /** Conflict artifacts: upstream copies written now, plus conflict paths with no copy. */
  conflicts: string[];
  /** Conflict copies that already existed and were left untouched. */
  preservedConflicts: string[];
  manifestWritten: boolean;
}

export interface UpdateOptions {
  cwd?: string;
  /** Pack template root (defaults to the installed pack sources). */
  packsRoot?: string;
  /** PerfGym version to pin (defaults to this install's version). */
  perfgymVersion?: string;
}

const CONFLICTS_DIR = ".perfgym/conflicts";

const byCodeUnit = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const toLf = (contents: string): string => contents.replace(/\r\n/g, "\n");

const digest = (checksum: string | null): string | null =>
  checksum === null ? null : checksum.startsWith("sha256:") ? checksum.slice("sha256:".length) : checksum;

const manifestConfigError = (reason: "missing" | "invalid", message: string): ConfigError =>
  new ConfigError({ code: ERR_CONFIG, configPath: MANIFEST_PATH, reason, message });

/** Manifest keys are written by us, but the file is editable: never escape the root. */
const isSafeRelativePath = (rel: string): boolean =>
  rel.length > 0 &&
  !path.isAbsolute(rel) &&
  !/^[a-zA-Z]:/.test(rel) &&
  rel.split(/[\\/]/).every((part) => part !== "" && part !== "." && part !== "..");

// ============================================================================
// Line diff
// ============================================================================

type DiffOpKind = " " | "-" | "+";

interface DiffOp {
  kind: DiffOpKind;
  line: string;
}

const splitLines = (text: string): string[] => {
  const normalised = toLf(text);
  if (normalised.length === 0) return [];
  const lines = normalised.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
};

/** LCS line diff with common prefix/suffix trimming and a matrix-size guard. */
const diffOps = (before: string, after: string): DiffOp[] => {
  const a = splitLines(before);
  const b = splitLines(after);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA -= 1;
    endB -= 1;
  }

  const ops: DiffOp[] = [];
  for (let i = 0; i < start; i += 1) ops.push({ kind: " ", line: a[i] });
  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);

  if (midA.length * midB.length > 4_000_000) {
    // Too large for an LCS matrix: report a whole-block replacement instead
    // of stalling. Counts stay exact, only the hunk granularity degrades.
    for (const line of midA) ops.push({ kind: "-", line });
    for (const line of midB) ops.push({ kind: "+", line });
  } else {
    const rows = midA.length + 1;
    const cols = midB.length + 1;
    const dp: number[][] = Array.from({ length: rows }, () => new Array<number>(cols).fill(0));
    for (let i = midA.length - 1; i >= 0; i -= 1) {
      for (let j = midB.length - 1; j >= 0; j -= 1) {
        dp[i][j] =
          midA[i] === midB[j]
            ? dp[i + 1][j + 1] + 1
            : Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < midA.length && j < midB.length) {
      if (midA[i] === midB[j]) {
        ops.push({ kind: " ", line: midA[i] });
        i += 1;
        j += 1;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        ops.push({ kind: "-", line: midA[i] });
        i += 1;
      } else {
        ops.push({ kind: "+", line: midB[j] });
        j += 1;
      }
    }
    while (i < midA.length) ops.push({ kind: "-", line: midA[i++] });
    while (j < midB.length) ops.push({ kind: "+", line: midB[j++] });
  }

  for (let i = endA; i < a.length; i += 1) ops.push({ kind: " ", line: a[i] });
  return ops;
};

/**
 * Unified line diff with exact added/removed counts. The hunk text is capped
 * (`maxLines`) so a large pack file cannot flood the terminal; the counts
 * always cover the whole file.
 */
export function diffLines(
  before: string,
  after: string,
  options: { path?: string; context?: number; maxLines?: number } = {},
): LineDiff {
  const ops = diffOps(before, after);
  const added = ops.filter((op) => op.kind === "+").length;
  const removed = ops.filter((op) => op.kind === "-").length;
  const context = options.context ?? 3;
  const maxLines = options.maxLines ?? 120;
  const file = options.path ?? "file";

  const changed: number[] = [];
  ops.forEach((op, index) => {
    if (op.kind !== " ") changed.push(index);
  });

  const groups: Array<[number, number]> = [];
  for (const index of changed) {
    const last = groups[groups.length - 1];
    if (last !== undefined && index - last[1] <= context * 2) {
      last[1] = index;
    } else {
      groups.push([index, index]);
    }
  }

  const lines: string[] = [`--- a/${file}`, `+++ b/${file}`];
  for (const [from, to] of groups) {
    const start = Math.max(0, from - context);
    const end = Math.min(ops.length - 1, to + context);
    let oldLine = 0;
    let newLine = 0;
    for (let i = 0; i < start; i += 1) {
      if (ops[i].kind !== "+") oldLine += 1;
      if (ops[i].kind !== "-") newLine += 1;
    }
    let oldCount = 0;
    let newCount = 0;
    for (let i = start; i <= end; i += 1) {
      if (ops[i].kind !== "+") oldCount += 1;
      if (ops[i].kind !== "-") newCount += 1;
    }
    lines.push(`@@ -${oldLine + 1},${oldCount} +${newLine + 1},${newCount} @@`);
    for (let i = start; i <= end; i += 1) lines.push(`${ops[i].kind}${ops[i].line}`);
  }

  const truncated = lines.length > maxLines;
  return {
    added,
    removed,
    lines: truncated ? [...lines.slice(0, maxLines), `… (${lines.length - maxLines} more diff lines)`] : lines,
    truncated,
  };
}

// ============================================================================
// Planning
// ============================================================================

/**
 * The pure hash-classification table at the heart of the update mechanism.
 * Inputs are `sha256:`-prefixed checksums (or null); see the file header for
 * the meaning of each combination.
 */
export function classifyUpdate(base: string | null, local: string | null, source: string | null): UpdateAction {
  if (base === null) {
    if (source === null) return "keep-local";
    if (local === null) return "create";
    return local === source ? "pin" : "conflict";
  }
  if (source === null) {
    if (local === null) return "drop-pin";
    return local === base ? "delete" : "conflict";
  }
  if (local === null) return "conflict";
  if (local === source) return base === source ? "unchanged" : "pin";
  if (local === base) return "update";
  if (source === base) return "keep-local";
  return "conflict";
}

/** Read and validate the manifest, with the documented exit-2 contract. */
export function loadManifest(root: string): { manifest: ParsedManifest; stack: InitStack; text: string } {
  const manifestFile = path.join(root, MANIFEST_PATH);
  if (!fs.existsSync(manifestFile)) {
    throw manifestConfigError(
      "missing",
      `No \`${MANIFEST_PATH}\` found under ${root}. Run \`perfgym init --stack <stack>\` first, then \`perfgym update\`.`,
    );
  }
  const text = fs.readFileSync(manifestFile, "utf8");
  let manifest: ParsedManifest;
  try {
    manifest = parseManifestToml(text);
  } catch (error: unknown) {
    throw manifestConfigError(
      "invalid",
      `\`${MANIFEST_PATH}\` is not valid TOML: ${error instanceof Error ? error.message : String(error)}.`,
    );
  }
  if (manifest.version !== 1) {
    throw manifestConfigError(
      "invalid",
      `Unsupported \`${MANIFEST_PATH}\` version ${manifest.version ?? "(missing)"}; expected 1.`,
    );
  }
  const stack = manifest.stack;
  if (stack === undefined || !isInitStack(stack)) {
    throw manifestConfigError(
      "invalid",
      `\`${MANIFEST_PATH}\` records unknown stack ${stack === undefined ? "(missing)" : `"${stack}"`}; expected typescript, python or fullstack.`,
    );
  }
  return { manifest, stack, text };
}

/**
 * Resolve what `perfgym update` would do, without writing anything.
 *
 * Sources are the same `collectScaffoldFiles` data `init` and `doctor` use,
 * so a stack change is one data edit, not a code edit.
 */
export function planUpdate(options: UpdateOptions = {}): UpdatePlan {
  const root = path.resolve(options.cwd ?? process.cwd());
  const { manifest, stack, text } = loadManifest(root);
  const perfgymVersion = options.perfgymVersion ?? readPerfgymVersion();
  const packsRoot = options.packsRoot ?? resolveLintPacksRoot();

  const sources = collectScaffoldFiles(stack, packsRoot, perfgymVersion).filter(
    (file) => file.tracked !== false,
  );
  const sourceByPath = new Map(sources.map((file) => [file.path, file] as const));

  for (const rel of Object.keys(manifest.files)) {
    if (!isSafeRelativePath(rel)) {
      throw manifestConfigError(
        "invalid",
        `\`${MANIFEST_PATH}\` records an unsafe path ${JSON.stringify(rel)}; expected a project-relative path.`,
      );
    }
  }

  const allPaths = [...new Set([...Object.keys(manifest.files), ...sourceByPath.keys()])].sort(byCodeUnit);
  const files: UpdateFilePlan[] = [];

  for (const rel of allPaths) {
    const target = path.join(root, rel);
    const sourceFile = sourceByPath.get(rel);
    const base = manifest.files[rel] ?? null;
    const local = fs.existsSync(target) ? `sha256:${hashExistingFile(target)}` : null;
    if (rel === GATE_CONFIG_PATH && sourceFile === undefined) {
      // Older manifests checksum-tracked `perfgym.toml`. Drop the stale pin
      // without deleting or conflicting with the user-owned gate config.
      files.push({
        path: rel,
        pack: GATE_PACK_ID,
        action: "drop-pin",
        base,
        local,
        source: null,
      });
      continue;
    }
    const source = sourceFile === undefined ? null : `sha256:${sha256(sourceFile.contents)}`;
    const action = classifyUpdate(base, local, source);

    const localText = local === null ? "" : toLf(fs.readFileSync(target, "utf8"));
    let diff: LineDiff | undefined;
    if (sourceFile !== undefined && (action === "update" || action === "create" || action === "conflict")) {
      diff = diffLines(localText, sourceFile.contents, { path: rel });
    } else if (action === "delete" || action === "conflict") {
      // Upstream deleted the file. The manifest stores the base hash, not the
      // base text, so a true local-vs-base diff is impossible; the only
      // upstream side available is the deletion itself. This diff therefore
      // shows exactly what deleting would remove from the local copy.
      diff = diffLines(localText, "", { path: rel });
    }

    files.push({
      path: rel,
      pack: sourceFile?.pack ?? "perfgym:gate",
      action,
      base,
      local,
      source,
      ...(action === "conflict" && sourceFile !== undefined
        ? { conflictPath: path.posix.join(CONFLICTS_DIR, rel) }
        : {}),
      ...(diff === undefined ? {} : { diff }),
      ...(sourceFile !== undefined && (action === "create" || action === "update" || action === "conflict")
        ? { contents: sourceFile.contents }
        : {}),
      ...(sourceFile?.mode === undefined ? {} : { mode: sourceFile.mode }),
    });
  }

  // Final tracked set: a file stays pinned at its base checksum when the
  // update could not apply the upstream copy (conflict / local edit), so the
  // manifest never claims a file matches something it does not. Only an
  // applied delete (or a pin whose file is already gone) drops an entry.
  const entries: Array<{ path: string; sha256: string; pack: string; packVersion: string }> = [];
  for (const file of files) {
    if (file.action === "delete" || file.action === "drop-pin") continue;
    const sourceFile = sourceByPath.get(file.path);
    const pinned = file.action === "conflict" || file.action === "keep-local" ? file.base : file.source;
    const sha = digest(pinned);
    if (sha === null) continue;
    entries.push({
      path: file.path,
      sha256: sha,
      pack: sourceFile?.pack ?? GATE_PACK_ID,
      packVersion: sourceFile?.packVersion ?? perfgymVersion,
    });
  }

  const newPacks = new Map<string, string>();
  for (const entry of entries) newPacks.set(entry.pack, entry.packVersion);
  const packNames = [...new Set([...Object.keys(manifest.packs), ...newPacks.keys()])].sort(byCodeUnit);
  const packChanges: UpdatePackChange[] = [];
  for (const pack of packNames) {
    const from = manifest.packs[pack];
    const to = newPacks.get(pack);
    if (from !== to) packChanges.push({ pack, ...(from === undefined ? {} : { from }), ...(to === undefined ? {} : { to }) });
  }

  const manifestContents = renderManifestToml(stack, perfgymVersion, entries);
  return {
    root,
    stack,
    manifestPath: MANIFEST_PATH,
    ...(manifest.perfgymVersion === undefined ? {} : { fromPerfgymVersion: manifest.perfgymVersion }),
    toPerfgymVersion: perfgymVersion,
    packChanges,
    files,
    conflicts: files.filter((file) => file.action === "conflict").map((file) => file.path),
    manifestContents,
    manifestChanged: toLf(text) !== manifestContents,
  };
}

// ============================================================================
// Applying
// ============================================================================

/** Write-through-rename so a crash can never leave a half-written manifest. */
const atomicWriteFile = (file: string, contents: string): void => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, contents, "utf8");
  try {
    fs.renameSync(tmp, file);
  } catch (error: unknown) {
    fs.rmSync(tmp, { force: true });
    throw error;
  }
};

/**
 * Apply a plan: managed files first, conflict copies second, deletions third,
 * and the manifest last. The manifest therefore only ever describes a state
 * that is already on disk.
 */
export function applyUpdatePlan(plan: UpdatePlan): UpdateApplyResult {
  const written: string[] = [];
  const deleted: string[] = [];
  const conflicts: string[] = [];
  const preservedConflicts: string[] = [];

  for (const file of plan.files) {
    const target = path.join(plan.root, file.path);
    if (file.action === "create" || file.action === "update") {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, file.contents ?? "", "utf8");
      if (file.mode !== undefined && process.platform !== "win32") fs.chmodSync(target, file.mode);
      written.push(file.path);
    } else if (file.action === "conflict") {
      if (file.conflictPath !== undefined && file.contents !== undefined) {
        const conflictTarget = path.join(plan.root, file.conflictPath);
        fs.mkdirSync(path.dirname(conflictTarget), { recursive: true });
        try {
          // "wx": an existing copy is never clobbered - it may already hold
          // the user's partial merge of a previous conflict.
          fs.writeFileSync(conflictTarget, file.contents, { encoding: "utf8", flag: "wx" });
          conflicts.push(file.conflictPath);
        } catch (error: unknown) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
          preservedConflicts.push(file.conflictPath);
        }
      } else {
        // No upstream copy exists (upstream deleted the file): report the
        // conflict itself, never a copy path that was not written.
        conflicts.push(file.path);
      }
    } else if (file.action === "delete") {
      fs.rmSync(target, { force: true });
      deleted.push(file.path);
    }
  }

  let manifestWritten = false;
  if (plan.manifestChanged) {
    atomicWriteFile(path.join(plan.root, plan.manifestPath), plan.manifestContents);
    manifestWritten = true;
  }
  return { written, deleted, conflicts, preservedConflicts, manifestWritten };
}

// ============================================================================
// Rendering / command
// ============================================================================

const ACTION_LABEL: Readonly<Record<UpdateAction, string>> = {
  unchanged: "unchanged",
  update: "update",
  create: "create",
  pin: "re-pin",
  delete: "delete",
  "drop-pin": "drop pin",
  "keep-local": "kept local edit",
  conflict: "conflict",
};

const countActions = (files: readonly UpdateFilePlan[]): Record<UpdateAction, number> => {
  const counts: Record<UpdateAction, number> = {
    unchanged: 0,
    update: 0,
    create: 0,
    pin: 0,
    delete: 0,
    "drop-pin": 0,
    "keep-local": 0,
    conflict: 0,
  };
  for (const file of files) counts[file.action] += 1;
  return counts;
};

/** Pack pins that advance or are newly added (removals are not re-pins). */
const countPackPinAdvances = (packChanges: readonly UpdatePackChange[]): number =>
  packChanges.filter((change) => change.to !== undefined).length;

export interface UpdateCommandOptions extends UpdateOptions {
  format: OutputFormat;
  /** Apply the plan. Without it (or with `dryRun`) the command only previews. */
  yes?: boolean;
  dryRun?: boolean;
}

export function renderUpdateMarkdown(plan: UpdatePlan, applied?: UpdateApplyResult): string {
  const counts = countActions(plan.files);
  const rePinCount = counts.pin + countPackPinAdvances(plan.packChanges);
  const changed = plan.files.filter((file) => file.action !== "unchanged");
  const lines = [
    applied === undefined ? "### 🔄 PerfGym Update (dry run)" : "### 🔄 PerfGym Update",
    "",
    `- **Manifest:** \`${plan.manifestPath}\` (stack \`${plan.stack}\`)`,
    `- **Version:** \`${plan.fromPerfgymVersion ?? "(unknown)"}\` → \`${plan.toPerfgymVersion}\``,
    `- **Packs:** ${
      plan.packChanges.length === 0
        ? "no pin changes"
        : plan.packChanges
            .map(
              (change) =>
                `\`${change.pack}\` ${change.from ?? "(none)"} → ${change.to ?? "(removed)"}`,
            )
            .join(", ")
    }`,
    `- **Plan:** ${counts.update} update, ${counts.create} create, ${rePinCount} re-pin, ${counts.delete} delete, ${counts["drop-pin"]} drop pin, ${counts["keep-local"]} kept local, ${counts.conflict} conflict, ${counts.unchanged} unchanged`,
  ];

  if (changed.length > 0) {
    lines.push("", "| File | Action | Added | Removed |", "| --- | --- | ---: | ---: |");
    for (const file of changed) {
      lines.push(
        `| \`${file.path}\` | ${ACTION_LABEL[file.action]} | ${file.diff?.added ?? 0} | ${file.diff?.removed ?? 0} |`,
      );
    }
  }

  for (const file of changed) {
    if (file.diff === undefined) continue;
    lines.push("", `#### \`${file.path}\` (${ACTION_LABEL[file.action]})`, "", "```diff", ...file.diff.lines, "```");
  }

  if (plan.conflicts.length > 0) {
    lines.push("", `⚠️ ${plan.conflicts.length} conflict(s): the local file was kept untouched.`);
    for (const file of plan.files.filter((candidate) => candidate.action === "conflict")) {
      if (file.conflictPath === undefined) {
        lines.push(
          `- \`${file.path}\` → deleted upstream; your edited copy was kept (no upstream copy exists)`,
        );
      } else if (applied === undefined) {
        lines.push(`- \`${file.path}\` → upstream copy would go to \`${file.conflictPath}\` (not applied yet)`);
      } else {
        lines.push(`- \`${file.path}\` → local file kept; upstream copy at \`${file.conflictPath}\``);
      }
    }
  }

  lines.push(
    "",
    applied === undefined
      ? plan.conflicts.length > 0
        ? "Dry run: nothing written. Resolve the conflicts (or discard the local edits), then re-run with `--yes`."
        : "Dry run: nothing written. Re-run with `--yes` to apply."
      : `Applied: ${applied.written.length} file(s) written, ${applied.deleted.length} deleted, ${applied.conflicts.length} conflict(s)${
          applied.preservedConflicts.length === 0
            ? ""
            : ` (${applied.preservedConflicts.length} existing conflict copy(ies) kept)`
        }${applied.manifestWritten ? ", manifest updated" : ", manifest unchanged"}.`,
  );
  return lines.join("\n");
}

export function updateJson(plan: UpdatePlan, applied?: UpdateApplyResult): string {
  const counts = countActions(plan.files);
  const packPins = countPackPinAdvances(plan.packChanges);
  return JSON.stringify(
    {
      ok: plan.conflicts.length === 0,
      dryRun: applied === undefined,
      applied: applied ?? null,
      stack: plan.stack,
      manifestPath: plan.manifestPath,
      fromPerfgymVersion: plan.fromPerfgymVersion ?? null,
      toPerfgymVersion: plan.toPerfgymVersion,
      packChanges: plan.packChanges,
      summary: { ...counts, packPins, conflicts: plan.conflicts.length },
      manifestChanged: plan.manifestChanged,
      conflicts: plan.conflicts,
      // Full upstream contents stay out of the machine document: the diff is
      // enough to review a plan (and `--yes` is the only way to write).
      files: plan.files.map(({ contents: _contents, ...file }) => file),
    },
    null,
    2,
  );
}

/**
 * Run `perfgym update`: preview by default, apply with `--yes`.
 *
 * Exit codes follow the CLI table: 0 clean (or applied), 1 conflicts (never
 * auto-applied), 2 missing/invalid manifest (thrown `ConfigError`).
 */
export function runUpdateCommand(options: UpdateCommandOptions): LifecycleCommandResult {
  const plan = planUpdate(options);
  const apply = options.yes === true && options.dryRun !== true;
  const applied = apply ? applyUpdatePlan(plan) : undefined;
  return {
    text: options.format === "json" ? updateJson(plan, applied) : renderUpdateMarkdown(plan, applied),
    exitCode: plan.conflicts.length === 0 ? 0 : 1,
    failed: false,
  };
}
