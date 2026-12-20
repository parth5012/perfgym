/**
 * Shared rule-authoring & discovery logic (Ticket #136, plus read-only discovery #134/#135).
 * Lives alongside `McpServerCoordinator` so CLI and MCP stay behaviorally identical.
 * Rule commands never commit and never acquire the sandbox lock.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { parse as parseYaml, parseDocument, stringify as stringifyYaml } from "yaml";
import {
  ConfigError,
  ERR_CONFIG,
  ERR_FILE_NOT_FOUND,
  ERR_RULE_EXISTS,
  ERR_RULE_VALIDATION,
  FileNotFoundError,
  RuleExistsError,
  RuleValidationError,
  matchesGlob,
  type LintViolation,
  type PerfGymConfig,
} from "../../../core/src/index.js";
import {
  BUILTIN_PRESETS,
  checkFixSafety,
  evaluateWhenType,
  isFixTemplate,
  loadDefaultRules,
  parseAndMatchSpec,
  parseRules,
  parseWhenTypePredicate,
  type AstRule,
  type FixSafetyOutcome,
  type ResolvedRuleEntry,
  type RuleSeverity,
  type RuleSource,
  type RuleTier,
  type WhenTypeCandidate,
} from "../../../linter/src/index.js";
import {
  CONFIG_FILE_NAME,
  loadConfig,
  resolveConfigRules,
  resolveConfigRulesWithSource,
} from "../engine.js";
import type { LintHandlerOptions, LintOutcome } from "./handlers.js";
import { generateUnifiedDiff } from "./diff.js";

const RULE_ID_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const RULES_DIR_NAME = ".perfgym-rules";
const TRIALS_DIR_REL = path.join(".perfgym", "rule-trials");
const MAX_SNIPPET_BYTES = 1024 * 1024;
const VALID_RULE_SOURCES = new Set(["preset", "override", "local", "all"]);
const VALID_SEVERITIES = new Set(["warning", "error"]);
const VALID_ACTIONS = new Set(["penalize", "disqualify"]);
const VALID_TIERS = new Set(["pattern", "structural", "type-aware"]);

export interface RuleListEntry {
  readonly id: string;
  readonly source: RuleSource;
  readonly preset?: string;
  readonly severity: RuleSeverity;
  readonly severityFloor?: RuleSeverity;
  readonly penalty: number;
  readonly action: "disqualify" | "penalize";
  readonly language?: string;
  readonly pattern?: string;
  readonly message: string;
  readonly fix?: string;
  readonly tier?: RuleTier;
  readonly provisional?: boolean;
  readonly whenType?: string;
  readonly inside?: string | string[];
  readonly kind?: string;
  readonly has?: string | string[];
  readonly not?: string | string[];
  readonly follows?: string | string[];
}

export interface RulesListOptions {
  cwd?: string;
  preset?: string;
  source?: "preset" | "override" | "local" | "all";
}

export interface RulesListOutcome {
  readonly total: number;
  readonly initialized: boolean;
  readonly rules: readonly RuleListEntry[];
}

export interface RulesSearchOptions {
  cwd?: string;
  query?: string;
  example?: string;
  exampleCode?: string;
  language?: string;
}

export interface RulesSearchMatch extends RuleListEntry {
  readonly score: number;
  readonly matchesExample: boolean;
  readonly exampleLines: readonly number[];
  /** 0..1 near-duplicate confidence against the query/example (#137). */
  readonly similarity: number;
  readonly nearDuplicate: boolean;
}

export interface RulesSearchOutcome {
  readonly query: string;
  readonly total: number;
  readonly matches: readonly RulesSearchMatch[];
}

export interface RuleFixtureFile {
  readonly name: string;
  readonly path: string;
  readonly expectation: "catch" | "clean";
}

export interface RulesShowOptions {
  cwd?: string;
  id: string;
}

export interface RulesShowOutcome {
  readonly rule: RuleListEntry;
  readonly fixtures: {
    readonly dir: string;
    readonly files: readonly RuleFixtureFile[];
  };
  readonly lastTrial: RulesTrialOutcome | null;
}

export interface CorpusFixtureCheck {
  readonly fixture: string;
  readonly path: string;
  readonly expectation: "catch" | "clean";
  readonly matchCount: number;
  readonly lines: readonly number[];
  readonly passed: boolean;
  readonly reason?: "bad-not-caught" | "good-flagged" | "pattern-error";
  readonly error?: string;
}

export interface RulesAddOptions {
  cwd?: string;
  id: string;
  pattern?: string;
  kind?: string;
  message: string;
  severity?: RuleSeverity;
  penalty?: number;
  action?: "disqualify" | "penalize";
  language?: string;
  inside?: string | string[];
  has?: string | string[];
  not?: string | string[];
  follows?: string | string[];
  fix?: string;
  tier?: RuleTier;
  whenType?: string;
  bad: string;
  good?: string;
  edgeFlag?: string;
  edgeClean?: string;
  dryRun?: boolean;
  yes?: boolean;
}

export interface RulesAddOutcome {
  readonly status: "preview" | "created" | "failed";
  readonly dryRun: boolean;
  readonly passed: boolean;
  readonly rule: AstRule;
  readonly configPath: string;
  readonly configDiff: string;
  readonly filesToCreate: readonly string[];
  readonly createdFiles: readonly string[];
  readonly corpusResults: readonly CorpusFixtureCheck[];
  readonly failedFixtures: readonly string[];
  readonly undoCommand: string;
}

export interface RulesTestOptions {
  cwd?: string;
  id: string;
}

export interface RulesTestOutcome {
  readonly id: string;
  readonly passed: boolean;
  readonly results: readonly CorpusFixtureCheck[];
  readonly failedFixtures: readonly string[];
}

export interface RulesTrialOptions {
  cwd?: string;
  id: string;
  files?: string[];
}

export interface RulesTrialViolation {
  readonly ruleId: string;
  readonly file: string;
  readonly line: number;
  readonly message: string;
  readonly fix?: string;
}

export interface RulesTrialTypeAware {
  readonly predicate: string;
  readonly checked: number;
  readonly matched: number;
  readonly costMs: number;
  readonly errors: readonly string[];
}

export interface RulesTrialFixCheck {
  readonly checked: number;
  readonly passed: boolean;
  readonly failures: readonly string[];
}

export interface RulesTrialOutcome {
  readonly id: string;
  readonly passed: boolean;
  readonly costMs: number;
  readonly withoutCount: number;
  readonly withCount: number;
  readonly newViolations: readonly RulesTrialViolation[];
  readonly filesAffected: readonly string[];
  readonly trialPath: string;
  readonly corpusSummary: RulesTestOutcome | null;
  readonly typeAware: RulesTrialTypeAware | null;
  readonly fixCheck: RulesTrialFixCheck | null;
  readonly nextCommand: string;
  readonly undoCommand: string;
}

export interface RulesPromoteOptions {
  cwd?: string;
  id: string;
  to: string;
  dryRun?: boolean;
  yes?: boolean;
}

export interface RulesPromoteErrorOutcome {
  readonly status: "preview" | "promoted";
  readonly dryRun: boolean;
  readonly id: string;
  readonly to: "error";
  readonly previousSeverity: RuleSeverity;
  readonly newSeverity: RuleSeverity;
  readonly configPath: string;
  readonly message: string;
  readonly undoCommand: string;
}

export interface PackFixtureMove {
  readonly from: string;
  readonly to: string;
}

export interface RulesPromotePackOutcome {
  readonly status: "preview" | "promoted";
  readonly dryRun: boolean;
  readonly id: string;
  readonly to: "pack";
  /** Root of the PerfGym checkout that owns the built-in pack. */
  readonly checkoutRoot: string;
  readonly packRulePath: string;
  readonly fixturesSource: string;
  readonly fixturesTarget: string;
  readonly configDiff: string;
  readonly filesToMove: readonly PackFixtureMove[];
  readonly testStubPath: string;
  readonly bump: { readonly level: "minor" | "patch" | "major"; readonly reason: string };
  readonly nextSteps: readonly string[];
  readonly message: string;
  readonly undoCommand: string;
}

export type RulesPromoteOutcome = RulesPromoteErrorOutcome | RulesPromotePackOutcome;

export interface RulesRemoveOptions {
  cwd?: string;
  id: string;
  dryRun?: boolean;
  yes?: boolean;
}

export interface RulesOverrideOptions {
  cwd?: string;
  id: string;
  severity?: RuleSeverity;
  severityFloor?: RuleSeverity;
  penalty?: number;
  action?: "disqualify" | "penalize";
  message?: string;
  fix?: string;
  enabled?: boolean;
  tier?: RuleTier;
  whenType?: string;
  pattern?: string;
  kind?: string;
  inside?: string | string[];
  has?: string | string[];
  not?: string | string[];
  follows?: string | string[];
  dryRun?: boolean;
  yes?: boolean;
}

export interface RulesOverrideOutcome {
  readonly status: "preview" | "updated";
  readonly dryRun: boolean;
  readonly id: string;
  /** True when the override entry did not exist and was appended. */
  readonly created: boolean;
  readonly changedKeys: readonly string[];
  readonly previousRule: RuleListEntry;
  readonly effectiveRule: RuleListEntry;
  readonly configPath: string;
  readonly configDiff: string;
  readonly message: string;
  readonly undoCommand: string;
}

export interface RulesRemoveOutcome {
  readonly status: "preview" | "removed";
  readonly dryRun: boolean;
  readonly id: string;
  readonly removedFromConfig: boolean;
  readonly filesToDelete: readonly string[];
  readonly deletedFiles: readonly string[];
  readonly message: string;
  readonly undoCommand: string;
}

export type LintExecutorFn = (options: LintHandlerOptions) => Promise<LintOutcome>;

