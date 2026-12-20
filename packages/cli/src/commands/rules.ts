/**
 * CLI handlers for `perfgym rules <list|search|show|add|test|trial|promote|remove>`.
 * Delegates all domain logic to shared `coordinator/rules.ts` helpers.
 */

import * as path from "node:path";
import * as fs from "node:fs";
import * as readline from "node:readline/promises";
import { stdin as defaultInput, stdout as defaultOutput } from "node:process";
import {
  ERR_RULE_VALIDATION,
  RuleValidationError,
  createDriver,
  type OutputFormat,
} from "../../../core/src/index.js";
import type { RuleSeverity, RuleTier } from "../../../linter/src/index.js";
import { McpServerCoordinator } from "../coordinator/index.js";
import {
  generalizeSnippet,
  handleRulesAdd,
  handleRulesFix,
  handleRulesList,
  handleRulesOverride,
  handleRulesPromote,
  handleRulesRemove,
  handleRulesSearch,
  handleRulesShow,
  handleRulesTest,
  resolveSnippetInput,
  type CorpusFixtureCheck,
  type RulesAddOutcome,
  type RulesFixOutcome,
  type RulesListOutcome,
  type RulesOverrideOutcome,
  type RulesPromoteOutcome,
  type RulesRemoveOutcome,
  type RulesSearchOutcome,
  type RulesShowOutcome,
  type RulesTestOutcome,
  type RulesTrialOutcome,
} from "../coordinator/rules.js";
import { CONFIG_FILE_NAME, loadConfig } from "../engine.js";
import type { LifecycleCommandResult } from "./lifecycle.js";

function resolveRoot(cwd?: string): string {
  return path.resolve(cwd ?? process.cwd());
}

interface DraftedPattern {
  pattern: string;
  explanation: string;
}

type DraftDriverFn = (request: {
  bad: string;
  good?: string;
  language?: string;
}) => Promise<{ pattern: string; explanation: string; error?: string }>;

export interface DraftPatternDeps {
  /** Test seam: inject a driver factory instead of the registered one. */
  createDriverFn?: (
    name: string,
    options?: Parameters<typeof createDriver>[1],
  ) => ReturnType<typeof createDriver>;
}

/**
 * Optional `--generate` step (#138): draft one ast-grep pattern from pasted
 * bad/good examples through the existing AI-SDK driver. Only runs when the flag
 * is explicit; the deterministic add flow never touches an LLM.
 */
export async function draftPatternForAdd(
  cwd: string,
  options: { bad: string; good?: string; language?: string; provider?: string; model?: string },
  deps: DraftPatternDeps = {},
): Promise<DraftedPattern> {
  const configPath = path.join(cwd, CONFIG_FILE_NAME);
  const config = fs.existsSync(configPath) ? loadConfig(cwd) : undefined;
  const llm = config?.llm;
  const driverName = llm?.driver ?? "api";
  const create = deps.createDriverFn ?? createDriver;
  const driver = create(driverName, {
    provider: options.provider ?? llm?.provider ?? "openai",
    ...(options.model ?? llm?.model ? { model: options.model ?? llm?.model } : {}),
    ...(llm?.baseUrl ? { baseUrl: llm.baseUrl } : {}),
    ...(llm?.timeoutMs ? { timeoutMs: llm.timeoutMs } : {}),
    ...(llm?.pricing ? { pricing: llm.pricing } : {}),
    ...(llm?.apiKeyEnv ? { apiKey: process.env[llm.apiKeyEnv] } : {}),
  });
  const draft = (driver as { draftRulePattern?: DraftDriverFn }).draftRulePattern;
  if (typeof draft !== "function") {
    throw new RuleValidationError({
      code: ERR_RULE_VALIDATION,
      field: "generate",
      hint: "Set llm.driver to 'api' in .perfgym.yaml (the CLI driver cannot draft patterns).",
      message: `--generate needs the api LLM driver, got "${driverName}".`,
    });
  }

  const bad = resolveSnippetInput(cwd, options.bad);
  const good = options.good !== undefined ? resolveSnippetInput(cwd, options.good) : undefined;
  const language = options.language ?? config?.target.language;
  const result = await draft.call(driver, {
    bad,
    ...(good !== undefined ? { good } : {}),
    ...(language !== undefined ? { language } : {}),
  });
  if (result.error !== undefined || result.pattern.length === 0) {
    throw new RuleValidationError({
      code: ERR_RULE_VALIDATION,
      field: "generate",
      hint: "Check the LLM provider/model/API key, or pass --pattern by hand.",
      message: `LLM pattern drafting failed: ${result.error ?? "empty pattern"}.`,
    });
  }
  return { pattern: result.pattern, explanation: result.explanation };
}

