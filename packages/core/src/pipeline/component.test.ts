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

  it("fails instead of treating a missing measurement as a passing zero", () => {
    const evaluations = evaluateComponentBudgets(
      [{ name: "Chart", renderDurationMs: Number.NaN, phase: "update", wastedRenders: Number.NaN }],
      [
        { name: "Chart", selector: "#c", metric: "render_duration_ms", threshold: 16 },
        { name: "Chart", selector: "#c", metric: "wasted_renders", threshold: 16 },
      ],
    );
    expect(evaluations.every((e) => !e.passed)).toBe(true);
  });

  it("preserves an explicit numeric zero", () => {
    expect(
      evaluateComponentBudget(
        { name: "Chart", renderDurationMs: 0, phase: "update", wastedRenders: 0 },
        { name: "Chart", selector: "#c", metric: "render_duration_ms", threshold: 0 },
      ).passed,
    ).toBe(true);
  });

  it("uses the worst phase when several metrics share a name", () => {
    const [evaluation] = evaluateComponentBudgets(
      [
        { name: "Chart", renderDurationMs: 2, phase: "mount", wastedRenders: 0 },
        { name: "Chart", renderDurationMs: 50, phase: "update", wastedRenders: 0 },
      ],
      [{ name: "Chart", selector: "#c", metric: "render_duration_ms", threshold: 8 }],
    );
    expect(evaluation.passed).toBe(false);
    expect(evaluation.value).toBe(50);
  });

  it("rejects an impossible negative measurement", () => {
    const [evaluation] = evaluateComponentBudgets(
      [{ name: "Chart", renderDurationMs: -999, phase: "update", wastedRenders: -5 }],
      [{ name: "Chart", selector: "#c", metric: "render_duration_ms", threshold: 0 }],
    );
    expect(evaluation.passed).toBe(false);
  });

  it("honours the selector when both sides carry one", () => {
    const [evaluation] = evaluateComponentBudgets(
      [{ name: "Chart", selector: "#other", renderDurationMs: 2, phase: "update", wastedRenders: 0 }],
      [{ name: "Chart", selector: "#c", metric: "render_duration_ms", threshold: 8 }],
    );
    expect(evaluation.passed).toBe(false);
  });
});
