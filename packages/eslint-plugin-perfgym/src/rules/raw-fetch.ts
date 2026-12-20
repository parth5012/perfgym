import type { Rule } from "eslint";
import { matchesAnyPath } from "../utils/paths.js";
import type { PathAllowlistOptions } from "./env-read.js";

export const DEFAULT_FETCH_ALLOWED_PATHS: readonly string[] = [
  "**/api/**",
  "**/client/**",
  "**/transport/**",
];

const FETCH_GLOBALS = new Set(["window", "globalThis", "global", "self"]);

const rule: Rule.RuleModule = {
  meta: {
    type: "suggestion",
    docs: {
      description: "Disallow raw fetch() calls outside the transport/API client boundary",
      url: "https://github.com/parth5012/perfgym/tree/main/packages/eslint-plugin-perfgym#readme",
    },
    schema: [
      {
        type: "object",
        properties: {
          allowPaths: {
            type: "array",
            items: { type: "string" },
            description: "Globs where raw fetch() calls are allowed",
          },
        },
        additionalProperties: false,
      },
    ],
    messages: {
      rawFetch:
        "Avoid raw fetch() calls outside the transport/API client boundary. Route HTTP through a typed client with timeouts and error handling.",
    },
  },
  create(context) {
    const options = (context.options[0] ?? {}) as PathAllowlistOptions;
    const allowPaths = options.allowPaths ?? DEFAULT_FETCH_ALLOWED_PATHS;
    return {
      CallExpression(node) {
        const callee = node.callee;
        let isFetch = false;
        if (callee.type === "Identifier") {
          isFetch = callee.name === "fetch";
        } else if (
          callee.type === "MemberExpression" &&
          !callee.computed &&
          callee.property.type === "Identifier"
        ) {
          isFetch =
            callee.property.name === "fetch" &&
            callee.object.type === "Identifier" &&
            FETCH_GLOBALS.has(callee.object.name);
        }
        if (!isFetch) {
          return;
        }
        if (matchesAnyPath(context.filename, allowPaths, context.cwd)) {
          return;
        }
        context.report({ node, messageId: "rawFetch" });
      },
    };
  },
};

export const rawFetch = rule;