function renderCorpusLines(checks: readonly CorpusFixtureCheck[]): string[] {
  return checks.map((c) => {
    if (c.passed) {
      const detail =
        c.expectation === "catch"
          ? `caught (${c.matchCount} match${c.matchCount === 1 ? "" : "es"} on line ${c.lines.join(", ")})`
          : "clean (0 matches)";
      return `- ${c.fixture}: PASS — ${detail}`;
    }
    const detail =
      c.reason === "good-flagged"
        ? `FAIL — clean example matched (${c.matchCount} match${c.matchCount === 1 ? "" : "es"} on line ${c.lines.join(", ")})`
        : c.reason === "bad-not-caught"
          ? "FAIL — bad example had 0 matches"
          : `FAIL — ${c.error ?? "pattern error"}`;
    return `- ${c.fixture} (${c.path}): ${detail}`;
  });
}

export function formatRulesListMarkdown(outcome: RulesListOutcome): string {
  if (outcome.rules.length === 0) {
    return "No rules configured.";
  }
  const lines = [
    `Rules (${outcome.total})${outcome.initialized ? "" : " [pre-init preset preview]"}`,
    "",
    "| id | source | severity | penalty | message |",
    "| --- | --- | --- | --- | --- |",
    ...outcome.rules.map(
      (r) =>
        `| \`${r.id}\` | ${r.source}${r.preset ? ` (${r.preset})` : ""} | ${r.severity} | ${r.penalty} | ${r.message} |`,
    ),
  ];
  return lines.join("\n");
}

export function formatRulesSearchMarkdown(outcome: RulesSearchOutcome): string {
  if (outcome.matches.length === 0) {
    return `No existing rules matched${outcome.query ? ` "${outcome.query}"` : ""}.`;
  }
  const lines = [`Search results (${outcome.total})`, ""];
  for (const m of outcome.matches) {
    const badge = m.matchesExample
      ? ` [CATCHES EXAMPLE line ${m.exampleLines.join(", ")}]`
      : "";
    const near =
      m.nearDuplicate && !m.matchesExample ? ` [NEAR-DUPLICATE ${Math.round(m.similarity * 100)}%]` : "";
    lines.push(
      `- \`${m.id}\`${badge}${near} (${m.source}, ${m.severity}, penalty ${m.penalty}): ${m.message}`,
      `  matcher: \`${describeMatcher(m)}\``,
    );
  }
  return lines.join("\n");
}

function describeMatcher(rule: {
  pattern?: string;
  kind?: string;
  inside?: string | string[];
  has?: string | string[];
  not?: string | string[];
  follows?: string | string[];
  whenType?: string;
}): string {
  const parts: string[] = [];
  if (rule.pattern !== undefined) parts.push(`pattern: ${rule.pattern}`);
  if (rule.kind !== undefined) parts.push(`kind: ${rule.kind}`);
  if (rule.inside !== undefined) parts.push(`inside: ${[rule.inside].flat().join("|")}`);
  if (rule.has !== undefined) parts.push(`has: ${[rule.has].flat().join("|")}`);
  if (rule.not !== undefined) parts.push(`not: ${[rule.not].flat().join("|")}`);
  if (rule.follows !== undefined) parts.push(`follows: ${[rule.follows].flat().join("|")}`);
  if (rule.whenType !== undefined) parts.push(`whenType: ${rule.whenType}`);
  return parts.join(", ");
}

export function formatRulesShowMarkdown(outcome: RulesShowOutcome): string {
  const { rule, fixtures, lastTrial } = outcome;
  const lines = [
    `### Rule \`${rule.id}\``,
    "",
    `- **Source:** ${rule.source}${rule.preset ? ` (${rule.preset})` : ""}`,
    `- **Severity:** ${rule.severity}${rule.severityFloor ? ` (floor: ${rule.severityFloor})` : ""} (action: ${rule.action}, penalty: ${rule.penalty})`,
    `- **Tier:** ${rule.tier ?? "pattern"}${rule.provisional ? " (provisional)" : ""}`,
    `- **Matcher:** ${describeMatcher(rule)}`,
    `- **Message:** ${rule.message}`,
    ...(rule.fix ? [`- **Fix:** ${rule.fix}`] : []),
    "",
    `- **Fixtures (${fixtures.files.length} in \`${fixtures.dir}\`):**`,
    ...(fixtures.files.length === 0
      ? ["  - none"]
      : fixtures.files.map((f) => `  - \`${f.name}\` (${f.expectation})`)),
    "",
    lastTrial
      ? `- **Last trial:** ${lastTrial.newViolations.length} new violation(s) in ${lastTrial.filesAffected.length} file(s) (${lastTrial.costMs}ms)`
      : "- **Last trial:** none recorded",
  ];
  return lines.join("\n");
}

