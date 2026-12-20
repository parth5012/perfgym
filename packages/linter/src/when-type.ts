/**
 * @perfgym/linter
 * Type-aware tier (#138): `whenType` predicates evaluated with the TypeScript
 * checker during pre-promotion checks (`rules trial` / `rules promote --to pack`).
 *
 * The predicate grammar is deliberately tiny and YAML-friendly:
 *   "returns Promise"  -> the matched call's return type is Promise<...>
 *   "is Date"          -> the matched expression's own type is Date
 *
 * TypeScript is loaded lazily, so pattern-tier users never pay for it and the
 * linter keeps working where it is not installed.
 */

import * as fs from "node:fs";
import * as path from "node:path";

export type WhenTypeCheck = "returns" | "is";

export interface WhenTypePredicate {
  readonly check: WhenTypeCheck;
  readonly typeName: string;
}

/** One ast-grep match, positioned for the TypeScript checker (0-based). */
export interface WhenTypeCandidate {
  readonly file: string;
  readonly line: number;
  readonly column: number;
  readonly endLine: number;
  readonly endColumn: number;
}

export interface WhenTypeEvaluation {
  readonly predicate: string;
  readonly checked: number;
  readonly matched: number;
  /** One entry per candidate: did the type predicate hold? */
  readonly passed: readonly boolean[];
  readonly errors: readonly string[];
  readonly costMs: number;
}

const WHEN_TYPE_RE = /^(returns|is)\s+(\S.*)$/;

export function parseWhenTypePredicate(input: string): WhenTypePredicate {
  const text = input.trim();
  const match = WHEN_TYPE_RE.exec(text);
  if (!match) {
    throw new Error(
      `Invalid whenType predicate "${input}": expected "returns <Type>" or "is <Type>".`,
    );
  }
  return { check: match[1] as WhenTypeCheck, typeName: match[2]!.trim() };
}

export function formatWhenTypePredicate(predicate: WhenTypePredicate): string {
  return `${predicate.check} ${predicate.typeName}`;
}

type TsModule = typeof import("typescript");

async function loadTypescript(): Promise<TsModule> {
  try {
    return await import("typescript");
  } catch {
    throw new Error(
      "whenType predicates need the 'typescript' package: install it in this project first.",
    );
  }
}

function createProgram(ts: TsModule, root: string, files: readonly string[]) {
  const rootNames = files.map((file) => path.resolve(root, file));
  const tsconfigPath = path.join(root, "tsconfig.json");
  let options: import("typescript").CompilerOptions = {
    strict: true,
    noEmit: true,
    skipLibCheck: true,
    target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    allowJs: false,
    jsx: ts.JsxEmit.Preserve,
  };
  if (fs.existsSync(tsconfigPath)) {
    const read = ts.readConfigFile(tsconfigPath, ts.sys.readFile);
    if (!read.error) {
      const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, root);
      options = { ...parsed.options, noEmit: true };
    }
  }
  return ts.createProgram({ rootNames, options });
}

function sameFile(a: string, b: string): boolean {
  const left = path.resolve(a);
  const right = path.resolve(b);
  return process.platform === "win32"
    ? left.toLowerCase() === right.toLowerCase()
    : left === right;
}

function findSourceFile(
  ts: TsModule,
  program: import("typescript").Program,
  file: string,
): import("typescript").SourceFile | undefined {
  return program.getSourceFiles().find((sourceFile) => sameFile(sourceFile.fileName, file));
}

/** Smallest TypeScript node whose range contains the ast-grep match range. */
function findContainingNode(
  ts: TsModule,
  sourceFile: import("typescript").SourceFile,
  start: number,
  end: number,
): import("typescript").Node {
  let best: import("typescript").Node = sourceFile;
  const visit = (node: import("typescript").Node): void => {
    const nodeStart = node.getStart(sourceFile);
    const nodeEnd = node.getEnd();
    if (start >= nodeStart && end <= nodeEnd) {
      best = node;
      ts.forEachChild(node, visit);
    }
  };
  ts.forEachChild(sourceFile, visit);
  return best;
}

/**
 * Name of the type's own top-level constructor: alias first, then symbol.
 * `Promise<number>[]` is an `Array`, not a `Promise`; only the outermost type
 * counts, so a generic or array suffix can never be mistaken for the base.
 */
function topLevelTypeName(
  type: import("typescript").Type,
): string | undefined {
  const alias = type.aliasSymbol?.getName();
  if (alias !== undefined) return alias;
  const symbol = type.getSymbol();
  if (symbol !== undefined) return symbol.getName();
  return undefined;
}

/**
 * Match a resolved type against the predicate's type name. Accepts the exact
 * printable type, the top-level constructor/alias name, and any union member.
 */
function typeNameMatches(
  checker: import("typescript").TypeChecker,
  type: import("typescript").Type,
  wanted: string,
): boolean {
  const printed = checker.typeToString(type).trim();
  if (printed === wanted) return true;
  if (topLevelTypeName(type) === wanted) return true;
  if (type.isUnionOrIntersection()) {
    return type.types.some((member) => typeNameMatches(checker, member, wanted));
  }
  return false;
}

/**
 * Evaluate one `whenType` predicate over ast-grep matches using the TypeScript
 * checker. This is the expensive pre-promotion check: it builds one program for
 * every file touched by the candidates.
 */
export async function evaluateWhenType(options: {
  root: string;
  predicate: string;
  candidates: readonly WhenTypeCandidate[];
}): Promise<WhenTypeEvaluation> {
  const t0 = performance.now();
  const predicate = parseWhenTypePredicate(options.predicate);
  const label = formatWhenTypePredicate(predicate);
  const passed: boolean[] = [];
  const errors: string[] = [];

  if (options.candidates.length === 0) {
    return { predicate: label, checked: 0, matched: 0, passed, errors, costMs: cost(t0) };
  }

  const ts = await loadTypescript();
  const files = [...new Set(options.candidates.map((candidate) => candidate.file))];
  const program = createProgram(ts, options.root, files);
  const checker = program.getTypeChecker();

  for (const candidate of options.candidates) {
    const sourceFile = findSourceFile(ts, program, path.resolve(options.root, candidate.file));
    if (!sourceFile) {
      errors.push(`No TypeScript source file loaded for ${candidate.file}.`);
      passed.push(false);
      continue;
    }
    const start = sourceFile.getPositionOfLineAndCharacter(candidate.line, candidate.column);
    const end = sourceFile.getPositionOfLineAndCharacter(candidate.endLine, candidate.endColumn);
    const node = findContainingNode(ts, sourceFile, start, end);
    const nodeType = checker.getTypeAtLocation(node);

    let targetType = nodeType;
    if (predicate.check === "returns" && !ts.isCallExpression(node) && !ts.isNewExpression(node)) {
      const signatures = checker.getSignaturesOfType(nodeType, ts.SignatureKind.Call);
      if (signatures.length === 0) {
        passed.push(false);
        continue;
      }
      targetType = signatures[0]!.getReturnType();
    }
    passed.push(typeNameMatches(checker, targetType, predicate.typeName));
  }

  return {
    predicate: label,
    checked: options.candidates.length,
    matched: passed.filter(Boolean).length,
    passed,
    errors,
    costMs: cost(t0),
  };
}

function cost(t0: number): number {
  return Math.max(1, Math.round(performance.now() - t0));
}
