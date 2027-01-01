/**
 * @perfgym/linter
 * Declarative YAML rule parser, preset composition resolver & penalty calculator.
 */

import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { ConfigError, ERR_CONFIG, type LintViolation } from "../../core/src/index.js";
import type { AstRule, RuleOverride, RuleSeverity } from "./index.js";
import { parseWhenTypePredicate } from "./when-type.js";

const SeverityEnum = z.enum(["error", "warning"]);
const TierEnum = z.enum(["pattern", "structural", "type-aware"]);

const SEVERITY_RANK: Record<RuleSeverity, number> = {
  warning: 1,
  error: 2,
};

function normaliseFloor(
  camel: RuleSeverity | undefined,
  snake: RuleSeverity | undefined,
): RuleSeverity | undefined {
  return camel ?? snake;
}

function validateFloorConflict(
  rule: { id: string; severityFloor?: RuleSeverity; severity_floor?: RuleSeverity },
  ctx: z.RefinementCtx,
): void {
  if (
    rule.severityFloor !== undefined &&
    rule.severity_floor !== undefined &&
    rule.severityFloor !== rule.severity_floor
  ) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: `Rule "${rule.id}" has conflicting severityFloor ("${rule.severityFloor}") and severity_floor ("${rule.severity_floor}").`,
    });
  }
}

function maxFloor(
  a: RuleSeverity | undefined,
  b: RuleSeverity | undefined,
): RuleSeverity | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return SEVERITY_RANK[a] >= SEVERITY_RANK[b] ? a : b;
}

function normaliseWhenType(camel: string | undefined, snake: string | undefined): string | undefined {
  return camel ?? snake;
}

function validateWhenType(
  rule: { id: string; whenType?: string; when_type?: string },
  ctx: z.RefinementCtx,
): void {
  if (rule.whenType !== undefined && rule.when_type !== undefined && rule.whenType !== rule.when_type) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: `Rule "${rule.id}" has conflicting whenType ("${rule.whenType}") and when_type ("${rule.when_type}").`,
    });
    return;
  }
  const predicate = normaliseWhenType(rule.whenType, rule.when_type);
  if (predicate === undefined) return;
  try {
    parseWhenTypePredicate(predicate);
  } catch (err) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: `Rule "${rule.id}" has an invalid whenType predicate: ${err instanceof Error ? err.message : String(err)}`,
    });
  }
}


