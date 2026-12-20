import type { Linter } from "eslint";

/**
 * Normalizes a `typescript-eslint` flat-config array to ESLint's own
 * `Linter.Config[]` type. The two declarations come from separate copies of
 * `@eslint/core` types, so they are structurally identical but nominally
 * incompatible.
 */
export function definePreset(configs: unknown): Linter.Config[] {
  return configs as Linter.Config[];
}