function toRuleListEntry(entry: ResolvedRuleEntry): RuleListEntry {
  const { rule } = entry;
  return {
    id: rule.id,
    source: entry.source,
    ...(entry.preset !== undefined ? { preset: entry.preset } : {}),
    severity: rule.severity,
    ...(rule.severityFloor !== undefined ? { severityFloor: rule.severityFloor } : {}),
    penalty: rule.penalty,
    action: rule.action ?? "penalize",
    ...(rule.language !== undefined ? { language: rule.language } : {}),
    ...(rule.pattern !== undefined ? { pattern: rule.pattern } : {}),
    message: rule.message,
    ...(rule.fix !== undefined ? { fix: rule.fix } : {}),
    ...(rule.tier !== undefined ? { tier: rule.tier } : {}),
    ...(rule.provisional !== undefined ? { provisional: rule.provisional } : {}),
    ...(rule.whenType !== undefined ? { whenType: rule.whenType } : {}),
    ...(rule.inside !== undefined ? { inside: rule.inside } : {}),
    ...(rule.kind !== undefined ? { kind: rule.kind } : {}),
    ...(rule.has !== undefined ? { has: rule.has } : {}),
    ...(rule.not !== undefined ? { not: rule.not } : {}),
    ...(rule.follows !== undefined ? { follows: rule.follows } : {}),
  };
}

function detectLanguageBestEffort(): PerfGymConfig["target"]["language"] {
  return "typescript";
}

function loadMergedRulesBestEffort(cwd: string): {
  initialized: boolean;
  language: string;
  entries: ResolvedRuleEntry[];
} {
  const configPath = path.join(cwd, CONFIG_FILE_NAME);
  if (fs.existsSync(configPath)) {
    const config = loadConfig(cwd);
    return {
      initialized: true,
      language: config.target.language,
      entries: resolveConfigRulesWithSource(config, configPath, false),
    };
  }
  const language = detectLanguageBestEffort();
  const previewConfig: PerfGymConfig = {
    version: "1.0",
    target: { name: path.basename(cwd) || "project", files: ["src/**/*.ts"], language },
    invariants: { command: "npm test" },
    metrics: [],
  };
  return {
    initialized: false,
    language,
    entries: resolveConfigRulesWithSource(previewConfig, configPath, false),
  };
}

export function extensionForLanguage(language?: string): string {
  switch (language?.trim().toLowerCase()) {
    case "tsx":
      return ".tsx";
    case "jsx":
      return ".jsx";
    case "js":
    case "javascript":
      return ".js";
    case "py":
    case "python":
      return ".py";
    default:
      return ".ts";
  }
}

function matcherLanguageForFixture(filename: string, ruleLanguage?: string): string {
  if (ruleLanguage && ruleLanguage.trim().length > 0) {
    return ruleLanguage;
  }
  const ext = path.extname(filename).toLowerCase();
  switch (ext) {
    case ".tsx":
      return "tsx";
    case ".jsx":
      return "jsx";
    case ".js":
    case ".mjs":
    case ".cjs":
      return "javascript";
    default:
      return "typescript";
  }
}

export function generalizeSnippet(snippet: string): string {
  let pattern = snippet.trim();
  if (!pattern) return pattern;
  pattern = pattern.replace(
    /for\s*\(\s*(const|let|var)\s+([a-zA-Z_$][\w$]*)\s+of\s+([a-zA-Z_$][\w$.]*)\s*\)/g,
    "for ($1 $VAR of $ARR)",
  );
  pattern = pattern.replace(/([a-zA-Z_$][\w$]*)\.find\(\)\.filter\([^)]*\)/g, "$COLL.find().filter($FN)");
  return pattern;
}

function isOutsideRoot(rootDir: string, targetPath: string): boolean {
  const rel = path.relative(rootDir, targetPath);
  return rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
}

function assertWithinProjectRoot(cwd: string, candidatePath: string, rawInput: string): void {
  const root = path.resolve(cwd);
  if (isOutsideRoot(root, candidatePath)) {
    throw new RuleValidationError({
      code: ERR_RULE_VALIDATION,
      field: "path",
      hint: "Pass a relative path inside the project root or an inline code snippet.",
      message: `Path "${rawInput}" resolves outside the project directory.`,
    });
  }
  if (fs.existsSync(candidatePath)) {
    const realRoot = fs.realpathSync(root);
    const realCandidate = fs.realpathSync(candidatePath);
    if (isOutsideRoot(realRoot, realCandidate)) {
      throw new RuleValidationError({
        code: ERR_RULE_VALIDATION,
        field: "path",
        hint: "Pass a relative path inside the project root or an inline code snippet.",
        message: `Path "${rawInput}" resolves outside the project directory via symlink.`,
      });
    }
  }
}

function readBoundedProjectFile(absPath: string, relInput: string): string {
  const stat = fs.statSync(absPath);
  if (stat.size > MAX_SNIPPET_BYTES) {
    throw new RuleValidationError({
      code: ERR_RULE_VALIDATION,
      field: "file",
      hint: `Keep example/fixture files under ${MAX_SNIPPET_BYTES} bytes.`,
      message: `Fixture file "${relInput}" exceeds maximum size (${stat.size} > ${MAX_SNIPPET_BYTES} bytes).`,
    });
  }
  return fs.readFileSync(absPath, "utf8");
}

export function resolveSnippetInput(cwd: string, input: string): string {
  if (input.includes("\n")) {
    return input;
  }
  const trimmed = input.trim();
  const candidatePath = path.resolve(cwd, trimmed);
  const looksLikePath =
    path.isAbsolute(trimmed) ||
    trimmed.startsWith(".") ||
    /^(?:[\w.-]+\/)*[\w.-]+\.(?:ts|tsx|js|jsx|mjs|cjs|py)$/.test(trimmed);

  if (looksLikePath) {
    assertWithinProjectRoot(cwd, candidatePath, input);
    if (fs.existsSync(candidatePath) && fs.statSync(candidatePath).isFile()) {
      return readBoundedProjectFile(candidatePath, input);
    }
    throw new FileNotFoundError({
      code: ERR_FILE_NOT_FOUND,
      relPath: input,
      message: `Fixture file not found: ${input}`,
    });
  }

  return input;
}

function defaultGoodSnippet(ext: string): string {
  if (ext === ".py") {
    return "# Clean example — should not match the rule\nok = True\n";
  }
  return "// Clean example — should not match the rule\nexport const cleanExample = true;\n";
}

function validateRuleIdOrThrow(id: string): void {
  if (!id || !RULE_ID_RE.test(id)) {
    throw new RuleValidationError({
      code: ERR_RULE_VALIDATION,
      field: "id",
      hint: "Use lowercase letters, digits, and single hyphens (e.g. 'no-sync-fs').",
      message: `Invalid rule id "${id}": must match ^[a-z0-9]+(?:-[a-z0-9]+)*$.`,
    });
  }
}

function validateDryRunAndYes(dryRun: boolean | undefined, yes: boolean | undefined): void {
  if (dryRun === true && yes === true) {
    throw new RuleValidationError({
      code: ERR_RULE_VALIDATION,
      field: "dryRun",
      hint: "Pass either --dry-run (preview) or --yes (write changes), not both.",
      message: "Cannot pass --dry-run and --yes together.",
    });
  }
}

function expectationForFilename(name: string): "catch" | "clean" | null {
  const base = path.basename(name, path.extname(name));
  if (base === "bad" || base === "edge-flag") return "catch";
  if (base === "good" || base === "edge-clean") return "clean";
  return null;
}

function evaluateFixture(
  rule: Pick<AstRule, "pattern" | "kind" | "has" | "not" | "follows" | "language" | "inside">,
  fixtureName: string,
  fixturePath: string,
  content: string,
  expectation: "catch" | "clean",
): CorpusFixtureCheck {
  const lang = matcherLanguageForFixture(fixtureName, rule.language);
  const res = parseAndMatchSpec(rule, content, lang);
  if (res.error) {
    return {
      fixture: fixtureName,
      path: fixturePath,
      expectation,
      matchCount: 0,
      lines: [],
      passed: false,
      reason: "pattern-error",
      error: res.error,
    };
  }
  const matchCount = res.matches.length;
  const lines = res.matches.map((m) => m.line + 1);
  if (expectation === "catch") {
    return {
      fixture: fixtureName,
      path: fixturePath,
      expectation,
      matchCount,
      lines,
      passed: matchCount >= 1,
      ...(matchCount === 0 ? { reason: "bad-not-caught" as const } : {}),
    };
  }
  return {
    fixture: fixtureName,
    path: fixturePath,
    expectation,
    matchCount,
    lines,
    passed: matchCount === 0,
    ...(matchCount > 0 ? { reason: "good-flagged" as const } : {}),
  };
}

function buildRuleYamlNode(rule: AstRule): Record<string, unknown> {
  return {
    id: rule.id,
    message: rule.message,
    severity: rule.severity,
    penalty: rule.penalty,
    action: rule.action ?? "penalize",
    ...(rule.severityFloor !== undefined ? { severity_floor: rule.severityFloor } : {}),
    ...(rule.pattern !== undefined ? { pattern: rule.pattern } : {}),
    ...(rule.language !== undefined ? { language: rule.language } : {}),
    ...(rule.inside !== undefined ? { inside: rule.inside } : {}),
    ...(rule.kind !== undefined ? { kind: rule.kind } : {}),
    ...(rule.has !== undefined ? { has: rule.has } : {}),
    ...(rule.not !== undefined ? { not: rule.not } : {}),
    ...(rule.follows !== undefined ? { follows: rule.follows } : {}),
    ...(rule.fix !== undefined ? { fix: rule.fix } : {}),
    ...(rule.tier !== undefined ? { tier: rule.tier } : {}),
    ...(rule.provisional !== undefined ? { provisional: rule.provisional } : {}),
    ...(rule.whenType !== undefined ? { when_type: rule.whenType } : {}),
  };
}

function appendRuleToYamlText(yamlText: string, rule: AstRule): string {
  const doc = parseDocument(yamlText);
  let seq = doc.get("rules", true);
  if (!seq || typeof (seq as { add?: unknown }).add !== "function") {
    doc.set("rules", doc.createNode([]));
    seq = doc.get("rules", true);
  }
  (seq as { add: (node: unknown) => void }).add(doc.createNode(buildRuleYamlNode(rule)));
  return doc.toString();
}

