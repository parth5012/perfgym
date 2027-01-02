/**
 * @perfgym/mcp-server
 * Model Context Protocol (MCP) Server implementation over stdio JSON-RPC.
 *
 * The server is a thin JSON-RPC shim over the shared McpServerCoordinator
 * (Ticket #45): every tool call routes through a coordinator handler, which
 * owns sandbox locking and returns structured domain objects. This file only
 * projects those objects into per-tool JSON/markdown payloads at the edge.
 */

import * as readline from "node:readline";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { Effect } from "effect";
import {
  ConfigError,
  createFormatter,
  stripAnsi,
  type OutputFormat,
  type PerfGymConfig,
  type BenchmarkDistribution,
  GitWorktreeDriver,
  InMemorySandboxDriver,
} from "../../core/src/index.js";
import {
  loadSession,
  loadConfig,
  renderStructuredError,
  type PerfGymState,
} from "../../cli/src/engine.js";
import {
  McpServerCoordinator,
  type InvariantResult,
  type StatusReport,
  type LintOutcome,
  type BenchmarkOutcome,
} from "../../cli/src/coordinator/index.js";
import {
  formatRulesAddMarkdown,
  formatRulesFixMarkdown,
  formatRulesListMarkdown,
  formatRulesOverrideMarkdown,
  formatRulesPromoteMarkdown,
  formatRulesRemoveMarkdown,
  formatRulesSearchMarkdown,
  formatRulesShowMarkdown,
  formatRulesTestMarkdown,
  formatRulesTrialMarkdown,
} from "../../cli/src/commands/rules.js";
import type { RuleSeverity, RuleTier } from "../../linter/src/index.js";

/**
 * Every tool accepts an explicit response format. Agents are the primary MCP
 * consumer, so JSON is the default; markdown is for humans reading transcripts.
 */
const FORMAT_PROPERTY = {
  type: "string",
  enum: ["markdown", "json"],
  default: "json",
  description:
    'Response format: "json" (LLD §6.1, default) or "markdown" (LLD §6.2)',
} as const;

const resolveFormat = (args: Record<string, unknown>): OutputFormat =>
  // Unknown or missing values fall back to JSON rather than failing the call.
  args.format === "markdown" ? "markdown" : "json";

/**
 * Render a tool failure the way the CLI edge does (Ticket #51, AC2): JSON
 * takes the ONE shared structured document `{ error: { code, kind, message,
 * details } }` from `renderStructuredError` — never a stack, never ANSI —
 * while markdown keeps the human-readable formatter output.
 */
const renderToolError = (
  formatter: { format: OutputFormat; formatError: (error: unknown) => string },
  error: unknown,
): string =>
  formatter.format === "json" ? renderStructuredError(error) : formatter.formatError(error);

export interface McpTool {
  name: string;
  description: string;
  inputSchema: {
    type: "object";
    properties: Record<string, unknown>;
    required?: string[];
  };
}