export function formatRulesAddMarkdown(outcome: RulesAddOutcome): string {
  const lines: string[] = [];
  if (outcome.status === "failed") {
    lines.push(
      `Proof failed for \`${outcome.rule.id}\` — wrote nothing (failing: ${outcome.failedFixtures.join(", ")}).`,
      "",
      ...renderCorpusLines(outcome.corpusResults),
      "",
      `Next: adjust --pattern or fixtures (${outcome.failedFixtures.join(", ")}) and re-run.`,
    );
    return lines.join("\n");
  }

  if (outcome.status === "preview") {
    lines.push(
      `Preview for \`${outcome.rule.id}\` (dry-run: wrote nothing).`,
      "",
      "Test examples:",
      ...renderCorpusLines(outcome.corpusResults),
      "",
      `Starter files to create (${outcome.filesToCreate.length}):`,
      ...outcome.filesToCreate.map((f) => `- \`${f}\``),
      "",
      "```diff",
      outcome.configDiff,
      "```",
      "",
      `Apply with: perfgym rules add --id ${outcome.rule.id} ... --yes`,
      `Undo: ${outcome.undoCommand}`,
    );
    return lines.join("\n");
  }

  lines.push(
    `Added rule \`${outcome.rule.id}\` (${outcome.rule.tier ?? "pattern"}${outcome.rule.provisional ? ", provisional" : ""}${outcome.rule.whenType ? `, whenType: ${outcome.rule.whenType}` : ""}) to \`${outcome.configPath}\`.`,
    "",
    "Test examples:",
    ...renderCorpusLines(outcome.corpusResults),
    "",
    `Created fixtures:`,
    ...outcome.createdFiles.map((f) => `- \`${f}\``),
    "",
    `Next: perfgym rules trial ${outcome.rule.id}`,
    `Undo: ${outcome.undoCommand}`,
  );
  return lines.join("\n");
}

export function formatRulesTestMarkdown(outcome: RulesTestOutcome): string {
  const lines = [
    `Rule \`${outcome.id}\` corpus test: ${outcome.passed ? "PASS" : `FAIL (${outcome.failedFixtures.join(", ")})`}`,
    "",
    ...renderCorpusLines(outcome.results),
  ];
  return lines.join("\n");
}

export function formatRulesTrialMarkdown(outcome: RulesTrialOutcome): string {
  const lines = [
    `### Trial: \`${outcome.id}\``,
    "",
    outcome.corpusSummary
      ? `- **test examples:** ${outcome.corpusSummary.passed ? "PASS" : `FAIL (${outcome.corpusSummary.failedFixtures.join(", ")})`}`
      : "- **test examples:** none in .perfgym-rules/",
    `- **target files:** ${outcome.newViolations.length} new warning(s) in ${outcome.filesAffected.length} file(s)`,
    `- **without -> with:** ${outcome.withoutCount} -> ${outcome.withCount}`,
    `- **cost:** ${outcome.costMs}ms`,
    ...(outcome.typeAware
      ? [
          `- **type-aware:** \`${outcome.typeAware.predicate}\` checked ${outcome.typeAware.checked} match(es), ${outcome.typeAware.matched} passed, cost ${outcome.typeAware.costMs}ms`,
          ...outcome.typeAware.errors.map((error) => `  - ${error}`),
        ]
      : []),
    ...(outcome.fixCheck
      ? [
          `- **autofix:** ${outcome.fixCheck.passed ? "safe" : "REJECTED"} on ${outcome.fixCheck.checked} fixture(s)`,
          ...outcome.fixCheck.failures.map((failure) => `  - ${failure}`),
        ]
      : []),
    `- **saved:** \`${outcome.trialPath}\``,
    "",
    ...(outcome.newViolations.slice(0, 10).map((v) => `- \`${v.file}:${v.line}\`: ${v.message}`)),
    ...(outcome.newViolations.length > 0 ? [""] : []),
    `Next: ${outcome.nextCommand}`,
    `Undo: ${outcome.undoCommand}`,
  ];
  return lines.join("\n");
}

