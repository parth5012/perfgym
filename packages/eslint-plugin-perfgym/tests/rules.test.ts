import { readFileSync } from "node:fs";
import { RuleTester } from "eslint";
import { describe, expect, it } from "vitest";
import tseslint from "typescript-eslint";
import plugin, { PLUGIN_VERSION, configs, rules } from "../src/index.js";

RuleTester.describe = describe;
RuleTester.it = it;
RuleTester.itOnly = it.only;

const ruleTester = new RuleTester({
  languageOptions: {
    parser: tseslint.parser,
    parserOptions: {
      ecmaVersion: "latest",
      sourceType: "module",
      ecmaFeatures: { jsx: true },
    },
  },
});

describe("no-comments", () => {
  ruleTester.run("no-comments", rules["no-comments"], {
    valid: [
      "// eslint-disable-next-line no-console\nconsole.log(1);",
      "// @ts-expect-error intentional\nconst suppressed = 1;",
      "/* prettier-ignore */\nconst formatted = 1;",
      "// c8 ignore next\nconst covered = 1;",
      { code: "// keep this note\nconst kept = 1;", options: [{ allow: ["^keep this note$"] }] },
    ],
    invalid: [
      { code: "// plain comment\nconst a = 1;", errors: [{ messageId: "noComments" }] },
      { code: "/* block comment */\nconst b = 2;", errors: [{ messageId: "noComments" }] },
      { code: "// TODO: later\nconst c = 3;", errors: [{ messageId: "noComments" }] },
    ],
  });
});

describe("empty-catch", () => {
  ruleTester.run("empty-catch", rules["empty-catch"], {
    valid: ["try { risky(); } catch (error) { console.error(error); }", "try { risky(); } finally { cleanup(); }"],
    invalid: [
      { code: "try { risky(); } catch (error) {}", errors: [{ messageId: "emptyCatch" }] },
      { code: "try { risky(); } catch {}", errors: [{ messageId: "emptyCatch" }] },
    ],
  });
});

describe("single-owner", () => {
  ruleTester.run("single-owner", rules["single-owner"], {
    valid: ["export const counter = 0;", "let localCounter = 0;", "const state = { value: 1 };"],
    invalid: [
      { code: "export let counter = 0;", errors: [{ messageId: "singleOwner" }] },
      { code: "export var flag = true;", errors: [{ messageId: "singleOwner" }] },
    ],
  });
});

describe("env-read", () => {
  ruleTester.run("env-read", rules["env-read"], {
    valid: [
      { code: "const secret = process.env.SECRET;", filename: "src/config/settings.ts" },
      { code: "const secret = process.env.SECRET;", filename: "src/env/settings.ts" },
      "const args = process.argv;",
    ],
    invalid: [
      { code: "const secret = process.env.SECRET;", filename: "src/app.ts", errors: [{ messageId: "envRead" }] },
      { code: "const { HOME } = process.env;", filename: "src/app.ts", errors: [{ messageId: "envRead" }] },
      {
        code: "const secret = process.env.SECRET;",
        filename: "src/vendor/settings.ts",
        options: [{ allowPaths: ["**/config/**"] }],
        errors: [{ messageId: "envRead" }],
      },
    ],
  });
});

describe("raw-fetch", () => {
  ruleTester.run("raw-fetch", rules["raw-fetch"], {
    valid: [
      { code: "const res = await fetch('/x');", filename: "src/api/http.ts" },
      "client.get('/x');",
    ],
    invalid: [
      {
        code: "const res = await fetch('/x');",
        filename: "src/app.ts",
        errors: [{ messageId: "rawFetch" }],
      },
      {
        code: "const res = await window.fetch('/x');",
        filename: "src/app.ts",
        errors: [{ messageId: "rawFetch" }],
      },
    ],
  });
});

describe("plugin shape", () => {
  it("exposes every documented rule and version", () => {
    expect(Object.keys(rules).sort()).toEqual([
      "empty-catch",
      "env-read",
      "no-comments",
      "raw-fetch",
      "single-owner",
    ]);
    const pkg = JSON.parse(
      readFileSync(new URL("../package.json", import.meta.url), "utf8"),
    ) as { version: string };
    expect(PLUGIN_VERSION).toBe(pkg.version);
    expect(plugin.meta?.version).toBe(pkg.version);
  });

  it("recommended config only references rules the plugin defines", () => {
    const configured = Object.keys(configs.recommended.rules ?? {});
    expect(configured).not.toEqual([]);
    for (const id of configured) {
      const bare = id.replace(/^perfgym\//, "");
      expect(Object.hasOwn(rules, bare)).toBe(true);
    }
  });
});
