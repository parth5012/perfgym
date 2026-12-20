import type { ESLint, Linter } from "eslint";
import { emptyCatch } from "./rules/empty-catch.js";
import { envRead } from "./rules/env-read.js";
import { noComments } from "./rules/no-comments.js";
import { rawFetch } from "./rules/raw-fetch.js";
import { singleOwner } from "./rules/single-owner.js";

export const PLUGIN_NAME = "@perfgym/eslint-plugin-perfgym";
export const PLUGIN_VERSION = "0.1.0";

export const rules = {
  "no-comments": noComments,
  "empty-catch": emptyCatch,
  "single-owner": singleOwner,
  "env-read": envRead,
  "raw-fetch": rawFetch,
};

const pluginBase = {
  meta: { name: PLUGIN_NAME, version: PLUGIN_VERSION },
  rules,
} satisfies ESLint.Plugin;

export const recommendedConfig: Linter.Config = {
  plugins: { perfgym: pluginBase },
  rules: {
    "perfgym/no-comments": "error",
    "perfgym/empty-catch": "error",
    "perfgym/single-owner": "error",
    "perfgym/env-read": "warn",
    "perfgym/raw-fetch": "warn",
  },
};

export const configs: Record<string, Linter.Config> = {
  recommended: recommendedConfig,
};

const plugin: ESLint.Plugin = {
  ...pluginBase,
  configs,
};

export default plugin;
