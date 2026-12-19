import * as fs from "node:fs";
import * as path from "node:path";

/**
 * Shared project language detection.
 *
 * Lives in its own module so both `engine.ts` (starter config) and
 * `scaffold.ts` (stack auto-detection) can use it without a circular import.
 */
export type SupportedLanguage = "typescript" | "javascript" | "python" | "go" | "kotlin" | "rust";

/**
 * Detect language of project in root directory.
 */
export function detectProjectLanguage(rootDir: string): SupportedLanguage {
  if (fs.existsSync(path.join(rootDir, "tsconfig.json"))) return "typescript";
  if (fs.existsSync(path.join(rootDir, "Cargo.toml"))) return "rust";
  if (fs.existsSync(path.join(rootDir, "pyproject.toml")) || fs.existsSync(path.join(rootDir, "requirements.txt"))) return "python";
  if (fs.existsSync(path.join(rootDir, "go.mod"))) return "go";
  if (fs.existsSync(path.join(rootDir, "build.gradle.kts"))) return "kotlin";
  if (fs.existsSync(path.join(rootDir, "package.json"))) return "typescript";
  return "typescript";
}
