#!/usr/bin/env node
/**
 * @perfgym/cli
 * CLI Entrypoint for PerfGym
 *
 * Every command renders through the shared `OutputFormatter` seam and accepts
 * `--format <markdown|json>` plus `--color <auto|always|never>`. Chalk is
 * applied *around* the finished formatter string — never inside the formatter
 * — and never at all in JSON mode, so machine consumers get clean text.
 */

import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Command } from "commander";
import chalk from "chalk";
import {
  createFormatter,
  ERR_UNKNOWN_FORMAT,
  stripAnsiDeep,
  UnknownFormatError,
  type NegativeMemoryCache,
  type OutputFormatter,
  type OutputFormat,
} from "../../core/src/index.js";
import {
  loadConfig,
  runInit,
  runBaseline,
  runStep,
  loadNegativeMemory,
  negativeMemoryFilePath,
  runEffect,
  exitCodeForError,
  renderStructuredError,
  type InitStack,
} from "./engine.js";
import { runOptimizationLoop } from "./commands/run.js";
import { runComponentCommand } from "./commands/component.js";
import { runWatchCommand } from "./commands/watch.js";
import { runCiCommand } from "./commands/ci.js";
import { runDoctorCommand } from "./commands/doctor.js";
import { discoverDeclaredPins, fetchRegistryVersions } from "./commands/pins.js";
import { runUpdateCommand } from "./commands/update.js";
import { readPerfgymVersion } from "./scaffold.js";
import {
  runStatusCommand,
  runRollbackCommand,
  runTestCommand,
  runLintCommand,
  runBenchmarkCommand,
  parseStepNumber,
  type LifecycleCommandResult,
} from "./commands/lifecycle.js";
import {
  runRulesAddCommand,
  runRulesFixCommand,
  runRulesListCommand,
  runRulesOverrideCommand,
  runRulesPromoteCommand,
  runRulesRemoveCommand,
  runRulesSearchCommand,
  runRulesShowCommand,
  runRulesTestCommand,
  runRulesTrialCommand,
  type RulesAddCliOptions,
} from "./commands/rules.js";

type ColorMode = "auto" | "always" | "never";

interface OutputOptions {
  format?: string;
  color?: string;
}

const OUTPUT_OPTIONS = [
  ["--format <format>", 'Output format: "markdown" (default) or "json"', "markdown"],
  ["--color <mode>", 'Colour mode: "auto" (TTY detect), "always" or "never"', "auto"],
] as const;

const resolveFormat = (value: string | undefined): OutputFormat => {
  if (value === undefined) {
    return "markdown";
  }
  if (value === "markdown" || value === "json") {
    return value;
  }
  throw new UnknownFormatError({
    code: ERR_UNKNOWN_FORMAT,
    format: value,
    message: `Unknown output format "${value}" — expected "markdown" or "json".`,
  });
};

const shouldColor = (mode: ColorMode, format: OutputFormat): boolean => {
  // Machine-readable output never carries ANSI, whatever --color says.
  if (format === "json" || mode === "never") {
    return false;
  }
  if (mode === "always") {
    return true;
  }
  if (process.env.NO_COLOR !== undefined && process.env.NO_COLOR !== "") {
    return false;
  }
  return process.stdout.isTTY === true;
};

/**
 * Apply colour to the finished formatter output. Only the headline is tinted:
 * tables and code fences stay legible in plain terminals and diffs.
 */
const colorize = (text: string, enabled: boolean): string => {
  if (!enabled) {
    return text;
  }
  const [headline, ...rest] = text.split("\n");
  return [chalk.bold.cyan(headline ?? ""), ...rest].join("\n");
};

const render = (formatter: OutputFormatter, text: string, options: OutputOptions): string =>
  colorize(text, shouldColor((options.color as ColorMode | undefined) ?? "auto", formatter.format));

/**
 * Make our resolved colour policy authoritative.
 *
 * chalk sniffs argv itself and treats the mere presence of `--color` as
 * force-colour, so a piped `--color never` would still emit escape codes from
 * any chalk call. Pinning `chalk.level` disables that.
 */
const applyColorPolicy = (formatter: OutputFormatter, options: OutputOptions): boolean => {
  const enabled = shouldColor((options.color as ColorMode | undefined) ?? "auto", formatter.format);
  chalk.level = enabled ? 1 : 0;
  return enabled;
};

const write = (text: string): void => {
  process.stdout.write(`${text}\n`);
};

/** Emit a failure through `formatError`; JSON goes to stdout so parsers can read it. */
const fail = (formatter: OutputFormatter, options: OutputOptions, error: unknown): void => {
  if (formatter.format === "json") {
    // AC2: the ONE structured error document — {error:{code,kind,message,
    // details}} — produced by renderStructuredError; never a stack, never ANSI.
    write(renderStructuredError(error));
  } else {
    const text = render(formatter, formatter.formatError(error), options);
    process.stderr.write(`${text}\n`);
  }
  // AC1: the documented error-class → exit-code contract.
  process.exitCode = exitCodeForError(error);
};

class InvalidOptionError extends Error {
  readonly flag: string;
  readonly rawValue: string;

  constructor(flag: string, rawValue: string, expected: string) {
    super(`Invalid value "${rawValue}" for ${flag} — expected ${expected}.`);
    this.name = "InvalidOptionError";
    this.flag = flag;
    this.rawValue = rawValue;
  }
}

const parsePositiveIntOption = (flag: string, raw: string): number => {
  const trimmed = raw.trim();
  if (!/^[1-9][0-9]*$/.test(trimmed)) {
    throw new InvalidOptionError(flag, raw, "a positive integer");
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new InvalidOptionError(flag, raw, "a positive integer");
  }
  return value;
};

