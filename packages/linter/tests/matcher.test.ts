import { describe, expect, it } from "vitest";
import {
  compileRuleMatcher,
  matchCompiledRule,
  matchCompiledRulesOnRoot,
  parseAndMatch,
  parseAndMatchSpec,
  parseSource,
} from "../src/matcher.js";
import { loadDefaultRules } from "../src/rules.js";

describe("parseAndMatch", () => {
  it("matches console.log calls with line/column offsets", () => {
    const src = "const a = 1;\nconsole.log(a);\nconst b = 2;\n";
    const res = parseAndMatch("console.log($X)", src, "typescript");
    expect(res.error).toBeUndefined();
    expect(res.matches).toHaveLength(1);
    const m = res.matches[0];
    expect(m.line).toBe(1);
    expect(m.column).toBe(0);
    expect(m.endLine).toBe(1);
    expect(m.text).toContain("console.log");
  });

  it("returns multiple matches", () => {
    const src = "foo();\nbar();\nfoo();\n";
    const res = parseAndMatch("foo()", src, "javascript");
    expect(res.matches).toHaveLength(2);
  });

  it("matches fetch anywhere in a loop body via the inside relation", () => {
    const inside = ["for_in_statement", "for_statement"];
    for (const src of [
      "for (const url of urls) {\n  await fetch(url);\n}\n",
      "for (const url of urls) {\n  log(url);\n  await fetch(url);\n}\n",
      "for (const url of urls) {\n  await fetch(url);\n  log(url);\n}\n",
      "for (const url of urls) {\n  const r = await fetch(url);\n}\n",
    ]) {
      const res = parseAndMatch("fetch($$$ARGS)", src, "typescript", inside);
      expect(res.error).toBeUndefined();
      expect(res.matches).toHaveLength(1);
    }
  });

  it("does not match a fetch outside a loop", () => {
    const res = parseAndMatch("fetch($$$ARGS)", "await fetch(url);", "typescript", ["for_in_statement", "for_statement"]);
    expect(res.matches).toHaveLength(0);
  });

  it("the shipped catalog rule fires on every loop body shape", () => {
    const rule = loadDefaultRules().find((r) => r.id === "no-fetch-in-loop")!;
    expect(rule.inside).toBeDefined();
    for (const src of [
      "for (const url of urls) { fetch(url); }",
      "for (let url of urls) { await fetch(url); }",
      "for (const url of urls) { log(url); const r = await fetch(url); }",
      "for (let i = 0; i < 2; i++) { fetch(i); }",
      "while (pending) { await fetch(url); }",
      "do { fetch(url); } while (pending);",
    ]) {
      const res = parseAndMatch(rule.pattern!, src, "typescript", rule.inside);
      expect(res.error).toBeUndefined();
      expect(res.matches.length).toBeGreaterThan(0);
    }
  });

  it("returns empty matches for no match", () => {
    const res = parseAndMatch("baz()", "const x = 1;", "ts");
    expect(res.matches).toEqual([]);
    expect(res.error).toBeUndefined();
  });

  it("reports error instead of crashing on invalid language", () => {
    const res = parseAndMatch("foo()", "const x = 1;", "not-a-lang");
    expect(Array.isArray(res.matches)).toBe(true);
    expect(res.error).toBeDefined();
  });

  it("reports error on invalid pattern gracefully", () => {
    const res = parseAndMatch("$$$", "const x = 1;", "typescript");
    expect(Array.isArray(res.matches)).toBe(true);
    expect(res.error).toBeDefined();
  });

  it("micro-benchmark under 15ms for 500-line file", () => {
    const lines: string[] = [];
    for (let i = 0; i < 500; i++) {
      lines.push(`const v${i} = ${i};`);
    }
    // sprinkle a few matches
    lines[100] = "console.log(v100);";
    lines[400] = "console.log(v400);";
    const src = lines.join("\n");
    const start = performance.now();
    const res = parseAndMatch("console.log($X)", src, "typescript");
    const elapsed = performance.now() - start;
    expect(res.matches.length).toBe(2);
    expect(elapsed).toBeLessThan(15);
  });
});

