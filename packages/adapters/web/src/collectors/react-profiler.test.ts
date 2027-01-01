import { describe, it, expect, afterAll, vi } from "vitest";
import { createServer, type Server } from "node:http";
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { computeFitnessVerdict } from "../../../../core/src/index.js";
import { ReactProfilerCollector } from "./react-profiler.js";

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

const executablePath = findChromium();
let server: Server | undefined;

afterAll(async () => {
  if (server) {
    await new Promise<void>((resolve) => server!.close(() => resolve()));
  }
});

describe("ReactProfilerCollector", () => {
  it("requires options.url when playwright is installed", async () => {
    const collector = new ReactProfilerCollector();
    await expect(collector.collect()).rejects.toThrow("options.url");
  });

  it("throws when captured entries have no finite renderDurationMs values", async () => {
    const collector = new ReactProfilerCollector({ metric: "render_duration_ms" });
    vi.spyOn(collector, "collectComponentMetrics").mockResolvedValue([
      { name: "Broken", renderDurationMs: Number.NaN, phase: "mount", wastedRenders: 0 },
    ]);
    await expect(collector.collect()).rejects.toThrow("no finite renderDurationMs");
  });

  it("feeds componentPenalty into computeFitnessVerdict", () => {
    const base = computeFitnessVerdict({
      invariants: { passed: true, output: "", durationMs: 10 },
      violations: [],
      metrics: [{ name: "latency", value: 80, unit: "ms", improved: true, deltaPercent: 20 }],
    });
    const penalized = computeFitnessVerdict({
      invariants: { passed: true, output: "", durationMs: 10 },
      violations: [],
      metrics: [{ name: "latency", value: 80, unit: "ms", improved: true, deltaPercent: 20 }],
      componentPenalty: 25,
    });

    expect(base.accepted).toBe(true);
    expect(base.score).toBe(20);
    expect(penalized.accepted).toBe(false);
    expect(penalized.score).toBe(-5);
    expect(penalized.totalPenalty).toBe(25);
  });

  it.skipIf(!executablePath)(
    "captures mount and update render metrics in headless Chromium via Playwright",
    async () => {
      server = createServer((_req, res) => {
        res.writeHead(200, { "content-type": "text/html" });
        res.end(`<!doctype html><html><body>
          <div id="chart">Chart</div>
          <button id="rerender">Update</button>
          <script>
            // Standard React <Profiler onRender> with a Set as arg 7 must NOT record "[object Set]" as selector.
            window.__PERFGYM_ON_RENDER__?.("Unscoped", "mount", 9.9, 5.0, 0, 1, new Set());
            // Selector-bound callback must match options.selector strictly; other selectors are excluded.
            const onChart = window.__PERFGYM_ON_RENDER_FOR__("#chart");
            const onOther = window.__PERFGYM_ON_RENDER_FOR__("#other");
            onOther("Other", "mount", 50.0, 5.0, 0, 1);
            onChart("Chart", "mount", 4.5, 5.0, 0, 1);
            document.getElementById("rerender").addEventListener("click", () => {
              onChart("Chart", "update", 12.2, 10.0, 10, 22);
            });
          </script>
        </body></html>`);
      });
      await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
      const addr = server.address() as { port: number };
      const url = `http://127.0.0.1:${addr.port}/`;

      const collector = new ReactProfilerCollector({
        url,
        selector: "#chart",
        executablePath,
        action: async (page) => {
          await page.click("#rerender");
        },
      });

      const metrics = await collector.collectComponentMetrics();
      expect(metrics).toHaveLength(2);
      const mount = metrics.find((m) => m.phase === "mount");
      const update = metrics.find((m) => m.phase === "update");
      expect(mount?.renderDurationMs).toBe(4.5);
      expect(update?.renderDurationMs).toBe(12.2);
      expect(update?.wastedRenders).toBe(1);

      const primary = await collector.collect();
      expect(primary.name).toBe("render_duration_ms");
      expect(primary.value).toBe(12.2);
      expect(primary.unit).toBe("ms");

      // Without options.selector, standard React <Profiler onRender> (Set as arg 7) keeps selector undefined.
      const unfiltered = await new ReactProfilerCollector({ url, executablePath }).collectComponentMetrics();
      const unscoped = unfiltered.find((m) => m.name === "Unscoped");
      expect(unscoped).toBeDefined();
      expect(unscoped?.selector).toBeUndefined();
    },
    30000,
  );
});
