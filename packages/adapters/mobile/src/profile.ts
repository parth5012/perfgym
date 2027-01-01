import { existsSync } from "node:fs";
import { join } from "node:path";
import type { AstRule } from "../../../linter/src/index.js";

export interface MobilePlatformProfile {
  name: string;
  targetGlobs: string[];
  defaultInvariantCommand: string;
  defaultMetricCommands: Array<{ name: string; command: string; goal: "minimize" | "maximize"; weight: number; unit: "count" | "bytes" | "ms" }>;
  rulePresets: string[];
}

/**
 * Built-in Kotlin / Jetpack Compose stability rules (Map 15, #95).
 * Executed in-process through @ast-grep/lang-kotlin in @perfgym/linter.
 */
export const COMPOSE_LINT_RULES: AstRule[] = [
  {
    id: "compose-mutable-state-without-remember",
    message: "mutableStateOf() outside remember {} / rememberSaveable {} resets state on every recomposition",
    severity: "error",
    penalty: 40,
    action: "penalize",
    language: "kotlin",
    pattern: "mutableStateOf($$$ARGS)",
    inside: ["function_declaration"],
    notInsidePattern: [
      "remember { $$$BODY }",
      "remember($$$KEYS) { $$$BODY }",
      "rememberSaveable { $$$BODY }",
      "rememberSaveable($$$KEYS) { $$$BODY }",
    ],
    fix: "Wrap mutableStateOf(...) inside remember { ... } or rememberSaveable { ... }",
  },
  {
    id: "compose-mutable-collection-param",
    message: "Mutable collection parameter makes a Composable unstable and skips memoization",
    severity: "warning",
    penalty: 25,
    action: "penalize",
    language: "kotlin",
    kind: "type_identifier",
    regex: "^Mutable(List|Map|Set)$",
    inside: ["parameter"],
    fix: "Accept immutable List/Map/Set or kotlinx.collections.immutable types",
  },
  {
    id: "compose-unstable-var-property",
    message: "Mutable var property on a class marks it unstable for Compose skipping",
    severity: "warning",
    penalty: 15,
    action: "penalize",
    language: "kotlin",
    pattern: "var $NAME = $VAL",
    inside: ["class_body"],
    insideStopBy: "neighbor",
    fix: "Prefer immutable val properties or @Immutable/@Stable state holders",
  },
];

export function detectMobileProfile(root: string): MobilePlatformProfile {
  const hasGradle = existsSync(join(root, "build.gradle")) || existsSync(join(root, "build.gradle.kts"));
  return {
    name: hasGradle ? "android-mobile" : "unknown-mobile",
    targetGlobs: ["app/src/main/**/*.kt", "app/src/main/**/*.java"],
    defaultInvariantCommand: "./gradlew test",
    defaultMetricCommands: [
      { name: "recomposition_count", command: "./gradlew benchmark", goal: "minimize", weight: 0.4, unit: "count" },
      { name: "layout_time_ms", command: "./gradlew benchmark", goal: "minimize", weight: 0.3, unit: "ms" },
      { name: "dex_size_bytes", command: "./gradlew assembleRelease", goal: "minimize", weight: 0.3, unit: "bytes" },
    ],
    rulePresets: COMPOSE_LINT_RULES.map((r) => r.id),
  };
}
