import { readFileSync } from "node:fs";
import { loadConfig } from "../engine.js";
import type { PerfGymConfig, ComponentMetric, ComponentBudget } from "../../../core/src/index.js";
import { ConfigError, evaluateComponentBudgets, componentPenalty } from "../../../core/src/index.js";

export interface ComponentCommandOptions {
  /** Path to a collected component-metrics JSON file (Map 15, #94). */
  metricsPath?: string;
}

export interface ComponentCommandResult {
  markdown: string;
  passed: boolean;
  penalty: number;
}

interface RawComponentMetric {
  name: unknown;
  selector?: string;
  renderDurationMs?: number;
  render_duration_ms?: number;
  phase?: string;
  wastedRenders?: number;
  wasted_renders?: number;
  phaseCount?: number;
  phase_count?: number;
}

function measurement(value: unknown): number {
  if (typeof value === "number") return Number.isFinite(value) ? value : Number.NaN;
  // Decimal numeric strings only: Number("0x10") and Number("") must not pass.
  if (typeof value === "string" && /^-?\d+(?:\.\d+)?$/.test(value.trim())) {
    return Number(value);
  }
  // Booleans, arrays, objects, hex/empty strings and null are not measurements.
  return Number.NaN;
}

function readMetrics(path: string): ComponentMetric[] {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    throw new Error(`invalid JSON: ${(err as Error).message}`, { cause: err });
  }
  const list: RawComponentMetric[] = Array.isArray(raw)
    ? (raw as RawComponentMetric[])
    : Array.isArray((raw as { components?: unknown })?.components)
      ? ((raw as { components: RawComponentMetric[] }).components)
      : [];
  return list.map((m) => {
    const phaseCount = m.phaseCount ?? m.phase_count;
    return {
      name: String(m.name),
      ...(m.selector !== undefined ? { selector: String(m.selector) } : {}),
      // Absent/null/invalid stays NaN (and fails the budget) instead of
      // becoming a passing zero; an explicit numeric 0 is preserved.
      renderDurationMs: measurement(m.renderDurationMs ?? m.render_duration_ms),
      phase: m.phase === "mount" ? "mount" : "update",
      wastedRenders: measurement(m.wastedRenders ?? m.wasted_renders),
      ...(phaseCount !== undefined ? { phaseCount: measurement(phaseCount) } : {}),
    };
  });
}

export function runComponentCommand(options: ComponentCommandOptions = {}): ComponentCommandResult {
  let config: PerfGymConfig;
  try {
    config = loadConfig();
  } catch (err) {
    if (err instanceof ConfigError && err.reason !== "missing") {
      throw err;
    }
    // An explicit evaluation request must not report success just because
    // there is no .perfgym.yaml to evaluate against.
    const failed = Boolean(options.metricsPath);
    return { markdown: `Component monitoring unavailable: ${(err as Error).message}`, passed: !failed, penalty: 0 };
  }
  const components: ComponentBudget[] = config?.components ?? [];
  if (!components.length) {
    // An explicit evaluation with nothing configured must not report success.
    const failed = Boolean(options.metricsPath);
    return {
      markdown: "No component budgets configured. Add `components:` to .perfgym.yaml.",
      passed: !failed,
      penalty: 0,
    };
  }
  if (!options.metricsPath) {
    const lines = ["### Component Budgets", "", ...components.map((c) => `- ${c.name} (${c.selector}): ${c.metric} <= ${c.threshold}`)];
    lines.push("", "Pass `--metrics <file>` to evaluate the budgets against collected metrics.");
    return { markdown: lines.join("\n"), passed: true, penalty: 0 };
  }

  let metrics: ComponentMetric[];
  try {
    metrics = readMetrics(options.metricsPath);
  } catch (err) {
    return { markdown: `Component metrics unreadable: ${(err as Error).message}`, passed: false, penalty: 0 };
  }
  const evaluations = evaluateComponentBudgets(metrics, components);
  const penalty = componentPenalty(evaluations);
  const passed = evaluations.every((e) => e.passed);
  const lines = [
    "### Component Budgets",
    "",
    "| Component | Value | Budget | Result |",
    "|---|---:|---:|---|",
    ...evaluations.map(
      (e) => `| ${e.name} | ${Number.isFinite(e.value) ? e.value : "missing"} | ${e.threshold} | ${e.passed ? "✅ pass" : "❌ fail"} |`,
    ),
    "",
    `Fitness penalty: ${penalty}`,
  ];
  return { markdown: lines.join("\n"), passed, penalty };
}
