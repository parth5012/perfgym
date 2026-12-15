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
  pattern: string;
  action?: "disqualify" | "penalize";
  language?: string;
  enabled?: boolean;
  /**
   * Optional AST kinds the match must be nested inside (ast-grep `inside`
   * relation). Lets a pattern like `fetch($$$)` fire anywhere in a loop body
   * without encoding brittle multi-statement block shapes.
   */
  inside?: string | string[];
  fix?: string;
  tier?: RuleTier;
  provisional?: boolean;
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
  fix?: string;
  tier?: RuleTier;
  provisional?: boolean;
}

export { AstLinterEngine } from "./engine.js";
export type { ScanResult } from "./engine.js";

export * from "./typecheck.js";
export * from "./rules.js";
export * from "./matcher.js";