export function formatRulesPromoteMarkdown(outcome: RulesPromoteOutcome): string {
  if (outcome.to === "pack") {
    return [
      outcome.message,
      "",
      `- **Pack:** \`${outcome.packRulePath}\` (checkout: \`${outcome.checkoutRoot}\`)`,
      `- **Fixtures:** \`${outcome.fixturesSource}\` -> \`${outcome.fixturesTarget}\``,
      `- **Generated test:** \`${outcome.testStubPath}\``,
      `- **Version bump:** ${outcome.bump.level} (${outcome.bump.reason})`,
      "",
      "```diff",
      outcome.configDiff.trimEnd(),
      "```",
      "",
      "Next steps:",
      ...outcome.nextSteps.map((step) => `- ${step}`),
      "",
      `Undo: ${outcome.undoCommand}`,
    ].join("\n");
  }
  return [outcome.message, "", `Undo: ${outcome.undoCommand}`].join("\n");
}

export function formatRulesOverrideMarkdown(outcome: RulesOverrideOutcome): string {
  const lines = [
    outcome.message,
    "",
    `- **Changed:** ${outcome.changedKeys.join(", ")}`,
    `- **Before:** ${outcome.previousRule.severity} / penalty ${outcome.previousRule.penalty} / action ${outcome.previousRule.action}`,
    `- **After:** ${outcome.effectiveRule.severity} / penalty ${outcome.effectiveRule.penalty} / action ${outcome.effectiveRule.action}`,
    "",
    "```diff",
    outcome.configDiff.trimEnd(),
    "```",
    "",
    outcome.status === "preview"
      ? `Apply with: perfgym rules override ${outcome.id} ... --yes`
      : `Undo: ${outcome.undoCommand}`,
  ];
  return lines.join("\n");
}

export function formatRulesRemoveMarkdown(outcome: RulesRemoveOutcome): string {  const lines = [outcome.message];
  if (outcome.status === "preview" && outcome.filesToDelete.length > 0) {
    lines.push("", "Files to delete:", ...outcome.filesToDelete.map((f) => `- \`${f}\``));
    lines.push("", `Apply with: perfgym rules remove ${outcome.id} --yes`);
  }
  lines.push("", `Undo: ${outcome.undoCommand}`);
  return lines.join("\n");
}

export async function runRulesListCommand(options: {
  cwd?: string;
  preset?: string;
  source?: string;
  format: OutputFormat;
}): Promise<LifecycleCommandResult> {
  const source = options.source as "preset" | "override" | "local" | "all" | undefined;
  const outcome = handleRulesList({
    cwd: resolveRoot(options.cwd),
    ...(options.preset !== undefined ? { preset: options.preset } : {}),
    ...(source !== undefined ? { source } : {}),
  });
  return {
    text:
      options.format === "json"
        ? JSON.stringify(outcome, null, 2)
        : formatRulesListMarkdown(outcome),
    exitCode: 0,
    failed: false,
  };
}

export async function runRulesSearchCommand(options: {
  cwd?: string;
  query?: string;
  example?: string;
  format: OutputFormat;
}): Promise<LifecycleCommandResult> {
  const outcome = handleRulesSearch({
    cwd: resolveRoot(options.cwd),
    ...(options.query !== undefined ? { query: options.query } : {}),
    ...(options.example !== undefined ? { example: options.example } : {}),
  });
  return {
    text:
      options.format === "json"
        ? JSON.stringify(outcome, null, 2)
        : formatRulesSearchMarkdown(outcome),
    exitCode: 0,
    failed: false,
  };
}

export async function runRulesShowCommand(options: {
  cwd?: string;
  id: string;
  format: OutputFormat;
}): Promise<LifecycleCommandResult> {
  const outcome = handleRulesShow({ cwd: resolveRoot(options.cwd), id: options.id });
  return {
    text:
      options.format === "json"
        ? JSON.stringify(outcome, null, 2)
        : formatRulesShowMarkdown(outcome),
    exitCode: 0,
    failed: false,
  };
}

