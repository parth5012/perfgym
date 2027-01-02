/**
 * @perfgym/linter
 * Direct in-process AST pattern matching via @ast-grep/napi bindings.
 *
 * Two entry points:
 * - `parseAndMatch(pattern, ...)` — the v0 pattern-only fast path.
 * - `parseAndMatchSpec(spec, ...)` — the structural tier (#137): a compiled
 *   ast-grep rule built from an optional pattern, a node `kind`, and the
 *   relational operators `inside` / `has` / `not` / `follows`.
 */

import { createRequire } from "node:module";
import { parse, registerDynamicLanguage, Lang } from "@ast-grep/napi";
import type { SgNode, SgRoot } from "@ast-grep/napi";

const require = createRequire(import.meta.url);
let kotlinRegistered = false;

function ensureKotlinLanguage(): void {
  if (kotlinRegistered) return;
  const loaded = require("@ast-grep/lang-kotlin") as { default?: unknown } & Record<string, unknown>;
  const lang = loaded.default ?? loaded;
  registerDynamicLanguage({ kotlin: lang as never });
  kotlinRegistered = true;
}

export type MatcherLanguage =
  | "ts"
  | "typescript"
  | "js"
  | "javascript"
  | "tsx"
  | "jsx"
  | "html"
  | "css"
  | "kt"
  | "kotlin"
  | string;

export interface AstMatch {
  /** 0-based line number of the match start (ast-grep convention). */
  line: number;
  /** 0-based column offset of the match start. */
  column: number;
  /** 0-based line number of the match end. */
  endLine: number;
  /** 0-based column offset of the match end. */
  endColumn: number;
  /** Matched source text. */
  text: string;
  /** Underlying ast-grep node. */
  node: SgNode;
}

export interface ParseAndMatchResult {
  matches: AstMatch[];
  error?: string;
}

/**
 * A matcher spec is the structural-tier rule shape (#137). Every relational
 * field holds one AST node kind or a list of alternative kinds.
 *
 * - `inside`: the match must be nested inside one of these kinds.
 * - `has`: the match must contain one of these kinds as a descendant.
 * - `not`: the match must NOT contain one of these kinds as a descendant.
 * - `follows`: the match must directly follow a sibling of one of these kinds.
 *
 * `pattern` and `kind` are the two ways to select the node itself: a pattern
 * is a code shape (`await $F($$$ARGS)`), a kind is a node type
 * (`await_expression`). At least one must be present.
 */
export interface AstMatcherSpec {
  pattern?: string;
  kind?: string;
  inside?: string | string[];
  insideStopBy?: "end" | "neighbor";
  has?: string | string[];
  not?: string | string[];
  follows?: string | string[];
  regex?: string;
  notInside?: string | string[];
  notInsidePattern?: string | string[];
}

export type CompiledMatcher = string | { rule: Record<string, unknown> };

function toLang(language: string): string {
  const normalized = language.trim().toLowerCase();
  switch (normalized) {
    case "ts":
    case "typescript":
      return Lang.TypeScript;
    case "js":
    case "javascript":
      return Lang.JavaScript;
    case "tsx":
    case "jsx":
      return Lang.Tsx;
    case "html":
      return Lang.Html;
    case "css":
      return Lang.Css;
    case "kt":
    case "kts":
    case "kotlin":
      ensureKotlinLanguage();
      return "kotlin";
    default:
      // Allow callers to pass through a raw Lang value or custom language.
      return language;
  }
}

/**
 * Resolve a `MatcherLanguage` alias to its canonical ast-grep language identifier.
 * Useful for grouping rules that share a single parsed `SgRoot`.
 */
export function resolveMatcherLanguage(language: MatcherLanguage): string {
  return toLang(language);
}

function toKinds(value: string | string[] | undefined): string[] {
  if (value === undefined) return [];
  const list = Array.isArray(value) ? value : [value];
  return list.map((kind) => kind.trim()).filter((kind) => kind.length > 0);
}

/** One relation operand: a single node kind, or an `any` of alternatives. */
function relationOperand(kinds: readonly string[]): Record<string, unknown> {
  const nodes = kinds.map((kind) => ({ kind }));
  return nodes.length === 1 ? nodes[0]! : { any: nodes };
}

/**
 * Compile a matcher spec into the value `findAll` accepts. The pattern-only
 * spec stays a plain string so the v0 path is byte-identical; anything with a
 * kind or a relation becomes an ast-grep rule object.
 *
 * Throws when the spec selects nothing (no pattern and no kind) so callers see
 * a real error instead of a silent zero-match scan.
 */
