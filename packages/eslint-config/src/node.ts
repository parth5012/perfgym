import globals from "globals";
import tseslint from "typescript-eslint";
import type { Linter } from "eslint";
import { base } from "./base.js";
import { definePreset } from "./define-preset.js";

export const node: Linter.Config[] = definePreset(
  tseslint.config(...base, {
    languageOptions: {
      globals: {
        ...globals.node,
      },
    },
  }),
);

export default node;