describe("parseAndMatchSpec structural tier (#137)", () => {
  it("keeps the pattern-only fast path as a plain string matcher", () => {
    expect(compileRuleMatcher({ pattern: "foo($$$)" })).toBe("foo($$$)");
  });

  it("compiles kind-only, pattern+kind, and every relation", () => {
    expect(compileRuleMatcher({ kind: "call_expression" })).toEqual({
      rule: { kind: "call_expression" },
    });
    expect(
      compileRuleMatcher({
        pattern: "await $F($$$ARGS)",
        kind: "await_expression",
        inside: "for_statement",
        has: ["call_expression"],
        not: "try_statement",
        follows: ["expression_statement", "lexical_declaration"],
      }),
    ).toEqual({
      rule: {
        pattern: "await $F($$$ARGS)",
        kind: "await_expression",
        inside: { kind: "for_statement", stopBy: "end" },
        has: { kind: "call_expression", stopBy: "end" },
        not: { has: { kind: "try_statement", stopBy: "end" } },
        follows: {
          any: [{ kind: "expression_statement" }, { kind: "lexical_declaration" }],
        },
      },
    });
  });

  it("rejects a spec that selects nothing", () => {
    const res = parseAndMatchSpec({ inside: "for_statement" }, "for (;;) {}", "typescript");
    expect(res.matches).toEqual([]);
    expect(res.error).toContain("pattern or a kind");
  });

  it("matches a serial await inside a loop but not an await outside one", () => {
    const spec = {
      pattern: "await $F($$$ARGS)",
      inside: ["for_statement", "for_in_statement"],
    };
    const src = [
      "for (const u of users) { await db.find(u.id); }",
      "const all = await Promise.all(users.map((u) => db.find(u.id)));",
    ].join("\n");
    const res = parseAndMatchSpec(spec, src, "typescript");
    expect(res.error).toBeUndefined();
    expect(res.matches).toHaveLength(1);
    expect(res.matches[0]!.text).toContain("await db.find");
  });

  it("matches a loop that has an await and rejects one that does not", () => {
    const spec = { kind: "for_in_statement", has: "await_expression" };
    expect(
      parseAndMatchSpec(spec, "for (const u of users) { await load(u); }", "typescript").matches,
    ).toHaveLength(1);
    expect(
      parseAndMatchSpec(spec, "for (const u of users) { load(u); }", "typescript").matches,
    ).toHaveLength(0);
  });

  it("excludes nodes containing a forbidden descendant", () => {
    const spec = { kind: "for_in_statement", not: "await_expression" };
    expect(
      parseAndMatchSpec(spec, "for (const u of users) { await load(u); }", "typescript").matches,
    ).toHaveLength(0);
    expect(
      parseAndMatchSpec(spec, "for (const u of users) { load(u); }", "typescript").matches,
    ).toHaveLength(1);
  });

  it("matches only when the node follows the requested sibling kind", () => {
    const spec = { kind: "expression_statement", has: "call_expression", follows: "lexical_declaration" };
    const src = ["const x = 1;", "console.log(x);", "console.log(2);"].join("\n");
    const res = parseAndMatchSpec(spec, src, "typescript");
    expect(res.error).toBeUndefined();
    expect(res.matches).toHaveLength(1);
    expect(res.matches[0]!.text).toContain("console.log(x)");
  });

  it("filters matches with regex, notInside, and notInsidePattern arrays", () => {
    const regexRes = parseAndMatchSpec(
      { kind: "type_identifier", regex: "^Mutable(List|Map)$" },
      "const a: MutableList = 1; const b: List = 2; const c: MutableMap = 3;",
      "typescript",
    );
    expect(regexRes.error).toBeUndefined();
    expect(regexRes.matches.map((m) => m.text)).toEqual(["MutableList", "MutableMap"]);

    const notInsideRes = parseAndMatchSpec(
      { pattern: "foo($X)", notInside: "function_declaration" },
      "foo(1); function wrap() { foo(2); }",
      "typescript",
    );
    expect(notInsideRes.error).toBeUndefined();
    expect(notInsideRes.matches.map((m) => m.text)).toEqual(["foo(1)"]);

    const notInsidePatternRes = parseAndMatchSpec(
      {
        pattern: "bar($X)",
        notInsidePattern: ["safeA(() => { $$$BODY })", "safeB(() => { $$$BODY })"],
      },
      "bar(1); safeA(() => { bar(2); }); safeB(() => { bar(3); });",
      "typescript",
    );
    expect(notInsidePatternRes.error).toBeUndefined();
    expect(notInsidePatternRes.matches.map((m) => m.text)).toEqual(["bar(1)"]);
  });

  it("matchCompiledRule and matchCompiledRulesOnRoot evaluate multiple compiled specs on one SgRoot", () => {
    const src = "for (const u of users) { await fetch(u); }\nconst r = items.find().filter((x) => x);\n";
    const root = parseSource(src, "typescript");
    const specs = [
      { pattern: "fetch($$$ARGS)", inside: ["for_in_statement", "for_statement"] },
      { pattern: "$COLL.find().filter($FN)" },
      { pattern: "$$$" },
    ];
    const compiled = specs.map((s) => compileRuleMatcher(s));
    const batch = matchCompiledRulesOnRoot(compiled, root);

    expect(batch).toHaveLength(3);
    expect(batch[0]!.matches.map((m) => m.text)).toEqual(["fetch(u)"]);
    expect(batch[1]!.matches.map((m) => m.text)).toEqual(["items.find().filter((x) => x)"]);
    expect(batch[2]!.error).toBeDefined();

    const single = matchCompiledRule(compiled[0]!, root);
    expect(single.matches.map((m) => ({ line: m.line, text: m.text }))).toEqual(
      parseAndMatchSpec(specs[0]!, src, "typescript").matches.map((m) => ({ line: m.line, text: m.text })),
    );
  });
});
