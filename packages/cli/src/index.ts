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
} from "./engine.js";
import { runOptimizationLoop } from "./commands/run.js";
import { runComponentCommand } from "./commands/component.js";
import { runWatchCommand } from "./commands/watch.js";
import { runCiCommand } from "./commands/ci.js";
import {
  runStatusCommand,
  runRollbackCommand,
  runTestCommand,
  runLintCommand,
  runBenchmarkCommand,
  parseStepNumber,
  type LifecycleCommandResult,
} from "./commands/lifecycle.js";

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

const resolveFormatter = (options: OutputOptions): OutputFormatter =>
  createFormatter(resolveFormat(options.format));

const program = new Command();

program
  .name("perfgym")
  .description("Autonomous Code Optimization & Linting Gym for AI Agents")
  .version("0.1.0");

program
  .command("init")
  .description("Initialize a .perfgym.yaml configuration file in current repository")
  .option("-f, --force", "Overwrite existing configuration if present", false)
  .option(...OUTPUT_OPTIONS[0])
  .option(...OUTPUT_OPTIONS[1])
  .action((options: { force?: boolean } & OutputOptions) => {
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
      const res = runInit({ force: options.force });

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
              },
              null,
              2,
            ),
            options,
          ),
        );
      } else {
        const summary = [
          "### ✨ PerfGym Configuration",
          "",
          `- **Status:** ${res.success ? "✅ Created" : "⚠️ Skipped"}`,
          `- **Config:** \`${res.configPath}\``,
          ...(res.config === undefined
            ? []
            : [
                `- **Target:** \`${res.config.target.name}\` (${res.config.target.language})`,
                `- **Metrics:** ${res.config.metrics.map((metric) => `\`${metric.name}\``).join(", ")}`,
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

    const samples = parseInt(options.samples, 10) || 5;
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

      const samples = parseInt(options.samples, 10) || 5;
      const minDelta = parseFloat(options.minDelta) || 2.5;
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
  .option("-i, --iterations <number>", "Maximum number of optimization iterations", "15")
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
        iterations: string;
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

      const iterations = parseInt(options.iterations, 10) || 15;
      const samples = parseInt(options.samples, 10) || 5;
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
          maxIterations: iterations,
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

    const samples = parseInt(options.samples, 10) || 5;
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

program
  .command("component")
  .description("Show configured component budgets, or evaluate them against collected metrics")
  .option("--metrics <file>", "Collected component-metrics JSON to evaluate budgets against")
  .option(...OUTPUT_OPTIONS[0])
  .option(...OUTPUT_OPTIONS[1])
  .action((options: OutputOptions & { metrics?: string }) => {
    let formatter: OutputFormatter;
    try {
      formatter = resolveFormatter(options);
    } catch (error: unknown) {
      fail(resolveFormatter({}), options, error);
      return;
    }
    applyColorPolicy(formatter, options);
    try {
      const res = runComponentCommand({ metricsPath: options.metrics });
      if (!res.passed) process.exitCode = 1;
      if (formatter.format === "json") {
        write(JSON.stringify({ markdown: res.markdown, passed: res.passed, penalty: res.penalty }, null, 2));
      } else {
        write(render(formatter, res.markdown, options));
      }
    } catch (error: unknown) {
      fail(formatter, options, error);
    }
  });

program
  .command("watch")
  .description("Watch target files and re-run invariants on change (no commits)")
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
    applyColorPolicy(formatter, options);
    try {
      runWatchCommand();
    } catch (error: unknown) {
      fail(formatter, options, error);
    }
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
        write(JSON.stringify({ passed: res.passed, exitCode: res.exitCode, markdown: res.markdown }, null, 2));
      } else {
        write(render(formatter, res.markdown, options));
      }
      process.exitCode = res.exitCode;
    } catch (error: unknown) {
      fail(formatter, options, error);
    }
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