export const RuleSchema = z
  .object({
    id: z.string().min(1),
    message: z.string(),
    severity: SeverityEnum,
    severityFloor: SeverityEnum.optional(),
    severity_floor: SeverityEnum.optional(),
    penalty: z.number().min(0).finite(),
    action: z.enum(["disqualify", "penalize"]).optional(),
    pattern: z.string().min(1).optional(),
    language: z.string().optional(),
    enabled: z.boolean().optional(),
    inside: z.union([z.string(), z.array(z.string())]).optional(),
    insideStopBy: z.enum(["end", "neighbor"]).optional(),
    kind: z.string().min(1).optional(),
    has: z.union([z.string(), z.array(z.string())]).optional(),
    not: z.union([z.string(), z.array(z.string())]).optional(),
    notInside: z.union([z.string(), z.array(z.string())]).optional(),
    notInsidePattern: z.union([z.string(), z.array(z.string())]).optional(),
    regex: z.string().min(1).optional(),
    follows: z.union([z.string(), z.array(z.string())]).optional(),
    fix: z.string().optional(),
    tier: TierEnum.optional(),
    provisional: z.boolean().optional(),
    whenType: z.string().min(1).optional(),
    when_type: z.string().min(1).optional(),
  })
  .superRefine((rule, ctx) => {
    validateFloorConflict(rule, ctx);
    validateWhenType(rule, ctx);
    if (rule.pattern === undefined && rule.kind === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Rule "${rule.id}" needs a pattern or a kind to match.`,
      });
    }
    const floor = normaliseFloor(rule.severityFloor, rule.severity_floor);
    if (floor !== undefined && SEVERITY_RANK[rule.severity] < SEVERITY_RANK[floor]) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Rule "${rule.id}" severity "${rule.severity}" cannot be below its severityFloor "${floor}"`,
      });
    }
    if (floor !== undefined && rule.enabled === false) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Rule "${rule.id}" cannot be disabled when severityFloor "${floor}" is set`,
      });
    }
  })
  .transform(({ severity_floor, severityFloor, when_type, whenType, ...rest }) => {
    const floor = normaliseFloor(severityFloor, severity_floor);
    const predicate = normaliseWhenType(whenType, when_type);
    return {
      ...rest,
      ...(floor !== undefined ? { severityFloor: floor } : {}),
      ...(predicate !== undefined ? { whenType: predicate } : {}),
    };
  });

export const RuleOverrideSchema = z
  .object({
    id: z.string().min(1),
    message: z.string().optional(),
    severity: SeverityEnum.optional(),
    severityFloor: SeverityEnum.optional(),
    severity_floor: SeverityEnum.optional(),
    penalty: z.number().min(0).finite().optional(),
    action: z.enum(["disqualify", "penalize"]).optional(),
    pattern: z.string().min(1).optional(),
    language: z.string().optional(),
    enabled: z.boolean().optional(),
    inside: z.union([z.string(), z.array(z.string())]).optional(),
    insideStopBy: z.enum(["end", "neighbor"]).optional(),
    kind: z.string().min(1).optional(),
    has: z.union([z.string(), z.array(z.string())]).optional(),
    not: z.union([z.string(), z.array(z.string())]).optional(),
    notInside: z.union([z.string(), z.array(z.string())]).optional(),
    notInsidePattern: z.union([z.string(), z.array(z.string())]).optional(),
    regex: z.string().min(1).optional(),
    follows: z.union([z.string(), z.array(z.string())]).optional(),
    fix: z.string().optional(),
    tier: TierEnum.optional(),
    provisional: z.boolean().optional(),
    whenType: z.string().min(1).optional(),
    when_type: z.string().min(1).optional(),
  })
  .superRefine((rule, ctx) => {
    validateFloorConflict(rule, ctx);
    validateWhenType(rule, ctx);
  })
  .transform(({ severity_floor, severityFloor, when_type, whenType, ...rest }) => {
    const floor = normaliseFloor(severityFloor, severity_floor);
    const predicate = normaliseWhenType(whenType, when_type);
    return {
      ...rest,
      ...(floor !== undefined ? { severityFloor: floor } : {}),
      ...(predicate !== undefined ? { whenType: predicate } : {}),
    };
  });

export type ParsedRule = z.infer<typeof RuleSchema>;

export function validateRule(rule: unknown): AstRule {
  return RuleSchema.parse(rule) as AstRule;
}

function extractRulesArray(input: unknown): unknown[] {
  if (Array.isArray(input)) return input;
  if (input && typeof input === "object") {
    const obj = input as Record<string, unknown>;
    if (Array.isArray(obj.rules)) return obj.rules;
    if (Array.isArray(obj.default)) return obj.default;
  }
  throw new Error("Invalid rules input: expected an array or an object with a 'rules' array");
}

export function parseRules(yamlOrObj: unknown): AstRule[] {
  let raw: unknown = yamlOrObj;
  if (typeof yamlOrObj === "string") {
    raw = parseYaml(yamlOrObj);
  }
  const arr = extractRulesArray(raw);
  return arr.map((r) => validateRule(r));
}

export function loadRulesFromYaml(yamlString: string): AstRule[] {
  return parseRules(yamlString);
}

export interface PresetDefinition {
  preset?: string;
  extends?: string | string[];
  rules: ReadonlyArray<RuleOverride>;
}

export interface ResolveRulesOptions {
  extends?: string | string[];
  rules?: ReadonlyArray<RuleOverride>;
  language?: string;
  presets?: Readonly<Record<string, PresetDefinition>>;
  configPath?: string;
}

function loadBundledPresetYaml(
  relativePaths: string | readonly string[],
  label: string,
): PresetDefinition {
  const candidates: readonly string[] =
    typeof relativePaths === "string" ? [relativePaths] : relativePaths;
  const filePath = candidates
    .map((rel) => fileURLToPath(new URL(rel, import.meta.url)))
    .find((candidate) => existsSync(candidate));
  if (!filePath) {
    throw new Error(
      `Failed to load preset ${label}: none of ${candidates.join(", ")} exist relative to ${import.meta.url}`,
    );
  }
  try {
    const content = readFileSync(filePath, "utf8");
    const raw = parseYaml(content) as Record<string, unknown> | null;
    if (!raw || typeof raw !== "object" || !Array.isArray(raw.rules)) {
      throw new Error(`Invalid preset YAML in ${filePath}: missing 'rules' array`);
    }
    const hasExtends = raw.extends !== undefined;
    return {
      ...(typeof raw.preset === "string" ? { preset: raw.preset } : {}),
      ...(hasExtends ? { extends: raw.extends as string | string[] } : {}),
      rules: raw.rules.map((r) => (hasExtends ? (RuleOverrideSchema.parse(r) as RuleOverride) : validateRule(r))),
    };
  } catch (err) {
    throw new Error(
      `Failed to load preset ${label} from ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }
}

