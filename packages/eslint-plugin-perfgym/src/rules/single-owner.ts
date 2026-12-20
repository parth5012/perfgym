import type { Rule } from "eslint";

const rule: Rule.RuleModule = {
  meta: {
    type: "suggestion",
    docs: {
      description: "Disallow exported mutable module bindings (export let / export var)",
      url: "https://github.com/parth5012/perfgym/tree/main/packages/eslint-plugin-perfgym#readme",
    },
    schema: [],
    messages: {
      singleOwner:
        "Avoid exported mutable module bindings; keep state behind a single owner (use const exports or encapsulate state).",
    },
  },
  create(context) {
    return {
      ExportNamedDeclaration(node) {
        const declaration = node.declaration;
        if (declaration?.type === "VariableDeclaration" && declaration.kind !== "const") {
          context.report({ node: declaration, messageId: "singleOwner" });
        }
      },
    };
  },
};

export const singleOwner = rule;
