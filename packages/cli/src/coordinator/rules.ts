/**
 * Shared rule-authoring & discovery logic (Ticket #136, plus read-only discovery #134/#135).
 * Lives alongside `McpServerCoordinator` so CLI and MCP stay behaviorally identical.
 * Rule commands never commit and never acquire the sandbox lock.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { parse as parseYaml, parseDocument } from "yaml";
import {
  ConfigError,
  ERR_CONFIG,
  ERR_FILE_NOT_FOUND,
  ERR_RULE_EXISTS,
  ERR_RULE_VALIDATION,
  FileNotFoundError,
  RuleExistsError,
  RuleValidationError,
  type LintViolation,
  type PerfGymConfig,
} from "../../../core/src/index.js";
import {
  BUILTIN_PRESETS,
  parseAndMatch,
  type AstRule,
  type ResolvedRuleEntry,
  type RuleSeverity,
  type RuleSource,
  type RuleTier,
} from "../../../linter/src/index.js";
import {
  CONFIG_FILE_NAME,
  loadConfig,
  resolveConfigRules,
  resolveConfigRulesWithSource,
} from "../engine.js";
import type { LintHandlerOptions, LintOutcome } from "./handlers.js";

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
  readonly penalty: number;
  readonly action: "disqualify" | "penalize";
  readonly language?: string;
  readonly pattern: string;
  readonly message: string;
  readonly fix?: string;
  readonly tier?: RuleTier;
  readonly provisional?: boolean;
  readonly inside?: string | string[];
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
  pattern: string;
  message: string;
  severity?: RuleSeverity;
  penalty?: number;
  action?: "disqualify" | "penalize";
  language?: string;
  inside?: string | string[];
  fix?: string;
  tier?: RuleTier;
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

export interface RulesPromoteOutcome {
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

export interface RulesRemoveOptions {
  cwd?: string;
  id: string;
  dryRun?: boolean;
  yes?: boolean;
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
    penalty: rule.penalty,
    action: rule.action ?? "penalize",
    ...(rule.language !== undefined ? { language: rule.language } : {}),
    pattern: rule.pattern,
    message: rule.message,
    ...(rule.fix !== undefined ? { fix: rule.fix } : {}),
    ...(rule.tier !== undefined ? { tier: rule.tier } : {}),
    ...(rule.provisional !== undefined ? { provisional: rule.provisional } : {}),
    ...(rule.inside !== undefined ? { inside: rule.inside } : {}),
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
  rule: Pick<AstRule, "pattern" | "language" | "inside">,
  fixtureName: string,
  fixturePath: string,
  content: string,
  expectation: "catch" | "clean",
): CorpusFixtureCheck {
  const lang = matcherLanguageForFixture(fixtureName, rule.language);
  const res = parseAndMatch(rule.pattern, content, lang, rule.inside);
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
    pattern: rule.pattern,
    ...(rule.language !== undefined ? { language: rule.language } : {}),
    ...(rule.inside !== undefined ? { inside: rule.inside } : {}),
    ...(rule.fix !== undefined ? { fix: rule.fix } : {}),
    ...(rule.tier !== undefined ? { tier: rule.tier } : {}),
    ...(rule.provisional !== undefined ? { provisional: rule.provisional } : {}),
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

function assertYamlValidates(yamlText: string, configPath: string): void {
  const parsed = parseYaml(yamlText) as PerfGymConfig | null;
  if (!parsed || typeof parsed !== "object") {
    throw new ConfigError({
      code: ERR_CONFIG,
      configPath,
      reason: "invalid",
      message: `Updated ${configPath} is not a valid YAML mapping.`,
    });
  }
  resolveConfigRules(parsed, configPath);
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
    const haystack = `${view.id} ${view.message} ${view.pattern} ${view.fix ?? ""}`.toLowerCase();
    let score = 0;
    for (const token of tokens) {
      if (view.id.toLowerCase().includes(token)) score += 3;
      else if (haystack.includes(token)) score += 1;
    }

    let matchesExample = false;
    let exampleLines: number[] = [];
    if (exampleContent !== undefined) {
      const matchRes = parseAndMatch(
        view.pattern,
        exampleContent,
        view.language ?? fallbackLang,
        view.inside,
      );
      if (!matchRes.error && matchRes.matches.length > 0) {
        matchesExample = true;
        exampleLines = matchRes.matches.map((m) => m.line + 1);
        score += 100;
      }
    }

    if (score > 0 || matchesExample) {
      scored.push({
        ...view,
        score,
        matchesExample,
        exampleLines,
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

  if (!options.pattern || options.pattern.trim().length === 0) {
    throw new RuleValidationError({
      code: ERR_RULE_VALIDATION,
      field: "pattern",
      hint: "Provide a non-empty ast-grep pattern, e.g. --pattern 'eval($$$)'.",
      message: "Rule pattern must not be empty.",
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
    pattern: options.pattern.trim(),
    ...(language ? { language } : {}),
    ...(options.inside !== undefined ? { inside: options.inside } : {}),
    ...(options.fix !== undefined && options.fix.trim().length > 0
      ? { fix: options.fix.trim() }
      : {}),
    tier,
    ...(provisional ? { provisional: true } : {}),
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
      hint: `Fix the ast-grep pattern syntax: ${patternErrorCheck.error ?? "parse failed"}.`,
      message: `Pattern "${candidateRule.pattern}" failed to parse: ${patternErrorCheck.error ?? "invalid pattern"}.`,
    });
  }

  const failedFixtures = checks.filter((c) => !c.passed).map((c) => c.fixture);
  const passed = failedFixtures.length === 0;

  const originalYaml = fs.readFileSync(configPath, "utf8");
  const nextYaml = appendRuleToYamlText(originalYaml, candidateRule);
  assertYamlValidates(nextYaml, configPath);

  const snippetPreview = nextYaml.trimEnd().split("\n").slice(-10).join("\n");
  const configDiff = `+ # Added under rules: in ${CONFIG_FILE_NAME}\n${snippetPreview}`;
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
      hint: `Fix pattern "${found.rule.pattern}": ${patternError.error ?? "parse failed"}.`,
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

  const trialRelPath = path.join(TRIALS_DIR_REL, `${options.id}.json`);
  const outcome: RulesTrialOutcome = {
    id: options.id,
    passed: withOutcome.scanErrors.length === 0,
    costMs,
    withoutCount: withoutOutcome.violations.length,
    withCount: withOutcome.violations.length,
    newViolations,
    filesAffected,
    trialPath: trialRelPath,
    corpusSummary,
    nextCommand: `perfgym rules promote ${options.id} --to error`,
    undoCommand: `perfgym rules remove ${options.id} --yes`,
  };

  const trialAbsPath = path.join(cwd, trialRelPath);
  fs.mkdirSync(path.dirname(trialAbsPath), { recursive: true });
  fs.writeFileSync(trialAbsPath, `${JSON.stringify(outcome, null, 2)}\n`, "utf8");

  return outcome;
}

export function handleRulesPromote(options: RulesPromoteOptions): RulesPromoteOutcome {
  const cwd = options.cwd ?? process.cwd();
  validateDryRunAndYes(options.dryRun, options.yes);
  validateRuleIdOrThrow(options.id);

  if (options.to === "pack") {
    throw new RuleValidationError({
      code: ERR_RULE_VALIDATION,
      field: "to",
      hint: "Use '--to error' in v0 to enforce this rule in .perfgym.yaml; '--to pack' graduation ships in v1 (#137).",
      message:
        'Promoting to a shared pack ("--to pack") is not yet available in v0 (pending v1 structural/type-aware graduation).',
    });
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