export const PERFGYM_TOOLS: McpTool[] = [
  {
    name: "perfgym_baseline",
    description: "Inspects target configuration, invariant status, and current baseline score.",
    inputSchema: {
      type: "object",
      properties: {
        samples: {
          type: "number",
          description: "Number of benchmark samples to collect (default: 5)",
        },
        format: FORMAT_PROPERTY,
      },
    },
  },
  {
    name: "perfgym_step",
    description: "Runs evaluation on latest mutation and returns structured feedback (accepted, delta %, remaining AST warnings, revert reason).",
    inputSchema: {
      type: "object",
      properties: {
        files: {
          type: "array",
          items: { type: "string" },
          description: "Optional list of modified relative file paths to evaluate",
        },
        samples: {
          type: "number",
          description: "Number of benchmark samples to collect",
        },
        minDelta: {
          type: "number",
          description: "Minimum significance delta percentage threshold",
        },
        format: FORMAT_PROPERTY,
      },
    },
  },
  {
    name: "perfgym_rollback",
    description: "Manually restores the worktree to the last checkpoint (respects the sandbox lock).",
    inputSchema: {
      type: "object",
      properties: {
        format: FORMAT_PROPERTY,
      },
    },
  },
  {
    name: "perfgym_status",
    description: "Read-only session report: initialization, run id, current step, best fitness score, baseline/current metrics with deltas, step history, negative memory, and sandbox lock state.",
    inputSchema: {
      type: "object",
      properties: {
        format: FORMAT_PROPERTY,
      },
    },
  },
  {
    name: "perfgym_test",
    description: "Runs the invariant command (side-effect-free) and reports pass/fail with output and duration. Leaves the worktree and state untouched.",
    inputSchema: {
      type: "object",
      properties: {
        command: {
          type: "string",
          description: "Invariant command override (default: the configured invariants.command)",
        },
        timeoutMs: {
          type: "number",
          description: "Timeout in milliseconds for the invariant command",
        },
        samples: {
          type: "number",
          description: "Sample-count hint passed through to the coordinator (the invariant gate does not sample)",
        },
        format: FORMAT_PROPERTY,
      },
    },
  },
  {
    name: "perfgym_lint",
    description: "Runs AST pattern rules plus the tier-1 typecheck over target files and reports violations, total penalty, and disqualification (side-effect-free).",
    inputSchema: {
      type: "object",
      properties: {
        files: {
          type: "array",
          items: { type: "string" },
          description: "Optional list of relative file paths to lint (default: config target files)",
        },
        format: FORMAT_PROPERTY,
      },
    },
  },
  {
    name: "perfgym_benchmark",
    description: "Runs a configured metric benchmark with the pipeline's sampling and reports the distribution plus delta vs the stored baseline without updating state (side-effect-free).",
    inputSchema: {
      type: "object",
      properties: {
        metric: {
          type: "string",
          description: "Name of the configured metric to benchmark (default: the first configured metric)",
        },
        command: {
          type: "string",
          description: "Benchmark command override (default: the metric's configured command)",
        },
        samples: {
          type: "number",
          description: "Number of benchmark samples to collect",
        },
        format: FORMAT_PROPERTY,
      },
    },
  },
  {
    name: "perfgym_rules_list",
    description: "Lists effective merged lint rules (built-in presets + local config overrides). Side-effect-free and usable pre-init.",
    inputSchema: {
      type: "object",
      properties: {
        preset: {
          type: "string",
          description: "Optional preset name filter",
        },
        source: {
          type: "string",
          enum: ["preset", "override", "local", "all"],
          description: "Optional rule origin filter",
        },
        format: FORMAT_PROPERTY,
      },
    },
  },
  {
    name: "perfgym_rules_search",
    description: "Searches existing rules by keyword query and optional example code snippet (boosts rules already catching the snippet).",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Keyword query matched against id, message, pattern, and fix",
        },
        example: {
          type: "string",
          description: "Relative path to an example file to test against existing rules",
        },
        exampleCode: {
          type: "string",
          description: "Inline code snippet to test against existing rules",
        },
        format: FORMAT_PROPERTY,
      },
    },
  },
  {
    name: "perfgym_rules_show",
    description: "Shows complete metadata, fixtures, and last trial result for one rule id.",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          description: "Rule identifier to inspect",
        },
        format: FORMAT_PROPERTY,
      },
      required: ["id"],
    },
  },
  {
    name: "perfgym_rules_add",
    description: "Proves and adds a new pattern-tier AST rule plus bad/good fixtures. Defaults to dryRun:true (preview only); pass dryRun:false to write.",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          description: "Kebab-case rule identifier (e.g. 'no-sync-fs')",
        },
        pattern: {
          type: "string",
          description: "ast-grep pattern to match (optional when kind is given)",
        },
        kind: {
          type: "string",
          description: "Structural tier: required AST node kind (e.g. await_expression)",
        },
        message: {
          type: "string",
          description: "Violation message shown when pattern matches",
        },
        bad: {
          type: "string",
          description: "Bad example code snippet or relative file path (must trigger >=1 match)",
        },
        good: {
          type: "string",
          description: "Clean example code snippet or relative file path (must stay 0 matches)",
        },
        edgeFlag: {
          type: "string",
          description: "Optional edge-case snippet/file that must match",
        },
        edgeClean: {
          type: "string",
          description: "Optional edge-case snippet/file that must stay clean",
        },
        fix: {
          type: "string",
          description: "Optional fix guidance surfaced after the violation message",
        },
        severity: {
          type: "string",
          enum: ["warning", "error"],
          description: "Rule severity (default: warning)",
        },
        penalty: {
          type: "number",
          description: "Numeric penalty weight (default: 30)",
        },
        action: {
          type: "string",
          enum: ["penalize", "disqualify"],
          description: "Fitness action when triggered (default: penalize)",
        },
        language: {
          type: "string",
          description: "Optional ast-grep language override (typescript, tsx, javascript, jsx)",
        },
        tier: {
          type: "string",
          enum: ["pattern", "structural", "type-aware"],
          description: "Rule tier (default: pattern; structural/type-aware scaffold provisional)",
        },
        whenType: {
          type: "string",
          description: 'Type-aware tier predicate: "returns <Type>" or "is <Type>"',
        },
        inside: {
          type: "array",
          items: { type: "string" },
          description: "Optional enclosing AST node kinds for ast-grep inside matching",
        },
        has: {
          type: "array",
          items: { type: "string" },
          description: "Structural tier: the match must contain one of these AST kinds",
        },
        not: {
          type: "array",
          items: { type: "string" },
          description: "Structural tier: the match must NOT contain one of these AST kinds",
        },
        follows: {
          type: "array",
          items: { type: "string" },
          description: "Structural tier: the match must follow a sibling of one of these AST kinds",
        },
        dryRun: {
          type: "boolean",
          description: "Preview only when true or omitted (default: true). Pass false to write files and update .perfgym.yaml.",
        },
        format: FORMAT_PROPERTY,
      },
      required: ["id", "message", "bad"],
    },
  },
  {
    name: "perfgym_rules_test",
    description: "Tests a rule directly against its .perfgym-rules/<id>/ bad/good/edge fixtures using parseAndMatch.",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          description: "Rule identifier whose fixtures in .perfgym-rules/<id>/ should be verified",
        },
        format: FORMAT_PROPERTY,
      },
      required: ["id"],
    },
  },
  {
    name: "perfgym_rules_trial",
    description: "Runs a warn-only trial on target files comparing violation counts with and without the candidate rule and saves .perfgym/rule-trials/<id>.json.",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          description: "Rule identifier to trial",
        },
        files: {
          type: "array",
          items: { type: "string" },
          description: "Optional list of target files to scan during the trial",
        },
        format: FORMAT_PROPERTY,
      },
      required: ["id"],
    },
  },
  {
    name: "perfgym_rules_fix",
    description:
      "Applies a rule's fix template to target files (preview by default; pass apply:true to write after the safety checks pass).",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          description: "Rule identifier with a metavariable fix template",
        },
        files: {
          type: "array",
          items: { type: "string" },
          description: "Optional files to rewrite (defaults to the configured target files)",
        },
        apply: {
          type: "boolean",
          description: "Write the rewrites when true (default: preview only)",
        },
        format: FORMAT_PROPERTY,
      },
      required: ["id"],
    },
  },
  {
    name: "perfgym_rules_promote",
    description:
      "Turns a rule on for real: --to error enforces it in this project; --to pack graduates it into the built-in pack (requires a PerfGym checkout and yes:true to write).",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          description: "Rule identifier to promote",
        },
        to: {
          type: "string",
          enum: ["error", "pack"],
          description: 'Promotion target: "error" (this project) or "pack" (built-in pack)',
        },
        dryRun: {
          type: "boolean",
          description: "When true, preview promotion without writing (conflicts with yes: true)",
        },
        yes: {
          type: "boolean",
          description:
            'Required (true) to write when promoting to "pack"; conflicts with dryRun: true',
        },
        format: FORMAT_PROPERTY,
      },
      required: ["id", "to"],
    },
  },
  {
    name: "perfgym_rules_override",
    description:
      "Changes selected fields of a rule through one per-id override entry, keeping every other field inherited from the preset (defaults to a preview; pass yes:true to write).",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Rule identifier to override" },
        severity: {
          type: "string",
          enum: ["warning", "error"],
          description: "New severity for the rule",
        },
        severityFloor: {
          type: "string",
          enum: ["warning", "error"],
          description: "New minimum severity floor",
        },
        penalty: { type: "number", description: "New numeric penalty weight" },
        action: {
          type: "string",
          enum: ["penalize", "disqualify"],
          description: "New fitness action when the rule matches",
        },
        message: { type: "string", description: "New violation message" },
        fix: { type: "string", description: "New suggested fix" },
        enabled: { type: "boolean", description: "true to enable, false to disable" },
        tier: {
          type: "string",
          enum: ["pattern", "structural", "type-aware"],
          description: "New rule tier",
        },
        whenType: {
          type: "string",
          description: 'New type-aware predicate: "returns <Type>" or "is <Type>"',
        },
        pattern: { type: "string", description: "New ast-grep pattern" },
        kind: { type: "string", description: "New structural node kind" },
        inside: {
          type: "array",
          items: { type: "string" },
          description: "New enclosing AST node kind(s)",
        },
        has: {
          type: "array",
          items: { type: "string" },
          description: "New required descendant kind(s)",
        },
        not: {
          type: "array",
          items: { type: "string" },
          description: "New forbidden descendant kind(s)",
        },
        follows: {
          type: "array",
          items: { type: "string" },
          description: "New preceding sibling kind(s)",
        },
        dryRun: { type: "boolean", description: "Preview only when true (default)" },
        yes: { type: "boolean", description: "Write the override when true" },
        format: FORMAT_PROPERTY,
      },
      required: ["id"],
    },
  },
  {
    name: "perfgym_rules_remove",
    description: "Removes a local rule from .perfgym.yaml and cleans .perfgym-rules/<id>/ and saved trial verdict. Pass yes:true or dryRun:false to apply.",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          description: "Rule identifier to remove",
        },
        dryRun: {
          type: "boolean",
          description: "Preview only when true",
        },
        yes: {
          type: "boolean",
          description: "Set true (or dryRun:false) to apply removal",
        },
        format: FORMAT_PROPERTY,
      },
      required: ["id"],
    },
  },
];

