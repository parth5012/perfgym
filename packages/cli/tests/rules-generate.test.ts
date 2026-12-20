import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { tmpdir } from "node:os";
import {
  draftPatternForAdd,
  type DraftPatternDeps,
} from "../src/commands/rules.js";

interface CapturedDraft {
  driverName: string;
  driverOptions: Record<string, unknown>;
  request: { bad: string; good?: string; language?: string };
}

describe("draftPatternForAdd wiring (#138)", () => {
  let project: string;
  let captured: CapturedDraft[];

  const fakeDriverFactory = (): NonNullable<DraftPatternDeps["createDriverFn"]> =>
    ((driverName: string, driverOptions?: Record<string, unknown>) => {
      return {
        name: "fake",
        complete: async () => {
          throw new Error("complete is not used by --generate");
        },
        draftRulePattern: async (request: CapturedDraft["request"]) => {
          captured.push({ driverName, driverOptions: driverOptions ?? {}, request });
          return { pattern: "legacyCall($A)", explanation: "drafted" };
        },
      } as never;
    }) as NonNullable<DraftPatternDeps["createDriverFn"]>;

  beforeEach(() => {
    captured = [];
    project = fs.mkdtempSync(path.join(tmpdir(), "perfgym-generate-wiring-"));
    fs.mkdirSync(path.join(project, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(project, "package.json"),
      JSON.stringify({ name: "generate-wiring", version: "1.0.0", type: "module" }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(project, ".perfgym.yaml"),
      [
        'version: "1.0"',
        "target:",
        "  name: generate-wiring",
        '  files: ["src/**/*.ts"]',
        "  language: python",
        "invariants:",
        '  command: "true"',
        "metrics: []",
        "llm:",
        "  provider: openai",
        "  model: gpt-4o-mini",
        "  api_key_env: PERFGYM_TEST_KEY",
      ].join("\n") + "\n",
      "utf8",
    );
  });

  afterEach(() => {
    delete process.env.PERFGYM_TEST_KEY;
    fs.rmSync(project, { recursive: true, force: true });
  });

  it("reads the API key from llm.apiKeyEnv and defaults the language to target.language", async () => {
    process.env.PERFGYM_TEST_KEY = "secret-key";
    const result = await draftPatternForAdd(
      project,
      { bad: "legacyCall(1);" },
      { createDriverFn: fakeDriverFactory() },
    );

    expect(result.pattern).toBe("legacyCall($A)");
    expect(captured).toHaveLength(1);
    expect(captured[0]!.driverOptions.apiKey).toBe("secret-key");
    expect(captured[0]!.request.language).toBe("python");
  });

  it("lets an explicit language override target.language", async () => {
    process.env.PERFGYM_TEST_KEY = "secret-key";
    await draftPatternForAdd(
      project,
      { bad: "legacyCall(1);", language: "typescript" },
      { createDriverFn: fakeDriverFactory() },
    );

    expect(captured[0]!.request.language).toBe("typescript");
  });

  it("fails clearly when the driver cannot draft patterns", async () => {
    const factory = (() => ({ name: "cli" }) as never) as NonNullable<
      DraftPatternDeps["createDriverFn"]
    >;
    await expect(
      draftPatternForAdd(project, { bad: "legacyCall(1);" }, { createDriverFn: factory }),
    ).rejects.toThrow(/needs the api LLM driver/);
  });
});