const parseNonNegativeFloatOption = (flag: string, raw: string): number => {
  const trimmed = raw.trim();
  if (!/^(?:\d+\.?\d*|\.\d+)$/.test(trimmed)) {
    throw new InvalidOptionError(flag, raw, "a non-negative finite number");
  }
  const value = Number(trimmed);
  if (!Number.isFinite(value) || value < 0) {
    throw new InvalidOptionError(flag, raw, "a non-negative finite number");
  }
  return value;
};

const parseBooleanOption = (flag: string, raw: string): boolean => {
  const lowered = raw.trim().toLowerCase();
  if (lowered === "true") return true;
  if (lowered === "false") return false;
  throw new InvalidOptionError(flag, raw, '"true" or "false"');
};

const resolveFormatter = (options: OutputOptions): OutputFormatter =>
  createFormatter(resolveFormat(options.format));

const program = new Command();

program
  .name("perfgym")
  .description("Autonomous Code Optimization & Linting Gym for AI Agents")
  .version(readPerfgymVersion());

program
  .command("init")
  .description("Initialize a .perfgym.yaml configuration file in current repository")
  .option("-f, --force", "Overwrite existing configuration if present", false)
  .option(
    "--stack <stack>",
    "Also scaffold the lint packs, gate and .perfgym/manifest.toml for a stack (typescript|python|fullstack|auto)",
  )
  .option("--dry-run", "Print the write plan without touching disk", false)
  .option(...OUTPUT_OPTIONS[0])
  .option(...OUTPUT_OPTIONS[1])
  .action((options: { force?: boolean; stack?: string; dryRun?: boolean } & OutputOptions) => {
    let formatter: OutputFormatter;
    try {
      formatter = resolveFormatter(options);
    } catch (error: unknown) {
      // An invalid --format cannot be honoured; fall back to the default
      // formatter for this one error, like the other commands do.
      fail(resolveFormatter({}), options, error);
      return;
    }

    try {
      applyColorPolicy(formatter, options);
      const res = runInit({
        force: options.force,
        dryRun: options.dryRun,
        ...(options.stack === undefined ? {} : { stack: options.stack as InitStack | "auto" }),
      });

      if (formatter.format === "json") {
        write(
          render(
            formatter,
            JSON.stringify(
              {
                status: res.success ? "ok" : "error",
                message: res.message,
                configPath: res.configPath,
                config: res.config ?? null,
                ...(res.stack === undefined ? {} : { stack: res.stack }),
                ...(res.dryRun ? { dryRun: true } : {}),
                ...(res.manifestPath === undefined ? {} : { manifestPath: res.manifestPath }),
                ...(res.files === undefined ? {} : { files: res.files }),
              },
              null,
              2,
            ),
            options,
          ),
        );
      } else {
        const summary = [
          `### ${res.dryRun ? "🔍 PerfGym Init (dry run)" : "✨ PerfGym Configuration"}`,
          "",
          `- **Status:** ${res.success ? (res.dryRun ? "✅ Planned" : "✅ Created") : "⚠️ Skipped"}`,
          `- **Config:** \`${res.configPath}\``,
          ...(res.stack === undefined ? [] : [`- **Stack:** \`${res.stack}\``]),
          ...(res.manifestPath === undefined ? [] : [`- **Manifest:** \`${res.manifestPath}\``]),
          ...(res.config === undefined
            ? []
            : [
                `- **Target:** \`${res.config.target.name}\` (${res.config.target.language})`,
                `- **Metrics:** ${res.config.metrics.map((metric) => `\`${metric.name}\``).join(", ")}`,
              ]),
          ...(res.files === undefined || res.files.length === 0
            ? []
            : [
                "",
                "| File | Action |",
                "| --- | --- |",
                ...res.files.map((file) => `| \`${file.path}\` | ${file.action} |`),
              ]),
          "",
          res.message,
        ].join("\n");
        write(render(formatter, summary, options));
      }

      if (!res.success) {
        process.exitCode = 1;
      }
    } catch (error: unknown) {
      // `formatter` already reflects --format json, so the failure is emitted
      // as JSON on stdout rather than as markdown on stderr.
      fail(formatter, options, error);
    }
  });