// ---------------------------------------------------------------------------
// Edge markdown renderers (small, local — the coordinator never renders).
// ---------------------------------------------------------------------------

const renderStatusMarkdown = (report: StatusReport): string => {
  const lines = [
    "### 📈 Perfgym Status",
    "",
    `- **Initialized:** ${report.initialized ? "✅ Yes" : "❌ No"}`,
    `- **Session:** ${report.sessionStatus}`,
    `- **Run:** ${report.runId ?? "—"}`,
    `- **Base ref:** ${report.baseRef}`,
    `- **Current step:** ${report.currentStep}`,
    `- **Best fitness:** ${
      report.bestFitnessScore === null
        ? "—"
        : `${report.bestFitnessScore}${report.bestStep !== null ? ` (step ${report.bestStep})` : ""}`
    }`,
  ];
  const history =
    report.stepHistory.length === 0
      ? []
      : report.stepHistory
          .map((h) => `\`#${h.stepNumber} ${h.status}\``)
          .join(" → ");
  lines.push(`- **Step history:** ${report.stepHistory.length > 0 ? history : "— none —"}`);
  lines.push(
    `- **Sandbox lock:** ${
      report.lockState.locked
        ? `🔒 held by PID ${report.lockState.pid ?? "?"}${report.lockState.isStale ? " (stale)" : ""}`
        : "🔓 free"
    }`
  );
  return lines.join("\n");
};

