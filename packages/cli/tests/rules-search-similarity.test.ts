import { describe, expect, it } from "vitest";
import * as path from "node:path";
import {
  handleRulesSearch,
  NEAR_DUPLICATE_THRESHOLD,
  ruleSimilarity,
} from "../src/coordinator/rules.js";

const repoRoot = path.resolve(import.meta.dirname, "..", "..", "..");

describe("near-duplicate scoring in rules search (#137)", () => {
  const search = (query: string, exampleCode?: string) =>
    handleRulesSearch({
      cwd: repoRoot,
      query,
      ...(exampleCode !== undefined ? { exampleCode } : {}),
    });

  it("scores close ids/patterns above the near-duplicate threshold", () => {
    const fetchInLoop = search("fetch in loop");
    const fetchMatch = fetchInLoop.matches.find((m) => m.id === "no-fetch-in-loop");
    expect(fetchMatch).toBeDefined();
    expect(fetchMatch!.similarity).toBeGreaterThanOrEqual(NEAR_DUPLICATE_THRESHOLD);
    expect(fetchMatch!.nearDuplicate).toBe(true);

    const evalSearch = search("eval");
    const evalMatch = evalSearch.matches.find((m) => m.id === "no-dynamic-eval");
    expect(evalMatch?.nearDuplicate).toBe(true);
  });

  it("keeps unrelated queries below the threshold", () => {
    const res = search("zebra widget");
    expect(res.matches).toHaveLength(0);
    expect(
      ruleSimilarity("zebra widget", {
        id: "no-any-cast",
        source: "preset",
        severity: "error",
        penalty: 0,
        action: "disqualify",
        message: "Explicit any cast detected",
        pattern: "$_ as any",
      }),
    ).toBeLessThan(NEAR_DUPLICATE_THRESHOLD);
  });

  it("still boosts rules that actually match the pasted example", () => {
    const res = search("", "for (const url of urls) { await fetch(url); }");
    const match = res.matches.find((m) => m.id === "no-fetch-in-loop");
    expect(match?.matchesExample).toBe(true);
    expect(match?.exampleLines.length).toBeGreaterThan(0);
  });
});