program
  .command("baseline")
  .description("Record baseline metrics and invariants for target files")
  .option("-s, --samples <number>", "Number of benchmark samples to collect", "5")
  .option(...OUTPUT_OPTIONS[0])
  .option(...OUTPUT_OPTIONS[1])
  .action(async (options: { samples: string } & OutputOptions) => {
    let formatter: OutputFormatter;
    try {
      formatter = resolveFormatter(options);
    } catch (error: unknown) {
      fail(resolveFormatter({}), options, error);
      return;
    }

    let samples: number;
    try {
      samples = parsePositiveIntOption("--samples", options.samples);
    } catch (error: unknown) {
      fail(formatter, options, error);
      return;
    }
    applyColorPolicy(formatter, options);
    if (formatter.format === "markdown") {
      write(render(formatter, "📊 Measuring baseline performance & invariant tests...", options));
    }

    // The baseline program runs at the edge through the shared runner: a
    // thrown config error is rendered (and exit-coded) by `fail` below.
    const outcome = await runEffect(runBaseline({ samples }), {
      signals: true,
      onError: (error) => fail(formatter, options, error),
    });
    if (outcome.status === "interrupted") {
      // Same Ctrl-C contract as `perfgym run`: interruption is the outcome,
      // not a success and not a silent fall-through to exit code 0.
      process.exit(130);
    }
    if (outcome.status !== "success") {
      return;
    }
    const res = outcome.value;
    if (!res.success) {
      fail(formatter, options, new Error(`Failed to establish baseline: ${res.error}`));
      return;
    }

    const config = (() => {
      try {
        return loadConfig();
      } catch (error: unknown) {
        fail(formatter, options, error);
        return null;
      }
    })();
    if (config === null) {
      return;
    }

    const primaryName = config.metrics[0]?.name;
    const primaryDistribution =
      primaryName === undefined ? undefined : res.state.baselineDistributions?.[primaryName];

    if (formatter.format === "json") {
      const baselineDoc =
        primaryDistribution === undefined
          ? { status: "BASELINE" }
          : (JSON.parse(formatter.formatBaseline(primaryDistribution, config)) as Record<
              string,
              unknown
            >);
      write(
        render(
          formatter,
          JSON.stringify(
            {
              ...baselineDoc,
              metrics: res.state.baselineMetrics,
              invariantsPassed: res.state.invariantsPassed,
            },
            null,
            2,
          ),
          options,
        ),
      );
      return;
    }

    const body =
      primaryDistribution === undefined
        ? "### 📊 Baseline Recorded"
        : formatter.formatBaseline(primaryDistribution, config);
    write(
      render(
        formatter,
        `${body}\n\n✔ Baseline established. State saved to \`.perfgym/state.json\``,
        options,
      ),
    );
  });

program
  .command("step")
  .description("Evaluate an agent mutation: verify invariants, run AST linters, compute fitness delta")
  .option("-f, --files <files...>", "Specific modified files to evaluate")
  .option("-s, --samples <number>", "Number of benchmark samples to collect", "5")
  .option("--min-delta <number>", "Minimum significance delta percentage threshold", "2.5")
  .option(
    "--record-negative-memory",
    "Remember a rejected step in the negative memory cache (.perfgym/negative-memory.json)",
  )
  .option(...OUTPUT_OPTIONS[0])
  .option(...OUTPUT_OPTIONS[1])
  .action(
    async (
      options: { files?: string[]; samples: string; minDelta: string; recordNegativeMemory?: boolean } &
        OutputOptions,
    ) => {
      let formatter: OutputFormatter;
      try {
        formatter = resolveFormatter(options);
      } catch (error: unknown) {
        fail(resolveFormatter({}), options, error);
        return;
      }

      let samples: number;
      let minDelta: number;
      try {
        samples = parsePositiveIntOption("--samples", options.samples);
        minDelta = parseNonNegativeFloatOption("--min-delta", options.minDelta);
      } catch (error: unknown) {
        fail(formatter, options, error);
        return;
      }
      applyColorPolicy(formatter, options);

      try {
        const res = await runStep({
          files: options.files,
          samples,
          minSignificanceDelta: minDelta,
          // Opt-in only: a plain `perfgym step` never touches the cache.
          recordNegativeMemory: options.recordNegativeMemory === true,
        });

        const { evaluation } = res;
        const config = loadConfig();
        let text = formatter.formatStep(evaluation, config);

        if (formatter.format === "markdown") {
          const deltaStr =
            evaluation.deltaPercent >= 0
              ? `+${evaluation.deltaPercent.toFixed(1)}%`
              : `${evaluation.deltaPercent.toFixed(1)}%`;
          const verdict = evaluation.accepted
            ? `✔ Change accepted! Score: +${evaluation.fitnessScore.toFixed(2)} (Delta: ${deltaStr})`
            : `✖ Change rejected! Score: ${
                Number.isFinite(evaluation.fitnessScore)
                  ? evaluation.fitnessScore.toFixed(2)
                  : "-Infinity"
              }`;
          text = `${text}\n\n${verdict}`;
        }

        write(render(formatter, text, options));

        if (!evaluation.accepted) {
          process.exitCode = 1;
        }
      } catch (error: unknown) {
        fail(formatter, options, error);
      }
    },
  );