const renderTestMarkdown = (result: InvariantResult): string =>
  [
    "### 🧪 Test",
    "",
    `- **Result:** ${result.passed ? "✅ Passed" : "❌ Failed"}`,
    `- **Duration:** ${result.durationMs}ms`,
    ...(result.output ? ["", "```", result.output, "```"] : []),
  ].join("\n");

const renderLintMarkdown = (outcome: LintOutcome): string => {
  const lines = [
    "### 🔍 Lint",
    "",
    `- **Result:** ${outcome.passed ? "✅ Passed" : "❌ Failed"}`,
    `- **Violations:** ${outcome.errorCount} error(s), ${outcome.warningCount} warning(s)`,
    `- **Total penalty:** ${outcome.totalPenalty}`,
  ];
  if (outcome.disqualified) {
    lines.push("", "🚫 Disqualified: a disqualify-action rule fired.");
  }
  if (outcome.violations.length > 0) {
    lines.push(
      "",
      // Bounded list: transcripts stay readable for big files.
      ...outcome.violations
        .slice(0, 10)
        .map(
          (v) =>
            `- **${v.ruleId}** \`${v.file}:${v.line}\` — ${v.message} (${v.severity}, penalty ${v.penalty})${v.fix ? ` — *Fix: ${v.fix}*` : ""}`
        )
    );
    if (outcome.violations.length > 10) {
      lines.push(`- … and ${outcome.violations.length - 10} more`);
    }
  }
  return lines.join("\n");
};

const renderBenchmarkMarkdown = (outcome: BenchmarkOutcome): string => {
  const lines = [
    "### ⏱️ Benchmark",
    "",
    `- **Metric:** \`${outcome.metricName}\` (${outcome.unit})`,
    `- **Value (p50):** ${outcome.currentValue}`,
  ];
  if (outcome.baselineValue !== undefined) {
    lines.push(
      `- **Baseline:** ${outcome.baselineValue}`,
      `- **Delta:** ${outcome.deltaPercent >= 0 ? "+" : ""}${outcome.deltaPercent}% ${
        outcome.improved ? "📈 improved" : "📉 regressed"
      }`
    );
  }
  return lines.join("\n");
};

export interface JsonRpcRequest {
  jsonrpc: string;
  id?: string | number | null;
  method: string;
  params?: Record<string, any>;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id?: string | number | null;
  result?: any;
  error?: {
    code: number;
    message: string;
    data?: any;
  };
}

export interface McpServerOptions {
  cwd?: string;
  stdin?: NodeJS.ReadableStream;
  stdout?: NodeJS.WritableStream;
}

export class PerfGymMcpServer {
  private cwd: string;

  constructor(options: McpServerOptions = {}) {
    this.cwd = options.cwd ?? process.cwd();
  }

  public async handleJsonRpcRequest(req: JsonRpcRequest): Promise<JsonRpcResponse> {
    const id = req.id ?? null;

    try {
      switch (req.method) {
        case "initialize": {
          return {
            jsonrpc: "2.0",
            id,
            result: {
              protocolVersion: "2024-11-05",
              capabilities: {
                tools: {},
              },
              serverInfo: {
                name: "perfgym-mcp-server",
                version: "0.1.0",
              },
            },
          };
        }

        case "notifications/initialized": {
          // JSON-RPC notifications do not expect a response
          return null as any;
        }

        case "tools/list": {
          return {
            jsonrpc: "2.0",
            id,
            result: {
              tools: PERFGYM_TOOLS,
            },
          };
        }

        case "tools/call": {
          const params = req.params ?? {};
          const toolName = params.name;
          const args = params.arguments ?? {};
          // Tool responses are already rendered through the shared formatter;
          // strip ANSI at the protocol boundary as a belt-and-braces guarantee.
          const outcome = await this.executeTool(toolName, args);
          const text = stripAnsi(outcome.text);

          return {
            jsonrpc: "2.0",
            id,
            result: {
              content: [
                {
                  type: "text",
                  text,
                },
              ],
              ...(outcome.isError === true ? { isError: true } : {}),
            },
          };
        }

        default: {
          return {
            jsonrpc: "2.0",
            id,
            error: {
              code: -32601,
              message: `Method not found: ${req.method}`,
            },
          };
        }
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        jsonrpc: "2.0",
        id,
        error: {
          code: -32000,
          message: msg,
        },
      };
    }
  }

