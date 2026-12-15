#!/usr/bin/env node
/**
 * Re-runnable packaging smoke test for Ticket #112.
 *
 * Packs perfgym with `npm pack`, installs the tarball into a fresh temp
 * consumer directory, confirms no `packages/` source tree or `tsx` runtime
 * dependency exists, verifies `.d.ts` declarations (no unresolved workspace
 * aliases) and built defaults exist, typechecks consumer imports across all
 * exported subpaths, and runs `perfgym --help` plus `perfgym-mcp` JSON-RPC
 * `initialize` + `tools/list`.
 */

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tempRoot = mkdtempSync(path.join(tmpdir(), "perfgym-pack-smoke-"));
const packDir = path.join(tempRoot, "pack");
const consumerDir = path.join(tempRoot, "consumer");
const isWin = process.platform === "win32";
const npmCmd = isWin ? "npm.cmd" : "npm";

/** Quote a cmd.exe argument safely so spaces in %TEMP% stay intact on Windows. */
function quoteCmdArg(arg) {
  return `"${String(arg).replace(/"/g, '""')}"`;
}

function runBinSync(cmd, args, options = {}) {
  if (!isWin) {
    return execFileSync(cmd, args, options);
  }
  const commandLine = [cmd, ...args].map(quoteCmdArg).join(" ");
  return execFileSync(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", `"${commandLine}"`], {
    ...options,
    windowsVerbatimArguments: true,
  });
}

function collectFiles(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) {
      collectFiles(full, out);
    } else {
      out.push(full);
    }
  }
  return out;
}