program
  .command("run")
  .description("Execute autonomous hill-climbing optimization loop in an isolated sandbox worktree")
  .option(
    "-i, --iterations <number>",
    "Maximum number of optimization iterations (defaults to agent_budget.max_iterations or 15)",
  )
  .option("-t, --target-branch <branch>", "Target branch to promote winning commits to", "main")
  .option("--driver <api|cli>", "Mutation generator driver: api or cli")
  .option("--provider <provider>", "LLM provider for api driver (e.g. openai, anthropic, google)")
  .option("-m, --model <model>", "LLM model for mutation generation")
  .option("--cli-command <command>", "Command for cli driver (default: opencode run)")
  .option("--cli-args <args...>", "Arguments for cli driver")
  .option("--max-cost-usd <number>", "Maximum accumulated USD cost budget")
  .option("--max-tokens <number>", "Maximum accumulated token budget")
  .option("--llm-timeout-ms <number>", "Per-request timeout for LLM driver in milliseconds")
  .option("-s, --samples <number>", "Number of benchmark samples per evaluation", "5")
  .option(...OUTPUT_OPTIONS[0])
  .option(...OUTPUT_OPTIONS[1])
  .action(
    async (
      options: {
        iterations?: string;
        targetBranch: string;
        driver?: string;
        provider?: string;
        model?: string;
        cliCommand?: string;
        cliArgs?: string[];
        maxCostUsd?: string;
        maxTokens?: string;
        llmTimeoutMs?: string;
        samples: string;
      } & OutputOptions,
    ) => {
      let formatter: OutputFormatter;
      try {
        formatter = resolveFormatter(options);
      } catch (error: unknown) {
        fail(resolveFormatter({}), options, error);
        return;
      }

      let iterations: number | undefined;
      let samples: number;
      try {
        iterations =
          options.iterations !== undefined
            ? parsePositiveIntOption("--iterations", options.iterations)
            : undefined;
        samples = parsePositiveIntOption("--samples", options.samples);
      } catch (error: unknown) {
        fail(formatter, options, error);
        return;
      }
      const maxCostUsd = options.maxCostUsd !== undefined && !Number.isNaN(parseFloat(options.maxCostUsd))
        ? parseFloat(options.maxCostUsd)
        : undefined;
      const maxTokens = options.maxTokens !== undefined && !Number.isNaN(parseInt(options.maxTokens, 10))
        ? parseInt(options.maxTokens, 10)
        : undefined;
      const llmTimeoutMs = options.llmTimeoutMs !== undefined && !Number.isNaN(parseInt(options.llmTimeoutMs, 10))
        ? parseInt(options.llmTimeoutMs, 10)
        : undefined;
      const json = formatter.format === "json";
      applyColorPolicy(formatter, options);

      // The run program executes at this edge only: runEffect owns the fiber,
      // installs the SIGINT/SIGTERM handlers, and waits out the
      // acquireRelease finalizers (worktree removal + lock release) before
      // resolving. An interrupted run exits 130.
      const outcome = await runEffect(
        runOptimizationLoop({
          ...(iterations !== undefined ? { maxIterations: iterations } : {}),
          targetBranch: options.targetBranch,
          driver: options.driver,
          provider: options.provider,
          model: options.model,
          cliCommand: options.cliCommand,
          cliArgs: options.cliArgs,
          maxCostUsd,
          maxTokens,
          llmTimeoutMs,
          samples,
          // Keep stdout pure JSON: the loop's live progress is suppressed,
          // its summary is rendered below through the formatter.
          quiet: json,
        }),
        {
          signals: true,
          onError: (error) => fail(formatter, options, error),
        },
      );
      if (outcome.status === "interrupted") {
        process.exit(130);
      }
      if (outcome.status !== "success") {
        return;
      }
      const result = outcome.value;
      if (json) {
        write(
          render(
            formatter,
            JSON.stringify(
              {
                status: result.stoppedReason,
                totalIterations: result.totalIterations,
                acceptedCount: result.acceptedCount,
                bestFitnessScore: Number.isFinite(result.bestFitnessScore)
                  ? result.bestFitnessScore
                  : null,
                promoted: result.promoted,
                totalCostUsd: result.totalCostUsd,
                totalTokens: result.totalTokens,
                // Evaluations carry raw invariant/revert text; escapes from
                // subprocess output survive JSON.stringify, so clean them
                // here without changing the payload's shape.
                evaluations: stripAnsiDeep(result.evaluations),
              },
              null,
              2,
            ),
            options,
          ),
        );
      }
    },
  );

// ============================================================================
// Lifecycle commands (Ticket #44) — status / rollback / test / lint / benchmark
// ============================================================================

/** Emit a lifecycle-command result; failures follow the fail() parity rule. */
const emitResult = (
  formatter: OutputFormatter,
  options: OutputOptions,
  result: LifecycleCommandResult,
): void => {
  const text = render(formatter, result.text, options);
  if (result.failed && formatter.format !== "json") {
    process.stderr.write(`${text}\n`);
  } else {
    write(text);
  }
  process.exitCode = result.exitCode;
};

const optionalNumber = (value: string | undefined): number | undefined => {
  if (value === undefined) {
    return undefined;
  }
  const parsed = parseInt(value, 10);
  return Number.isNaN(parsed) ? undefined : parsed;
};

/**
 * Shared action body for the lifecycle commands: resolve the formatter (an
 * invalid --format falls back to the default for that one error), run the
 * command module through the coordinator, and emit the result.
 *
 * F4: the returned promise is awaited by the (async) actions below, so
 * parseAsync resolves only after the output has been flushed. An escaping
 * error reproduces the fail() parity rule — JSON errors to stdout, markdown
 * errors to stderr — and books the documented error-class exit code (AC1).
 */
const runLifecycle = async (
  formatter: OutputFormatter,
  options: OutputOptions,
  command: (format: OutputFormat) => Promise<LifecycleCommandResult>,
): Promise<void> => {
  try {
    applyColorPolicy(formatter, options);
    const result = await command(formatter.format);
    emitResult(formatter, options, result);
  } catch (error: unknown) {
    fail(formatter, options, error);
  }
};

program
  .command("status")
  .description("Read-only session report (best score, step history, negative memory, lock state)")
  .option(...OUTPUT_OPTIONS[0])
  .option(...OUTPUT_OPTIONS[1])
  .action(async (options: OutputOptions) => {
    let formatter: OutputFormatter;
    try {
      formatter = resolveFormatter(options);
    } catch (error: unknown) {
      fail(resolveFormatter({}), options, error);
      return;
    }

    await runLifecycle(formatter, options, (format) => runStatusCommand({ format }));
  });

program
  .command("rollback")
  .description("Restore the sandbox worktree to the last approved state (most recent accepted step)")
  .option("--to-step <number>", "Target step in history — must be ACCEPTED")
  .option(...OUTPUT_OPTIONS[0])
  .option(...OUTPUT_OPTIONS[1])
  .action(async (options: { toStep?: string } & OutputOptions) => {
    let formatter: OutputFormatter;
    try {
      formatter = resolveFormatter(options);
    } catch (error: unknown) {
      fail(resolveFormatter({}), options, error);
      return;
    }

    // F1: an invalid --to-step fails loudly BEFORE any rollback runs — it
    // must never degrade into a default rollback with exit 0.
    try {
      const toStep = parseStepNumber(options.toStep);
      await runLifecycle(formatter, options, (format) =>
        runRollbackCommand({ format, ...(toStep !== undefined ? { toStep } : {}) }),
      );
    } catch (error: unknown) {
      fail(formatter, options, error);
    }
  });