export interface RulesAddCliOptions {
  cwd?: string;
  id?: string;
  pattern?: string;
  kind?: string;
  message?: string;
  bad?: string;
  good?: string;
  edgeFlag?: string;
  edgeClean?: string;
  fix?: string;
  severity?: string;
  penalty?: number;
  action?: string;
  language?: string;
  tier?: string;
  whenType?: string;
  inside?: string[];
  has?: string[];
  not?: string[];
  follows?: string[];
  dryRun?: boolean;
  yes?: boolean;
  /** Draft the pattern with the configured AI-SDK driver instead of --pattern. */
  generate?: boolean;
  provider?: string;
  model?: string;
  format: OutputFormat;
}

async function runInteractiveAddWizard(cwd: string): Promise<LifecycleCommandResult> {
  const rl = readline.createInterface({ input: defaultInput, output: defaultOutput });
  let aborted = false;
  const onSigint = (): void => {
    aborted = true;
    rl.close();
  };
  rl.on("SIGINT", onSigint);

  const ask = async (prompt: string): Promise<string | null> => {
    if (aborted) return null;
    try {
      return (await rl.question(prompt)).trim();
    } catch {
      return null;
    }
  };

  try {
    defaultOutput.write("Add a rule (pattern tier). Ctrl-C cancels and writes nothing.\n\n");
    const bad = await ask("1. Paste one mistake snippet to catch: ");
    if (aborted || bad === null || bad.length === 0) {
      return { text: "Cancelled — wrote nothing.", exitCode: aborted ? 130 : 0, failed: false };
    }

    const search = handleRulesSearch({ cwd, exampleCode: bad });
    const existing = search.matches.filter((m) => m.matchesExample);
    if (existing.length > 0) {
      const ids = existing.map((m) => m.id).join(", ");
      const contRaw = await ask(`Existing rule(s) already catch this: ${ids}. Continue anyway? [y/N] `);
      if (aborted || contRaw === null) {
        return { text: "Cancelled — wrote nothing.", exitCode: 130, failed: false };
      }
      const cont = contRaw.toLowerCase();
      if (cont !== "y" && cont !== "yes") {
        return {
          text: `Stopped early — use existing rule: perfgym rules show ${existing[0]!.id}`,
          exitCode: 0,
          failed: false,
        };
      }
    }

    const id = await ask("2. Rule id (kebab-case, e.g. no-sync-fs): ");
    const message = await ask("3. Short message shown on match: ");
    const fix = await ask("4. Short fix hint (optional): ");
    const oneShapeRaw = await ask("5a. Does one AST shape catch it? [Y/n] ");
    const needsTypesRaw = await ask("5b. Does it need cross-file type info? [y/N] ");
    const startLevel = await ask("5c. Start as [1] warn only (default) or [2] error? [1] ");
    if (
      aborted ||
      id === null ||
      message === null ||
      fix === null ||
      oneShapeRaw === null ||
      needsTypesRaw === null ||
      startLevel === null
    ) {
      return { text: "Cancelled — wrote nothing.", exitCode: 130, failed: false };
    }

    const oneShape = oneShapeRaw.toLowerCase();
    const needsTypes = needsTypesRaw.toLowerCase();
    const tier: RuleTier =
      needsTypes === "y" || needsTypes === "yes"
        ? "type-aware"
        : oneShape === "n" || oneShape === "no"
          ? "structural"
          : "pattern";
    const severity: RuleSeverity = startLevel === "2" ? "error" : "warning";
    const penalty = severity === "error" ? 50 : 30;

    let insideKinds: string[] = [];
    if (tier === "structural") {
      const insideRaw = await ask(
        "5d. Inside what must it appear? (AST kind(s), comma separated, Enter to skip) ",
      );
      if (aborted || insideRaw === null) {
        return { text: "Cancelled — wrote nothing.", exitCode: 130, failed: false };
      }
      insideKinds = insideRaw
        .split(",")
        .map((k) => k.trim())
        .filter((k) => k.length > 0);
    }

    let pattern = generalizeSnippet(bad);
    for (let attempt = 0; attempt < 2; attempt++) {
      const override = await ask(`6. Pattern [${pattern}]: `);
      if (aborted || override === null) {
        return { text: "Cancelled — wrote nothing.", exitCode: 130, failed: false };
      }
      if (override) pattern = override;
      const goodInput = await ask("7. Paste one clean snippet that must pass (or Enter for default): ");
      if (aborted || goodInput === null) {
        return { text: "Cancelled — wrote nothing.", exitCode: 130, failed: false };
      }

      const preview = handleRulesAdd({
        cwd,
        id,
        pattern,
        message,
        ...(fix ? { fix } : {}),
        tier,
        severity,
        penalty,
        ...(insideKinds.length > 0
          ? { inside: insideKinds.length === 1 ? insideKinds[0]! : insideKinds }
          : {}),
        bad,
        ...(goodInput ? { good: goodInput } : {}),
        dryRun: true,
      });

      if (preview.passed) {
        defaultOutput.write(`\n${formatRulesAddMarkdown(preview)}\n\n`);
        const confirmRaw = await ask("Write rule and fixtures? [y/N] ");
        if (aborted || confirmRaw === null) {
          return { text: "Cancelled — wrote nothing.", exitCode: 130, failed: false };
        }
        const confirm = confirmRaw.toLowerCase();
        if (confirm !== "y" && confirm !== "yes") {
          return { text: "Preview only — wrote nothing.", exitCode: 0, failed: false };
        }
        const created = handleRulesAdd({
          cwd,
          id,
          pattern,
          message,
          ...(fix ? { fix } : {}),
          tier,
          severity,
          penalty,
          ...(insideKinds.length > 0
            ? { inside: insideKinds.length === 1 ? insideKinds[0]! : insideKinds }
            : {}),
          bad,
          ...(goodInput ? { good: goodInput } : {}),
          yes: true,
        });
        return { text: formatRulesAddMarkdown(created), exitCode: 0, failed: false };
      }

      defaultOutput.write(
        `\nPattern failed proof (${preview.failedFixtures.join(", ")}); refine pattern (attempt ${attempt + 1}/2).\n`,
      );
    }

    return { text: "Cancelled after 2 failed pattern proofs — wrote nothing.", exitCode: 1, failed: false };
  } finally {
    rl.off("SIGINT", onSigint);
    try {
      rl.close();
    } catch {
      // Ignore if already closed on SIGINT
    }
  }
}