try {
  mkdirSync(packDir, { recursive: true });
  mkdirSync(consumerDir, { recursive: true });

  const packOut = runBinSync(npmCmd, ["pack", "--pack-destination", packDir], {
    cwd: repoRoot,
    encoding: "utf8",
  }).trim();
  const tarballName = packOut.split(/\r?\n/).pop()?.trim();
  assert.ok(tarballName, `Expected npm pack tarball name, got: ${packOut}`);
  const tarballPath = path.join(packDir, tarballName);
  assert.ok(existsSync(tarballPath), `Tarball not found: ${tarballPath}`);

  writeFileSync(
    path.join(consumerDir, "package.json"),
    JSON.stringify({ name: "perfgym-smoke-consumer", private: true, type: "module" }, null, 2),
    "utf8",
  );

  runBinSync(npmCmd, ["install", "--no-audit", "--no-fund", tarballPath], {
    cwd: consumerDir,
    stdio: "inherit",
  });

  const installedPkgDir = path.join(consumerDir, "node_modules", "perfgym");
  assert.ok(existsSync(installedPkgDir), "perfgym package directory missing after install");
  assert.equal(
    existsSync(path.join(installedPkgDir, "packages")),
    false,
    "source packages/ directory must NOT be shipped in tarball",
  );
  assert.equal(
    existsSync(path.join(consumerDir, "node_modules", ".bin", isWin ? "tsx.cmd" : "tsx")),
    false,
    "tsx binary must NOT be required or installed in consumer",
  );

  const typesDir = path.join(installedPkgDir, "dist", "types");
  assert.ok(
    existsSync(path.join(typesDir, "core", "src", "index.d.ts")),
    "expected .d.ts declaration output in dist/types/",
  );
  for (const file of collectFiles(typesDir)) {
    if (!file.endsWith(".d.ts")) continue;
    const text = readFileSync(file, "utf8");
    assert.equal(
      /^\s*(?:import|export)\b.*from\s+["']@perfgym\//m.test(text),
      false,
      `Unresolved @perfgym/* path alias in emitted declaration: ${file}`,
    );
  }

  assert.ok(
    existsSync(path.join(installedPkgDir, "dist", "defaults", "rules.yaml")),
    "expected dist/defaults/rules.yaml in installed package",
  );

  // Verify consumer TypeScript compilation against all 6 package exports
  const tscScript = path.join(repoRoot, "node_modules", "typescript", "bin", "tsc");
  writeFileSync(
    path.join(consumerDir, "check-exports.ts"),
    [
      'import type { PerfGymConfig } from "perfgym";',
      'import { blackhole } from "perfgym/bench";',
      'import { AstLinterEngine } from "perfgym/linter";',
      'import { runCli, McpServerCoordinator } from "perfgym/cli";',
      'import { PerfGymMcpServer } from "perfgym/mcp-server";',
      'import { detectWebProfile } from "perfgym/adapter-web";',
      "export type { PerfGymConfig };",
      "export { blackhole, AstLinterEngine, runCli, McpServerCoordinator, PerfGymMcpServer, detectWebProfile };",
      "",
    ].join("\n"),
    "utf8",
  );
  writeFileSync(
    path.join(consumerDir, "tsconfig.json"),
    JSON.stringify(
      {
        compilerOptions: {
          target: "ESNext",
          module: "ESNext",
          moduleResolution: "bundler",
          strict: true,
          skipLibCheck: false,
          noEmit: true,
        },
        include: ["check-exports.ts"],
      },
      null,
      2,
    ),
    "utf8",
  );
  execFileSync(process.execPath, [tscScript, "-p", path.join(consumerDir, "tsconfig.json")], {
    cwd: consumerDir,
    stdio: "inherit",
  });

  // Run both the installed .bin shim and the bin/*.js entrypoint directly
  const perfgymShim = path.join(consumerDir, "node_modules", ".bin", isWin ? "perfgym.cmd" : "perfgym");
  const helpOut = runBinSync(perfgymShim, ["--help"], {
    cwd: consumerDir,
    encoding: "utf8",
  });
  assert.ok(helpOut.includes("perfgym"), "perfgym --help output missing 'perfgym'");
  assert.ok(helpOut.includes("baseline"), "perfgym --help output missing 'baseline'");
  assert.ok(helpOut.includes("ci"), "perfgym --help output missing 'ci'");

  // Confirm importing perfgym/cli inside a script named index.js does not auto-execute CLI
  const sideEffectTest = path.join(consumerDir, "index.js");
  writeFileSync(
    sideEffectTest,
    'import { program } from "perfgym/cli"; console.log(typeof program.parseAsync);\n',
    "utf8",
  );
  const importOut = execFileSync(process.execPath, [sideEffectTest, "--help"], {
    cwd: consumerDir,
    encoding: "utf8",
  }).trim();
  assert.equal(importOut, "function", `Importing perfgym/cli in index.js should not execute CLI, got: ${importOut}`);

  const mcpBinScript = path.join(installedPkgDir, "bin", "perfgym-mcp.js");
  const mcpRequests =
    [
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name: "smoke-pack", version: "1.0.0" },
        },
      }),
      JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
    ].join("\n") + "\n";

  const mcpRes = spawnSync(process.execPath, [mcpBinScript], {
    cwd: consumerDir,
    input: mcpRequests,
    encoding: "utf8",
    timeout: 15000,
  });
  assert.equal(mcpRes.status, 0, `perfgym-mcp exited ${mcpRes.status}: ${mcpRes.stderr}`);
  const rawLines = mcpRes.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const lines = rawLines.map((line) => {
    try {
      return JSON.parse(line);
    } catch (err) {
      throw new Error(
        `Non-JSON line from perfgym-mcp: ${line}\nstderr: ${mcpRes.stderr}\n${err instanceof Error ? err.message : String(err)}`,
        { cause: err },
      );
    }
  });
  assert.equal(lines.length, 2, `Expected 2 JSON-RPC responses, got ${lines.length}`);
  assert.equal(lines[0].result.serverInfo.name, "perfgym-mcp-server");
  const toolNames = lines[1].result.tools.map((t) => t.name);
  assert.ok(toolNames.includes("perfgym_baseline"), "tools/list missing perfgym_baseline");
  assert.ok(toolNames.includes("perfgym_step"), "tools/list missing perfgym_step");
  assert.ok(toolNames.includes("perfgym_rollback"), "tools/list missing perfgym_rollback");

  console.log(`Packaging smoke passed (${tarballName}): consumer types, CLI --help, no-auto-exec import, and MCP tools/list verified.`);
} finally {
  rmSync(tempRoot, { recursive: true, force: true });
}
