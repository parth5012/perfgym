import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { matchesGlob } from "../../core/src/index.js";
import { saveSession } from "../src/engine.js";
import { dedupeWatchRoots, deriveWatchRoot, runWatchCommand } from "../src/commands/watch.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeBasicConfig(dir: string, invariantCmd = `node -e "process.exit(0)"`): void {
  writeFileSync(
    join(dir, ".perfgym.yaml"),
    `version: "1.0"
target:
  name: "watch-test"
  language: "typescript"
  files: ["src/**/*.ts"]
invariants:
  command: '${invariantCmd}'
  timeout_ms: 10000
benchmark:
  warmup_iterations: 0
metrics:
  - name: "latency"
    command: 'node -e "console.log(80)"'
    goal: "minimize"
    weight: 1
    unit: "ms"
`,
    "utf8",
  );
}

function waitForEvent(events: string[], timeoutMs = 8000): Promise<string> {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const timer = setInterval(() => {
      if (events.length > 0) {
        clearInterval(timer);
        resolve(events[0]);
        return;
      }
      if (Date.now() - start > timeoutMs) {
        clearInterval(timer);
        reject(new Error(`timed out waiting for watch event after ${timeoutMs}ms`));
      }
    }, 50);
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("watch glob matching", () => {
  it("matches nested glob", () => {
    expect(matchesGlob("src/api/checkout/**/*.ts", "src/api/checkout/foo.ts")).toBe(true);
  });
  it("matches brace glob", () => {
    expect(matchesGlob("src/*.{ts,tsx}", "src/a.ts")).toBe(true);
    expect(matchesGlob("src/*.{ts,tsx}", "src/b.tsx")).toBe(true);
    expect(matchesGlob("src/*.{ts,tsx}", "src/c.js")).toBe(false);
  });
  it("derives static watch roots for leading wildcard and brace globs", () => {
    expect(deriveWatchRoot("**/*.ts")).toBe(".");
    expect(deriveWatchRoot("**/*.go")).toBe(".");
    expect(deriveWatchRoot("{src,test}/**/*.ts")).toBe(".");
    expect(deriveWatchRoot("./src/**/*.ts")).toBe("src");
    expect(deriveWatchRoot("src/api/**/*.ts")).toBe("src/api");
    expect(deriveWatchRoot("src/index.ts")).toBe("src");
    expect(deriveWatchRoot("index.ts")).toBe(".");
  });
  it("deduplicates overlapping watch roots without dropping sibling prefixes", () => {
    expect(dedupeWatchRoots(["src", "src/api", "src/api/routes"])).toEqual(["src"]);
    expect(dedupeWatchRoots(["src/api", "src"])).toEqual(["src"]);
    expect(dedupeWatchRoots(["src", "src2", "src/api"])).toEqual(["src", "src2"]);
    expect(dedupeWatchRoots(["src", ".", "lib/utils"])).toEqual(["."]);
    expect(dedupeWatchRoots(["src/", "src"])).toEqual(["src"]);
  });
});

describe("runWatchCommand", () => {
  it("runs invariant gate via shared seam when no baseline exists", async () => {
    const dir = makeTempDir("perfgym-watch-inv-");
    mkdirSync(join(dir, "src"), { recursive: true });
    writeBasicConfig(dir);

    const events: string[] = [];
    const watcher = runWatchCommand({
      cwd: dir,
      debounceMs: 25,
      onEvent: (msg) => events.push(msg),
    });
    try {
      await new Promise((r) => setTimeout(r, 80));
      writeFileSync(join(dir, "src", "index.ts"), "export const x = 1;\n", "utf8");
      const msg = await waitForEvent(events);
      expect(msg).toBe("invariants: pass");
    } finally {
      watcher.stop();
    }
  });

  it("evaluates step via EvaluationPipeline when baseline exists without mutating state", async () => {
    const dir = makeTempDir("perfgym-watch-step-");
    mkdirSync(join(dir, "src"), { recursive: true });
    writeBasicConfig(dir);
    saveSession(dir, {
      version: "1.0",
      initializedAt: 1,
      updatedAt: 2,
      targetName: "watch-test",
      baselineMetrics: { latency: 100 },
      invariantsPassed: true,
      bestFitnessScore: 0,
      acceptedStepCount: 0,
      totalStepCount: 0,
    });
    const statePath = join(dir, ".perfgym", "state.json");
    const beforeState = readFileSync(statePath, "utf8");

    const events: string[] = [];
    const watcher = runWatchCommand({
      cwd: dir,
      debounceMs: 25,
      samples: 2,
      onEvent: (msg) => events.push(msg),
    });
    try {
      await new Promise((r) => setTimeout(r, 80));
      writeFileSync(join(dir, "src", "index.ts"), "export const value = 2;\n", "utf8");
      const msg = await waitForEvent(events);
      expect(msg).toContain("ACCEPTED");
      expect(readFileSync(statePath, "utf8")).toBe(beforeState);
    } finally {
      watcher.stop();
    }
  });

  it("emits parseable JSON on the no-baseline invariant path when format is json", async () => {
    const dir = makeTempDir("perfgym-watch-json-");
    mkdirSync(join(dir, "src"), { recursive: true });
    writeBasicConfig(dir);

    const events: string[] = [];
    const watcher = runWatchCommand({
      cwd: dir,
      debounceMs: 25,
      format: "json",
      onEvent: (msg) => events.push(msg),
    });
    try {
      await new Promise((r) => setTimeout(r, 80));
      writeFileSync(join(dir, "src", "index.ts"), "export const ok = true;\n", "utf8");
      const msg = await waitForEvent(events);
      const parsed = JSON.parse(msg) as { passed: boolean };
      expect(parsed.passed).toBe(true);
    } finally {
      watcher.stop();
    }
  });

  it("throws when watch root does not exist", () => {
    const dir = makeTempDir("perfgym-watch-missing-");
    writeBasicConfig(dir);
    expect(() => runWatchCommand({ cwd: dir })).toThrow(/watch root does not exist/);
  });

  it("watches cwd for leading **/*.ts globs without throwing ENOENT", async () => {
    const dir = makeTempDir("perfgym-watch-rootglob-");
    writeFileSync(
      join(dir, ".perfgym.yaml"),
      `version: "1.0"
target:
  name: "watch-rootglob"
  language: "typescript"
  files: ["**/*.ts"]
invariants:
  command: 'node -e "process.exit(0)"'
  timeout_ms: 10000
metrics:
  - name: "latency"
    command: 'node -e "console.log(80)"'
    goal: "minimize"
    weight: 1
    unit: "ms"
`,
      "utf8",
    );
    const events: string[] = [];
    const watcher = runWatchCommand({
      cwd: dir,
      debounceMs: 25,
      onEvent: (msg) => events.push(msg),
    });
    try {
      await new Promise((r) => setTimeout(r, 80));
      writeFileSync(join(dir, "main.ts"), "export const ok = 1;\n", "utf8");
      const msg = await waitForEvent(events);
      expect(msg).toBe("invariants: pass");
    } finally {
      watcher.stop();
    }
  });

  it("matches events for ./-prefixed globs", async () => {
    const dir = makeTempDir("perfgym-watch-dotprefix-");
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(
      join(dir, ".perfgym.yaml"),
      `version: "1.0"
target:
  name: "watch-dotprefix"
  language: "typescript"
  files: ["./src/**/*.ts"]
invariants:
  command: 'node -e "process.exit(0)"'
  timeout_ms: 10000
metrics:
  - name: "latency"
    command: 'node -e "console.log(80)"'
    goal: "minimize"
    weight: 1
    unit: "ms"
`,
      "utf8",
    );
    const events: string[] = [];
    const watcher = runWatchCommand({
      cwd: dir,
      debounceMs: 25,
      onEvent: (msg) => events.push(msg),
    });
    try {
      await new Promise((r) => setTimeout(r, 80));
      writeFileSync(join(dir, "src", "foo.ts"), "export const ok = 2;\n", "utf8");
      const msg = await waitForEvent(events);
      expect(msg).toBe("invariants: pass");
    } finally {
      watcher.stop();
    }
  });
});