export const DEFAULT_PRESET = "perfgym:typescript-perf";
export const TYPESCRIPT_LINT_PRESET = "perfgym:typescript-lint";

const TYPESCRIPT_PERF_PRESET = loadBundledPresetYaml("./defaults/rules.yaml", DEFAULT_PRESET);
const TYPESCRIPT_LINT_PRESET_DEFINITION = loadBundledPresetYaml(
  ["../../lint-packs/typescript/preset.yaml", "./lint-packs/typescript/preset.yaml"],
  TYPESCRIPT_LINT_PRESET,
);

export const BUILTIN_PRESETS: Readonly<Record<string, PresetDefinition>> = {
  [DEFAULT_PRESET]: TYPESCRIPT_PERF_PRESET,
  [TYPESCRIPT_LINT_PRESET]: TYPESCRIPT_LINT_PRESET_DEFINITION,
};

export const DEFAULT_RULES: AstRule[] = TYPESCRIPT_PERF_PRESET.rules.map((r) => ({ ...(r as AstRule) }));

export function loadDefaultRules(): AstRule[] {
  return loadBundledPresetYaml("./defaults/rules.yaml", DEFAULT_PRESET).rules as AstRule[];
}

export function getBuiltinPresetNames(): string[] {
  return Object.keys(BUILTIN_PRESETS);
}

export function defaultPresetsForLanguage(language?: string): string[] {
  const normalized = language?.trim().toLowerCase();
  if (!normalized || normalized === "typescript" || normalized === "javascript") {
    return [DEFAULT_PRESET];
  }
  return [];
}

function configError(configPath: string, message: string): ConfigError {
  return new ConfigError({
    code: ERR_CONFIG,
    configPath,
    reason: "invalid",
    message,
  });
}

function normaliseExtendsList(
  rawExtends: string | string[] | undefined,
  language: string | undefined,
  configPath: string,
): string[] {
  if (rawExtends === undefined) {
    return defaultPresetsForLanguage(language);
  }
  if (typeof rawExtends === "string") {
    if (rawExtends.trim() === "") {
      throw configError(configPath, "Invalid 'extends': preset name must be a non-empty string.");
    }
    return [rawExtends];
  }
  if (Array.isArray(rawExtends)) {
    const seen = new Set<string>();
    for (const item of rawExtends) {
      if (typeof item !== "string" || item.trim() === "") {
        throw configError(configPath, "Invalid 'extends': every preset entry must be a non-empty string.");
      }
      if (seen.has(item)) {
        throw configError(configPath, `Duplicate preset "${item}" in 'extends'.`);
      }
      seen.add(item);
    }
    return [...rawExtends];
  }
  throw configError(configPath, "Invalid 'extends': expected a preset name string or array of strings.");
}