  /**
   * Runs one tool call against a fresh McpServerCoordinator and releases any
   * sandbox lock the call acquired.
   *
   * A fresh coordinator re-reads config/state from disk on every call — the
   * same contract the engine had — and MCP tool calls are stateless: if the
   * coordinator is allowed to keep the session lock after step/baseline, the
   * next call (from the same server) would refuse with "lock busy" forever.
   *
   * R4: on a git workspace the coordinator must back onto a GitWorktreeDriver
   * (the same construction edge as the CLI lifecycle factory) so rollback
   * restores from durable git commits. The default in-memory driver keeps no
   * snapshots across stateless calls, which used to make rollback a
   * success-reporting no-op. Non-git workspaces stay on the in-memory driver.
   */
  private async withCoordinator(
    formatter: ReturnType<typeof createFormatter>,
    run: (coordinator: McpServerCoordinator) => Promise<{ text: string; isError?: boolean }>,
  ): Promise<{ text: string; isError?: boolean }> {
    let coordinator: McpServerCoordinator;
    let driver: GitWorktreeDriver | InMemorySandboxDriver;
    try {
      const targetGlobs = this.bestEffortConfig()?.target.files ?? ["src/**/*"];
      driver = fs.existsSync(path.join(this.cwd, ".git"))
        ? new GitWorktreeDriver({ repoRoot: this.cwd, allowedGlobs: targetGlobs })
        : new InMemorySandboxDriver({ allowedGlobs: targetGlobs });
      coordinator = new McpServerCoordinator({
        rootDir: this.cwd,
        driver,
      });
    } catch (err: unknown) {
      return { text: renderToolError(formatter, err), isError: true };
    }
    const sandbox = coordinator.getSandbox();
    try {
      const result = await run(coordinator);
      return result;
    } finally {
      try {
        if (sandbox.isLocked()) {
          await Effect.runPromise(sandbox.release());
        }
      } catch {
        // Best-effort cleanup: never mask the tool result with a release error.
      }
      // B1: teardown the worktree this stateless call created and delete its
      // eval branch. `sandbox.release()` only removes the lock — without a
      // teardown, every git-backed call leaked a `.perfgym/worktrees/` dir, a
      // `perfgym/eval-*` branch, and git worktree metadata. Only the driver
      // THIS call created is torn down (session flows go through
      // promoteAndCleanup instead and are not routed here).
      try {
        await this.teardownCallDriver(driver);
      } catch {
        // Best-effort cleanup.
      }
    }
  }

  /**
   * B1: removes the sandbox resources of one stateless tool call. No-op if
   * the call never acquired a worktree (driver never initialized).
   */
  private async teardownCallDriver(driver: unknown): Promise<void> {
    if (!(driver instanceof GitWorktreeDriver)) return;
    const context = driver.getContext();
    if (!context) return;

    try {
      await Effect.runPromise(driver.teardown());
    } finally {
      // The eval branch outlives the worktree removal — drop it (force: the
      // branch may hold step commits that rollback references by commit
      // hash, which remain reachable git objects).
      try {
        execFileSync("git", ["branch", "-D", context.branchName], {
          cwd: this.cwd,
          stdio: "ignore",
        });
      } catch {
        // Best-effort: don't mask the tool result with branch cleanup errors.
      }
    }
  }

  private bestEffortConfig(): PerfGymConfig | undefined {
    try {
      return loadConfig(this.cwd);
    } catch (err: unknown) {
      if (err instanceof ConfigError && err.reason === "missing") {
        // The tools must stay usable before `perfgym init` — config is optional.
        return undefined;
      }
      throw err;
    }
  }