function setRuleSeverityInYamlText(
  yamlText: string,
  ruleId: string,
  severity: RuleSeverity,
): { yaml: string; updatedExisting: boolean } {
  const doc = parseDocument(yamlText);
  let seq = doc.get("rules", true) as
    | { items?: Array<{ get?: (k: string) => unknown; set?: (k: string, v: unknown) => void }>; add?: (n: unknown) => void }
    | undefined;
  if (!seq || !Array.isArray(seq.items)) {
    doc.set("rules", doc.createNode([]));
    seq = doc.get("rules", true) as { items: Array<{ get?: (k: string) => unknown; set?: (k: string, v: unknown) => void }>; add: (n: unknown) => void };
  }
  for (const item of seq.items ?? []) {
    if (item && typeof item.get === "function" && item.get("id") === ruleId && typeof item.set === "function") {
      item.set("severity", severity);
      return { yaml: doc.toString(), updatedExisting: true };
    }
  }
  seq.add?.(doc.createNode({ id: ruleId, severity }));
  return { yaml: doc.toString(), updatedExisting: false };
}

function removeRuleFromYamlText(yamlText: string, ruleId: string): { yaml: string; removed: boolean } {
  const doc = parseDocument(yamlText);
  const seq = doc.get("rules", true) as
    | { items?: Array<{ get?: (k: string) => unknown }> }
    | undefined;
  if (!seq || !Array.isArray(seq.items)) {
    return { yaml: yamlText, removed: false };
  }
  const index = seq.items.findIndex(
    (item) => item && typeof item.get === "function" && item.get("id") === ruleId,
  );
  if (index === -1) {
    return { yaml: yamlText, removed: false };
  }
  seq.items.splice(index, 1);
  return { yaml: doc.toString(), removed: true };
}

/**
 * Insert or patch one per-id entry in the config's `rules:` sequence while
 * preserving every comment and unrelated entry (#137). A patch of an existing
 * entry touches only the given keys, so a preset rule keeps its inherited
 * disqualifier/severityFloor instead of being replaced by a partial copy.
 */
function upsertRuleOverrideInYamlText(
  yamlText: string,
  ruleId: string,
  patch: Record<string, unknown>,
): { yaml: string; created: boolean; updatedKeys: string[] } {
  const doc = parseDocument(yamlText);
  let seq = doc.get("rules", true) as
    | {
        items?: Array<{ get?: (k: string) => unknown; set?: (k: string, v: unknown) => void }>;
        add?: (n: unknown) => void;
        flow?: boolean;
      }
    | undefined;
  if (!seq || !Array.isArray(seq.items)) {
    doc.set("rules", doc.createNode([]));
    seq = doc.get("rules", true) as typeof seq;
  }
  const items = seq?.items ?? [];
  const existing = items.find(
    (item) => item && typeof item.get === "function" && item.get("id") === ruleId,
  );
  if (existing && typeof existing.set === "function") {
    for (const [key, value] of Object.entries(patch)) existing.set(key, value);
    return { yaml: doc.toString(), created: false, updatedKeys: Object.keys(patch) };
  }
  // A previously empty flow sequence (`rules: []`) must grow as a readable
  // block list, not an inline `[{ id: ... }]` blob.
  if (seq && seq.flow === true) seq.flow = false;
  seq?.add?.(doc.createNode({ id: ruleId, ...patch }));
  return { yaml: doc.toString(), created: true, updatedKeys: Object.keys(patch) };
}

function resolveUpdatedYaml(yamlText: string, configPath: string): ResolvedRuleEntry[] {
  const parsed = parseYaml(yamlText) as PerfGymConfig | null;
  if (!parsed || typeof parsed !== "object") {
    throw new ConfigError({
      code: ERR_CONFIG,
      configPath,
      reason: "invalid",
      message: `Updated ${configPath} is not a valid YAML mapping.`,
    });
  }
  return resolveConfigRulesWithSource(parsed, configPath, true);
}

function assertYamlValidates(yamlText: string, configPath: string): void {
  resolveUpdatedYaml(yamlText, configPath);
}

function readExistingRuleFixtures(cwd: string, id: string): Array<{
  name: string;
  relPath: string;
  absPath: string;
  expectation: "catch" | "clean";
}> {
  const dirAbs = path.join(cwd, RULES_DIR_NAME, id);
  if (!fs.existsSync(dirAbs) || !fs.statSync(dirAbs).isDirectory()) {
    return [];
  }
  const entries = fs.readdirSync(dirAbs).sort();
  const fixtures: Array<{
    name: string;
    relPath: string;
    absPath: string;
    expectation: "catch" | "clean";
  }> = [];
  for (const name of entries) {
    const expectation = expectationForFilename(name);
    if (!expectation) continue;
    const absPath = path.join(dirAbs, name);
    if (!fs.statSync(absPath).isFile()) continue;
    fixtures.push({
      name,
      relPath: path.join(RULES_DIR_NAME, id, name),
      absPath,
      expectation,
    });
  }
  return fixtures;
}

function readStoredTrial(cwd: string, id: string): RulesTrialOutcome | null {
  const trialAbs = path.join(cwd, TRIALS_DIR_REL, `${id}.json`);
  if (!fs.existsSync(trialAbs)) return null;
  try {
    return JSON.parse(fs.readFileSync(trialAbs, "utf8")) as RulesTrialOutcome;
  } catch {
    return null;
  }
}

export function handleRulesList(options: RulesListOptions = {}): RulesListOutcome {
  const cwd = options.cwd ?? process.cwd();
  const { initialized, entries } = loadMergedRulesBestEffort(cwd);

  if (options.preset !== undefined && !(options.preset in BUILTIN_PRESETS)) {
    throw new RuleValidationError({
      code: ERR_RULE_VALIDATION,
      field: "preset",
      hint: `Available built-in presets: ${Object.keys(BUILTIN_PRESETS).join(", ")}.`,
      message: `Unknown preset "${options.preset}".`,
    });
  }

  if (options.source !== undefined && !VALID_RULE_SOURCES.has(options.source)) {
    throw new RuleValidationError({
      code: ERR_RULE_VALIDATION,
      field: "source",
      hint: "Use one of: preset, override, local, or all.",
      message: `Invalid source filter "${options.source}".`,
    });
  }

  let rules = entries.map(toRuleListEntry);
  if (options.preset !== undefined) {
    rules = rules.filter((r) => r.preset === options.preset);
  }
  if (options.source !== undefined && options.source !== "all") {
    rules = rules.filter((r) => r.source === options.source);
  }

  return {
    total: rules.length,
    initialized,
    rules,
  };
}

function tokenSet(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .split(/[^a-z0-9_$]+/)
      .filter((t) => t.length > 0)
      // Very light stemming: plural `awaits`/`loops` should meet `await`/`loop`.
      .map((t) => (t.length > 3 && t.endsWith("s") ? t.slice(0, -1) : t)),
  );
}

/**
 * Normalise an ast-grep pattern before comparing: metavariables collapse to
 * their role (`$$$X` / `$$$` -> `$args`, `$X` -> `$var`) so two patterns that
 * express the same shape score as similar even with different placeholder
 * names.
 */
function normalizedMatcherTokens(pattern?: string): Set<string> {
  if (!pattern) return new Set();
  const normalized = pattern
    .replace(/\$\$\$[A-Za-z0-9_]*/g, " $args ")
    .replace(/\$[A-Za-z_][A-Za-z0-9_]*/g, " $var ")
    .toLowerCase();
  return tokenSet(normalized);
}

/** Dice coefficient: 2|A∩B| / (|A|+|B|). */
function dice(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  for (const item of a) if (b.has(item)) intersection += 1;
  return (2 * intersection) / (a.size + b.size);
}

/** How much of `a` is covered by `b` (0..1). */
function containment(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0) return 0;
  let hit = 0;
  for (const item of a) if (b.has(item)) hit += 1;
  return hit / a.size;
}

function trigrams(text: string): Set<string> {
  const padded = ` ${text.toLowerCase().replace(/\s+/g, " ").trim()} `;
  const out = new Set<string>();
  for (let i = 0; i + 3 <= padded.length; i += 1) {
    out.add(padded.slice(i, i + 3));
  }
  return out;
}