function mergeRuleOverride(
  existing: AstRule,
  override: Omit<RuleOverride, "severity_floor">,
  configPath: string,
  sourceLabel: string,
): AstRule {
  const nextFloor = maxFloor(existing.severityFloor, override.severityFloor);
  const nextAction = override.action ?? existing.action;

  if (existing.severityFloor !== undefined) {
    if (
      override.severity !== undefined &&
      SEVERITY_RANK[override.severity] < SEVERITY_RANK[existing.severityFloor]
    ) {
      throw configError(
        configPath,
        `Rule "${existing.id}" in ${sourceLabel} cannot lower severity to "${override.severity}" below floor "${existing.severityFloor}".`,
      );
    }
    if (
      override.severityFloor !== undefined &&
      SEVERITY_RANK[override.severityFloor] < SEVERITY_RANK[existing.severityFloor]
    ) {
      throw configError(
        configPath,
        `Rule "${existing.id}" in ${sourceLabel} cannot lower severityFloor from "${existing.severityFloor}" to "${override.severityFloor}".`,
      );
    }
  }

  if (
    nextFloor !== undefined &&
    (override.enabled === false || (override.enabled !== true && existing.enabled === false))
  ) {
    throw configError(
      configPath,
      `Rule "${existing.id}" in ${sourceLabel} cannot be disabled: severityFloor is "${nextFloor}".`,
    );
  }

  if (existing.action === "disqualify" && nextFloor === "error" && override.action === "penalize") {
    throw configError(
      configPath,
      `Rule "${existing.id}" in ${sourceLabel} cannot weaken action from "disqualify" to "penalize" under an "error" severityFloor.`,
    );
  }

  const nextSeverity = override.severity ?? existing.severity;

  if (nextFloor !== undefined && SEVERITY_RANK[nextSeverity] < SEVERITY_RANK[nextFloor]) {
    throw configError(
      configPath,
      `Rule "${existing.id}" in ${sourceLabel} has effective severity "${nextSeverity}" below severityFloor "${nextFloor}".`,
    );
  }

  const merged: AstRule = {
    ...existing,
    ...(override.message !== undefined ? { message: override.message } : {}),
    ...(override.severity !== undefined ? { severity: override.severity } : {}),
    ...(nextFloor !== undefined ? { severityFloor: nextFloor } : {}),
    ...(override.penalty !== undefined ? { penalty: override.penalty } : {}),
    ...(nextAction !== undefined ? { action: nextAction } : {}),
    ...(override.pattern !== undefined ? { pattern: override.pattern } : {}),
    ...(override.language !== undefined ? { language: override.language } : {}),
    ...(override.inside !== undefined ? { inside: override.inside } : {}),
    ...(override.insideStopBy !== undefined ? { insideStopBy: override.insideStopBy } : {}),
    ...(override.kind !== undefined ? { kind: override.kind } : {}),
    ...(override.has !== undefined ? { has: override.has } : {}),
    ...(override.not !== undefined ? { not: override.not } : {}),
    ...(override.notInside !== undefined ? { notInside: override.notInside } : {}),
    ...(override.notInsidePattern !== undefined ? { notInsidePattern: override.notInsidePattern } : {}),
    ...(override.regex !== undefined ? { regex: override.regex } : {}),
    ...(override.follows !== undefined ? { follows: override.follows } : {}),
    ...(override.enabled !== undefined ? { enabled: override.enabled } : {}),
    ...(override.fix !== undefined ? { fix: override.fix } : {}),
    ...(override.tier !== undefined ? { tier: override.tier } : {}),
    ...(override.provisional !== undefined ? { provisional: override.provisional } : {}),
    ...(override.whenType !== undefined ? { whenType: override.whenType } : {}),
  };

  return merged;
}

export type RuleSource = "preset" | "override" | "local";

export interface ResolvedRuleEntry {
  rule: AstRule;
  source: RuleSource;
  preset?: string;
}

/**
 * Compose rules from `extends` presets (depth-first, left-to-right) and
 * project `rules` overrides, preserving provenance (`preset` | `override` | `local`).
 */
