/**
 * @perfgym/linter
 * Deep module: AstLinterEngine.
 */

import { readFileSync, existsSync } from "node:fs";
import { extname, join } from "node:path";
import type { SgRoot } from "@ast-grep/napi";
import type { LintViolation, CommandExecutor } from "../../core/src/index.js";
import type { AstRule } from "./index.js";
import {
  compileRuleMatcher,
  matchCompiledRule,
  parseSource,
  type CompiledMatcher,
} from "./matcher.js";
import { totalPenalty, hasDisqualifier } from "./rules.js";
import { TypecheckGate, type Tier2Result } from "./typecheck.js";

export interface ScanResult {
  passed: boolean;
  violations: LintViolation[];
  totalPenalty: number;
  typeErrors: string[];
  scanErrors: string[];
}

export interface AstLinterEngineOptions {
  /**
   * Run Tier-2 full `tsc --noEmit` inside `scan()` by default.
   * Defaults to `false` per ADR-007 (per-step scans run Tier-1 + config
   * integrity only; pre-promotion / explicit lint callers opt into `tier2: true`).
   */
  tier2?: boolean;
  /**
   * Eagerly walk and hash protected config/test files in the constructor when
   * `projectRoot` is provided. Defaults to `true` so tampering before the first
   * `scan()` is always detected.
   */
  initBaseline?: boolean;
}

export interface ScanOptions {
  /**
   * Override whether Tier-2 full `tsc --noEmit` runs for this scan when
   * `projectRoot` has a `tsconfig.json`. Defaults to the engine setting (`false`).
   */
  tier2?: boolean;
}

interface CompiledRuleEntry {
  rule: AstRule;
  compiled: CompiledMatcher | null;
  compileError?: string;
}

function compileEntry(rule: AstRule): CompiledRuleEntry {
  try {
    return { rule, compiled: compileRuleMatcher(rule) };
  } catch (err) {
    return {
      rule,
      compiled: null,
      compileError: err instanceof Error ? err.message : String(err),
    };
  }
}

function canonicalLanguage(lang: string): string {
  const normalized = lang.trim().toLowerCase();
  if (normalized === "ts") return "typescript";
  if (normalized === "js") return "javascript";
  if (normalized === "kt" || normalized === "kts") return "kotlin";
  return normalized;
}

function canonicalMatcherKey(lang: string): string {
  const normalized = lang.trim().toLowerCase();
  switch (normalized) {
    case "ts":
    case "typescript":
      return "typescript";
    case "js":
    case "javascript":
      return "javascript";
    case "tsx":
    case "jsx":
      return "tsx";
    case "html":
      return "html";
    case "css":
      return "css";
    case "kt":
    case "kts":
    case "kotlin":
      return "kotlin";
    default:
      return lang;
  }
}

function ruleMatchesFileLanguage(ruleLanguage: string | undefined, fileLanguage: string): boolean {
  if (!ruleLanguage) return true;
  const r = canonicalLanguage(ruleLanguage);
  const f = canonicalLanguage(fileLanguage);
  if (r === f) return true;
  // Allow explicit TS/JS/JSX rules to run across compatible TS/JS files as before.
  const webLangs = new Set(["typescript", "tsx", "javascript", "jsx"]);
  return webLangs.has(r) && webLangs.has(f);
}

function languageForFile(file: string): string {
  const ext = extname(file).toLowerCase();
  switch (ext) {
    case ".ts":
      return "typescript";
    case ".tsx":
      return "tsx";
    case ".js":
      return "javascript";
    case ".jsx":
      return "jsx";
    case ".kt":
    case ".kts":
      return "kotlin";
    default:
      return "typescript";
  }
}

export class AstLinterEngine {
  private rules: AstRule[];
  private compiledRules: CompiledRuleEntry[];
  private typecheck: TypecheckGate;
  private projectRoot: string | null;
  private defaultTier2: boolean;

  constructor(
    rules: AstRule[] = [],
    projectRoot?: string,
    executor?: CommandExecutor,
    options?: AstLinterEngineOptions,
  ) {
    this.rules = rules.filter((r) => r.enabled !== false);
    this.compiledRules = this.rules.map(compileEntry);
    this.projectRoot = projectRoot ?? null;
    this.defaultTier2 = options?.tier2 ?? false;
    this.typecheck = new TypecheckGate(undefined, executor);
    if (this.projectRoot && options?.initBaseline !== false) {
      this.typecheck.initBaseline(this.projectRoot);
    }
  }

