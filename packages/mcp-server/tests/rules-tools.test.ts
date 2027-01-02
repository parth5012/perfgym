import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { tmpdir } from "node:os";
import { PerfGymMcpServer } from "../src/index.js";

describe("PerfGym MCP perfgym_rules_* tools (#136)", () => {
  let workDir: string;
  let server: PerfGymMcpServer;

  async function callTool(name: string, args: Record<string, unknown>) {
    const res = await server.handleJsonRpcRequest({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    });
    return res.result as { content: Array<{ text: string }>; isError?: boolean };
  }

  beforeEach(() => {
    workDir = fs.mkdtempSync(path.join(tmpdir(), "perfgym-mcp-rules-"));
    fs.mkdirSync(path.join(workDir, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(workDir, ".perfgym.yaml"),
      [
        "# Keep MCP comment",
        'version: "1.0"',
        "target:",
        '  name: "mcp-rules"',
        '  language: "typescript"',
        '  files: ["src/**/*.ts"]',
        "invariants:",
        '  command: "node -e \'process.exit(0)\'"',
        "metrics:",
        '  - name: "latency"',
        '    command: "node -e \'console.log(1)\'"',
        '    goal: "minimize"',
        "    weight: 1",
        "rules: []",
        "",
      ].join("\n"),
      "utf8",
    );
    fs.writeFileSync(
      path.join(workDir, "src", "app.ts"),
      "export function run(): void {\n  badSyncApi('x');\n}\nfunction badSyncApi(_x: string): void {}\n",
      "utf8",
    );
    server = new PerfGymMcpServer({ cwd: workDir });
  });

  afterEach(() => {
    fs.rmSync(workDir, { recursive: true, force: true });
  });

  it("supports list/search/show and dryRun:true default before dryRun:false write, test, trial, promote, duplicate check, and remove", async () => {
    const listRes = await callTool("perfgym_rules_list", {});
    expect(listRes.isError).not.toBe(true);
    expect(JSON.parse(listRes.content[0]!.text).rules.length).toBeGreaterThan(0);

    const searchRes = await callTool("perfgym_rules_search", {
      query: "eval",
      exampleCode: "eval('1');",
    });
    expect(searchRes.isError).not.toBe(true);
    const searchDoc = JSON.parse(searchRes.content[0]!.text) as {
      matches: Array<{ id: string; matchesExample: boolean }>;
    };
    expect(searchDoc.matches.some((m) => m.id === "no-dynamic-eval" && m.matchesExample)).toBe(true);

    // dryRun omitted defaults to true -> preview only, writes nothing
    const previewRes = await callTool("perfgym_rules_add", {
      id: "no-bad-sync-api",
      pattern: "badSyncApi($$$)",
      message: "Avoid badSyncApi",
      fix: "Use goodAsyncApi",
      bad: "badSyncApi('x');",
      good: "goodAsyncApi('x');",
    });
    expect(previewRes.isError).not.toBe(true);
    const previewDoc = JSON.parse(previewRes.content[0]!.text) as { status: string; dryRun: boolean };
    expect(previewDoc.status).toBe("preview");
    expect(previewDoc.dryRun).toBe(true);
    expect(fs.existsSync(path.join(workDir, ".perfgym-rules", "no-bad-sync-api"))).toBe(false);

    // explicit dryRun: false writes fixtures + .perfgym.yaml preserving comments
    const addRes = await callTool("perfgym_rules_add", {
      id: "no-bad-sync-api",
      pattern: "badSyncApi($$$)",
      message: "Avoid badSyncApi",
      fix: "Use goodAsyncApi",
      bad: "badSyncApi('x');",
      good: "goodAsyncApi('x');",
      dryRun: false,
    });
    expect(addRes.isError).not.toBe(true);
    const addDoc = JSON.parse(addRes.content[0]!.text) as { status: string; undoCommand: string };
    expect(addDoc.status).toBe("created");
    expect(addDoc.undoCommand).toBe("perfgym rules remove no-bad-sync-api --yes");
    expect(fs.readFileSync(path.join(workDir, ".perfgym.yaml"), "utf8")).toContain("# Keep MCP comment");

    const showRes = await callTool("perfgym_rules_show", { id: "no-bad-sync-api" });
    expect(JSON.parse(showRes.content[0]!.text).rule.fix).toBe("Use goodAsyncApi");

    const testRes = await callTool("perfgym_rules_test", { id: "no-bad-sync-api" });
    expect(JSON.parse(testRes.content[0]!.text).passed).toBe(true);

    const trialRes = await callTool("perfgym_rules_trial", { id: "no-bad-sync-api" });
    const trialDoc = JSON.parse(trialRes.content[0]!.text) as {
      withoutCount: number;
      withCount: number;
      newViolations: Array<{ ruleId: string }>;
    };
    expect(trialDoc.withoutCount).toBe(0);
    expect(trialDoc.withCount).toBe(1);
    expect(trialDoc.newViolations[0]?.ruleId).toBe("no-bad-sync-api");

    const promoteRes = await callTool("perfgym_rules_promote", {
      id: "no-bad-sync-api",
      to: "error",
    });
    expect(JSON.parse(promoteRes.content[0]!.text).newSeverity).toBe("error");

    const dupRes = await callTool("perfgym_rules_add", {
      id: "no-bad-sync-api",
      pattern: "badSyncApi($$$)",
      message: "Dup",
      bad: "badSyncApi('x');",
      dryRun: false,
    });
    expect(dupRes.isError).toBe(true);
    expect(JSON.parse(dupRes.content[0]!.text).error.kind).toBe("RuleExistsError");

    const removeRes = await callTool("perfgym_rules_remove", {
      id: "no-bad-sync-api",
      yes: true,
    });
    expect(JSON.parse(removeRes.content[0]!.text).status).toBe("removed");
    expect(fs.existsSync(path.join(workDir, ".perfgym-rules", "no-bad-sync-api"))).toBe(false);
  });

  it("exposes the merged preset+local discovery view with source filters, example search, and show (#134)", async () => {
    const presetOnly = await callTool("perfgym_rules_list", { source: "preset" });
    expect(presetOnly.isError).not.toBe(true);
    const presetDoc = JSON.parse(presetOnly.content[0]!.text) as {
      rules: Array<{ source: string }>;
    };
    expect(presetDoc.rules.length).toBeGreaterThan(0);
    expect(presetDoc.rules.every((r) => r.source === "preset")).toBe(true);

    fs.writeFileSync(
      path.join(workDir, ".perfgym.yaml"),
      [
        'version: "1.0"',
        "target:",
        '  name: "mcp-rules"',
        '  language: "typescript"',
        '  files: ["src/**/*.ts"]',
        "invariants:",
        '  command: "node -e \'process.exit(0)\'"',
        "metrics:",
        '  - name: "latency"',
        '    command: "node -e \'console.log(1)\'"',
        '    goal: "minimize"',
        "    weight: 1",
        'extends: ["perfgym:typescript-perf"]',
        "rules:",
        "  - id: no-await-in-loops",
        "    severity: warning",
        "    penalty: 7",
        '    message: "MCP override message"',
        "",
      ].join("\n"),
      "utf8",
    );

    const overrideList = await callTool("perfgym_rules_list", { source: "override" });
    const overrideDoc = JSON.parse(overrideList.content[0]!.text) as {
      rules: Array<{
        id: string;
        source: string;
        severity: string;
        penalty: number;
        message: string;
        preset?: string;
      }>;
    };
    expect(overrideDoc.rules).toHaveLength(1);
    expect(overrideDoc.rules[0]).toMatchObject({
      id: "no-await-in-loops",
      source: "override",
      preset: "perfgym:typescript-perf",
      severity: "warning",
      penalty: 7,
      message: "MCP override message",
    });

    fs.writeFileSync(
      path.join(workDir, "snippet.ts"),
      "for (const row of rows) { await handle(row); }\n",
      "utf8",
    );
    const exampleSearch = await callTool("perfgym_rules_search", { example: "snippet.ts" });
    const exampleDoc = JSON.parse(exampleSearch.content[0]!.text) as {
      matches: Array<{ id: string; matchesExample: boolean }>;
    };
    expect(exampleDoc.matches[0]).toMatchObject({
      id: "no-await-in-loops",
      matchesExample: true,
    });

    const showRes = await callTool("perfgym_rules_show", { id: "no-await-in-loops" });
    expect(JSON.parse(showRes.content[0]!.text).rule.source).toBe("override");

    fs.rmSync(path.join(workDir, ".perfgym.yaml"));
    const preInit = await callTool("perfgym_rules_list", {});
    const preInitDoc = JSON.parse(preInit.content[0]!.text) as {
      initialized: boolean;
      rules: Array<{ id: string; source: string }>;
    };
    expect(preInitDoc.initialized).toBe(false);
    expect(
      preInitDoc.rules.some((r) => r.id === "no-await-in-loops" && r.source === "preset"),
    ).toBe(true);
  });

  it("overrides a preset rule through one per-id entry and keeps its disqualifier", async () => {
    const preview = await callTool("perfgym_rules_override", {
      id: "no-any-cast",
      penalty: 42,
    });
    expect(preview.isError).not.toBe(true);
    const previewDoc = JSON.parse(preview.content[0]!.text) as { status: string; effectiveRule: { action: string; penalty: number } };
    expect(previewDoc.status).toBe("preview");
    expect(previewDoc.effectiveRule.action).toBe("disqualify");
    expect(previewDoc.effectiveRule.penalty).toBe(42);

    const applied = await callTool("perfgym_rules_override", {
      id: "no-any-cast",
      penalty: 42,
      yes: true,
    });
    expect(applied.isError).not.toBe(true);
    const appliedDoc = JSON.parse(applied.content[0]!.text) as {
      status: string;
      created: boolean;
      effectiveRule: { action: string; severityFloor?: string };
    };
    expect(appliedDoc.status).toBe("updated");
    expect(appliedDoc.created).toBe(true);
    expect(appliedDoc.effectiveRule.action).toBe("disqualify");
    expect(appliedDoc.effectiveRule.severityFloor).toBe("error");

    const yaml = fs.readFileSync(path.join(workDir, ".perfgym.yaml"), "utf8");
    expect(yaml).toContain("# Keep MCP comment");
    expect(yaml).toContain("- id: no-any-cast");
    expect(yaml).toContain("penalty: 42");
    expect(yaml).not.toContain("pattern: $_ as any");
  });

  it("exposes yes on perfgym_rules_promote schema and requires yes:true (or dryRun:false) for to:'pack'", async () => {
    const repoRoot = path.resolve(import.meta.dirname, "..", "..", "..");
    const listRes = await server.handleJsonRpcRequest({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list",
      params: {},
    });
    const tools = (
      listRes.result as {
        tools: Array<{ name: string; inputSchema: { properties: Record<string, unknown> } }>;
      }
    ).tools;
    const promoteTool = tools.find((t) => t.name === "perfgym_rules_promote");
    expect(promoteTool?.inputSchema.properties.yes).toBeDefined();

    // Isolated fake PerfGym checkout so we never touch the real pack.
    const checkout = fs.mkdtempSync(path.join(tmpdir(), "perfgym-mcp-pack-"));
    try {
      const packRel = path.join("packages", "linter", "src", "defaults", "rules.yaml");
      const packPath = path.join(checkout, packRel);
      const fixturesRoot = path.join(checkout, "packages", "linter", "tests", "fixtures");
      const projDir = path.join(checkout, "project");
      fs.mkdirSync(path.dirname(packPath), { recursive: true });
      fs.copyFileSync(path.join(repoRoot, packRel), packPath);
      fs.copyFileSync(path.join(repoRoot, "package.json"), path.join(checkout, "package.json"));
      fs.mkdirSync(fixturesRoot, { recursive: true });
      fs.mkdirSync(path.join(projDir, "src"), { recursive: true });
      fs.writeFileSync(
        path.join(projDir, ".perfgym.yaml"),
        [
          'version: "1.0"',
          "target:",
          '  name: "pack-mcp"',
          '  language: "typescript"',
          '  files: ["src/**/*.ts"]',
          "invariants:",
          '  command: "node -e \'process.exit(0)\'"',
          "metrics:",
          '  - name: "latency"',
          '    command: "node -e \'console.log(1)\'"',
          '    goal: "minimize"',
          "    weight: 1",
          "rules: []",
          "",
        ].join("\n"),
        "utf8",
      );
      fs.writeFileSync(
        path.join(projDir, "src", "app.ts"),
        "export function run() { badPackApi(); }\nfunction badPackApi() {}\n",
        "utf8",
      );

      const packServer = new PerfGymMcpServer({ cwd: projDir });
      const callPack = async (name: string, args: Record<string, unknown>) => {
        const res = await packServer.handleJsonRpcRequest({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name, arguments: args },
        });
        return res.result as { content: Array<{ text: string }>; isError?: boolean };
      };

      const added = await callPack("perfgym_rules_add", {
        id: "no-bad-pack-api",
        pattern: "badPackApi($$$)",
        message: "Avoid badPackApi",
        bad: "badPackApi();",
        good: "goodPackApi();",
        dryRun: false,
      });
      expect(added.isError).not.toBe(true);

      const originalPack = fs.readFileSync(packPath, "utf8");

      // Default (neither yes nor dryRun) -> preview only, nothing written.
      const defaultPreview = await callPack("perfgym_rules_promote", {
        id: "no-bad-pack-api",
        to: "pack",
      });
      expect(defaultPreview.isError).not.toBe(true);
      expect(JSON.parse(defaultPreview.content[0]!.text)).toMatchObject({
        status: "preview",
        dryRun: true,
      });
      expect(fs.readFileSync(packPath, "utf8")).toBe(originalPack);

      // dryRun: true + yes: true -> validation error, nothing written.
      const conflict = await callPack("perfgym_rules_promote", {
        id: "no-bad-pack-api",
        to: "pack",
        dryRun: true,
        yes: true,
      });
      expect(conflict.isError).toBe(true);
      expect(JSON.parse(conflict.content[0]!.text).error.kind).toBe("RuleValidationError");
      expect(fs.readFileSync(packPath, "utf8")).toBe(originalPack);

      // yes: true -> writes into the pack checkout.
      const promoted = await callPack("perfgym_rules_promote", {
        id: "no-bad-pack-api",
        to: "pack",
        yes: true,
      });
      expect(promoted.isError).not.toBe(true);
      expect(JSON.parse(promoted.content[0]!.text)).toMatchObject({
        status: "promoted",
        dryRun: false,
      });
      expect(fs.readFileSync(packPath, "utf8")).toContain("id: no-bad-pack-api");
      expect(fs.existsSync(path.join(fixturesRoot, "no-bad-pack-api", "bad.ts"))).toBe(true);
    } finally {
      fs.rmSync(checkout, { recursive: true, force: true });
    }
  });
});
