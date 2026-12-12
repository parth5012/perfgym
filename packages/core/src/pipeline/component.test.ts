import { describe, it, expect } from "vitest";
import { evaluateComponentBudget, evaluateComponentBudgets, componentPenalty } from "./component.js";
import type { ComponentMetric } from "./component.js";

const metric: ComponentMetric = { name: "Chart", renderDurationMs: 12, phase: "update", wastedRenders: 2 };

describe("component budgets", () => {
  it("passes within budget and fails over it", () => {
    expect(evaluateComponentBudget(metric, { name: "Chart", selector: "#c", metric: "render_duration_ms", threshold: 16 }).passed).toBe(true);
    expect(evaluateComponentBudget(metric, { name: "Chart", selector: "#c", metric: "render_duration_ms", threshold: 8 }).passed).toBe(false);
  });

  it("treats a missing metric as failed", () => {
    const [evaluation] = evaluateComponentBudgets([], [{ name: "Missing", selector: "#m", metric: "wasted_renders", threshold: 5 }]);
    expect(evaluation.passed).toBe(false);
  });

  it("sums the penalty of failed budgets", () => {
    const evaluations = evaluateComponentBudgets([metric], [
      { name: "Chart", selector: "#c", metric: "render_duration_ms", threshold: 8 },
      { name: "Chart", selector: "#c", metric: "wasted_renders", threshold: 5 },
    ]);
    expect(componentPenalty(evaluations)).toBe(10);
  });
});
