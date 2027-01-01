import { describe, it, expect } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AstLinterEngine } from "../../../linter/src/index.js";
import { COMPOSE_LINT_RULES, detectMobileProfile } from "./profile.js";
import {
  ComposeRecompositionCollector,
  parseDexSize,
  parseLayoutTime,
  parseRecompositionCount,
} from "./collectors/index.js";

describe("detectMobileProfile", () => {
  it("exposes the Gradle invariant, three metrics, and Compose lint presets", () => {
    const root = mkdtempSync(join(tmpdir(), "mobile-"));
    try {
      writeFileSync(join(root, "build.gradle.kts"), "");
      const profile = detectMobileProfile(root);
      expect(profile.name).toBe("android-mobile");
      expect(profile.defaultInvariantCommand).toBe("./gradlew test");
      const names = profile.defaultMetricCommands.map((m) => m.name);
      expect(names).toContain("recomposition_count");
      expect(names).toContain("layout_time_ms");
      expect(names).toContain("dex_size_bytes");
      expect(profile.rulePresets).toEqual(COMPOSE_LINT_RULES.map((r) => r.id));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("Compose unstable-state AST rules", () => {
  it("flags unstable Kotlin/Compose patterns and ignores stable equivalents", async () => {
    const dir = mkdtempSync(join(tmpdir(), "compose-lint-"));
    try {
      const badFile = join(dir, "BadScreen.kt");
      const goodFile = join(dir, "GoodScreen.kt");
      writeFileSync(
        badFile,
        `
class BadState {
  var count = 0
}
@Composable
fun BadCard(items: MutableList<String>) {
  val state = mutableStateOf(0)
}
`,
      );
      writeFileSync(
        goodFile,
        `
class MyViewModel {
  val state = mutableStateOf(0)
}
class GoodState {
  val count = 0
  init { var initLocal = 0 }
  val computed = run { var runLocal = 1; runLocal }
  val lazyVal get() { var getLocal = 2; return getLocal }
  constructor() { var ctorLocal = 3 }
  @Composable
  fun GoodCard(items: List<String>, key: String) {
    val s1 = remember { mutableStateOf(0) }
    val s2 = remember(key) { mutableStateOf(0) }
    val s3 = rememberSaveable { mutableStateOf(0) }
    val s4 = rememberSaveable(key) { mutableStateOf(0) }
    var localCounter = 0
  }
}
`,
      );

      const engine = new AstLinterEngine(COMPOSE_LINT_RULES);
      const badResult = await engine.scan([badFile]);
      expect(badResult.scanErrors).toEqual([]);
      const badRuleIds = badResult.violations.map((v) => v.ruleId);
      expect(badRuleIds).toContain("compose-mutable-state-without-remember");
      expect(badRuleIds).toContain("compose-mutable-collection-param");
      expect(badRuleIds).toContain("compose-unstable-var-property");

      const goodResult = await engine.scan([goodFile]);
      expect(goodResult.scanErrors).toEqual([]);
      expect(goodResult.violations).toEqual([]);

      // Verify Kotlin rules do not run against TypeScript files.
      const tsFile = join(dir, "ignored.ts");
      writeFileSync(tsFile, "declare function mutableStateOf(n: number): number;\nexport const x = mutableStateOf(0);\n");
      const tsResult = await engine.scan([tsFile]);
      expect(tsResult.scanErrors).toEqual([]);
      expect(tsResult.violations).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("layout time parser", () => {
  it("parses the explicit metric and a generic ms line", () => {
    expect(parseLayoutTime("layout_time_ms: 12.5")).toBe(12.5);
    expect(parseLayoutTime("Layout took 8 ms")).toBe(8);
    expect(parseLayoutTime("nothing here")).toBe(0);
    expect(parseLayoutTime("layout unavailable\nbenchmark took 250 ms")).toBe(0);
  });
});

describe("compose and dex parsers", () => {
  it("parses recomposition_count including 0 and returns null when missing", async () => {
    expect(parseRecompositionCount("recomposition_count: 0")).toBe(0);
    expect(parseRecompositionCount("recomposition_count: 5")).toBe(5);
    expect(parseRecompositionCount("recompositions=3")).toBe(3);
    expect(parseRecompositionCount("nothing here")).toBeNull();

    const zeroCollector = new ComposeRecompositionCollector(`node -e "console.log('recomposition_count: 0')"`);
    const result = await zeroCollector.collect();
    expect(result.name).toBe("recomposition_count");
    expect(result.value).toBe(0);
  });

  it("prefers explicit dex_size_bytes over generic bytes lines and returns null when missing", () => {
    expect(parseDexSize("dex_size_bytes: 1234")).toBe(1234);
    expect(parseDexSize("classes.dex 999 bytes\ndex 2 files\ndex: 777\ndex_size_bytes: 1234")).toBe(1234);
    expect(parseDexSize("header: 999 bytes\ndex: 512")).toBe(512);
    expect(parseDexSize("classes.dex 4096 bytes")).toBe(4096);
    expect(parseDexSize("nothing here")).toBeNull();
  });
});