export async function runRulesAddCommand(
  options: RulesAddCliOptions,
): Promise<LifecycleCommandResult> {
  const cwd = resolveRoot(options.cwd);
  if (options.dryRun === true && options.yes === true) {
    throw new RuleValidationError({
      code: ERR_RULE_VALIDATION,
      field: "dryRun",
      hint: "Pass either --dry-run (preview) or --yes (write changes), not both.",
      message: "Cannot pass --dry-run and --yes together.",
    });
  }

  const shouldRunWizard =
    options.id === undefined &&
    options.pattern === undefined &&
    options.yes !== true &&
    options.dryRun !== true &&
    options.format !== "json" &&
    defaultInput.isTTY === true &&
    defaultOutput.isTTY === true;

  if (shouldRunWizard) {
    return runInteractiveAddWizard(cwd);
  }

  const missing: string[] = [];
  if (!options.id) missing.push("--id <id>");
  if (!options.pattern && !options.kind && options.generate !== true) {
    missing.push("--pattern <pattern> (or --kind <kind>)");
  }
  if (!options.message) missing.push("--message <message>");
  if (!options.bad) missing.push("--bad <snippetOrFile>");
  if (missing.length > 0) {
    throw new RuleValidationError({
      code: ERR_RULE_VALIDATION,
      field: "args",
      hint: `Pass required flags: ${missing.join(", ")} (or run 'perfgym rules add' in a TTY).`,
      message: `Missing required flags for non-interactive 'rules add': ${missing.join(", ")}.`,
    });
  }

  if (options.generate === true && (options.pattern !== undefined || options.kind !== undefined)) {
    throw new RuleValidationError({
      code: ERR_RULE_VALIDATION,
      field: "generate",
      hint: "Pass either --generate (draft the pattern) or --pattern/--kind (use it as given).",
      message: "Cannot combine --generate with --pattern or --kind.",
    });
  }

  let pattern = options.pattern;
  let drafted: DraftedPattern | undefined;
  if (options.generate === true) {
    drafted = await draftPatternForAdd(cwd, {
      bad: options.bad!,
      ...(options.good !== undefined ? { good: options.good } : {}),
      ...(options.language !== undefined ? { language: options.language } : {}),
      ...(options.provider !== undefined ? { provider: options.provider } : {}),
      ...(options.model !== undefined ? { model: options.model } : {}),
    });
    pattern = drafted.pattern;
  }

  const outcome = handleRulesAdd({
    cwd,
    id: options.id!,
    ...(pattern !== undefined ? { pattern } : {}),
    ...(options.kind !== undefined ? { kind: options.kind } : {}),
    message: options.message!,
    bad: options.bad!,
    ...(options.good !== undefined ? { good: options.good } : {}),
    ...(options.edgeFlag !== undefined ? { edgeFlag: options.edgeFlag } : {}),
    ...(options.edgeClean !== undefined ? { edgeClean: options.edgeClean } : {}),
    ...(options.fix !== undefined ? { fix: options.fix } : {}),
    ...(options.severity !== undefined ? { severity: options.severity as RuleSeverity } : {}),
    ...(options.penalty !== undefined ? { penalty: options.penalty } : {}),
    ...(options.action !== undefined
      ? { action: options.action as "disqualify" | "penalize" }
      : {}),
    ...(options.language !== undefined ? { language: options.language } : {}),
    ...(options.tier !== undefined ? { tier: options.tier as RuleTier } : {}),
    ...(options.whenType !== undefined ? { whenType: options.whenType } : {}),
    ...(options.inside !== undefined && options.inside.length > 0
      ? { inside: options.inside.length === 1 ? options.inside[0] : options.inside }
      : {}),
    ...(options.has !== undefined && options.has.length > 0
      ? { has: options.has.length === 1 ? options.has[0] : options.has }
      : {}),
    ...(options.not !== undefined && options.not.length > 0
      ? { not: options.not.length === 1 ? options.not[0] : options.not }
      : {}),
    ...(options.follows !== undefined && options.follows.length > 0
      ? { follows: options.follows.length === 1 ? options.follows[0] : options.follows }
      : {}),
    dryRun: options.dryRun,
    yes: options.yes,
  });

  const text =
    options.format === "json"
      ? JSON.stringify(drafted ? { ...outcome, generation: drafted } : outcome, null, 2)
      : [
          formatRulesAddMarkdown(outcome),
          ...(drafted ? ["", `Drafted by the LLM: ${drafted.explanation || "(no explanation)"}`] : []),
        ].join("\n");

  return {
    text,
    exitCode: outcome.passed ? 0 : 1,
    failed: false,
  };
}