program
  .command("test")
  .description("Run the invariant gate only and report pass/fail, output and duration")
  .option("--timeout <ms>", "Timeout in milliseconds for the invariant command")
  .option(...OUTPUT_OPTIONS[0])
  .option(...OUTPUT_OPTIONS[1])
  .action(async (options: { timeout?: string } & OutputOptions) => {
    let formatter: OutputFormatter;
    try {
      formatter = resolveFormatter(options);
    } catch (error: unknown) {
      fail(resolveFormatter({}), options, error);
      return;
    }

    const timeoutMs = optionalNumber(options.timeout);
    await runLifecycle(formatter, options, (format) =>
      runTestCommand({ format, ...(timeoutMs !== undefined ? { timeoutMs } : {}) }),
    );
  });

program
  .command("lint")
  .description("Run AST pattern rules + tier-1 typecheck over target files and report violations")
  .option("--files <files...>", "Limit the scan to these file paths")
  .option(...OUTPUT_OPTIONS[0])
  .option(...OUTPUT_OPTIONS[1])
  .action(async (options: { files?: string[] } & OutputOptions) => {
    let formatter: OutputFormatter;
    try {
      formatter = resolveFormatter(options);
    } catch (error: unknown) {
      fail(resolveFormatter({}), options, error);
      return;
    }

    await runLifecycle(formatter, options, (format) =>
      runLintCommand({ format, ...(options.files !== undefined ? { files: options.files } : {}) }),
    );
  });

program
  .command("benchmark")
  .description("Measure one metric and report its distribution against the stored baseline")
  .option("-s, --samples <number>", "Number of benchmark samples to collect", "5")
  .option("--metric <name>", "Metric to benchmark (defaults to the first configured metric)")
  .option(...OUTPUT_OPTIONS[0])
  .option(...OUTPUT_OPTIONS[1])
  .action(async (options: { samples: string; metric?: string } & OutputOptions) => {
    let formatter: OutputFormatter;
    try {
      formatter = resolveFormatter(options);
    } catch (error: unknown) {
      fail(resolveFormatter({}), options, error);
      return;
    }

    let samples: number;
    try {
      samples = parsePositiveIntOption("--samples", options.samples);
    } catch (error: unknown) {
      fail(formatter, options, error);
      return;
    }
    await runLifecycle(formatter, options, (format) =>
      runBenchmarkCommand({
        format,
        samples,
        ...(options.metric !== undefined ? { metric: options.metric } : {}),
      }),
    );
  });

// ============================================================================
// `perfgym memory` — inspect and reset the negative memory
// ============================================================================

/** The negative memory cache of the configured target in the current project. */
const loadTargetMemory = (): { target: string; cache: NegativeMemoryCache } => {
  const config = loadConfig();
  const cache = loadNegativeMemory(
    process.cwd(),
    config.target.name,
    config.agentBudget?.negativeMemorySize,
  );
  return { target: config.target.name, cache };
};

const memoryCommand = program
  .command("memory")
  .description("Inspect and reset the negative memory (the mutation strategies that already failed)");

// `perfgym memory` without a subcommand prints the help of the command.
memoryCommand.action(() => {
  memoryCommand.outputHelp();
});

memoryCommand
  .command("show")
  .description("Show the remembered failures of the current target")
  .option(...OUTPUT_OPTIONS[0])
  .option(...OUTPUT_OPTIONS[1])
  .action((options: OutputOptions) => {
    let formatter: OutputFormatter;
    try {
      formatter = resolveFormatter(options);
    } catch (error: unknown) {
      fail(resolveFormatter({}), options, error);
      return;
    }

    try {
      applyColorPolicy(formatter, options);
      const { target, cache } = loadTargetMemory();
      write(
        render(formatter, formatter.formatNegativeMemory(cache.entries(), { target }), options),
      );
    } catch (error: unknown) {
      fail(formatter, options, error);
    }
  });

memoryCommand
  .command("clear")
  .description("Forget the remembered failures of the current target")
  .option(...OUTPUT_OPTIONS[0])
  .option(...OUTPUT_OPTIONS[1])
  .action((options: OutputOptions) => {
    let formatter: OutputFormatter;
    try {
      formatter = resolveFormatter(options);
    } catch (error: unknown) {
      fail(resolveFormatter({}), options, error);
      return;
    }

    try {
      applyColorPolicy(formatter, options);
      const { target, cache } = loadTargetMemory();
      const cleared = cache.entries().length;

      // `clear()` + `save()` empties this target only — the entries of every
      // other target in the same file survive. With nothing to clear the
      // filesystem is left untouched: no empty cache file is created (the
      // run loop does the same).
      if (cleared > 0) {
        cache.clear();
        cache.save(negativeMemoryFilePath(process.cwd()));
      }

      if (formatter.format === "json") {
        write(
          render(
            formatter,
            JSON.stringify(
              { status: "CLEARED", target, cleared, count: 0, entries: [] },
              null,
              2,
            ),
            options,
          ),
        );
        return;
      }

      write(
        render(
          formatter,
          [
            "### 🧹 Negative Memory Cleared",
            "",
            `- **Target:** \`${target}\``,
            `- **Cleared:** ${cleared} remembered failure${cleared === 1 ? "" : "s"}`,
            "",
            formatter.formatNegativeMemory([], { target }),
          ].join("\n"),
          options,
        ),
      );
    } catch (error: unknown) {
      fail(formatter, options, error);
    }
  });