  /**
   * Renders a tool response through the shared OutputFormatter seam.
   *
   * `isError` travels alongside the text so `tools/call` can set the MCP
   * `result.isError` flag: a formatted failure is still a failed tool call.
   */
  private async executeTool(
    name: string,
    args: Record<string, unknown>,
  ): Promise<{ text: string; isError?: boolean }> {
    const formatter = createFormatter(resolveFormat(args));

    switch (name) {
      case "perfgym_baseline": {
        const samples = typeof args.samples === "number" ? args.samples : undefined;
        // Reports the stored record when one exists and no re-run is requested;
        // otherwise records a fresh baseline through the coordinator (which
        // also owns the sandbox lock and writes the state record).
        const stored = samples === undefined ? loadSession(this.cwd) : null;

        return this.withCoordinator(formatter, async (coordinator) => {
          try {
            let state: PerfGymState;
            let distributions: Record<string, BenchmarkDistribution> | undefined;
            if (stored) {
              state = stored;
              distributions = stored.baselineDistributions;
            } else {
              const outcome = await coordinator.handleBaseline({ samples });
              state = outcome.state;
              distributions = outcome.distributions;
            }
            return this.projectBaseline(formatter, state, distributions);
          } catch (err: unknown) {
            return { text: renderToolError(formatter, err), isError: true };
          }
        });
      }

      case "perfgym_step": {
        const files = Array.isArray(args.files) ? (args.files as string[]) : undefined;
        const samples = typeof args.samples === "number" ? args.samples : undefined;
        const minDelta = typeof args.minDelta === "number" ? args.minDelta : undefined;

        return this.withCoordinator(formatter, async (coordinator) => {
          try {
            const evaluation = await coordinator.handleStep({ files, samples, minDelta });
            return { text: formatter.formatStep(evaluation, this.bestEffortConfig()) };
          } catch (err: unknown) {
            return { text: renderToolError(formatter, err), isError: true };
          }
        });
      }

      case "perfgym_rollback": {
        return this.withCoordinator(formatter, async (coordinator) => {
          try {
            const outcome = await coordinator.handleRollback();
            return {
              text: this.renderMessage(
                formatter,
                outcome.message,
              ),
            };
          } catch (err: unknown) {
            // Sessions without a baseline record or step history were always
            // roll-able via a bare working-tree reset, while the coordinator
            // refuses them by design ("No baseline found…/No step history…").
            // Keep that legacy path so uninitialized workspaces still reset.
            const msg = err instanceof Error ? err.message : String(err);
            const uninitialized =
              msg.includes("No baseline found in .perfgym/state.json") ||
              msg.includes("No step history found");
            if (uninitialized) {
              return this.resetWorkingTree(formatter);
            }
            return { text: renderToolError(formatter, err), isError: true };
          }
        });
      }

      case "perfgym_status": {
        return this.withCoordinator(formatter, async (coordinator) => {
          try {
            const report = await coordinator.handleStatus();
            return {
              text:
                formatter.format === "markdown"
                  ? renderStatusMarkdown(report)
                  : JSON.stringify(report, null, 2),
            };
          } catch (err: unknown) {
            return { text: renderToolError(formatter, err), isError: true };
          }
        });
      }

      case "perfgym_test": {
        const command = typeof args.command === "string" ? args.command : undefined;
        const timeoutMs = typeof args.timeoutMs === "number" ? args.timeoutMs : undefined;
        const samples = typeof args.samples === "number" ? args.samples : undefined;

        return this.withCoordinator(formatter, async (coordinator) => {
          try {
            const result = await coordinator.handleTest({ command, timeoutMs, samples });
            return {
              text:
                formatter.format === "markdown"
                  ? renderTestMarkdown(result)
                  : JSON.stringify(result, null, 2),
            };
          } catch (err: unknown) {
            return { text: renderToolError(formatter, err), isError: true };
          }
        });
      }

      case "perfgym_lint": {
        const files = Array.isArray(args.files) ? (args.files as string[]) : undefined;

        return this.withCoordinator(formatter, async (coordinator) => {
          try {
            const outcome = await coordinator.handleLint({ files });
            return {
              text:
                formatter.format === "markdown"
                  ? renderLintMarkdown(outcome)
                  : JSON.stringify(outcome, null, 2),
            };
          } catch (err: unknown) {
            return { text: renderToolError(formatter, err), isError: true };
          }
        });
      }

      case "perfgym_benchmark": {
        const metric = typeof args.metric === "string" ? args.metric : undefined;
        const command = typeof args.command === "string" ? args.command : undefined;
        const samples = typeof args.samples === "number" ? args.samples : undefined;

        return this.withCoordinator(formatter, async (coordinator) => {
          try {
            const outcome = await coordinator.handleBenchmark({ metric, command, samples });
            return {
              text:
                formatter.format === "markdown"
                  ? renderBenchmarkMarkdown(outcome)
                  : JSON.stringify(outcome, null, 2),
            };
          } catch (err: unknown) {
            return { text: renderToolError(formatter, err), isError: true };
          }
        });
      }

      case "perfgym_rules_list": {
        return this.withRulesCoordinator(formatter, async (coordinator) => {
          const outcome = coordinator.handleRulesList({
            ...(typeof args.preset === "string" ? { preset: args.preset } : {}),
            ...(typeof args.source === "string"
              ? { source: args.source as "preset" | "override" | "local" | "all" }
              : {}),
          });
          return {
            text:
              formatter.format === "markdown"
                ? formatRulesListMarkdown(outcome)
                : JSON.stringify(outcome, null, 2),
          };
        });
      }

      case "perfgym_rules_search": {
        return this.withRulesCoordinator(formatter, async (coordinator) => {
          const outcome = coordinator.handleRulesSearch({
            ...(typeof args.query === "string" ? { query: args.query } : {}),
            ...(typeof args.example === "string" ? { example: args.example } : {}),
            ...(typeof args.exampleCode === "string" ? { exampleCode: args.exampleCode } : {}),
          });
          return {
            text:
              formatter.format === "markdown"
                ? formatRulesSearchMarkdown(outcome)
                : JSON.stringify(outcome, null, 2),
          };
        });
      }

      case "perfgym_rules_show": {
        return this.withRulesCoordinator(formatter, async (coordinator) => {
          const outcome = coordinator.handleRulesShow({
            id: typeof args.id === "string" ? args.id : "",
          });
          return {
            text:
              formatter.format === "markdown"
                ? formatRulesShowMarkdown(outcome)
                : JSON.stringify(outcome, null, 2),
          };
        });
      }

      case "perfgym_rules_add": {
        return this.withRulesCoordinator(formatter, async (coordinator) => {
          const dryRun = args.dryRun !== false;
          const outcome = coordinator.handleRulesAdd({
            id: typeof args.id === "string" ? args.id : "",
            ...(typeof args.pattern === "string" ? { pattern: args.pattern } : {}),
            ...(typeof args.kind === "string" ? { kind: args.kind } : {}),
            message: typeof args.message === "string" ? args.message : "",
            bad: typeof args.bad === "string" ? args.bad : "",
            ...(typeof args.good === "string" ? { good: args.good } : {}),
            ...(typeof args.edgeFlag === "string" ? { edgeFlag: args.edgeFlag } : {}),
            ...(typeof args.edgeClean === "string" ? { edgeClean: args.edgeClean } : {}),
            ...(typeof args.fix === "string" ? { fix: args.fix } : {}),
            ...(typeof args.severity === "string" ? { severity: args.severity as RuleSeverity } : {}),
            ...(typeof args.penalty === "number" ? { penalty: args.penalty } : {}),
            ...(typeof args.action === "string"
              ? { action: args.action as "disqualify" | "penalize" }
              : {}),
            ...(typeof args.language === "string" ? { language: args.language } : {}),
            ...(typeof args.tier === "string" ? { tier: args.tier as RuleTier } : {}),
            ...(typeof args.whenType === "string" ? { whenType: args.whenType } : {}),
            ...(Array.isArray(args.inside) ? { inside: args.inside as string[] } : {}),
            ...(Array.isArray(args.has) ? { has: args.has as string[] } : {}),
            ...(Array.isArray(args.not) ? { not: args.not as string[] } : {}),
            ...(Array.isArray(args.follows) ? { follows: args.follows as string[] } : {}),
            dryRun,
            yes: !dryRun,
          });
          return {
            text:
              formatter.format === "markdown"
                ? formatRulesAddMarkdown(outcome)
                : JSON.stringify(outcome, null, 2),
          };
        });
      }

      case "perfgym_rules_test": {
        return this.withRulesCoordinator(formatter, async (coordinator) => {
          const outcome = coordinator.handleRulesTest({
            id: typeof args.id === "string" ? args.id : "",
          });
          return {
            text:
              formatter.format === "markdown"
                ? formatRulesTestMarkdown(outcome)
                : JSON.stringify(outcome, null, 2),
          };
        });
      }

      case "perfgym_rules_trial": {
        return this.withRulesCoordinator(formatter, async (coordinator) => {
          const files = Array.isArray(args.files) ? (args.files as string[]) : undefined;
          const outcome = await coordinator.handleRulesTrial({
            id: typeof args.id === "string" ? args.id : "",
            ...(files ? { files } : {}),
          });
          return {
            text:
              formatter.format === "markdown"
                ? formatRulesTrialMarkdown(outcome)
                : JSON.stringify(outcome, null, 2),
          };
        });
      }

      case "perfgym_rules_fix": {
        return this.withRulesCoordinator(formatter, async (coordinator) => {
          const files = Array.isArray(args.files) ? (args.files as string[]) : undefined;
          const outcome = coordinator.handleRulesFix({
            id: typeof args.id === "string" ? args.id : "",
            ...(files ? { files } : {}),
            apply: args.apply === true,
          });
          return {
            text:
              formatter.format === "markdown"
                ? formatRulesFixMarkdown(outcome)
                : JSON.stringify(outcome, null, 2),
          };
        });
      }

      case "perfgym_rules_promote": {
        return this.withRulesCoordinator(formatter, async (coordinator) => {
          // Pack graduation is a repo-wide change: preview unless the caller
          // explicitly passes yes:true (or dryRun:false for backward compat).
          // Passing both dryRun:true and yes:true is forwarded so the
          // coordinator's validateDryRunAndYes fails loudly with
          // RuleValidationError. The project-level promotion keeps its v0
          // default (apply unless dryRun:true).
          const isPack = args.to === "pack";
          let dryRun: boolean;
          let yes: boolean;
          if (args.dryRun === true && args.yes === true) {
            dryRun = true;
            yes = true;
          } else if (isPack) {
            const shouldWrite = args.yes === true || args.dryRun === false;
            dryRun = !shouldWrite;
            yes = shouldWrite;
          } else {
            dryRun = args.dryRun === true;
            yes = args.dryRun !== true;
          }
          const outcome = coordinator.handleRulesPromote({
            id: typeof args.id === "string" ? args.id : "",
            to: typeof args.to === "string" ? args.to : "",
            dryRun,
            yes,
          });
          return {
            text:
              formatter.format === "markdown"
                ? formatRulesPromoteMarkdown(outcome)
                : JSON.stringify(outcome, null, 2),
          };
        });
      }

      case "perfgym_rules_override": {
        return this.withRulesCoordinator(formatter, async (coordinator) => {
          const yes = args.yes === true || args.dryRun === false;
          const dryRun = args.dryRun === true ? true : !yes;
          const outcome = coordinator.handleRulesOverride({
            id: typeof args.id === "string" ? args.id : "",
            ...(typeof args.severity === "string"
              ? { severity: args.severity as RuleSeverity }
              : {}),
            ...(typeof args.severityFloor === "string"
              ? { severityFloor: args.severityFloor as RuleSeverity }
              : {}),
            ...(typeof args.penalty === "number" ? { penalty: args.penalty } : {}),
            ...(typeof args.action === "string"
              ? { action: args.action as "disqualify" | "penalize" }
              : {}),
            ...(typeof args.message === "string" ? { message: args.message } : {}),
            ...(typeof args.fix === "string" ? { fix: args.fix } : {}),
            ...(typeof args.enabled === "boolean" ? { enabled: args.enabled } : {}),
            ...(typeof args.tier === "string" ? { tier: args.tier as RuleTier } : {}),
            ...(typeof args.whenType === "string" ? { whenType: args.whenType } : {}),
            ...(typeof args.pattern === "string" ? { pattern: args.pattern } : {}),
            ...(typeof args.kind === "string" ? { kind: args.kind } : {}),
            ...(Array.isArray(args.inside) ? { inside: args.inside as string[] } : {}),
            ...(Array.isArray(args.has) ? { has: args.has as string[] } : {}),
            ...(Array.isArray(args.not) ? { not: args.not as string[] } : {}),
            ...(Array.isArray(args.follows) ? { follows: args.follows as string[] } : {}),
            dryRun,
            yes,
          });
          return {
            text:
              formatter.format === "markdown"
                ? formatRulesOverrideMarkdown(outcome)
                : JSON.stringify(outcome, null, 2),
          };
        });
      }

      case "perfgym_rules_remove": {
        return this.withRulesCoordinator(formatter, async (coordinator) => {
          const yes = args.yes === true || args.dryRun === false;
          const dryRun = args.dryRun === true ? true : !yes;
          const outcome = coordinator.handleRulesRemove({
            id: typeof args.id === "string" ? args.id : "",
            dryRun,
            yes,
          });
          return {
            text:
              formatter.format === "markdown"
                ? formatRulesRemoveMarkdown(outcome)
                : JSON.stringify(outcome, null, 2),
          };
        });
      }

      default:
        throw new Error(`Unknown tool: ${name}`);
    }
  }

