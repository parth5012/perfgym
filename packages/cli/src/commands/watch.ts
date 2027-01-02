import { existsSync, watch } from "node:fs";
import * as path from "node:path";
import { Effect } from "effect";
import { loadConfig, loadSession, resolveConfigRules } from "../engine.js";
import {
  ConfigError,
  EvaluationPipeline,
  createFormatter,
  matchesGlob,
  resolveCommandExecutor,
  runInvariantGate,
  type OutputFormat,
  type WorkspaceContext,
} from "../../../core/src/index.js";
import { AstLinterEngine, TypecheckGate } from "../../../linter/src/index.js";

export interface WatchOptions {
  cwd?: string;
  debounceMs?: number;
  samples?: number;
  format?: OutputFormat;
  onEvent?: (msg: string) => void;
}

/**
 * Derive the directory root to pass to `fs.watch` from a target glob.
 * Strips the first segment containing glob metacharacters (`*`, `?`, `{`, `[`)
 * so leading-wildcard or brace globs watch `"."` instead of throwing ENOENT.
 */
export function deriveWatchRoot(glob: string): string {
  const normalized = glob.replace(/\\/g, "/").replace(/^\.\//, "");
  const parts = normalized.split("/");
  const dirParts = parts.slice(0, -1);
  const staticParts: string[] = [];
  for (const part of dirParts) {
    if (!part || /[*?{[]/.test(part)) break;
    staticParts.push(part);
  }
  return staticParts.length > 0 ? staticParts.join("/") : ".";
}

/**
 * Drop watch roots already covered by a parent root (since `fs.watch` uses
 * `{ recursive: true }`). Treats `"."` as the ancestor of every relative root.
 */
export function dedupeWatchRoots(roots: Iterable<string>): string[] {
  const normalized = [
    ...new Set([...roots].map((r) => r.replace(/\\/g, "/").replace(/\/+$/, "") || ".")),
  ];
  if (normalized.includes(".")) {
    return ["."];
  }
  normalized.sort((a, b) => a.length - b.length || a.localeCompare(b));
  const kept: string[] = [];
  for (const root of normalized) {
    if (!kept.some((parent) => root === parent || root.startsWith(`${parent}/`))) {
      kept.push(root);
    }
  }
  return kept;
}

/**
 * Watch target files and re-run evaluation on change (Map 15, #97).
 *
 * Shares internals with `step`/`baseline` (`EvaluationPipeline`,
 * `runInvariantGate`, `AstLinterEngine`, `TypecheckGate`, `OutputFormatter`):
 * - When `.perfgym/state.json` carries a baseline, runs a read-only
 *   `EvaluationPipeline.evaluateStep` against the changed files and emits
 *   formatted feedback without mutating session state or committing.
 * - Without a baseline, falls back to the shared `runInvariantGate` seam.
 */
export function runWatchCommand(options: WatchOptions = {}): { stop: () => void } {
  const cwd = options.cwd ?? process.cwd();
  const debounceMs = options.debounceMs ?? 200;
  const samples = options.samples ?? 5;
  const formatter = createFormatter(options.format ?? "markdown");
  const log = options.onEvent ?? ((m: string) => console.log(m));

  let config: ReturnType<typeof loadConfig>;
  try {
    config = loadConfig(cwd);
  } catch (err) {
    if (err instanceof ConfigError && err.reason !== "missing") {
      throw err;
    }
    log(`watch: ${(err as Error).message}`);
    return { stop: () => {} };
  }

  const files = config.target.files;
  const executor = resolveCommandExecutor({
    backend: config.sandbox?.commandBackend ?? config.sandbox?.command_backend,
  });
  const configPath = path.join(cwd, ".perfgym.yaml");
  const rules = resolveConfigRules(config, configPath);
  const linter = new AstLinterEngine(rules, cwd, executor);
  const typechecker = new TypecheckGate(cwd, executor);
  const pipeline = new EvaluationPipeline(config, linter, typechecker, executor);

  const watchers: ReturnType<typeof watch>[] = [];
  let running = false;
  let stopped = false;
  let pendingFiles = new Set<string>();
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;

  const evaluateChanged = async (changedFiles: string[]) => {
    if (stopped || changedFiles.length === 0) return;
    if (running) {
      for (const f of changedFiles) pendingFiles.add(f);
      return;
    }
    running = true;
    try {
      const state = loadSession(cwd);
      if (state && Object.keys(state.baselineMetrics ?? {}).length > 0) {
        const primaryMetricName = config.metrics[0]?.name;
        const primaryBaselineDist = primaryMetricName
          ? state.baselineDistributions?.[primaryMetricName]
          : undefined;
        const context: WorkspaceContext = {
          runId: `watch-${Date.now()}`,
          workingDir: cwd,
          branchName: "watch",
          baseRef: "HEAD",
        };
        const existingFiles = changedFiles.filter((file) => existsSync(path.resolve(cwd, file)));
        if (existingFiles.length === 0) return;
        const evaluation = await pipeline.evaluateStep(context, existingFiles, {
          baseline: primaryBaselineDist,
          baselineMetrics: state.baselineMetrics,
          iteration: state.totalStepCount + 1,
          samples,
          ...(config.floorCoefficient !== undefined
            ? { floorCoefficient: config.floorCoefficient }
            : {}),
        });
        if (!stopped) {
          log(formatter.formatStep(evaluation, config));
        }
        return;
      }

      const res = await Effect.runPromise(
        runInvariantGate({
          command: config.invariants.command,
          cwd,
          timeoutMs: config.invariants.timeoutMs ?? 10000,
          executor,
        }),
      );
      if (!stopped) {
        if (formatter.format === "json") {
          log(formatter.formatTest(res));
        } else {
          log(res.passed ? "invariants: pass" : `invariants: fail\n${res.output}`);
        }
      }
    } catch (err: unknown) {
      if (!stopped) {
        if (formatter.format === "json") {
          log(formatter.formatError(err));
        } else {
          const detail =
            (err as { rawOutput?: string; stderr?: string; message?: string })?.rawOutput ??
            (err as { stderr?: string; message?: string })?.stderr ??
            (err as Error)?.message ??
            String(err);
          log(`invariants: fail\n${detail}`);
        }
      }
    } finally {
      running = false;
      if (!stopped && pendingFiles.size > 0) {
        const next = [...pendingFiles];
        pendingFiles = new Set<string>();
        void evaluateChanged(next);
      }
    }
  };

  const matchFiles = files.map((f: string) => f.replace(/\\/g, "/").replace(/^\.\//, ""));
  const roots = dedupeWatchRoots(matchFiles.map((f: string) => deriveWatchRoot(f)));
  try {
    for (const root of roots) {
      const watchDir = path.resolve(cwd, root);
      if (!existsSync(watchDir)) {
        throw new Error(`ENOENT: watch root does not exist: ${root}`);
      }
      const w = watch(watchDir, { recursive: true }, (_event, filename) => {
        if (!filename || stopped) return;
        const rel = filename.toString().replace(/\\/g, "/");
        const fullPath = root === "." ? rel : `${root}/${rel}`;
        if (!matchFiles.some((f: string) => matchesGlob(f, fullPath))) return;
        pendingFiles.add(fullPath);
        if (debounceTimer) clearTimeout(debounceTimer);
        debounceTimer = setTimeout(() => {
          const batch = [...pendingFiles];
          pendingFiles = new Set<string>();
          if (batch.length === 0) return;
          void evaluateChanged(batch);
        }, debounceMs);
      });
      watchers.push(w);
    }
  } catch (err) {
    for (const w of watchers) {
      w.close();
    }
    throw err;
  }

  return {
    stop: () => {
      stopped = true;
      if (debounceTimer) clearTimeout(debounceTimer);
      watchers.forEach((w) => w.close());
    },
  };
}
