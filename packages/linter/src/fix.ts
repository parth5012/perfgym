/**
 * @perfgym/linter
 * Autofix application (#138): turn a rule's `fix` template into an ast-grep
 * rewrite, then prove the rewrite is safe before it touches disk.
 *
 * A fix template is ordinary ast-grep replacement text: `$VAR` expands to the
 * matched metavariable text and `$$$ARGS` to the joined multi-metavariable.
 * Application is only ever offered behind an explicit flag; the safety loop
 * (apply -> re-lint clean -> second apply is a no-op) lives here so the CLI,
 * MCP server and trial all share one implementation.
 */

import type { SgNode } from "@ast-grep/napi";
import { parseAndMatchSpec, parseSource, type AstMatcherSpec, type MatcherLanguage } from "./matcher.js";

export interface FixRuleSpec extends AstMatcherSpec {
  fix: string;
}

export interface FixOutcome {
  readonly output: string;
  readonly applied: number;
  /** Matches skipped because another edit already covered their range. */
  readonly skippedOverlaps: number;
  readonly error?: string;
}

export interface FixSafetyOutcome {
  /** true when the fix removes every match and a second apply changes nothing. */
  readonly passed: boolean;
  readonly firstApply: FixOutcome;
  readonly reLintMatches: number;
  readonly secondApply: FixOutcome;
  readonly reason?: "error" | "invalid-output" | "still-matches" | "not-idempotent";
  /** Human-readable parse problem when `reason` is `invalid-output`. */
  readonly detail?: string;
}

const METAVAR_RE = /\$\$\$([A-Za-z_][A-Za-z0-9_]*)|\$([A-Za-z_][A-Za-z0-9_]*)/g;

interface TemplateRef {
  readonly name: string;
  readonly multi: boolean;
}

/** Every metavariable a fix template references, with its arity. */
function templateRefs(template: string): TemplateRef[] {
  const refs = new Map<string, TemplateRef>();
  for (const match of template.matchAll(METAVAR_RE)) {
    const multi = match[1] !== undefined;
    const name = (multi ? match[1] : match[2])!;
    refs.set(`${multi ? "multi" : "single"}:${name}`, { name, multi });
  }
  return [...refs.values()];
}

/**
 * A template is only usable against a match that captures every metavariable
 * it references. `$A` needs a single capture, `$$$ARGS` a multi capture;
 * otherwise the expansion would leave the literal `$A` in the rewritten code.
 */
function uncapturedRefs(refs: readonly TemplateRef[], node: SgNode): string[] {
  return refs
    .filter((ref) =>
      ref.multi ? node.getMultipleMatches(ref.name).length === 0 : node.getMatch(ref.name) === null,
    )
    .map((ref) => `${ref.multi ? "$$$" : "$"}${ref.name}`);
}

/** First syntax problem in a parsed tree: an ERROR node or a missing token. */
function findParseProblem(node: SgNode): string | null {
  const range = node.range();
  if (node.kind() === "ERROR") {
    return `unexpected syntax near ${JSON.stringify(node.text().slice(0, 40))}`;
  }
  if (
    range.start.index === range.end.index &&
    node.text().length === 0 &&
    node.parent() !== null
  ) {
    return `missing \`${node.kind()}\` at line ${range.start.line + 1}`;
  }
  for (const child of node.children()) {
    const problem = findParseProblem(child);
    if (problem !== null) return problem;
  }
  return null;
}

/**
 * A `fix` is a rewrite template only when it references a metavariable
 * (`$ARG` / `$$$ARGS`). Plain prose stays a display-only hint, exactly like v0.
 */
export function isFixTemplate(fix: string): boolean {
  METAVAR_RE.lastIndex = 0;
  const template = METAVAR_RE.test(fix);
  METAVAR_RE.lastIndex = 0;
  return template;
}

/** Expand `$VAR` / `$$$ARGS` in a fix template against one match. */
export function expandFixTemplate(template: string, node: SgNode): string {
  return template.replace(METAVAR_RE, (whole, multi: string | undefined, single: string | undefined) => {
    if (multi !== undefined) {
      const nodes = node.getMultipleMatches(multi);
      if (nodes.length === 0) return whole;
      if (nodes.length === 1) return nodes[0]!.text();
      // Multi metavariables capture separators (commas, whitespace) as their
      // own nodes, so slice the original match text between the first and last
      // capture instead of re-joining texts.
      const first = nodes[0]!;
      const last = nodes[nodes.length - 1]!;
      const base = node.range().start.index;
      return node.text().slice(first.range().start.index - base, last.range().end.index - base);
    }
    const matched = node.getMatch(single!);
    return matched ? matched.text() : whole;
  });
}

/** Apply every non-overlapping match of `spec` to `source`. */
export function applyFixes(
  spec: FixRuleSpec,
  source: string,
  language: MatcherLanguage,
): FixOutcome {
  const result = parseAndMatchSpec(spec, source, language);
  if (result.error) {
    return { output: source, applied: 0, skippedOverlaps: 0, error: result.error };
  }
  if (result.matches.length === 0) {
    return { output: source, applied: 0, skippedOverlaps: 0 };
  }

  const refs = templateRefs(spec.fix);
  const ordered = [...result.matches].sort(
    (a, b) => a.node.range().start.index - b.node.range().start.index,
  );
  const edits = [];
  let lastEnd = -1;
  let skippedOverlaps = 0;
  for (const match of ordered) {
    const missing = uncapturedRefs(refs, match.node);
    if (missing.length > 0) {
      return {
        output: source,
        applied: 0,
        skippedOverlaps: 0,
        error: `fix template references uncaptured metavariable(s): ${missing.join(", ")}`,
      };
    }
    const range = match.node.range();
    if (range.start.index < lastEnd) {
      skippedOverlaps += 1;
      continue;
    }
    lastEnd = range.end.index;
    edits.push(match.node.replace(expandFixTemplate(spec.fix, match.node)));
  }

  const root = ordered[0]!.node.getRoot().root();
  const output = root.commitEdits(edits);
  return { output, applied: edits.length, skippedOverlaps };
}

/**
 * The safety loop: one apply must produce parseable code, remove every match
 * ("re-lint clean") and a second apply must be a byte-identical no-op
 * (idempotence).
 */
export function checkFixSafety(
  spec: FixRuleSpec,
  source: string,
  language: MatcherLanguage,
): FixSafetyOutcome {
  const firstApply = applyFixes(spec, source, language);
  if (firstApply.error) {
    return {
      passed: false,
      firstApply,
      reLintMatches: 0,
      secondApply: { output: source, applied: 0, skippedOverlaps: 0 },
      reason: "error",
    };
  }
  const parseProblem = findParseProblem(parseSource(firstApply.output, language).root());
  if (parseProblem !== null) {
    return {
      passed: false,
      firstApply,
      reLintMatches: 0,
      secondApply: { output: source, applied: 0, skippedOverlaps: 0 },
      reason: "invalid-output",
      detail: parseProblem,
    };
  }
  const reLint = parseAndMatchSpec(spec, firstApply.output, language);
  const reLintMatches = reLint.error ? -1 : reLint.matches.length;
  const secondApply = applyFixes(spec, firstApply.output, language);
  if (reLintMatches !== 0) {
    return { passed: false, firstApply, reLintMatches, secondApply, reason: "still-matches" };
  }
  if (secondApply.applied !== 0 || secondApply.output !== firstApply.output) {
    return { passed: false, firstApply, reLintMatches, secondApply, reason: "not-idempotent" };
  }
  return { passed: true, firstApply, reLintMatches, secondApply };
}