  private async withRulesCoordinator(
    formatter: ReturnType<typeof createFormatter>,
    run: (coordinator: McpServerCoordinator) => Promise<{ text: string; isError?: boolean }>,
  ): Promise<{ text: string; isError?: boolean }> {
    try {
      const coordinator = new McpServerCoordinator({ rootDir: this.cwd });
      return await run(coordinator);
    } catch (err: unknown) {
      return { text: renderToolError(formatter, err), isError: true };
    }
  }

  /**
   * Projects the baseline session into the per-tool payload. Kept at the
   * edge so the coordinator's BaselineOutcome works for both the freshly
   * recorded and the stored-report paths with today's exact output shape.
   */
  private projectBaseline(
    formatter: ReturnType<typeof createFormatter>,
    state: PerfGymState,
    distributions: Record<string, BenchmarkDistribution> | undefined,
  ): { text: string } {
    const config = this.bestEffortConfig();
    const primaryName = config?.metrics[0]?.name;
    const primaryDistribution =
      primaryName === undefined ? undefined : distributions?.[primaryName];

    if (formatter.format === "markdown") {
      const body =
        primaryDistribution === undefined
          ? "### 📊 Baseline Recorded"
          : formatter.formatBaseline(primaryDistribution, config);
      return {
        text: `${body}\n\n- **Target:** \`${state.targetName}\`\n- **Invariants:** ${
          state.invariantsPassed ? "✅ Passed" : "❌ Failed"
        }`,
      };
    }

    const baselineDoc =
      primaryDistribution === undefined
        ? { status: "BASELINE" }
        : (JSON.parse(formatter.formatBaseline(primaryDistribution, config)) as Record<
            string,
            unknown
          >);

    const document = {
      ...baselineDoc,
      targetName: state.targetName,
      invariantsPassed: state.invariantsPassed,
      baselineMetrics: state.baselineMetrics,
      bestFitnessScore: Number.isFinite(state.bestFitnessScore)
        ? state.bestFitnessScore
        : null,
      ...(config === undefined
        ? {}
        : {
            config: {
              target: config.target,
              metrics: config.metrics.map((m) => ({
                name: m.name,
                goal: m.goal,
                weight: m.weight,
              })),
            },
          }),
    };

    return { text: JSON.stringify(document, null, 2) };
  }