const withRulesAction = async (
  options: OutputOptions,
  run: (format: OutputFormat) => Promise<LifecycleCommandResult>,
): Promise<void> => {
  let formatter: OutputFormatter;
  try {
    formatter = resolveFormatter(options);
  } catch (error: unknown) {
    fail(resolveFormatter({}), options, error);
    return;
  }
  await runLifecycle(formatter, options, run);
};

const rulesCommand = program
  .command("rules")
  .description("Discover, add, test, trial, promote, and remove AST lint rules");

rulesCommand.action(() => {
  rulesCommand.outputHelp();
});

rulesCommand
  .command("list")
  .description("List effective merged rules (presets + local config)")
  .option("--preset <name>", "Filter by built-in preset name")
  .option("--source <source>", "Filter by source: preset, override, local, or all")
  .option(...OUTPUT_OPTIONS[0])
  .option(...OUTPUT_OPTIONS[1])
  .action(async (options: { preset?: string; source?: string } & OutputOptions) => {
    await withRulesAction(options, (format) =>
      runRulesListCommand({
        format,
        ...(options.preset !== undefined ? { preset: options.preset } : {}),
        ...(options.source !== undefined ? { source: options.source } : {}),
      }),
    );
  });

rulesCommand
  .command("search [query...]")
  .description("Search existing rules by keywords and optional --example snippet file")
  .option("--example <file>", "Highlight rules that already match this snippet file")
  .option(...OUTPUT_OPTIONS[0])
  .option(...OUTPUT_OPTIONS[1])
  .action(async (queryParts: string[] = [], options: { example?: string } & OutputOptions) => {
    const query = queryParts.join(" ").trim();
    await withRulesAction(options, (format) =>
      runRulesSearchCommand({
        format,
        ...(query.length > 0 ? { query } : {}),
        ...(options.example !== undefined ? { example: options.example } : {}),
      }),
    );
  });

rulesCommand
  .command("show <id>")
  .description("Show details, fixtures, and last trial for a rule")
  .option(...OUTPUT_OPTIONS[0])
  .option(...OUTPUT_OPTIONS[1])
  .action(async (id: string, options: OutputOptions) => {
    await withRulesAction(options, (format) => runRulesShowCommand({ id, format }));
  });

rulesCommand
  .command("add")
  .description("Add a lint rule (interactive wizard in TTY, or flags + --yes)")
  .option("--id <id>", "Kebab-case rule id")
  .option("--pattern <pattern>", "ast-grep pattern to match")
  .option("--kind <kind>", "Structural tier: required AST node kind (ast-grep kind)")
  .option("--message <message>", "Message displayed when rule matches")
  .option("--bad <snippetOrFile>", "Failing example snippet or file path")
  .option("--good <snippetOrFile>", "Clean example snippet or file path")
  .option("--edge-flag <snippetOrFile>", "Optional edge example that must match")
  .option("--edge-clean <snippetOrFile>", "Optional edge example that must stay clean")
  .option("--fix <text>", "Suggested fix shown after violation message")
  .option("--severity <severity>", "warning (default) or error")
  .option("--penalty <number>", "Numeric penalty weight (default 30)")
  .option("--action <action>", "penalize (default) or disqualify")
  .option("--language <lang>", "Matcher language override (typescript, tsx, javascript, jsx)")
  .option("--tier <tier>", "pattern (default), structural, or type-aware")
  .option("--when-type <predicate>", 'Type-aware tier: "returns <Type>" or "is <Type>"')
  .option("--inside <kinds...>", "Optional enclosing AST node kind(s)")
  .option("--has <kinds...>", "Structural tier: node must contain one of these AST kinds")
  .option("--not <kinds...>", "Structural tier: node must NOT contain one of these AST kinds")
  .option("--follows <kinds...>", "Structural tier: node must follow one of these AST kinds")
  .option("--generate", "Draft the pattern from --bad/--good with the configured LLM driver", false)
  .option("--provider <provider>", "LLM provider for --generate (openai, anthropic, google)")
  .option("--model <model>", "LLM model for --generate")
  .option("--dry-run", "Preview diff and corpus proof without writing files", false)
  .option("--yes", "Confirm writing fixtures and updating .perfgym.yaml", false)
  .option(...OUTPUT_OPTIONS[0])
  .option(...OUTPUT_OPTIONS[1])
  .action(
    async (
      options: Omit<RulesAddCliOptions, "format" | "penalty"> & { penalty?: string } & OutputOptions,
    ) => {
      const { penalty: rawPenalty, ...rest } = options;
      const parsedPenalty = rawPenalty !== undefined ? Number(rawPenalty) : undefined;
      await withRulesAction(options, (format) =>
        runRulesAddCommand({
          ...rest,
          ...(parsedPenalty !== undefined ? { penalty: parsedPenalty } : {}),
          format,
        }),
      );
    },
  );

rulesCommand
  .command("test <id>")
  .description("Run a rule against its .perfgym-rules/<id>/ bad/good/edge fixtures")
  .option(...OUTPUT_OPTIONS[0])
  .option(...OUTPUT_OPTIONS[1])
  .action(async (id: string, options: OutputOptions) => {
    await withRulesAction(options, (format) => runRulesTestCommand({ id, format }));
  });

