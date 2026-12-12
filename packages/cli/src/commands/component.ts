import { readFileSync } from "node:fs";
import { loadConfig } from "../engine.js";
import type { PerfGymConfig, ComponentMetric, ComponentBudget } from "../../../core/src/index.js";
import { evaluateComponentBudgets, componentPenalty } from "../../../core/src/index.js";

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
  renderDurationMs?: number;
  render_duration_ms?: number;
  phase?: string;
  wastedRenders?: number;
  wasted_renders?: number;
  phaseCount?: number;
  phase_count?: number;
}

function readMetrics(path: string): ComponentMetric[] {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    throw new Error(`invalid JSON: ${(err as Error).message}`);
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
      renderDurationMs: Number(m.renderDurationMs ?? m.render_duration_ms ?? 0),
      phase: m.phase === "mount" ? "mount" : "update",
      wastedRenders: Number(m.wastedRenders ?? m.wasted_renders ?? 0),
      ...(phaseCount !== undefined ? { phaseCount: Number(phaseCount) } : {}),
    };
  });
}

export function runComponentCommand(options: ComponentCommandOptions = {}): ComponentCommandResult {
  let config: PerfGymConfig;
  try {
    config = loadConfig();
  } catch (err) {
    return { markdown: `Component monitoring unavailable: ${(err as Error).message}`, passed: true, penalty: 0 };
  }
  const components: ComponentBudget[] = config?.components ?? [];
  if (!components.length) {
    return { markdown: "No component budgets configured. Add `components:` to .perfgym.yaml.", passed: true, penalty: 0 };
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