  /**
   * Lifecycle messages (rollback) have no LLD schema and no formatter method;
   * render them consistently in whichever mode the caller asked for.
   */
  private renderMessage(formatter: { format: OutputFormat }, message: string): string {
    return formatter.format === "markdown"
      ? `### ✅ Rollback\n\n${message}`
      : JSON.stringify({ status: "ok", message }, null, 2);
  }

  /**
   * Legacy fallback for uninitialized workspaces: a bare reset to HEAD.
   * The coordinator owns rollback for real sessions (lock-aware); this path
   * only exists to preserve the pre-coordinator behaviour.
   */
  private resetWorkingTree(formatter: ReturnType<typeof createFormatter>): {
    text: string;
    isError?: boolean;
  } {
    try {
      execFileSync("git", ["reset", "--hard", "HEAD"], {
        cwd: this.cwd,
        stdio: "ignore",
      });
      execFileSync("git", ["clean", "-ffd"], {
        cwd: this.cwd,
        stdio: "ignore",
      });
      return {
        text: this.renderMessage(
          formatter,
          "Rollback completed. Working tree restored to HEAD.",
        ),
      };
    } catch (err: unknown) {
      return {
        text: renderToolError(
          formatter,
          new Error(`Rollback failed: ${err instanceof Error ? err.message : String(err)}`)
        ),
        isError: true,
      };
    }
  }

  public listen(
    stdin: NodeJS.ReadableStream = process.stdin,
    stdout: NodeJS.WritableStream = process.stdout
  ): void {
    const rl = readline.createInterface({
      input: stdin,
      terminal: false,
    });

    rl.on("line", async (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;

      try {
        const req = JSON.parse(trimmed) as JsonRpcRequest;
        const res = await this.handleJsonRpcRequest(req);
        if (res !== null && res !== undefined) {
          stdout.write(JSON.stringify(res) + "\n");
        }
      } catch {
        const errRes: JsonRpcResponse = {
          jsonrpc: "2.0",
          id: null,
          error: {
            code: -32700,
            message: "Parse error",
          },
        };
        stdout.write(JSON.stringify(errRes) + "\n");
      }
    });
  }
}

let mcpStarted = false;

export function startMcpServer(): void {
  if (mcpStarted) return;
  mcpStarted = true;
  const server = new PerfGymMcpServer();
  server.listen();
}

function isDirectEntrypoint(metaUrl: string): boolean {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(metaUrl));
  } catch {
    return false;
  }
}

// When executed directly as entrypoint:
if (isDirectEntrypoint(import.meta.url)) {
  startMcpServer();
}