rulesCommand
  .command("trial <id>")
  .description("Run a warn-only trial on target files and compare violation counts")
  .option("--files <files...>", "Limit trial scan to specific files")
  .option(...OUTPUT_OPTIONS[0])
  .option(...OUTPUT_OPTIONS[1])
  .action(async (id: string, options: { files?: string[] } & OutputOptions) => {
    await withRulesAction(options, (format) =>
      runRulesTrialCommand({
        id,
        format,
        ...(options.files !== undefined ? { files: options.files } : {}),
      }),
    );
  });

rulesCommand
  .command("fix <id>")
  .description("Apply a rule's fix template (preview by default, --apply writes)")
  .option("--files <files...>", "Limit rewrites to specific files")
  .option("--apply", "Write the rewrites after the safety checks pass", false)
  .option(...OUTPUT_OPTIONS[0])
  .option(...OUTPUT_OPTIONS[1])
  .action(
    async (id: string, options: { files?: string[]; apply?: boolean } & OutputOptions) => {
      await withRulesAction(options, (format) =>
        runRulesFixCommand({
          id,
          format,
          ...(options.files !== undefined ? { files: options.files } : {}),
          apply: options.apply,
        }),
      );
    },
  );

rulesCommand
  .command("promote <id>")
  .description("Turn a rule on for real: --to error (this project) or --to pack (built-in pack)")
  .option("--to <target>", 'Promotion target: "error" or "pack"')
  .option("--dry-run", "Preview promotion without writing", false)
  .option("--yes", "Apply promotion (--to pack writes only with --yes)", false)
  .option(...OUTPUT_OPTIONS[0])
  .option(...OUTPUT_OPTIONS[1])
  .action(
    async (
      id: string,
      options: { to?: string; dryRun?: boolean; yes?: boolean } & OutputOptions,
    ) => {
      await withRulesAction(options, (format) =>
        runRulesPromoteCommand({
          id,
          format,
          ...(options.to !== undefined ? { to: options.to } : {}),
          dryRun: options.dryRun,
          yes: options.yes,
        }),
      );
    },
  );

rulesCommand
  .command("override <id>")
  .description("Change one field of a rule via a per-id override (keeps the preset rule's other fields)")
  .option("--severity <severity>", "warning or error")
  .option("--severity-floor <severity>", "Minimum severity (error or warning)")
  .option("--penalty <number>", "Numeric penalty weight")
  .option("--action <action>", "penalize or disqualify")
  .option("--message <message>", "Override the violation message")
  .option("--fix <text>", "Override the suggested fix")
  .option("--enabled <boolean>", "true to enable, false to disable")
  .option("--tier <tier>", "pattern, structural, or type-aware")
  .option("--when-type <predicate>", 'Type-aware tier: "returns <Type>" or "is <Type>"')
  .option("--pattern <pattern>", "Override the ast-grep pattern")
  .option("--kind <kind>", "Override the structural node kind")
  .option("--inside <kinds...>", "Override enclosing AST node kind(s)")
  .option("--has <kinds...>", "Override required descendant kind(s)")
  .option("--not <kinds...>", "Override forbidden descendant kind(s)")
  .option("--follows <kinds...>", "Override preceding sibling kind(s)")
  .option("--dry-run", "Preview the override without writing", false)
  .option("--yes", "Write the override into .perfgym.yaml", false)
  .option(...OUTPUT_OPTIONS[0])
  .option(...OUTPUT_OPTIONS[1])
  .action(
    async (
      id: string,
      options: {
        severity?: string;
        severityFloor?: string;
        penalty?: string;
        action?: string;
        message?: string;
        fix?: string;
        enabled?: string;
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
      } & OutputOptions,
    ) => {
      const parsedPenalty = options.penalty !== undefined ? Number(options.penalty) : undefined;
      let parsedEnabled: boolean | undefined;
      try {
        parsedEnabled =
          options.enabled === undefined
            ? undefined
            : parseBooleanOption("--enabled", options.enabled);
      } catch (error: unknown) {
        let formatter: OutputFormatter;
        try {
          formatter = resolveFormatter(options);
        } catch (fmtError: unknown) {
          fail(resolveFormatter({}), options, fmtError);
          return;
        }
        fail(formatter, options, error);
        return;
      }
      await withRulesAction(options, (format) =>
        runRulesOverrideCommand({
          id,
          format,
          ...(options.severity !== undefined ? { severity: options.severity } : {}),
          ...(options.severityFloor !== undefined ? { severityFloor: options.severityFloor } : {}),
          ...(parsedPenalty !== undefined ? { penalty: parsedPenalty } : {}),
          ...(options.action !== undefined ? { action: options.action } : {}),
          ...(options.message !== undefined ? { message: options.message } : {}),
          ...(options.fix !== undefined ? { fix: options.fix } : {}),
          ...(parsedEnabled !== undefined ? { enabled: parsedEnabled } : {}),
          ...(options.tier !== undefined ? { tier: options.tier } : {}),
          ...(options.whenType !== undefined ? { whenType: options.whenType } : {}),
          ...(options.pattern !== undefined ? { pattern: options.pattern } : {}),
          ...(options.kind !== undefined ? { kind: options.kind } : {}),
          ...(options.inside !== undefined ? { inside: options.inside } : {}),
          ...(options.has !== undefined ? { has: options.has } : {}),
          ...(options.not !== undefined ? { not: options.not } : {}),
          ...(options.follows !== undefined ? { follows: options.follows } : {}),
          dryRun: options.dryRun,
          yes: options.yes,
        }),
      );
    },
  );

