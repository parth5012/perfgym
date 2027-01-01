/**
 * @perfgym/linter
 * AST Pattern Matching and Anti-Pattern Detection (ast-grep wrapper)
 */

export type RuleSeverity = "error" | "warning";
export type RuleTier = "pattern" | "structural" | "type-aware";

export interface AstRule {
  id: string;
  message: string;
  severity: RuleSeverity;
  severityFloor?: RuleSeverity;
  penalty: number;
  /**
   * Code shape to match. Optional since #137: a structural rule may select by
   * `kind` and relations alone. At least one of `pattern` / `kind` is required.
   */
  pattern?: string;
  action?: "disqualify" | "penalize";
  language?: string;
  enabled?: boolean;
  /**
   * Optional AST kinds the match must be nested inside (ast-grep `inside`
   * relation). Lets a pattern like `fetch($$$)` fire anywhere in a loop body
   * without encoding brittle multi-statement block shapes.
   */
  inside?: string | string[];
  /** Controls ast-grep `inside` traversal boundary (defaults to `"end"`). Use `"neighbor"` for direct parent only. */
  insideStopBy?: "end" | "neighbor";
  /** Structural tier (#137): required node kind (ast-grep `kind`). */
  kind?: string;
  /** Structural tier (#137): the match must contain one of these kinds. */
  has?: string | string[];
  /** Structural tier (#137): the match must NOT contain one of these kinds. */
  not?: string | string[];
  /** Structural tier (#137): the match must directly follow one of these kinds. */
  follows?: string | string[];
  /** Optional regex filter on matched node text (used for Kotlin/Compose rules). */
  regex?: string;
  /** Optional AST kind(s) the match must NOT be nested inside. */
  notInside?: string | string[];
  /** Optional ast-grep pattern(s) the match must NOT be nested inside (e.g. `remember { $$$BODY }`). */
  notInsidePattern?: string | string[];
  fix?: string;
  tier?: RuleTier;
  provisional?: boolean;
  /**
   * Type-aware tier (#138): a predicate evaluated with the TypeScript checker
   * during pre-promotion checks (trial / pack promotion). Grammar:
   * `returns <Type>` or `is <Type>`.
   */
  whenType?: string;
}

export interface RuleOverride {
  id: string;
  message?: string;
  severity?: RuleSeverity;
  severityFloor?: RuleSeverity;
  severity_floor?: RuleSeverity;
  penalty?: number;
  pattern?: string;
  action?: "disqualify" | "penalize";
  language?: string;
  enabled?: boolean;
  inside?: string | string[];
  insideStopBy?: "end" | "neighbor";
  kind?: string;
  has?: string | string[];
  not?: string | string[];
  notInside?: string | string[];
  notInsidePattern?: string | string[];
  regex?: string;
  follows?: string | string[];
  fix?: string;
  tier?: RuleTier;
  provisional?: boolean;
  /** Type-aware tier (#138): `returns <Type>` or `is <Type>`. */
  whenType?: string;
}

export { AstLinterEngine } from "./engine.js";
export type { ScanResult } from "./engine.js";

export * from "./typecheck.js";
export * from "./rules.js";
export * from "./matcher.js";
export * from "./when-type.js";
export * from "./fix.js";
