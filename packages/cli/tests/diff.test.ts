import { describe, expect, it } from "vitest";
import { generateUnifiedDiff } from "../src/coordinator/diff.js";

describe("generateUnifiedDiff (#137)", () => {
  it("returns an empty string for identical texts", () => {
    expect(generateUnifiedDiff("a\nb\n", "a\nb\n")).toBe("");
  });

  it("renders a standard hunk with three lines of context", () => {
    const oldText = Array.from({ length: 10 }, (_, i) => `line ${i}`).join("\n") + "\n";
    const newText = oldText.replace("line 5", "line five");
    const diff = generateUnifiedDiff(oldText, newText, {
      fromLabel: "a/.perfgym.yaml",
      toLabel: "b/.perfgym.yaml",
    });
    expect(diff).toContain("--- a/.perfgym.yaml");
    expect(diff).toContain("+++ b/.perfgym.yaml");
    expect(diff).toContain("@@ -3,7 +3,7 @@");
    expect(diff).toContain("-line 5");
    expect(diff).toContain("+line five");
    // context lines around the change, not the whole file
    expect(diff).toContain(" line 2");
    expect(diff).toContain(" line 8");
    expect(diff).not.toContain(" line 0");
    expect(diff).not.toContain(" line 9");
  });

  it("splits distant changes into separate hunks", () => {
    const oldText = Array.from({ length: 40 }, (_, i) => `line ${i}`).join("\n") + "\n";
    const newText = oldText.replace("line 2", "line two").replace("line 35", "line thirty-five");
    const diff = generateUnifiedDiff(oldText, newText);
    expect(diff.match(/@@ /g)).toHaveLength(2);
  });

  it("handles pure insertions and deletions", () => {
    const inserted = generateUnifiedDiff("a\nb\n", "a\nnew\nb\n");
    expect(inserted).toContain("+new");
    const deleted = generateUnifiedDiff("a\nnew\nb\n", "a\nb\n");
    expect(deleted).toContain("-new");
  });

  it("normalises CRLF so a Windows config does not diff every line", () => {
    expect(generateUnifiedDiff("a\r\nb\r\n", "a\nb\n")).toBe("");
  });
});
