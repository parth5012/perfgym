import js from "@eslint/js";
import globals from "globals";
import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    ignores: [
      "dist/**",
      "node_modules/**",
      ".perfgym/**",
      ".tmp/**",
      "examples/**",
      "demo/**",
      "packages/lint-packs/**",
      "packages/eslint-config/dist/**",
      "packages/eslint-plugin-perfgym/dist/**",
      "tests/gym/corpus/**",
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    languageOptions: {
      globals: {
        ...globals.node,
      },
      parserOptions: {
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      "no-empty": ["error", { allowEmptyCatch: true }],
      "@typescript-eslint/no-explicit-any": "off",
      "@typescript-eslint/no-this-alias": ["error", { allowedNames: ["self", "pipeline"] }],
      "@typescript-eslint/no-unused-vars": [
        "warn",
        {
          argsIgnorePattern: "^_",
          varsIgnorePattern: "^_",
          caughtErrorsIgnorePattern: "^_",
        },
      ],
    },
  },
  {
    files: ["**/*.test.ts", "**/test-fixtures.ts"],
    rules: {
      "no-control-regex": "off",
    },
  },
);
