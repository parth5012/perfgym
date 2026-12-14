/**
 * @perfgym/linter
 * AST Pattern Matching and Anti-Pattern Detection (ast-grep wrapper)
 */

import type { LintViolation } from "../../core/src/index.js";

export interface AstRule {
  id: string;
  message: string;
  severity: "error" | "warning";
  penalty: number;
  pattern: string;
  action?: "disqualify" | "penalize";
  language?: string;
  /**
   * Optional AST kinds the match must be nested inside (ast-grep `inside`
   * relation). Lets a pattern like `fetch($$$)` fire anywhere in a loop body
   * without encoding brittle multi-statement block shapes.
   */
  inside?: string | string[];
}

export { AstLinterEngine } from "./engine.js";
export type { ScanResult } from "./engine.js";

export * from "./typecheck.js";
export * from "./rules.js";
export * from "./matcher.js";