  public initBaseline(): this {
    if (this.projectRoot) {
      this.typecheck.initBaseline(this.projectRoot);
    }
    return this;
  }

  public addRule(rule: AstRule): void {
    if (rule.enabled !== false) {
      this.rules.push(rule);
      this.compiledRules.push(compileEntry(rule));
    }
  }

  /**
   * Explicit Tier-2 full `tsc --noEmit` gate (ADR-007 pre-promotion check).
   */
  public async runTier2Typecheck(projectRoot?: string): Promise<Tier2Result> {
    const root = projectRoot ?? this.projectRoot ?? undefined;
    return await this.typecheck.tier2Run(root);
  }

  public async scan(files: string[], options?: ScanOptions): Promise<ScanResult> {
    const violations: LintViolation[] = [];
    const typeErrors: string[] = [];
    const scanErrors: string[] = [];

    // Configuration integrity check (protected files).
    if (this.projectRoot) {
      const integrity = this.typecheck.checkConfigIntegrity();
      if (!integrity.ok) {
        for (const t of integrity.tampered) {
          typeErrors.push(`Config tampering detected: ${t}`);
        }
      }
    }

    type CachedParse = { root: SgRoot; error?: never } | { root?: never; error: string };

    for (const file of files) {
      let content: string;
      try {
        content = readFileSync(file, "utf8");
      } catch {
        typeErrors.push(`Unable to read file: ${file}`);
        continue;
      }

      const language = languageForFile(file);

      // Tier 1 fast typecheck scan is TypeScript/JavaScript only.
      if (language !== "kotlin") {
        const tier1 = this.typecheck.tier1Scan([{ path: file, content }]);
        for (const v of tier1.violations) {
          violations.push(v);
          typeErrors.push(`${file}:${v.line} ${v.message}`);
        }
      }

      const parsedRoots = new Map<string, CachedParse>();

      for (const entry of this.compiledRules) {
        const { rule, compiled, compileError } = entry;
        if (!ruleMatchesFileLanguage(rule.language, language)) continue;

        if (compileError !== undefined || compiled === null) {
          scanErrors.push(`Rule "${rule.id}" failed on ${file}: ${compileError ?? "Invalid rule"}`);
          continue;
        }

        const lang = rule.language ?? language;
        const cacheKey = canonicalMatcherKey(lang);
        let parsed = parsedRoots.get(cacheKey);
        if (!parsed) {
          try {
            parsed = { root: parseSource(content, lang) };
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            parsed = { error: message };
          }
          parsedRoots.set(cacheKey, parsed);
        }

        if (parsed.error !== undefined) {
          scanErrors.push(`Rule "${rule.id}" failed on ${file}: ${parsed.error}`);
          continue;
        }

        const result = matchCompiledRule(compiled, parsed.root);
        if (result.error) {
          scanErrors.push(`Rule "${rule.id}" failed on ${file}: ${result.error}`);
          continue;
        }
        for (const match of result.matches) {
          violations.push({
            ruleId: rule.id,
            message: rule.message,
            file,
            line: match.line + 1,
            severity: rule.severity,
            penalty: rule.penalty,
            action: rule.action,
            ...(rule.fix !== undefined ? { fix: rule.fix } : {}),
          });
        }
      }
    }

    // Tier 2 full typecheck (ADR-007: opt-in only; skipped on per-step scans by default).
    const runTier2 = options?.tier2 ?? this.defaultTier2;
    if (runTier2 && this.projectRoot) {
      const tsconfig = join(this.projectRoot, "tsconfig.json");
      if (existsSync(tsconfig)) {
        const tier2 = await this.typecheck.tier2Run(this.projectRoot);
        if (!tier2.passed) {
          for (const e of tier2.errors) {
            typeErrors.push(e);
          }
        }
      }
    }

    const penalty = totalPenalty(violations);
    const disqualified = hasDisqualifier(violations);
    const passed =
      !disqualified &&
      typeErrors.length === 0 &&
      scanErrors.length === 0;

    return {
      passed,
      violations,
      totalPenalty: penalty,
      typeErrors,
      scanErrors,
    };
  }
}