/**
 * CLI handlers for `perfgym rules <list|search|show|add|test|trial|promote|remove>`.
 * Delegates all domain logic to shared `coordinator/rules.ts` helpers.
 */

import * as path from "node:path";
import * as readline from "node:readline/promises";
import { stdin as defaultInput, stdout as defaultOutput } from "node:process";
import {
  ERR_RULE_VALIDATION,
  RuleValidationError,
  type OutputFormat,
} from "../../../core/src/index.js";
import type { RuleSeverity, RuleTier } from "../../../linter/src/index.js";
import { McpServerCoordinator } from "../coordinator/index.js";
import {
  generalizeSnippet,
  handleRulesAdd,
  handleRulesList,
  handleRulesPromote,
  handleRulesRemove,
  handleRulesSearch,
  handleRulesShow,
  handleRulesTest,
  type CorpusFixtureCheck,
  type RulesAddOutcome,
  type RulesListOutcome,
  type RulesPromoteOutcome,
  type RulesRemoveOutcome,
  type RulesSearchOutcome,
  type RulesShowOutcome,
  type RulesTestOutcome,
  type RulesTrialOutcome,
} from "../coordinator/rules.js";
import type { LifecycleCommandResult } from "./lifecycle.js";

function resolveRoot(cwd?: string): string {
  return path.resolve(cwd ?? process.cwd());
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
    lines.push(
      `- \`${m.id}\`${badge} (${m.source}, ${m.severity}, penalty ${m.penalty}): ${m.message}`,
      `  pattern: \`${m.pattern}\``,
    );
  }
  return lines.join("\n");
}

export function formatRulesShowMarkdown(outcome: RulesShowOutcome): string {
  const { rule, fixtures, lastTrial } = outcome;
  const lines = [
    `### Rule \`${rule.id}\``,
    "",
    `- **Source:** ${rule.source}${rule.preset ? ` (${rule.preset})` : ""}`,
    `- **Severity:** ${rule.severity} (action: ${rule.action}, penalty: ${rule.penalty})`,
    `- **Tier:** ${rule.tier ?? "pattern"}${rule.provisional ? " (provisional)" : ""}`,
    `- **Pattern:** \`${rule.pattern}\``,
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
      "```yaml",
      outcome.configDiff,
      "```",
      "",
      `Apply with: perfgym rules add --id ${outcome.rule.id} ... --yes`,
      `Undo: ${outcome.undoCommand}`,
    );
    return lines.join("\n");
  }

  lines.push(
    `Added rule \`${outcome.rule.id}\` (${outcome.rule.tier ?? "pattern"}${outcome.rule.provisional ? ", provisional" : ""}) to \`${outcome.configPath}\`.`,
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
  return [outcome.message, "", `Undo: ${outcome.undoCommand}`].join("\n");
}

export function formatRulesRemoveMarkdown(outcome: RulesRemoveOutcome): string {
  const lines = [outcome.message];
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
  inside?: string[];
  dryRun?: boolean;
  yes?: boolean;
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
  if (!options.pattern) missing.push("--pattern <pattern>");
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

  const outcome = handleRulesAdd({
    cwd,
    id: options.id!,
    pattern: options.pattern!,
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
    ...(options.inside !== undefined && options.inside.length > 0
      ? { inside: options.inside.length === 1 ? options.inside[0] : options.inside }
      : {}),
    dryRun: options.dryRun,
    yes: options.yes,
  });

  const text =
    options.format === "json"
      ? JSON.stringify(outcome, null, 2)
      : formatRulesAddMarkdown(outcome);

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
      hint: "Pass '--to error' to promote the rule in .perfgym.yaml.",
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
