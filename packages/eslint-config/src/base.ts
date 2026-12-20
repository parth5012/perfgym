import js from "@eslint/js";
import perfgym from "@perfgym/eslint-plugin-perfgym";
import tseslint from "typescript-eslint";
import type { Linter } from "eslint";
import { definePreset } from "./define-preset.js";

export const base: Linter.Config[] = definePreset(
  tseslint.config(
    {
      ignores: [
        "dist/**",
        "build/**",
        "coverage/**",
        "node_modules/**",
        ".perfgym/**",
        ".expo/**",
        "android/**",
        "ios/**",
      ],
    },
    js.configs.recommended,
    ...tseslint.configs.recommended,
    {
      plugins: { perfgym },
      rules: {
        "no-empty": ["error", { allowEmptyCatch: false }],
        "no-eval": "error",
        "no-implied-eval": "error",
        "no-new-func": "error",
        "no-var": "error",
        "prefer-const": "error",
        eqeqeq: ["error", "always"],
        "@typescript-eslint/no-explicit-any": "error",
        "@typescript-eslint/no-unused-vars": [
          "error",
          {
            argsIgnorePattern: "^_",
            varsIgnorePattern: "^_",
            caughtErrorsIgnorePattern: "^_",
          },
        ],
        "perfgym/no-comments": "error",
        "perfgym/empty-catch": "error",
        "perfgym/single-owner": "error",
        "perfgym/env-read": "warn",
        "perfgym/raw-fetch": "warn",
      },
    },
  ),
);

export default base;