export async function runRulesTestCommand(options: {
  cwd?: string;
  id: string;
  format: OutputFormat;
}): Promise<LifecycleCommandResult> {
  const outcome = handleRulesTest({ cwd: resolveRoot(options.cwd), id: options.id });
  return {
    text:
      options.format === "json"
        ? JSON.stringify(outcome, null, 2)
        : formatRulesTestMarkdown(outcome),
    exitCode: outcome.passed ? 0 : 1,
    failed: false,
  };
}

export async function runRulesTrialCommand(options: {
  cwd?: string;
  id: string;
  files?: string[];
  format: OutputFormat;
}): Promise<LifecycleCommandResult> {
  const root = resolveRoot(options.cwd);
  const coordinator = new McpServerCoordinator({ rootDir: root });
  const outcome: RulesTrialOutcome = await coordinator.handleRulesTrial({
    cwd: root,
    id: options.id,
    ...(options.files !== undefined && options.files.length > 0 ? { files: options.files } : {}),
  });
  return {
    text:
      options.format === "json"
        ? JSON.stringify(outcome, null, 2)
        : formatRulesTrialMarkdown(outcome),
    exitCode: outcome.passed ? 0 : 1,
    failed: false,
  };
}

export async function runRulesPromoteCommand(options: {
  cwd?: string;
  id: string;
  to?: string;
  dryRun?: boolean;
  yes?: boolean;
  format: OutputFormat;
}): Promise<LifecycleCommandResult> {
  if (!options.to) {
    throw new RuleValidationError({
      code: ERR_RULE_VALIDATION,
      field: "to",
      hint: "Pass '--to error' (this project) or '--to pack' (built-in pack).",
      message: "Missing required '--to' target on 'perfgym rules promote'.",
    });
  }
  const outcome = handleRulesPromote({
    cwd: resolveRoot(options.cwd),
    id: options.id,
    to: options.to,
    dryRun: options.dryRun,
    yes: options.yes,
  });
  return {
    text:
      options.format === "json"
        ? JSON.stringify(outcome, null, 2)
        : formatRulesPromoteMarkdown(outcome),
    exitCode: 0,
    failed: false,
  };
}