export function compileRuleMatcher(spec: AstMatcherSpec): CompiledMatcher {
  const pattern = spec.pattern?.trim();
  const kind = spec.kind?.trim();
  const inside = toKinds(spec.inside);
  const has = toKinds(spec.has);
  const not = toKinds(spec.not);
  const follows = toKinds(spec.follows);
  const regex = spec.regex?.trim();
  const notInside = toKinds(spec.notInside);
  const notInsidePatterns = toKinds(spec.notInsidePattern);

  if (!pattern && !kind) {
    throw new Error("Rule matcher needs a pattern or a kind.");
  }

  const relational =
    inside.length > 0 ||
    has.length > 0 ||
    not.length > 0 ||
    follows.length > 0 ||
    Boolean(regex) ||
    notInside.length > 0 ||
    notInsidePatterns.length > 0;
  if (!relational) {
    if (pattern && !kind) return pattern;
    return {
      rule: {
        ...(pattern ? { pattern } : {}),
        ...(kind ? { kind } : {}),
      },
    };
  }

  const notClauses: Record<string, unknown>[] = [];
  if (not.length > 0) {
    notClauses.push({ has: { ...relationOperand(not), stopBy: "end" } });
  }
  if (notInside.length > 0) {
    notClauses.push({ inside: { ...relationOperand(notInside), stopBy: "end" } });
  }
  for (const pat of notInsidePatterns) {
    notClauses.push({ inside: { pattern: pat, stopBy: "end" } });
  }

  const rule: Record<string, unknown> = {
    ...(pattern ? { pattern } : {}),
    ...(kind ? { kind } : {}),
    ...(regex ? { regex } : {}),
    // `inside` defaults to `stopBy: "end"` (any ancestor); `"neighbor"` restricts
    // to direct children of the matched container kind.
    ...(inside.length > 0
      ? { inside: { ...relationOperand(inside), stopBy: spec.insideStopBy ?? "end" } }
      : {}),
    // `has`/`not` search the whole subtree: an await nested in a block is
    // still "inside" the loop, and a default neighbor stop would miss it.
    ...(has.length > 0 ? { has: { ...relationOperand(has), stopBy: "end" } } : {}),
    ...(notClauses.length === 1
      ? { not: notClauses[0]! }
      : notClauses.length > 1
        ? { not: { any: notClauses } }
        : {}),
    ...(follows.length > 0 ? { follows: relationOperand(follows) } : {}),
  };
  return { rule };
}

/** Parse `sourceCode` with the ast-grep language that maps from `language`. */
export function parseSource(sourceCode: string, language: MatcherLanguage): SgRoot {
  return parse(toLang(language) as never, sourceCode);
}

/**
 * Run a pre-compiled ast-grep matcher against an already-parsed `SgRoot`.
 * Returns a result object so callers can distinguish "no matches" from
 * "scan failure" without catching exceptions.
 */
export function matchCompiledRule(
  matcher: CompiledMatcher,
  root: SgRoot,
): ParseAndMatchResult {
  try {
    const nodes = root.root().findAll(matcher as never);
    const matches: AstMatch[] = nodes.map((node) => {
      const range = node.range();
      return {
        line: range.start.line,
        column: range.start.column,
        endLine: range.end.line,
        endColumn: range.end.column,
        text: node.text(),
        node,
      };
    });
    return { matches };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { matches: [], error: message };
  }
}

/**
 * Run multiple pre-compiled ast-grep matchers against an already-parsed `SgRoot`
 * (parse-once batch evaluation).
 */
export function matchCompiledRulesOnRoot(
  matchers: readonly CompiledMatcher[],
  root: SgRoot,
): ParseAndMatchResult[] {
  return matchers.map((matcher) => matchCompiledRule(matcher, root));
}

function matchAll(
  matcher: CompiledMatcher,
  sourceCode: string,
  language: MatcherLanguage,
): ParseAndMatchResult {
  try {
    const root: SgRoot = parseSource(sourceCode, language);
    return matchCompiledRule(matcher, root);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { matches: [], error: message };
  }
}

/**
 * Parse `sourceCode` in memory and return all nodes matching `pattern`,
 * optionally restricted to matches nested `inside` one of the given kinds.
 *
 * Returns a result object so callers can distinguish "no matches" from
 * "parse/scan failure" without catching exceptions.
 */
export function parseAndMatch(
  pattern: string,
  sourceCode: string,
  language: MatcherLanguage,
  inside?: string | string[],
): ParseAndMatchResult {
  return parseAndMatchSpec(
    { pattern, ...(inside !== undefined ? { inside } : {}) },
    sourceCode,
    language,
  );
}

/**
 * Compile `spec` (pattern/kind/inside/has/not/follows) and match it against
 * `sourceCode`. This is the structural-tier entry point (#137).
 */
export function parseAndMatchSpec(
  spec: AstMatcherSpec,
  sourceCode: string,
  language: MatcherLanguage,
): ParseAndMatchResult {
  let matcher: CompiledMatcher;
  try {
    matcher = compileRuleMatcher(spec);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { matches: [], error: message };
  }
  return matchAll(matcher, sourceCode, language);
}

export { Lang };
