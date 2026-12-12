import { describe, it, expect } from "vitest";
import { OtelSpanMetricCollector, buildOtlpPayload, maybeExportOtlp } from "./otel.js";
import { parseDurations, CpuFlameGraphCollector } from "./flamegraph.js";

describe("otel collector", () => {
  it("builds distribution", async () => {
    const c = new OtelSpanMetricCollector(async () => [1, 2, 3, 4]);
    const d = await c.collect();
    expect(d.sampleCount).toBe(4);
    expect(d.p50).toBeGreaterThan(0);
  });
});

describe("otlp export", () => {
  it("builds a histogram payload", () => {
    const payload: any = buildOtlpPayload([1, 2, 3], "ms");
    const dp = payload.resourceMetrics[0].scopeMetrics[0].metrics[0].histogram.dataPoints[0];
    expect(dp.count).toBe(3);
    expect(dp.sum).toBe(6);
    expect(dp.max).toBe(3);
  });

  it("skips export without an endpoint", async () => {
    expect(await maybeExportOtlp([1], "ms", { env: {} })).toBe(false);
  });

  it("posts to /v1/metrics when configured", async () => {
    let url = "";
    const fetchImpl = (async (u: unknown) => {
      url = String(u);
      return new Response("{}");
    }) as typeof fetch;
    const exported = await maybeExportOtlp([1, 2], "ms", {
      env: { OTEL_EXPORTER_OTLP_ENDPOINT: "http://localhost:4318/" },
      fetch: fetchImpl,
    });
    expect(exported).toBe(true);
    expect(url).toBe("http://localhost:4318/v1/metrics");
  });

  it("swallows exporter failures", async () => {
    const fetchImpl = (async () => {
      throw new Error("down");
    }) as typeof fetch;
    expect(await maybeExportOtlp([1], "ms", { env: { OTEL_EXPORTER_OTLP_ENDPOINT: "http://x" }, fetch: fetchImpl })).toBe(false);
  });
});

describe("flamegraph parser", () => {
  it("parses durations", () => {
    expect(parseDurations("duration_ms: 1\nduration_ms: 2.5")).toEqual([1, 2.5]);
  });
});