rulesCommand
  .command("remove <id>")
  .description("Remove a local rule from .perfgym.yaml and delete its fixtures/trials")
  .option("--dry-run", "Preview removal without editing files", false)
  .option("--yes", "Confirm removing rule and fixtures", false)
  .option(...OUTPUT_OPTIONS[0])
  .option(...OUTPUT_OPTIONS[1])
  .action(
    async (id: string, options: { dryRun?: boolean; yes?: boolean } & OutputOptions) => {
      await withRulesAction(options, (format) =>
        runRulesRemoveCommand({
          id,
          format,
          dryRun: options.dryRun,
          yes: options.yes,
        }),
      );
    },
  );

function runFormattedSync(
  options: OutputOptions,
  run: (formatter: OutputFormatter) => void,
): void {
  let formatter: OutputFormatter;
  try {
    formatter = resolveFormatter(options);
  } catch (error: unknown) {
    fail(resolveFormatter({}), options, error);
    return;
  }
  applyColorPolicy(formatter, options);
  try {
    run(formatter);
  } catch (error: unknown) {
    fail(formatter, options, error);
  }
}

program
  .command("component")
  .description("Show configured component budgets, or evaluate them against collected metrics")
  .option("--metrics <file>", "Collected component-metrics JSON to evaluate budgets against")
  .option(...OUTPUT_OPTIONS[0])
  .option(...OUTPUT_OPTIONS[1])
  .action((options: OutputOptions & { metrics?: string }) => {
    runFormattedSync(options, (formatter) => {
      const res = runComponentCommand({ metricsPath: options.metrics });
      if (!res.passed) process.exitCode = 1;
      if (formatter.format === "json") {
        write(
          JSON.stringify(
            stripAnsiDeep({ markdown: res.markdown, passed: res.passed, penalty: res.penalty }),
            null,
            2,
          ),
        );
      } else {
        write(render(formatter, res.markdown, options));
      }
    });
  });

program
  .command("watch")
  .description("Watch target files and re-run evaluation on change (no commits)")
  .option(...OUTPUT_OPTIONS[0])
  .option(...OUTPUT_OPTIONS[1])
  .action((options: OutputOptions) => {
    runFormattedSync(options, (formatter) => {
      runWatchCommand({ format: formatter.format });
    });
  });

program
  .command("ci")
  .description("One-shot baseline compare for CI/PR comments")
  .option(...OUTPUT_OPTIONS[0])
  .option(...OUTPUT_OPTIONS[1])
  .action(async (options: OutputOptions) => {
    let formatter: OutputFormatter;
    try {
      formatter = resolveFormatter(options);
    } catch (error: unknown) {
      fail(resolveFormatter({}), options, error);
      return;
    }
    applyColorPolicy(formatter, options);
    try {
      const res = await runCiCommand();
      if (formatter.format === "json") {
        write(
          JSON.stringify(
            stripAnsiDeep({ passed: res.passed, exitCode: res.exitCode, markdown: res.markdown }),
            null,
            2,
          ),
        );
      } else {
        write(render(formatter, res.markdown, options));
      }
      process.exitCode = res.exitCode;
    } catch (error: unknown) {
      fail(formatter, options, error);
    }
  });

// ============================================================================
// `perfgym doctor` (ticket #125) — manifest drift report
// ============================================================================

program
  .command("doctor")
  .description("Check a scaffolded project for drift: stale gate/pack, lowered floors, missing pins")
  .option(
    "--registry",
    "Also check declared npm/pip pins against the registry (best-effort; never fails offline)",
    false,
  )
  .option(...OUTPUT_OPTIONS[0])
  .option(...OUTPUT_OPTIONS[1])
  .action(async (options: OutputOptions & { registry?: boolean }) => {
    let formatter: OutputFormatter;
    try {
      formatter = resolveFormatter(options);
    } catch (error: unknown) {
      fail(resolveFormatter({}), options, error);
      return;
    }

    await runLifecycle(formatter, options, async (format) => {
      const registryVersions =
        options.registry === true ? await fetchRegistryVersions(discoverDeclaredPins(process.cwd())) : undefined;
      return runDoctorCommand({
        format,
        ...(registryVersions === undefined ? {} : { registryVersions }),
      });
    });
  });

// ============================================================================
// `perfgym update` (ticket #128) — apply the shipped pack versions
// ============================================================================

program
  .command("update")
  .description("Update a scaffolded project to the pack versions this perfgym ships (preview by default)")
  .option("--dry-run", "Preview the update without writing (the default)", false)
  .option("-y, --yes", "Apply the update (never overwrites a local edit)", false)
  .option(...OUTPUT_OPTIONS[0])
  .option(...OUTPUT_OPTIONS[1])
  .action(async (options: { dryRun?: boolean; yes?: boolean } & OutputOptions) => {
    let formatter: OutputFormatter;
    try {
      formatter = resolveFormatter(options);
    } catch (error: unknown) {
      fail(resolveFormatter({}), options, error);
      return;
    }

    await runLifecycle(formatter, options, (format) =>
      Promise.resolve(
        runUpdateCommand({
          format,
          yes: options.yes === true,
          dryRun: options.dryRun === true,
        }),
      ),
    );
  });

export { program };
export * from "./coordinator/index.js";

let cliExecuted = false;

export async function runCli(argv: string[] = process.argv): Promise<void> {
  if (cliExecuted) return;
  cliExecuted = true;
  await program.parseAsync(argv);
}

function isDirectEntrypoint(metaUrl: string): boolean {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(metaUrl));
  } catch {
    return false;
  }
}

if (isDirectEntrypoint(import.meta.url)) {
  cliExecuted = true;
  // R8: the runtime binary path must NOT use the non-awaiting program.parse()
  // — async lifecycle actions would not be awaited here, so output/exitCode
  // can be lost. parseAsync keeps the same no-parse-on-import guarantee.
  await program.parseAsync(process.argv);
}
