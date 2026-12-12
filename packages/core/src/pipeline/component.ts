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
  /** Optional DOM selector; when present it must match the budget's selector. */
  selector?: string;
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
  // A duration/count cannot be negative: reject impossible measurements
  // instead of letting -999 pass a `<= threshold` budget.
  const passed = Number.isFinite(value) && value >= 0 && value <= budget.threshold;
  return { name: budget.name, passed, value, threshold: budget.threshold, penalty: passed ? 0 : 10 };
}

/**
 * Evaluate every configured budget against the collected component metrics
 * (Map 15, #94). Matching is by name (and selector when both sides carry
 * one); a budget with no matching metric is reported as failed. When several
 * metrics share a name (e.g. mount and update phases), the WORST one decides
 * so an over-budget phase can never be hidden by a passing one.
 */
export function evaluateComponentBudgets(
  metrics: ComponentMetric[],
  budgets: ComponentBudget[],
): ComponentEvaluation[] {
  return budgets.map((budget) => {
    const matching = metrics.filter(
      (m) =>
        m.name === budget.name &&
        (budget.selector === undefined || m.selector === undefined || m.selector === budget.selector),
    );
    if (matching.length === 0) {
      return { name: budget.name, passed: false, value: Number.POSITIVE_INFINITY, threshold: budget.threshold, penalty: 10 };
    }
    const evaluations = matching.map((metric) => evaluateComponentBudget(metric, budget));
    return evaluations.reduce((worst, e) => {
      if (!e.passed && worst.passed) return e;
      if (e.passed && !worst.passed) return worst;
      // Both pass or both fail: show the larger finite value, never a NaN
      // over a real over-budget measurement.
      const rank = (n: number) => (Number.isFinite(n) ? n : Number.NEGATIVE_INFINITY);
      return rank(e.value) > rank(worst.value) ? e : worst;
    });
  });
}

/** Total fitness penalty contributed by failed component budgets. */
export function componentPenalty(evaluations: ComponentEvaluation[]): number {
  return evaluations.reduce((sum, e) => sum + (e.passed ? 0 : e.penalty), 0);
}
