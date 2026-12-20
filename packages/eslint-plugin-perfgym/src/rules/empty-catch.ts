import type { Rule } from "eslint";

const rule: Rule.RuleModule = {
  meta: {
    type: "problem",
    docs: {
      description: "Disallow empty catch blocks that swallow errors silently",
      url: "https://github.com/parth5012/perfgym/tree/main/packages/eslint-plugin-perfgym#readme",
    },
    schema: [],
    messages: {
      emptyCatch: "Empty catch block swallows errors silently. Log, handle, or rethrow the error.",
    },
  },
  create(context) {
    return {
      CatchClause(node) {
        if (node.body.type === "BlockStatement" && node.body.body.length === 0) {
          context.report({ node, messageId: "emptyCatch" });
        }
      },
    };
  },
};

export const emptyCatch = rule;
