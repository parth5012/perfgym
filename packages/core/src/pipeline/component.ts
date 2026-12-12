export interface ComponentBudget {
  name: string;
  selector: string;
  metric: "render_duration_ms" | "wasted_renders" | "phase_count";
  threshold: number;
}

export interface ComponentMetric {
  name: string;
  renderDurationMs: number;
  phase: "mount" | "update";
  wastedRenders: number;
  phaseCount?: number;
}

export interface ComponentEvaluation {
  name: string;
  passed: boolean;
  value: number;
  threshold: number;
  penalty: number;
}

export function evaluateComponentBudget(
  metric: ComponentMetric,
  budget: ComponentBudget,
): ComponentEvaluation {
  const value =
    budget.metric === "render_duration_ms"
      ? metric.renderDurationMs
      : budget.metric === "wasted_renders"
        ? metric.wastedRenders
        : budget.metric === "phase_count"
          ? (metric.phaseCount ?? Number.NaN)
          : metric.renderDurationMs;
  const passed = Number.isFinite(value) && value <= budget.threshold;
  return { name: budget.name, passed, value, threshold: budget.threshold, penalty: passed ? 0 : 10 };
}

/**
 * Evaluate every configured budget against the collected component metrics
 * (Map 15, #94). A budget with no matching metric is reported as failed with
 * the metric's default value so a missing collection never silently passes.
 */
export function evaluateComponentBudgets(
  metrics: ComponentMetric[],
  budgets: ComponentBudget[],
): ComponentEvaluation[] {
  return budgets.map((budget) => {
    const metric = metrics.find((m) => m.name === budget.name);
    if (!metric) {
      return { name: budget.name, passed: false, value: Number.POSITIVE_INFINITY, threshold: budget.threshold, penalty: 10 };
    }
    return evaluateComponentBudget(metric, budget);
  });
}

/** Total fitness penalty contributed by failed component budgets. */
export function componentPenalty(evaluations: ComponentEvaluation[]): number {
  return evaluations.reduce((sum, e) => sum + (e.passed ? 0 : e.penalty), 0);
}
