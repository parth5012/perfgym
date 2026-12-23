import { describe, it, expect } from "vitest";
import { parseCargoBenchJson, RustCargoBenchCollector } from "./rust.js";
import { CdpMetricCollector } from "./electron/cdp-collector.js";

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
  it("fails explicitly until a live CDP endpoint driver is implemented", async () => {
    const collector = new CdpMetricCollector({ url: "ws://127.0.0.1:9222" });
    await expect(collector.collect()).rejects.toThrow("CdpMetricCollector not implemented");
  });
});