function levenshtein(a: string, b: string): number {
  const prev = new Array<number>(b.length + 1);
  for (let j = 0; j <= b.length; j += 1) prev[j] = j;
  for (let i = 1; i <= a.length; i += 1) {
    let diag = prev[0]!;
    prev[0] = i;
    for (let j = 1; j <= b.length; j += 1) {
      const above = prev[j]!;
      prev[j] = Math.min(
        above + 1,
        prev[j - 1]! + 1,
        diag + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
      diag = above;
    }
  }
  return prev[b.length]!;
}

function editRatio(a: string, b: string): number {
  if (!a && !b) return 0;
  const max = Math.max(a.length, b.length);
  return max === 0 ? 0 : 1 - levenshtein(a, b) / max;
}

/**
 * Near-duplicate score beyond plain token overlap (#137): pattern-shape
 * similarity (placeholder-normalised containment blended with Dice, weight
 * 0.4), message similarity (character trigram Dice, 0.25), and id similarity
 * (query-token containment blended with normalised edit distance, 0.35).
 */
export function ruleSimilarity(query: string, rule: RuleListEntry): number {
  const trimmed = query.trim().toLowerCase();
  if (!trimmed) return 0;
  const queryTokens = tokenSet(trimmed);
  const patternTokens = normalizedMatcherTokens(trimmed);
  const rulePatternTokens = normalizedMatcherTokens(rule.pattern);
  const patternSim =
    0.5 * containment(patternTokens, rulePatternTokens) +
    0.5 * dice(patternTokens, rulePatternTokens);
  const messageSim = dice(trigrams(trimmed), trigrams(rule.message));
  const idTokens = tokenSet(rule.id);
  const idSim = 0.6 * containment(queryTokens, idTokens) + 0.4 * editRatio(trimmed, rule.id.toLowerCase());
  const combined = 0.4 * patternSim + 0.25 * messageSim + 0.35 * idSim;
  return Math.round(combined * 1000) / 1000;
}

/** At or above this score a rule is reported as a near-duplicate. */
export const NEAR_DUPLICATE_THRESHOLD = 0.35;

export function handleRulesSearch(options: RulesSearchOptions = {}): RulesSearchOutcome {
  const cwd = options.cwd ?? process.cwd();
  const query = (options.query ?? "").trim();
  const hasExample = Boolean(options.example || options.exampleCode);

  if (!query && !hasExample) {
    throw new RuleValidationError({
      code: ERR_RULE_VALIDATION,
      field: "query",
      hint: "Pass a search query (e.g. 'perfgym rules search await') or --example <file>.",
      message: "Nothing to search for: provide a query or an example snippet.",
    });
  }

  let exampleContent: string | undefined;
  let exampleLanguage = options.language;
  if (options.example !== undefined) {
    const absExample = path.resolve(cwd, options.example);
    assertWithinProjectRoot(cwd, absExample, options.example);
    if (!fs.existsSync(absExample) || !fs.statSync(absExample).isFile()) {
      throw new FileNotFoundError({
        code: ERR_FILE_NOT_FOUND,
        relPath: options.example,
        message: `Example file not found: ${options.example}`,
      });
    }
    exampleContent = readBoundedProjectFile(absExample, options.example);
    exampleLanguage = exampleLanguage ?? matcherLanguageForFixture(absExample);
  } else if (options.exampleCode !== undefined) {
    exampleContent = options.exampleCode;
  }

  const tokens = query
    .toLowerCase()
    .split(/[^a-z0-9_-]+/)
    .filter((t) => t.length > 0);

  const { language, entries } = loadMergedRulesBestEffort(cwd);
  const fallbackLang = exampleLanguage ?? language;

  const scored: RulesSearchMatch[] = [];
  for (const entry of entries) {
    const view = toRuleListEntry(entry);
    const haystack =
      `${view.id} ${view.message} ${view.pattern ?? ""} ${view.kind ?? ""} ${view.fix ?? ""}`.toLowerCase();
    let score = 0;
    for (const token of tokens) {
      if (view.id.toLowerCase().includes(token)) score += 3;
      else if (haystack.includes(token)) score += 1;
    }

    let matchesExample = false;
    let exampleLines: number[] = [];
    if (exampleContent !== undefined) {
      const matchRes = parseAndMatchSpec(
        {
          ...(view.pattern !== undefined ? { pattern: view.pattern } : {}),
          ...(view.kind !== undefined ? { kind: view.kind } : {}),
          ...(view.inside !== undefined ? { inside: view.inside } : {}),
          ...(view.has !== undefined ? { has: view.has } : {}),
          ...(view.not !== undefined ? { not: view.not } : {}),
          ...(view.follows !== undefined ? { follows: view.follows } : {}),
        },
        exampleContent,
        view.language ?? fallbackLang,
      );
      if (!matchRes.error && matchRes.matches.length > 0) {
        matchesExample = true;
        exampleLines = matchRes.matches.map((m) => m.line + 1);
        score += 100;
      }
    }

    const similarity = Math.max(
      query ? ruleSimilarity(query, view) : 0,
      exampleContent !== undefined ? ruleSimilarity(exampleContent, view) : 0,
    );
    const nearDuplicate = similarity >= NEAR_DUPLICATE_THRESHOLD;
    if (nearDuplicate) score += Math.round(similarity * 10);

    if (score > 0 || matchesExample) {
      scored.push({
        ...view,
        score,
        matchesExample,
        exampleLines,
        similarity,
        nearDuplicate,
      });
    }
  }

  scored.sort((a, b) => {
    if (a.matchesExample !== b.matchesExample) return a.matchesExample ? -1 : 1;
    if (b.score !== a.score) return b.score - a.score;
    return a.id.localeCompare(b.id);
  });

  return {
    query,
    total: scored.length,
    matches: scored,
  };
}

export function handleRulesShow(options: RulesShowOptions): RulesShowOutcome {
  const cwd = options.cwd ?? process.cwd();
  validateRuleIdOrThrow(options.id);
  const { entries } = loadMergedRulesBestEffort(cwd);
  const found = entries.find((e) => e.rule.id === options.id);
  if (!found) {
    throw new RuleValidationError({
      code: ERR_RULE_VALIDATION,
      field: "id",
      hint: `Run 'perfgym rules list' to see available rule ids.`,
      message: `Rule "${options.id}" not found in config or presets.`,
    });
  }

  const fixtures = readExistingRuleFixtures(cwd, options.id).map((f) => ({
    name: f.name,
    path: f.relPath,
    expectation: f.expectation,
  }));

  return {
    rule: toRuleListEntry(found),
    fixtures: {
      dir: path.join(RULES_DIR_NAME, options.id),
      files: fixtures,
    },
    lastTrial: readStoredTrial(cwd, options.id),
  };
}

export function handleRulesAdd(options: RulesAddOptions): RulesAddOutcome {
  const cwd = options.cwd ?? process.cwd();
  validateDryRunAndYes(options.dryRun, options.yes);
  validateRuleIdOrThrow(options.id);

  const configPath = path.join(cwd, CONFIG_FILE_NAME);
  const config = loadConfig(cwd);

  const hasPattern = options.pattern !== undefined && options.pattern.trim().length > 0;
  const hasKind = options.kind !== undefined && options.kind.trim().length > 0;
  if (!hasPattern && !hasKind) {
    throw new RuleValidationError({
      code: ERR_RULE_VALIDATION,
      field: "pattern",
      hint: "Provide an ast-grep pattern (e.g. --pattern 'eval($$$)') or a node kind (--kind call_expression).",
      message: "Rule needs a pattern or a kind.",
    });
  }

  if (!options.message || options.message.trim().length === 0) {
    throw new RuleValidationError({
      code: ERR_RULE_VALIDATION,
      field: "message",
      hint: "Provide a short message explaining why this pattern is flagged.",
      message: "Rule message must not be empty.",
    });
  }

  if (options.penalty !== undefined && (!Number.isFinite(options.penalty) || options.penalty < 0)) {
    throw new RuleValidationError({
      code: ERR_RULE_VALIDATION,
      field: "penalty",
      hint: "Use a non-negative number such as 30.",
      message: `Invalid penalty ${String(options.penalty)}: must be a finite non-negative number.`,
    });
  }

  const resolvedEntries = resolveConfigRulesWithSource(config, configPath, true);
  const alreadyExists =
    resolvedEntries.some((entry) => entry.rule.id === options.id) ||
    (config.rules ?? []).some((r) => r.id === options.id);

  if (alreadyExists) {
    throw new RuleExistsError({
      code: ERR_RULE_EXISTS,
      ruleId: options.id,
      hint: `Choose a new --id or inspect the existing rule with 'perfgym rules show ${options.id}'.`,
      message: `Rule "${options.id}" already exists.`,
    });
  }

  if (options.tier !== undefined && !VALID_TIERS.has(options.tier)) {
    throw new RuleValidationError({
      code: ERR_RULE_VALIDATION,
      field: "tier",
      hint: "Use '--tier pattern' (default), 'structural', or 'type-aware'.",
      message: `Invalid tier "${options.tier}".`,
    });
  }
  const whenType = options.whenType?.trim();
  if (whenType !== undefined && whenType.length > 0) {
    try {
      parseWhenTypePredicate(whenType);
    } catch (err) {
      throw new RuleValidationError({
        code: ERR_RULE_VALIDATION,
        field: "whenType",
        hint: 'Use "returns <Type>" (matched call returns that type) or "is <Type>".',
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }
  if (options.severity !== undefined && !VALID_SEVERITIES.has(options.severity)) {
    throw new RuleValidationError({
      code: ERR_RULE_VALIDATION,
      field: "severity",
      hint: "Use '--severity warning' (recommended) or '--severity error'.",
      message: `Invalid severity "${options.severity}".`,
    });
  }
  if (options.action !== undefined && !VALID_ACTIONS.has(options.action)) {
    throw new RuleValidationError({
      code: ERR_RULE_VALIDATION,
      field: "action",
      hint: "Use '--action penalize' or '--action disqualify'.",
      message: `Invalid action "${options.action}".`,
    });
  }

  const tier: RuleTier = options.tier ?? "pattern";
  const provisional = tier !== "pattern";
  const severity: RuleSeverity = options.severity ?? "warning";
  const penalty = options.penalty ?? 30;
  const action = options.action ?? "penalize";
  const language = options.language ?? config.target.language;

  const candidateRule: AstRule = {
    id: options.id,
    message: options.message.trim(),
    severity,
    penalty,
    action,
    ...(hasPattern ? { pattern: options.pattern!.trim() } : {}),
    ...(hasKind ? { kind: options.kind!.trim() } : {}),
    ...(language ? { language } : {}),
    ...(options.inside !== undefined ? { inside: options.inside } : {}),
    ...(options.has !== undefined ? { has: options.has } : {}),
    ...(options.not !== undefined ? { not: options.not } : {}),
    ...(options.follows !== undefined ? { follows: options.follows } : {}),
    ...(options.fix !== undefined && options.fix.trim().length > 0
      ? { fix: options.fix.trim() }
      : {}),
    tier,
    ...(provisional ? { provisional: true } : {}),
    ...(whenType !== undefined && whenType.length > 0 ? { whenType } : {}),
  };

  const ext = extensionForLanguage(language);
  const badCode = resolveSnippetInput(cwd, options.bad);
  const goodCode =
    options.good !== undefined && options.good.length > 0
      ? resolveSnippetInput(cwd, options.good)
      : defaultGoodSnippet(ext);

  const checks: CorpusFixtureCheck[] = [];
  const badRel = path.join(RULES_DIR_NAME, options.id, `bad${ext}`);
  const goodRel = path.join(RULES_DIR_NAME, options.id, `good${ext}`);
  const filesToWrite: Array<{ relPath: string; content: string }> = [
    { relPath: badRel, content: badCode.endsWith("\n") ? badCode : `${badCode}\n` },
    { relPath: goodRel, content: goodCode.endsWith("\n") ? goodCode : `${goodCode}\n` },
  ];

  checks.push(evaluateFixture(candidateRule, `bad${ext}`, badRel, badCode, "catch"));
  checks.push(evaluateFixture(candidateRule, `good${ext}`, goodRel, goodCode, "clean"));

  if (options.edgeFlag !== undefined && options.edgeFlag.length > 0) {
    const edgeFlagCode = resolveSnippetInput(cwd, options.edgeFlag);
    const rel = path.join(RULES_DIR_NAME, options.id, `edge-flag${ext}`);
    filesToWrite.push({
      relPath: rel,
      content: edgeFlagCode.endsWith("\n") ? edgeFlagCode : `${edgeFlagCode}\n`,
    });
    checks.push(evaluateFixture(candidateRule, `edge-flag${ext}`, rel, edgeFlagCode, "catch"));
  }

  if (options.edgeClean !== undefined && options.edgeClean.length > 0) {
    const edgeCleanCode = resolveSnippetInput(cwd, options.edgeClean);
    const rel = path.join(RULES_DIR_NAME, options.id, `edge-clean${ext}`);
    filesToWrite.push({
      relPath: rel,
      content: edgeCleanCode.endsWith("\n") ? edgeCleanCode : `${edgeCleanCode}\n`,
    });
    checks.push(evaluateFixture(candidateRule, `edge-clean${ext}`, rel, edgeCleanCode, "clean"));
  }

  const patternErrorCheck = checks.find((c) => c.reason === "pattern-error");
  if (patternErrorCheck) {
    throw new RuleValidationError({
      code: ERR_RULE_VALIDATION,
      field: "pattern",
      hint: `Fix the ast-grep pattern/relation syntax: ${patternErrorCheck.error ?? "parse failed"}.`,
      message: `Rule "${candidateRule.id}" failed to parse: ${patternErrorCheck.error ?? "invalid matcher"}.`,
    });
  }

  const failedFixtures = checks.filter((c) => !c.passed).map((c) => c.fixture);
  const passed = failedFixtures.length === 0;

  const originalYaml = fs.readFileSync(configPath, "utf8");
  const nextYaml = appendRuleToYamlText(originalYaml, candidateRule);
  assertYamlValidates(nextYaml, configPath);

  const configDiff = generateUnifiedDiff(originalYaml, nextYaml, {
    fromLabel: `a/${CONFIG_FILE_NAME}`,
    toLabel: `b/${CONFIG_FILE_NAME}`,
  });
  const filesToCreate = filesToWrite.map((f) => f.relPath);
  const undoCommand = `perfgym rules remove ${options.id} --yes`;

  const applyWrite = options.yes === true && options.dryRun !== true;
  if (!applyWrite) {
    return {
      status: passed ? "preview" : "failed",
      dryRun: true,
      passed,
      rule: candidateRule,
      configPath: CONFIG_FILE_NAME,
      configDiff,
      filesToCreate,
      createdFiles: [],
      corpusResults: checks,
      failedFixtures,
      undoCommand,
    };
  }

  if (!passed) {
    return {
      status: "failed",
      dryRun: false,
      passed: false,
      rule: candidateRule,
      configPath: CONFIG_FILE_NAME,
      configDiff,
      filesToCreate,
      createdFiles: [],
      corpusResults: checks,
      failedFixtures,
      undoCommand,
    };
  }

  const createdFiles: string[] = [];
  for (const file of filesToWrite) {
    const abs = path.join(cwd, file.relPath);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, file.content, "utf8");
    createdFiles.push(file.relPath);
  }
  fs.writeFileSync(configPath, nextYaml, "utf8");

  return {
    status: "created",
    dryRun: false,
    passed: true,
    rule: candidateRule,
    configPath: CONFIG_FILE_NAME,
    configDiff,
    filesToCreate,
    createdFiles,
    corpusResults: checks,
    failedFixtures: [],
    undoCommand,
  };
}

export function handleRulesTest(options: RulesTestOptions): RulesTestOutcome {
  const cwd = options.cwd ?? process.cwd();
  validateRuleIdOrThrow(options.id);
  const configPath = path.join(cwd, CONFIG_FILE_NAME);
  const config = loadConfig(cwd);

  const entries = resolveConfigRulesWithSource(config, configPath, true);
  const found = entries.find((e) => e.rule.id === options.id);
  if (!found) {
    throw new RuleValidationError({
      code: ERR_RULE_VALIDATION,
      field: "id",
      hint: `Add the rule first with 'perfgym rules add --id ${options.id} ...' or check 'perfgym rules list'.`,
      message: `Rule "${options.id}" is not defined in ${CONFIG_FILE_NAME} or extended presets.`,
    });
  }

  const fixtures = readExistingRuleFixtures(cwd, options.id);
  if (fixtures.length === 0) {
    throw new RuleValidationError({
      code: ERR_RULE_VALIDATION,
      field: "fixtures",
      hint: `Create bad/good fixtures in ${path.join(RULES_DIR_NAME, options.id)}/ or re-add with 'perfgym rules add'.`,
      message: `No test fixtures found in ${path.join(RULES_DIR_NAME, options.id)}/.`,
    });
  }

  const results: CorpusFixtureCheck[] = fixtures.map((f) => {
    const content = fs.readFileSync(f.absPath, "utf8");
    return evaluateFixture(found.rule, f.name, f.relPath, content, f.expectation);
  });

  const patternError = results.find((r) => r.reason === "pattern-error");
  if (patternError) {
    throw new RuleValidationError({
      code: ERR_RULE_VALIDATION,
      field: "pattern",
      hint: `Fix rule "${found.rule.id}": ${patternError.error ?? "parse failed"}.`,
      message: `Rule "${options.id}" failed to parse fixture ${patternError.fixture}: ${patternError.error ?? "invalid pattern"}.`,
    });
  }

  const failedFixtures = results.filter((r) => !r.passed).map((r) => r.fixture);
  return {
    id: options.id,
    passed: failedFixtures.length === 0,
    results,
    failedFixtures,
  };
}

export async function handleRulesTrial(
  options: RulesTrialOptions,
  executeLint: LintExecutorFn,
): Promise<RulesTrialOutcome> {
  const cwd = options.cwd ?? process.cwd();
  validateRuleIdOrThrow(options.id);
  const configPath = path.join(cwd, CONFIG_FILE_NAME);
  const config = loadConfig(cwd);

  const entries = resolveConfigRulesWithSource(config, configPath, true);
  const found = entries.find((e) => e.rule.id === options.id);
  if (!found) {
    throw new RuleValidationError({
      code: ERR_RULE_VALIDATION,
      field: "id",
      hint: `Run 'perfgym rules list' to inspect configured rules or add "${options.id}" first.`,
      message: `Rule "${options.id}" not found in config or presets.`,
    });
  }

  let corpusSummary: RulesTestOutcome | null = null;
  if (readExistingRuleFixtures(cwd, options.id).length > 0) {
    corpusSummary = handleRulesTest({ cwd, id: options.id });
  }

  const activeBaseRules = resolveConfigRules(config, configPath);
  const withoutRules = activeBaseRules.filter((r) => r.id !== options.id);
  const candidateWarnRule: AstRule = {
    ...found.rule,
    enabled: true,
    severity: "warning",
    action: "penalize",
  };
  const withRules = [...withoutRules, candidateWarnRule];

  const t0 = performance.now();
  const withoutOutcome = await executeLint({ cwd, files: options.files, rules: withoutRules });
  const withOutcome = await executeLint({ cwd, files: options.files, rules: withRules });
  const costMs = Math.max(1, Math.round(performance.now() - t0));

  const violationKey = (v: LintViolation): string => `${v.ruleId}:${v.file}:${v.line}`;
  const withoutKeys = new Set(withoutOutcome.violations.map(violationKey));

  const added = withOutcome.violations.filter((v) => !withoutKeys.has(violationKey(v)));
  const newViolations: RulesTrialViolation[] = added.map((v) => ({
    ruleId: v.ruleId,
    file: v.file,
    line: v.line,
    message: v.message,
    ...(v.fix !== undefined ? { fix: v.fix } : {}),
  }));
  const filesAffected = [...new Set(newViolations.map((v) => v.file))];

  let passed = withOutcome.scanErrors.length === 0;
  const typeAware = await runTrialTypeAware(cwd, found.rule, added);
  if (typeAware !== null && (typeAware.errors.length > 0 || (typeAware.checked > 0 && typeAware.matched === 0))) {
    passed = false;
  }
  const fixCheck = runTrialFixCheck(cwd, found.rule);
  if (fixCheck !== null && !fixCheck.passed) {
    passed = false;
  }

  const trialRelPath = path.join(TRIALS_DIR_REL, `${options.id}.json`);
  const outcome: RulesTrialOutcome = {
    id: options.id,
    passed,
    costMs,
    withoutCount: withoutOutcome.violations.length,
    withCount: withOutcome.violations.length,
    newViolations,
    filesAffected,
    trialPath: trialRelPath,
    corpusSummary,
    typeAware,
    fixCheck,
    nextCommand: `perfgym rules promote ${options.id} --to error`,
    undoCommand: `perfgym rules remove ${options.id} --yes`,
  };

  const trialAbsPath = path.join(cwd, trialRelPath);
  fs.mkdirSync(path.dirname(trialAbsPath), { recursive: true });
  fs.writeFileSync(trialAbsPath, `${JSON.stringify(outcome, null, 2)}\n`, "utf8");

  return outcome;
}

/**
 * Pre-promotion type-aware step (#138): re-locate the pattern matches that the
 * trial flagged and ask the TypeScript checker whether each one satisfies the
 * rule's `whenType` predicate. Never runs during a normal lint scan.
 */
async function runTrialTypeAware(
  cwd: string,
  rule: AstRule,
  added: readonly LintViolation[],
): Promise<RulesTrialTypeAware | null> {
  if (rule.whenType === undefined) return null;
  const linesByFile = new Map<string, Set<number>>();
  for (const violation of added) {
    if (violation.ruleId !== rule.id) continue;
    const lines = linesByFile.get(violation.file) ?? new Set<number>();
    lines.add(violation.line);
    linesByFile.set(violation.file, lines);
  }

  const candidates: WhenTypeCandidate[] = [];
  for (const [file, lines] of linesByFile) {
    let content: string;
    try {
      content = fs.readFileSync(path.resolve(cwd, file), "utf8");
    } catch {
      continue;
    }
    const language = rule.language ?? matcherLanguageForFixture(file);
    const result = parseAndMatchSpec(rule, content, language);
    if (result.error) continue;
    for (const match of result.matches) {
      if (!lines.has(match.line + 1)) continue;
      candidates.push({
        file: path.resolve(cwd, file),
        line: match.line,
        column: match.column,
        endLine: match.endLine,
        endColumn: match.endColumn,
      });
    }
  }

  try {
    const evaluation = await evaluateWhenType({
      root: cwd,
      predicate: rule.whenType,
      candidates,
    });
    const errors = [...evaluation.errors];
    if (evaluation.checked > 0 && evaluation.matched === 0) {
      errors.push(
        `whenType "${evaluation.predicate}" matched none of the ${evaluation.checked} pattern match(es).`,
      );
    }
    return {
      predicate: evaluation.predicate,
      checked: evaluation.checked,
      matched: evaluation.matched,
      costMs: evaluation.costMs,
      errors,
    };
  } catch (err) {
    return {
      predicate: rule.whenType,
      checked: candidates.length,
      matched: 0,
      costMs: 0,
      errors: [err instanceof Error ? err.message : String(err)],
    };
  }
}

/** Trial-time autofix proof (#138): a fix template must be safe on every bad fixture. */
function runTrialFixCheck(cwd: string, rule: AstRule): RulesTrialFixCheck | null {
  if (rule.fix === undefined || !isFixTemplate(rule.fix)) return null;
  const fixtures = readExistingRuleFixtures(cwd, rule.id).filter((f) => f.expectation === "catch");
  const failures: string[] = [];
  for (const fixture of fixtures) {
    const content = fs.readFileSync(fixture.absPath, "utf8");
    const language = matcherLanguageForFixture(fixture.name, rule.language);
    const safety = checkFixSafety(rule as AstRule & { fix: string }, content, language);
    if (!safety.passed) {
      failures.push(`${fixture.name}: ${describeFixSafety(safety)}`);
    }
  }
  return { checked: fixtures.length, passed: failures.length === 0, failures };
}

function describeFixSafety(safety: FixSafetyOutcome): string {
  switch (safety.reason) {
    case "error":
      return `fix template could not be applied${safety.firstApply.error ? ` (${safety.firstApply.error})` : ""}`;
    case "invalid-output":
      return `rewritten output does not parse${safety.detail ? ` (${safety.detail})` : ""}`;
    case "still-matches":
      return `re-lint still flags ${safety.reLintMatches === -1 ? "the rule (scan error)" : `${safety.reLintMatches} match(es)`}`;
    case "not-idempotent":
      return "second apply is not a no-op (fix is not idempotent)";
    default:
      return "fix is not safe";
  }
}

const PACK_RULES_REL = path.join("packages", "linter", "src", "defaults", "rules.yaml");
const PACK_FIXTURES_REL = path.join("packages", "linter", "tests", "fixtures");
const PACK_RULE_SECTION = "# --- Promoted project rules (perfgym rules promote --to pack) ---";

/** Walk up from `start` until a PerfGym checkout (the built-in pack) is found. */
export function findPerfgymCheckoutRoot(start: string): string | null {
  let dir = path.resolve(start);
  for (;;) {
    if (fs.existsSync(path.join(dir, PACK_RULES_REL))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function describeRuleFields(rule: AstRule): string[] {
  return [
    `id: ${rule.id}`,
    `message: ${rule.message}`,
    `severity: ${rule.severity}${rule.severityFloor !== undefined ? ` (floor ${rule.severityFloor})` : ""}`,
    `penalty: ${rule.penalty}`,
    `action: ${rule.action ?? "penalize"}`,
    ...(rule.tier !== undefined ? [`tier: ${rule.tier}`] : []),
    ...(rule.whenType !== undefined ? [`whenType: ${rule.whenType}`] : []),
    ...(rule.pattern !== undefined ? [`pattern: ${rule.pattern}`] : []),
    ...(rule.kind !== undefined ? [`kind: ${rule.kind}`] : []),
    ...(rule.inside !== undefined ? [`inside: ${[rule.inside].flat().join(", ")}`] : []),
    ...(rule.has !== undefined ? [`has: ${[rule.has].flat().join(", ")}`] : []),
    ...(rule.not !== undefined ? [`not: ${[rule.not].flat().join(", ")}`] : []),
    ...(rule.follows !== undefined ? [`follows: ${[rule.follows].flat().join(", ")}`] : []),
  ];
}

function sideBySide(
  leftLabel: string,
  left: readonly string[],
  rightLabel: string,
  right: readonly string[],
): string {
  const width = Math.max(leftLabel.length, ...left.map((l) => l.length)) + 2;
  const rows: string[] = [`${leftLabel.padEnd(width)}| ${rightLabel}`];
  rows.push(`${"-".repeat(width)}| ${"-".repeat(rightLabel.length)}`);
  const count = Math.max(left.length, right.length);
  for (let i = 0; i < count; i += 1) {
    rows.push(`${(left[i] ?? "").padEnd(width)}| ${right[i] ?? ""}`);
  }
  return rows.join("\n");
}

function appendRuleToPackYaml(packYaml: string, rule: AstRule): string {
  const block = stringifyYaml([buildRuleYamlNode(rule)])
    .trimEnd()
    .split("\n")
    .map((line) => `  ${line}`)
    .join("\n");
  const hasSection = packYaml.includes(PACK_RULE_SECTION);
  const thresholdsIndex = packYaml.search(/^thresholds:/m);
  const before = thresholdsIndex === -1 ? packYaml.trimEnd() : packYaml.slice(0, thresholdsIndex);
  // Do not stack a second blank line when the catalog already ends with one.
  const lead = before.endsWith("\n\n") || before.endsWith("\n") ? "" : "\n";
  const insertion = hasSection ? `${block}\n` : `${lead}  ${PACK_RULE_SECTION}\n${block}\n`;
  if (thresholdsIndex === -1) {
    return `${before}\n${insertion}`;
  }
  return `${before}${insertion}${packYaml.slice(thresholdsIndex)}`;
}

function renderPackTestStub(id: string): string {
  return `/**
 * Generated by \`perfgym rules promote --to pack\` for rule \`${id}\`.
 * Runs every fixture in this folder against the built-in preset rule.
 */
import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import * as path from "node:path";
import { loadDefaultRules, parseAndMatchSpec } from "../../../src/index.js";

const RULE_ID = "${id}";
const rule = loadDefaultRules().find((candidate) => candidate.id === RULE_ID);
const fixtureFiles = readdirSync(import.meta.dirname).filter((name) =>
  /^(bad|good|edge-flag|edge-clean)\\./.test(name),
);

describe(\`pack rule \\\`\${RULE_ID}\\\` fixtures\`, () => {
  it("is present in the built-in preset", () => {
    expect(rule).toBeDefined();
  });

  for (const name of fixtureFiles) {
    const expectation =
      name.startsWith("bad") || name.startsWith("edge-flag") ? "catch" : "clean";
    it(\`\${name} must \${expectation}\`, () => {
      const content = readFileSync(path.join(import.meta.dirname, name), "utf8");
      const language = rule?.language ?? "typescript";
      const result = parseAndMatchSpec(rule ?? {}, content, language);
      expect(result.error).toBeUndefined();
      expect(result.matches.length > 0).toBe(expectation === "catch");
    });
  }
});
`;
}

function handleRulesPromoteToPack(
  options: RulesPromoteOptions,
  cwd: string,
): RulesPromotePackOutcome {
  const checkoutRoot = findPerfgymCheckoutRoot(cwd);
  if (checkoutRoot === null) {
    throw new RuleValidationError({
      code: ERR_RULE_VALIDATION,
      field: "to",
      hint: "Run this inside the PerfGym repository, or use '--to error' to enforce the rule in this project.",
      message: `Not inside a PerfGym checkout: could not find ${PACK_RULES_REL.split(path.sep).join("/")} above ${cwd}.`,
    });
  }

  const configPath = path.join(cwd, CONFIG_FILE_NAME);
  const config = loadConfig(cwd);
  const entries = resolveConfigRulesWithSource(config, configPath, true);
  const found = entries.find((e) => e.rule.id === options.id);
  if (!found) {
    throw new RuleValidationError({
      code: ERR_RULE_VALIDATION,
      field: "id",
      hint: `Add "${options.id}" first or run 'perfgym rules list'.`,
      message: `Rule "${options.id}" not found in config or presets.`,
    });
  }
  const rule = found.rule;

  if (rule.enabled === false) {
    throw new RuleValidationError({
      code: ERR_RULE_VALIDATION,
      field: "id",
      hint: `Enable it first with 'perfgym rules override ${options.id} --enabled true --yes'.`,
      message: `Rule "${options.id}" is disabled; a disabled rule cannot join the built-in pack.`,
    });
  }

  if (rule.tier === "type-aware" && rule.whenType === undefined) {
    throw new RuleValidationError({
      code: ERR_RULE_VALIDATION,
      field: "to",
      hint: `Add the type predicate first: perfgym rules override ${options.id} --when-type "returns Promise" --yes. Or use '--to error' to enforce it in this project.`,
      message: `Type-aware rule "${options.id}" needs a whenType predicate before it can join the built-in pack.`,
    });
  }

  const packAbsPath = path.join(checkoutRoot, PACK_RULES_REL);
  const packYaml = fs.readFileSync(packAbsPath, "utf8");
  const packRule = loadDefaultRules().find((candidate) => candidate.id === options.id);
  if (packRule) {
    throw new RuleValidationError({
      code: ERR_RULE_VALIDATION,
      field: "id",
      hint: "Use '--to error' to tune it for this project, or pick a new id.",
      message: [
        `Rule "${options.id}" already exists in the built-in pack. Refusing to duplicate it.`,
        "",
        sideBySide(
          "project",
          describeRuleFields(rule),
          "pack",
          describeRuleFields(packRule),
        ),
      ].join("\n"),
    });
  }

  const sourceFixturesAbs = path.join(cwd, RULES_DIR_NAME, options.id);
  if (!fs.existsSync(sourceFixturesAbs) || !fs.statSync(sourceFixturesAbs).isDirectory()) {
    throw new RuleValidationError({
      code: ERR_RULE_VALIDATION,
      field: "fixtures",
      hint: `Create fixtures first with 'perfgym rules add --id ${options.id} ...' or place them in ${path.join(RULES_DIR_NAME, options.id)}/.`,
      message: `No fixtures found for "${options.id}" in ${path.join(RULES_DIR_NAME, options.id)}/.`,
    });
  }
  const fixtureNames = fs
    .readdirSync(sourceFixturesAbs)
    .filter((name) => fs.statSync(path.join(sourceFixturesAbs, name)).isFile())
    .sort();
  if (fixtureNames.length === 0) {
    throw new RuleValidationError({
      code: ERR_RULE_VALIDATION,
      field: "fixtures",
      hint: `Add at least one bad/good fixture in ${path.join(RULES_DIR_NAME, options.id)}/.`,
      message: `Fixture folder for "${options.id}" is empty.`,
    });
  }

  const targetFixturesAbs = path.join(checkoutRoot, PACK_FIXTURES_REL, options.id);
  if (fs.existsSync(targetFixturesAbs)) {
    throw new RuleValidationError({
      code: ERR_RULE_VALIDATION,
      field: "fixtures",
      hint: `Remove or rename ${path.relative(checkoutRoot, targetFixturesAbs)} before promoting.`,
      message: `Pack fixture folder already exists: ${path.relative(checkoutRoot, targetFixturesAbs)}.`,
    });
  }

  const nextPackYaml = appendRuleToPackYaml(packYaml, rule);
  // Validate the whole catalog (schema + duplicate ids) before touching disk.
  const parsedPack = parseRules(nextPackYaml);
  if (!parsedPack.some((candidate) => candidate.id === options.id)) {
    throw new RuleValidationError({
      code: ERR_RULE_VALIDATION,
      field: "to",
      hint: "Report this as a bug: the pack append did not produce a readable rule.",
      message: `Appending "${options.id}" to the pack did not round-trip.`,
    });
  }

  const filesToMove: PackFixtureMove[] = fixtureNames.map((name) => ({
    from: path.join(RULES_DIR_NAME, options.id, name),
    to: path.join(PACK_FIXTURES_REL, options.id, name),
  }));
  const testStubRel = path.join(PACK_FIXTURES_REL, options.id, "rule.test.ts");
  const configDiff = generateUnifiedDiff(packYaml, nextPackYaml, {
    fromLabel: `a/${PACK_RULES_REL.split(path.sep).join("/")}`,
    toLabel: `b/${PACK_RULES_REL.split(path.sep).join("/")}`,
  });

  const bump = {
    level: "minor" as const,
    reason:
      "new pack rule -> minor (message-only changes -> patch; pattern/severity changes -> major)",
  };
  const nextSteps = [
    `1. Review the diff: git -C ${checkoutRoot} diff -- ${PACK_RULES_REL.split(path.sep).join("/")} ${PACK_FIXTURES_REL.split(path.sep).join("/")}`,
    `2. Run the pack tests: pnpm --dir ${checkoutRoot} test`,
    "3. Bump the version by hand in package.json (minor for this new rule).",
    `4. Commit: git -C ${checkoutRoot} add packages/linter/src/defaults/rules.yaml packages/linter/tests/fixtures/${options.id} && git -C ${checkoutRoot} commit -m "feat(rules): promote ${options.id} to the built-in pack"`,
    "5. Open a PR for review.",
  ];
  const undoCommand = `git -C ${checkoutRoot} checkout -- ${PACK_RULES_REL.split(path.sep).join("/")} ${PACK_FIXTURES_REL.split(path.sep).join("/")}/${options.id} ${path.join(RULES_DIR_NAME, options.id).split(path.sep).join("/")}`;

  const applyWrite = options.yes === true && options.dryRun !== true;
  if (!applyWrite) {
    return {
      status: "preview",
      dryRun: true,
      id: options.id,
      to: "pack",
      checkoutRoot,
      packRulePath: PACK_RULES_REL.split(path.sep).join("/"),
      fixturesSource: path.join(RULES_DIR_NAME, options.id).split(path.sep).join("/"),
      fixturesTarget: path.join(PACK_FIXTURES_REL, options.id).split(path.sep).join("/"),
      configDiff,
      filesToMove,
      testStubPath: testStubRel.split(path.sep).join("/"),
      bump,
      nextSteps,
      message: `Preview: would promote "${options.id}" into the built-in pack (nothing written).`,
      undoCommand,
    };
  }

  fs.writeFileSync(packAbsPath, nextPackYaml, "utf8");
  fs.mkdirSync(targetFixturesAbs, { recursive: true });
  for (const name of fixtureNames) {
    fs.copyFileSync(path.join(sourceFixturesAbs, name), path.join(targetFixturesAbs, name));
  }
  fs.rmSync(sourceFixturesAbs, { recursive: true, force: true });
  fs.writeFileSync(path.join(checkoutRoot, testStubRel), renderPackTestStub(options.id), "utf8");

  return {
    status: "promoted",
    dryRun: false,
    id: options.id,
    to: "pack",
    checkoutRoot,
    packRulePath: PACK_RULES_REL.split(path.sep).join("/"),
    fixturesSource: path.join(RULES_DIR_NAME, options.id).split(path.sep).join("/"),
    fixturesTarget: path.join(PACK_FIXTURES_REL, options.id).split(path.sep).join("/"),
    configDiff,
    filesToMove,
    testStubPath: testStubRel.split(path.sep).join("/"),
    bump,
    nextSteps,
    message: `Promoted "${options.id}" into the built-in pack (${PACK_RULES_REL.split(path.sep).join("/")}). Nothing was committed and package.json was not bumped.`,
    undoCommand,
  };
}

export function handleRulesPromote(options: RulesPromoteOptions): RulesPromoteOutcome {
  const cwd = options.cwd ?? process.cwd();
  validateDryRunAndYes(options.dryRun, options.yes);
  validateRuleIdOrThrow(options.id);

  if (options.to === "pack") {
    return handleRulesPromoteToPack(options, cwd);
  }

  if (options.to !== "error") {
    throw new RuleValidationError({
      code: ERR_RULE_VALIDATION,
      field: "to",
      hint: "Pass '--to error' to promote this rule to error severity.",
      message: `Unsupported promotion target "${options.to}": expected "error".`,
    });
  }

  const configPath = path.join(cwd, CONFIG_FILE_NAME);
  const config = loadConfig(cwd);
  const entries = resolveConfigRulesWithSource(config, configPath, true);
  const found = entries.find((e) => e.rule.id === options.id);
  if (!found) {
    throw new RuleValidationError({
      code: ERR_RULE_VALIDATION,
      field: "id",
      hint: `Add "${options.id}" first or run 'perfgym rules list'.`,
      message: `Rule "${options.id}" not found in config or presets.`,
    });
  }

  const previousSeverity = found.rule.severity;
  const originalYaml = fs.readFileSync(configPath, "utf8");
  const { yaml: nextYaml } = setRuleSeverityInYamlText(originalYaml, options.id, "error");
  assertYamlValidates(nextYaml, configPath);

  const undoCommand = `perfgym rules remove ${options.id} --yes`;
  if (options.dryRun === true) {
    return {
      status: "preview",
      dryRun: true,
      id: options.id,
      to: "error",
      previousSeverity,
      newSeverity: "error",
      configPath: CONFIG_FILE_NAME,
      message: `Preview: would promote "${options.id}" from ${previousSeverity} to error in ${CONFIG_FILE_NAME}.`,
      undoCommand,
    };
  }

  fs.writeFileSync(configPath, nextYaml, "utf8");
  return {
    status: "promoted",
    dryRun: false,
    id: options.id,
    to: "error",
    previousSeverity,
    newSeverity: "error",
    configPath: CONFIG_FILE_NAME,
    message: `Promoted "${options.id}" to error in ${CONFIG_FILE_NAME}.`,
    undoCommand,
  };
}

export function handleRulesOverride(options: RulesOverrideOptions): RulesOverrideOutcome {
  const cwd = options.cwd ?? process.cwd();
  validateDryRunAndYes(options.dryRun, options.yes);
  validateRuleIdOrThrow(options.id);

  const patch: Record<string, unknown> = {};
  if (options.severity !== undefined) patch.severity = options.severity;
  if (options.severityFloor !== undefined) patch.severity_floor = options.severityFloor;
  if (options.penalty !== undefined) patch.penalty = options.penalty;
  if (options.action !== undefined) patch.action = options.action;
  if (options.message !== undefined) patch.message = options.message;
  if (options.fix !== undefined) patch.fix = options.fix;
  if (options.enabled !== undefined) patch.enabled = options.enabled;
  if (options.tier !== undefined) patch.tier = options.tier;
  if (options.whenType !== undefined) patch.when_type = options.whenType;
  if (options.pattern !== undefined) patch.pattern = options.pattern;
  if (options.kind !== undefined) patch.kind = options.kind;
  if (options.inside !== undefined) patch.inside = options.inside;
  if (options.has !== undefined) patch.has = options.has;
  if (options.not !== undefined) patch.not = options.not;
  if (options.follows !== undefined) patch.follows = options.follows;

  if (Object.keys(patch).length === 0) {
    throw new RuleValidationError({
      code: ERR_RULE_VALIDATION,
      field: "override",
      hint: "Pass at least one field, e.g. --penalty 10 or --severity warning.",
      message: "Nothing to override: no override fields were provided.",
    });
  }

  const configPath = path.join(cwd, CONFIG_FILE_NAME);
  const config = loadConfig(cwd);
  const entries = resolveConfigRulesWithSource(config, configPath, true);
  const found = entries.find((e) => e.rule.id === options.id);
  if (!found) {
    throw new RuleValidationError({
      code: ERR_RULE_VALIDATION,
      field: "id",
      hint: `Run 'perfgym rules list' to see available rule ids.`,
      message: `Rule "${options.id}" not found in config or presets.`,
    });
  }

  const originalYaml = fs.readFileSync(configPath, "utf8");
  const { yaml: nextYaml, created } = upsertRuleOverrideInYamlText(originalYaml, options.id, patch);
  const nextEntries = resolveUpdatedYaml(nextYaml, configPath);
  const effective = nextEntries.find((e) => e.rule.id === options.id);
  if (!effective) {
    throw new RuleValidationError({
      code: ERR_RULE_VALIDATION,
      field: "id",
      hint: "The override disabled the rule; re-enable it with --enabled true.",
      message: `Rule "${options.id}" is not active after the override.`,
    });
  }

  const configDiff = generateUnifiedDiff(originalYaml, nextYaml, {
    fromLabel: `a/${CONFIG_FILE_NAME}`,
    toLabel: `b/${CONFIG_FILE_NAME}`,
  });
  const changedKeys = Object.keys(patch);
  const undoCommand = `git checkout -- ${CONFIG_FILE_NAME}`;
  const action = created ? "add override for" : "update override of";

  if (options.yes !== true || options.dryRun === true) {
    return {
      status: "preview",
      dryRun: true,
      id: options.id,
      created,
      changedKeys,
      previousRule: toRuleListEntry(found),
      effectiveRule: toRuleListEntry(effective),
      configPath: CONFIG_FILE_NAME,
      configDiff,
      message: `Preview: would ${action} "${options.id}" (${changedKeys.join(", ")}) in ${CONFIG_FILE_NAME}.`,
      undoCommand,
    };
  }

  fs.writeFileSync(configPath, nextYaml, "utf8");
  return {
    status: "updated",
    dryRun: false,
    id: options.id,
    created,
    changedKeys,
    previousRule: toRuleListEntry(found),
    effectiveRule: toRuleListEntry(effective),
    configPath: CONFIG_FILE_NAME,
    configDiff,
    message: `Updated "${options.id}" via a per-id override (${changedKeys.join(", ")}) in ${CONFIG_FILE_NAME}.`,
    undoCommand,
  };
}

export function handleRulesRemove(options: RulesRemoveOptions): RulesRemoveOutcome {
  const cwd = options.cwd ?? process.cwd();
  validateDryRunAndYes(options.dryRun, options.yes);
  validateRuleIdOrThrow(options.id);

  const configPath = path.join(cwd, CONFIG_FILE_NAME);
  const config = loadConfig(cwd);
  const hasLocalEntry = (config.rules ?? []).some((r) => r.id === options.id);

  const ruleDirAbs = path.join(cwd, RULES_DIR_NAME, options.id);
  const trialFileAbs = path.join(cwd, TRIALS_DIR_REL, `${options.id}.json`);
  const filesToDelete: string[] = [];

  if (fs.existsSync(ruleDirAbs)) {
    for (const entry of fs.readdirSync(ruleDirAbs).sort()) {
      filesToDelete.push(path.join(RULES_DIR_NAME, options.id, entry));
    }
  }
  if (fs.existsSync(trialFileAbs)) {
    filesToDelete.push(path.join(TRIALS_DIR_REL, `${options.id}.json`));
  }

  if (!hasLocalEntry && filesToDelete.length === 0) {
    const entries = resolveConfigRulesWithSource(config, configPath, true);
    const inPreset = entries.some((e) => e.rule.id === options.id);
    throw new RuleValidationError({
      code: ERR_RULE_VALIDATION,
      field: "id",
      hint: inPreset
        ? `"${options.id}" comes from an inherited preset; override with 'enabled: false' in ${CONFIG_FILE_NAME} instead of removing.`
        : `Run 'perfgym rules list' to see available rule ids.`,
      message: inPreset
        ? `Rule "${options.id}" is provided by a preset and has no local config entry or fixtures to remove.`
        : `Local rule "${options.id}" not found in ${CONFIG_FILE_NAME}.`,
    });
  }

  const undoCommand = `git checkout -- ${CONFIG_FILE_NAME} ${RULES_DIR_NAME}/${options.id}`;
  const applyWrite = options.yes === true && options.dryRun !== true;
  if (!applyWrite) {
    return {
      status: "preview",
      dryRun: true,
      id: options.id,
      removedFromConfig: hasLocalEntry,
      filesToDelete,
      deletedFiles: [],
      message: `Preview: would remove "${options.id}" from ${CONFIG_FILE_NAME} and delete ${filesToDelete.length} file(s).`,
      undoCommand,
    };
  }

  if (hasLocalEntry) {
    const originalYaml = fs.readFileSync(configPath, "utf8");
    const { yaml: nextYaml } = removeRuleFromYamlText(originalYaml, options.id);
    assertYamlValidates(nextYaml, configPath);
    fs.writeFileSync(configPath, nextYaml, "utf8");
  }

  const deletedFiles: string[] = [];
  if (fs.existsSync(ruleDirAbs)) {
    fs.rmSync(ruleDirAbs, { recursive: true, force: true });
    for (const rel of filesToDelete.filter((f) => f.startsWith(RULES_DIR_NAME))) {
      deletedFiles.push(rel);
    }
  }
  if (fs.existsSync(trialFileAbs)) {
    fs.rmSync(trialFileAbs, { force: true });
    deletedFiles.push(path.join(TRIALS_DIR_REL, `${options.id}.json`));
  }

  return {
    status: "removed",
    dryRun: false,
    id: options.id,
    removedFromConfig: hasLocalEntry,
    filesToDelete,
    deletedFiles,
    message: `Removed "${options.id}" from ${CONFIG_FILE_NAME} and cleaned ${deletedFiles.length} artifact(s).`,
    undoCommand,
  };
}

// --- Autofix application (#138) ---------------------------------------------

export interface RulesFixOptions {
  cwd?: string;
  id: string;
  files?: string[];
  /** Write the rewrite. Without it the command only previews diffs. */
  apply?: boolean;
}

export interface RulesFixFileOutcome {
  readonly file: string;
  readonly status: "clean" | "fixed" | "rejected" | "error";
  readonly applied: number;
  readonly reason?: string;
  readonly diff?: string;
  /** True when a failed write was undone and the original content restored. */
  readonly rolledBack?: boolean;
}

export interface RulesFixOutcome {
  readonly id: string;
  readonly dryRun: boolean;
  readonly files: readonly RulesFixFileOutcome[];
  readonly fixedFiles: readonly string[];
  readonly rejectedFiles: readonly string[];
  readonly message: string;
  readonly undoCommand: string;
}

function discoverFilesByPatterns(root: string, patterns: readonly string[]): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name === ".git" || entry.name === ".perfgym") continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        const rel = path.relative(root, full).replace(/\\/g, "/");
        if (patterns.some((pattern) => matchesGlob(pattern, rel))) out.push(rel);
      }
    }
  };
  walk(root);
  return out.sort();
}

/**
 * Apply a rule's `fix` template behind an explicit flag. Each file goes through
 * the safety loop first (apply -> re-lint clean -> second apply no-op); a file
 * that fails it is reported and left byte-identical. A write that fails is
 * rolled back to the original content.
 */
export function handleRulesFix(options: RulesFixOptions): RulesFixOutcome {
  const cwd = options.cwd ?? process.cwd();
  validateRuleIdOrThrow(options.id);
  const configPath = path.join(cwd, CONFIG_FILE_NAME);
  const config = loadConfig(cwd);
  const entries = resolveConfigRulesWithSource(config, configPath, true);
  const found = entries.find((entry) => entry.rule.id === options.id);
  if (!found) {
    throw new RuleValidationError({
      code: ERR_RULE_VALIDATION,
      field: "id",
      hint: `Add "${options.id}" first or run 'perfgym rules list'.`,
      message: `Rule "${options.id}" not found in config or presets.`,
    });
  }
  const rule = found.rule;
  if (rule.fix === undefined || !isFixTemplate(rule.fix)) {
    throw new RuleValidationError({
      code: ERR_RULE_VALIDATION,
      field: "fix",
      hint: 'Give the rule a rewrite template with metavariables, e.g. --fix "Promise.all($ARR)".',
      message:
        rule.fix === undefined
          ? `Rule "${options.id}" has no fix template to apply.`
          : `Rule "${options.id}" fix is a display hint, not a rewrite template.`,
    });
  }

  const files =
    options.files !== undefined && options.files.length > 0
      ? options.files
      : discoverFilesByPatterns(cwd, config.target.files);

  const results: RulesFixFileOutcome[] = [];
  for (const file of files) {
    const abs = path.resolve(cwd, file);
    assertWithinProjectRoot(cwd, abs, file);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
      results.push({ file, status: "error", applied: 0, reason: "file not found" });
      continue;
    }
    const original = fs.readFileSync(abs, "utf8");
    const language = matcherLanguageForFixture(file, rule.language);
    const safety = checkFixSafety(rule as AstRule & { fix: string }, original, language);

    if (!safety.passed) {
      results.push({
        file,
        status: "rejected",
        applied: safety.firstApply.applied,
        reason: describeFixSafety(safety),
      });
      continue;
    }
    if (safety.firstApply.applied === 0) {
      results.push({ file, status: "clean", applied: 0 });
      continue;
    }

    const diff = generateUnifiedDiff(original, safety.firstApply.output, {
      fromLabel: `a/${file}`,
      toLabel: `b/${file}`,
    });
    if (options.apply !== true) {
      results.push({ file, status: "fixed", applied: safety.firstApply.applied, diff });
      continue;
    }

    try {
      fs.writeFileSync(abs, safety.firstApply.output, "utf8");
      if (fs.readFileSync(abs, "utf8") !== safety.firstApply.output) {
        throw new Error("written content did not read back");
      }
      results.push({ file, status: "fixed", applied: safety.firstApply.applied, diff });
    } catch (err) {
      let rolledBack: boolean;
      try {
        fs.writeFileSync(abs, original, "utf8");
        rolledBack = fs.readFileSync(abs, "utf8") === original;
      } catch {
        rolledBack = false;
      }
      results.push({
        file,
        status: "error",
        applied: 0,
        reason: err instanceof Error ? err.message : String(err),
        rolledBack,
      });
    }
  }

  const fixedFiles = results.filter((r) => r.status === "fixed").map((r) => r.file);
  const rejectedFiles = results
    .filter((r) => r.status === "rejected" || r.status === "error")
    .map((r) => r.file);
  const totalApplied = results
    .filter((r) => r.status === "fixed")
    .reduce((sum, r) => sum + r.applied, 0);
  const dryRun = options.apply !== true;

  const message = dryRun
    ? `Preview: would rewrite ${totalApplied} match(es) in ${fixedFiles.length} file(s). Nothing written.`
    : `Rewrote ${totalApplied} match(es) in ${fixedFiles.length} file(s).${
        rejectedFiles.length > 0 ? ` Left ${rejectedFiles.length} file(s) unchanged.` : ""
      }`;

  return {
    id: options.id,
    dryRun,
    files: results,
    fixedFiles,
    rejectedFiles,
    message,
    undoCommand: `git checkout -- ${fixedFiles.join(" ") || "<files>"}`,
  };
}
