import type { Rule } from "eslint";
import { matchesAnyPath } from "../utils/paths.js";

export const DEFAULT_ENV_ALLOWED_PATHS: readonly string[] = ["**/config/**", "**/env/**"];

export type PathAllowlistOptions = {
  allowPaths?: string[];
};

function staticPropertyName(node: Rule.Node & { type: "MemberExpression" }): string | undefined {
  if (!node.computed && node.property.type === "Identifier") {
    return node.property.name;
  }
  if (node.computed && node.property.type === "Literal" && typeof node.property.value === "string") {
    return node.property.value;
  }
  return undefined;
}

function isProcessEnv(node: Rule.Node): boolean {
  if (node.type !== "MemberExpression") {
    return false;
  }
  if (node.object.type !== "Identifier" || node.object.name !== "process") {
    return false;
  }
  return staticPropertyName(node) === "env";
}

const rule: Rule.RuleModule = {
  meta: {
    type: "suggestion",
    docs: {
      description: "Disallow direct process.env reads outside the config boundary",
      url: "https://github.com/parth5012/perfgym/tree/main/packages/eslint-plugin-perfgym#readme",
    },
    schema: [
      {
        type: "object",
        properties: {
          allowPaths: {
            type: "array",
            items: { type: "string" },
            description: "Globs where process.env reads are allowed",
          },
        },
        additionalProperties: false,
      },
    ],
    messages: {
      envRead:
        "Avoid direct process.env reads outside the config boundary. Centralize environment parsing in src/config/ or src/env/.",
    },
  },
  create(context) {
    const options = (context.options[0] ?? {}) as PathAllowlistOptions;
    const allowPaths = options.allowPaths ?? DEFAULT_ENV_ALLOWED_PATHS;
    return {
      MemberExpression(node) {
        if (!isProcessEnv(node)) {
          return;
        }
        if (matchesAnyPath(context.filename, allowPaths, context.cwd)) {
          return;
        }
        context.report({ node, messageId: "envRead" });
      },
    };
  },
};

export const envRead = rule;