export function formatRulesFixMarkdown(outcome: RulesFixOutcome): string {
  const lines = [outcome.message, ""];
  for (const file of outcome.files) {
    switch (file.status) {
      case "clean":
        lines.push(`- \`${file.file}\`: clean (nothing to fix)`);
        break;
      case "rejected":
        lines.push(`- \`${file.file}\`: REJECTED (${file.reason ?? "unsafe fix"})`);
        break;
      case "error":
        lines.push(
          `- \`${file.file}\`: ERROR ${file.reason ?? "write failed"}${file.rolledBack ? " (rolled back)" : ""}`,
        );
        break;
      default:
        lines.push(
          `- \`${file.file}\`: ${outcome.dryRun ? "would fix" : "fixed"} ${file.applied} match(es)`,
        );
        if (file.diff) lines.push("```diff", file.diff.trimEnd(), "```");
    }
  }
  lines.push(
    "",
    outcome.dryRun
      ? `Apply with: perfgym rules fix ${outcome.id} --apply`
      : `Undo: ${outcome.undoCommand}`,
  );
  return lines.join("\n");
}

export async function runRulesFixCommand(options: {
  cwd?: string;
  id: string;
  files?: string[];
  apply?: boolean;
  format: OutputFormat;
}): Promise<LifecycleCommandResult> {
  const outcome = handleRulesFix({
    cwd: resolveRoot(options.cwd),
    id: options.id,
    ...(options.files !== undefined && options.files.length > 0 ? { files: options.files } : {}),
    apply: options.apply,
  });
  const hasProblems = outcome.files.some(
    (file) => file.status === "rejected" || file.status === "error",
  );
  return {
    text:
      options.format === "json"
        ? JSON.stringify(outcome, null, 2)
        : formatRulesFixMarkdown(outcome),
    exitCode: hasProblems ? 1 : 0,
    failed: false,
  };
}

export async function runRulesRemoveCommand(options: {
  cwd?: string;
  id: string;
  dryRun?: boolean;
  yes?: boolean;
  format: OutputFormat;
}): Promise<LifecycleCommandResult> {
  const outcome = handleRulesRemove({
    cwd: resolveRoot(options.cwd),
    id: options.id,
    dryRun: options.dryRun,
    yes: options.yes,
  });
  return {
    text:
      options.format === "json"
        ? JSON.stringify(outcome, null, 2)
        : formatRulesRemoveMarkdown(outcome),
    exitCode: 0,
    failed: false,
  };
}

export interface RulesOverrideCliOptions {
  cwd?: string;
  id: string;
  severity?: string;
  severityFloor?: string;
  penalty?: number;
  action?: string;
  message?: string;
  fix?: string;
  enabled?: boolean;
  tier?: string;
  whenType?: string;
  pattern?: string;
  kind?: string;
  inside?: string[];
  has?: string[];
  not?: string[];
  follows?: string[];
  dryRun?: boolean;
  yes?: boolean;
  format: OutputFormat;
}

export async function runRulesOverrideCommand(
  options: RulesOverrideCliOptions,
): Promise<LifecycleCommandResult> {
  const asList = (values?: string[]): string | string[] | undefined =>
    values === undefined || values.length === 0
      ? undefined
      : values.length === 1
        ? values[0]
        : values;
  const inside = asList(options.inside);
  const has = asList(options.has);
  const not = asList(options.not);
  const follows = asList(options.follows);

  const outcome = handleRulesOverride({
    cwd: resolveRoot(options.cwd),
    id: options.id,
    ...(options.severity !== undefined ? { severity: options.severity as RuleSeverity } : {}),
    ...(options.severityFloor !== undefined
      ? { severityFloor: options.severityFloor as RuleSeverity }
      : {}),
    ...(options.penalty !== undefined ? { penalty: options.penalty } : {}),
    ...(options.action !== undefined
      ? { action: options.action as "disqualify" | "penalize" }
      : {}),
    ...(options.message !== undefined ? { message: options.message } : {}),
    ...(options.fix !== undefined ? { fix: options.fix } : {}),
    ...(options.enabled !== undefined ? { enabled: options.enabled } : {}),
    ...(options.tier !== undefined ? { tier: options.tier as RuleTier } : {}),
    ...(options.whenType !== undefined ? { whenType: options.whenType } : {}),
    ...(options.pattern !== undefined ? { pattern: options.pattern } : {}),
    ...(options.kind !== undefined ? { kind: options.kind } : {}),
    ...(inside !== undefined ? { inside } : {}),
    ...(has !== undefined ? { has } : {}),
    ...(not !== undefined ? { not } : {}),
    ...(follows !== undefined ? { follows } : {}),
    dryRun: options.dryRun,
    yes: options.yes,
  });
  return {
    text:
      options.format === "json"
        ? JSON.stringify(outcome, null, 2)
        : formatRulesOverrideMarkdown(outcome),
    exitCode: 0,
    failed: false,
  };
}