export function resolveRulesWithSource(
  options: ResolveRulesOptions & { includeDisabled?: boolean } = {},
): ResolvedRuleEntry[] {
  const configPath = options.configPath ?? ".perfgym.yaml";
  const registry: Readonly<Record<string, PresetDefinition>> = {
    ...BUILTIN_PRESETS,
    ...(options.presets ?? {}),
  };
  const extendsList = normaliseExtendsList(options.extends, options.language, configPath);

  const ruleMap = new Map<string, { rule: AstRule; source: RuleSource; preset?: string }>();
  const visiting = new Set<string>();
  const applied = new Set<string>();

  const applyLayer = (
    entries: ReadonlyArray<RuleOverride>,
    sourceLabel: string,
    activeExtends: readonly string[],
    layerOrigin: { kind: "preset"; presetName: string } | { kind: "local" },
  ): void => {
    const seenInLayer = new Set<string>();
    for (const rawEntry of entries) {
      const parsedOverride = RuleOverrideSchema.safeParse(rawEntry);
      if (!parsedOverride.success) {
        const issueMsg = parsedOverride.error.issues.map((i) => i.message).join("; ");
        throw configError(configPath, `Invalid rule entry in ${sourceLabel}: ${issueMsg}`);
      }
      const override = parsedOverride.data;

      if (seenInLayer.has(override.id)) {
        throw configError(configPath, `Duplicate rule id "${override.id}" within ${sourceLabel}.`);
      }
      seenInLayer.add(override.id);

      const existing = ruleMap.get(override.id);
      if (existing) {
        const merged = mergeRuleOverride(existing.rule, override, configPath, sourceLabel);
        const nextSource: RuleSource =
          layerOrigin.kind === "local" ? "override" : existing.source;
        ruleMap.set(override.id, {
          rule: merged,
          source: nextSource,
          ...(existing.preset !== undefined ? { preset: existing.preset } : {}),
        });
        continue;
      }

      const fullRule = RuleSchema.safeParse(rawEntry);
      if (fullRule.success) {
        ruleMap.set(override.id, {
          rule: fullRule.data as AstRule,
          source: layerOrigin.kind === "preset" ? "preset" : "local",
          ...(layerOrigin.kind === "preset" ? { preset: layerOrigin.presetName } : {}),
        });
        continue;
      }

      if (
        override.message !== undefined &&
        override.severity !== undefined &&
        override.penalty !== undefined &&
        (override.pattern !== undefined || override.kind !== undefined)
      ) {
        const issueMsg = fullRule.error.issues.map((i) => i.message).join("; ");
        throw configError(configPath, `Invalid rule "${override.id}" in ${sourceLabel}: ${issueMsg}`);
      }

      const extendsContext = activeExtends.length > 0 ? activeExtends.join(", ") : "(none)";
      throw configError(
        configPath,
        `Unknown rule id "${override.id}" in ${sourceLabel} (not found in extended presets: ${extendsContext}). ` +
          "Provide a full rule definition (id, message, severity, penalty, pattern or kind) to add a new custom rule.",
      );
    }
  };

  const applyPreset = (presetName: string): void => {
    if (visiting.has(presetName)) {
      const cycle = [...visiting, presetName].join(" -> ");
      throw configError(configPath, `Cyclic preset extends detected: ${cycle}`);
    }
    if (applied.has(presetName)) {
      return;
    }

    const preset = Object.hasOwn(registry, presetName) ? registry[presetName] : undefined;
    if (!preset) {
      throw configError(
        configPath,
        `Unknown preset "${presetName}". Available built-in presets: ${Object.keys(registry).join(", ")}`,
      );
    }

    visiting.add(presetName);
    const parentExtends =
      preset.extends === undefined
        ? []
        : normaliseExtendsList(preset.extends, undefined, configPath);
    for (const parent of parentExtends) {
      applyPreset(parent);
    }
    visiting.delete(presetName);

    applied.add(presetName);
    applyLayer(preset.rules, `preset "${presetName}"`, parentExtends, {
      kind: "preset",
      presetName,
    });
  };

  for (const presetName of extendsList) {
    applyPreset(presetName);
  }

  if (options.rules !== undefined) {
    if (!Array.isArray(options.rules)) {
      throw configError(configPath, "Invalid 'rules': expected an array of rule objects.");
    }
    applyLayer(options.rules, "config.rules", extendsList, { kind: "local" });
  }

  const resolved: ResolvedRuleEntry[] = [];
  for (const entry of ruleMap.values()) {
    if (!options.includeDisabled && entry.rule.enabled === false) {
      continue;
    }
    const { enabled: _enabled, ...activeRule } = entry.rule;
    resolved.push({
      rule: options.includeDisabled ? entry.rule : activeRule,
      source: entry.source,
      ...(entry.preset !== undefined ? { preset: entry.preset } : {}),
    });
  }
  return resolved;
}

/**
 * Compose rules from `extends` presets (depth-first, left-to-right) and
 * project `rules` overrides, enforcing monotonic `severityFloor` constraints,
 * same-list duplicate rejection, and fail-fast checks for unknown presets
 * or unknown partial overrides.
 */
export function resolveRules(options: ResolveRulesOptions = {}): AstRule[] {
  return resolveRulesWithSource(options).map((entry) => entry.rule);
}

export function hasDisqualifier(violations: readonly (LintViolation | AstRule | any)[] = []): boolean {
  return (violations ?? []).some((v) => v?.action === "disqualify");
}

export function isDisqualified(violations: readonly any[] = []): boolean {
  return hasDisqualifier(violations);
}

export function calculatePenalty(violations: readonly any[] = []): number {
  return (violations ?? []).reduce((acc, v) => {
    const p = typeof v?.penalty === "number" ? v.penalty : 0;
    return acc + p;
  }, 0);
}

export const totalPenalty = calculatePenalty;

export function aggregatePenalties(violations: readonly any[] = []): { total: number; disqualified: boolean } {
  return {
    total: calculatePenalty(violations),
    disqualified: hasDisqualifier(violations),
  };
}

// convenience re-export of z for schema consumers
export { z };
