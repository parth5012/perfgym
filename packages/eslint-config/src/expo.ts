import reactHooks from "eslint-plugin-react-hooks";
import globals from "globals";
import tseslint from "typescript-eslint";
import type { Linter } from "eslint";
import { base } from "./base.js";
import { definePreset } from "./define-preset.js";

export const expo: Linter.Config[] = definePreset(
  tseslint.config(
    ...base,
    {
      languageOptions: {
        globals: {
          ...globals.browser,
          ...globals.node,
        },
        parserOptions: {
          ecmaFeatures: { jsx: true },
        },
      },
    },
    {
      plugins: { "react-hooks": reactHooks },
      rules: {
        "react-hooks/rules-of-hooks": "error",
        "react-hooks/exhaustive-deps": "warn",
      },
    },
  ),
);

export default expo;
