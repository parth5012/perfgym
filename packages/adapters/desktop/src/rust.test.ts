import { describe, it, expect } from "vitest";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { parseCargoBenchJson, RustCargoBenchCollector } from "./rust.js";
import { CdpMetricCollector } from "./electron/cdp-collector.js";

function findChromium(): string | undefined {
  if (process.env.PLAYWRIGHT_EXECUTABLE_PATH && existsSync(process.env.PLAYWRIGHT_EXECUTABLE_PATH)) {
    return process.env.PLAYWRIGHT_EXECUTABLE_PATH;
  }
  const cacheDir = join(homedir(), ".cache", "ms-playwright");
  if (!existsSync(cacheDir)) return undefined;
  for (const entry of readdirSync(cacheDir).sort().reverse()) {
    if (!entry.startsWith("chromium-")) continue;
    const candidate = join(cacheDir, entry, "chrome-linux64", "chrome");
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

const chromePath = findChromium();

describe("desktop rust adapter", () => {
  it("parses criterion JSON lines into mean estimates", () => {
    const output = [
      "noise line",
      JSON.stringify({ reason: "benchmark-complete", mean: { estimate: 1_500_000 } }),
      JSON.stringify({ reason: "benchmark-complete", mean: { estimate: 2_500_000 } }),
      JSON.stringify({ reason: "group-complete" }),
    ].join("\n");

    expect(parseCargoBenchJson(output)).toEqual([1_500_000, 2_500_000]);
  });

  it("ignores non-finite or non-numeric mean estimates", () => {
    const output = [
      JSON.stringify({ mean: { estimate: "123" } }),
      JSON.stringify({ mean: { estimate: null } }),
      '{"mean":{"estimate":1e999}}',
      JSON.stringify({ mean: { estimate: 1_000_000 } }),
    ].join("\n");
    expect(parseCargoBenchJson(output)).toEqual([1_000_000]);
  });

  it("converts cargo bench ns estimates to a ms BenchmarkDistribution via PlainExecutor", async () => {
    const cmd = `node -e "console.log(JSON.stringify({mean:{estimate:1000000}}));console.log(JSON.stringify({mean:{estimate:3000000}}))"`;
    const collector = new RustCargoBenchCollector(cmd);
    const dist = await collector.collect();

    expect(collector.name).toBe("cargo-bench");
    expect(dist.unit).toBe("ms");
    expect(dist.sampleCount).toBe(2);
    expect(dist.p50).toBe(2);
    expect(dist.min).toBe(1);
    expect(dist.max).toBe(3);
  });

  it("throws when cargo bench emits no parseable samples", async () => {
    const cmd = `node -e "console.log('not json')"`;
    const collector = new RustCargoBenchCollector(cmd);
    await expect(collector.collect()).rejects.toThrow("no cargo bench samples parsed");
  });
});

describe("desktop electron CDP collector", () => {
  it("requires options.url", async () => {
    const collector = new CdpMetricCollector();
    await expect(collector.collect()).rejects.toThrow("options.url");
  });

  it.skipIf(!chromePath)(
    "collects real JSHeapUsedSize and IPC round-trip latency over CDP",
    async () => {
      const userDataDir = mkdtempSync(join(tmpdir(), "perfgym-cdp-"));
      const proc = spawn(
        chromePath!,
        [
          "--headless=new",
          "--no-sandbox",
          "--disable-gpu",
          `--user-data-dir=${userDataDir}`,
          "--remote-debugging-port=0",
          "--remote-debugging-address=127.0.0.1",
          "about:blank",
        ],
        { stdio: ["ignore", "ignore", "pipe"] },
      );

      try {
        const wsUrl = await new Promise<string>((resolve, reject) => {
          let buf = "";
          const timer = setTimeout(() => reject(new Error(`timed out waiting for DevTools URL: ${buf}`)), 15000);
          proc.stderr!.on("data", (chunk) => {
            buf += String(chunk);
            const match = buf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
            if (match) {
              clearTimeout(timer);
              resolve(match[1]!);
            }
          });
          proc.on("error", (err) => {
            clearTimeout(timer);
            reject(err);
          });
          proc.on("exit", (code) => {
            clearTimeout(timer);
            reject(new Error(`chromium exited early with code ${code}: ${buf}`));
          });
        });
        const httpBase = wsUrl.replace(/^ws:/, "http:").replace(/\/devtools\/browser\/.*$/, "");

        const heap = await new CdpMetricCollector({ url: httpBase, metric: "js_heap_used_bytes" }).collect();
        expect(heap.name).toBe("js_heap_used_bytes");
        expect(heap.unit).toBe("bytes");
        expect(heap.value).toBeGreaterThan(0);

        const ipc = await new CdpMetricCollector({ url: httpBase, metric: "ipc_latency_ms" }).collect();
        expect(ipc.name).toBe("ipc_latency_ms");
        expect(ipc.unit).toBe("ms");
        expect(ipc.value).toBeGreaterThanOrEqual(0);
      } finally {
        if (proc.exitCode === null && proc.signalCode === null) {
          await new Promise<void>((resolve) => {
            const forceKill = setTimeout(() => {
              proc.kill("SIGKILL");
            }, 3000);
            proc.once("exit", () => {
              clearTimeout(forceKill);
              resolve();
            });
            proc.kill("SIGTERM");
          });
        }
        rmSync(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      }
    },
    30000,
  );
});
