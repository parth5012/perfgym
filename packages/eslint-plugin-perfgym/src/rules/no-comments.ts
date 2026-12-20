import type { Rule } from "eslint";

/**
 * Comment pragmas that are allowed by default because tooling depends on them.
 * Every entry is a regular expression tested against the trimmed comment text
 * (the text after `//`, `/*` or `#!`).
 */
export const DEFAULT_ALLOWED_COMMENT_PATTERNS: readonly string[] = [
  "^eslint-",
  "^@ts-",
  "^@typescript-eslint/",
  "^prettier-ignore",
  "^(?:c8|istanbul|v8|node:coverage) ignore",
  "^@perfgym",
  "^@vitest-environment",
  "^@jest-environment",
  "^@jsx",
  "^globals? (?:[A-Za-z_$][\\w$]*(?:\\s*,\\s*[A-Za-z_$][\\w$]*)*)$",
  "^/ <reference",
];

export type NoCommentsOptions = {
  allow?: string[];
};

const rule: Rule.RuleModule = {
  meta: {
    type: "suggestion",
    docs: {
      description: "Disallow comments, except allowed tooling pragmas",
      url: "https://github.com/parth5012/perfgym/tree/main/packages/eslint-plugin-perfgym#readme",
    },
    schema: [
      {
        type: "object",
        properties: {
          allow: {
            type: "array",
            items: { type: "string" },
            description: "Regular expressions for comment text that stays allowed",
          },
        },
        additionalProperties: false,
      },
    ],
    messages: {
      noComments:
        "Comments are not allowed. Put the explanation in code, tests, or docs; allow pragmas with the `allow` option.",
    },
  },
  create(context) {
    const options = (context.options[0] ?? {}) as NoCommentsOptions;
    const allowPatterns = (options.allow ?? DEFAULT_ALLOWED_COMMENT_PATTERNS).map(
      (pattern) => new RegExp(pattern),
    );
    return {
      Program() {
        for (const comment of context.sourceCode.getAllComments()) {
          const commentType: string = comment.type;
          if (commentType === "Shebang") {
            continue;
          }
          const text = comment.value.trim();
          if (allowPatterns.some((pattern) => pattern.test(text))) {
            continue;
          }
          context.report({
            loc: comment.loc ?? { line: 1, column: 0 },
            messageId: "noComments",
          });
        }
      },
    };
  },
};

export const noComments = rule;
