import { describe, expect, it } from "vitest";
import {
  applyFixes,
  checkFixSafety,
  expandFixTemplate,
  isFixTemplate,
} from "../src/fix.js";
import { parseAndMatchSpec } from "../src/matcher.js";

describe("isFixTemplate", () => {
  it("treats prose as a display hint and metavariables as a rewrite template", () => {
    expect(isFixTemplate("Use asyncCall instead")).toBe(false);
    expect(isFixTemplate("legacyCall($A)")).toBe(true);
    expect(isFixTemplate("wrap($$$ARGS)")).toBe(true);
  });
});

describe("applyFixes", () => {
  const spec = { pattern: "legacyCall($A)", fix: "modernCall($A)" };

  it("rewrites a single match with its metavariable", () => {
    const outcome = applyFixes(spec, "legacyCall(42);\n", "typescript");
    expect(outcome.error).toBeUndefined();
    expect(outcome.applied).toBe(1);
    expect(outcome.output).toBe("modernCall(42);\n");
  });

  it("expands multi metavariables", () => {
    const outcome = applyFixes(
      { pattern: "old($$$ARGS)", fix: "fresh($$$ARGS)" },
      "old(1, 2, 3);\n",
      "typescript",
    );
    expect(outcome.output).toBe("fresh(1, 2, 3);\n");
  });

  it("rewrites every match in one pass", () => {
    const outcome = applyFixes(spec, "legacyCall(1);\nlegacyCall(2);\n", "typescript");
    expect(outcome.applied).toBe(2);
    expect(outcome.output).toBe("modernCall(1);\nmodernCall(2);\n");
  });

  it("is a no-op when the pattern does not match", () => {
    const outcome = applyFixes(spec, "modernCall(1);\n", "typescript");
    expect(outcome.applied).toBe(0);
    expect(outcome.output).toBe("modernCall(1);\n");
  });

  it("reports a broken pattern instead of silently doing nothing", () => {
    const outcome = applyFixes(
      { pattern: "$$$", fix: "x" },
      "const a = 1;\n",
      "typescript",
    );
    expect(outcome.error).toBeDefined();
    expect(outcome.output).toBe("const a = 1;\n");
  });

  it("expands a template against a real ast-grep node", () => {
    const result = parseAndMatchSpec({ pattern: "legacyCall($A)" }, "legacyCall(7);", "typescript");
    expect(result.matches).toHaveLength(1);
    expect(expandFixTemplate("modernCall($A)", result.matches[0]!.node)).toBe("modernCall(7)");
  });

  it("rejects a template that references an uncaptured metavariable", () => {
    const outcome = applyFixes(
      { pattern: "legacyCall($A)", fix: "modernCall($B)" },
      "legacyCall(1);\n",
      "typescript",
    );
    expect(outcome.applied).toBe(0);
    expect(outcome.output).toBe("legacyCall(1);\n");
    expect(outcome.error).toContain("$B");
  });

  it("rejects a multi metavariable used where the pattern captures one node", () => {
    const outcome = applyFixes(
      { pattern: "legacyCall($A)", fix: "modernCall($$$A)" },
      "legacyCall(1);\n",
      "typescript",
    );
    expect(outcome.applied).toBe(0);
    expect(outcome.error).toContain("$$$A");
  });
});

describe("checkFixSafety", () => {
  it("accepts a fix that removes the match and is idempotent", () => {
    const safety = checkFixSafety(
      { pattern: "legacyCall($A)", fix: "modernCall($A)" },
      "const x = legacyCall(1);\n",
      "typescript",
    );
    expect(safety.passed).toBe(true);
    expect(safety.reLintMatches).toBe(0);
    expect(safety.secondApply.applied).toBe(0);
  });

  it("rejects a rewrite that leaves the output unparseable", () => {
    const safety = checkFixSafety(
      { pattern: "legacyCall($A)", fix: "modernCall($A" },
      "const x = legacyCall(1);\n",
      "typescript",
    );
    expect(safety.passed).toBe(false);
    expect(safety.reason).toBe("invalid-output");
    expect(safety.detail).toBeTruthy();
  });

  it("rejects a rewrite with an uncaptured metavariable", () => {
    const safety = checkFixSafety(
      { pattern: "legacyCall($A)", fix: "modernCall($B)" },
      "legacyCall(1);\n",
      "typescript",
    );
    expect(safety.passed).toBe(false);
    expect(safety.reason).toBe("error");
    expect(safety.firstApply.error).toContain("$B");
  });

  it("rejects an identity fix because the match survives", () => {
    const safety = checkFixSafety(
      { pattern: "legacyCall($A)", fix: "legacyCall($A)" },
      "legacyCall(1);\n",
      "typescript",
    );
    expect(safety.passed).toBe(false);
    expect(safety.reason).toBe("still-matches");
    expect(safety.reLintMatches).toBe(1);
  });

  it("rejects a fix that reproduces the pattern in another shape", () => {
    const safety = checkFixSafety(
      { pattern: "legacyCall($A)", fix: "legacyCall(wrap($A))" },
      "legacyCall(1);\n",
      "typescript",
    );
    expect(safety.passed).toBe(false);
    expect(safety.reason).toBe("still-matches");
  });
});
